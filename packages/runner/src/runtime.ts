import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fromSeed } from "@nats-io/nkeys";
import type { WallPlugin } from "@thermite/core/plugin";
import { createBuiltinDevicePlugins } from "./devices/index.ts";
import type { RunnerConfigFile } from "./join.ts";
import { createNatsRunnerBus, type RunnerBus } from "./nats.ts";
import { createHostTestWallPlugin, createWallContainerPlugin } from "./wall/index.ts";
import { createRunnerWorker, type RunnerDevicePlugin } from "./worker.ts";

export type RunnerDaemonOptions = Readonly<{
  configDir: string;
  workRoot?: string;
  wallMode?: "container" | "host";
  heartbeatIntervalMs?: number;
  signal?: AbortSignal;
  onReady?: (info: { machineId: string; wallProofDigest: string; devicesCount: number }) => void;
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
  return {
    machineId,
    controlUrl,
    natsUrl,
    ...(wsFallbackUrl ? { wsFallbackUrl } : {}),
    wallPlugin: wallPlugin || "wall-container",
    wallVersion: wallVersion || "1.0.0",
  };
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

export function createWallHostPlugin(): WallPlugin {
  return createHostTestWallPlugin({ id: "wall-host" });
}

function selectRunnerWall(opts: RunnerDaemonOptions, cfg: RunnerConfigFile): WallPlugin {
  if (opts.wall) return opts.wall;
  if (opts.wallMode && opts.wallMode !== "container" && opts.wallMode !== "host") {
    throw new Error(`Unsupported runner wallMode "${String(opts.wallMode)}"`);
  }
  const useHost = opts.wallMode === "host" || (!opts.wallMode && cfg.wallPlugin === "wall-host");
  if (useHost) return createWallHostPlugin();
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

  const devicePlugins = opts.devicePlugins ?? createBuiltinDevicePlugins();
  const wall = selectRunnerWall(opts, cfg);
  const ownsBus = !opts.bus;
  const bus =
    opts.bus ??
    (await createNatsRunnerBus({
      machineId: cfg.machineId,
      natsUrl: cfg.natsUrl,
      wsFallbackUrl: cfg.wsFallbackUrl,
      seed,
      caPem,
      preferWs: process.env.THERMITE_NATS_PREFER_WS === "1",
    }));

  let workerRef: ReturnType<typeof createRunnerWorker> | null = null;
  const workerBus: RunnerBus = {
    transport: bus.transport,
    pullJob: (t) => bus.pullJob(t),
    async publishJobResult(result, msgId) {
      await workerRef?.emitHeartbeat().catch(() => {});
      return bus.publishJobResult(result, msgId);
    },
    publishLive: (jobId, chunk) => bus.publishLive(jobId, chunk),
    publishHeartbeat: (hb) => bus.publishHeartbeat(hb),
    subscribeCancel: (fn) => bus.subscribeCancel(fn),
    close: () => bus.close(),
  };

  const worker = createRunnerWorker({
    machineId: cfg.machineId,
    controlUrl: cfg.controlUrl,
    bus: workerBus,
    wall,
    workRoot: opts.workRoot ?? join(configDir, "work"),
    devicePlugins,
    dedupStatePath: join(configDir, "dedup.json"),
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 5_000,
  });
  workerRef = worker;

  let proofDigest: string;
  try {
    const proof = await worker.start();
    proofDigest = proof.proofDigest;
  } catch (err) {
    if (ownsBus) await bus.close().catch(() => {});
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
        await worker.stop();
        if (ownsBus) await bus.close();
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
