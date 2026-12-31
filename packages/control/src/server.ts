import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { DoorExecutor } from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import { isThermiteError } from "@thermite/core/errors";
import {
  type ArtifactStorageTarget,
  type ControlState,
  type Effect,
  type ModelApplyMode,
  type RuntimePrepareArtifactProgress,
  type RuntimePrepareArtifactStage,
  type RuntimePrepareStage,
  type RuntimePrepareStatus,
  sanitizeJobError,
} from "@thermite/core/machine";
import type {
  AgentExtensionApprovalRecord,
  PluginHost,
  PluginManifest,
  PluginSql,
  RegisteredPluginSocket,
} from "@thermite/core/plugin";
import { type Capability, checkPolicyAccess } from "@thermite/core/policy";
import {
  PRICING_SETTING_KEY,
  type PricingSettings,
  resolvePricingSettings,
} from "@thermite/core/providers";
import {
  resolveSystemRegistriesSettings,
  type SystemRegistriesSettings,
  type SystemRegistryKey,
} from "@thermite/core/registries";
import {
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogStream,
  type ObservabilitySettings,
  parseLeadingStepId,
  resolveObservabilitySettings,
  scrubLogText,
} from "@thermite/core/telemetry";
import { WebSocketServer } from "ws";
import { assertNotInternalCaller } from "./auth/index.ts";
import type * as B from "./bus/index.ts";
import {
  authorizePluginEndpoint,
  createControlDoor,
  createRestHandler,
  flatHeaders,
  type GetActiveCampaignRevision,
  type GetActiveWorkerLaneIds,
  type GetBootstrapLog,
  type GetResearchSources,
  type OnLaneReset,
  type OnPluginInstall,
  type OnPluginSetEnabled,
  type OnPluginUninstall,
  type OnPruneMachineCache,
  type OnReverifyMachine,
  type OnRunCampaignUpdated,
  type OnSetMachineArtifactPlugins,
  type OnSetMachineArtifactStorage,
  type OnTerminalInput,
  type ResolveProviderHost,
  selectBestPluginEndpoint,
  type TestProviderInput,
  type TestProviderResult,
  toRouteAuthMeta,
} from "./door/index.ts";
import { loadAgentExtensionApprovals } from "./engine/agent-extensions.ts";
import { sanitizeJobStepResults } from "./engine/diagnostics.ts";
import { RunLiveBuffer } from "./engine/live-buffer.ts";
import {
  createGitCredentialStore,
  type GitCredentialStore,
  type GitPreflightCache,
} from "./git/index.ts";
import { createGitHttpHandler, createJobTokenStore, type JobTokenStore } from "./git-http.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./kb/index.ts";
import type { PluginSlugMutex } from "./plugins/loader.ts";
import { createProviderModelCache, type ProviderModelCache } from "./providers/cache.ts";
import {
  createProviderAuthCoordinator,
  createProviderStore,
  type ProviderAuthCoordinator,
  type ProviderStore,
} from "./providers/index.ts";
import {
  getReactorCausalMeta,
  type ReactorCausalMeta,
  runOutsideReactorAls,
} from "./record/event-reactors.ts";
import {
  type AttemptArtifactStore,
  type ControlRecord,
  createAttemptArtifactStore,
  createControlRecord,
  migrateControlDb,
} from "./record/index.ts";
import { createSystemRegistryClient, type SystemRegistryClient } from "./registries.ts";
import { createSecretsStore, type SecretsStore } from "./secrets.ts";
import {
  createLlmExchangeStore,
  createLogIngestWriter,
  createMetricRollupWriter,
  createTelemetryQueryStore,
  type LlmExchangeStore,
  type LogIngestWriter,
  type MetricRollupWriter,
  type TelemetryQueryStore,
} from "./telemetry/index.ts";
import { attachNatsWsProxy } from "./ws-proxy.ts";

type S = string;
type NUC = Omit<B.SyncUsersConfigOptions, "runners">;
type O1 = { sql: PluginSql; bus?: B.ControlBus; record?: ControlRecord; secrets?: SecretsStore };
type O2 = { secretKeyPath?: S; pluginHost?: PluginHost; host?: S; port?: number; natsUrl?: S };
type O3 = { wsFallbackUrl?: S; busCaPem?: S; natsWsUpstreamUrl?: S; natsWsPath?: S; reposDir?: S };
type Fx = (e: Effect, state: ControlState, causalMeta?: ReactorCausalMeta) => void | Promise<void>;
type O4 = { natsUsersConfig?: NUC; jobTokens?: JobTokenStore; noAuthLoopback?: boolean };
type O5 = {
  skipMigrate?: boolean;
  now?: () => number;
  onEffect?: Fx;
  executeEffect?: Fx;
  normalizeJobResult?: (msg: B.JobResultMessage, state: ControlState) => B.JobResultMessage;
  devDemoTokens?: () => Record<string, unknown>;
  portalDistDir?: S;
  dataDir?: S;
  controlRequestsDir?: S;
  providerStore?: ProviderStore;
  providerModelCache?: ProviderModelCache;
  providerAuthCoordinator?: ProviderAuthCoordinator;
  gitCredentialStore?: GitCredentialStore;
  gitPreflightCache?: GitPreflightCache;
  allowLoopbackGit?: boolean;
  resolveGitHost?: ResolveProviderHost;
  registryClient?: SystemRegistryClient;
  registryFetch?: typeof fetch;
  resolveRegistryHost?: ResolveProviderHost;
  allowLoopbackRegistryForTests?: boolean;
  registryRepoRoot?: S;
  bundledRegistryPaths?: Readonly<Partial<Record<SystemRegistryKey, S | null>>>;
  logIngestWriter?: LogIngestWriter;
  llmExchangeStore?: LlmExchangeStore;
  metricRollupWriter?: MetricRollupWriter;
  telemetryStore?: TelemetryQueryStore;
  attemptArtifacts?: AttemptArtifactStore;
  exportMaxBytes?: number;
  getObservabilitySettings?: () => ObservabilitySettings;
  onObservabilitySettingsUpdated?: (settings: ObservabilitySettings) => void;
  getPricingSettings?: () => PricingSettings;
  onPricingSettingsUpdated?: (settings: PricingSettings) => void;
  getAgentExtensionApprovals?: () => Promise<readonly AgentExtensionApprovalRecord[]>;
  oauthFetch?: typeof fetch;
  testProvider?: (input: TestProviderInput) => Promise<TestProviderResult>;
  resolveProviderHost?: ResolveProviderHost;
  onRunConfigUpdated?: (runId: S, applyMode?: ModelApplyMode) => void;
  onRunCampaignUpdated?: OnRunCampaignUpdated;
  kb?: KnowledgeStore;
  pluginsDir?: S | null;
  bundledPluginManifests?: readonly PluginManifest[];
  corePluginSlugs?: readonly S[];
  pluginMutex?: PluginSlugMutex;
  controlVersion?: S;
  onPluginInstall?: OnPluginInstall;
  onPluginUninstall?: OnPluginUninstall;
  onPluginSetEnabled?: OnPluginSetEnabled;
  onReverifyMachine?: OnReverifyMachine;
  onPruneMachineCache?: OnPruneMachineCache;
  onSetMachineArtifactStorage?: OnSetMachineArtifactStorage;
  onSetMachineArtifactPlugins?: OnSetMachineArtifactPlugins;
  onTerminalInput?: OnTerminalInput;
  onLaneReset?: OnLaneReset;
  getBootstrapLog?: GetBootstrapLog;
  getActiveCampaignRevision?: GetActiveCampaignRevision;
  getActiveWorkerLaneIds?: GetActiveWorkerLaneIds;
  getResearchSources?: GetResearchSources;
  liveBuffer?: RunLiveBuffer;
  installUrl?: S;
  appTarballUrl?: S;
};
export type ControlServerOptions = Readonly<O1 & O2 & O3 & O4 & O5>;
type S1 = { server: Server; url: S; port: number; natsUrl: S; wsFallbackUrl: S };
type S2 = { door: DoorExecutor; record: ControlRecord; sql: PluginSql; bus?: B.ControlBus };
type S3 = {
  kb: KnowledgeStore;
  secrets?: SecretsStore;
  providerStore?: ProviderStore;
  providerModelCache: ProviderModelCache;
  providerAuthCoordinator?: ProviderAuthCoordinator;
  gitCredentialStore?: GitCredentialStore;
  registryClient: SystemRegistryClient;
  logIngestWriter: LogIngestWriter;
  llmExchangeStore: LlmExchangeStore;
  metricRollupWriter: MetricRollupWriter;
  telemetryStore: TelemetryQueryStore;
  attemptArtifacts: AttemptArtifactStore;
  jobTokens: JobTokenStore;
  pluginHost?: PluginHost;
  machineTransports: ReadonlyMap<S, S>;
  liveBuffer: RunLiveBuffer;
  getAgentExtensionApprovals(): Promise<readonly AgentExtensionApprovalRecord[]>;
};
export type ControlServer = Readonly<S1 & S2 & S3 & { close(): Promise<void> }>;

const PREPARE_RUNTIME_RE = /^\[prepare_runtime\]\s+stage=([a-z_]+)(?:\s+(.*))?$/i;
export const PREPARE_EVENT_THROTTLE_MS = 2_000;

const VALID_ARTIFACT_STAGES = new Set<RuntimePrepareArtifactStage>([
  "pending",
  "downloading",
  "verifying",
  "cached",
  "failed",
]);
const VALID_STORAGE_TARGETS = new Set<ArtifactStorageTarget>(["container_volume", "runner_host"]);
const VALID_FAILED_FROM_STAGES = new Set<RuntimePrepareStage>([
  "prepare_artifacts",
  "prepare_image",
  "allocate_device",
  "verify_wall",
]);

export type ParsedPrepareRuntimeUpdate = Readonly<{
  status: RuntimePrepareStatus;
  stage: RuntimePrepareStage;
  image?: string;
  imageDigest?: string;
  cacheHit?: boolean;
  detail?: string;
  artifact?: RuntimePrepareArtifactProgress;
  storageTarget?: ArtifactStorageTarget;
}>;

function parseNonNegInt(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function parseNonNegNum(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function parsePrepareRuntimeLine(
  rawLine: string,
  opts?: Readonly<{ isPrepareRuntimeJob?: boolean }>,
): ParsedPrepareRuntimeUpdate | null {
  const m = PREPARE_RUNTIME_RE.exec(rawLine.trim());
  if (!m) return null;
  const rawStage = (m[1] ?? "").toLowerCase();
  const holdReadyForWallVerify = Boolean(opts?.isPrepareRuntimeJob);
  let status: RuntimePrepareStatus;
  let stage: RuntimePrepareStage;
  let cacheHit: boolean | undefined;
  if (rawStage === "prepare_artifacts") {
    status = "preparing";
    stage = "prepare_artifacts";
  } else if (rawStage === "preparing" || rawStage === "building" || rawStage === "pulling") {
    status = "preparing";
    stage = "prepare_image";
  } else if (rawStage === "allocate_device") {
    status = "preparing";
    stage = "allocate_device";
  } else if (rawStage === "verify_wall") {
    status = "preparing";
    stage = "verify_wall";
  } else if (rawStage === "cached") {
    status = holdReadyForWallVerify ? "preparing" : "ready";
    stage = holdReadyForWallVerify ? "verify_wall" : "ready";
    cacheHit = true;
  } else if (rawStage === "ready") {
    status = holdReadyForWallVerify ? "preparing" : "ready";
    stage = holdReadyForWallVerify ? "verify_wall" : "ready";
  } else if (rawStage === "failed") {
    status = "failed";
    stage = "prepare_image";
  } else {
    return null;
  }
  const rest = (m[2] ?? "").trim();
  let image: string | undefined;
  let imageDigest: string | undefined;
  let artifactSlug: string | undefined;
  let artifactProvider: string | undefined;
  let artifactStage: RuntimePrepareArtifactStage | undefined;
  let artifactDigest: string | undefined;
  let bytesDone: number | undefined;
  let bytesTotal: number | undefined;
  let rateBps: number | undefined;
  let storageTarget: ArtifactStorageTarget | undefined;
  const detailParts: string[] = [];
  if (rest) {
    const tokens = rest.split(/\s+/);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (tok.startsWith("image=")) {
        const v = tok.slice(6).trim();
        if (v) image = v;
      } else if (tok.startsWith("imageDigest=")) {
        const v = tok.slice(12).trim();
        if (v) imageDigest = v;
      } else if (tok.startsWith("digest=")) {
        const v = tok.slice(7).trim();
        if (v) {
          if (rawStage === "prepare_artifacts" || artifactSlug) artifactDigest = v;
          else imageDigest = v;
        }
      } else if (tok.startsWith("artifact=")) {
        const v = tok.slice(9).trim();
        if (v) artifactSlug = v;
      } else if (tok.startsWith("provider=")) {
        const v = tok.slice(9).trim();
        if (v) artifactProvider = v;
      } else if (tok.startsWith("artifactStage=")) {
        const v = tok.slice(14).trim().toLowerCase() as RuntimePrepareArtifactStage;
        if (VALID_ARTIFACT_STAGES.has(v)) artifactStage = v;
      } else if (tok.startsWith("storageTarget=")) {
        const v = tok.slice(14).trim().toLowerCase() as ArtifactStorageTarget;
        if (VALID_STORAGE_TARGETS.has(v)) storageTarget = v;
      } else if (tok.startsWith("bytesDone=")) {
        bytesDone = parseNonNegInt(tok.slice(10).trim());
      } else if (tok.startsWith("bytesTotal=")) {
        bytesTotal = parseNonNegInt(tok.slice(11).trim());
      } else if (tok.startsWith("rateBps=")) {
        rateBps = parseNonNegNum(tok.slice(8).trim());
      } else if (tok.startsWith("fromStage=")) {
        const fromStage = tok.slice(10).trim().toLowerCase() as RuntimePrepareStage;
        if (rawStage === "failed" && VALID_FAILED_FROM_STAGES.has(fromStage)) {
          stage = fromStage;
        }
      } else if (tok.startsWith("cached=") || tok.startsWith("cacheHit=")) {
        const v = tok
          .slice(tok.indexOf("=") + 1)
          .trim()
          .toLowerCase();
        if (v === "true" || v === "1") cacheHit = true;
        else if (v === "false" || v === "0") cacheHit = false;
      } else if (tok.startsWith("detail=")) {
        const tail = [tok.slice(7), ...tokens.slice(i + 1)].join(" ").trim();
        if (tail) detailParts.push(tail);
        break;
      } else {
        detailParts.push(tok);
      }
    }
  }
  if (rawStage === "failed" && artifactSlug) {
    stage = "prepare_artifacts";
  }
  const detail = sanitizeJobError(detailParts.join(" "), 240);
  let artifact: RuntimePrepareArtifactProgress | undefined;
  if (artifactSlug) {
    const resolvedArtStage: RuntimePrepareArtifactStage =
      rawStage === "failed"
        ? "failed"
        : (artifactStage ??
          (cacheHit === true
            ? "cached"
            : bytesDone !== undefined || bytesTotal !== undefined || rateBps !== undefined
              ? "downloading"
              : "pending"));
    artifact = {
      artifact: artifactSlug,
      ...(artifactProvider ? { provider: artifactProvider } : {}),
      stage: resolvedArtStage,
      ...(bytesDone !== undefined ? { bytesDone } : {}),
      ...(bytesTotal !== undefined ? { bytesTotal } : {}),
      ...(rateBps !== undefined ? { rateBps } : {}),
      ...(artifactDigest ? { digest: artifactDigest } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  return {
    status,
    stage,
    ...(image ? { image } : {}),
    ...(imageDigest ? { imageDigest } : {}),
    ...(cacheHit !== undefined ? { cacheHit } : {}),
    ...(detail ? { detail } : {}),
    ...(artifact ? { artifact } : {}),
    ...(storageTarget ? { storageTarget } : {}),
  };
}

const DEFAULT_PLUGIN_WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const writeErr = (res: ServerResponse, status: number, code: S, message: S) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { code, message, status } }));
};
const endWs = (s: Duplex, st: S) => {
  if (!s.destroyed) s.end(`HTTP/1.1 ${st}\r\n\r\n`);
};
function isAllowedWsOrigin(req: IncomingMessage, requireOrigin = false): boolean {
  const raw = req.headers.origin;
  const origin = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!origin) return !requireOrigin;
  if (origin === "null") return false;
  const host = (Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host)
    ?.trim()
    .toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}
function parseRequestedWsProtocols(req: IncomingMessage): Set<S> {
  const raw = req.headers["sec-websocket-protocol"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = new Set<S>();
  for (const item of list) {
    for (const part of item.split(",")) {
      const p = part.trim();
      if (p) out.add(p);
    }
  }
  return out;
}
function negotiateWsSubprotocol(
  requested: ReadonlySet<S>,
  supported: readonly S[] | undefined,
): S | false {
  if (!supported?.length || requested.size === 0) return false;
  for (const proto of supported) {
    if (requested.has(proto)) return proto;
  }
  return false;
}
function toWsMessagePayload(raw: Buffer | ArrayBuffer | Buffer[], bin: boolean): S | Uint8Array {
  if (bin) {
    if (Buffer.isBuffer(raw)) return raw;
    if (Array.isArray(raw)) return Buffer.concat(raw);
    return Buffer.from(raw);
  }
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}
function attachPluginWs(
  server: Server,
  host: PluginHost | undefined,
  wsPath: S,
  proxied: boolean,
  authCtx: { sql: PluginSql; noAuthLoopback: boolean; now: () => number },
) {
  const matchedSocketByReq = new WeakMap<IncomingMessage, RegisteredPluginSocket>();
  const wssByMaxPayload = new Map<number, WebSocketServer>();
  const getWss = (maxPayload: number): WebSocketServer => {
    let wss = wssByMaxPayload.get(maxPayload);
    if (!wss) {
      wss = new WebSocketServer({
        noServer: true,
        maxPayload,
        handleProtocols: (protocols, req) =>
          negotiateWsSubprotocol(protocols, matchedSocketByReq.get(req)?.subprotocols),
      });
      wssByMaxPayload.set(maxPayload, wss);
    }
    return wss;
  };
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\"))
      return endWs(socket, "400 Bad Request");
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://localhost");
    } catch {
      return endWs(socket, "400 Bad Request");
    }
    const p = parsedUrl.pathname;
    if (proxied && p === wsPath) return;
    if (!host || !p.startsWith("/v1/plugins/")) return endWs(socket, "404 Not Found");
    try {
      assertNotInternalCaller(req);
    } catch {
      return endWs(socket, "403 Forbidden");
    }
    let matched: { ep: RegisteredPluginSocket; params: Record<S, S> } | null;
    try {
      matched = selectBestPluginEndpoint(host.sockets.values(), p);
    } catch {
      return endWs(socket, "400 Bad Request");
    }
    if (!matched) return endWs(socket, "404 Not Found");
    const { ep, params } = matched;
    if (!ep.auth) return endWs(socket, "403 Forbidden");
    if (ep.auth !== "public" && !isAllowedWsOrigin(req, false))
      return endWs(socket, "403 Forbidden");
    const query = Object.fromEntries(parsedUrl.searchParams);
    const queryToken = parsedUrl.searchParams.get("token") ?? undefined;
    void (async () => {
      let pluginAuth: Awaited<ReturnType<typeof authorizePluginEndpoint>>;
      try {
        pluginAuth = await authorizePluginEndpoint(
          req,
          authCtx.sql,
          { noAuthLoopback: authCtx.noAuthLoopback, nowMs: authCtx.now() },
          ep.auth,
          ep.pluginName,
          {
            acceptJupyterToken: ep.acceptJupyterToken === true,
            deferScopeToHandler: ep.deferScopeToHandler === true,
            ...(queryToken !== undefined ? { queryToken } : {}),
          },
        );
      } catch (err) {
        if (isThermiteError(err) && err.code === "UNAUTHORIZED")
          return endWs(socket, "401 Unauthorized");
        return endWs(socket, "403 Forbidden");
      }
      if (
        ep.auth !== "public" &&
        pluginAuth?.grant?.id.startsWith("session:") &&
        !isAllowedWsOrigin(req, true)
      ) {
        return endWs(socket, "403 Forbidden");
      }
      const negotiatedSubprotocol = negotiateWsSubprotocol(
        parseRequestedWsProtocols(req),
        ep.subprotocols,
      );
      if (pluginAuth?.grant) {
        const authLabel =
          ep.auth === "owner"
            ? "owner"
            : typeof ep.auth === "object" && ep.auth !== null
              ? ep.auth.capability
              : String(ep.auth ?? "unknown");
        const scope = {
          actor: pluginAuth.principalId,
          method: "WS",
          path: p,
          pluginName: ep.pluginName,
          auth: authLabel,
          ...(negotiatedSubprotocol ? { subprotocol: negotiatedSubprotocol } : {}),
        };
        await authCtx.sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope) VALUES (${new Date(pluginAuth.nowMs).toISOString()},${`plugin.socket.${ep.pluginName}`},${authLabel},${pluginAuth.principalId},${pluginAuth.grant.principalKind},${pluginAuth.grant.id},${true},${null},${JSON.stringify(scope)}::jsonb)`.catch(
          () => {},
        );
      }
      if (socket.destroyed) return;
      matchedSocketByReq.set(req, ep);
      const maxPayload = ep.maxPayloadBytes ?? DEFAULT_PLUGIN_WS_MAX_PAYLOAD_BYTES;
      getWss(maxPayload).handleUpgrade(req, socket, head, (ws) => {
        const ac = new AbortController();
        ws.on("error", () => {
          ac.abort();
        });
        ws.on("close", () => ac.abort());
        const sock = {
          send: (d: S | Uint8Array) => ws.send(d),
          close: (c?: number, r?: S) => ws.close(c, r),
          onMessage: (cb: (d: S | Uint8Array) => void) =>
            ws.on("message", (raw, bin) =>
              cb(toWsMessagePayload(raw as Buffer | ArrayBuffer | Buffer[], bin)),
            ),
          onClose: (cb: () => void) => ws.on("close", cb),
        };
        const routeAuth = toRouteAuthMeta(pluginAuth);
        const hasCapability = (cap: Capability): boolean =>
          Boolean(
            pluginAuth?.grant &&
              checkPolicyAccess(pluginAuth.grant, cap, authCtx.now(), {
                installedPluginPrefixes: [ep.pluginName],
                ...(pluginAuth.callerKind ? { callerKind: pluginAuth.callerKind } : {}),
              }).ok,
          );
        const out = ep.handler(sock, {
          path: p,
          headers: flatHeaders(req),
          signal: ac.signal,
          params,
          query,
          ...(routeAuth ? { auth: routeAuth } : {}),
          ...(pluginAuth?.grant ? { grant: pluginAuth.grant } : {}),
          hasCapability,
          ...(ws.protocol ? { subprotocol: ws.protocol } : {}),
        });
        void Promise.resolve(out).catch(() => ws.close(1011));
      });
    })();
  };
  server.on("upgrade", onUpgrade);
  return async () => {
    server.off("upgrade", onUpgrade);
    await Promise.all(
      [...wssByMaxPayload.values()].map(
        (wss) => new Promise<void>((resolve) => wss.close(() => resolve())),
      ),
    );
    wssByMaxPayload.clear();
  };
}
export async function createControlServer(opts: ControlServerOptions): Promise<ControlServer> {
  const { sql, bus, pluginHost, busCaPem, reposDir } = opts;
  const now = opts.now ?? Date.now;
  if (!opts.skipMigrate) await migrateControlDb(sql);
  const kp = opts.secretKeyPath;
  const secrets = opts.secrets ?? (kp ? await createSecretsStore(sql, kp) : undefined);
  const providerStore =
    opts.providerStore ?? (secrets ? createProviderStore(sql, secrets) : undefined);
  const gitCredentialStore =
    opts.gitCredentialStore ?? (secrets ? createGitCredentialStore(sql, secrets) : undefined);
  const providerModelCache =
    opts.providerModelCache ??
    createProviderModelCache({
      now,
      ...(opts.resolveProviderHost ? { resolveHost: opts.resolveProviderHost } : {}),
    });
  const providerAuthCoordinator =
    opts.providerAuthCoordinator ??
    (providerStore
      ? createProviderAuthCoordinator({
          providerStore,
          modelCache: providerModelCache,
          fetch: opts.oauthFetch,
          now,
        })
      : undefined);
  let localObsSettings = resolveObservabilitySettings();
  if (!opts.getObservabilitySettings) {
    const [obsRow] = await sql<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = 'observability'
    `.catch(() => []);
    if (obsRow) {
      let parsed: unknown = obsRow.value;
      if (typeof parsed === "string") {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          parsed = undefined;
        }
      }
      localObsSettings = resolveObservabilitySettings(parsed);
    }
  }
  const getObservabilitySettings = (): ObservabilitySettings =>
    opts.getObservabilitySettings ? opts.getObservabilitySettings() : localObsSettings;
  const onObservabilitySettingsUpdated = (next: ObservabilitySettings) => {
    localObsSettings = next;
    opts.onObservabilitySettingsUpdated?.(next);
  };
  let localPricingSettings: PricingSettings = resolvePricingSettings();
  if (!opts.getPricingSettings) {
    const [pricingRow] = await sql<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = ${PRICING_SETTING_KEY}
    `.catch(() => []);
    if (pricingRow) {
      let parsed: unknown = pricingRow.value;
      if (typeof parsed === "string") {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          parsed = undefined;
        }
      }
      localPricingSettings = resolvePricingSettings(parsed);
    }
  }
  const getPricingSettings = (): PricingSettings =>
    opts.getPricingSettings ? opts.getPricingSettings() : localPricingSettings;
  const onPricingSettingsUpdated = (next: PricingSettings) => {
    localPricingSettings = next;
    opts.onPricingSettingsUpdated?.(next);
  };
  const ownsLogIngest = !opts.logIngestWriter;
  const logIngestWriter =
    opts.logIngestWriter ??
    createLogIngestWriter({
      sql,
      getSettings: getObservabilitySettings,
      now,
    });
  const ownsLlmStore = !opts.llmExchangeStore;
  const llmExchangeStore =
    opts.llmExchangeStore ??
    createLlmExchangeStore({
      sql,
      getSettings: getObservabilitySettings,
      getPricingSettings,
      now,
    });
  const ownsMetricRollup = !opts.metricRollupWriter;
  const metricRollupWriter =
    opts.metricRollupWriter ??
    createMetricRollupWriter({
      sql,
      now,
    });
  const telemetryStore =
    opts.telemetryStore ??
    createTelemetryQueryStore({
      sql,
      getSettings: getObservabilitySettings,
      getPricingSettings,
      now,
    });
  const attemptArtifacts =
    opts.attemptArtifacts ??
    createAttemptArtifactStore({
      sql,
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    });
  const domainEventListeners = new Set<(entry: LogEntry) => void>();
  const subscribeLiveDomainEvents = (listener: (entry: LogEntry) => void) => {
    domainEventListeners.add(listener);
    return () => {
      domainEventListeners.delete(listener);
    };
  };
  const emitPersistedDomainEvents = (ef: Effect, state: ControlState) => {
    if (domainEventListeners.size === 0 || ef.kind !== "persist_pg") return;
    for (const stored of ef.events) {
      const ev = stored.event as Record<string, unknown>;
      const evType = typeof ev.type === "string" ? ev.type : "event";
      const runId = typeof ev.runId === "string" ? ev.runId : null;
      const machineId = typeof ev.machineId === "string" ? ev.machineId : null;
      const attemptId = typeof ev.attemptId === "string" ? ev.attemptId : null;
      const jobId = typeof ev.jobId === "string" ? ev.jobId : null;
      const laneId = typeof ev.laneId === "string" ? ev.laneId : null;
      const campaignId = runId ? (state.runs[runId]?.campaignId ?? null) : null;
      const outcome =
        typeof ev.outcome === "string"
          ? ev.outcome
          : ev.verdict && typeof ev.verdict === "object" && "outcome" in ev.verdict
            ? String((ev.verdict as { outcome?: unknown }).outcome ?? "") || null
            : null;
      const level: LogLevel =
        evType.includes("failed") ||
        evType.includes("error") ||
        outcome === "crash_infra" ||
        outcome === "invalid"
          ? "error"
          : evType.includes("paused") || evType.includes("blocked") || outcome === "timeout"
            ? "warn"
            : "info";
      const detail =
        typeof ev.error === "string"
          ? ev.error
          : typeof ev.summary === "string"
            ? ev.summary
            : typeof ev.reason === "string"
              ? ev.reason
              : "";
      const frame: LogEntry = {
        id: `ev:${stored.seq}`,
        atMs: stored.at,
        seq: stored.seq,
        source: "domain_event",
        stream: "event",
        level,
        runId,
        campaignId,
        attemptId,
        jobId,
        stepId: null,
        machineId,
        laneId,
        modelId: null,
        providerId: null,
        requestId: null,
        outcome,
        message: scrubLogText(detail ? `${evType}: ${detail}` : evType),
        meta: { type: evType },
      };
      for (const fn of domainEventListeners) {
        try {
          fn(frame);
        } catch {
          // Isolate live SSE listener errors.
        }
      }
    }
  };
  let activeCausalMeta: ReactorCausalMeta | undefined;
  const rawRecord =
    opts.record ??
    (await createControlRecord({
      sql,
      bus,
      now,
      onEffect: (ef, st) =>
        runOutsideReactorAls(() => {
          emitPersistedDomainEvents(ef, st);
          return opts.onEffect?.(ef, st, activeCausalMeta);
        }),
      ...(opts.executeEffect
        ? {
            executeEffect: (ef, st) =>
              runOutsideReactorAls(() => opts.executeEffect?.(ef, st, activeCausalMeta)),
          }
        : {}),
    }));
  let dispatchTail: Promise<void> = Promise.resolve();
  const settleDispatchTail = (): void => undefined;
  const record: ControlRecord = opts.record
    ? opts.record
    : {
        sql: rawRecord.sql,
        getState: () => rawRecord.getState(),
        listEvents: (sinceSeq) => rawRecord.listEvents(sinceSeq),
        dispatch(event) {
          const causalMeta = getReactorCausalMeta();
          const next = runOutsideReactorAls(() =>
            dispatchTail.then(async () => {
              activeCausalMeta = causalMeta;
              try {
                return await rawRecord.dispatch(event);
              } finally {
                activeCausalMeta = undefined;
              }
            }),
          );
          dispatchTail = next.then(settleDispatchTail, settleDispatchTail);
          return next;
        },
      };
  const kb =
    opts.kb ??
    createKnowledgeStore({
      sql,
      pluginHost,
      bus,
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    });
  const gitSigningKey = secrets?.deriveSubkey?.("wire-git-token-v1");
  const jobTokens =
    opts.jobTokens ??
    createJobTokenStore({
      now,
      ...(gitSigningKey ? { signingKey: gitSigningKey } : {}),
      isJobFinished: (jobId) => record.getState().jobs[jobId]?.status === "finished",
    });
  const git =
    reposDir &&
    createGitHttpHandler({
      reposDir,
      validateToken: jobTokens.validate,
      sql,
      resolveRun: (runId) => {
        const r = record.getState().runs[runId];
        if (!r) return null;
        return {
          runId: r.runId,
          campaignId: r.campaignId,
          ...(r.repoId ? { repoId: r.repoId } : {}),
        };
      },
      now,
    });
  const natsUrl = opts.natsUrl ?? "nats://127.0.0.1:4222";
  const [wsPath, host] = [opts.natsWsPath ?? "/nats", opts.host ?? "127.0.0.1"];
  const mt = new Map<S, S>();
  const noAuthLoopback = opts.noAuthLoopback ?? process.env.THERMITE_NO_AUTH_LOOPBACK === "1";
  let rest: ReturnType<typeof createRestHandler> | null = null;
  const server = createServer((req, res) => {
    void (async () => {
      if ((git && (await git(req, res))) || (rest && (await rest(req, res)))) return;
      writeErr(res, 404, "NOT_FOUND", "Route not found.");
    })().catch((e) => {
      if (!res.headersSent)
        writeErr(res, 500, "INTERNAL", e instanceof Error ? e.message : "Error");
    });
  });
  const up = opts.natsWsUpstreamUrl;
  const wOpts = up ? { upstreamUrl: up, path: wsPath, upstreamCaPem: busCaPem } : null;
  const wsProxy = wOpts ? attachNatsWsProxy(server, wOpts) : null;
  const closePluginWs = attachPluginWs(server, pluginHost, wsPath, wsProxy !== null, {
    sql,
    noAuthLoopback,
    now,
  });
  const liveBuffer = opts.liveBuffer ?? new RunLiveBuffer();
  const doorBus: B.ControlBus | undefined =
    bus && !opts.liveBuffer
      ? {
          ...bus,
          ...(bus.natsAdmin ? { natsAdmin: bus.natsAdmin } : {}),
          ...(bus.notebookBus ? { notebookBus: bus.notebookBus } : {}),
          publishLive: (subject, payload) => {
            const seq = liveBuffer.recordSubject(subject, payload, now());
            const wirePayload =
              seq !== undefined && payload && typeof payload === "object" && !Array.isArray(payload)
                ? { ...(payload as Record<string, unknown>), liveSeq: seq }
                : payload;
            return bus.publishLive(subject, wirePayload);
          },
        }
      : bus;
  const subs: B.SubscriptionHandle[] = [];
  type PrepareThrottleEntry = {
    jobId?: S;
    lastEmitAt?: number;
    lastStage?: RuntimePrepareStage;
    lastStatus?: RuntimePrepareStatus;
    storageTarget?: ArtifactStorageTarget;
    artifacts: Map<S, RuntimePrepareArtifactProgress>;
    partialByStream: Map<S, S>;
  };
  const MAX_PREPARE_PARTIAL_BYTES = 16_384;
  const prepareThrottle = new Map<S, PrepareThrottleEntry>();
  const seenControlLaneJobs = new Set<S>();
  if (bus) {
    const onJob = async (rawMsg: B.JobResultMessage) => {
      const normalized = opts.normalizeJobResult
        ? opts.normalizeJobResult(rawMsg, record.getState())
        : rawMsg;
      const {
        exitCode: _e,
        cacheReclaimedBytes: _cr,
        devices: _devs,
        deviceProbes: _dp,
        runtimeCapabilities: _rc,
        artifacts: _art,
        artifactOpData: _aod,
        hiddenFeedbackCategory: _hfc,
        errorCode: _ec,
        error: rawError,
        ...m
      } = normalized;
      const finishedJob = record.getState().jobs[m.jobId];
      const isPrepJob =
        m.jobId.includes(":prep_") ||
        finishedJob?.laneId === "prepare-runtime" ||
        finishedJob?.executionRole === "prepare";
      if (isPrepJob && m.outcome === "ok") {
        const finishedRunId = finishedJob?.runId ?? /^job:([^:]+):/.exec(m.jobId)?.[1];
        if (finishedRunId) {
          prepareThrottle.delete(`${finishedRunId}:${m.machineId}`);
          prepareThrottle.delete(finishedRunId);
        }
      }
      const error = sanitizeJobError(rawError);
      const stepResults = sanitizeJobStepResults(m.stepResults);
      const { stepResults: _dropStepResults, ...mRest } = m;
      const ev = {
        type: "job.finished" as const,
        ...mRest,
        ...(error !== undefined ? { error } : {}),
        ...(stepResults !== undefined ? { stepResults } : {}),
      };
      const res = await record.dispatch(ev);
      await logIngestWriter.markStreamOutcome(`job:${m.jobId}`, m.outcome, now()).catch(() => {});
      const persisted = res.effects.some((ef) => ef.kind === "persist_pg");
      const isUntrackedControlJob =
        finishedJob === undefined &&
        (m.jobId.startsWith("self_test:") ||
          m.jobId.startsWith("prune_cache:") ||
          m.jobId.startsWith("artifact_op:"));
      const shouldEmitUntracked = isUntrackedControlJob && !seenControlLaneJobs.has(m.jobId);
      if (shouldEmitUntracked) {
        seenControlLaneJobs.add(m.jobId);
        if (seenControlLaneJobs.size > 512) {
          const oldest = seenControlLaneJobs.values().next().value;
          if (oldest !== undefined) seenControlLaneJobs.delete(oldest);
        }
      }
      if (pluginHost && ((persisted && !opts.executeEffect) || shouldEmitUntracked)) {
        await Promise.resolve()
          .then(() => pluginHost.emitEvent(ev))
          .catch(() => {});
      }
    };
    const onHb = async ({
      at: _a,
      transport,
      bootId: rawBootId,
      runnerVersion: rawRunnerVersion,
      ...m
    }: B.MachineHeartbeatMessage) => {
      const t = typeof transport === "string" ? transport.trim() : "";
      if (t && t.length <= 64) mt.set(m.machineId, t);
      else mt.delete(m.machineId);
      const bootId = typeof rawBootId === "string" ? rawBootId.trim().slice(0, 128) : "";
      const cleanRv = typeof rawRunnerVersion === "string" ? rawRunnerVersion.trim() : "";
      const runnerVersion = cleanRv && cleanRv.length <= 64 ? cleanRv : undefined;
      // Dispatch persisted machine.version_updated BEFORE ephemeral machine.heartbeat so
      // reduce() observes the version change and persists it to thermite_events for replay.
      const currentMachine = record.getState().machines[m.machineId];
      if (
        runnerVersion &&
        currentMachine &&
        currentMachine.status !== "retired" &&
        runnerVersion !== currentMachine.runnerVersion
      ) {
        const verEv = {
          type: "machine.version_updated" as const,
          machineId: m.machineId,
          runnerVersion,
        };
        await record.dispatch(verEv);
        if (pluginHost && !opts.executeEffect) {
          await Promise.resolve()
            .then(() => pluginHost.emitEvent(verEv))
            .catch(() => {});
        }
      }
      const ev = {
        type: "machine.heartbeat" as const,
        ...m,
        ...(bootId ? { bootId } : {}),
        ...(runnerVersion ? { runnerVersion } : {}),
      };
      await record.dispatch(ev);
      metricRollupWriter.recordMachineHeartbeat({
        machineId: m.machineId,
        atMs: now(),
        devices: m.devices,
        activeJobsCount: m.activeJobs.length,
      });
      if (pluginHost) {
        await Promise.resolve()
          .then(() => pluginHost.emitEvent(ev))
          .catch(() => {});
      }
    };
    const onJobLive = async (liveMsg: B.LiveMessage) => {
      const d = liveMsg.data;
      if (!d || typeof d !== "object" || Array.isArray(d)) return;
      const recObj = d as Record<string, unknown>;
      const jobId = typeof recObj.jobId === "string" ? recObj.jobId : "";
      const text = typeof recObj.data === "string" ? recObj.data : "";
      if (!jobId || !text) return;
      const curStateNow = record.getState();
      const job = curStateNow.jobs[jobId];
      const isSystemJobId =
        jobId.startsWith("self_test:") ||
        jobId.startsWith("prune_cache:") ||
        jobId.startsWith("artifact_op:");
      const rawRunId =
        job?.runId ??
        (typeof recObj.runId === "string" && recObj.runId ? recObj.runId : undefined) ??
        (() => {
          const m = /^job:([^:]+):/.exec(jobId);
          const candidate = m?.[1];
          return candidate && curStateNow.runs[candidate] ? candidate : undefined;
        })();
      const isSystemJob = isSystemJobId || rawRunId === "system";
      const runId = isSystemJob ? null : (rawRunId ?? null);
      if (!runId && !isSystemJob) return;
      const campaignId = runId ? (curStateNow.runs[runId]?.campaignId ?? null) : null;
      const attemptId = job?.attemptId ?? null;
      const laneId = job?.laneId ?? null;
      const jobKind = job?.kind;
      const executionRole =
        typeof recObj.executionRole === "string" && recObj.executionRole
          ? recObj.executionRole
          : job?.executionRole;
      const machineId =
        (typeof recObj.machineId === "string" && recObj.machineId
          ? recObj.machineId
          : job?.machineId) ?? null;
      const rawStepId =
        typeof recObj.stepId === "string" && recObj.stepId.trim()
          ? recObj.stepId.trim()
          : undefined;
      const stepId = rawStepId ?? parseLeadingStepId(text);
      const seq =
        typeof recObj.seq === "number" && Number.isFinite(recObj.seq)
          ? Math.trunc(recObj.seq)
          : undefined;
      const rawStream = typeof recObj.stream === "string" ? recObj.stream : undefined;
      const logStream: LogStream =
        rawStream === "stderr" ? "stderr" : rawStream === "system" ? "system" : "stdout";
      const atMs =
        typeof recObj.atMs === "number" && Number.isFinite(recObj.atMs)
          ? Math.trunc(recObj.atMs)
          : liveMsg.at;
      const isPrepareRuntimeJob =
        jobId.includes(":prep_") ||
        job?.laneId === "prepare-runtime" ||
        executionRole === "prepare";
      const isBaselineJob =
        job?.laneId === "epoch-baseline" || executionRole === "baseline" || /:eb_\d+/.test(jobId);
      const source: LogSource = isSystemJob
        ? "system_log"
        : isPrepareRuntimeJob
          ? "prepare_log"
          : "attempt_log";
      const logMeta: Record<string, unknown> = {
        ...(jobKind ? { jobKind } : {}),
        ...(executionRole ? { executionRole } : {}),
      };
      logIngestWriter.push({
        streamId: `job:${jobId}`,
        source,
        stream: logStream,
        runId,
        campaignId,
        attemptId,
        jobId,
        stepId: stepId ?? null,
        machineId,
        laneId,
        text,
        atMs,
        ...(Object.keys(logMeta).length ? { meta: logMeta } : {}),
      });
      if (!runId) return;
      void doorBus
        ?.publishLive(runLiveSubject(runId, "job"), {
          jobId,
          runId,
          ...(campaignId ? { campaignId } : {}),
          ...(machineId ? { machineId } : {}),
          ...(attemptId ? { attemptId } : {}),
          ...(laneId ? { laneId } : {}),
          ...(jobKind ? { jobKind } : {}),
          ...(executionRole ? { executionRole } : {}),
          ...(stepId ? { stepId } : {}),
          ...(rawStream ? { stream: rawStream } : {}),
          ...(seq !== undefined ? { seq } : {}),
          data: text,
          at: liveMsg.at,
        })
        .catch(() => {});
      const curRunForPrep = curStateNow.runs[runId];
      const isRunStartupPending =
        curRunForPrep?.startup !== undefined && curRunForPrep.startup.stage !== "ready";
      const hasPendingArtifactSync = curRunForPrep?.pendingArtifactSync !== undefined;
      const allowRuntimePrepareParsing =
        isPrepareRuntimeJob || (isBaselineJob && (isRunStartupPending || hasPendingArtifactSync));
      if (!allowRuntimePrepareParsing) return;
      const prepEpochMatch = /:prep_(\d+)_/.exec(jobId);
      const jobAttemptEpoch = job?.attemptId
        ? curStateNow.attempts[job.attemptId]?.judgeEpoch
        : undefined;
      const prepJudgeEpoch = prepEpochMatch?.[1]
        ? Number.parseInt(prepEpochMatch[1], 10)
        : (jobAttemptEpoch ?? curStateNow.runs[runId]?.judgeEpoch);
      const throttleKey = machineId ? `${runId}:${machineId}` : runId;
      const streamKey = typeof recObj.stream === "string" && recObj.stream ? recObj.stream : "out";
      let entry = prepareThrottle.get(throttleKey);
      if (!entry) {
        entry = { jobId, artifacts: new Map(), partialByStream: new Map() };
        prepareThrottle.set(throttleKey, entry);
      } else if (entry.jobId && entry.jobId !== jobId) {
        entry.jobId = jobId;
        entry.lastEmitAt = undefined;
        entry.lastStage = undefined;
        entry.lastStatus = undefined;
        entry.storageTarget = undefined;
        entry.artifacts.clear();
        entry.partialByStream.clear();
      }
      const prevPartial = entry.partialByStream.get(streamKey) ?? "";
      const combined = prevPartial + text;
      const parts = combined.split(/\r?\n/);
      const tail = parts.pop() ?? "";
      if (tail.length === 0) {
        entry.partialByStream.delete(streamKey);
      } else if (Buffer.byteLength(tail, "utf8") > MAX_PREPARE_PARTIAL_BYTES) {
        entry.partialByStream.delete(streamKey);
      } else {
        entry.partialByStream.set(streamKey, tail);
      }
      for (const line of parts) {
        const parsed = parsePrepareRuntimeLine(line, { isPrepareRuntimeJob });
        if (!parsed) continue;
        const latestRunForPrep = record.getState().runs[runId];
        const latestPrep = latestRunForPrep?.runtimePrepare;
        const prepAlreadyReady =
          latestPrep?.status === "ready" &&
          (latestPrep.judgeEpoch === undefined ||
            prepJudgeEpoch === undefined ||
            latestPrep.judgeEpoch === prepJudgeEpoch);
        if (
          prepAlreadyReady &&
          parsed.status === "preparing" &&
          ((!isPrepareRuntimeJob && latestRunForPrep?.pendingArtifactSync === undefined) ||
            (latestRunForPrep?.pendingArtifactSync === undefined &&
              (parsed.artifact?.stage === "cached" || parsed.cacheHit === true)))
        ) {
          continue;
        }
        if (
          parsed.status === "preparing" &&
          (entry.lastStatus === "ready" || entry.lastStatus === "failed")
        ) {
          entry.artifacts.clear();
          entry.storageTarget = undefined;
        }
        if (parsed.storageTarget) entry.storageTarget = parsed.storageTarget;
        if (parsed.artifact) {
          const prevArt = entry.artifacts.get(parsed.artifact.artifact);
          entry.artifacts.set(parsed.artifact.artifact, {
            ...(prevArt ?? {}),
            ...parsed.artifact,
          });
        }
        const curNow = now();
        const isTransition =
          entry.lastEmitAt === undefined ||
          entry.lastStatus !== parsed.status ||
          entry.lastStage !== parsed.stage;
        const intervalElapsed =
          entry.lastEmitAt === undefined || curNow - entry.lastEmitAt >= PREPARE_EVENT_THROTTLE_MS;
        if (!isTransition && !intervalElapsed) continue;
        entry.lastEmitAt = curNow;
        entry.lastStatus = parsed.status;
        entry.lastStage = parsed.stage;
        const { artifact: _dropArt, ...evBase } = parsed;
        const mergedArtifacts =
          entry.artifacts.size > 0 ? [...entry.artifacts.values()] : undefined;
        await record
          .dispatch({
            type: "run.runtime_prepare_updated",
            runId,
            ...(machineId ? { machineId } : {}),
            ...(prepJudgeEpoch !== undefined && Number.isFinite(prepJudgeEpoch)
              ? { judgeEpoch: prepJudgeEpoch }
              : {}),
            clearPendingArtifactSync: false,
            ...evBase,
            ...(entry.storageTarget ? { storageTarget: entry.storageTarget } : {}),
            ...(mergedArtifacts ? { artifacts: mergedArtifacts } : {}),
          })
          .catch(() => {});
        if (!isPrepareRuntimeJob && (parsed.status === "ready" || parsed.status === "failed")) {
          entry.artifacts.clear();
        }
      }
    };
    subs.push(
      await bus.subscribeJobResults(onJob),
      await bus.subscribeHeartbeats(onHb),
      await bus.subscribeLive("t.machine.*.job.*.live", onJobLive),
    );
  }
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(opts.port ?? 8800, host, () => {
      server.off("error", rej);
      res();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  const wsHost =
    host === "0.0.0.0" ? "127.0.0.1" : host === "::" || host === "[::]" ? "[::1]" : urlHost;
  const wsFallbackUrl = opts.wsFallbackUrl?.trim() || `ws://${wsHost}:${port}${wsPath}`;
  const loadRegistriesSettings = async (): Promise<SystemRegistriesSettings> => {
    const [row] = await sql<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = 'registries'
    `;
    let raw: unknown;
    if (row !== undefined) {
      if (typeof row.value === "string") {
        try {
          raw = JSON.parse(row.value) as unknown;
        } catch {
          raw = undefined;
        }
      } else {
        raw = row.value;
      }
    }
    return resolveSystemRegistriesSettings(raw);
  };
  const registryClient =
    opts.registryClient ??
    createSystemRegistryClient({
      getSettings: loadRegistriesSettings,
      now,
      ...(opts.registryFetch ? { fetch: opts.registryFetch } : {}),
      ...(opts.resolveRegistryHost ? { resolveHost: opts.resolveRegistryHost } : {}),
      allowLoopback: opts.allowLoopbackRegistryForTests === true,
      ...(opts.registryRepoRoot ? { repoRoot: opts.registryRepoRoot } : {}),
      ...(opts.bundledRegistryPaths ? { bundledPaths: opts.bundledRegistryPaths } : {}),
      ...(opts.controlVersion ? { localVersion: opts.controlVersion } : {}),
    });
  const getAgentExtensionApprovals =
    opts.getAgentExtensionApprovals ?? (() => loadAgentExtensionApprovals(sql));
  const d1 = { record, sql, bus: doorBus, kb, pluginHost, natsUrl, machineTransports: mt };
  const door = createControlDoor({
    ...d1,
    getAgentExtensionApprovals,
    wsFallbackUrl,
    busCaPem,
    dataDir: opts.dataDir,
    reposDir,
    controlRequestsDir: opts.controlRequestsDir,
    natsUsersConfig: opts.natsUsersConfig,
    providerStore,
    providerModelCache,
    providerAuthCoordinator,
    gitCredentialStore,
    gitPreflightCache: opts.gitPreflightCache,
    allowLoopbackGit: opts.allowLoopbackGit,
    resolveGitHost: opts.resolveGitHost ?? opts.resolveProviderHost,
    registryClient,
    registryFetch: opts.registryFetch,
    resolveRegistryHost: opts.resolveRegistryHost,
    allowLoopbackRegistryForTests: opts.allowLoopbackRegistryForTests === true,
    secrets,
    controlVersion: opts.controlVersion,
    pluginMutex: opts.pluginMutex,
    telemetryStore,
    attemptArtifacts,
    getObservabilitySettings,
    onObservabilitySettingsUpdated,
    getPricingSettings,
    onPricingSettingsUpdated,
    resolveProviderHost: opts.resolveProviderHost,
    onRunConfigUpdated: opts.onRunConfigUpdated,
    onRunCampaignUpdated: opts.onRunCampaignUpdated,
    pluginsDir: opts.pluginsDir,
    bundledPluginManifests: opts.bundledPluginManifests,
    corePluginSlugs: opts.corePluginSlugs,
    onPluginInstall: opts.onPluginInstall,
    onPluginUninstall: opts.onPluginUninstall,
    onPluginSetEnabled: opts.onPluginSetEnabled,
    onReverifyMachine: opts.onReverifyMachine,
    onPruneMachineCache: opts.onPruneMachineCache,
    onSetMachineArtifactStorage: opts.onSetMachineArtifactStorage,
    onSetMachineArtifactPlugins: opts.onSetMachineArtifactPlugins,
    onTerminalInput: opts.onTerminalInput,
    onLaneReset: opts.onLaneReset,
    getBootstrapLog: opts.getBootstrapLog,
    getActiveCampaignRevision: opts.getActiveCampaignRevision,
    getActiveWorkerLaneIds: opts.getActiveWorkerLaneIds,
    getResearchSources: opts.getResearchSources,
    now,
    installUrl: opts.installUrl,
    appTarballUrl: opts.appTarballUrl,
  });
  const r1 = {
    door,
    sql,
    bus: doorBus,
    pluginHost,
    providerStore,
    providerModelCache,
    providerAuthCoordinator,
    gitCredentialStore,
    gitPreflightCache: opts.gitPreflightCache,
    allowLoopbackGit: opts.allowLoopbackGit,
    resolveGitHost: opts.resolveGitHost ?? opts.resolveProviderHost,
    record,
    attemptArtifacts,
    jobTokens,
    logIngestWriter,
    llmExchangeStore,
    telemetryStore,
    getObservabilitySettings,
    getPricingSettings,
    exportMaxBytes: opts.exportMaxBytes,
    subscribeLiveDomainEvents,
    natsUrl,
    wsFallbackUrl,
    busCaPem,
    liveBuffer,
  };
  rest = createRestHandler({
    ...r1,
    dataDir: opts.dataDir,
    noAuthLoopback,
    now,
    devDemoTokens: opts.devDemoTokens,
    portalDistDir: opts.portalDistDir,
    oauthFetch: opts.oauthFetch,
    testProvider: opts.testProvider,
    resolveProviderHost: opts.resolveProviderHost,
  });
  const c1 = { server, url, port, natsUrl, wsFallbackUrl, door, record };
  const c2 = {
    sql,
    bus,
    kb,
    secrets,
    providerStore,
    providerModelCache,
    providerAuthCoordinator,
    gitCredentialStore,
    registryClient,
    logIngestWriter,
    llmExchangeStore,
    metricRollupWriter,
    telemetryStore,
    attemptArtifacts,
    jobTokens,
    pluginHost,
    machineTransports: mt,
    liveBuffer,
    getAgentExtensionApprovals,
  };
  const close = async () => {
    for (const s of subs) s.unsubscribe();
    domainEventListeners.clear();
    await wsProxy?.close();
    await closePluginWs();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    if (ownsLogIngest) await logIngestWriter.close().catch(() => {});
    if (ownsLlmStore) await llmExchangeStore.close().catch(() => {});
    if (ownsMetricRollup) await metricRollupWriter.close().catch(() => {});
  };
  return { ...c1, ...c2, close };
}
