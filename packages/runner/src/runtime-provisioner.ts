import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import type { RunnerJobRuntimeSpec } from "./nats.ts";
import { spawnInProcessGroup } from "./pgid.ts";
import {
  type ContainerEngine,
  type ContainerExecRunner,
  DEFAULT_MAX_PROCS,
  DEFAULT_TMPFS_MB,
  DEFAULT_WALL_IMAGE,
} from "./wall/container.ts";

type R<T> = Readonly<T>;

export type RunnerRuntimePolicy = R<{
  imagePolicyMode?: M.RuntimeImagePolicyMode;
  allowedImages?: readonly string[];
  allowDockerfileBuild?: boolean;
  requireDigestPin?: boolean;
  maxCacheGb?: number;
  artifacts?: R<Record<string, string>>;
  allowedHostEnv?: readonly string[];
}>;

export type RuntimeProvisionerOptions = R<{
  workRoot: string;
  policy?: RunnerRuntimePolicy;
  engine?: ContainerEngine | "auto";
  defaultImage?: string;
  execRunner?: ContainerExecRunner;
  artifactProviders?: readonly P.RuntimeArtifactProvider[];
  arch?: string;
  now?: () => number;
  machineId?: string;
}>;

export type PrepareRuntimeInput = R<{
  jobId: string;
  runtime?: RunnerJobRuntimeSpec;
  workspaceDir?: string;
  skipImage?: boolean;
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

export type PruneCacheOptions = R<{ maxCacheGb?: number; all?: boolean }>;
export type PruneCacheResult = R<{
  reclaimedBytes: number;
  cacheUsedBytes: number;
  prunedRefs: readonly string[];
}>;

export type RuntimeProvisioner = R<{
  prepare(input: PrepareRuntimeInput): Promise<PreparedRuntime>;
  pruneCache(opts?: PruneCacheOptions): Promise<PruneCacheResult>;
  listArtifacts(): Promise<readonly M.MachineArtifactInfo[]>;
  getCapabilities(
    opts?: R<{ cdiReady?: boolean; wallBoundary?: P.WallBoundary }>,
  ): Promise<M.MachineRuntimeCapabilities>;
  detectEngine(): Promise<ContainerEngine | null>;
}>;

type CacheEntry = { ref: string; digest: string; sizeBytes: number; lastUsedAt: number };
type CacheState = { entries: Record<string, CacheEntry> };

const DEFAULT_MAX_CACHE_GB = 40;
const DEFAULT_PREPARE_TIMEOUT_MS = 600_000;
const MAX_DOCKERFILE_BYTES = 65_536;
const MAX_CONTEXT_HASH_FILES = 2_048;
const MAX_CONTEXT_HASH_BYTES = 8 * 1024 * 1024;
const DIGEST_PIN_RE = /@sha256:[a-f0-9]{64}$/;
const SHA256_RE = /(?:^|@)(sha256:[a-f0-9]{64})\b/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const SAFE_MOUNT_PREFIXES = ["/artifacts/", "/models/", "/data/"] as const;
const SAFE_BUILD_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM", "XDG_RUNTIME_DIR"] as const;

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const isErrno = (e: unknown, code: string) => e instanceof Error && "code" in e && e.code === code;
const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function matchImageGlob(image: string, pattern: string): boolean {
  const escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexSrc = `^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`;
  return new RegExp(regexSrc).test(image);
}

function validateMountTarget(target: string): string {
  const t = target.trim();
  if (
    !t ||
    t.includes("\0") ||
    t.includes("..") ||
    t.includes(":") ||
    !SAFE_MOUNT_PREFIXES.some((p) => t.startsWith(p))
  ) {
    throw new Error(
      `Invalid artifact mount target '${target}' (must start with /artifacts/, /models/, or /data/)`,
    );
  }
  return t;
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

async function hashContextTree(contextDir: string): Promise<string> {
  const root = await fs.realpath(contextDir);
  const hash = createHash("sha256");
  const files: string[] = [];
  const walk = async (dir: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === ".git" || e.name === ".thermite-artifacts") continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        files.push(full);
        if (files.length >= MAX_CONTEXT_HASH_FILES) return;
      }
    }
  };
  await walk(root);
  let totalBytes = 0;
  for (const f of files) {
    const rel = path.relative(root, f).replaceAll(path.sep, "/");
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
  const policy = opts.policy ?? {};
  const defaultImage = opts.defaultImage ?? DEFAULT_WALL_IMAGE;
  const machineLabel = opts.machineId ?? "runner";
  const cacheFile = path.join(opts.workRoot, "runtime-cache.json");
  const providers = opts.artifactProviders ?? [];
  const activeRefs = new Map<string, number>();
  let detectedEngine: ContainerEngine | null = null;

  const retainRef = (keys: readonly string[]) => {
    const uniq = [...new Set(keys.filter(Boolean))];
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
        const r = await exec([c, "--version"], { timeoutMs: 5_000 });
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

  async function pruneCache(pruneOpts?: PruneCacheOptions): Promise<PruneCacheResult> {
    const state = await readCacheState(cacheFile);
    const all = pruneOpts?.all === true;
    const maxGb = pruneOpts?.maxCacheGb ?? policy.maxCacheGb ?? DEFAULT_MAX_CACHE_GB;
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

  async function resolveArtifactHostPath(
    name: string,
  ): Promise<{ hostPath: string; kind: "file" | "dir" } | null> {
    const localPath = policy.artifacts?.[name];
    if (localPath) {
      try {
        const real = await fs.realpath(localPath);
        const st = await fs.stat(real);
        if (st.isFile() || st.isDirectory()) {
          return { hostPath: real, kind: st.isFile() ? "file" : "dir" };
        }
      } catch {
        return null;
      }
    }
    for (const p of providers) {
      const resolved = await p.resolveArtifact(name);
      if (!resolved) continue;
      try {
        const real = await fs.realpath(resolved.hostPath);
        const st = await fs.stat(real);
        if (st.isFile() || st.isDirectory()) {
          return { hostPath: real, kind: st.isFile() ? "file" : "dir" };
        }
      } catch {
        // try next provider
      }
    }
    return null;
  }

  async function listArtifacts(): Promise<readonly M.MachineArtifactInfo[]> {
    const byName = new Map<string, M.MachineArtifactInfo>();
    for (const p of providers) {
      for (const a of await p.listArtifacts()) {
        byName.set(a.name, {
          name: a.name,
          kind: a.kind,
          ...(a.sizeBytes !== undefined ? { sizeBytes: a.sizeBytes } : {}),
          available: a.available,
        });
      }
    }
    for (const [name, hostPath] of Object.entries(policy.artifacts ?? {})) {
      try {
        const real = await fs.realpath(hostPath);
        const st = await fs.stat(real);
        if (st.isFile()) {
          byName.set(name, { name, kind: "file", sizeBytes: st.size, available: true });
        } else if (st.isDirectory()) {
          byName.set(name, { name, kind: "dir", available: true });
        } else {
          byName.set(name, { name, kind: "file", available: false });
        }
      } catch {
        byName.set(name, { name, kind: "dir", available: false });
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async function getCapabilities(
    capOpts?: R<{ cdiReady?: boolean; wallBoundary?: P.WallBoundary }>,
  ): Promise<M.MachineRuntimeCapabilities> {
    const eng = capOpts?.wallBoundary === "app" ? null : await detectEngine();
    const state = await readCacheState(cacheFile);
    const cacheUsedBytes = Object.values(state.entries).reduce((s, e) => s + e.sizeBytes, 0);
    const maxGb = policy.maxCacheGb ?? DEFAULT_MAX_CACHE_GB;
    return {
      containerEngine: eng ?? "none",
      ...(capOpts?.cdiReady !== undefined ? { cdiReady: capOpts.cdiReady } : {}),
      allowDockerfileBuild: policy.allowDockerfileBuild ?? true,
      imagePolicyMode: policy.imagePolicyMode ?? "any",
      requireDigestPin: policy.requireDigestPin ?? false,
      cacheUsedBytes,
      cacheLimitBytes: Math.round(maxGb * 1024 * 1024 * 1024),
      defaultImage,
    };
  }

  async function prepare(input: PrepareRuntimeInput): Promise<PreparedRuntime> {
    const rt = input.runtime;
    const emit = (stream: "stdout" | "stderr", line: string) => input.onLine?.(stream, line);
    const tmpfsMb = rt?.tmpfsMb ?? DEFAULT_TMPFS_MB;
    const tmpfsExec = rt?.tmpfsExec ?? false;
    const maxProcs = rt?.maxProcs ?? DEFAULT_MAX_PROCS;
    const env: Record<string, string> = { ...(rt?.env ?? {}) };
    const mounts: P.ReadOnlyMount[] = [];

    // Resolve named read-only artifacts without ever leaking host paths in errors.
    for (const m of rt?.mounts ?? []) {
      const target = validateMountTarget(m.target);
      const resolved = await resolveArtifactHostPath(m.artifact);
      if (!resolved) {
        if (m.optional) continue;
        throw new Error(
          `Machine ${machineLabel} is missing required read-only artifact '${m.artifact}'. Register it in runner.json or select another machine.`,
        );
      }
      mounts.push({ source: resolved.hostPath, target });
      if (m.env) env[m.env] = input.skipImage ? resolved.hostPath : target;
    }

    const baseOut = {
      mounts,
      env,
      tmpfsMb,
      tmpfsExec,
      maxProcs,
      ...(rt?.hostEnvAllowlist?.length ? { hostEnvAllowlist: [...rt.hostEnvAllowlist] } : {}),
    };

    if (input.skipImage || (!rt?.image && !rt?.dockerfile && !rt?.dockerfileBytes)) {
      return { ...baseOut, cacheHit: true, release: async () => {} };
    }

    const engine = await detectEngine();
    if (!engine) {
      throw new Error("No container engine (podman/docker) available for prepare_runtime");
    }
    const timeoutMs = rt.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;

    // Case A: Explicit OCI image reference
    if (rt.image) {
      const image = rt.image.trim();
      const mode = policy.imagePolicyMode ?? "any";
      if (mode === "allowlist") {
        const patterns = policy.allowedImages ?? [];
        if (!patterns.some((pat) => matchImageGlob(image, pat))) {
          emit("stderr", `[prepare_runtime] stage=failed image=${image} reason=policy_blocked`);
          throw new Error(
            `Runtime image '${image}' is blocked by ${machineLabel} allowedImages policy.`,
          );
        }
      }
      if (policy.requireDigestPin && !DIGEST_PIN_RE.test(image)) {
        emit("stderr", `[prepare_runtime] stage=failed image=${image} reason=digest_pin_required`);
        throw new Error(
          `Runtime image '${image}' must be pinned with @sha256:... by ${machineLabel} policy.`,
        );
      }
      emit("stdout", `[prepare_runtime] stage=preparing image=${image}`);
      const cached = await inspectImage(engine, image, input.signal);
      if (cached.exists) {
        const digest = cached.digest ?? `sha256:${sha256(image)}`;
        const resolvedRef = DIGEST_PIN_RE.test(image) ? image : (cached.pinnedRef ?? image);
        const release = retainRef([digest, resolvedRef, image]);
        await touchCache(resolvedRef, digest, cached.sizeBytes);
        emit("stdout", `[prepare_runtime] stage=cached image=${image} digest=${digest}`);
        emit(
          "stdout",
          `[prepare_runtime] stage=ready image=${image} digest=${digest} cacheHit=true`,
        );
        return { ...baseOut, image: resolvedRef, imageDigest: digest, cacheHit: true, release };
      }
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
      const release = retainRef([digest, resolvedRef, image]);
      await touchCache(resolvedRef, digest, after.sizeBytes);
      await pruneCache().catch(() => {});
      emit(
        "stdout",
        `[prepare_runtime] stage=ready image=${image} digest=${digest} cacheHit=false`,
      );
      return { ...baseOut, image: resolvedRef, imageDigest: digest, cacheHit: false, release };
    }

    // Case B: Repo Dockerfile or inline Dockerfile build
    if (policy.allowDockerfileBuild === false) {
      emit("stderr", "[prepare_runtime] stage=failed reason=dockerfile_build_disabled");
      throw new Error(
        `Dockerfile runtime builds are disabled by ${machineLabel} runner policy (allowDockerfileBuild: false).`,
      );
    }
    const label = rt.dockerfile ?? "dockerfile_inline";
    let dockerfileBytes = rt.dockerfileBytes;
    if (dockerfileBytes === undefined && rt.dockerfile && input.workspaceDir) {
      const relDf = validateRelativeRepoPath(rt.dockerfile, "dockerfile");
      const root = await fs.realpath(input.workspaceDir);
      const dfPath = path.resolve(root, relDf);
      if (!inside(root, dfPath))
        throw new Error(`Dockerfile path escapes workspace: ${rt.dockerfile}`);
      dockerfileBytes = await fs.readFile(dfPath, "utf8");
    }
    if (!dockerfileBytes?.trim()) {
      throw new Error(`Runtime prepare missing Dockerfile contents for ${label}.`);
    }
    if (Buffer.byteLength(dockerfileBytes, "utf8") > MAX_DOCKERFILE_BYTES) {
      throw new Error(`Dockerfile ${label} exceeds maximum size of ${MAX_DOCKERFILE_BYTES} bytes.`);
    }

    let contextDir: string | null = null;
    let contextTreeHash = sha256("");
    if (input.workspaceDir) {
      const root = await fs.realpath(input.workspaceDir);
      const relCtx = rt.context ? validateRelativeRepoPath(rt.context, "context") : ".";
      const resolvedCtx = path.resolve(root, relCtx);
      if (!inside(root, resolvedCtx)) {
        throw new Error(`Build context escapes workspace: ${rt.context}`);
      }
      contextDir = resolvedCtx;
      contextTreeHash = await hashContextTree(resolvedCtx);
    }

    const sortedArgs = Object.entries(rt.buildArgs ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const cacheKey = sha256(
      JSON.stringify({ dockerfileBytes, contextTreeHash, buildArgs: sortedArgs, arch }),
    );
    const tag = `localhost/thermite-rt:${cacheKey.slice(0, 16)}`;
    emit("stdout", `[prepare_runtime] stage=preparing dockerfile=${label} tag=${tag}`);

    const cached = await inspectImage(engine, tag, input.signal);
    if (cached.exists) {
      const digest = cached.digest ?? `sha256:${cacheKey}`;
      const release = retainRef([digest, tag]);
      await touchCache(tag, digest, cached.sizeBytes);
      emit("stdout", `[prepare_runtime] stage=cached tag=${tag} digest=${digest}`);
      emit("stdout", `[prepare_runtime] stage=ready tag=${tag} digest=${digest} cacheHit=true`);
      return { ...baseOut, image: tag, imageDigest: digest, cacheHit: true, release };
    }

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
    const release = retainRef([digest, tag]);
    await touchCache(tag, digest, after.sizeBytes);
    await pruneCache().catch(() => {});
    emit("stdout", `[prepare_runtime] stage=ready tag=${tag} digest=${digest} cacheHit=false`);
    return { ...baseOut, image: tag, imageDigest: digest, cacheHit: false, release };
  }

  return { prepare, pruneCache, listArtifacts, getCapabilities, detectEngine };
}
