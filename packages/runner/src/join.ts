import { chmod, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import type { DeviceInfo } from "@thermite/core/machine";
import type { DevicePlugin, WallPlugin, WallSelfTestTargets } from "@thermite/core/plugin";
import { createBuiltinDevicePlugins, filterDevicePlugins } from "./devices/index.ts";
import { createWallHostPlugin } from "./runtime.ts";
import type { RunnerRuntimePolicy } from "./runtime-provisioner.ts";
import { type ServiceFileResult, writeServiceFile } from "./service.ts";
import { normalizeRunnerVersion, RUNNER_VERSION } from "./version.ts";
import {
  type ContainerWallPlugin,
  createWallContainerPlugin,
  type GitProbeFn,
} from "./wall/index.ts";
import { runActiveWallSelfTest, type WallCheckProof } from "./worker.ts";

type R<T> = Readonly<T>;
type TC = { plugin?: string; mode?: string; config?: Record<string, unknown> };
export type RunnerTransportConfig = R<TC>;
type C1 = { machineId: string; controlUrl: string; natsUrl: string; wsFallbackUrl?: string };
type C2 = {
  wallPlugin: string;
  wallVersion: string;
  transport?: RunnerTransportConfig;
  allowedDevices?: readonly string[];
  devicePlugins?: readonly string[];
  artifactPlugins?: readonly string[];
  pluginSettings?: R<Record<string, Record<string, unknown>>>;
  runtimePolicy?: RunnerRuntimePolicy;
  allowNotebookEgress?: boolean;
  allowedNotebookEgressDomains?: readonly string[];
  defaultNotebookImage?: string;
  notebookPythonBin?: string;
};
export type RunnerConfigFile = R<C1 & C2>;
type J1 = {
  controlUrl: string;
  token: string;
  configDir: string;
  name?: string;
  runnerVersion?: string;
};
type J2 = {
  devicePlugins?: readonly DevicePlugin[];
  devicePluginSlugs?: readonly string[];
  artifactPluginSlugs?: readonly string[];
  pluginSettings?: R<Record<string, Record<string, unknown>>>;
  allowedDevices?: readonly string[];
  runtimePolicy?: RunnerRuntimePolicy;
  wall?: WallPlugin;
  wallMode?: "container" | "host";
  fetchImpl?: typeof fetch;
};
type J3 = {
  selfTestTargets?: WallSelfTestTargets;
  platform?: NodeJS.Platform;
  serviceDir?: string;
  transport?: RunnerTransportConfig;
  gitProbe?: GitProbeFn;
};
type J4 = { execStart?: string; programArguments?: readonly string[]; logDir?: string };
export type JoinOptions = R<J1 & J2 & J3 & J4 & { user?: string; skipService?: boolean }>;
type JR1 = { machineId: string; publicKey: string; nkeyPath: string; configPath: string };
type JR2 = { caPath?: string; config: RunnerConfigFile; devices: readonly DeviceInfo[] };
export type JoinResult = R<JR1 & JR2 & { wallProof: WallCheckProof; service?: ServiceFileResult }>;
type NetCfg = R<{ natsUrl?: string; wsFallbackUrl?: string; busCaPem?: string }>;

const readJson = async <T>(res: Response, label: string): Promise<T> => {
  const text = await res.text();
  if (!res.ok) throw new Error(`${label} failed (${res.status}): ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
};
const writeSecret = async (path: string, content: string) => {
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600);
};
const normalizeHost = (h: string): string =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
const isWildcardHost = (h: string): boolean => h === "0.0.0.0" || h === "::";
const isLoopbackHost = (h: string): boolean =>
  h === "127.0.0.1" ||
  h.startsWith("127.") ||
  h === "localhost" ||
  h.endsWith(".localhost") ||
  h === "::1";
const isSingleLabelHost = (h: string): boolean =>
  h.length > 0 && !h.includes(".") && !h.includes(":");

export function resolveRunnerWsFallbackUrl(
  controlUrl: string,
  reportedWsUrl?: string,
): string | undefined {
  const trimmedReported = reportedWsUrl?.trim() || undefined;
  const ctrl = URL.parse(controlUrl.trim());
  if (!ctrl || (ctrl.protocol !== "http:" && ctrl.protocol !== "https:")) {
    return trimmedReported;
  }
  const ctrlHost = normalizeHost(ctrl.hostname);
  const rep = trimmedReported ? URL.parse(trimmedReported) : null;
  const validRep = rep && (rep.protocol === "ws:" || rep.protocol === "wss:") ? rep : null;

  const ctrlBase = ctrl.pathname.replace(/\/+$/, "");
  const repPath =
    validRep?.pathname.startsWith("/") && validRep.pathname !== "/" ? validRep.pathname : "/nats";
  const derivedPath =
    ctrlBase && (repPath === ctrlBase || repPath.startsWith(`${ctrlBase}/`))
      ? repPath
      : `${ctrlBase}${repPath}`;
  const derived = `${ctrl.protocol === "https:" ? "wss" : "ws"}://${ctrl.host}${derivedPath}`;

  if (!validRep) return derived;

  const repHost = normalizeHost(validRep.hostname);
  if (isWildcardHost(repHost)) return derived;
  if (isLoopbackHost(repHost)) {
    return !isLoopbackHost(ctrlHost) && !isWildcardHost(ctrlHost) ? derived : trimmedReported;
  }
  if (isSingleLabelHost(repHost) && repHost !== ctrlHost && !isWildcardHost(ctrlHost)) {
    return derived;
  }
  return trimmedReported;
}

export async function joinMachine(opts: JoinOptions): Promise<JoinResult> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const controlUrl = opts.controlUrl.replace(/\/+$/, "");
  let wall: WallPlugin;
  if (opts.wall) wall = opts.wall;
  else if (opts.wallMode === "host") wall = createWallHostPlugin();
  else if (!opts.wallMode || opts.wallMode === "container") wall = createWallContainerPlugin();
  else throw new Error(`Unsupported runner wallMode "${String(opts.wallMode)}"`);
  const allowedDevices = opts.allowedDevices
    ? [...new Set(opts.allowedDevices.map((id) => id.trim()).filter(Boolean))]
    : [];
  const rawPlugins = opts.devicePlugins ?? createBuiltinDevicePlugins();
  const plugins = allowedDevices.length
    ? filterDevicePlugins(rawPlugins, allowedDevices)
    : rawPlugins;
  const post = (p: string, body: unknown) =>
    fetchFn(`${controlUrl}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // Step 1: Non-destructive preflight BEFORE burning the join token.
  const hRes = await fetchFn(`${controlUrl}/v1/health`);
  const health = await readJson<{ ok?: boolean } & NetCfg>(hRes, "Health");
  if (!health.ok) throw new Error("Control health check reported not ok");
  const pRes = await post("/v1/machines/preflight", { token: opts.token });
  if (!(await readJson<{ valid?: boolean }>(pRes, "Preflight")).valid) {
    throw new Error("Join preflight rejected token");
  }
  const devices = (await Promise.all(plugins.map((p) => p.probe()))).flat();
  const avail = await wall.probeAvailable();
  if (!avail.ok) throw new Error(`Wall ${wall.id} unavailable: ${avail.reason ?? "failed"}`);
  const wallWithMeta = wall as ContainerWallPlugin;
  const containerEngine =
    wall.capabilities.boundary === "container" && wallWithMeta.detectEngine
      ? ((await wallWithMeta.detectEngine().catch(() => null)) ?? undefined)
      : undefined;
  const runnerVersion = normalizeRunnerVersion(opts.runnerVersion) ?? RUNNER_VERSION;
  const wallProof = await runActiveWallSelfTest(wall, opts.selfTestTargets, opts.gitProbe, {
    devicePlugins: plugins,
    ...(containerEngine ? { containerEngine } : {}),
    runnerVersion,
  });
  if (!wallProof.passed) throw new Error(`Wall ${wall.id} self-test failed: ${wallProof.detail}`);

  // Step 2: Local Ed25519 NKey generation (private seed never sent over network).
  const keypair = createUser();
  const publicKey = keypair.getPublicKey();
  await mkdir(opts.configDir, { recursive: true, mode: 0o700 });
  const nkeyPath = join(opts.configDir, "runner.nk");
  await writeSecret(nkeyPath, `${new TextDecoder().decode(keypair.getSeed())}\n`);

  // Step 3: Cryptographic enrollment (consumes token only after preflight + key write).
  const [wallPlugin, wallVersion, name] = [wall.id, wall.version, opts.name ?? hostname()];
  const client = createThermiteClient({ baseUrl: controlUrl, fetch: fetchFn });
  const en = await client.call("machines.enroll", {
    token: opts.token,
    publicKey,
    name,
    wallPlugin,
    wallVersion,
    runnerVersion,
    devices: devices.map(({ capabilities, ...d }) => ({
      ...d,
      ...(capabilities ? { capabilities: [...capabilities] } : {}),
    })),
  });
  const { machineId } = en;
  if (!machineId) throw new Error("Machine enroll returned no machineId");

  // Step 4: Persist config, optional CA bundle, and OS service definition.
  const ws = resolveRunnerWsFallbackUrl(
    controlUrl,
    en.wsFallbackUrl?.trim() || health.wsFallbackUrl?.trim(),
  );
  const caPem = en.busCaPem ?? health.busCaPem;
  const natsUrl = en.natsUrl ?? health.natsUrl ?? "nats://127.0.0.1:4222";
  const wsPart = ws ? { wsFallbackUrl: ws } : {};
  const cfg: RunnerConfigFile = {
    machineId,
    controlUrl,
    natsUrl,
    ...wsPart,
    ...(opts.transport ? { transport: opts.transport } : {}),
    wallPlugin,
    wallVersion,
    ...(allowedDevices.length ? { allowedDevices } : {}),
    ...(opts.devicePluginSlugs?.length ? { devicePlugins: [...opts.devicePluginSlugs] } : {}),
    ...(opts.artifactPluginSlugs?.length ? { artifactPlugins: [...opts.artifactPluginSlugs] } : {}),
    ...(opts.pluginSettings ? { pluginSettings: opts.pluginSettings } : {}),
    ...(opts.runtimePolicy ? { runtimePolicy: opts.runtimePolicy } : {}),
  };
  const configPath = join(opts.configDir, "runner.json");
  await writeSecret(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
  const caPath = caPem ? join(opts.configDir, "bus-ca.pem") : undefined;
  if (caPath && caPem) await writeSecret(caPath, caPem);
  const outDir = opts.serviceDir ?? join(opts.configDir, "service");
  const platform = opts.platform ?? process.platform;
  const service = opts.skipService
    ? undefined
    : await writeServiceFile({ ...opts, platform, outDir });
  const opt = { ...(caPath ? { caPath } : {}), ...(service ? { service } : {}) };
  return { machineId, publicKey, nkeyPath, configPath, config: cfg, devices, wallProof, ...opt };
}
