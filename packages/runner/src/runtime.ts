import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fromSeed } from "@nats-io/nkeys";
import type { DevicePlugin, PluginApi, WallPlugin } from "@thermite/core/plugin";
import { createBuiltinDevicePlugins, filterDevicePlugins } from "./devices/index.ts";
import type { RunnerConfigFile } from "./join.ts";
import { createNatsRunnerBus, type RunnerBus, type RunnerTransportFactory } from "./nats.ts";
import type { RunnerRuntimePolicy, RuntimeProvisioner } from "./runtime-provisioner.ts";
import {
  createHostWallPlugin,
  createWallContainerPlugin,
  type GitProbeFn,
  type WallHostOptions,
} from "./wall/index.ts";
import { createRunnerWorker, type RunnerDevicePlugin } from "./worker.ts";

export type RunnerDaemonOptions = Readonly<{
  configDir: string;
  workRoot?: string;
  wallMode?: "container" | "host";
  allowedDevices?: readonly string[];
  runtimePolicy?: RunnerRuntimePolicy;
  runtimeProvisioner?: RuntimeProvisioner;
  heartbeatIntervalMs?: number;
  pollTimeoutMs?: number;
  signal?: AbortSignal;
  onReady?: (info: { machineId: string; wallProofDigest: string; devicesCount: number }) => void;
  onError?: (err: unknown, ctx: string) => void;
  transportFactory?: RunnerTransportFactory;
  // optional test injection hooks:
  bus?: RunnerBus;
  wall?: WallPlugin;
  devicePlugins?: readonly RunnerDevicePlugin[];
  gitProbe?: GitProbeFn;
}>;

export type RunnerDaemonHandle = Readonly<{
  machineId: string;
  wallProofDigest: string;
  stop(): Promise<void>;
}>;

const isEnoent = (err: unknown): boolean =>
  Boolean(err && typeof err === "object" && "code" in err && err.code === "ENOENT");

const ERROR_LOG_WINDOW_MS = 10_000;

function createStderrErrorLogger(
  windowMs = ERROR_LOG_WINDOW_MS,
): (err: unknown, ctx: string) => void {
  const recent = new Map<string, { msg: string; at: number; suppressed: number }>();
  return (err, ctx) => {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = raw.replace(/\s+/g, " ").trim() || "unknown error";
    const now = Date.now();
    const prev = recent.get(ctx);
    if (prev && prev.msg === msg && now - prev.at < windowMs) {
      prev.suppressed += 1;
      return;
    }
    const suffix =
      prev && prev.msg === msg && prev.suppressed > 0 ? ` (${prev.suppressed} suppressed)` : "";
    recent.set(ctx, { msg, at: now, suppressed: 0 });
    process.stderr.write(`[thermite-runner] ${ctx}: ${msg}${suffix}\n`);
  };
}

function parseRunnerConfig(raw: string, path: string): RunnerConfigFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid runner config JSON at ${path}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Runner config at ${path} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  const req = (key: string): string => {
    const val = typeof obj[key] === "string" ? obj[key].trim() : "";
    if (!val) throw new Error(`Runner config at ${path} is missing required field "${key}"`);
    return val;
  };
  const machineId = req("machineId");
  const controlUrl = req("controlUrl");
  const natsUrl = req("natsUrl");
  const wallPlugin = typeof obj.wallPlugin === "string" ? obj.wallPlugin.trim() : "wall-container";
  const wallVersion = typeof obj.wallVersion === "string" ? obj.wallVersion.trim() : "1.0.0";
  const wsFallbackUrl =
    typeof obj.wsFallbackUrl === "string" && obj.wsFallbackUrl.trim()
      ? obj.wsFallbackUrl.trim()
      : undefined;
  const rawT = obj.transport;
  if (rawT !== undefined && (!rawT || typeof rawT !== "object" || Array.isArray(rawT)))
    throw new Error(`Runner config at ${path} has invalid "transport" field`);
  const transport = rawT ? (rawT as RunnerConfigFile["transport"]) : undefined;
  let allowedDevices: readonly string[] | undefined;
  if (obj.allowedDevices !== undefined && obj.allowedDevices !== null) {
    if (
      !Array.isArray(obj.allowedDevices) ||
      obj.allowedDevices.some((x) => typeof x !== "string")
    ) {
      throw new Error(`Runner config at ${path} has invalid "allowedDevices" field`);
    }
    const list = [...new Set(obj.allowedDevices.map((x) => (x as string).trim()).filter(Boolean))];
    if (list.length > 0) allowedDevices = list;
  }
  let devicePlugins: readonly string[] | undefined;
  if (obj.devicePlugins !== undefined && obj.devicePlugins !== null) {
    if (
      !Array.isArray(obj.devicePlugins) ||
      obj.devicePlugins.some((x) => typeof x !== "string" || !PLUGIN_RE.test(x.trim()))
    ) {
      throw new Error(`Runner config at ${path} has invalid "devicePlugins" field`);
    }
    const list = [...new Set(obj.devicePlugins.map((x) => (x as string).trim()).filter(Boolean))];
    if (list.length > 0) devicePlugins = list;
  }
  let runtimePolicy: RunnerRuntimePolicy | undefined;
  if (obj.runtimePolicy !== undefined && obj.runtimePolicy !== null) {
    if (typeof obj.runtimePolicy !== "object" || Array.isArray(obj.runtimePolicy)) {
      throw new Error(`Runner config at ${path} has invalid "runtimePolicy" field`);
    }
    const rp = obj.runtimePolicy as Record<string, unknown>;
    const strArr = (key: string): readonly string[] | undefined => {
      const val = rp[key];
      if (val === undefined || val === null) return undefined;
      if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
        throw new Error(`Runner config at ${path} has invalid "runtimePolicy.${key}" field`);
      }
      return val.map((x) => (x as string).trim()).filter(Boolean);
    };
    const imagePolicyMode =
      rp.imagePolicyMode === undefined
        ? undefined
        : rp.imagePolicyMode === "any" || rp.imagePolicyMode === "allowlist"
          ? rp.imagePolicyMode
          : (() => {
              throw new Error(
                `Runner config at ${path} has invalid "runtimePolicy.imagePolicyMode"`,
              );
            })();
    const allowedImages = strArr("allowedImages");
    const allowedHostEnv = strArr("allowedHostEnv");
    let artifacts: Record<string, string> | undefined;
    if (rp.artifacts !== undefined && rp.artifacts !== null) {
      if (typeof rp.artifacts !== "object" || Array.isArray(rp.artifacts)) {
        throw new Error(`Runner config at ${path} has invalid "runtimePolicy.artifacts" field`);
      }
      artifacts = {};
      for (const [k, v] of Object.entries(rp.artifacts as Record<string, unknown>)) {
        if (typeof v !== "string" || !v.trim()) {
          throw new Error(`Runner config at ${path} has invalid artifact path for "${k}"`);
        }
        artifacts[k] = v.trim();
      }
    }
    const maxCacheGb =
      rp.maxCacheGb === undefined
        ? undefined
        : typeof rp.maxCacheGb === "number" && Number.isFinite(rp.maxCacheGb) && rp.maxCacheGb >= 0
          ? rp.maxCacheGb
          : (() => {
              throw new Error(`Runner config at ${path} has invalid "runtimePolicy.maxCacheGb"`);
            })();
    runtimePolicy = {
      ...(imagePolicyMode ? { imagePolicyMode } : {}),
      ...(allowedImages ? { allowedImages } : {}),
      ...(typeof rp.allowDockerfileBuild === "boolean"
        ? { allowDockerfileBuild: rp.allowDockerfileBuild }
        : {}),
      ...(typeof rp.requireDigestPin === "boolean"
        ? { requireDigestPin: rp.requireDigestPin }
        : {}),
      ...(maxCacheGb !== undefined ? { maxCacheGb } : {}),
      ...(artifacts ? { artifacts } : {}),
      ...(allowedHostEnv ? { allowedHostEnv } : {}),
    };
  }
  return {
    machineId,
    controlUrl,
    natsUrl,
    ...(wsFallbackUrl ? { wsFallbackUrl } : {}),
    ...(transport ? { transport } : {}),
    ...(allowedDevices ? { allowedDevices } : {}),
    ...(devicePlugins ? { devicePlugins } : {}),
    ...(runtimePolicy ? { runtimePolicy } : {}),
    wallPlugin: wallPlugin || "wall-container",
    wallVersion: wallVersion || "1.0.0",
  };
}

const PLUGIN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export async function loadRunnerPluginModule(
  slug: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  kind: "transport" | "device" = "transport",
): Promise<Record<string, unknown> | undefined> {
  if (!PLUGIN_RE.test(slug)) throw new Error(`Invalid runner plugin "${slug}".`);
  const f =
    kind === "device"
      ? ["src/runner-adapter.ts", "dist/runner-adapter.js", "src/index.ts", "dist/index.js"]
      : ["src/runner-adapter.ts", "dist/runner-adapter.js"];
  const pkgSpec =
    kind === "device" ? `@thermite/plugin-${slug}` : `@thermite/plugin-${slug}/runner`;
  const explicitDir = env.THERMITE_PLUGINS_DIR?.trim();
  if (explicitDir) {
    const p = f.map((x) => join(explicitDir, slug, x)).find(existsSync);
    return p ? ((await import(pathToFileURL(p).href)) as Record<string, unknown>) : undefined;
  }
  const base = resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins");
  const p = f.map((x) => join(base, slug, x)).find(existsSync);
  try {
    return (await import(p ? pathToFileURL(p).href : pkgSpec)) as Record<string, unknown>;
  } catch (err) {
    if (p) throw err;
    return undefined;
  }
}

export async function loadRunnerDevicePlugin(
  slug: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RunnerDevicePlugin | undefined> {
  const mod = await loadRunnerPluginModule(slug, env, "device");
  if (!mod) return undefined;
  const direct =
    mod.createRunnerDevicePlugin ??
    mod.createDevicePlugin ??
    Object.entries(mod).find(
      ([k, v]) => /^create[A-Z].*DevicePlugin$/.test(k) && typeof v === "function",
    )?.[1];
  if (typeof direct === "function") {
    return (direct as () => RunnerDevicePlugin)();
  }
  const pluginFactory = Object.entries(mod).find(
    ([k, v]) => /^create[A-Z].*Plugin$/.test(k) && typeof v === "function",
  )?.[1];
  if (typeof pluginFactory === "function") {
    const created = (pluginFactory as () => { setup?: (t: PluginApi) => void | Promise<void> })();
    if (typeof created?.setup === "function") {
      let registered: DevicePlugin | undefined;
      const noop = () => {};
      const shim = {
        name: slug,
        settings: {},
        registerDevice(d: DevicePlugin) {
          registered = d;
        },
        provide: noop,
        log: noop,
      } as unknown as PluginApi;
      await created.setup(shim);
      if (registered) return registered as RunnerDevicePlugin;
    }
  }
  return undefined;
}

async function readRunnerSeed(nkeyPath: string): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(nkeyPath, "utf8");
  } catch (err) {
    if (isEnoent(err)) {
      throw new Error(`Runner NKey seed not found at ${nkeyPath}. Run "thermite join" first.`);
    }
    throw err;
  }
  const seed = raw.trim();
  if (!seed) throw new Error(`Runner NKey seed file at ${nkeyPath} is empty.`);
  try {
    fromSeed(new TextEncoder().encode(seed));
  } catch {
    throw new Error(`Invalid Ed25519 NKey seed in ${nkeyPath}.`);
  }
  return seed;
}

async function readOptionalCaPem(caPath: string): Promise<string | undefined> {
  try {
    const pem = (await readFile(caPath, "utf8")).trim();
    return pem || undefined;
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

export function createWallHostPlugin(opts?: WallHostOptions): WallPlugin {
  return createHostWallPlugin(opts);
}

function selectRunnerWall(
  opts: RunnerDaemonOptions,
  cfg: RunnerConfigFile,
  onWarning?: (msg: string) => void,
): WallPlugin {
  if (opts.wall) return opts.wall;
  if (opts.wallMode && opts.wallMode !== "container" && opts.wallMode !== "host") {
    throw new Error(`Unsupported runner wallMode "${String(opts.wallMode)}"`);
  }
  const effectivePolicy = opts.runtimePolicy ?? cfg.runtimePolicy;
  const useHost = opts.wallMode === "host" || (!opts.wallMode && cfg.wallPlugin === "wall-host");
  if (useHost) {
    return createWallHostPlugin({
      ...(onWarning ? { onWarning } : {}),
      ...(opts.gitProbe ? { gitProbe: opts.gitProbe } : {}),
      ...(effectivePolicy?.allowedHostEnv
        ? { allowedHostEnv: effectivePolicy.allowedHostEnv }
        : {}),
    });
  }
  return createWallContainerPlugin(opts.gitProbe ? { gitProbe: opts.gitProbe } : undefined);
}

export async function bootRunnerDaemon(opts: RunnerDaemonOptions): Promise<RunnerDaemonHandle> {
  const configDir = opts.configDir.trim();
  if (!configDir) throw new Error("Runner configDir is required.");
  if (opts.signal?.aborted) throw new Error("Runner daemon startup aborted.");

  const configPath = join(configDir, "runner.json");
  let rawConfig: string;
  try {
    rawConfig = await readFile(configPath, "utf8");
  } catch (err) {
    if (isEnoent(err)) {
      throw new Error(`Runner config not found at ${configPath}. Run "thermite join" first.`);
    }
    throw err;
  }
  const cfg = parseRunnerConfig(rawConfig, configPath);
  const seed = await readRunnerSeed(join(configDir, "runner.nk"));
  const caPem = await readOptionalCaPem(join(configDir, "bus-ca.pem"));

  const effectivePolicy = opts.runtimePolicy ?? cfg.runtimePolicy;
  const effectiveAllowed = opts.allowedDevices ?? cfg.allowedDevices;
  let rawDevicePlugins: readonly RunnerDevicePlugin[];
  if (opts.devicePlugins) {
    rawDevicePlugins = opts.devicePlugins;
  } else {
    const loaded: RunnerDevicePlugin[] = [...createBuiltinDevicePlugins()];
    const seenIds = new Set(loaded.map((p) => p.id));
    for (const devSlug of cfg.devicePlugins ?? []) {
      const devPlug = await loadRunnerDevicePlugin(devSlug);
      if (!devPlug) {
        throw new Error(`Runner device plugin "${devSlug}" is not installed.`);
      }
      if (!seenIds.has(devPlug.id)) {
        seenIds.add(devPlug.id);
        loaded.push(devPlug);
      }
    }
    rawDevicePlugins = loaded;
  }
  const devicePlugins = effectiveAllowed?.length
    ? filterDevicePlugins(rawDevicePlugins, effectiveAllowed)
    : rawDevicePlugins;
  const onError = opts.onError ?? createStderrErrorLogger();
  const wall = selectRunnerWall(opts, cfg, (msg) => onError(new Error(msg), "wall_host"));
  const slug =
    !opts.transportFactory && typeof cfg.transport?.plugin === "string"
      ? cfg.transport.plugin.trim()
      : undefined;
  const mod = slug ? await loadRunnerPluginModule(slug) : undefined;
  const loaded = mod?.createRunnerTransport ?? mod?.runnerTransportFactory ?? mod?.default;
  if (slug && typeof loaded !== "function")
    throw new Error(`Runner transport plugin "${slug}" is not installed.`);
  const tf = opts.transportFactory ?? (loaded as RunnerTransportFactory | undefined);
  const active = tf
    ? await tf({
        controlUrl: cfg.controlUrl,
        machineId: cfg.machineId,
        ...(cfg.transport?.config ? { config: cfg.transport.config } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    : undefined;
  const ownsBus = !opts.bus;
  const bus =
    opts.bus ??
    (await createNatsRunnerBus({
      machineId: cfg.machineId,
      natsUrl: active?.natsUrlOverride ?? cfg.natsUrl,
      wsFallbackUrl: cfg.wsFallbackUrl,
      seed,
      caPem,
      preferWs: process.env.THERMITE_NATS_PREFER_WS === "1",
      onError,
      ...(active?.wsFactory ? { wsFactory: active.wsFactory } : {}),
      ...(active?.transportLabel ? { transportLabel: active.transportLabel } : {}),
    }).catch(async (err) => {
      await active?.close().catch(() => {});
      throw err;
    }));

  let workerRef: ReturnType<typeof createRunnerWorker> | null = null;
  const tLabel = active?.transportLabel;
  const workerBus: RunnerBus = {
    transport: bus.transport,
    pullJob: (t) => bus.pullJob(t),
    async publishJobResult(result, msgId) {
      await workerRef?.emitHeartbeat().catch((err) => onError(err, "hb"));
      return bus.publishJobResult(result, msgId);
    },
    publishLive: (jobId, chunk) => bus.publishLive(jobId, chunk),
    publishHeartbeat: (hb) =>
      bus.publishHeartbeat(!hb.transport && tLabel ? { ...hb, transport: tLabel } : hb),
    subscribeCancel: (fn) => bus.subscribeCancel(fn),
    close: () => bus.close(),
  };

  const worker = createRunnerWorker({
    machineId: cfg.machineId,
    controlUrl: active?.loopbackControlUrl ?? cfg.controlUrl,
    ...(active?.forceControlGitProxy ? { forceControlGitProxy: true } : {}),
    bus: workerBus,
    wall,
    workRoot: opts.workRoot ?? join(configDir, "work"),
    devicePlugins,
    ...(effectivePolicy ? { runtimePolicy: effectivePolicy } : {}),
    ...(opts.runtimeProvisioner ? { runtimeProvisioner: opts.runtimeProvisioner } : {}),
    dedupStatePath: join(configDir, "dedup.json"),
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 5_000,
    pollTimeoutMs: opts.pollTimeoutMs ?? 5_000,
    ...(opts.gitProbe ? { gitProbe: opts.gitProbe } : {}),
    onError,
  });
  workerRef = worker;

  let proofDigest: string;
  try {
    const proof = await worker.start();
    proofDigest = proof.proofDigest;
  } catch (err) {
    if (ownsBus) await bus.close().catch(() => {});
    await active?.close().catch(() => {});
    throw err;
  }

  let devicesCount = 0;
  try {
    devicesCount = (await Promise.all(devicePlugins.map((p) => p.probe()))).flat().length;
  } catch {
    devicesCount = 0;
  }

  let stopPromise: Promise<void> | null = null;
  const onAbort = () => {
    void stop().catch(() => {});
  };
  const stop = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        try {
          await worker.stop();
          if (ownsBus) await bus.close();
        } finally {
          await active?.close();
        }
      })();
    }
    return stopPromise;
  };

  if (opts.signal) {
    if (opts.signal.aborted) {
      await stop();
      throw new Error("Runner daemon startup aborted.");
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  opts.onReady?.({ machineId: cfg.machineId, wallProofDigest: proofDigest, devicesCount });
  return { machineId: cfg.machineId, wallProofDigest: proofDigest, stop };
}
