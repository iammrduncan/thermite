import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fromSeed } from "@nats-io/nkeys";
import type { WallPlugin } from "@thermite/core/plugin";
import { createBuiltinDevicePlugins, filterDevicePlugins } from "./devices/index.ts";
import type { RunnerConfigFile } from "./join.ts";
import { createNatsRunnerBus, type RunnerBus, type RunnerTransportFactory } from "./nats.ts";
import {
  createHostWallPlugin,
  createWallContainerPlugin,
  type WallHostOptions,
} from "./wall/index.ts";
import { createRunnerWorker, type RunnerDevicePlugin } from "./worker.ts";

export type RunnerDaemonOptions = Readonly<{
  configDir: string;
  workRoot?: string;
  wallMode?: "container" | "host";
  allowedDevices?: readonly string[];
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
  return {
    machineId,
    controlUrl,
    natsUrl,
    ...(wsFallbackUrl ? { wsFallbackUrl } : {}),
    ...(transport ? { transport } : {}),
    ...(allowedDevices ? { allowedDevices } : {}),
    wallPlugin: wallPlugin || "wall-container",
    wallVersion: wallVersion || "1.0.0",
  };
}

const PLUGIN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export async function loadRunnerPluginModule(
  slug: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Record<string, unknown> | undefined> {
  if (!PLUGIN_RE.test(slug)) throw new Error(`Invalid runner plugin "${slug}".`);
  const f = ["src/runner-adapter.ts", "dist/runner-adapter.js"];
  const explicitDir = env.THERMITE_PLUGINS_DIR?.trim();
  if (explicitDir) {
    const p = f.map((x) => join(explicitDir, slug, x)).find(existsSync);
    return p ? ((await import(pathToFileURL(p).href)) as Record<string, unknown>) : undefined;
  }
  const base = resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins");
  const p = f.map((x) => join(base, slug, x)).find(existsSync);
  try {
    return (await import(p ? pathToFileURL(p).href : `@thermite/plugin-${slug}/runner`)) as Record<
      string,
      unknown
    >;
  } catch (err) {
    if (p) throw err;
    return undefined;
  }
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
  const useHost = opts.wallMode === "host" || (!opts.wallMode && cfg.wallPlugin === "wall-host");
  if (useHost) return createWallHostPlugin(onWarning ? { onWarning } : undefined);
  return createWallContainerPlugin();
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

  const effectiveAllowed = opts.allowedDevices ?? cfg.allowedDevices;
  const rawDevicePlugins = opts.devicePlugins ?? createBuiltinDevicePlugins();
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
    dedupStatePath: join(configDir, "dedup.json"),
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 5_000,
    pollTimeoutMs: opts.pollTimeoutMs ?? 5_000,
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
