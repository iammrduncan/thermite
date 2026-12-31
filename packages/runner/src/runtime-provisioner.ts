import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isValidRuntimeMountTarget,
  isValidSafeVolumeName,
  RUNTIME_MOUNT_PREFIXES,
} from "@thermite/core/api";
import type * as M from "@thermite/core/machine";
import { DEFAULT_PREWARM_TIMEOUT_MS } from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import { isSafeBuildCacheVolumeName, PLUGIN_NAME_RE } from "@thermite/core/plugin";
import type { RunnerJobRuntimeSpec } from "./nats.ts";
import { spawnInProcessGroup } from "./pgid.ts";
import {
  type BuildCacheDomain,
  buildCacheVolumeLabels,
  type ContainerEngine,
  type ContainerExecRunner,
  DEFAULT_MAX_PROCS,
  DEFAULT_TMPFS_MB,
  DEFAULT_WALL_IMAGE,
  ensureBuildCacheVolume,
  resolveBuildCacheDomainForRole,
  validateCacheMount,
} from "./wall/container.ts";

type R<T> = Readonly<T>;

export const DEFAULT_MAX_ARTIFACT_CACHE_GB = 200;
export const DEFAULT_MAX_BUILD_CACHE_GB = 20;
export const DEFAULT_MIN_FREE_DISK_GB = 10;
export const ARTIFACT_LIST_CACHE_TTL_MS = 60_000;
export const MAX_ADVERTISED_ARTIFACTS = 200;

export type RunnerRuntimePolicy = R<{
  imagePolicyMode?: M.RuntimeImagePolicyMode;
  allowedImages?: readonly string[];
  allowDockerfileBuild?: boolean;
  requireDigestPin?: boolean;
  maxCacheGb?: number;
  maxBuildCacheGb?: number;
  artifacts?: R<Record<string, string>>;
  allowedHostEnv?: readonly string[];
  artifactStorage?: M.ArtifactStorageTarget;
  lockArtifactStorage?: boolean;
  lockArtifactPlugins?: boolean;
  maxArtifactCacheGb?: number;
  minFreeDiskGb?: number;
  artifactPlugins?: readonly string[];
  pluginSettings?: R<Record<string, Record<string, unknown>>>;
  allowHostHiddenInputs?: boolean;
  allowNotebookEgress?: boolean;
  allowedNotebookEgressDomains?: readonly string[];
  defaultNotebookImage?: string;
  notebookPythonBin?: string;
}>;

export type RuntimeProvisionerOptions = R<{
  workRoot: string;
  policy?: RunnerRuntimePolicy;
  engine?: ContainerEngine | "auto";
  defaultImage?: string;
  execRunner?: ContainerExecRunner;
  artifactProviders?: readonly P.RuntimeArtifactProvider[];
  availableArtifactProviders?: readonly string[] | (() => readonly string[]);
  loadArtifactProvider?: (
    slug: string,
    policy: RunnerRuntimePolicy,
  ) => Promise<P.RuntimeArtifactProvider | undefined>;
  wallBoundary?: P.WallBoundary;
  controlUrl?: string;
  persistPolicy?: (nextPolicy: RunnerRuntimePolicy) => Promise<void>;
  arch?: string;
  now?: () => number;
  machineId?: string;
}>;

export type PrepareRuntimeInput = R<{
  jobId: string;
  runtime?: RunnerJobRuntimeSpec;
  executionRole?: M.ExecutionRole;
  allowDockerfileBuild?: boolean;
  workspaceDir?: string;
  skipImage?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (stream: "stdout" | "stderr", line: string) => void;
}>;

export type PreparedRuntime = R<{
  image?: string;
  imageDigest?: string;
  cacheHit: boolean;
  mounts: readonly P.ReadOnlyMount[];
  env: R<Record<string, string>>;
  tmpfsMb: number;
  tmpfsExec: boolean;
  maxProcs: number;
  hostEnvAllowlist?: readonly string[];
  release(): Promise<void>;
}>;

export type PruneCacheScope = "images" | "artifacts" | "build_cache" | "all";
export type PruneCacheOptions = R<{
  maxCacheGb?: number;
  all?: boolean;
  scope?: PruneCacheScope;
  slug?: string;
  runId?: string;
}>;
export type PruneCacheResult = R<{
  reclaimedBytes: number;
  cacheUsedBytes: number;
  prunedRefs: readonly string[];
  skippedActiveRefs?: readonly string[];
}>;
export type PrepareBuildCacheInput = R<{
  runId: string;
  laneId?: string;
  epoch?: number | string;
  executionRole?: M.ExecutionRole;
  cacheDomain?: BuildCacheDomain;
  cacheMounts: readonly P.WallCacheMount[];
  blockedTargets?: ReadonlySet<string>;
  skipContainerVolumes?: boolean;
  maxBuildCacheGb?: number;
  signal?: AbortSignal;
}>;
export type PreparedBuildCache = R<{
  mounts: readonly P.WallCacheMount[];
  release(): Promise<void>;
}>;

export type RunArtifactOpInput = R<{
  jobId: string;
  providerId?: string;
  op: P.MachineArtifactOpKind;
  params?: R<Record<string, unknown>>;
  prepToken?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (stream: "stdout" | "stderr", line: string) => void;
}>;

export type RunArtifactOpCode = "CONFLICT" | "FORBIDDEN" | "NOT_FOUND" | "INVALID_INPUT" | "FAILED";

export type RunArtifactOpResult = R<{
  ok: boolean;
  code?: RunArtifactOpCode;
  detail?: string;
  previousStorage?: M.ArtifactStorageTarget;
  artifactStorage?: M.ArtifactStorageTarget;
  previousArtifactPlugins?: readonly string[];
  artifactPlugins?: readonly string[];
  availableArtifactProviders?: readonly string[];
  reclaimedBytes?: number;
  prunedRefs?: readonly string[];
  skippedActiveRefs?: readonly string[];
  artifacts?: readonly M.MachineArtifactInfo[];
  data?: R<Record<string, unknown>>;
}>;

export type ManagedOciVolumeInfo = R<{
  name: string;
  labels: R<Record<string, string>>;
}>;

export type RuntimeProvisioner = R<{
  prepare(input: PrepareRuntimeInput): Promise<PreparedRuntime>;
  prepareBuildCache?(input: PrepareBuildCacheInput): Promise<PreparedBuildCache>;
  pruneCache(opts?: PruneCacheOptions): Promise<PruneCacheResult>;
  listArtifacts(): Promise<readonly M.MachineArtifactInfo[]>;
  getCapabilities(
    opts?: R<{ cdiReady?: boolean; wallBoundary?: P.WallBoundary }>,
  ): Promise<M.MachineRuntimeCapabilities>;
  detectEngine(): Promise<ContainerEngine | null>;
  runArtifactOp(input: RunArtifactOpInput): Promise<RunArtifactOpResult>;
  stageIntoVolume(
    spec: P.RuntimeArtifactVolumeStageSpec,
    opts?: R<{ signal?: AbortSignal; onLine?: (line: string) => void }>,
  ): Promise<void>;
  removeVolume(volumeName: string): Promise<void>;
  listVolumes(filterLabels?: R<Record<string, string>>): Promise<readonly ManagedOciVolumeInfo[]>;
  listBuildCacheVolumes?(
    filterLabels?: R<Record<string, string>>,
  ): Promise<readonly ManagedOciVolumeInfo[]>;
  getArtifactCacheDir(providerId: string): string;
}>;

type CacheEntry = { ref: string; digest: string; sizeBytes: number; lastUsedAt: number };
type CacheState = { entries: Record<string, CacheEntry> };
type BuildCacheEntry = {
  volumeName: string;
  runId?: string;
  epoch?: string;
  laneId?: string;
  sizeBytes: number;
  lastUsedAt: number;
};
type BuildCacheState = { entries: Record<string, BuildCacheEntry> };

const DEFAULT_MAX_CACHE_GB = 40;
const DEFAULT_PREPARE_TIMEOUT_MS = 600_000;
const MAX_DOCKERFILE_BYTES = 65_536;
const MAX_CONTEXT_HASH_FILES = 2_048;
const MAX_CONTEXT_HASH_BYTES = 8 * 1024 * 1024;
export const LOCAL_THERMITE_RT_TAG_RE = /^localhost\/thermite-rt:[a-f0-9]{16}$/;

export function assertHiddenArtifactMountsAllowed(
  executionRole: M.ExecutionRole | undefined,
  baseMounts: readonly M.JobDispatchRuntimeMount[],
  hiddenArtifactMounts: readonly M.JobDispatchRuntimeMount[],
  extraBlockedTargets: readonly string[] = [],
): void {
  if (hiddenArtifactMounts.length === 0) return;
  if (executionRole !== "judge" && executionRole !== "clean_room") {
    throw new RuntimeProvisionerError(
      "FORBIDDEN",
      `FORBIDDEN: hiddenArtifactMounts are restricted to judge/clean_room jobs (got executionRole=${executionRole ?? "unset"})`,
    );
  }
  const norm = (raw: string) => path.posix.normalize(raw.trim()).replace(/\/+$/, "") || "/";
  const baseTargets = [
    ...baseMounts.map((m) => norm(m.target)),
    ...extraBlockedTargets.map((t) => norm(t)),
  ];
  const seen = new Set<string>();
  for (const hm of hiddenArtifactMounts) {
    const nt = norm(hm.target);
    if (seen.has(nt)) {
      throw new RuntimeProvisionerError(
        "FORBIDDEN",
        `FORBIDDEN: duplicate hiddenArtifactMounts target '${hm.target}'`,
      );
    }
    for (const bt of baseTargets) {
      if (nt === bt || nt.startsWith(`${bt}/`) || bt.startsWith(`${nt}/`)) {
        throw new RuntimeProvisionerError(
          "FORBIDDEN",
          `FORBIDDEN: hiddenArtifactMounts target '${hm.target}' collides with runtime mount '${bt}'`,
        );
      }
    }
    seen.add(nt);
  }
}

export class RuntimeProvisionerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RuntimeProvisionerError";
    this.code = code;
  }
}

const DIGEST_PIN_RE = /@sha256:[a-f0-9]{64}$/;
const SHA256_RE = /(?:^|@)(sha256:[a-f0-9]{64})\b/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const SAFE_BUILD_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM", "XDG_RUNTIME_DIR"] as const;
const SAFE_PROVIDER_DIR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const isErrno = (e: unknown, code: string) => e instanceof Error && "code" in e && e.code === code;
const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
const nonNegInt = (v: number): number => (Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

export function matchImageGlob(image: string, pattern: string): boolean {
  const escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexSrc = `^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`;
  return new RegExp(regexSrc).test(image);
}

function validateMountTarget(target: string, extraPrefixes?: readonly string[]): string {
  const t = target.trim();
  if (!t || t.includes(":") || !isValidRuntimeMountTarget(t, extraPrefixes)) {
    const prefixes = [...RUNTIME_MOUNT_PREFIXES, ...(extraPrefixes ?? [])];
    throw new Error(
      `Invalid artifact mount target '${target}' (must start with ${prefixes.join(", ")})`,
    );
  }
  return t;
}

function validateVolumeName(volumeName: string): string {
  if (!isValidSafeVolumeName(volumeName) || volumeName.includes("..")) {
    throw new Error(`Invalid artifact volume name: ${volumeName}`);
  }
  return volumeName;
}

function validateRelativeRepoPath(rel: string, label: string): string {
  const trimmed = rel.trim();
  if (!trimmed || trimmed.includes("\0") || path.isAbsolute(trimmed)) {
    throw new Error(`Invalid ${label} path: ${rel}`);
  }
  const parts = trimmed.split(/[\\/]+/);
  if (parts.some((p) => p === ".." || p === ".git")) {
    throw new Error(`Unsafe ${label} path: ${rel}`);
  }
  return trimmed;
}

function lastNonEmptyLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(0, 240);
}

function normalizeDigest(
  rawId: string,
  repoDigestsRaw: string,
): { digest?: string; pinnedRef?: string } {
  const repoDigests = repoDigestsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const rd of repoDigests) {
    const m = SHA256_RE.exec(rd);
    if (m?.[1]) return { digest: m[1], pinnedRef: rd };
  }
  const id = rawId.trim();
  const idMatch = SHA256_RE.exec(id);
  if (idMatch?.[1]) return { digest: idMatch[1] };
  if (HEX64_RE.test(id)) return { digest: `sha256:${id}` };
  return {};
}

function scrubbedBuildEnv(tmpDir: string): Record<string, string> {
  const env: Record<string, string> = { HOME: tmpDir, TMPDIR: tmpDir };
  for (const k of SAFE_BUILD_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

export async function listManagedOciVolumes(
  engine: ContainerEngine,
  exec: ContainerExecRunner,
  filterLabels?: R<Record<string, string>>,
  signal?: AbortSignal,
  validateName: (name: string) => boolean = (n) => isValidSafeVolumeName(n) && !n.includes(".."),
): Promise<readonly ManagedOciVolumeInfo[]> {
  const lsArgs = [engine, "volume", "ls"];
  const entries = Object.entries(filterLabels ?? {}).filter(
    ([k, v]) => Boolean(k) && !k.includes("\0") && !v.includes("\0"),
  );
  if (entries.length > 0) {
    for (const [k, v] of entries) {
      lsArgs.push("--filter", `label=${k}=${v}`);
    }
  } else {
    lsArgs.push("--filter", "label=thermite.managed=true");
  }
  lsArgs.push("--format", "{{.Name}}");
  const lsRes = await exec(lsArgs, { timeoutMs: 15_000, signal }).catch(() => null);
  if (lsRes?.exitCode !== 0 || lsRes.timedOut || lsRes.cancelled) {
    return [];
  }
  const names = [
    ...new Set(
      lsRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && validateName(s)),
    ),
  ];
  if (names.length === 0) return [];
  const inspectRes = await exec([engine, "volume", "inspect", ...names], {
    timeoutMs: 15_000,
    signal,
  }).catch(() => null);
  if (inspectRes?.exitCode !== 0 || inspectRes.timedOut || inspectRes.cancelled) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(inspectRes.stdout);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : [];
  const out: ManagedOciVolumeInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const obj = row as Record<string, unknown>;
    const rawName =
      typeof obj.Name === "string" ? obj.Name : typeof obj.name === "string" ? obj.name : "";
    const name = rawName.trim();
    if (!name || !validateName(name)) continue;
    const rawLabels = obj.Labels ?? obj.labels;
    const labels: Record<string, string> = {};
    if (rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)) {
      for (const [k, v] of Object.entries(rawLabels as Record<string, unknown>)) {
        if (typeof v === "string") labels[k] = v;
      }
    }
    out.push({ name, labels });
  }
  return out;
}

export async function listBuildCacheOciVolumes(
  engine: ContainerEngine,
  exec: ContainerExecRunner,
  filterLabels?: R<Record<string, string>>,
  signal?: AbortSignal,
): Promise<readonly ManagedOciVolumeInfo[]> {
  const labels: Record<string, string> = {
    "thermite.managed": "true",
    "thermite.kind": "build_cache",
    ...(filterLabels ?? {}),
  };
  return listManagedOciVolumes(engine, exec, labels, signal, isSafeBuildCacheVolumeName);
}

function parsePrepareDedupKey(line: string): string | null {
  if (!line.startsWith("[prepare_runtime]")) return null;
  const fields: Record<string, string> = {};
  for (const tok of line.slice("[prepare_runtime]".length).trim().split(/\s+/)) {
    const eq = tok.indexOf("=");
    if (eq > 0) fields[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  const stage = fields.stage;
  if (!stage) return null;
  if (stage === "prepare_artifacts") {
    const artStage = fields.artifactStage;
    if (artStage === "downloading") return null;
    if (artStage === "pending" || artStage === "cached" || artStage === "failed") {
      return `prepare_artifacts|${fields.artifact ?? ""}|${artStage}|${fields.digest ?? ""}`;
    }
    return null;
  }
  if (
    stage === "ready" ||
    stage === "cached" ||
    stage === "preparing" ||
    stage === "pulling" ||
    stage === "building"
  ) {
    return `${stage}|${fields.image ?? fields.tag ?? ""}|${fields.digest ?? ""}`;
  }
  return null;
}

function createDedupPrepareEmitter(
  onLine?: (stream: "stdout" | "stderr", line: string) => void,
): (stream: "stdout" | "stderr", line: string) => void {
  let lastPrepareLine: string | null = null;
  let lastPrepareKey: string | null = null;
  return (stream, line) => {
    if (!onLine) return;
    if (line.startsWith("[prepare_runtime]")) {
      if (line === lastPrepareLine) return;
      const key = parsePrepareDedupKey(line);
      if (key !== null && key === lastPrepareKey) return;
      lastPrepareLine = line;
      lastPrepareKey = key;
    }
    onLine(stream, line);
  };
}

function formatPrepareArtifactsLine(fields: {
  artifact?: string;
  provider?: string;
  artifactStage?: M.RuntimePrepareArtifactStage;
  storageTarget?: M.ArtifactStorageTarget;
  bytesDone?: number;
  bytesTotal?: number;
  rateBps?: number;
  digest?: string;
  detail?: string;
}): string {
  const parts = ["[prepare_runtime]", "stage=prepare_artifacts"];
  if (fields.artifact) parts.push(`artifact=${fields.artifact}`);
  if (fields.provider) parts.push(`provider=${fields.provider}`);
  if (fields.artifactStage) parts.push(`artifactStage=${fields.artifactStage}`);
  if (fields.storageTarget) parts.push(`storageTarget=${fields.storageTarget}`);
  if (fields.bytesDone !== undefined) parts.push(`bytesDone=${nonNegInt(fields.bytesDone)}`);
  if (fields.bytesTotal !== undefined) parts.push(`bytesTotal=${nonNegInt(fields.bytesTotal)}`);
  if (fields.rateBps !== undefined) parts.push(`rateBps=${nonNegInt(fields.rateBps)}`);
  if (fields.digest) parts.push(`digest=${fields.digest}`);
  if (fields.detail) {
    const clean = fields.detail.replace(/\s+/g, " ").trim().slice(0, 200);
    if (clean) parts.push(`detail=${clean}`);
  }
  return parts.join(" ");
}

function extractSourceScheme(source?: string): string | undefined {
  if (!source) return undefined;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(source.trim());
  return m?.[1]?.toLowerCase();
}

function normalizeArtifactInfo(
  raw: P.RuntimeArtifactInfo,
  providerId?: string,
): M.MachineArtifactInfo {
  const storageTarget = raw.storageTarget ?? raw.storage;
  return {
    name: raw.name,
    kind: raw.kind,
    ...(raw.sizeBytes !== undefined ? { sizeBytes: nonNegInt(raw.sizeBytes) } : {}),
    available: raw.available,
    ...((raw.provider ?? providerId) ? { provider: raw.provider ?? providerId } : {}),
    ...(raw.source ? { source: raw.source } : {}),
    ...(raw.revision ? { revision: raw.revision } : {}),
    ...(raw.digest ? { digest: raw.digest } : {}),
    ...(raw.format ? { format: raw.format } : {}),
    ...(storageTarget ? { storageTarget, storage: storageTarget } : {}),
    ...(raw.managed !== undefined ? { managed: raw.managed } : {}),
    ...(raw.hasPickleWeights !== undefined ? { hasPickleWeights: raw.hasPickleWeights } : {}),
    ...(raw.activeRuns !== undefined ? { activeRuns: nonNegInt(raw.activeRuns) } : {}),
    ...(raw.verifiedAt ? { verifiedAt: raw.verifiedAt } : {}),
    ...(raw.tags?.length ? { tags: [...raw.tags] } : {}),
    ...(raw.lastUsedAt !== undefined ? { lastUsedAt: nonNegInt(raw.lastUsedAt) } : {}),
  };
}

function capAndSortArtifacts(items: readonly M.MachineArtifactInfo[]): M.MachineArtifactInfo[] {
  if (items.length <= MAX_ADVERTISED_ARTIFACTS) {
    return [...items].sort((a, b) => a.name.localeCompare(b.name));
  }
  const prioritized = [...items]
    .sort((a, b) => {
      const aActive = (a.activeRuns ?? 0) > 0 ? 1 : 0;
      const bActive = (b.activeRuns ?? 0) > 0 ? 1 : 0;
      if (bActive !== aActive) return bActive - aActive;
      const aManaged = a.managed ? 1 : 0;
      const bManaged = b.managed ? 1 : 0;
      if (bManaged !== aManaged) return bManaged - aManaged;
      const aUsed = a.lastUsedAt ?? 0;
      const bUsed = b.lastUsedAt ?? 0;
      if (bUsed !== aUsed) return bUsed - aUsed;
      return a.name.localeCompare(b.name);
    })
    .slice(0, MAX_ADVERTISED_ARTIFACTS);
  return prioritized.sort((a, b) => a.name.localeCompare(b.name));
}

function extractMountFromOpParams(
  params?: R<Record<string, unknown>>,
  providerId?: string,
): M.CampaignRuntimeMount | null {
  if (!params) return null;
  const rawMount =
    params.mount && typeof params.mount === "object" && !Array.isArray(params.mount)
      ? (params.mount as Record<string, unknown>)
      : params;
  const artifact =
    typeof rawMount.artifact === "string" && rawMount.artifact.trim()
      ? rawMount.artifact.trim()
      : typeof rawMount.slug === "string" && rawMount.slug.trim()
        ? rawMount.slug.trim()
        : "";
  if (!artifact) return null;
  const target =
    typeof rawMount.target === "string" && rawMount.target.trim()
      ? rawMount.target.trim()
      : `/artifacts/${artifact}`;
  const provider =
    typeof rawMount.provider === "string" && rawMount.provider.trim()
      ? rawMount.provider.trim()
      : providerId;
  const source =
    typeof rawMount.source === "string" && rawMount.source.trim()
      ? rawMount.source.trim()
      : undefined;
  const revision =
    typeof rawMount.revision === "string" && rawMount.revision.trim()
      ? rawMount.revision.trim()
      : undefined;
  const digest =
    typeof rawMount.digest === "string" && rawMount.digest.trim()
      ? rawMount.digest.trim()
      : undefined;
  const env =
    typeof rawMount.env === "string" && rawMount.env.trim() ? rawMount.env.trim() : undefined;
  const files = Array.isArray(rawMount.files)
    ? rawMount.files.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : undefined;
  return {
    artifact,
    target,
    ...(env ? { env } : {}),
    ...(typeof rawMount.optional === "boolean" ? { optional: rawMount.optional } : {}),
    ...(provider ? { provider } : {}),
    ...(source ? { source } : {}),
    ...(revision ? { revision } : {}),
    ...(files?.length ? { files } : {}),
    ...(digest ? { digest } : {}),
  };
}

const GLOB_META_RE = /[*?[]/;
const REMOTE_URL_RE = /^(?:https?:\/\/|git:\/\/|git@|ssh:\/\/)/i;
const HEREDOC_RE = /<<(-)?\s*(?:["']([^"']+)["']|([A-Za-z_][A-Za-z0-9_]*))/;

function matchSegmentGlob(seg: string, pat: string): boolean {
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < seg.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === seg[si])) {
      si += 1;
      pi += 1;
    } else if (pi < pat.length && pat[pi] === "*") {
      starPi = pi;
      starSi = si;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi += 1;
  return pi === pat.length;
}

export function matchContextGlob(relPosixPath: string, pattern: string): boolean {
  const pathSegs = relPosixPath.split("/").filter(Boolean);
  const patSegs = pattern.split("/").filter(Boolean);
  const n = pathSegs.length;
  const m = patSegs.length;
  let prev = new Uint8Array(m + 1);
  prev[0] = 1;
  for (let j = 1; j <= m; j += 1) {
    if (patSegs[j - 1] === "**") prev[j] = prev[j - 1] ?? 0;
  }
  for (let i = 1; i <= n; i += 1) {
    const curr = new Uint8Array(m + 1);
    const seg = pathSegs[i - 1] ?? "";
    for (let j = 1; j <= m; j += 1) {
      const p = patSegs[j - 1] ?? "";
      if (p === "**") {
        curr[j] = (curr[j - 1] ?? 0) | (prev[j] ?? 0) ? 1 : 0;
      } else if ((prev[j - 1] ?? 0) === 1 && matchSegmentGlob(seg, p)) {
        curr[j] = 1;
      }
    }
    prev = curr;
  }
  return prev[m] === 1;
}

type DockerignoreRule = R<{ negated: boolean; pattern: string }>;

function normalizeDockerPattern(raw: string): string {
  const norm = raw.trim().replaceAll("\\", "/");
  const stripped = norm.replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
  return stripped;
}

export function parseDockerignore(
  content: string,
): (relPosixPath: string, isDir?: boolean) => boolean {
  const rules: DockerignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const body = normalizeDockerPattern(negated ? trimmed.slice(1) : trimmed);
    if (!body) continue;
    rules.push({ negated, pattern: body });
  }
  return (relPosixPath: string) => {
    const clean = normalizeDockerPattern(relPosixPath);
    if (!clean) return false;
    const parts = clean.split("/");
    if (parts[0] === ".git" || parts[0] === ".thermite-artifacts") return true;
    let ignored = false;
    for (const rule of rules) {
      let matched = matchContextGlob(clean, rule.pattern);
      if (!matched && parts.length > 1) {
        let prefix = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
          prefix = i === 0 ? (parts[i] ?? "") : `${prefix}/${parts[i] ?? ""}`;
          if (matchContextGlob(prefix, rule.pattern)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) ignored = !rule.negated;
    }
    return ignored;
  };
}

function splitShellTokens(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let inTok = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
        cur += raw[i] ?? "";
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inTok = true;
    } else if (/\s/.test(ch)) {
      if (inTok) {
        tokens.push(cur);
        cur = "";
        inTok = false;
      }
    } else if (ch === "\\" && i + 1 < raw.length) {
      i += 1;
      cur += raw[i] ?? "";
      inTok = true;
    } else {
      cur += ch;
      inTok = true;
    }
  }
  if (inTok) tokens.push(cur);
  return tokens;
}

function expandDockerfileVars(
  token: string,
  args: ReadonlyMap<string, string>,
): { value: string; unresolved: boolean } {
  let unresolved = false;
  const value = token.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (full, bracedName?: string, op?: string, fallback?: string, bareName?: string) => {
      const name = bracedName ?? bareName ?? "";
      const hit = args.get(name);
      if (hit !== undefined && (op !== ":-" || hit.length > 0)) return hit;
      if (fallback !== undefined) return fallback;
      unresolved = true;
      return full;
    },
  );
  return { value, unresolved };
}

export type ParsedDockerfileContextSources = R<{
  sources: readonly string[];
  hasWildcardRoot: boolean;
}>;

export function parseDockerfileContextSources(
  dockerfileBytes: string,
  buildArgs?: R<Record<string, string>>,
): ParsedDockerfileContextSources {
  const rawLines = dockerfileBytes.split(/\r?\n/);
  let escapeChar = "\\";
  let lineIdx = 0;
  while (lineIdx < rawLines.length) {
    const t = (rawLines[lineIdx] ?? "").trim();
    if (!t) {
      lineIdx += 1;
      continue;
    }
    const escMatch = /^#\s*escape\s*=\s*([\\`])\s*$/i.exec(t);
    if (escMatch?.[1]) {
      escapeChar = escMatch[1];
      lineIdx += 1;
      continue;
    }
    if (t.startsWith("#")) {
      lineIdx += 1;
      continue;
    }
    break;
  }

  // Unfold logical instructions while skipping comments and heredoc bodies
  const instructions: string[] = [];
  let heredocDelim: { delim: string; stripTabs: boolean } | null = null;
  let buf = "";
  for (let i = lineIdx; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    if (heredocDelim) {
      const cmp = heredocDelim.stripTabs ? line.replace(/^\t+/, "") : line;
      if (cmp === heredocDelim.delim) heredocDelim = null;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      if (buf) {
        instructions.push(buf);
        buf = "";
      }
      continue;
    }
    if (trimmed.startsWith("#")) {
      continue;
    }
    const endsWithEscape =
      trimmed.endsWith(escapeChar) && !trimmed.endsWith(`${escapeChar}${escapeChar}`);
    const piece = endsWithEscape ? trimmed.slice(0, -1).trimEnd() : trimmed;
    buf = buf ? `${buf} ${piece}` : piece;
    if (!endsWithEscape) {
      instructions.push(buf);
      const hd = HEREDOC_RE.exec(buf);
      if (hd) {
        const delim = hd[2] ?? hd[3];
        if (delim) heredocDelim = { delim, stripTabs: hd[1] === "-" };
      }
      buf = "";
    }
  }
  if (buf) instructions.push(buf);

  const argMap = new Map<string, string>();
  for (const [k, v] of Object.entries(buildArgs ?? {})) argMap.set(k, v);

  const sources: string[] = [];
  const seen = new Set<string>();
  let hasWildcardRoot = false;

  for (const instr of instructions) {
    const argMatch = /^ARG\s+(.+)$/i.exec(instr);
    if (argMatch?.[1]) {
      for (const part of splitShellTokens(argMatch[1])) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          const k = part.slice(0, eq).trim();
          const v = part.slice(eq + 1);
          if (k && !argMap.has(k)) argMap.set(k, v);
        }
      }
      continue;
    }

    const m = /^(COPY|ADD)\s+([\s\S]+)$/i.exec(instr);
    if (!m?.[1] || !m[2]) continue;
    const op = m[1].toUpperCase();
    let rest = m[2].trim();
    let fromStage = false;
    while (rest.startsWith("--")) {
      const sp = rest.search(/\s/);
      const flag = sp >= 0 ? rest.slice(0, sp) : rest;
      if (/^--from=/i.test(flag)) fromStage = true;
      rest = sp >= 0 ? rest.slice(sp).trimStart() : "";
    }
    if (fromStage || !rest) continue;

    let tokens: string[];
    if (rest.startsWith("[")) {
      try {
        const parsed = JSON.parse(rest) as unknown;
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
          tokens = parsed;
        } else {
          tokens = splitShellTokens(rest);
        }
      } catch {
        tokens = splitShellTokens(rest);
      }
    } else {
      tokens = splitShellTokens(rest);
    }
    if (tokens.length < 2) continue;
    const srcTokens = tokens.slice(0, -1);

    for (const rawTok of srcTokens) {
      if (rawTok.startsWith("<<")) continue;
      if (op === "ADD" && REMOTE_URL_RE.test(rawTok)) continue;
      const expanded = expandDockerfileVars(rawTok, argMap);
      if (expanded.unresolved) {
        hasWildcardRoot = true;
        continue;
      }
      if (op === "ADD" && REMOTE_URL_RE.test(expanded.value)) continue;
      const norm = normalizeDockerPattern(expanded.value);
      if (!norm || norm === "." || norm === "*" || norm === "**" || norm === "**/*") {
        hasWildcardRoot = true;
        continue;
      }
      if (norm.split("/").some((seg) => seg === "..")) {
        hasWildcardRoot = true;
        continue;
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        sources.push(norm);
      }
    }
  }

  return { sources, hasWildcardRoot };
}

export async function hashDockerfileContext(
  contextDir: string,
  dockerfileBytes: string,
  opts?: R<{ buildArgs?: R<Record<string, string>>; dockerfileRelPath?: string }>,
): Promise<string> {
  const root = await fs.realpath(contextDir);
  const parsed = parseDockerfileContextSources(dockerfileBytes, opts?.buildArgs);
  if (!parsed.hasWildcardRoot && parsed.sources.length === 0) {
    return sha256("NO_CONTEXT_INPUTS\0");
  }

  // Load .dockerignore (BuildKit precedence: <dockerfile>.dockerignore, then <context>/.dockerignore)
  let dockerignoreContent = "";
  const candidateIgnores: string[] = [];
  if (opts?.dockerfileRelPath) {
    const dfIgnore = path.resolve(root, `${opts.dockerfileRelPath}.dockerignore`);
    if (inside(root, dfIgnore)) candidateIgnores.push(dfIgnore);
  }
  candidateIgnores.push(path.join(root, ".dockerignore"));
  for (const igPath of candidateIgnores) {
    try {
      const realIg = await fs.realpath(igPath);
      if (!inside(root, realIg)) continue;
      dockerignoreContent = await fs.readFile(realIg, "utf8");
      break;
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw err;
    }
  }
  const hasNegations = dockerignoreContent.split(/\r?\n/).some((l) => l.trim().startsWith("!"));
  const isIgnored = parseDockerignore(dockerignoreContent);

  const matchedRelFiles = new Set<string>();
  const missingSources = new Set<string>();

  const walkDir = async (
    dir: string,
    filter?: (rel: string) => boolean,
    maxDepth?: number,
    curDepth = 0,
    descendPredicate?: (rel: string) => boolean,
  ) => {
    if (matchedRelFiles.size >= MAX_CONTEXT_HASH_FILES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isErrno(err, "ENOENT") || isErrno(err, "ENOTDIR")) return;
      throw err;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === ".git" || e.name === ".thermite-artifacts") continue;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).replaceAll(path.sep, "/");
      if (e.isDirectory()) {
        if (!hasNegations && isIgnored(rel, true)) continue;
        if (maxDepth !== undefined && curDepth >= maxDepth) {
          if (descendPredicate?.(rel)) {
            await walkDir(full, filter);
          }
          continue;
        }
        await walkDir(full, filter, maxDepth, curDepth + 1, descendPredicate);
      } else if (e.isFile()) {
        if (isIgnored(rel, false)) continue;
        if (filter && !filter(rel)) continue;
        matchedRelFiles.add(rel);
        if (matchedRelFiles.size >= MAX_CONTEXT_HASH_FILES) return;
      }
    }
  };

  if (parsed.hasWildcardRoot) {
    await walkDir(root);
  } else {
    for (const src of parsed.sources) {
      if (!GLOB_META_RE.test(src)) {
        const full = path.resolve(root, src);
        if (!inside(root, full)) continue;
        const st = await fs
          .lstat(full)
          .catch((e) => (isErrno(e, "ENOENT") ? null : Promise.reject(e)));
        if (!st) {
          missingSources.add(src);
          continue;
        }
        if (st.isSymbolicLink()) continue;
        const realFull = await fs.realpath(full).catch(() => null);
        if (!realFull || !inside(root, realFull)) continue;
        const rel = path.relative(root, full).replaceAll(path.sep, "/");
        if (st.isFile()) {
          if (!isIgnored(rel, false)) matchedRelFiles.add(rel);
        } else if (st.isDirectory()) {
          await walkDir(full);
        }
      } else {
        const segs = src.split("/").filter(Boolean);
        const firstGlobIdx = segs.findIndex((s) => GLOB_META_RE.test(s));
        const staticPrefix = firstGlobIdx > 0 ? segs.slice(0, firstGlobIdx).join("/") : "";
        const startDir = staticPrefix ? path.resolve(root, staticPrefix) : root;
        if (!inside(root, startDir)) continue;
        const realStartDir = await fs.realpath(startDir).catch(() => null);
        if (!realStartDir || !inside(root, realStartDir)) continue;
        const hasDoubleStar = segs.includes("**");
        const maxDepth = hasDoubleStar
          ? undefined
          : Math.max(0, segs.length - Math.max(0, firstGlobIdx) - 1);
        const beforeCount = matchedRelFiles.size;
        const matchFileOrAncestor = (rel: string): boolean => {
          if (matchContextGlob(rel, src)) return true;
          const relParts = rel.split("/");
          let pfx = "";
          for (let i = 0; i < relParts.length - 1; i += 1) {
            pfx = i === 0 ? (relParts[i] ?? "") : `${pfx}/${relParts[i] ?? ""}`;
            if (matchContextGlob(pfx, src)) return true;
          }
          return false;
        };
        await walkDir(startDir, matchFileOrAncestor, maxDepth, 0, (dirRel) =>
          matchContextGlob(dirRel, src),
        );
        if (matchedRelFiles.size === beforeCount) {
          missingSources.add(src);
        }
      }
    }
  }

  const hash = createHash("sha256");
  if (dockerignoreContent) {
    hash.update(`DI:\0${dockerignoreContent}\0`);
  }
  const sortedMissing = [...missingSources].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const m of sortedMissing) {
    hash.update(`M:${m}\0`);
  }
  const sortedFiles = [...matchedRelFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let totalBytes = 0;
  for (const rel of sortedFiles) {
    const f = path.join(root, rel);
    hash.update(`F:${rel}\0`);
    const st = await fs.stat(f);
    hash.update(`S:${st.size}\0`);
    if (totalBytes < MAX_CONTEXT_HASH_BYTES) {
      const buf = await fs.readFile(f);
      const take = buf.subarray(0, Math.max(0, MAX_CONTEXT_HASH_BYTES - totalBytes));
      hash.update(take);
      totalBytes += take.byteLength;
    }
  }
  return hash.digest("hex");
}

async function readBuildCacheState(cacheFile: string): Promise<BuildCacheState> {
  try {
    const parsed = JSON.parse(await fs.readFile(cacheFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || !("entries" in parsed)) return { entries: {} };
    const entries = (parsed as { entries?: unknown }).entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return { entries: {} };
    return { entries: { ...(entries as Record<string, BuildCacheEntry>) } };
  } catch (err) {
    if (isErrno(err, "ENOENT")) return { entries: {} };
    return { entries: {} };
  }
}

async function writeBuildCacheState(cacheFile: string, state: BuildCacheState): Promise<void> {
  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, cacheFile);
}

async function readCacheState(cacheFile: string): Promise<CacheState> {
  try {
    const parsed = JSON.parse(await fs.readFile(cacheFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || !("entries" in parsed)) return { entries: {} };
    const entries = (parsed as { entries?: unknown }).entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return { entries: {} };
    return { entries: { ...(entries as Record<string, CacheEntry>) } };
  } catch (err) {
    if (isErrno(err, "ENOENT")) return { entries: {} };
    return { entries: {} };
  }
}

async function writeCacheState(cacheFile: string, state: CacheState): Promise<void> {
  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, cacheFile);
}

export function createRuntimeProvisioner(opts: RuntimeProvisionerOptions): RuntimeProvisioner {
  const exec = opts.execRunner ?? spawnInProcessGroup;
  const now = opts.now ?? Date.now;
  const arch = opts.arch ?? process.arch;
  let currentPolicy: RunnerRuntimePolicy = { ...(opts.policy ?? {}) };
  const defaultImage = opts.defaultImage ?? DEFAULT_WALL_IMAGE;
  const machineLabel = opts.machineId ?? "runner";
  const cacheFile = path.join(opts.workRoot, "runtime-cache.json");
  const buildCacheFile = path.join(opts.workRoot, "build-cache.json");
  const providers: P.RuntimeArtifactProvider[] = [...(opts.artifactProviders ?? [])];
  const providersById = new Map<string, P.RuntimeArtifactProvider>();
  const extraMountPrefixes: string[] = [];
  const rebuildProviderIndexes = () => {
    providersById.clear();
    extraMountPrefixes.length = 0;
    for (const p of providers) {
      providersById.set(p.id, p);
      for (const pfx of p.mountPrefixes ?? []) {
        if (!extraMountPrefixes.includes(pfx)) extraMountPrefixes.push(pfx);
      }
    }
  };
  rebuildProviderIndexes();
  const resolveAvailableArtifactProviders = (): string[] => {
    const raw =
      typeof opts.availableArtifactProviders === "function"
        ? opts.availableArtifactProviders()
        : (opts.availableArtifactProviders ?? []);
    return [...new Set([...raw, ...providers.map((p) => p.id)])].sort();
  };
  const activeRefs = new Map<string, number>();
  let buildCacheOpQueue: Promise<void> = Promise.resolve();
  let policyOpQueue: Promise<void> = Promise.resolve();
  const withPolicyOpLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = policyOpQueue;
    let release!: () => void;
    policyOpQueue = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
  let detectedEngine: ContainerEngine | null = null;
  let artifactListCache: readonly M.MachineArtifactInfo[] | null = null;
  let artifactListCacheAt = 0;
  let artifactStatsCache: { usedBytes: number; limitBytes: number } | null = null;
  let artifactRefreshInFlight: Promise<readonly M.MachineArtifactInfo[]> | null = null;

  const getArtifactCacheDir = (providerId: string): string => {
    const clean = providerId.trim();
    if (!SAFE_PROVIDER_DIR_RE.test(clean) || clean.includes("..")) {
      throw new Error(`Invalid artifact provider id: ${providerId}`);
    }
    return path.join(opts.workRoot, "artifacts", clean);
  };

  const retainRef = (keys: readonly (string | undefined)[]) => {
    const uniq = [...new Set(keys.filter((k): k is string => Boolean(k)))];
    for (const k of uniq) activeRefs.set(k, (activeRefs.get(k) ?? 0) + 1);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      for (const k of uniq) {
        const next = (activeRefs.get(k) ?? 1) - 1;
        if (next <= 0) activeRefs.delete(k);
        else activeRefs.set(k, next);
      }
    };
  };

  async function detectEngine(): Promise<ContainerEngine | null> {
    if (detectedEngine) return detectedEngine;
    const req = opts.engine ?? "auto";
    const candidates: readonly ContainerEngine[] = req === "auto" ? ["podman", "docker"] : [req];
    for (const c of candidates) {
      try {
        const r = await exec([c, "info"], { timeoutMs: 5_000 });
        if (r.exitCode === 0 && !r.timedOut && !r.cancelled) {
          detectedEngine = c;
          return c;
        }
      } catch {
        // try next engine
      }
    }
    return null;
  }

  async function resolveArtifactStorage(
    wallBoundary?: P.WallBoundary,
  ): Promise<M.ArtifactStorageTarget> {
    const boundary = wallBoundary ?? opts.wallBoundary;
    if (currentPolicy.artifactStorage) {
      if (boundary === "app" && currentPolicy.artifactStorage === "container_volume") {
        return "runner_host";
      }
      return currentPolicy.artifactStorage;
    }
    if (boundary === "app") return "runner_host";
    const eng = await detectEngine();
    return eng ? "container_volume" : "runner_host";
  }

  async function stageIntoVolume(
    spec: P.RuntimeArtifactVolumeStageSpec,
    stageOpts?: R<{ signal?: AbortSignal; timeoutMs?: number; onLine?: (line: string) => void }>,
  ): Promise<void> {
    const volumeName = validateVolumeName(spec.volumeName);
    const helperImage = spec.helperImage.trim();
    if (!helperImage || /\s/.test(helperImage) || helperImage.includes("\0")) {
      throw new Error(`Invalid artifact staging helper image: ${spec.helperImage}`);
    }
    const engine = await detectEngine();
    if (!engine) {
      throw new Error(
        "No container engine (podman/docker) available for container_volume artifact staging",
      );
    }
    const createArgs = [engine, "volume", "create"];
    if (engine === "podman") {
      createArgs.push("--ignore");
    }
    for (const [k, v] of Object.entries(spec.labels ?? {})) {
      if (!k || k.includes("\0") || v.includes("\0")) continue;
      createArgs.push("--label", `${k}=${v}`);
    }
    createArgs.push(volumeName);
    const createRes = await exec(createArgs, { timeoutMs: 30_000, signal: stageOpts?.signal });
    const alreadyExists =
      createRes.exitCode !== 0 &&
      !createRes.timedOut &&
      !createRes.cancelled &&
      /already exists/i.test(`${createRes.stderr}\n${createRes.stdout}`);
    if ((createRes.exitCode !== 0 && !alreadyExists) || createRes.timedOut || createRes.cancelled) {
      const detail = createRes.cancelled
        ? "cancelled"
        : createRes.timedOut
          ? "timed out"
          : lastNonEmptyLine(createRes.stderr || createRes.stdout) ||
            `exit ${String(createRes.exitCode)}`;
      throw new Error(`Failed to create artifact volume ${volumeName}: ${detail}`);
    }

    const containerName = `thermite-stage-${randomBytes(4).toString("hex")}`;
    const runArgs = [engine, "run", "--rm"];
    if (spec.stdinJson !== undefined) runArgs.push("-i");
    runArgs.push(
      "--name",
      containerName,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "-v",
      `${volumeName}:/stage:rw`,
      "-w",
      "/stage",
    );
    for (const [k, v] of Object.entries(spec.env ?? {})) {
      runArgs.push("-e", `${k}=${v}`);
    }
    runArgs.push(helperImage, ...spec.argv);
    let lineBuf = "";
    const flushLines = (chunk: string, final = false) => {
      if (!stageOpts?.onLine) return;
      lineBuf += chunk;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = final ? "" : (parts.pop() ?? "");
      for (const line of parts) {
        if (line.length > 0) stageOpts.onLine(line);
      }
      if (final && lineBuf.length > 0) {
        stageOpts.onLine(lineBuf);
        lineBuf = "";
      }
    };
    const runRes = await exec(runArgs, {
      timeoutMs: stageOpts?.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS,
      signal: stageOpts?.signal,
      ...(spec.stdinJson !== undefined ? { stdin: spec.stdinJson } : {}),
      ...(stageOpts?.onLine ? { onChunk: (c) => flushLines(c.data) } : {}),
    });
    flushLines("", true);
    if (runRes.timedOut || runRes.cancelled) {
      await exec([engine, "kill", containerName], { timeoutMs: 5_000 }).catch(() => {});
    }
    if (runRes.exitCode !== 0 || runRes.timedOut || runRes.cancelled) {
      const detail = runRes.cancelled
        ? "cancelled"
        : runRes.timedOut
          ? "timed out"
          : lastNonEmptyLine(runRes.stderr || runRes.stdout) || `exit ${String(runRes.exitCode)}`;
      throw new Error(`Artifact volume staging failed for ${volumeName}: ${detail}`);
    }
  }

  async function removeVolume(volumeName: string): Promise<void> {
    const valid = validateVolumeName(volumeName);
    if (activeRefs.has(valid) || activeRefs.has(`vol:${valid}`)) {
      throw new Error(`Cannot remove active artifact volume ${valid} while in use`);
    }
    const engine = await detectEngine();
    if (!engine) {
      throw new Error("No container engine (podman/docker) available to remove artifact volume");
    }
    const res = await exec([engine, "volume", "rm", valid], { timeoutMs: 30_000 });
    if (res.exitCode !== 0 && !/no such volume|not found/i.test(res.stderr)) {
      const detail = lastNonEmptyLine(res.stderr || res.stdout) || `exit ${String(res.exitCode)}`;
      throw new Error(`Failed to remove artifact volume ${valid}: ${detail}`);
    }
  }

  async function listVolumes(
    filterLabels?: R<Record<string, string>>,
  ): Promise<readonly ManagedOciVolumeInfo[]> {
    if (opts.wallBoundary === "app") return [];
    const engine = await detectEngine();
    if (!engine) return [];
    return listManagedOciVolumes(engine, exec, filterLabels);
  }

  async function listBuildCacheVolumes(
    filterLabels?: R<Record<string, string>>,
  ): Promise<readonly ManagedOciVolumeInfo[]> {
    if (opts.wallBoundary === "app") return [];
    const engine = await detectEngine();
    if (!engine) return [];
    return listBuildCacheOciVolumes(engine, exec, filterLabels);
  }

  async function inspectBuildCacheVolumeSizeBytes(
    engine: ContainerEngine,
    volumeName: string,
    signal?: AbortSignal,
  ): Promise<number | null> {
    const res = await exec([engine, "volume", "inspect", volumeName], {
      timeoutMs: 10_000,
      signal,
    }).catch(() => null);
    if (res?.exitCode !== 0 || res.timedOut || res.cancelled) return null;
    try {
      const parsed = JSON.parse(res.stdout) as unknown;
      const row = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!row || typeof row !== "object") return null;
      const obj = row as Record<string, unknown>;
      const usage = obj.UsageData as Record<string, unknown> | undefined;
      if (
        usage &&
        typeof usage.Size === "number" &&
        Number.isFinite(usage.Size) &&
        usage.Size >= 0
      ) {
        return Math.round(usage.Size);
      }
      const labels = (obj.Labels ?? obj.labels) as Record<string, unknown> | undefined;
      const rawSz = labels?.["thermite.size_bytes"];
      if (typeof rawSz === "string") {
        const parsedSz = Number(rawSz);
        if (Number.isFinite(parsedSz) && parsedSz >= 0) return Math.round(parsedSz);
      }
      return null;
    } catch {
      return null;
    }
  }

  const withBuildCacheLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = buildCacheOpQueue.then(fn);
    buildCacheOpQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  async function pruneBuildCacheUnlocked(pruneOpts?: PruneCacheOptions): Promise<PruneCacheResult> {
    const state = await readBuildCacheState(buildCacheFile);
    const engine = opts.wallBoundary === "app" ? null : await detectEngine();
    if (engine) {
      const liveVols = await listBuildCacheOciVolumes(engine, exec).catch(() => []);
      for (const v of liveVols) {
        if (!isSafeBuildCacheVolumeName(v.name)) continue;
        const existing = state.entries[v.name];
        const labelSize = Number(v.labels["thermite.size_bytes"]);
        const fallbackSize =
          Number.isFinite(labelSize) && labelSize >= 0 ? Math.round(labelSize) : 0;
        if (!existing) {
          state.entries[v.name] = {
            volumeName: v.name,
            ...(v.labels["thermite.run_id"] ? { runId: v.labels["thermite.run_id"] } : {}),
            ...(v.labels["thermite.epoch"] ? { epoch: v.labels["thermite.epoch"] } : {}),
            ...(v.labels["thermite.lane"] ? { laneId: v.labels["thermite.lane"] } : {}),
            sizeBytes: fallbackSize,
            lastUsedAt: 0,
          };
        } else if (existing.sizeBytes === 0 && fallbackSize > 0) {
          existing.sizeBytes = fallbackSize;
        }
      }
    }

    const filterRunId = pruneOpts?.runId?.trim() || undefined;
    const allEntries = Object.values(state.entries).filter((e) =>
      isSafeBuildCacheVolumeName(e.volumeName),
    );
    const candidates = allEntries
      .filter((e) => !filterRunId || e.runId === filterRunId)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const forceAll =
      pruneOpts?.all === true || (Boolean(filterRunId) && pruneOpts?.maxCacheGb === undefined);
    const maxGb =
      pruneOpts?.maxCacheGb ?? currentPolicy.maxBuildCacheGb ?? DEFAULT_MAX_BUILD_CACHE_GB;
    const limitBytes = forceAll ? 0 : Math.max(0, Math.round(maxGb * 1024 * 1024 * 1024));
    let totalUsedBytes = allEntries.reduce((s, e) => s + nonNegInt(e.sizeBytes), 0);
    let reclaimedBytes = 0;
    const prunedRefs: string[] = [];
    const skippedActiveRefs: string[] = [];

    for (const entry of candidates) {
      if (!forceAll && totalUsedBytes <= limitBytes) break;
      if (activeRefs.has(entry.volumeName) || activeRefs.has(`bcache:${entry.volumeName}`)) {
        skippedActiveRefs.push(entry.volumeName);
        continue;
      }
      let removed = false;
      if (engine) {
        const res = await exec([engine, "volume", "rm", entry.volumeName], {
          timeoutMs: 30_000,
        }).catch(() => null);
        removed =
          Boolean(res && res.exitCode === 0) ||
          Boolean(res && /no such volume|not found/i.test(`${res.stderr}\n${res.stdout}`));
      } else {
        removed = true;
      }
      if (removed) {
        delete state.entries[entry.volumeName];
        const sz = nonNegInt(entry.sizeBytes);
        totalUsedBytes = Math.max(0, totalUsedBytes - sz);
        reclaimedBytes += sz;
        prunedRefs.push(entry.volumeName);
      }
    }

    await writeBuildCacheState(buildCacheFile, state);
    return {
      reclaimedBytes,
      cacheUsedBytes: totalUsedBytes,
      prunedRefs,
      ...(skippedActiveRefs.length ? { skippedActiveRefs } : {}),
    };
  }

  function pruneBuildCache(pruneOpts?: PruneCacheOptions): Promise<PruneCacheResult> {
    return withBuildCacheLock(() => pruneBuildCacheUnlocked(pruneOpts));
  }

  async function prepareBuildCache(input: PrepareBuildCacheInput): Promise<PreparedBuildCache> {
    if (
      (input.executionRole === "prepare" || input.executionRole === "clean_room") &&
      input.cacheMounts.length > 0
    ) {
      throw new RuntimeProvisionerError(
        "FORBIDDEN",
        `FORBIDDEN: build-cache mounts are not permitted for executionRole '${input.executionRole}'`,
      );
    }
    if (!input.cacheMounts.length) {
      return { mounts: [], release: async () => {} };
    }
    const expectedDomain =
      input.cacheDomain ??
      (input.executionRole ? resolveBuildCacheDomainForRole(input.executionRole) : undefined) ??
      undefined;
    const seenTargets = new Set<string>();
    const validated = input.cacheMounts.map((cm) => {
      const labeledRunId = cm.labels?.["thermite.run_id"]?.trim();
      if (labeledRunId && labeledRunId !== input.runId) {
        throw new Error(
          `Cross-run build-cache mount rejected: expected run_id '${input.runId}', got '${labeledRunId}'`,
        );
      }
      const v = validateCacheMount(cm, input.blockedTargets, expectedDomain);
      if (seenTargets.has(v.mountPath)) {
        throw new Error(`Duplicate build-cache mount path: ${v.mountPath}`);
      }
      seenTargets.add(v.mountPath);
      return v;
    });

    const normalizedMounts: P.WallCacheMount[] = validated.map((v) => ({
      volumeName: v.volumeName,
      mountPath: v.mountPath,
      readOnly: false,
      labels: buildCacheVolumeLabels({
        runId: input.runId,
        ...(input.laneId ? { laneId: input.laneId } : {}),
        ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
        ...(expectedDomain ? { cacheDomain: expectedDomain } : {}),
        extra: v.labels,
      }),
    }));

    if (input.skipContainerVolumes || opts.wallBoundary === "app") {
      return { mounts: normalizedMounts, release: async () => {} };
    }

    const engine = await detectEngine();
    if (!engine) {
      return { mounts: normalizedMounts, release: async () => {} };
    }

    // Retain refs BEFORE creating/probing volumes so concurrent LRU/per-run pruning
    // cannot remove a shared (runId, judgeEpoch) volume out from under another lane.
    const refKeys: string[] = [];
    for (const m of normalizedMounts) {
      refKeys.push(m.volumeName, `bcache:${m.volumeName}`);
    }
    const releaseRefs = retainRef(refKeys);
    try {
      for (const m of normalizedMounts) {
        await ensureBuildCacheVolume(engine, exec, m.volumeName, m.labels ?? {}, input.signal);
      }
      await withBuildCacheLock(async () => {
        const state = await readBuildCacheState(buildCacheFile);
        const ts = now();
        for (const m of normalizedMounts) {
          const probed = await inspectBuildCacheVolumeSizeBytes(engine, m.volumeName, input.signal);
          const prev = state.entries[m.volumeName];
          state.entries[m.volumeName] = {
            volumeName: m.volumeName,
            runId: m.labels?.["thermite.run_id"] ?? input.runId,
            epoch: m.labels?.["thermite.epoch"] ?? String(input.epoch ?? "0"),
            laneId: m.labels?.["thermite.lane"] ?? input.laneId ?? "default",
            sizeBytes: probed ?? prev?.sizeBytes ?? 0,
            lastUsedAt: ts,
          };
        }
        await writeBuildCacheState(buildCacheFile, state);
        // Best-effort LRU prune after recording cache usage; never fail the job on prune error.
        await pruneBuildCacheUnlocked({
          ...(input.maxBuildCacheGb !== undefined ? { maxCacheGb: input.maxBuildCacheGb } : {}),
        }).catch(() => undefined);
      });
    } catch (err) {
      await releaseRefs();
      throw err;
    }

    let released = false;
    return {
      mounts: normalizedMounts,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await withBuildCacheLock(async () => {
            const state = await readBuildCacheState(buildCacheFile);
            const ts = now();
            for (const m of normalizedMounts) {
              const probed = await inspectBuildCacheVolumeSizeBytes(engine, m.volumeName).catch(
                () => null,
              );
              const cur = state.entries[m.volumeName];
              if (cur) {
                cur.lastUsedAt = ts;
                if (probed !== null) cur.sizeBytes = probed;
              }
            }
            await writeBuildCacheState(buildCacheFile, state);
          }).catch(() => undefined); // Best-effort metadata flush on release.
        } finally {
          await releaseRefs();
        }
      },
    };
  }

  async function inspectImage(
    engine: ContainerEngine,
    ref: string,
    signal?: AbortSignal,
  ): Promise<{ exists: boolean; digest?: string; pinnedRef?: string; sizeBytes: number }> {
    const r = await exec(
      [engine, "image", "inspect", "--format", '{{.Id}}|{{.Size}}|{{join .RepoDigests ","}}', ref],
      { timeoutMs: 10_000, signal },
    );
    if (r.exitCode !== 0 || r.timedOut || r.cancelled) return { exists: false, sizeBytes: 0 };
    const line = r.stdout.trim().split(/\r?\n/)[0] ?? "";
    const [rawId = "", rawSize = "0", rawDigests = ""] = line.split("|");
    const size = Number(rawSize.trim());
    const { digest, pinnedRef } = normalizeDigest(rawId, rawDigests);
    return {
      exists: true,
      ...(digest ? { digest } : {}),
      ...(pinnedRef ? { pinnedRef } : {}),
      sizeBytes: Number.isFinite(size) && size >= 0 ? Math.round(size) : 0,
    };
  }

  async function touchCache(ref: string, digest: string, sizeBytes: number): Promise<void> {
    const state = await readCacheState(cacheFile);
    state.entries[digest] = { ref, digest, sizeBytes, lastUsedAt: now() };
    await writeCacheState(cacheFile, state);
  }

  async function computeArtifactStats(): Promise<{ usedBytes: number; limitBytes: number }> {
    const limitGb = currentPolicy.maxArtifactCacheGb ?? DEFAULT_MAX_ARTIFACT_CACHE_GB;
    const defaultLimitBytes = nonNegInt(limitGb * 1024 * 1024 * 1024);
    let usedBytes = 0;
    let hasProviderStats = false;
    for (const p of providers) {
      if (typeof p.getCacheStats !== "function") continue;
      hasProviderStats = true;
      const st = await p.getCacheStats().catch(() => null);
      if (st) usedBytes += nonNegInt(st.usedBytes);
    }
    if (!hasProviderStats && artifactListCache) {
      for (const a of artifactListCache) {
        if (a.managed && a.sizeBytes !== undefined) usedBytes += nonNegInt(a.sizeBytes);
      }
    }
    const stats = { usedBytes: nonNegInt(usedBytes), limitBytes: defaultLimitBytes };
    artifactStatsCache = stats;
    return stats;
  }

  function overlayActiveRuns(
    items: readonly M.MachineArtifactInfo[],
  ): readonly M.MachineArtifactInfo[] {
    if (activeRefs.size === 0) return items;
    return items.map((item) => {
      const refCount =
        activeRefs.get(item.name) ?? (item.digest ? activeRefs.get(item.digest) : undefined) ?? 0;
      if (refCount <= 0) return item;
      return { ...item, activeRuns: Math.max(item.activeRuns ?? 0, refCount) };
    });
  }

  async function collectArtifactsSnapshot(
    forceScan: boolean,
    onlyProviderId?: string,
  ): Promise<readonly M.MachineArtifactInfo[]> {
    const byName = new Map<string, M.MachineArtifactInfo>();
    for (const p of providers) {
      const scanFn = p.scan;
      const shouldScan =
        forceScan &&
        typeof scanFn === "function" &&
        (!onlyProviderId || onlyProviderId === "*" || onlyProviderId === p.id);
      const list = shouldScan
        ? await scanFn.call(p).catch(() => p.listArtifacts())
        : await p.listArtifacts();
      for (const a of list) {
        byName.set(a.name, normalizeArtifactInfo(a, p.id));
      }
    }
    for (const [name, hostPath] of Object.entries(currentPolicy.artifacts ?? {})) {
      try {
        const real = await fs.realpath(hostPath);
        const st = await fs.stat(real);
        if (st.isFile()) {
          byName.set(name, {
            name,
            kind: "file",
            sizeBytes: nonNegInt(st.size),
            available: true,
            source: "static",
            storageTarget: "runner_host",
            storage: "runner_host",
            managed: false,
          });
        } else if (st.isDirectory()) {
          byName.set(name, {
            name,
            kind: "dir",
            available: true,
            source: "static",
            storageTarget: "runner_host",
            storage: "runner_host",
            managed: false,
          });
        } else {
          byName.set(name, {
            name,
            kind: "file",
            available: false,
            source: "static",
            storageTarget: "runner_host",
            storage: "runner_host",
            managed: false,
          });
        }
      } catch {
        byName.set(name, {
          name,
          kind: "dir",
          available: false,
          source: "static",
          storageTarget: "runner_host",
          storage: "runner_host",
          managed: false,
        });
      }
    }
    const capped = capAndSortArtifacts([...byName.values()]);
    artifactListCache = capped;
    artifactListCacheAt = now();
    await computeArtifactStats().catch(() => {});
    return overlayActiveRuns(capped);
  }

  function refreshArtifacts(
    forceScan = false,
    onlyProviderId?: string,
  ): Promise<readonly M.MachineArtifactInfo[]> {
    if (!forceScan && artifactRefreshInFlight) return artifactRefreshInFlight;
    const p = collectArtifactsSnapshot(forceScan, onlyProviderId).finally(() => {
      if (artifactRefreshInFlight === p) artifactRefreshInFlight = null;
    });
    if (!forceScan) artifactRefreshInFlight = p;
    return p;
  }

  async function listArtifacts(): Promise<readonly M.MachineArtifactInfo[]> {
    if (artifactListCache === null) {
      return refreshArtifacts(false);
    }
    if (now() - artifactListCacheAt >= ARTIFACT_LIST_CACHE_TTL_MS) {
      void refreshArtifacts(false).catch(() => {});
    }
    return overlayActiveRuns(artifactListCache);
  }

  async function pruneImageCache(pruneOpts?: PruneCacheOptions): Promise<PruneCacheResult> {
    const state = await readCacheState(cacheFile);
    const all = pruneOpts?.all === true;
    const maxGb = pruneOpts?.maxCacheGb ?? currentPolicy.maxCacheGb ?? DEFAULT_MAX_CACHE_GB;
    const limitBytes = all ? 0 : Math.max(0, Math.round(maxGb * 1024 * 1024 * 1024));
    const sorted = Object.values(state.entries).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    let cacheUsedBytes = sorted.reduce((s, e) => s + e.sizeBytes, 0);
    let reclaimedBytes = 0;
    const prunedRefs: string[] = [];
    const engine = await detectEngine();
    for (const entry of sorted) {
      if (!all && cacheUsedBytes <= limitBytes) break;
      if (activeRefs.has(entry.digest) || activeRefs.has(entry.ref)) continue;
      let removed = false;
      if (engine) {
        const r = await exec([engine, "rmi", entry.ref], { timeoutMs: 30_000 }).catch(() => null);
        removed =
          Boolean(r && r.exitCode === 0) || Boolean(r && /no such image|not known/i.test(r.stderr));
        if (!removed && entry.digest !== entry.ref) {
          const r2 = await exec([engine, "rmi", entry.digest], { timeoutMs: 30_000 }).catch(
            () => null,
          );
          removed = Boolean(
            r2 && (r2.exitCode === 0 || /no such image|not known/i.test(r2.stderr)),
          );
        }
      } else {
        removed = true;
      }
      if (removed) {
        delete state.entries[entry.digest];
        cacheUsedBytes = Math.max(0, cacheUsedBytes - entry.sizeBytes);
        reclaimedBytes += entry.sizeBytes;
        prunedRefs.push(entry.ref);
      }
    }
    await writeCacheState(cacheFile, state);
    return { reclaimedBytes, cacheUsedBytes, prunedRefs };
  }

  async function pruneArtifactProviders(
    pruneOpts?: PruneCacheOptions,
    onlyProviderId?: string,
  ): Promise<PruneCacheResult> {
    const slug = pruneOpts?.slug?.trim() || undefined;
    const skippedActiveRefs: string[] = [];
    if (slug && activeRefs.has(slug)) {
      skippedActiveRefs.push(slug);
      const stats = await computeArtifactStats();
      return {
        reclaimedBytes: 0,
        cacheUsedBytes: stats.usedBytes,
        prunedRefs: [],
        skippedActiveRefs,
      };
    }

    const targets =
      onlyProviderId && onlyProviderId !== "*" && onlyProviderId !== "core"
        ? providers.filter((p) => p.id === onlyProviderId)
        : providers;

    let reclaimedBytes = 0;
    let cacheUsedBytes = 0;
    const prunedRefs: string[] = [];
    const maxCacheGb =
      pruneOpts?.maxCacheGb ?? currentPolicy.maxArtifactCacheGb ?? DEFAULT_MAX_ARTIFACT_CACHE_GB;

    for (const p of targets) {
      if (typeof p.pruneCache !== "function") continue;
      const res = await p.pruneCache({
        ...(pruneOpts?.all ? { all: true } : { maxCacheGb }),
        ...(slug ? { slug } : {}),
        removeVolume: (volumeName) => removeVolume(volumeName),
      });
      reclaimedBytes += nonNegInt(res.reclaimedBytes);
      cacheUsedBytes += nonNegInt(res.cacheUsedBytes);
      for (const r of res.prunedRefs) prunedRefs.push(r);
      for (const s of res.skippedActiveRefs ?? []) {
        if (!skippedActiveRefs.includes(s)) skippedActiveRefs.push(s);
      }
    }
    await refreshArtifacts(false).catch(() => {});
    return {
      reclaimedBytes,
      cacheUsedBytes,
      prunedRefs,
      ...(skippedActiveRefs.length ? { skippedActiveRefs } : {}),
    };
  }

  async function pruneCache(pruneOpts?: PruneCacheOptions): Promise<PruneCacheResult> {
    const scope: PruneCacheScope = pruneOpts?.scope ?? "images";
    if (scope === "images") return pruneImageCache(pruneOpts);
    if (scope === "artifacts") return pruneArtifactProviders(pruneOpts);
    if (scope === "build_cache") return pruneBuildCache(pruneOpts);
    const img = await pruneImageCache(pruneOpts);
    const art = await pruneArtifactProviders(pruneOpts);
    const bcache = await pruneBuildCache(pruneOpts);
    const skippedActiveRefs = [
      ...(art.skippedActiveRefs ?? []),
      ...(bcache.skippedActiveRefs ?? []),
    ];
    return {
      reclaimedBytes: img.reclaimedBytes + art.reclaimedBytes + bcache.reclaimedBytes,
      cacheUsedBytes: img.cacheUsedBytes + art.cacheUsedBytes + bcache.cacheUsedBytes,
      prunedRefs: [...img.prunedRefs, ...art.prunedRefs, ...bcache.prunedRefs],
      ...(skippedActiveRefs.length ? { skippedActiveRefs } : {}),
    };
  }

  async function resolveStaticArtifactHostPath(
    name: string,
  ): Promise<{ hostPath: string; kind: "file" | "dir" } | null> {
    const localPath = currentPolicy.artifacts?.[name];
    if (!localPath) return null;
    try {
      const real = await fs.realpath(localPath);
      const st = await fs.stat(real);
      if (st.isFile() || st.isDirectory()) {
        return { hostPath: real, kind: st.isFile() ? "file" : "dir" };
      }
    } catch {
      return null;
    }
    return null;
  }

  function findProviderForMount(mount: M.CampaignRuntimeMount): P.RuntimeArtifactProvider | null {
    if (mount.provider) return providersById.get(mount.provider) ?? null;
    const scheme = extractSourceScheme(mount.source);
    if (scheme) {
      const byScheme = providers.find((p) => p.schemes?.includes(scheme));
      if (byScheme) return byScheme;
    }
    return null;
  }

  function buildPrepareArtifactContext(
    providerId: string,
    storageTarget: M.ArtifactStorageTarget,
    signal: AbortSignal,
    emit: (stream: "stdout" | "stderr", line: string) => void,
    timeoutMs?: number,
  ): P.RuntimeArtifactPrepareContext {
    return {
      signal,
      onLine: (line) => emit("stdout", line),
      onProgress: (p) => {
        emit(
          p.stage === "failed" ? "stderr" : "stdout",
          formatPrepareArtifactsLine({
            artifact: p.artifact,
            provider: providerId,
            artifactStage: p.stage,
            storageTarget,
            bytesDone: p.bytesDone,
            bytesTotal: p.bytesTotal,
            ...(p.rateBps !== undefined ? { rateBps: p.rateBps } : {}),
            ...(p.digest ? { digest: p.digest } : {}),
            ...(p.detail ? { detail: p.detail } : {}),
          }),
        );
      },
      stageIntoVolume: (spec) =>
        stageIntoVolume(spec, {
          signal,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          onLine: (line) => emit("stdout", line),
        }),
      removeVolume: (volumeName) => removeVolume(volumeName),
    };
  }

  async function resolveProviderHostPath(
    provider: P.RuntimeArtifactProvider,
    name: string,
  ): Promise<{ hostPath: string; kind: "file" | "dir" } | null> {
    const resolved = await provider.resolveArtifact(name);
    if (!resolved) return null;
    try {
      const real = await fs.realpath(resolved.hostPath);
      const st = await fs.stat(real);
      if (st.isFile() || st.isDirectory()) {
        return { hostPath: real, kind: st.isFile() ? "file" : "dir" };
      }
    } catch {
      return null;
    }
    return null;
  }

  async function getCapabilities(
    capOpts?: R<{ cdiReady?: boolean; wallBoundary?: P.WallBoundary }>,
  ): Promise<M.MachineRuntimeCapabilities> {
    const eng = capOpts?.wallBoundary === "app" ? null : await detectEngine();
    const state = await readCacheState(cacheFile);
    const cacheUsedBytes = Object.values(state.entries).reduce((s, e) => s + e.sizeBytes, 0);
    const maxGb = currentPolicy.maxCacheGb ?? DEFAULT_MAX_CACHE_GB;
    const artifactStorage = await resolveArtifactStorage(capOpts?.wallBoundary);
    const artStats = artifactStatsCache ?? (await computeArtifactStats());
    return {
      containerEngine: eng ?? "none",
      ...(capOpts?.cdiReady !== undefined ? { cdiReady: capOpts.cdiReady } : {}),
      allowDockerfileBuild: currentPolicy.allowDockerfileBuild ?? true,
      imagePolicyMode: currentPolicy.imagePolicyMode ?? "any",
      requireDigestPin: currentPolicy.requireDigestPin ?? false,
      cacheUsedBytes: nonNegInt(cacheUsedBytes),
      cacheLimitBytes: nonNegInt(maxGb * 1024 * 1024 * 1024),
      defaultImage,
      artifactStorage,
      artifactStorageLocked: currentPolicy.lockArtifactStorage === true,
      artifactCacheUsedBytes: artStats.usedBytes,
      artifactCacheLimitBytes: artStats.limitBytes,
      artifactProviders: providers.map((p) => p.id),
      availableArtifactProviders: resolveAvailableArtifactProviders(),
      artifactPluginsLocked: currentPolicy.lockArtifactPlugins === true,
      notebooksSupported: true,
      allowNotebookEgress: Boolean(currentPolicy.allowNotebookEgress),
      allowHostHiddenInputs: currentPolicy.allowHostHiddenInputs === true,
    };
  }

  async function runArtifactOp(input: RunArtifactOpInput): Promise<RunArtifactOpResult> {
    const emit = createDedupPrepareEmitter(input.onLine);
    const signal = input.signal ?? new AbortController().signal;

    if (input.op === "set_storage_target") {
      return withPolicyOpLock(async () => {
        const rawTarget = input.params?.artifactStorage;
        if (rawTarget !== "container_volume" && rawTarget !== "runner_host") {
          return {
            ok: false,
            code: "INVALID_INPUT",
            detail: `Invalid artifactStorage "${String(rawTarget)}" (expected "container_volume" or "runner_host")`,
          };
        }
        if (currentPolicy.lockArtifactStorage === true) {
          const detail =
            "FORBIDDEN: artifactStorage is locked by runner policy (lockArtifactStorage: true)";
          emit("stderr", `[artifact_op] op=set_storage_target error=${detail}`);
          return {
            ok: false,
            code: "FORBIDDEN",
            detail,
            data: { ok: false, code: "FORBIDDEN", detail },
          };
        }
        if (activeRefs.size > 0) {
          const detail = "CONFLICT: cannot change artifactStorage while active jobs hold mounts";
          emit("stderr", `[artifact_op] op=set_storage_target error=${detail}`);
          return {
            ok: false,
            code: "CONFLICT",
            detail,
            data: { ok: false, code: "CONFLICT", detail, activeRefCount: activeRefs.size },
          };
        }
        if (rawTarget === "container_volume") {
          if (opts.wallBoundary === "app" || !(await detectEngine())) {
            const detail =
              "Cannot switch artifactStorage to container_volume without a container engine";
            return {
              ok: false,
              code: "INVALID_INPUT",
              detail,
              data: { ok: false, code: "INVALID_INPUT", detail },
            };
          }
        }
        const previousStorage = await resolveArtifactStorage();
        // Re-check after async engine/storage probes to close TOCTOU window with active mounts.
        if (activeRefs.size > 0) {
          const detail = "CONFLICT: cannot change artifactStorage while active jobs hold mounts";
          emit("stderr", `[artifact_op] op=set_storage_target error=${detail}`);
          return {
            ok: false,
            code: "CONFLICT",
            detail,
            data: { ok: false, code: "CONFLICT", detail, activeRefCount: activeRefs.size },
          };
        }
        const prevPolicy = currentPolicy;
        const nextPolicy: RunnerRuntimePolicy = { ...currentPolicy, artifactStorage: rawTarget };
        currentPolicy = nextPolicy;
        try {
          await opts.persistPolicy?.(nextPolicy);
        } catch (err) {
          currentPolicy = prevPolicy;
          throw err;
        }
        for (const p of providers) {
          if (typeof p.setStorageTarget === "function") {
            await p.setStorageTarget(rawTarget);
          }
        }
        artifactListCache = null;
        artifactStatsCache = null;
        await refreshArtifacts(true).catch(() => {});
        emit(
          "stdout",
          `[artifact_op] op=set_storage_target previousStorage=${previousStorage} artifactStorage=${rawTarget}`,
        );
        return {
          ok: true,
          previousStorage,
          artifactStorage: rawTarget,
          data: { ok: true, previousStorage, artifactStorage: rawTarget },
        };
      });
    }

    if (input.op === "set_artifact_plugins") {
      return withPolicyOpLock(async () => {
        const rawSlugs = input.params?.artifactPlugins;
        if (!Array.isArray(rawSlugs) || rawSlugs.length > 16) {
          const detail = "Invalid artifactPlugins (expected array of up to 16 valid plugin slugs)";
          return {
            ok: false,
            code: "INVALID_INPUT",
            detail,
            data: { ok: false, code: "INVALID_INPUT", detail },
          };
        }
        const requested: string[] = [];
        for (const item of rawSlugs) {
          if (typeof item !== "string" || !PLUGIN_NAME_RE.test(item.trim())) {
            const detail = `Invalid artifact plugin slug "${String(item)}"`;
            return {
              ok: false,
              code: "INVALID_INPUT",
              detail,
              data: { ok: false, code: "INVALID_INPUT", detail },
            };
          }
          const clean = item.trim();
          if (!requested.includes(clean)) requested.push(clean);
        }
        if (currentPolicy.lockArtifactPlugins === true) {
          const detail =
            "FORBIDDEN: artifactPlugins is locked by runner policy (lockArtifactPlugins: true)";
          emit("stderr", `[artifact_op] op=set_artifact_plugins error=${detail}`);
          return {
            ok: false,
            code: "FORBIDDEN",
            detail,
            data: { ok: false, code: "FORBIDDEN", detail },
          };
        }
        if (activeRefs.size > 0) {
          const detail = "CONFLICT: cannot change artifactPlugins while active jobs hold mounts";
          emit("stderr", `[artifact_op] op=set_artifact_plugins error=${detail}`);
          return {
            ok: false,
            code: "CONFLICT",
            detail,
            data: { ok: false, code: "CONFLICT", detail, activeRefCount: activeRefs.size },
          };
        }
        const previousArtifactPlugins = providers.map((p) => p.id);
        const nextProviders: P.RuntimeArtifactProvider[] = [];
        const seenIds = new Set<string>();
        const activeStorage = await resolveArtifactStorage(opts.wallBoundary);
        for (const slug of requested) {
          let provider = providersById.get(slug);
          if (!provider) {
            provider = await opts.loadArtifactProvider?.(slug, currentPolicy);
            if (!provider) {
              const detail = `Artifact plugin "${slug}" is not installed on ${machineLabel}.`;
              emit("stderr", `[artifact_op] op=set_artifact_plugins error=${detail}`);
              return {
                ok: false,
                code: "NOT_FOUND",
                detail,
                data: { ok: false, code: "NOT_FOUND", detail },
              };
            }
            if (typeof provider.setStorageTarget === "function") {
              await provider.setStorageTarget(activeStorage);
            }
          }
          if (!seenIds.has(provider.id)) {
            seenIds.add(provider.id);
            nextProviders.push(provider);
          }
        }
        // Re-check after async plugin loading to close TOCTOU window with active mounts.
        if (activeRefs.size > 0) {
          const detail = "CONFLICT: cannot change artifactPlugins while active jobs hold mounts";
          emit("stderr", `[artifact_op] op=set_artifact_plugins error=${detail}`);
          return {
            ok: false,
            code: "CONFLICT",
            detail,
            data: { ok: false, code: "CONFLICT", detail, activeRefCount: activeRefs.size },
          };
        }
        const nextSlugs = nextProviders.map((p) => p.id);
        const prevPolicy = currentPolicy;
        const nextPolicy: RunnerRuntimePolicy = { ...currentPolicy, artifactPlugins: nextSlugs };
        currentPolicy = nextPolicy;
        try {
          await opts.persistPolicy?.(nextPolicy);
        } catch (err) {
          currentPolicy = prevPolicy;
          throw err;
        }
        providers.length = 0;
        providers.push(...nextProviders);
        rebuildProviderIndexes();
        artifactListCache = null;
        artifactStatsCache = null;
        const artifacts = await refreshArtifacts(true).catch(
          () => [] as readonly M.MachineArtifactInfo[],
        );
        const availableArtifactProviders = resolveAvailableArtifactProviders();
        emit(
          "stdout",
          `[artifact_op] op=set_artifact_plugins previousArtifactPlugins=${previousArtifactPlugins.join(",") || "none"} artifactPlugins=${nextSlugs.join(",") || "none"}`,
        );
        return {
          ok: true,
          previousArtifactPlugins,
          artifactPlugins: nextSlugs,
          availableArtifactProviders,
          artifacts,
          data: {
            ok: true,
            previousArtifactPlugins,
            artifactPlugins: nextSlugs,
            availableArtifactProviders,
          },
        };
      });
    }

    if (input.op === "scan") {
      const targetId = input.providerId?.trim() || undefined;
      if (targetId && targetId !== "*" && targetId !== "core" && !providersById.has(targetId)) {
        return {
          ok: false,
          code: "NOT_FOUND",
          detail: `Artifact provider '${targetId}' is not loaded on ${machineLabel}`,
        };
      }
      const artifacts = await refreshArtifacts(true, targetId);
      emit("stdout", `[artifact_op] op=scan count=${artifacts.length}`);
      return {
        ok: true,
        artifacts,
        data: { ok: true, count: artifacts.length },
      };
    }

    if (input.op === "prune") {
      const targetId = input.providerId?.trim() || undefined;
      if (targetId && targetId !== "*" && targetId !== "core" && !providersById.has(targetId)) {
        return {
          ok: false,
          code: "NOT_FOUND",
          detail: `Artifact provider '${targetId}' is not loaded on ${machineLabel}`,
        };
      }
      const rawMax = input.params?.maxCacheGb;
      const maxCacheGb =
        typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : undefined;
      const all = input.params?.all === true;
      const slug =
        typeof input.params?.slug === "string" && input.params.slug.trim()
          ? input.params.slug.trim()
          : undefined;
      const pruned = await pruneArtifactProviders(
        {
          ...(maxCacheGb !== undefined ? { maxCacheGb } : {}),
          ...(all ? { all: true } : {}),
          ...(slug ? { slug } : {}),
        },
        targetId,
      );
      emit(
        "stdout",
        `[artifact_op] op=prune reclaimedBytes=${pruned.reclaimedBytes} pruned=${pruned.prunedRefs.length}`,
      );
      return {
        ok: true,
        reclaimedBytes: pruned.reclaimedBytes,
        prunedRefs: pruned.prunedRefs,
        ...(pruned.skippedActiveRefs ? { skippedActiveRefs: pruned.skippedActiveRefs } : {}),
        data: {
          ok: true,
          reclaimedBytes: pruned.reclaimedBytes,
          cacheUsedBytes: pruned.cacheUsedBytes,
          prunedRefs: pruned.prunedRefs,
          ...(pruned.skippedActiveRefs ? { skippedActiveRefs: pruned.skippedActiveRefs } : {}),
        },
      };
    }

    if (input.op === "prewarm" || input.op === "verify") {
      const mount = extractMountFromOpParams(input.params, input.providerId);
      if (!mount) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          detail: `artifact_op "${input.op}" requires artifact/slug in params`,
        };
      }
      const provider =
        (input.providerId ? providersById.get(input.providerId) : undefined) ??
        findProviderForMount(mount);
      if (!provider) {
        return {
          ok: false,
          code: "NOT_FOUND",
          detail: `Artifact provider '${input.providerId ?? mount.provider ?? "unknown"}' is not loaded on ${machineLabel}`,
        };
      }
      const storageTarget = await resolveArtifactStorage();
      const engine = opts.wallBoundary === "app" ? null : await detectEngine();
      const requestedTimeoutMs =
        typeof input.params?.timeoutMs === "number" && input.params.timeoutMs > 0
          ? input.params.timeoutMs
          : Math.max(DEFAULT_PREPARE_TIMEOUT_MS, DEFAULT_PREWARM_TIMEOUT_MS);
      const opTimeoutMs =
        typeof input.timeoutMs === "number" &&
        Number.isFinite(input.timeoutMs) &&
        input.timeoutMs > 0
          ? Math.min(requestedTimeoutMs, Math.max(1, Math.round(input.timeoutMs)))
          : requestedTimeoutMs;
      const ctx = buildPrepareArtifactContext(
        provider.id,
        storageTarget,
        signal,
        emit,
        opTimeoutMs,
      );

      if (input.op === "prewarm") {
        if (typeof provider.prepareArtifact !== "function") {
          return {
            ok: false,
            code: "FAILED",
            detail: `Artifact provider '${provider.id}' does not support prewarm (prepareArtifact)`,
          };
        }
        emit(
          "stdout",
          formatPrepareArtifactsLine({
            artifact: mount.artifact,
            provider: provider.id,
            artifactStage: "pending",
            storageTarget,
          }),
        );
        const prepared = await provider.prepareArtifact(
          {
            mount,
            jobId: input.jobId,
            storageTarget,
            ...(engine ? { containerEngine: engine } : {}),
            ...(opts.controlUrl ? { controlUrl: opts.controlUrl } : {}),
            ...(input.prepToken ? { prepToken: input.prepToken } : {}),
          },
          ctx,
        );
        if (!prepared) {
          return {
            ok: false,
            code: "NOT_FOUND",
            detail: `Provider '${provider.id}' could not prewarm artifact '${mount.artifact}'`,
          };
        }
        try {
          if (prepared.kind === "volume") {
            if (!prepared.volumeName) {
              throw new Error(`Provider '${provider.id}' returned volume kind without volumeName`);
            }
            validateVolumeName(prepared.volumeName);
          }
          emit(
            "stdout",
            formatPrepareArtifactsLine({
              artifact: mount.artifact,
              provider: provider.id,
              artifactStage: "cached",
              storageTarget,
              ...(prepared.digest ? { digest: prepared.digest } : {}),
            }),
          );
        } finally {
          await prepared.release().catch(() => {});
        }
        await refreshArtifacts(false).catch(() => {});
        return {
          ok: true,
          data: {
            ok: true,
            artifact: mount.artifact,
            provider: provider.id,
            kind: prepared.kind,
            storageTarget,
            ...(prepared.digest ? { digest: prepared.digest } : {}),
            ...(prepared.revision ? { revision: prepared.revision } : {}),
            ...(prepared.volumeName ? { volumeName: prepared.volumeName } : {}),
            cacheHit: prepared.cacheHit ?? false,
          },
        };
      }

      // op === "verify"
      const expectedDigest =
        (typeof input.params?.expectedDigest === "string" && input.params.expectedDigest.trim()) ||
        mount.digest;
      if (typeof provider.prepareArtifact === "function") {
        const prepared = await provider.prepareArtifact(
          {
            mount,
            jobId: input.jobId,
            storageTarget,
            ...(engine ? { containerEngine: engine } : {}),
            ...(opts.controlUrl ? { controlUrl: opts.controlUrl } : {}),
            ...(input.prepToken ? { prepToken: input.prepToken } : {}),
          },
          ctx,
        );
        if (!prepared) {
          return {
            ok: false,
            code: "NOT_FOUND",
            detail: `Artifact '${mount.artifact}' not found on ${machineLabel}`,
          };
        }
        try {
          if (expectedDigest && prepared.digest && prepared.digest !== expectedDigest) {
            return {
              ok: false,
              code: "FAILED",
              detail: `Digest mismatch for '${mount.artifact}': expected ${expectedDigest}, got ${prepared.digest}`,
              data: {
                ok: false,
                artifact: mount.artifact,
                expectedDigest,
                actualDigest: prepared.digest,
              },
            };
          }
          emit(
            "stdout",
            `[artifact_op] op=verify artifact=${mount.artifact} verified=true${prepared.digest ? ` digest=${prepared.digest}` : ""}`,
          );
          return {
            ok: true,
            data: {
              ok: true,
              artifact: mount.artifact,
              provider: provider.id,
              verified: true,
              storageTarget,
              ...(prepared.digest ? { digest: prepared.digest } : {}),
              ...(prepared.revision ? { revision: prepared.revision } : {}),
            },
          };
        } finally {
          await prepared.release().catch(() => {});
          await refreshArtifacts(false).catch(() => {});
        }
      }

      const listed = await refreshArtifacts(true, provider.id);
      const hit = listed.find((a) => a.name === mount.artifact);
      if (!hit?.available) {
        return {
          ok: false,
          code: "NOT_FOUND",
          detail: `Artifact '${mount.artifact}' is not available on ${machineLabel}`,
        };
      }
      if (expectedDigest && hit.digest && hit.digest !== expectedDigest) {
        return {
          ok: false,
          code: "FAILED",
          detail: `Digest mismatch for '${mount.artifact}': expected ${expectedDigest}, got ${hit.digest}`,
        };
      }
      emit("stdout", `[artifact_op] op=verify artifact=${mount.artifact} verified=true`);
      return {
        ok: true,
        data: {
          ok: true,
          artifact: mount.artifact,
          provider: provider.id,
          verified: true,
          ...(hit.digest ? { digest: hit.digest } : {}),
        },
      };
    }

    return {
      ok: false,
      code: "INVALID_INPUT",
      detail: `Unsupported artifact_op "${String(input.op)}"`,
    };
  }

  async function prepare(input: PrepareRuntimeInput): Promise<PreparedRuntime> {
    const rt = input.runtime;
    const emit = createDedupPrepareEmitter(input.onLine);
    const signal = input.signal ?? new AbortController().signal;
    const clampTimeout = (requested: number): number =>
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(requested, Math.max(1, Math.round(input.timeoutMs)))
        : requested;
    const tmpfsMb = rt?.tmpfsMb ?? DEFAULT_TMPFS_MB;
    const tmpfsExec = rt?.tmpfsExec ?? false;
    const maxProcs = rt?.maxProcs ?? DEFAULT_MAX_PROCS;
    const explicitEnv = rt?.env ?? {};
    const env: Record<string, string> = { ...explicitEnv };
    const mounts: P.ReadOnlyMount[] = [];
    const mountReleases: Array<() => Promise<void>> = [];
    let mountsReleased = false;
    const releaseMounts = async () => {
      if (mountsReleased) return;
      mountsReleased = true;
      for (const fn of [...mountReleases].reverse()) {
        await fn().catch(() => {});
      }
    };

    let allArtifactsCacheHit = true;
    let stagedAnyProviderArtifact = false;

    try {
      const baseMounts = rt?.mounts ?? [];
      const hiddenArtifactMounts = rt?.hiddenArtifactMounts ?? [];
      assertHiddenArtifactMountsAllowed(input.executionRole, baseMounts, hiddenArtifactMounts);
      const requestedMounts = [...baseMounts, ...hiddenArtifactMounts];
      if (requestedMounts.length > 0) {
        const storageTarget = await resolveArtifactStorage(
          input.skipImage ? "app" : opts.wallBoundary,
        );
        const engine = input.skipImage ? null : await detectEngine();
        const controlUrl = opts.controlUrl?.trim() || rt?.controlUrl?.trim() || undefined;
        const resolvePrepToken = (providerId: string): string | undefined =>
          rt?.artifactPrepTokens?.[providerId] ?? rt?.artifactPrepToken;
        const stageTimeoutMs = clampTimeout(rt?.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS);

        for (const m of requestedMounts) {
          const target = validateMountTarget(m.target, extraMountPrefixes);

          let preparedArt: P.PreparedRuntimeArtifact | null = null;
          let resolvedHost: { hostPath: string; kind: "file" | "dir" } | null = null;
          let matchedProvider: P.RuntimeArtifactProvider | null = null;

          if (m.provider) {
            matchedProvider = providersById.get(m.provider) ?? null;
            if (!matchedProvider) {
              if (m.optional) continue;
              throw new Error(
                `Machine ${machineLabel} is missing artifact provider '${m.provider}' required for '${m.artifact}'.`,
              );
            }
            if (typeof matchedProvider.prepareArtifact === "function") {
              emit(
                "stdout",
                formatPrepareArtifactsLine({
                  artifact: m.artifact,
                  provider: matchedProvider.id,
                  artifactStage: "pending",
                  storageTarget,
                }),
              );
              const ctx = buildPrepareArtifactContext(
                matchedProvider.id,
                storageTarget,
                signal,
                emit,
                stageTimeoutMs,
              );
              const prepToken = resolvePrepToken(matchedProvider.id);
              try {
                preparedArt = await matchedProvider.prepareArtifact(
                  {
                    mount: m,
                    jobId: input.jobId,
                    storageTarget,
                    ...(engine ? { containerEngine: engine } : {}),
                    ...(controlUrl ? { controlUrl } : {}),
                    ...(prepToken ? { prepToken } : {}),
                  },
                  ctx,
                );
              } catch (err) {
                emit(
                  "stderr",
                  formatPrepareArtifactsLine({
                    artifact: m.artifact,
                    provider: matchedProvider.id,
                    artifactStage: "failed",
                    storageTarget,
                    detail: err instanceof Error ? err.message : String(err),
                  }),
                );
                throw err;
              }
            } else {
              resolvedHost = await resolveProviderHostPath(matchedProvider, m.artifact);
            }
          } else {
            // Legacy/unqualified mount: static policy.artifacts first, then scheme-matched or any provider
            resolvedHost = await resolveStaticArtifactHostPath(m.artifact);
            if (!resolvedHost) {
              const schemeProvider = findProviderForMount(m);
              const orderedProviders = schemeProvider
                ? [schemeProvider, ...providers.filter((p) => p.id !== schemeProvider.id)]
                : providers;
              for (const p of orderedProviders) {
                if (typeof p.prepareArtifact === "function") {
                  emit(
                    "stdout",
                    formatPrepareArtifactsLine({
                      artifact: m.artifact,
                      provider: p.id,
                      artifactStage: "pending",
                      storageTarget,
                    }),
                  );
                  const ctx = buildPrepareArtifactContext(
                    p.id,
                    storageTarget,
                    signal,
                    emit,
                    stageTimeoutMs,
                  );
                  const prepToken = resolvePrepToken(p.id);
                  const candidate = await p.prepareArtifact(
                    {
                      mount: m,
                      jobId: input.jobId,
                      storageTarget,
                      ...(engine ? { containerEngine: engine } : {}),
                      ...(controlUrl ? { controlUrl } : {}),
                      ...(prepToken ? { prepToken } : {}),
                    },
                    ctx,
                  );
                  if (candidate) {
                    matchedProvider = p;
                    preparedArt = candidate;
                    break;
                  }
                }
                const hostCand = await resolveProviderHostPath(p, m.artifact);
                if (hostCand) {
                  matchedProvider = p;
                  resolvedHost = hostCand;
                  break;
                }
              }
            }
          }

          if (preparedArt) {
            const art = preparedArt;
            stagedAnyProviderArtifact = true;
            if (art.cacheHit === false) allArtifactsCacheHit = false;
            const releaseRef = retainRef([
              m.artifact,
              art.digest,
              art.volumeName,
              art.volumeName ? `vol:${art.volumeName}` : undefined,
              art.hostPath,
            ]);
            mountReleases.push(releaseRef);
            mountReleases.push(() => art.release());

            if (preparedArt.kind === "volume") {
              if (!preparedArt.volumeName) {
                throw new Error(
                  `Artifact provider '${matchedProvider?.id ?? "unknown"}' returned volume mount without volumeName for '${m.artifact}'.`,
                );
              }
              const validVol = validateVolumeName(preparedArt.volumeName);
              if (input.skipImage) {
                throw new Error(
                  `Volume artifact mount '${m.artifact}' requires a container wall (cannot mount container_volume on host wall).`,
                );
              }
              mounts.push({ kind: "volume", source: validVol, target });
              if (preparedArt.env) {
                for (const [k, v] of Object.entries(preparedArt.env)) {
                  if (!(k in explicitEnv)) env[k] = v;
                }
              }
              if (m.env) env[m.env] = target;
            } else {
              if (!preparedArt.hostPath) {
                throw new Error(
                  `Artifact provider '${matchedProvider?.id ?? "unknown"}' returned ${preparedArt.kind} mount without hostPath for '${m.artifact}'.`,
                );
              }
              const real = await fs.realpath(preparedArt.hostPath);
              const st = await fs.stat(real);
              if (!st.isFile() && !st.isDirectory()) {
                throw new Error(
                  `Resolved artifact '${m.artifact}' is not a regular file or directory.`,
                );
              }
              mounts.push({ source: real, target });
              if (preparedArt.env) {
                for (const [k, v] of Object.entries(preparedArt.env)) {
                  if (!(k in explicitEnv)) env[k] = v;
                }
              }
              if (m.env) env[m.env] = input.skipImage ? real : target;
            }

            emit(
              "stdout",
              formatPrepareArtifactsLine({
                artifact: m.artifact,
                ...(matchedProvider ? { provider: matchedProvider.id } : {}),
                artifactStage: "cached",
                storageTarget,
                ...(preparedArt.digest ? { digest: preparedArt.digest } : {}),
              }),
            );
            continue;
          }

          if (resolvedHost) {
            const releaseRef = retainRef([m.artifact, resolvedHost.hostPath]);
            mountReleases.push(releaseRef);
            mounts.push({ source: resolvedHost.hostPath, target });
            if (m.env) env[m.env] = input.skipImage ? resolvedHost.hostPath : target;
            continue;
          }

          if (m.optional) continue;
          throw new Error(
            `Machine ${machineLabel} is missing required read-only artifact '${m.artifact}'. Register it in runner.json or select another machine.`,
          );
        }

        if (stagedAnyProviderArtifact) {
          void refreshArtifacts(false).catch(() => {});
        }
      }

      const baseOut = {
        mounts,
        env,
        tmpfsMb,
        tmpfsExec,
        maxProcs,
        ...(rt?.hostEnvAllowlist?.length ? { hostEnvAllowlist: [...rt.hostEnvAllowlist] } : {}),
      };

      // Always release acquired artifact refs even on skipImage / default-image runs!
      if (input.skipImage || (!rt?.image && !rt?.dockerfile && !rt?.dockerfileBytes)) {
        if (rt !== undefined && (requestedMounts.length > 0 || input.skipImage)) {
          emit(
            "stdout",
            `[prepare_runtime] stage=ready cacheHit=${allArtifactsCacheHit ? "true" : "false"}`,
          );
        }
        return { ...baseOut, cacheHit: allArtifactsCacheHit, release: releaseMounts };
      }

      const engine = await detectEngine();
      if (!engine) {
        throw new Error("No container engine (podman/docker) available for prepare_runtime");
      }
      const timeoutMs = clampTimeout(rt.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS);

      const composeRelease = (releaseImage: () => Promise<void>) => {
        let done = false;
        return async () => {
          if (done) return;
          done = true;
          await releaseImage().catch(() => {});
          await releaseMounts();
        };
      };

      const finishLocalTagHit = async (
        localTag: string,
        digest: string,
        sizeBytes: number,
      ): Promise<PreparedRuntime> => {
        const release = composeRelease(retainRef([digest, localTag]));
        await touchCache(localTag, digest, sizeBytes);
        emit(
          "stdout",
          `[prepare_runtime] stage=cached image=${localTag} tag=${localTag} digest=${digest}`,
        );
        emit(
          "stdout",
          `[prepare_runtime] stage=ready image=${localTag} tag=${localTag} digest=${digest} cacheHit=true`,
        );
        return {
          ...baseOut,
          image: localTag,
          imageDigest: digest,
          cacheHit: allArtifactsCacheHit,
          release,
        };
      };

      // Case A: Explicit OCI image reference (exempt local runner-built localhost/thermite-rt:* tags)
      if (rt.image) {
        const image = rt.image.trim();
        if (LOCAL_THERMITE_RT_TAG_RE.test(image)) {
          const cached = await inspectImage(engine, image, input.signal);
          if (!cached.exists) {
            emit(
              "stderr",
              `[prepare_runtime] stage=failed image=${image} reason=runtime_prepare_required`,
            );
            throw new RuntimeProvisionerError(
              "RUNTIME_PREPARE_REQUIRED",
              `Local runner-built runtime image '${image}' is not present on ${machineLabel}; re-run prepare on immutable epoch base commit.`,
            );
          }
          return finishLocalTagHit(
            image,
            cached.digest ?? `sha256:${sha256(image)}`,
            cached.sizeBytes,
          );
        }
        const mode = currentPolicy.imagePolicyMode ?? "any";
        if (mode === "allowlist") {
          const patterns = currentPolicy.allowedImages ?? [];
          if (!patterns.some((pat) => matchImageGlob(image, pat))) {
            emit("stderr", `[prepare_runtime] stage=failed image=${image} reason=policy_blocked`);
            throw new Error(
              `Runtime image '${image}' is blocked by ${machineLabel} allowedImages policy.`,
            );
          }
        }
        if (currentPolicy.requireDigestPin && !DIGEST_PIN_RE.test(image)) {
          emit(
            "stderr",
            `[prepare_runtime] stage=failed image=${image} reason=digest_pin_required`,
          );
          throw new Error(
            `Runtime image '${image}' must be pinned with @sha256:... by ${machineLabel} policy.`,
          );
        }
        const cached = await inspectImage(engine, image, input.signal);
        if (cached.exists) {
          const digest = cached.digest ?? `sha256:${sha256(image)}`;
          const resolvedRef = DIGEST_PIN_RE.test(image) ? image : (cached.pinnedRef ?? image);
          const release = composeRelease(retainRef([digest, resolvedRef, image]));
          await touchCache(resolvedRef, digest, cached.sizeBytes);
          emit("stdout", `[prepare_runtime] stage=cached image=${image} digest=${digest}`);
          emit(
            "stdout",
            `[prepare_runtime] stage=ready image=${image} digest=${digest} cacheHit=true`,
          );
          return {
            ...baseOut,
            image: resolvedRef,
            imageDigest: digest,
            cacheHit: allArtifactsCacheHit,
            release,
          };
        }
        emit("stdout", `[prepare_runtime] stage=preparing image=${image}`);
        emit("stdout", `[prepare_runtime] stage=pulling image=${image}`);
        const pullRes = await exec([engine, "pull", image], {
          timeoutMs,
          signal: input.signal,
          onChunk: (c) => emit(c.stream, c.data),
        });
        if (pullRes.exitCode !== 0 || pullRes.timedOut || pullRes.cancelled) {
          const detail = pullRes.cancelled
            ? "cancelled"
            : pullRes.timedOut
              ? `timed out after ${timeoutMs}ms`
              : lastNonEmptyLine(pullRes.stderr || pullRes.stdout) ||
                `exit ${String(pullRes.exitCode)}`;
          emit("stderr", `[prepare_runtime] stage=failed image=${image} detail=${detail}`);
          throw new Error(
            `Runtime prepare failed pulling ${image} (exit ${String(pullRes.exitCode)}): ${detail}.`,
          );
        }
        const after = await inspectImage(engine, image, input.signal);
        const digest = after.digest ?? `sha256:${sha256(image)}`;
        const resolvedRef = DIGEST_PIN_RE.test(image) ? image : (after.pinnedRef ?? image);
        const release = composeRelease(retainRef([digest, resolvedRef, image]));
        await touchCache(resolvedRef, digest, after.sizeBytes);
        await pruneImageCache().catch(() => {});
        emit(
          "stdout",
          `[prepare_runtime] stage=ready image=${image} digest=${digest} cacheHit=false`,
        );
        return { ...baseOut, image: resolvedRef, imageDigest: digest, cacheHit: false, release };
      }

      // Case B: Repo Dockerfile or inline Dockerfile build
      const canBuildDockerfile =
        input.allowDockerfileBuild !== undefined
          ? input.allowDockerfileBuild
          : input.executionRole === undefined || input.executionRole === "prepare";
      if (currentPolicy.allowDockerfileBuild === false) {
        emit("stderr", "[prepare_runtime] stage=failed reason=dockerfile_build_disabled");
        throw new Error(
          `Dockerfile runtime builds are disabled by ${machineLabel} runner policy (allowDockerfileBuild: false).`,
        );
      }
      const resolveRealInWorkspace = async (
        wsDir: string,
        rawRel: string,
        field: "dockerfile" | "context",
        kind: "file" | "dir",
      ): Promise<string> => {
        const title = field === "dockerfile" ? "Dockerfile" : "Build context";
        const root = await fs.realpath(wsDir);
        const rel = rawRel === "." ? "." : validateRelativeRepoPath(rawRel, field);
        const cand = path.resolve(root, rel);
        if (!inside(root, cand)) throw new Error(`${title} path escapes workspace: ${rawRel}`);
        const real = await fs.realpath(cand);
        if (!inside(root, real)) throw new Error(`${title} symlink escapes workspace: ${rawRel}`);
        const st = await fs.stat(real);
        if (kind === "file" ? !st.isFile() : !st.isDirectory()) {
          throw new Error(
            `${title} path is not a ${kind === "file" ? "regular file" : "directory"}: ${rawRel}`,
          );
        }
        return real;
      };
      const label = rt.dockerfile ?? "dockerfile_inline";
      let dockerfileBytes = rt.dockerfileBytes;
      if (
        dockerfileBytes === undefined &&
        rt.dockerfile &&
        input.workspaceDir &&
        canBuildDockerfile
      ) {
        dockerfileBytes = await fs.readFile(
          await resolveRealInWorkspace(input.workspaceDir, rt.dockerfile, "dockerfile", "file"),
          "utf8",
        );
      }
      if (!dockerfileBytes?.trim()) {
        if (!canBuildDockerfile) {
          emit("stderr", "[prepare_runtime] stage=failed reason=runtime_prepare_required");
          throw new RuntimeProvisionerError(
            "RUNTIME_PREPARE_REQUIRED",
            `Dockerfile runtime build is restricted to executionRole="prepare" on immutable epoch base commit (got ${input.executionRole ?? "non-prepare"}).`,
          );
        }
        throw new Error(`Runtime prepare missing Dockerfile contents for ${label}.`);
      }
      if (Buffer.byteLength(dockerfileBytes, "utf8") > MAX_DOCKERFILE_BYTES) {
        throw new Error(
          `Dockerfile ${label} exceeds maximum size of ${MAX_DOCKERFILE_BYTES} bytes.`,
        );
      }

      const sortedArgs = Object.entries(rt.buildArgs ?? {}).sort(([a], [b]) => a.localeCompare(b));
      let contextDir: string | null = null;
      let contextTreeHash = sha256("");
      if (!canBuildDockerfile) {
        // Non-prepare jobs MUST NEVER read candidate workspaceDir or invoke online container builds.
        const parsedSources = parseDockerfileContextSources(dockerfileBytes, rt.buildArgs);
        if (parsedSources.hasWildcardRoot || parsedSources.sources.length > 0) {
          emit("stderr", "[prepare_runtime] stage=failed reason=runtime_prepare_required");
          throw new RuntimeProvisionerError(
            "RUNTIME_PREPARE_REQUIRED",
            `Dockerfile with COPY/ADD context must be built in executionRole="prepare" on immutable epoch base commit (got ${input.executionRole ?? "non-prepare"}).`,
          );
        }
        for (const ctxHash of [sha256("NO_CONTEXT_INPUTS\0"), sha256("")]) {
          const candKey = sha256(
            JSON.stringify({
              dockerfileBytes,
              contextTreeHash: ctxHash,
              buildArgs: sortedArgs,
              arch,
            }),
          );
          const candTag = `localhost/thermite-rt:${candKey.slice(0, 16)}`;
          const cachedCand = await inspectImage(engine, candTag, input.signal);
          if (cachedCand.exists) {
            return finishLocalTagHit(
              candTag,
              cachedCand.digest ?? `sha256:${candKey}`,
              cachedCand.sizeBytes,
            );
          }
        }
        emit("stderr", "[prepare_runtime] stage=failed reason=runtime_prepare_required");
        throw new RuntimeProvisionerError(
          "RUNTIME_PREPARE_REQUIRED",
          `Pinned Dockerfile runtime image is not present on ${machineLabel}; re-run executionRole="prepare" on immutable epoch base commit.`,
        );
      }

      if (input.workspaceDir) {
        const resolvedCtx = await resolveRealInWorkspace(
          input.workspaceDir,
          rt.context ?? ".",
          "context",
          "dir",
        );
        contextDir = resolvedCtx;
        contextTreeHash = await hashDockerfileContext(resolvedCtx, dockerfileBytes, {
          buildArgs: rt.buildArgs,
          ...(rt.dockerfile ? { dockerfileRelPath: rt.dockerfile } : {}),
        });
      }

      const cacheKey = sha256(
        JSON.stringify({ dockerfileBytes, contextTreeHash, buildArgs: sortedArgs, arch }),
      );
      const tag = `localhost/thermite-rt:${cacheKey.slice(0, 16)}`;
      const cached = await inspectImage(engine, tag, input.signal);
      if (cached.exists) {
        return finishLocalTagHit(tag, cached.digest ?? `sha256:${cacheKey}`, cached.sizeBytes);
      }

      emit("stdout", `[prepare_runtime] stage=preparing dockerfile=${label} tag=${tag}`);
      emit("stdout", `[prepare_runtime] stage=building dockerfile=${label} tag=${tag}`);
      await fs.mkdir(opts.workRoot, { recursive: true });
      const tmpDir = await fs.mkdtemp(path.join(opts.workRoot, ".rt-build-"));
      try {
        const tempDockerfile = path.join(tmpDir, "Dockerfile");
        await fs.writeFile(tempDockerfile, dockerfileBytes, { encoding: "utf8", mode: 0o600 });
        const buildCtx = contextDir ?? tmpDir;
        const buildArgv = [engine, "build", "--pull=missing", "-f", tempDockerfile];
        for (const [k, v] of sortedArgs) buildArgv.push("--build-arg", `${k}=${v}`);
        buildArgv.push("-t", tag, buildCtx);
        const buildRes = await exec(buildArgv, {
          cwd: tmpDir,
          env: scrubbedBuildEnv(tmpDir),
          timeoutMs,
          signal: input.signal,
          onChunk: (c) => emit(c.stream, c.data),
        });
        if (buildRes.exitCode !== 0 || buildRes.timedOut || buildRes.cancelled) {
          const detail = buildRes.cancelled
            ? "cancelled"
            : buildRes.timedOut
              ? `timed out after ${timeoutMs}ms`
              : lastNonEmptyLine(buildRes.stderr || buildRes.stdout) ||
                `exit ${String(buildRes.exitCode)}`;
          emit("stderr", `[prepare_runtime] stage=failed dockerfile=${label} detail=${detail}`);
          throw new Error(
            `Runtime prepare failed building ${label} (exit ${String(buildRes.exitCode)}): ${detail}.`,
          );
        }
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      const after = await inspectImage(engine, tag, input.signal);
      const digest = after.digest ?? `sha256:${cacheKey}`;
      const release = composeRelease(retainRef([digest, tag]));
      await touchCache(tag, digest, after.sizeBytes);
      await pruneImageCache().catch(() => {});
      emit(
        "stdout",
        `[prepare_runtime] stage=ready image=${tag} tag=${tag} digest=${digest} cacheHit=false`,
      );
      return { ...baseOut, image: tag, imageDigest: digest, cacheHit: false, release };
    } catch (err) {
      await releaseMounts();
      throw err;
    }
  }

  return {
    prepare,
    prepareBuildCache,
    pruneCache,
    listArtifacts,
    getCapabilities,
    detectEngine,
    runArtifactOp,
    stageIntoVolume,
    removeVolume,
    listVolumes,
    listBuildCacheVolumes,
    getArtifactCacheDir,
  };
}
