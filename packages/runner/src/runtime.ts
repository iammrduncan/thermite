import { randomBytes, randomUUID } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fromSeed } from "@nats-io/nkeys";
import type { ArtifactStorageTarget } from "@thermite/core/machine";
import {
  type DevicePlugin,
  PLUGIN_NAME_RE,
  type PluginApi,
  type RuntimeArtifactProvider,
  type WallBoundary,
  type WallPlugin,
} from "@thermite/core/plugin";
import { createBuiltinDevicePlugins, filterDevicePlugins } from "./devices/index.ts";
import { type RunnerConfigFile, validateExplicitWsFallbackUrl } from "./join.ts";
import { createNatsRunnerBus, type RunnerBus, type RunnerTransportFactory } from "./nats.ts";
import { spawnInProcessGroup } from "./pgid.ts";
import {
  DEFAULT_MAX_ARTIFACT_CACHE_GB,
  DEFAULT_MIN_FREE_DISK_GB,
  listManagedOciVolumes,
  type ManagedOciVolumeInfo,
  type RunnerRuntimePolicy,
  type RuntimeProvisioner,
} from "./runtime-provisioner.ts";
import { normalizeRunnerVersion, RUNNER_VERSION } from "./version.ts";
import {
  type ContainerEngine,
  type ContainerWallPlugin,
  createHostWallPlugin,
  createWallContainerPlugin,
  type GitProbeFn,
  sweepOrphanNotebookContainers,
  type WallHostOptions,
} from "./wall/index.ts";
import { createRunnerWorker, type RunnerDevicePlugin } from "./worker.ts";

export type RunnerArtifactProviderContext = Readonly<{
  workRoot: string;
  artifactCacheDir: string;
  machineId: string;
  controlUrl: string;
  storageTarget: ArtifactStorageTarget;
  wallBoundary: WallBoundary;
  maxArtifactCacheGb: number;
  minFreeDiskGb: number;
  settings: Readonly<Record<string, unknown>>;
  policy: RunnerRuntimePolicy;
  listVolumes?: (
    filterLabels?: Readonly<Record<string, string>>,
  ) => Promise<readonly ManagedOciVolumeInfo[]>;
}>;

export type RunnerArtifactProviderFactory = (
  ctx: RunnerArtifactProviderContext,
) => RuntimeArtifactProvider | Promise<RuntimeArtifactProvider>;

export type RunnerDaemonOptions = Readonly<{
  configDir: string;
  bootId?: string;
  runnerVersion?: string;
  workRoot?: string;
  wallMode?: "container" | "host";
  wsFallbackUrl?: string;
  allowedDevices?: readonly string[];
  runtimePolicy?: RunnerRuntimePolicy;
  runtimeProvisioner?: RuntimeProvisioner;
  heartbeatIntervalMs?: number;
  pollTimeoutMs?: number;
  maxConcurrency?: number;
  signal?: AbortSignal;
  onReady?: (info: {
    machineId: string;
    bootId: string;
    runnerVersion: string;
    wallProofDigest: string;
    devicesCount: number;
  }) => void;
  onError?: (err: unknown, ctx: string) => void;
  transportFactory?: RunnerTransportFactory;
  // optional test injection hooks:
  bus?: RunnerBus;
  wall?: WallPlugin;
  devicePlugins?: readonly RunnerDevicePlugin[];
  artifactProviders?: readonly RuntimeArtifactProvider[];
  availableArtifactProviders?: readonly string[] | (() => readonly string[]);
  loadArtifactProvider?: (
    slug: string,
    policy: RunnerRuntimePolicy,
  ) => Promise<RuntimeArtifactProvider | undefined>;
  gitProbe?: GitProbeFn;
}>;

export type RunnerDaemonHandle = Readonly<{
  machineId: string;
  bootId: string;
  runnerVersion: string;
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

function parsePluginSlugs(
  raw: unknown,
  field: string,
  configPath: string,
  preserveEmpty = false,
): readonly string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || !PLUGIN_RE.test(x.trim()))) {
    throw new Error(`Runner config at ${configPath} has invalid "${field}" field`);
  }
  const list = [...new Set(raw.map((x) => (x as string).trim()).filter(Boolean))];
  return preserveEmpty || list.length > 0 ? list : undefined;
}

function parsePluginSettings(
  raw: unknown,
  field: string,
  configPath: string,
): Record<string, Record<string, unknown>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Runner config at ${configPath} has invalid "${field}" field`);
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!PLUGIN_RE.test(k.trim()) || !v || typeof v !== "object" || Array.isArray(v)) {
      throw new Error(`Runner config at ${configPath} has invalid "${field}.${k}" entry`);
    }
    out[k.trim()] = { ...(v as Record<string, unknown>) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseDomainList(
  raw: unknown,
  field: string,
  configPath: string,
): readonly string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
    throw new Error(`Runner config at ${configPath} has invalid "${field}" field`);
  }
  const out: string[] = [];
  for (const item of raw as string[]) {
    const cleaned = item.trim().toLowerCase().replace(/\.+$/, "");
    if (!cleaned) continue;
    if (/\s/.test(cleaned) || /[\0/\\:@]/.test(cleaned)) {
      throw new Error(`Runner config at ${configPath} has invalid domain "${item}" in "${field}"`);
    }
    if (!out.includes(cleaned)) out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

function parseOptionalNonEmptyString(
  raw: unknown,
  field: string,
  configPath: string,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error(`Runner config at ${configPath} has invalid "${field}" field`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`Runner config at ${configPath} has invalid "${field}" field`);
  }
  return trimmed;
}

function parseOptionalBoolean(
  raw: unknown,
  field: string,
  configPath: string,
): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "boolean") {
    throw new Error(`Runner config at ${configPath} has invalid "${field}" field`);
  }
  return raw;
}

export function parseRunnerConfig(raw: string, path: string): RunnerConfigFile {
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
  const devicePlugins = parsePluginSlugs(obj.devicePlugins, "devicePlugins", path);
  const artifactPlugins = parsePluginSlugs(obj.artifactPlugins, "artifactPlugins", path);
  const pluginSettings = parsePluginSettings(obj.pluginSettings, "pluginSettings", path);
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
    const nonNegNum = (key: string): number | undefined => {
      const val = rp[key];
      if (val === undefined || val === null) return undefined;
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
      throw new Error(`Runner config at ${path} has invalid "runtimePolicy.${key}"`);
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
    const artifactStorage =
      rp.artifactStorage === undefined || rp.artifactStorage === null
        ? undefined
        : rp.artifactStorage === "container_volume" || rp.artifactStorage === "runner_host"
          ? rp.artifactStorage
          : (() => {
              throw new Error(
                `Runner config at ${path} has invalid "runtimePolicy.artifactStorage"`,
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
    const maxCacheGb = nonNegNum("maxCacheGb");
    const maxArtifactCacheGb = nonNegNum("maxArtifactCacheGb");
    const maxBuildCacheGb = nonNegNum("maxBuildCacheGb");
    const minFreeDiskGb = nonNegNum("minFreeDiskGb");
    const rpArtifactPlugins = parsePluginSlugs(
      rp.artifactPlugins,
      "runtimePolicy.artifactPlugins",
      path,
      true,
    );
    const rpPluginSettings = parsePluginSettings(
      rp.pluginSettings,
      "runtimePolicy.pluginSettings",
      path,
    );
    const rpAllowHostHiddenInputs = parseOptionalBoolean(
      rp.allowHostHiddenInputs,
      "runtimePolicy.allowHostHiddenInputs",
      path,
    );
    const rpAllowNotebookEgress = parseOptionalBoolean(
      rp.allowNotebookEgress,
      "runtimePolicy.allowNotebookEgress",
      path,
    );
    const rpAllowedNotebookEgressDomains = parseDomainList(
      rp.allowedNotebookEgressDomains,
      "runtimePolicy.allowedNotebookEgressDomains",
      path,
    );
    const rpDefaultNotebookImage = parseOptionalNonEmptyString(
      rp.defaultNotebookImage,
      "runtimePolicy.defaultNotebookImage",
      path,
    );
    const rpNotebookPythonBin = parseOptionalNonEmptyString(
      rp.notebookPythonBin,
      "runtimePolicy.notebookPythonBin",
      path,
    );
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
      ...(artifactStorage ? { artifactStorage } : {}),
      ...(typeof rp.lockArtifactStorage === "boolean"
        ? { lockArtifactStorage: rp.lockArtifactStorage }
        : {}),
      ...(typeof rp.lockArtifactPlugins === "boolean"
        ? { lockArtifactPlugins: rp.lockArtifactPlugins }
        : {}),
      ...(maxArtifactCacheGb !== undefined ? { maxArtifactCacheGb } : {}),
      ...(maxBuildCacheGb !== undefined ? { maxBuildCacheGb } : {}),
      ...(minFreeDiskGb !== undefined ? { minFreeDiskGb } : {}),
      ...(rpArtifactPlugins !== undefined ? { artifactPlugins: rpArtifactPlugins } : {}),
      ...(rpPluginSettings ? { pluginSettings: rpPluginSettings } : {}),
      ...(rpAllowHostHiddenInputs !== undefined
        ? { allowHostHiddenInputs: rpAllowHostHiddenInputs }
        : {}),
      ...(rpAllowNotebookEgress !== undefined
        ? { allowNotebookEgress: rpAllowNotebookEgress }
        : {}),
      ...(rpAllowedNotebookEgressDomains
        ? { allowedNotebookEgressDomains: rpAllowedNotebookEgressDomains }
        : {}),
      ...(rpDefaultNotebookImage ? { defaultNotebookImage: rpDefaultNotebookImage } : {}),
      ...(rpNotebookPythonBin ? { notebookPythonBin: rpNotebookPythonBin } : {}),
    };
  }
  const topAllowHostHiddenInputs = parseOptionalBoolean(
    obj.allowHostHiddenInputs,
    "allowHostHiddenInputs",
    path,
  );
  const topAllowNotebookEgress = parseOptionalBoolean(
    obj.allowNotebookEgress,
    "allowNotebookEgress",
    path,
  );
  const topAllowedNotebookEgressDomains = parseDomainList(
    obj.allowedNotebookEgressDomains,
    "allowedNotebookEgressDomains",
    path,
  );
  const topDefaultNotebookImage = parseOptionalNonEmptyString(
    obj.defaultNotebookImage,
    "defaultNotebookImage",
    path,
  );
  const topNotebookPythonBin = parseOptionalNonEmptyString(
    obj.notebookPythonBin,
    "notebookPythonBin",
    path,
  );
  const effectiveAllowHostHiddenInputs =
    runtimePolicy?.allowHostHiddenInputs ?? topAllowHostHiddenInputs ?? false;
  const effectiveAllowNotebookEgress =
    runtimePolicy?.allowNotebookEgress ?? topAllowNotebookEgress ?? false;
  const effectiveAllowedNotebookEgressDomains =
    runtimePolicy?.allowedNotebookEgressDomains ?? topAllowedNotebookEgressDomains;
  const effectiveDefaultNotebookImage =
    runtimePolicy?.defaultNotebookImage ?? topDefaultNotebookImage;
  const effectiveNotebookPythonBin = runtimePolicy?.notebookPythonBin ?? topNotebookPythonBin;
  const hasNotebookPolicyFields =
    effectiveAllowNotebookEgress ||
    Boolean(effectiveAllowedNotebookEgressDomains?.length) ||
    Boolean(effectiveDefaultNotebookImage) ||
    Boolean(effectiveNotebookPythonBin);
  const hasExplicitHostHiddenInputs =
    runtimePolicy?.allowHostHiddenInputs !== undefined || topAllowHostHiddenInputs !== undefined;
  const normalizedPolicy: RunnerRuntimePolicy | undefined =
    runtimePolicy || hasNotebookPolicyFields || hasExplicitHostHiddenInputs
      ? {
          ...(runtimePolicy ?? {}),
          ...(hasExplicitHostHiddenInputs
            ? { allowHostHiddenInputs: effectiveAllowHostHiddenInputs }
            : {}),
          allowNotebookEgress: effectiveAllowNotebookEgress,
          ...(effectiveAllowedNotebookEgressDomains
            ? { allowedNotebookEgressDomains: effectiveAllowedNotebookEgressDomains }
            : {}),
          ...(effectiveDefaultNotebookImage
            ? { defaultNotebookImage: effectiveDefaultNotebookImage }
            : {}),
          ...(effectiveNotebookPythonBin ? { notebookPythonBin: effectiveNotebookPythonBin } : {}),
        }
      : undefined;
  return {
    machineId,
    controlUrl,
    natsUrl,
    ...(wsFallbackUrl ? { wsFallbackUrl } : {}),
    ...(transport ? { transport } : {}),
    ...(allowedDevices ? { allowedDevices } : {}),
    ...(devicePlugins ? { devicePlugins } : {}),
    ...(artifactPlugins ? { artifactPlugins } : {}),
    ...(pluginSettings ? { pluginSettings } : {}),
    ...(normalizedPolicy ? { runtimePolicy: normalizedPolicy } : {}),
    allowHostHiddenInputs: effectiveAllowHostHiddenInputs,
    allowNotebookEgress: effectiveAllowNotebookEgress,
    ...(effectiveAllowedNotebookEgressDomains
      ? { allowedNotebookEgressDomains: effectiveAllowedNotebookEgressDomains }
      : {}),
    ...(effectiveDefaultNotebookImage
      ? { defaultNotebookImage: effectiveDefaultNotebookImage }
      : {}),
    ...(effectiveNotebookPythonBin ? { notebookPythonBin: effectiveNotebookPythonBin } : {}),
    wallPlugin: wallPlugin || "wall-container",
    wallVersion: wallVersion || "1.0.0",
  };
}

const PLUGIN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isArtifactProviderPluginManifest(raw: unknown): raw is { readonly name: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== "string" || !PLUGIN_NAME_RE.test(obj.name)) return false;
  const exts = obj.extensions;
  if (!exts || typeof exts !== "object" || Array.isArray(exts)) return false;
  const thermite = (exts as Record<string, unknown>)["com.usethermite"];
  if (!thermite || typeof thermite !== "object" || Array.isArray(thermite)) return false;
  const t = thermite as Record<string, unknown>;
  if (typeof t.runner !== "string" || t.runner.trim().length === 0) return false;
  const hasCategory = t.category === "artifacts";
  const hasProvides =
    Array.isArray(t.provides) && t.provides.some((p) => p === "artifact_provider");
  return hasCategory || hasProvides;
}

export function discoverInstalledArtifactPlugins(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const explicitDir = env.THERMITE_PLUGINS_DIR?.trim();
  const pluginsDir = explicitDir
    ? resolve(explicitDir)
    : resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins");
  if (!existsSync(pluginsDir)) return [];
  let entries: readonly Dirent[];
  try {
    entries = readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !PLUGIN_NAME_RE.test(entry.name)) continue;
    const manifestPath = join(pluginsDir, entry.name, "plugin.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
      if (isArtifactProviderPluginManifest(parsed) && parsed.name === entry.name) {
        found.push(entry.name);
      }
    } catch {
      // Skip malformed manifests without failing discovery.
    }
  }
  found.sort();
  return found;
}

export async function loadRunnerPluginModule(
  slug: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  kind: "transport" | "device" | "artifact" = "transport",
): Promise<Record<string, unknown> | undefined> {
  if (!PLUGIN_RE.test(slug)) throw new Error(`Invalid runner plugin "${slug}".`);
  const f =
    kind === "device" || kind === "artifact"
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

function isRuntimeArtifactProvider(val: unknown): val is RuntimeArtifactProvider {
  if (!val || typeof val !== "object") return false;
  const obj = val as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    typeof obj.version === "string" &&
    typeof obj.listArtifacts === "function" &&
    typeof obj.resolveArtifact === "function"
  );
}

export async function loadRunnerArtifactPlugin(
  slug: string,
  ctx: RunnerArtifactProviderContext,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RuntimeArtifactProvider | undefined> {
  const mod = await loadRunnerPluginModule(slug, env, "artifact");
  if (!mod) return undefined;
  const candidate =
    mod.createRunnerArtifactProvider ??
    mod.createArtifactProvider ??
    mod.artifactProvider ??
    Object.entries(mod).find(
      ([k, v]) => /^create[A-Z].*ArtifactProvider$/.test(k) && typeof v === "function",
    )?.[1] ??
    mod.default;
  if (typeof candidate === "function") {
    const created = await (candidate as RunnerArtifactProviderFactory)(ctx);
    if (isRuntimeArtifactProvider(created)) return created;
    throw new Error(`Runner artifact plugin "${slug}" factory returned invalid provider.`);
  }
  if (isRuntimeArtifactProvider(candidate)) return candidate;
  return undefined;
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
  workRoot: string,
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
      workRoot,
    });
  }
  return createWallContainerPlugin({
    ...(opts.gitProbe ? { gitProbe: opts.gitProbe } : {}),
    workRoot,
  });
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

  const workRoot = opts.workRoot ?? join(configDir, "work");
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
  const wall = selectRunnerWall(opts, cfg, workRoot, (msg) => onError(new Error(msg), "wall_host"));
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
  const runnerVersion = normalizeRunnerVersion(opts.runnerVersion) ?? RUNNER_VERSION;
  const rawWsOverride =
    (opts.wsFallbackUrl?.trim() ? opts.wsFallbackUrl : undefined) ??
    (process.env.THERMITE_WS_FALLBACK_URL?.trim()
      ? process.env.THERMITE_WS_FALLBACK_URL
      : undefined);
  const wsFallbackUrl = rawWsOverride
    ? validateExplicitWsFallbackUrl(rawWsOverride)
    : cfg.wsFallbackUrl;
  const bus =
    opts.bus ??
    (await createNatsRunnerBus({
      machineId: cfg.machineId,
      natsUrl: active?.natsUrlOverride ?? cfg.natsUrl,
      wsFallbackUrl,
      seed,
      caPem,
      preferWs: process.env.THERMITE_NATS_PREFER_WS === "1",
      runnerVersion,
      onError,
      ...(active?.wsFactory ? { wsFactory: active.wsFactory } : {}),
      ...(active?.transportLabel ? { transportLabel: active.transportLabel } : {}),
    }).catch(async (err) => {
      await active?.close().catch(() => {});
      throw err;
    }));

  let workerRef: ReturnType<typeof createRunnerWorker> | null = null;
  const tLabel = active?.transportLabel;
  const pullCtrl = bus.pullCtrlJob;
  const workerBus: RunnerBus = {
    transport: bus.transport,
    ...(bus.notebookBus ? { notebookBus: bus.notebookBus } : {}),
    pullJob: (t) => bus.pullJob(t),
    ...(pullCtrl ? { pullCtrlJob: (t) => pullCtrl.call(bus, t) } : {}),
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

  const controlUrl = active?.loopbackControlUrl ?? cfg.controlUrl;
  let cachedEngine: ContainerEngine | null | undefined;
  const detectEngineOnce = async (): Promise<ContainerEngine | null> => {
    if (cachedEngine !== undefined) return cachedEngine;
    if (wall.capabilities.boundary !== "container") {
      cachedEngine = null;
      return null;
    }
    for (const candidate of ["podman", "docker"] as const) {
      const res = await spawnInProcessGroup([candidate, "info"], { timeoutMs: 5_000 }).catch(
        () => null,
      );
      if (res && res.exitCode === 0 && !res.timedOut && !res.cancelled) {
        cachedEngine = candidate;
        return candidate;
      }
    }
    cachedEngine = null;
    return null;
  };
  const listVolumes = async (
    filterLabels?: Readonly<Record<string, string>>,
  ): Promise<readonly ManagedOciVolumeInfo[]> => {
    if (opts.runtimeProvisioner) {
      return opts.runtimeProvisioner.listVolumes(filterLabels);
    }
    const eng = await detectEngineOnce();
    if (!eng) return [];
    return listManagedOciVolumes(eng, spawnInProcessGroup, filterLabels);
  };
  const buildArtifactProviderContext = (
    artSlug: string,
    policySnapshot: RunnerRuntimePolicy,
  ): RunnerArtifactProviderContext => {
    const mergedSettings: Record<string, Record<string, unknown>> = {
      ...(cfg.pluginSettings ?? {}),
      ...(policySnapshot.pluginSettings ?? {}),
    };
    const storageTarget: ArtifactStorageTarget =
      policySnapshot.artifactStorage ??
      (wall.capabilities.boundary === "container" ? "container_volume" : "runner_host");
    return {
      workRoot,
      artifactCacheDir: join(workRoot, "artifacts", artSlug),
      machineId: cfg.machineId,
      controlUrl,
      storageTarget,
      wallBoundary: wall.capabilities.boundary,
      maxArtifactCacheGb: policySnapshot.maxArtifactCacheGb ?? DEFAULT_MAX_ARTIFACT_CACHE_GB,
      minFreeDiskGb: policySnapshot.minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB,
      settings: mergedSettings[artSlug] ?? {},
      policy: policySnapshot,
      listVolumes,
    };
  };
  const loadArtifactProvider =
    opts.loadArtifactProvider ??
    (async (
      artSlug: string,
      policySnapshot: RunnerRuntimePolicy,
    ): Promise<RuntimeArtifactProvider | undefined> => {
      const installed = discoverInstalledArtifactPlugins(process.env);
      if (!installed.includes(artSlug)) return undefined;
      return loadRunnerArtifactPlugin(
        artSlug,
        buildArtifactProviderContext(artSlug, policySnapshot),
      );
    });
  let artifactProviders: readonly RuntimeArtifactProvider[];
  if (opts.artifactProviders) {
    artifactProviders = opts.artifactProviders;
  } else {
    const artSlugs =
      effectivePolicy?.artifactPlugins !== undefined
        ? [...effectivePolicy.artifactPlugins]
        : [...(cfg.artifactPlugins ?? [])];
    const loadedArt: RuntimeArtifactProvider[] = [];
    const seenArtIds = new Set<string>();
    for (const artSlug of artSlugs) {
      const provider = await loadRunnerArtifactPlugin(
        artSlug,
        buildArtifactProviderContext(artSlug, effectivePolicy ?? {}),
      );
      if (!provider) {
        throw new Error(`Runner artifact plugin "${artSlug}" is not installed.`);
      }
      if (!seenArtIds.has(provider.id)) {
        seenArtIds.add(provider.id);
        loadedArt.push(provider);
      }
    }
    artifactProviders = loadedArt;
  }
  const availableArtifactProviders =
    opts.availableArtifactProviders ?? (() => discoverInstalledArtifactPlugins(process.env));

  const persistRuntimePolicy = async (nextPolicy: RunnerRuntimePolicy): Promise<void> => {
    const latestRaw = await readFile(configPath, "utf8");
    const latestObj = JSON.parse(latestRaw) as Record<string, unknown>;
    const updated: Record<string, unknown> = { ...latestObj, runtimePolicy: nextPolicy };
    if (nextPolicy.artifactPlugins !== undefined) {
      delete updated.artifactPlugins;
    }
    const tmpPath = `${configPath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, configPath);
  };

  const bootId = opts.bootId?.trim() || randomUUID();
  if (wall.capabilities.boundary === "container") {
    const wallWithMeta = wall as ContainerWallPlugin;
    const engine = wallWithMeta.detectEngine
      ? await wallWithMeta.detectEngine().catch(() => null)
      : opts.runtimeProvisioner
        ? await opts.runtimeProvisioner.detectEngine().catch(() => null)
        : null;
    if (engine) {
      await sweepOrphanNotebookContainers({
        engine,
        currentBootId: bootId,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }).catch((err) => onError(err, "nb_orphan_sweep"));
    }
  }
  const worker = createRunnerWorker({
    machineId: cfg.machineId,
    bootId,
    runnerVersion,
    controlUrl,
    ...(active?.forceControlGitProxy ? { forceControlGitProxy: true } : {}),
    bus: workerBus,
    wall,
    workRoot,
    devicePlugins,
    ...(artifactProviders.length ? { artifactProviders } : {}),
    availableArtifactProviders,
    loadArtifactProvider,
    ...(effectivePolicy ? { runtimePolicy: effectivePolicy } : {}),
    ...(opts.runtimeProvisioner ? { runtimeProvisioner: opts.runtimeProvisioner } : {}),
    persistRuntimePolicy,
    dedupStatePath: join(configDir, "dedup.json"),
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 5_000,
    pollTimeoutMs: opts.pollTimeoutMs ?? 5_000,
    ...(opts.maxConcurrency !== undefined ? { maxConcurrency: opts.maxConcurrency } : {}),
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

  opts.onReady?.({
    machineId: cfg.machineId,
    bootId,
    runnerVersion,
    wallProofDigest: proofDigest,
    devicesCount,
  });
  return { machineId: cfg.machineId, bootId, runnerVersion, wallProofDigest: proofDigest, stop };
}
