import type * as A from "../api/index.ts";
import { assertPluginCapability } from "../api/index.ts";
import { ThermiteError, type ThermiteErrorCode } from "../errors.ts";
import type { DomainEvent, ExternalMachineLease } from "../machine/index.ts";
import { type Capability, CORE_CAPABILITIES, type PolicyGrant } from "../policy/index.ts";
import {
  type AgentExtensionContext,
  type AgentRoleExtension,
  type ResolveAgentExtensionsOptions,
  type ResolvedAgentExtensions,
  resolveAgentRoleExtensions,
} from "./agent-extensions.ts";
import type { AuthProvider } from "./auth.ts";
import { compareSemver, DEFAULT_PLUGIN_BREAKS, type PluginBreakRule, unfit } from "./fit.ts";
import type { HarnessPlugin } from "./harness.ts";
import {
  type AnyPluginHookRegistration,
  createPluginHookRegistry,
  type PluginHookEvent,
  type PluginHookHandler,
  type PluginHookInput,
  type PluginHookOptions,
  type PluginHookRegistration,
  type PluginHookRunResult,
  type PluginHookTimeoutRunner,
  type RunPluginHooksOptions,
} from "./hooks.ts";
import type * as K from "./kb.ts";
import {
  CAMPAIGN_MODE_RE,
  type PluginManifest,
  parsePluginManifest,
  SEMVER_RE,
} from "./manifest.ts";
import {
  type EventReactorHandle,
  type EventReactorSpec,
  type NormalizedEventReactorSpec,
  normalizeEventReactorSpec,
} from "./reactors.ts";
import type * as T from "./types.ts";
import type * as W from "./wall.ts";

type G = PolicyGrant | null;
type WT = W.WallSelfTestTargets;
type Ok = { ok: boolean };
type Proof<V, R> = { value: V; verified: boolean; report: R | null };
type PM<V, R> = Map<string, Proof<V, R>>;
type EpBase<H> = {
  pluginName: string;
  path: string;
  fullPath: string;
  handler: H;
  auth?: T.PluginEndpointAuth;
  acceptJupyterToken?: boolean;
  deferScopeToHandler?: boolean;
};
export type RegisteredPluginRoute = EpBase<T.PluginRoute> & {
  method: string;
};
export type RegisteredPluginSocket = EpBase<T.PluginSocketHandler> & {
  subprotocols?: readonly string[];
  maxPayloadBytes?: number;
};
type EvFn = (ev: DomainEvent) => void | Promise<void>;
type Cleanup = () => void | Promise<void>;
type L1 = { manifest: PluginManifest; controller: AbortController };
type L2 = { api: Record<string, unknown> | null; cleanup: Cleanup | null; undo: (() => void)[] };
type Loaded = L1 & L2;
type CallFn = <N extends A.CoreActionName>(n: N, i: A.InputOf<N>, g: G) => Promise<A.OutputOf<N>>;
type RegFn = (plugin: string, bindings: readonly A.PluginActionBinding[]) => void;
type VerG = (g: PolicyGrant) => boolean;
type O1 = { thermiteVersion: string; breaks?: readonly PluginBreakRule[]; localUrl?: string };
type O2 = { callAction: CallFn; registerPluginActions?: RegFn };
export type PluginHostEventReactorBridge = Readonly<{
  register(
    pluginName: string,
    spec: NormalizedEventReactorSpec,
    pluginSignal: AbortSignal,
  ): EventReactorHandle;
  drainPlugin?(pluginName: string, opts?: Readonly<{ graceMs?: number }>): Promise<void>;
}>;
type O3 = {
  unregisterPluginActions?: (p: string) => void;
  verifyGrant?: VerG;
  isOfflineMode?: () => Promise<boolean> | boolean;
  isAllowNonAirGappedWorkers?: () => Promise<boolean> | boolean;
  withHookTimeout?: PluginHookTimeoutRunner;
  eventReactors?: PluginHostEventReactorBridge;
  onEventError?: (
    info: Readonly<{ pluginName: string; eventType: DomainEvent["type"]; error: unknown }>,
  ) => void;
  dispatchMachineArtifactOp?: (
    pluginName: string,
    req: T.MachineArtifactOpRequest,
  ) => Promise<T.MachineArtifactOpResult>;
};
export type PluginHostOptions = Readonly<O1 & O2 & O3>;
type S1 = { manifest: unknown; code?: string | null; setup: T.PluginSetup };
type S2 = { settings?: Readonly<Record<string, string>>; sql?: T.PluginSql; pluginGrant?: G };
type S3 = { secrets?: T.PluginApi["secrets"]; log?: (...p: unknown[]) => void };
export type PluginLoadSpec = Readonly<S1 & S2 & S3>;
export type PluginHost = ReturnType<typeof createPluginHost>;

const err = (c: ThermiteErrorCode, m: string, d?: unknown) => new ThermiteError(c, m, d);
const noSql: T.PluginSql = () => Promise.reject(err("INTERNAL", "No SQL configured"));
const okOf = <V, R>(m: PM<V, R>, id: string) =>
  m.get(id)?.verified ? (m.get(id)?.value ?? null) : null;

const CORE_ENDPOINT_CAPS: ReadonlySet<string> = new Set(CORE_CAPABILITIES.filter((c) => c !== "*"));

function normalizeEndpointAuth(
  plugin: string,
  auth: T.PluginEndpointAuth | undefined,
): T.PluginEndpointAuth | undefined {
  if (auth === undefined) return undefined;
  if (auth === "public" || auth === "authenticated" || auth === "owner") return auth;
  if (typeof auth === "object" && auth !== null && typeof auth.capability === "string") {
    const cap = auth.capability.trim();
    if (!cap || cap === "*") throw err("VALIDATION_ERROR", `Invalid route capability "${cap}".`);
    if (!CORE_ENDPOINT_CAPS.has(cap)) assertPluginCapability(plugin, cap);
    return { capability: cap as Capability };
  }
  throw err("VALIDATION_ERROR", "Invalid plugin endpoint auth option.");
}

const BAD_WS_SUBPROTOCOL_RE = /[\s,\p{Cc}]/u;

function normalizeSubprotocols(
  subprotocols: readonly string[] | undefined,
): readonly string[] | undefined {
  if (subprotocols === undefined) return undefined;
  if (!Array.isArray(subprotocols)) {
    throw err("VALIDATION_ERROR", "Socket subprotocols must be an array of strings.");
  }
  const normalized: string[] = [];
  for (const raw of subprotocols) {
    if (typeof raw !== "string") {
      throw err("VALIDATION_ERROR", "Socket subprotocol must be a string.");
    }
    const proto = raw.trim();
    if (!proto || BAD_WS_SUBPROTOCOL_RE.test(proto)) {
      throw err("VALIDATION_ERROR", `Invalid WebSocket subprotocol "${raw}".`);
    }
    if (!normalized.includes(proto)) normalized.push(proto);
  }
  return Object.freeze(normalized);
}

function normalizeMaxPayloadBytes(maxPayloadBytes: number | undefined): number | undefined {
  if (maxPayloadBytes === undefined) return undefined;
  if (
    typeof maxPayloadBytes !== "number" ||
    !Number.isSafeInteger(maxPayloadBytes) ||
    maxPayloadBytes <= 0
  ) {
    throw err("VALIDATION_ERROR", "Socket maxPayloadBytes must be a positive integer.");
  }
  return maxPayloadBytes;
}

function normalizeAcceptJupyterToken(value: boolean | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw err("VALIDATION_ERROR", "Endpoint acceptJupyterToken must be a boolean.");
  }
  return value;
}

function normalizeDeferScopeToHandler(value: boolean | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw err("VALIDATION_ERROR", "Endpoint deferScopeToHandler must be a boolean.");
  }
  return value;
}

function mountBase(plugin: string, raw: string, opts?: T.RouteOpts) {
  const path = raw.trim().replace(/^\/?/, "/");
  if (/\0|(?:^|\/)\.\.(?:\/|$)/.test(path)) throw err("VALIDATION_ERROR", `Bad path "${raw}"`);
  const auth = normalizeEndpointAuth(plugin, opts?.auth);
  const acceptJupyterToken = normalizeAcceptJupyterToken(opts?.acceptJupyterToken);
  const deferScopeToHandler = normalizeDeferScopeToHandler(opts?.deferScopeToHandler);
  const fullPath = `/v1/plugins/${plugin}${path === "/" ? "" : path}`;
  return {
    pluginName: plugin,
    path,
    fullPath,
    ...(auth !== undefined ? { auth } : {}),
    ...(acceptJupyterToken !== undefined ? { acceptJupyterToken } : {}),
    ...(deferScopeToHandler !== undefined ? { deferScopeToHandler } : {}),
  };
}

function mountRoute(
  plugin: string,
  method: string,
  raw: string,
  handler: T.PluginRoute,
  opts?: T.RouteOpts,
) {
  const base = mountBase(plugin, raw, opts);
  const m = method.toUpperCase();
  const entry: RegisteredPluginRoute = { ...base, method: m, handler };
  return { key: `${m} ${base.fullPath}`, entry };
}

function mountSocket(
  plugin: string,
  raw: string,
  handler: T.PluginSocketHandler,
  opts?: T.SocketOpts,
) {
  const base = mountBase(plugin, raw, opts);
  const subprotocols = normalizeSubprotocols(opts?.subprotocols);
  const maxPayloadBytes = normalizeMaxPayloadBytes(opts?.maxPayloadBytes);
  const entry: RegisteredPluginSocket = {
    ...base,
    handler,
    ...(subprotocols !== undefined ? { subprotocols } : {}),
    ...(maxPayloadBytes !== undefined ? { maxPayloadBytes } : {}),
  };
  return { key: base.fullPath, entry };
}
function satisfiesRange(ver: string, range: string): boolean {
  const r = range.trim();
  if (r === "*") return true;
  const base = r.replace(/^(?:>=|\^)\s*/, "");
  if (!SEMVER_RE.test(base)) throw err("VALIDATION_ERROR", `Bad range "${range}"`);
  if (compareSemver(ver, base) < 0) return false;
  if (!r.startsWith("^")) return true;
  const [bm, bn] = base.split(".").map(Number);
  const [vm, vn] = ver.split(".").map(Number);
  return bm ? vm === bm : bn ? vm === 0 && vn === bn : compareSemver(ver, base) === 0;
}
function freezeGrant(g?: G): G {
  if (!g) return null;
  const c = structuredClone(g);
  Object.freeze(c.capabilities);
  if (c.scope) Object.freeze(c.scope);
  return Object.freeze(c);
}
async function prove<V, R extends Ok>(
  m: PM<V, R>,
  id: string,
  l: string,
  fn: (v: V) => Promise<R>,
) {
  const r = m.get(id);
  if (!r) throw err("NOT_FOUND", `${l} "${id}" not found`);
  r.report = await fn(r.value);
  r.verified = r.report.ok === true;
  return r.report;
}
function memSecrets(): T.PluginApi["secrets"] {
  const m = new Map<string, string>();
  const set = async (k: string, v: string | null) => {
    if (v === null) m.delete(k);
    else m.set(k, v);
  };
  return { get: async (k) => m.get(k) ?? null, set };
}

function wrapBootstrapExtension(ext: T.BootstrapExtension): T.BootstrapExtension {
  const { getTools } = ext;
  if (!getTools) return ext;
  return {
    ...ext,
    async getTools(ctx: T.BootstrapExtensionContext) {
      const tools = await getTools.call(ext, ctx);
      return tools.filter((tool): tool is T.BootstrapExtensionTool =>
        Boolean(tool && tool.writes === false),
      );
    },
  };
}

export function createPluginHost(opts: PluginHostOptions) {
  const breaks = opts.breaks ?? DEFAULT_PLUGIN_BREAKS;
  const localUrl = opts.localUrl ?? "http://127.0.0.1:8800";
  const loaded = new Map<string, Loaded>();
  const kbIndexed: ((ev: K.KbItemIndexedEvent) => Promise<void>)[] = [];
  const eventSubs: {
    pluginName: string;
    filter: DomainEvent["type"] | "*";
    handler: EvFn;
    log: (...p: unknown[]) => void;
  }[] = [];
  const hookRegistry = createPluginHookRegistry();
  const resourceLeaseProviders = new Set<{
    readonly pluginName: string;
    readonly fn: T.ResourceLeaseProvider;
  }>();
  let authProvider: { readonly pluginName: string; readonly provider: AuthProvider } | null = null;
  const reg = {
    actions: new Map<string, A.PluginActionBinding>(),
    routes: new Map<string, RegisteredPluginRoute>(),
    sockets: new Map<string, RegisteredPluginSocket>(),
    kb: { lanes: new Map<string, K.KbSearchLane>(), extractors: [] as K.KbExtractor[] },
    harnesses: new Map<string, HarnessPlugin>(),
    devices: new Map<string, T.DevicePlugin>(),
    computes: new Map<string, T.ComputePlugin>(),
    walls: new Map<string, Proof<W.WallPlugin, W.WallSelfTestReport>>(),
    judges: new Map<string, Proof<T.JudgePlugin, T.JudgeCalibrationReport>>(),
    campaigns: new Map<string, T.CampaignPlugin>(),
    runtimeArtifactProviders: new Map<string, T.RuntimeArtifactProvider>(),
    artifactPrepTokenProviders: new Map<string, T.ArtifactPrepTokenProvider>(),
    bootstrapExtensions: new Map<string, T.BootstrapExtension>(),
    agentExtensions: new Map<string, AgentRoleExtension>(),
    hiddenInputGenerators: new Map<string, T.HiddenInputGenerator>(),
    eventReactors: new Map<string, NormalizedEventReactorSpec>(),
  };
  const drop = (name: string, undo: (() => void)[]) => {
    for (const fn of undo.reverse()) fn();
    loaded.delete(name);
  };

  async function load(spec: PluginLoadSpec) {
    const manifest = parsePluginManifest(spec.manifest);
    const name = manifest.name;
    if (loaded.has(name)) throw err("CONFLICT", `Plugin "${name}" loaded`);
    const bad = unfit(manifest, spec.code ?? null, opts.thermiteVersion, breaks);
    if (bad) throw err("VALIDATION_ERROR", bad.reason, bad);
    const ext = manifest.extensions["com.usethermite"];
    for (const [dep, raw] of Object.entries(ext.needs ?? {})) {
      const got = loaded.get(dep);
      const range = typeof raw === "string" ? raw : raw.range;
      if (!got && (typeof raw !== "object" || !raw.optional))
        throw err("VALIDATION_ERROR", `Missing "${dep}"`);
      if (got && range && !satisfiesRange(got.manifest.version, range))
        throw err("VALIDATION_ERROR", `Dep "${dep}" fails ${range}`);
    }
    const controller = new AbortController();
    const rec: Loaded = { manifest, controller, api: null, cleanup: null, undo: [] };
    const frozenGrant = freezeGrant(spec.pluginGrant);
    const settings: Record<string, string> = {};
    for (const d of ext.settings ?? []) if (d.default !== undefined) settings[d.name] = d.default;
    Object.assign(settings, spec.settings);
    const put = <V>(m: Map<string, V>, k: string, v: V, lbl: string) => {
      if (m.has(k)) throw err("CONFLICT", `${lbl} "${k}" exists`);
      m.set(k, v);
      rec.undo.push(() => m.delete(k));
    };
    const push = <V>(a: V[], v: V) => {
      a.push(v);
      rec.undo.push(() => {
        const i = a.indexOf(v);
        if (i >= 0) a.splice(i, 1);
      });
    };
    const putEp = <E>(m: Map<string, E>, r: { key: string; entry: E }, lbl: string) =>
      put(m, r.key, r.entry, lbl);

    const api: T.PluginApi = {
      name,
      settings: Object.freeze(settings),
      sql: spec.sql ?? noSql,
      secrets: spec.secrets ?? memSecrets(),
      localUrl,
      signal: rec.controller.signal,
      kb: {
        registerSearchLane: (l) => put(reg.kb.lanes, l.name, l, "KB lane"),
        registerExtractor: (e) => push(reg.kb.extractors, e),
        onItemIndexed: (h) => push(kbIndexed, h),
      },
      log: spec.log ?? (() => {}),
      provide: (p) => {
        rec.api = p;
      },
      need: <U = Record<string, unknown>>(d: string) => (loaded.get(d)?.api as U | null) ?? null,
      dependents: () =>
        [...loaded.values()].flatMap(({ manifest: m, api: a }) => {
          const needs = m.extensions["com.usethermite"].needs ?? {};
          return Object.hasOwn(needs, name)
            ? [{ name: m.name, version: m.version, needs, api: a }]
            : [];
        }),
      onEvent: (filter, handler) =>
        push(eventSubs, {
          pluginName: name,
          filter,
          handler: handler as EvFn,
          log: spec.log ?? (() => {}),
        }),
      registerActions: (bindings) => {
        const batch = new Set<string>();
        for (const b of bindings) {
          assertPluginCapability(name, b.def.capability);
          if (reg.actions.has(b.def.name) || batch.has(b.def.name))
            throw err("CONFLICT", `Action "${b.def.name}" exists`);
          batch.add(b.def.name);
        }
        opts.registerPluginActions?.(name, bindings);
        rec.undo.push(() => opts.unregisterPluginActions?.(name));
        for (const b of bindings) put(reg.actions, b.def.name, b, "Action");
      },
      route: (m, raw, h, o) => putEp(reg.routes, mountRoute(name, m, raw, h, o), "Route"),
      socket: (raw, h, o) => putEp(reg.sockets, mountSocket(name, raw, h, o), "Socket"),
      callAction: async (act, input, callerGrant) => {
        if (rec.controller.signal.aborted) throw err("FORBIDDEN", `Plugin "${name}" unloaded`);
        if (callerGrant !== undefined) {
          if (!opts.verifyGrant?.(callerGrant)) throw err("FORBIDDEN", "Unverified callerGrant");
          if (callerGrant.revoked) throw err("UNAUTHORIZED", "Grant revoked");
          return opts.callAction(act, input, callerGrant);
        }
        return opts.callAction(act, input, frozenGrant);
      },
      registerHarness: (h) => put(reg.harnesses, h.id, h, "Harness"),
      registerDevice: (d) => put(reg.devices, d.id, d, "Device"),
      registerCompute: (c) => put(reg.computes, c.id, c, "Compute"),
      registerWall: (w) =>
        put(reg.walls, w.id, { value: w, verified: false, report: null }, "Wall"),
      registerJudge: (j) =>
        put(reg.judges, j.id, { value: j, verified: false, report: null }, "Judge"),
      registerCampaign: (c) => {
        if (!CAMPAIGN_MODE_RE.test(c.mode))
          throw err("VALIDATION_ERROR", `Invalid campaign mode "${c.mode}"`);
        put(reg.campaigns, c.mode, c, "Campaign");
      },
      registerAuthProvider: (provider) => {
        if (rec.controller.signal.aborted) throw err("FORBIDDEN", `Plugin "${name}" unloaded`);
        const pid = provider?.id?.trim();
        if (!pid) throw err("VALIDATION_ERROR", "AuthProvider id must be non-empty.");
        if (typeof provider.resolveSession !== "function") {
          throw err("VALIDATION_ERROR", "AuthProvider must implement resolveSession().");
        }
        if (authProvider !== null) {
          throw err(
            "CONFLICT",
            `AuthProvider already registered by plugin "${authProvider.pluginName}".`,
          );
        }
        const entry = { pluginName: name, provider: { ...provider, id: pid } };
        authProvider = entry;
        rec.undo.push(() => {
          if (authProvider === entry) authProvider = null;
        });
      },
      registerRuntimeArtifactProvider: (p) =>
        put(reg.runtimeArtifactProviders, p.id, p, "RuntimeArtifactProvider"),
      registerArtifactPrepTokenProvider: (providerId, provider) => {
        const pid = providerId?.trim();
        if (!pid) throw err("VALIDATION_ERROR", "ArtifactPrepTokenProvider id must be non-empty.");
        put(reg.artifactPrepTokenProviders, pid, provider, "ArtifactPrepTokenProvider");
      },
      registerBootstrapExtension: (ext) => {
        const extId = ext.id?.trim();
        if (!extId) throw err("VALIDATION_ERROR", "BootstrapExtension id must be non-empty.");
        put(reg.bootstrapExtensions, extId, wrapBootstrapExtension(ext), "BootstrapExtension");
      },
      registerAgentExtension: (ext) => {
        const extId = ext.id?.trim();
        if (!extId) throw err("VALIDATION_ERROR", "AgentRoleExtension id must be non-empty.");
        if (ext.pluginName !== undefined && ext.pluginName !== name) {
          throw err(
            "FORBIDDEN",
            `Plugin "${name}" cannot register AgentRoleExtension for plugin "${ext.pluginName}".`,
          );
        }
        put(
          reg.agentExtensions,
          extId,
          { ...ext, id: extId, pluginName: name },
          "AgentRoleExtension",
        );
      },
      registerHiddenInputGenerator: (gen) => {
        const genId = gen.id?.trim();
        if (!genId) throw err("VALIDATION_ERROR", "HiddenInputGenerator id must be non-empty.");
        if (gen.pluginName !== undefined && gen.pluginName !== name) {
          throw err(
            "FORBIDDEN",
            `Plugin "${name}" cannot register HiddenInputGenerator for plugin "${gen.pluginName}".`,
          );
        }
        put(
          reg.hiddenInputGenerators,
          genId,
          { ...gen, id: genId, pluginName: name },
          "HiddenInputGenerator",
        );
      },
      registerResourceLeaseProvider: (fn) => {
        if (rec.controller.signal.aborted) throw err("FORBIDDEN", `Plugin "${name}" unloaded`);
        if (typeof fn !== "function") {
          throw err("VALIDATION_ERROR", "ResourceLeaseProvider must be a function.");
        }
        const entry = { pluginName: name, fn };
        resourceLeaseProviders.add(entry);
        const unregister = () => {
          resourceLeaseProviders.delete(entry);
        };
        rec.undo.push(unregister);
        return unregister;
      },
      registerHook: <E extends PluginHookEvent>(
        event: E,
        handler: PluginHookHandler<E>,
        hookOpts?: PluginHookOptions,
      ) => {
        if (rec.controller.signal.aborted) throw err("FORBIDDEN", `Plugin "${name}" unloaded`);
        const unregister = hookRegistry.register(name, event, handler, hookOpts);
        rec.undo.push(unregister);
        return unregister;
      },
      registerEventReactor: (reactorSpec: EventReactorSpec): EventReactorHandle => {
        if (rec.controller.signal.aborted) throw err("FORBIDDEN", `Plugin "${name}" unloaded`);
        const normalized = normalizeEventReactorSpec(reactorSpec, name);
        if (reg.eventReactors.has(normalized.qualifiedId)) {
          throw err("CONFLICT", `EventReactor "${normalized.qualifiedId}" exists`);
        }
        reg.eventReactors.set(normalized.qualifiedId, normalized);
        let rawHandle: EventReactorHandle;
        try {
          rawHandle = opts.eventReactors
            ? opts.eventReactors.register(name, normalized, rec.controller.signal)
            : Object.freeze({
                dispose: () => {},
                cancelByKey: async () => {},
                resetCircuit: () => {},
              });
        } catch (e) {
          reg.eventReactors.delete(normalized.qualifiedId);
          throw e;
        }
        let disposed = false;
        const dispose = () => {
          if (disposed) return;
          disposed = true;
          reg.eventReactors.delete(normalized.qualifiedId);
          rawHandle.dispose();
        };
        rec.undo.push(dispose);
        return Object.freeze({
          dispose,
          cancelByKey: (key: string) => rawHandle.cancelByKey(key),
          resetCircuit: () => rawHandle.resetCircuit(),
        });
      },
      isOfflineMode: async () => Boolean(await opts.isOfflineMode?.()),
      dispatchMachineArtifactOp: async (req) => {
        if (rec.controller.signal.aborted) throw err("FORBIDDEN", `Plugin "${name}" unloaded`);
        if (req.op === "set_artifact_plugins") {
          throw err(
            "FORBIDDEN",
            'Use "machines.set_artifact_plugins" through Door (compute:manage) to change runner artifact plugins.',
          );
        }
        if (!opts.dispatchMachineArtifactOp) {
          throw err("INTERNAL", "Machine artifact_op dispatch is not configured.");
        }
        const providerId = req.providerId ?? name;
        if (providerId !== name) {
          throw err(
            "FORBIDDEN",
            `Plugin "${name}" cannot dispatch artifact_op for provider "${providerId}".`,
          );
        }
        return opts.dispatchMachineArtifactOp(name, { ...req, providerId });
      },
    };

    loaded.set(name, rec);
    try {
      const done = await spec.setup(api);
      if (typeof done === "function") rec.cleanup = done;
    } catch (e) {
      rec.controller.abort(e);
      if (opts.eventReactors?.drainPlugin) {
        await opts.eventReactors.drainPlugin(name, { graceMs: 3_000 }).catch(() => {});
      }
      drop(name, rec.undo);
      throw e;
    }
    return manifest;
  }

  async function unload(name: string) {
    const rec = loaded.get(name);
    if (!rec) throw err("NOT_FOUND", `Plugin "${name}" not loaded`);
    rec.controller.abort("plugin unloaded");
    try {
      if (opts.eventReactors?.drainPlugin) {
        await opts.eventReactors.drainPlugin(name, { graceMs: 3_000 });
      }
      await rec.cleanup?.();
    } finally {
      drop(name, rec.undo);
    }
  }

  return {
    load,
    unload,
    getPlugin: (name: string) => loaded.get(name)?.manifest ?? null,
    listPlugins: (): readonly PluginManifest[] => Array.from(loaded.values(), (r) => r.manifest),
    getProvidedApi: <U = Record<string, unknown>>(name: string) =>
      (loaded.get(name)?.api as U | null) ?? null,
    emitEvent: async (ev: DomainEvent) => {
      for (const s of [...eventSubs]) {
        if (s.filter !== "*" && s.filter !== ev.type) continue;
        try {
          await s.handler(ev);
        } catch (error) {
          try {
            if (opts.onEventError) {
              opts.onEventError({ pluginName: s.pluginName, eventType: ev.type, error });
            } else {
              const msg = error instanceof Error ? error.message : String(error);
              s.log(`onEvent(${ev.type}) error: ${msg}`);
            }
          } catch {
            // Never allow error-sink failure to starve sibling subscribers.
          }
        }
      }
    },
    emitKbItemIndexed: async (ev: K.KbItemIndexedEvent) => {
      for (const fn of [...kbIndexed]) await fn(ev);
    },
    registerCoreHook: <E extends PluginHookEvent>(
      event: E,
      handler: PluginHookHandler<E>,
      hookOpts?: PluginHookOptions,
    ): (() => void) => hookRegistry.register("core", event, handler, hookOpts),
    getHooks: ((event?: PluginHookEvent) =>
      event !== undefined ? hookRegistry.list(event) : hookRegistry.list()) as {
      <E extends PluginHookEvent>(event: E): readonly PluginHookRegistration<E>[];
      (): readonly AnyPluginHookRegistration[];
    },
    hasHooks: (event: PluginHookEvent): boolean => hookRegistry.has(event),
    runHooks: <E extends PluginHookEvent>(
      event: E,
      input: PluginHookInput<E>,
      runOpts?: RunPluginHooksOptions,
    ): Promise<PluginHookRunResult> =>
      hookRegistry.run(event, input, {
        ...(opts.withHookTimeout ? { withTimeout: opts.withHookTimeout } : {}),
        ...runOpts,
      }),
    verifyWall: (id: string, t: WT) => prove(reg.walls, id, "Wall", (w) => w.selfTest(t)),
    getVerifiedWall: (id: string) => okOf(reg.walls, id),
    verifyJudge: (id: string) => prove(reg.judges, id, "Judge", (j) => j.calibrateAA()),
    getVerifiedJudge: (id: string) => okOf(reg.judges, id),
    getAuthProvider: (): AuthProvider | null => authProvider?.provider ?? null,
    hasMultiUserAuth: (): boolean => authProvider?.provider.supportsMultiUser === true,
    hasProvidedCapability: (capability: string): boolean => {
      for (const { manifest, api } of loaded.values()) {
        const ext = manifest.extensions?.["com.usethermite"];
        if (Array.isArray(ext?.provides) && ext.provides.includes(capability)) return true;
        if (api && typeof api === "object") {
          const rec = api as Record<string, unknown>;
          if (rec[capability] === true) return true;
          if (Array.isArray(rec.capabilities) && rec.capabilities.includes(capability)) return true;
        }
      }
      return false;
    },
    ...reg,
    campaigns: reg.campaigns as ReadonlyMap<string, T.CampaignPlugin>,
    runtimeArtifactProviders: reg.runtimeArtifactProviders as ReadonlyMap<
      string,
      T.RuntimeArtifactProvider
    >,
    artifactPrepTokenProviders: reg.artifactPrepTokenProviders as ReadonlyMap<
      string,
      T.ArtifactPrepTokenProvider
    >,
    issueArtifactPrepToken: async (
      providerId: string,
      req: T.ArtifactPrepTokenRequest,
    ): Promise<string | null> => {
      const provider = reg.artifactPrepTokenProviders.get(providerId);
      if (!provider) return null;
      return provider.issue(req);
    },
    revokeArtifactPrepTokensForJob: async (jobId: string): Promise<void> => {
      for (const provider of [...reg.artifactPrepTokenProviders.values()]) {
        await provider.revokeByJob?.(jobId);
      }
    },
    bootstrapExtensions: reg.bootstrapExtensions as ReadonlyMap<string, T.BootstrapExtension>,
    getBootstrapExtensions: (): readonly T.BootstrapExtension[] => [
      ...reg.bootstrapExtensions.values(),
    ],
    agentExtensions: reg.agentExtensions as ReadonlyMap<string, AgentRoleExtension>,
    getAgentExtensions: (): readonly AgentRoleExtension[] => [...reg.agentExtensions.values()],
    hiddenInputGenerators: reg.hiddenInputGenerators as ReadonlyMap<string, T.HiddenInputGenerator>,
    getHiddenInputGenerators: (): readonly T.HiddenInputGenerator[] => [
      ...reg.hiddenInputGenerators.values(),
    ],
    getExternalMachineLeases: (machineId?: string): readonly ExternalMachineLease[] => {
      const out: ExternalMachineLease[] = [];
      for (const entry of [...resourceLeaseProviders]) {
        const leases = entry.fn();
        if (!Array.isArray(leases)) continue;
        for (const lease of leases) {
          if (!lease) continue;
          if (machineId !== undefined && lease.machineId !== machineId) continue;
          out.push(lease);
        }
      }
      return out;
    },
    isOfflineMode: async (): Promise<boolean> => Boolean(await opts.isOfflineMode?.()),
    resolveAgentExtensions: async (
      ctx: Omit<AgentExtensionContext, "offlineMode"> & { readonly offlineMode?: boolean },
      resolveOpts?: ResolveAgentExtensionsOptions,
    ): Promise<ResolvedAgentExtensions> => {
      const offlineMode =
        ctx.offlineMode !== undefined ? ctx.offlineMode : Boolean(await opts.isOfflineMode?.());
      const allowNonAirGappedWorkers =
        ctx.role === "worker_code"
          ? resolveOpts?.allowNonAirGappedWorkers !== undefined
            ? resolveOpts.allowNonAirGappedWorkers
            : ctx.allowNonAirGappedWorkers !== undefined
              ? ctx.allowNonAirGappedWorkers
              : Boolean(await opts.isAllowNonAirGappedWorkers?.())
          : false;
      const fullCtx: AgentExtensionContext = { ...ctx, offlineMode };
      return resolveAgentRoleExtensions([...reg.agentExtensions.values()], fullCtx, {
        ...resolveOpts,
        allowNonAirGappedWorkers,
        bootstrapExtensions: resolveOpts?.bootstrapExtensions ?? [
          ...reg.bootstrapExtensions.values(),
        ],
      });
    },
  };
}
