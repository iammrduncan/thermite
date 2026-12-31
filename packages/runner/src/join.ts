import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import type { DeviceInfo } from "@thermite/core/machine";
import {
  type DevicePlugin,
  PLUGIN_NAME_RE,
  type WallPlugin,
  type WallSelfTestTargets,
} from "@thermite/core/plugin";
import { createBuiltinDevicePlugins, filterDevicePlugins } from "./devices/index.ts";
import {
  createWallHostPlugin,
  discoverInstalledArtifactPlugins,
  loadRunnerDevicePlugin,
} from "./runtime.ts";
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
  allowHostHiddenInputs?: boolean;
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
  wsFallbackUrl?: string;
};
type J2 = {
  devicePlugins?: readonly DevicePlugin[];
  devicePluginSlugs?: readonly string[];
  loadDevicePlugin?: (
    slug: string,
    env?: R<Record<string, string | undefined>>,
  ) => Promise<DevicePlugin | undefined>;
  autoDetectDevicePlugins?: boolean;
  existsSyncImpl?: (path: string) => boolean;
  pluginEnv?: R<Record<string, string | undefined>>;
  artifactPluginSlugs?: readonly string[];
  noArtifactPlugins?: boolean;
  discoverArtifactPlugins?: (env?: R<Record<string, string | undefined>>) => readonly string[];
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

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateExplicitWsFallbackUrl(raw: string): string {
  const safeDisplay = raw.replace(/:\/\/[^/@\s]+@/g, "://***@");
  if (hasControlChar(raw)) {
    throw new Error(`Invalid THERMITE_WS_FALLBACK_URL "${safeDisplay}"`);
  }
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(`Invalid THERMITE_WS_FALLBACK_URL "${safeDisplay}"`);
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "ws:" && parsed.protocol !== "wss:")) {
    throw new Error(
      `Invalid THERMITE_WS_FALLBACK_URL "${safeDisplay}" (expected a ws:// or wss:// URL).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Credentials are not allowed in THERMITE_WS_FALLBACK_URL.");
  }
  return parsed.toString();
}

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

const PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export async function resolveJoinDevicePlugins(opts: {
  devicePlugins?: readonly DevicePlugin[];
  devicePluginSlugs?: readonly string[];
  loadDevicePlugin?: (
    slug: string,
    env?: R<Record<string, string | undefined>>,
  ) => Promise<DevicePlugin | undefined>;
  autoDetectDevicePlugins?: boolean;
  existsSyncImpl?: (path: string) => boolean;
  platform?: NodeJS.Platform;
  env?: R<Record<string, string | undefined>>;
}): Promise<{ plugins: readonly DevicePlugin[]; persistedSlugs: readonly string[] }> {
  const rawSlugs = opts.devicePluginSlugs
    ? [...new Set(opts.devicePluginSlugs.map((s) => s.trim()).filter(Boolean))]
    : [];
  for (const slug of rawSlugs) {
    if (!PLUGIN_SLUG_RE.test(slug)) {
      throw new Error(`Invalid runner device plugin "${slug}".`);
    }
  }
  if (opts.devicePlugins) {
    return { plugins: opts.devicePlugins, persistedSlugs: rawSlugs };
  }
  const loader = opts.loadDevicePlugin ?? loadRunnerDevicePlugin;
  const env = opts.env ?? process.env;
  const exists = opts.existsSyncImpl ?? existsSync;
  const platform = opts.platform ?? process.platform;
  const loaded: DevicePlugin[] = [...createBuiltinDevicePlugins()];
  const seenIds = new Set(loaded.map((p) => p.id));
  const persistedSlugs: string[] = [];

  for (const slug of rawSlugs) {
    const plugin = await loader(slug, env);
    if (!plugin) {
      throw new Error(`Runner device plugin "${slug}" is not installed.`);
    }
    if (!seenIds.has(plugin.id)) {
      seenIds.add(plugin.id);
      loaded.push(plugin);
    }
    if (!persistedSlugs.includes(slug)) persistedSlugs.push(slug);
  }

  // Auto-enable device-rocm only when /dev/kfd exists AND probe() finds >= 1 GPU (CPU-only fallback).
  if (
    opts.autoDetectDevicePlugins !== false &&
    platform === "linux" &&
    !persistedSlugs.includes("device-rocm") &&
    exists("/dev/kfd")
  ) {
    try {
      const rocm = await loader("device-rocm", env);
      if (rocm) {
        const found = await rocm.probe().catch(() => []);
        if (found.length > 0) {
          if (!seenIds.has(rocm.id)) {
            seenIds.add(rocm.id);
            loaded.push(rocm);
          }
          persistedSlugs.push("device-rocm");
        }
      }
    } catch {
      // Missing/unusable device-rocm plugin degrades cleanly to CPU-only enrollment.
    }
  }

  return { plugins: loaded, persistedSlugs };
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
  const explicitArtifactSlugs =
    opts.artifactPluginSlugs !== undefined
      ? [...new Set(opts.artifactPluginSlugs.map((s) => s.trim()).filter(Boolean))]
      : undefined;
  if (explicitArtifactSlugs) {
    for (const slug of explicitArtifactSlugs) {
      if (!PLUGIN_NAME_RE.test(slug)) {
        throw new Error(`Invalid runner artifact plugin "${slug}".`);
      }
    }
  }
  if (opts.noArtifactPlugins && explicitArtifactSlugs && explicitArtifactSlugs.length > 0) {
    throw new Error("Cannot combine artifactPluginSlugs with noArtifactPlugins.");
  }
  if (explicitArtifactSlugs && explicitArtifactSlugs.length > 0) {
    const discover = opts.discoverArtifactPlugins ?? discoverInstalledArtifactPlugins;
    const installed = new Set(discover(opts.pluginEnv ?? process.env));
    for (const slug of explicitArtifactSlugs) {
      if (!installed.has(slug)) {
        throw new Error(`Runner artifact plugin "${slug}" is not installed.`);
      }
    }
  }
  const { plugins: rawPlugins, persistedSlugs } = await resolveJoinDevicePlugins({
    devicePlugins: opts.devicePlugins,
    devicePluginSlugs: opts.devicePluginSlugs,
    loadDevicePlugin: opts.loadDevicePlugin,
    autoDetectDevicePlugins: opts.autoDetectDevicePlugins,
    existsSyncImpl: opts.existsSyncImpl,
    platform: opts.platform,
    env: opts.pluginEnv,
  });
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
  const enrolledDevices = wallProof.devices ?? devices;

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
    wallBoundary: wallProof.report.boundary,
    runnerVersion,
    devices: enrolledDevices.map(({ capabilities, cpuTopology, ...d }) => ({
      ...d,
      ...(capabilities ? { capabilities: [...capabilities] } : {}),
      ...(cpuTopology
        ? {
            cpuTopology: {
              ...cpuTopology,
              groups: cpuTopology.groups.map((g) => ({
                ...g,
                logicalCpus: [...g.logicalCpus],
                primaryLogicalCpus: [...g.primaryLogicalCpus],
                ...(g.smtSiblings ? { smtSiblings: g.smtSiblings.map((pair) => [...pair]) } : {}),
              })),
            },
          }
        : {}),
    })),
  });
  const { machineId } = en;
  if (!machineId) throw new Error("Machine enroll returned no machineId");

  // Step 4: Persist config, optional CA bundle, and OS service definition.
  const explicitWs = opts.wsFallbackUrl?.trim()
    ? validateExplicitWsFallbackUrl(opts.wsFallbackUrl)
    : undefined;
  const ws =
    explicitWs ??
    resolveRunnerWsFallbackUrl(
      controlUrl,
      en.wsFallbackUrl?.trim() || health.wsFallbackUrl?.trim(),
    );
  const caPem = en.busCaPem ?? health.busCaPem;
  const natsUrl = en.natsUrl ?? health.natsUrl ?? "nats://127.0.0.1:4222";
  const wsPart = ws ? { wsFallbackUrl: ws } : {};
  let resolvedArtifactPlugins: readonly string[] | undefined;
  if (opts.noArtifactPlugins) {
    resolvedArtifactPlugins = undefined;
  } else if (explicitArtifactSlugs !== undefined) {
    resolvedArtifactPlugins = explicitArtifactSlugs.length > 0 ? explicitArtifactSlugs : undefined;
  } else {
    const recommended = en.recommendedArtifactPlugins ?? [];
    if (recommended.length > 0) {
      const discover = opts.discoverArtifactPlugins ?? discoverInstalledArtifactPlugins;
      const installed = new Set(discover(opts.pluginEnv ?? process.env));
      const matched = [...new Set(recommended.filter((slug) => installed.has(slug)))];
      if (matched.length > 0) resolvedArtifactPlugins = matched;
    }
  }
  const cfg: RunnerConfigFile = {
    machineId,
    controlUrl,
    natsUrl,
    ...wsPart,
    ...(opts.transport ? { transport: opts.transport } : {}),
    wallPlugin,
    wallVersion,
    ...(allowedDevices.length ? { allowedDevices } : {}),
    ...(persistedSlugs.length ? { devicePlugins: [...persistedSlugs] } : {}),
    ...(resolvedArtifactPlugins?.length ? { artifactPlugins: [...resolvedArtifactPlugins] } : {}),
    ...(opts.pluginSettings ? { pluginSettings: opts.pluginSettings } : {}),
    ...(opts.runtimePolicy ? { runtimePolicy: opts.runtimePolicy } : {}),
  };
  const configPath = join(opts.configDir, "runner.json");
  await writeSecret(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
  const caPath = caPem ? join(opts.configDir, "bus-ca.pem") : undefined;
  if (caPath && caPem) await writeSecret(caPath, caPem);
  const outDir = opts.serviceDir ?? join(opts.configDir, "service");
  const platform = opts.platform ?? process.platform;
  const wallModeForUnit: "container" | "host" =
    wall.capabilities.boundary === "container" ? "container" : "host";
  const service = opts.skipService
    ? undefined
    : await writeServiceFile({ ...opts, wallMode: wallModeForUnit, platform, outDir });
  const opt = { ...(caPath ? { caPath } : {}), ...(service ? { service } : {}) };
  return {
    machineId,
    publicKey,
    nkeyPath,
    configPath,
    config: cfg,
    devices: enrolledDevices,
    wallProof,
    ...opt,
  };
}
