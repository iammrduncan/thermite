import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isValidSafeVolumeName } from "@thermite/core/api";
import {
  type ExecutionRole,
  type JobKind,
  MAX_CPU_ID,
  tryParseCpuSet,
} from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import {
  isSafeBuildCacheVolumeName,
  isSafeNotebookWorkspaceVolumeName,
} from "@thermite/core/plugin";
import type { ExecChunk, PgidExecOptions as Opt, PgidExecResult } from "../pgid.ts";
import { spawnInProcessGroup } from "../pgid.ts";

const FPROBES = ["secret_read", "state_write", "sibling_read", "network_egress"] as const;
const SAFE_HOST_ENV = ["PATH", "LANG", "LC_ALL", "TERM"] as const;
const FORBIDDEN_CACHE_MOUNT_PREFIXES = [
  "/workspace",
  "/judge-hidden",
  "/judge",
  "/models",
  "/data",
  "/artifacts",
  "/datasets",
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/bin",
  "/sbin",
  "/usr",
  "/lib",
  "/lib64",
  "/boot",
  "/run",
] as const;
const STEP_CONTAINER_KEEPALIVE_CMD = "trap 'exit 0' TERM INT; while :; do sleep 60 & wait $!; done";
export const DEFAULT_WALL_IMAGE = "docker.io/library/alpine:3.20";
export const DEFAULT_TMPFS_MB = 512;
export const DEFAULT_MAX_PROCS = 1024;
export const CONTAINER_MPS_PIPE_DIR = "/run/nvidia-mps";
const SAFE_MPS_HOST_DIR_RE =
  /^\/(?:tmp|run|var\/run)(?:\/user\/\d+|\/tt-[a-zA-Z0-9._-]+)?\/(?:nvidia-mps(?:[._-][a-zA-Z0-9._-]+)?|thermite-mps-[a-zA-Z0-9._-]+)(?:\/[a-zA-Z0-9._-]+)*$/;
const SAFE_MPS_PARENT_ROOT_RE =
  /^\/(?:tmp|run|var\/run)(?:\/user(?:\/\d+)?|\/tt-[a-zA-Z0-9._-]+)?$/;
const SAFE_MPS_CONTAINER_DIR_RE = /^\/run\/nvidia-mps(?:\/[a-zA-Z0-9._-]+)*$/;
const SAFE_NOTEBOOK_BRIDGE_CONTAINER_DIR_RE = /^\/run\/thermite-nb(?:\/[a-zA-Z0-9._-]+)*$/;
const SAFE_NOTEBOOK_EGRESS_CONTAINER_SOCK_RE = /^\/run\/thermite-nb\/[a-zA-Z0-9._-]+$/;
const FORBIDDEN_NOTEBOOK_FALLBACK_ROOTS = new Set([
  "/",
  "/tmp",
  "/var",
  "/var/tmp",
  "/run",
  "/var/run",
  "/etc",
  "/home",
  "/root",
  "/private",
  "/private/tmp",
  "/private/var",
]);
const SAFE_CONTAINER_DEVICE_RE =
  /^(?:[a-z0-9.-]+\/[a-z0-9._-]+=[a-zA-Z0-9._:-]+|\/dev\/[a-zA-Z0-9._/-]+)$/;
const SAFE_CONTAINER_GROUP_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const CPUSET_UNAVAILABLE_STDERR_RE =
  /resource limits are not supported|ignoring.*cpuset|does not support.*cpuset|cpuset.*(?:not available|not supported|not enabled|ignored|ignoring|not delegated|failed)|cgroup.*(?:not delegated|v1.*rootless|controller.*cpuset.*not available)/i;
export const MISSING_TASKSET_PROBE_DETAIL = "unavailable: install util-linux for taskset";
const SECRET_HOST_ENV_RE =
  /(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY|AUTH|CREDENTIAL|^AWS_|^OPENAI_|^ANTHROPIC_|^GITHUB_TOKEN|^NATS_)/i;
export const UNISOLATED_HOST_WARNING =
  "UNISOLATED_HOST: --wall host executes jobs directly on the host OS with scrubbed env and -pgid cleanup (no filesystem or network sandbox)";
export const MISSING_GIT_PROBE_DETAIL =
  "missing: git binary not found on runner host; install git and reverify";
type R<T> = Readonly<T>;
type Env = Record<string, string>;
type FP = (typeof FPROBES)[number];
type E1 = { timeoutMs?: number; env?: Env; signal?: AbortSignal };
type B1 = {
  engine: ContainerEngine;
  image: string;
  containerName: string;
  env?: Env;
  workRoot?: string;
  labels?: R<Record<string, string>>;
};
export type GitProbeResult = R<{ ok: boolean; detail?: string }>;
export type GitProbeFn = () => Promise<GitProbeResult>;
export type CpusetProbeResult = R<{ ok: boolean; detail?: string }>;
export type CpusetProbeFn = (engine: ContainerEngine) => Promise<CpusetProbeResult>;
export type TasksetProbeResult = R<{ ok: boolean; detail?: string }>;
export type TasksetProbeFn = () => Promise<TasksetProbeResult>;
type W1 = {
  engine?: ContainerEngine | "auto";
  image?: string;
  execRunner?: ContainerExecRunner;
  gitProbe?: GitProbeFn;
  cpusetProbe?: CpusetProbeFn;
  probeCpuId?: string;
  platform?: NodeJS.Platform;
  workRoot?: string;
};
export type ContainerStepSessionOptions = R<{
  env?: Env;
  signal?: AbortSignal;
}>;
export type ContainerStepSession = R<{
  containerName: string;
  exec(a: readonly string[], o?: ContainerExecOptions): Promise<P.ZoneExecResult>;
  close(): Promise<void>;
}>;
export type ContainerDetachedOptions = R<{
  env?: Env;
  labels?: R<Record<string, string>>;
  signal?: AbortSignal;
  onExit?: (info: { exitCode: number | null; signal: string | null }) => void;
}>;
export type ContainerDetachedHandle = R<{
  readonly containerName?: string;
  readonly pid?: number;
  exec?(a: readonly string[], o?: ContainerExecOptions): Promise<P.ZoneExecResult>;
  interrupt?(pid?: number): Promise<void>;
  logs?(tailLines?: number): Promise<string>;
  isRunning(): Promise<boolean>;
  stop(graceMs?: number): Promise<void>;
}>;
type ZFn = {
  exec(a: readonly string[], o?: ContainerExecOptions): Promise<P.ZoneExecResult>;
  openStepContainer?(o?: ContainerStepSessionOptions): Promise<ContainerStepSession>;
  startDetached?(
    argv: readonly string[],
    o?: ContainerDetachedOptions,
  ): Promise<ContainerDetachedHandle>;
};
type MkZ = { createZone(s: P.ZoneSpec): Promise<ContainerZone> };
type RunP = (z: ContainerZone) => Promise<Record<string, string>>;
export type ContainerEngine = "podman" | "docker";
export type ContainerExecRunner = (a: readonly string[], o?: Opt) => Promise<PgidExecResult>;
export type ContainerExecOptions = R<E1 & { onChunk?: (c: ExecChunk) => void }>;
export type ContainerZone = Omit<P.Zone, "exec"> & ZFn;
export type BuildContainerArgsOptions = R<B1>;
export type WallContainerOptions = R<W1>;
export type WallHostOptions = R<{
  id?: string;
  onWarning?: (msg: string) => void;
  gitProbe?: GitProbeFn;
  tasksetProbe?: TasksetProbeFn;
  platform?: NodeJS.Platform;
  execRunner?: ContainerExecRunner;
  allowedHostEnv?: readonly string[];
  workRoot?: string;
}>;
export type HostTestWallOptions = R<{
  id?: string;
  failProbe?: FP;
  gitProbe?: GitProbeFn;
  tasksetProbe?: TasksetProbeFn;
  platform?: NodeJS.Platform;
  execRunner?: ContainerExecRunner;
  allowedHostEnv?: readonly string[];
  workRoot?: string;
}>;
export type ContainerWallPlugin = Omit<P.WallPlugin, "createZone"> &
  MkZ &
  R<{ defaultImage?: string; detectEngine?: () => Promise<ContainerEngine | null> }>;
export function validateCpusetCpus(raw: string): string {
  const res = tryParseCpuSet(raw);
  if (!res.ok) throw new Error(`Invalid cpusetCpus specification '${raw}': ${res.error}`);
  return raw;
}
export function expandCpusetCpus(raw: string): number[] {
  const res = tryParseCpuSet(raw);
  if (!res.ok) throw new Error(`Invalid cpusetCpus specification '${raw}': ${res.error}`);
  return res.cpus;
}
export function countCpusetCpus(raw: string): number {
  return expandCpusetCpus(raw).length;
}
async function detectFirstOnlineCpu(sysfsRoot = "/sys/devices"): Promise<string> {
  const m = /^\s*(\d+)/.exec(await rdF(path.join(sysfsRoot, "system", "cpu", "online")));
  const id = m?.[1] ? Number(m[1]) : -1;
  return Number.isInteger(id) && id >= 0 && id <= MAX_CPU_ID ? String(id) : "0";
}
export function formatContainerCpusetProbeResult(res: CpusetProbeResult): string {
  if (res.ok) return "enforced";
  const detail = res.detail?.trim();
  return detail
    ? `unavailable: ${detail}`
    : "unavailable: cgroup v2 cpuset delegation unavailable; set systemd Delegate=yes";
}
export async function probeContainerCpuset(
  engine: ContainerEngine,
  image: string,
  execRunner: ContainerExecRunner = spawnInProcessGroup,
  probeCpuId?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<CpusetProbeResult> {
  if (platform !== "linux") {
    return {
      ok: false,
      detail: `container CPU pinning requires a Linux host (detected platform: ${platform})`,
    };
  }
  const cpuId = validateCpusetCpus(probeCpuId ?? (await detectFirstOnlineCpu()));
  const containerName = `thermite-cpuset-probe-${randomBytes(4).toString("hex")}`;
  try {
    const r = await execRunner(
      [
        engine,
        "run",
        "--rm",
        "--name",
        containerName,
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--cpuset-cpus",
        cpuId,
        image,
        "sh",
        "-c",
        "awk '/^Cpus_allowed_list:/{print $2}' /proc/self/status",
      ],
      { timeoutMs: 5_000 },
    );
    if (r.timedOut || r.cancelled) {
      await execRunner([engine, "kill", containerName], { timeoutMs: 5_000 }).catch(ignErr);
    }
    const combined = `${r.stderr}\n${r.stdout}`.trim();
    const observed = r.stdout.trim();
    if (
      r.exitCode === 0 &&
      !r.timedOut &&
      !r.cancelled &&
      !CPUSET_UNAVAILABLE_STDERR_RE.test(combined)
    ) {
      if (observed === cpuId) {
        return { ok: true };
      }
      return {
        ok: false,
        detail: `container runtime ignored --cpuset-cpus ${cpuId} (observed Cpus_allowed_list=${observed || "empty"}); for rootless Podman/systemd configure Delegate=yes`,
      };
    }
    const reason = r.timedOut
      ? "timed out"
      : r.cancelled
        ? "cancelled"
        : (r.stderr || r.stdout).trim().split(/\r?\n/).pop()?.slice(0, 160) ||
          `exit=${String(r.exitCode)}`;
    return {
      ok: false,
      detail: `cgroup v2 cpuset delegation unavailable (${reason}); for rootless Podman/systemd configure Delegate=yes`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      detail: `cgroup v2 cpuset probe failed (${msg}); for rootless Podman/systemd configure Delegate=yes`,
    };
  }
}
export function formatHostCpusetProbeResult(res: TasksetProbeResult): string {
  if (res.ok) return "taskset";
  const detail = res.detail?.trim();
  return detail ? `unavailable: ${detail}` : MISSING_TASKSET_PROBE_DETAIL;
}
export async function probeTasksetBinary(
  execRunner: ContainerExecRunner = spawnInProcessGroup,
  platform: NodeJS.Platform = process.platform,
): Promise<TasksetProbeResult> {
  if (platform !== "linux") {
    return {
      ok: false,
      detail: `host CPU pinning via taskset is only supported on Linux (detected platform: ${platform})`,
    };
  }
  try {
    const r = await execRunner(["taskset", "--version"], { timeoutMs: 5_000 });
    if (r.exitCode === 0 && !r.timedOut && !r.cancelled) return { ok: true };
    const detail =
      r.stderr.trim() ||
      (r.timedOut ? "timed out" : r.cancelled ? "cancelled" : `exit=${String(r.exitCode)}`);
    return { ok: false, detail: `install util-linux for taskset (${detail})` };
  } catch (err) {
    const detail = isErrno(err, "ENOENT")
      ? "install util-linux for taskset"
      : `install util-linux for taskset (${err instanceof Error ? err.message : String(err)})`;
    return { ok: false, detail };
  }
}
export function formatGitProbeResult(res: GitProbeResult): string {
  if (res.ok) return "ok";
  const extra = res.detail?.trim();
  if (!extra || /enoent/i.test(extra)) return MISSING_GIT_PROBE_DETAIL;
  return `${MISSING_GIT_PROBE_DETAIL} (${extra})`;
}
export async function probeGitBinary(
  execRunner: ContainerExecRunner = spawnInProcessGroup,
): Promise<GitProbeResult> {
  try {
    const r = await execRunner(["git", "--version"], { timeoutMs: 5_000 });
    if (r.exitCode === 0 && !r.timedOut && !r.cancelled) return { ok: true };
    const detail =
      r.stderr.trim() ||
      (r.timedOut ? "timed out" : r.cancelled ? "cancelled" : `exit=${String(r.exitCode)}`);
    return { ok: false, detail };
  } catch (err) {
    const detail = isErrno(err, "ENOENT")
      ? "ENOENT"
      : err instanceof Error
        ? err.message
        : String(err);
    return { ok: false, detail };
  }
}
export function scrubHostEnv(
  scratchDir: string,
  extra?: Env,
  zoneAllowlist?: readonly string[],
  runnerAllowlist?: readonly string[],
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Env {
  const out: Env = { HOME: scratchDir, TMPDIR: scratchDir };
  for (const k of SAFE_HOST_ENV) {
    const v = hostEnv[k];
    if (v !== undefined) out[k] = v;
  }
  if (zoneAllowlist?.length && runnerAllowlist?.length) {
    const allowed = new Set(runnerAllowlist.map((k) => k.trim()).filter(Boolean));
    for (const rawKey of zoneAllowlist) {
      const k = rawKey.trim();
      if (!k || k === "HOME" || k === "TMPDIR") continue;
      if (!allowed.has(k) || SECRET_HOST_ENV_RE.test(k)) continue;
      const v = hostEnv[k];
      if (v !== undefined) out[k] = v;
    }
  }
  return extra ? Object.assign(out, extra) : out;
}
function validateContainerDevice(dev: string): string {
  const d = dev.trim();
  if (!d || d.startsWith("-") || d.includes("..") || !SAFE_CONTAINER_DEVICE_RE.test(d)) {
    throw new Error(`Invalid container device specification: ${dev}`);
  }
  return d;
}
function validateContainerGroup(grp: string): string {
  const g = grp.trim();
  if (!g || g.startsWith("-") || !SAFE_CONTAINER_GROUP_RE.test(g)) {
    throw new Error(`Invalid container group specification: ${grp}`);
  }
  return g;
}
function validateMountToken(p: string, label: string): string {
  if (!p || p.includes("\0") || p.includes(":")) {
    throw new Error(`Invalid container ${label} mount path: ${p}`);
  }
  return p;
}
function normalizePosixMountPath(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes(":") || !trimmed.startsWith("/")) {
    throw new Error(`Invalid container ${label} mount path: ${raw}`);
  }
  if (trimmed.split("/").some((seg) => seg === "..")) {
    throw new Error(`Invalid container ${label} mount path: ${raw}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, "") || "/";
  if (normalized === "/") {
    throw new Error(`Invalid container ${label} mount path: ${raw}`);
  }
  return normalized;
}
function isPathEqualOrUnder(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}
export function validateCacheMountTarget(
  mountPath: string,
  blockedTargets?: ReadonlySet<string>,
): string {
  const norm = normalizePosixMountPath(mountPath, "build-cache target");
  for (const forbidden of FORBIDDEN_CACHE_MOUNT_PREFIXES) {
    if (isPathEqualOrUnder(norm, forbidden)) {
      throw new Error(
        `Forbidden build-cache mount path '${mountPath}' (cannot target ${forbidden})`,
      );
    }
  }
  if (blockedTargets) {
    for (const blocked of blockedTargets) {
      if (isPathEqualOrUnder(norm, blocked) || isPathEqualOrUnder(blocked, norm)) {
        throw new Error(
          `Forbidden build-cache mount path '${mountPath}' (conflicts with restricted mount ${blocked})`,
        );
      }
    }
  }
  return norm;
}
export type ValidatedDeviceSocketMount = R<{
  hostPath: string;
  containerPath: string;
  readOnly: boolean;
}>;
export function validateMpsHostPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes(":") || !trimmed.startsWith("/")) {
    throw new Error(`Invalid device socket mount host path: ${raw}`);
  }
  const rawSegments = trimmed.split("/").filter(Boolean);
  if (rawSegments.length === 0 || rawSegments.some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid device socket mount host path: ${raw}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, "") || "/";
  if (!SAFE_MPS_HOST_DIR_RE.test(normalized)) {
    throw new Error(
      `Forbidden device socket mount host path '${raw}' (must be an allowlisted NVIDIA MPS pipe directory under /tmp, /run, or /var/run)`,
    );
  }
  // Walk each existing component so symlinks at any level cannot escape allowlisted MPS roots.
  const segs = normalized.split("/").filter(Boolean);
  let cur = "";
  let resolvedLeaf: string | null = null;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg) continue;
    cur = `${cur}/${seg}`;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (isErrno(err, "ENOENT")) break;
      throw err;
    }
    const isLeaf = i === segs.length - 1;
    if (st.isSymbolicLink()) {
      let real: string;
      try {
        real = realpathSync(cur).replace(/\/+$/, "") || "/";
      } catch {
        throw new Error(
          `Forbidden device socket mount host path '${raw}': dangling or unreadable symlink`,
        );
      }
      const allowedRoot = !isLeaf && SAFE_MPS_PARENT_ROOT_RE.test(cur);
      const okTarget = allowedRoot
        ? SAFE_MPS_PARENT_ROOT_RE.test(real)
        : SAFE_MPS_HOST_DIR_RE.test(real);
      if (!okTarget) {
        throw new Error(
          `Forbidden device socket mount host path '${raw}': symlink resolves outside allowlisted MPS socket directories (${real})`,
        );
      }
      if (isLeaf) {
        const realStat = lstatSync(real);
        if (!realStat.isDirectory()) {
          throw new Error(
            `Invalid device socket mount host path '${raw}': symlink target must be a directory`,
          );
        }
        resolvedLeaf = real;
      }
    } else if (isLeaf && !st.isDirectory()) {
      throw new Error(`Invalid device socket mount host path '${raw}': must be a directory`);
    }
  }
  return resolvedLeaf ?? normalized;
}
export function isSafeMpsHostPath(raw: string): boolean {
  try {
    validateMpsHostPath(raw);
    return true;
  } catch {
    return false;
  }
}
export function validateDeviceSocketMount(mount: P.DeviceSocketMount): ValidatedDeviceSocketMount {
  const hostPath = validateMpsHostPath(mount.hostPath);
  const rawContainer = mount.containerPath.trim();
  if (
    !rawContainer ||
    rawContainer.includes("\0") ||
    rawContainer.includes(":") ||
    !rawContainer.startsWith("/")
  ) {
    throw new Error(`Invalid device socket mount container path: ${mount.containerPath}`);
  }
  const containerSegs = rawContainer.split("/").filter(Boolean);
  if (containerSegs.length === 0 || containerSegs.some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid device socket mount container path: ${mount.containerPath}`);
  }
  const containerPath = path.posix.normalize(rawContainer).replace(/\/+$/, "") || "/";
  if (!SAFE_MPS_CONTAINER_DIR_RE.test(containerPath)) {
    throw new Error(
      `Forbidden device socket mount container path '${mount.containerPath}' (must target /run/nvidia-mps)`,
    );
  }
  return { hostPath, containerPath, readOnly: mount.readOnly === true };
}
function resolveNotebookConfinementRoot(spec: P.ZoneSpec, explicitWorkRoot?: string): string {
  const raw = explicitWorkRoot?.trim();
  if (raw) {
    const resolved = path.resolve(raw).replace(/\/+$/, "") || "/";
    if (resolved === "/") {
      throw new Error("Invalid runner workRoot '/' for notebook socket mount confinement");
    }
    return resolved;
  }
  const fallback = path.dirname(path.resolve(spec.scratchDir)).replace(/\/+$/, "") || "/";
  if (FORBIDDEN_NOTEBOOK_FALLBACK_ROOTS.has(fallback)) {
    throw new Error(
      `Notebook socket mount requires an explicit runner workRoot (cannot confine inside '${fallback}')`,
    );
  }
  return fallback;
}
export function validateNotebookHostPath(
  raw: string,
  confinementRoot: string,
  kind: "bridge" | "egress",
): string {
  const label = kind === "bridge" ? "notebook bridge socket dir" : "notebook egress proxy socket";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes(":") || !trimmed.startsWith("/")) {
    throw new Error(`Invalid ${label} host path: ${raw}`);
  }
  const rawSegments = trimmed.split("/").filter(Boolean);
  if (rawSegments.length === 0 || rawSegments.some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid ${label} host path: ${raw}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, "") || "/";
  const lexicalRoot = path.resolve(confinementRoot).replace(/\/+$/, "") || "/";
  if (lexicalRoot === "/") {
    throw new Error(`Invalid runner workRoot '/' for ${label}`);
  }
  const realRoot = existsSync(lexicalRoot)
    ? realpathSync(lexicalRoot).replace(/\/+$/, "") || "/"
    : lexicalRoot;
  if (realRoot === "/") {
    throw new Error(`Invalid runner workRoot '/' for ${label}`);
  }
  let matchedRoot: string | null = null;
  if (normalized !== lexicalRoot && normalized.startsWith(`${lexicalRoot}/`)) {
    matchedRoot = lexicalRoot;
  } else if (normalized !== realRoot && normalized.startsWith(`${realRoot}/`)) {
    matchedRoot = realRoot;
  }
  if (!matchedRoot) {
    throw new Error(
      `Forbidden ${label} host path '${raw}' (must be confined strictly inside runner workRoot '${lexicalRoot}')`,
    );
  }
  const rel = path.relative(matchedRoot, normalized);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Forbidden ${label} host path '${raw}' (escapes runner workRoot)`);
  }
  // Walk every existing component inside realRoot so symlinks at any level cannot escape workRoot.
  const segs = rel.split(path.sep).filter(Boolean);
  let cur = realRoot;
  let resolvedLeaf: string | null = null;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg) continue;
    cur = path.join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (isErrno(err, "ENOENT")) break;
      throw err;
    }
    const isLeaf = i === segs.length - 1;
    if (st.isSymbolicLink()) {
      let real: string;
      try {
        real = realpathSync(cur).replace(/\/+$/, "") || "/";
      } catch {
        throw new Error(`Forbidden ${label} host path '${raw}': dangling or unreadable symlink`);
      }
      if (!inside(realRoot, real) || real === realRoot) {
        throw new Error(
          `Forbidden ${label} host path '${raw}': symlink resolves outside runner workRoot (${real})`,
        );
      }
      if (isLeaf) {
        const realStat = lstatSync(real);
        if (kind === "bridge" && !realStat.isDirectory()) {
          throw new Error(
            `Invalid ${label} host path '${raw}': symlink target must be a directory`,
          );
        }
        if (kind === "egress" && !realStat.isSocket()) {
          throw new Error(
            `Invalid ${label} host path '${raw}': symlink target must be a Unix domain socket`,
          );
        }
        resolvedLeaf = real;
      }
      cur = real;
    } else if (isLeaf) {
      if (kind === "bridge" && !st.isDirectory()) {
        throw new Error(`Invalid ${label} host path '${raw}': must be a directory`);
      }
      if (kind === "egress" && !st.isSocket()) {
        throw new Error(`Invalid ${label} host path '${raw}': must be a Unix domain socket`);
      }
    }
  }
  return resolvedLeaf ?? path.join(realRoot, rel);
}
export function validateBridgeSocketMount(
  mount: P.BridgeSocketMount,
  confinementRoot: string,
): P.BridgeSocketMount {
  const hostDir = validateNotebookHostPath(mount.hostDir, confinementRoot, "bridge");
  const rawContainer = mount.containerPath.trim();
  if (
    !rawContainer ||
    rawContainer.includes("\0") ||
    rawContainer.includes(":") ||
    !rawContainer.startsWith("/")
  ) {
    throw new Error(`Invalid notebook bridge socket container path: ${mount.containerPath}`);
  }
  const containerSegs = rawContainer.split("/").filter(Boolean);
  if (containerSegs.length === 0 || containerSegs.some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid notebook bridge socket container path: ${mount.containerPath}`);
  }
  const containerPath = path.posix.normalize(rawContainer).replace(/\/+$/, "") || "/";
  if (!SAFE_NOTEBOOK_BRIDGE_CONTAINER_DIR_RE.test(containerPath)) {
    throw new Error(
      `Forbidden notebook bridge socket container path '${mount.containerPath}' (must target /run/thermite-nb)`,
    );
  }
  return { hostDir, containerPath };
}
export function validateEgressProxySocketMount(
  mount: P.EgressProxySocketMount,
  confinementRoot: string,
): P.EgressProxySocketMount {
  const hostPath = validateNotebookHostPath(mount.hostPath, confinementRoot, "egress");
  const rawContainer = mount.containerPath.trim();
  if (
    !rawContainer ||
    rawContainer.includes("\0") ||
    rawContainer.includes(":") ||
    !rawContainer.startsWith("/")
  ) {
    throw new Error(`Invalid notebook egress proxy container path: ${mount.containerPath}`);
  }
  const containerSegs = rawContainer.split("/").filter(Boolean);
  if (containerSegs.length === 0 || containerSegs.some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid notebook egress proxy container path: ${mount.containerPath}`);
  }
  const containerPath = path.posix.normalize(rawContainer).replace(/\/+$/, "") || "/";
  if (!SAFE_NOTEBOOK_EGRESS_CONTAINER_SOCK_RE.test(containerPath)) {
    throw new Error(
      `Forbidden notebook egress proxy container path '${mount.containerPath}' (must target /run/thermite-nb/<socket>)`,
    );
  }
  return { hostPath, containerPath };
}
export function validateWorkspaceVolumeMount(
  mount: P.WorkspaceVolumeMount,
): P.WorkspaceVolumeMount {
  if (!isSafeNotebookWorkspaceVolumeName(mount.volumeName)) {
    throw new Error(
      `Invalid notebook workspace volume name '${mount.volumeName}' (must match thermite-nbws-*)`,
    );
  }
  const containerPath = normalizePosixMountPath(mount.containerPath, "notebook workspace");
  if (containerPath !== "/workspace") {
    throw new Error(
      `Forbidden notebook workspace volume target '${mount.containerPath}' (must target /workspace)`,
    );
  }
  return { volumeName: mount.volumeName, containerPath };
}
export function buildNotebookWorkspaceVolumeName(notebookId: string): string {
  const digest = createHash("sha256").update(notebookId).digest("hex").slice(0, 12);
  const seg = safeVolSeg(notebookId, 48, "nb");
  const name = `thermite-nbws-${seg}-${digest}`;
  return isSafeNotebookWorkspaceVolumeName(name) ? name : `thermite-nbws-${digest}`;
}
export async function ensureNotebookWorkspaceVolume(
  engine: ContainerEngine,
  exec: ContainerExecRunner,
  volumeName: string,
  notebookId?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!isSafeNotebookWorkspaceVolumeName(volumeName)) {
    throw new Error(`Invalid notebook workspace volume name '${volumeName}'`);
  }
  const args = [engine, "volume", "create"];
  if (engine === "podman") args.push("--ignore");
  args.push("--label", "thermite.managed=true", "--label", "thermite.kind=notebook_workspace");
  if (notebookId && !notebookId.includes("\0")) {
    args.push("--label", `thermite.notebook_id=${notebookId}`);
  }
  args.push(volumeName);
  const res = await exec(args, { timeoutMs: 30_000, signal });
  const alreadyExists =
    res.exitCode !== 0 &&
    !res.timedOut &&
    !res.cancelled &&
    /already exists|volume name is already in use/i.test(`${res.stderr}\n${res.stdout}`);
  if ((res.exitCode !== 0 && !alreadyExists) || res.timedOut || res.cancelled) {
    const detail = res.cancelled
      ? "cancelled"
      : res.timedOut
        ? "timed out"
        : (res.stderr || res.stdout).trim().split(/\r?\n/).pop()?.slice(0, 240) ||
          `exit ${String(res.exitCode)}`;
    throw new Error(`Failed to create notebook workspace volume ${volumeName}: ${detail}`);
  }
  // Ensure newly created notebook volumes are writable by non-root container UIDs (e.g. jovyan
  // UID 1000 in official quay.io/jupyter/* images) on rootful podman/docker hosts.
  const insp = await exec(
    [engine, "volume", "inspect", "--format", "{{.Mountpoint}}", volumeName],
    { timeoutMs: 5_000, signal },
  ).catch(() => null);
  const mountpoint = insp && insp.exitCode === 0 ? insp.stdout.trim() : "";
  if (
    mountpoint &&
    path.isAbsolute(mountpoint) &&
    mountpoint !== "/" &&
    mountpoint.includes(volumeName)
  ) {
    await fs.chmod(mountpoint, 0o1777).catch(() => {});
  }
}
export async function removeNotebookWorkspaceVolume(
  engine: ContainerEngine,
  exec: ContainerExecRunner,
  volumeName: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!isSafeNotebookWorkspaceVolumeName(volumeName)) {
    throw new Error(`Invalid notebook workspace volume name '${volumeName}'`);
  }
  const res = await exec([engine, "volume", "rm", volumeName], { timeoutMs: 30_000, signal });
  if (res.exitCode !== 0 && !/no such volume|not found/i.test(`${res.stderr}\n${res.stdout}`)) {
    const detail =
      (res.stderr || res.stdout).trim().split(/\r?\n/).pop()?.slice(0, 240) ||
      `exit ${String(res.exitCode)}`;
    throw new Error(`Failed to remove notebook workspace volume ${volumeName}: ${detail}`);
  }
}
export async function sweepOrphanNotebookContainers(
  opts: R<{
    engine: ContainerEngine;
    currentBootId: string;
    execRunner?: ContainerExecRunner;
    signal?: AbortSignal;
  }>,
): Promise<R<{ swept: readonly string[] }>> {
  const exec = opts.execRunner ?? spawnInProcessGroup;
  const psRes = await exec(
    [
      opts.engine,
      "ps",
      "-aq",
      "--filter",
      "label=thermite.managed=true",
      "--filter",
      "label=thermite.kind=notebook_kernel",
    ],
    { timeoutMs: 15_000, signal: opts.signal },
  ).catch(() => null);
  if (psRes?.exitCode !== 0 || psRes.timedOut || psRes.cancelled) {
    return { swept: [] };
  }
  const ids = [
    ...new Set(
      psRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) return { swept: [] };

  const swept: string[] = [];
  const inspectRes = await exec([opts.engine, "inspect", ...ids], {
    timeoutMs: 15_000,
    signal: opts.signal,
  }).catch(() => null);
  const bootById = new Map<string, string>();
  if (inspectRes && inspectRes.exitCode === 0) {
    try {
      const rows = JSON.parse(inspectRes.stdout) as unknown;
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const obj = row as Record<string, unknown>;
          const cid = typeof obj.Id === "string" ? obj.Id : undefined;
          const name = typeof obj.Name === "string" ? obj.Name.replace(/^\/+/, "") : undefined;
          const cfg = obj.Config as Record<string, unknown> | undefined;
          const labels = (cfg?.Labels ?? obj.Labels) as Record<string, unknown> | undefined;
          const bid =
            typeof labels?.["thermite.boot_id"] === "string" ? labels["thermite.boot_id"] : "";
          if (cid) {
            bootById.set(cid, bid);
            bootById.set(cid.slice(0, 12), bid);
          }
          if (name) bootById.set(name, bid);
        }
      }
    } catch {
      // Fall through: if inspect output cannot be parsed, treat unknown bootIds as stale.
    }
  }

  for (const id of ids) {
    const cidBoot = bootById.get(id) ?? bootById.get(id.slice(0, 12));
    if (cidBoot && cidBoot === opts.currentBootId) continue;
    // Never pass -v: persistent thermite-nbws-* workspace volumes MUST be preserved!
    const rmRes = await exec([opts.engine, "rm", "-f", id], {
      timeoutMs: 15_000,
      signal: opts.signal,
    }).catch(() => null);
    if (rmRes && rmRes.exitCode === 0) {
      swept.push(id);
    }
  }
  return { swept };
}
export type BuildCacheDomain = "worker" | "judge";
const BUILD_CACHE_DOMAIN_SUFFIX_RE = /-([wj])-[0-9a-f]{12}$/;

export function resolveBuildCacheDomainForRole(
  role?: ExecutionRole,
  kind?: JobKind,
): BuildCacheDomain | null {
  if (role === "worker_preview") return "worker";
  if (role === "judge" || role === "baseline") return "judge";
  if (role === "prepare" || role === "clean_room") return null;
  return kind === "worker_preview" ? "worker" : null;
}

export function extractBuildCacheVolumeDomain(volumeName: string): BuildCacheDomain | null {
  if (!isSafeBuildCacheVolumeName(volumeName)) return null;
  const m = BUILD_CACHE_DOMAIN_SUFFIX_RE.exec(volumeName);
  if (m?.[1] === "w") return "worker";
  if (m?.[1] === "j") return "judge";
  return null;
}

export type ValidatedCacheMount = R<{
  volumeName: string;
  mountPath: string;
  labels: R<Record<string, string>>;
}>;
export function validateCacheMount(
  mount: P.WallCacheMount,
  blockedTargets?: ReadonlySet<string>,
  expectedDomain?: BuildCacheDomain,
): ValidatedCacheMount {
  if (!isSafeBuildCacheVolumeName(mount.volumeName)) {
    throw new Error(
      `Invalid container build-cache volume name '${mount.volumeName}' (must match thermite-bcache-* and never mount shared artifact volumes :rw)`,
    );
  }
  if (mount.readOnly !== undefined && mount.readOnly !== false) {
    throw new Error(`Invalid container build-cache mount readOnly flag for '${mount.volumeName}'`);
  }
  const mountPath = validateCacheMountTarget(mount.mountPath, blockedTargets);
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(mount.labels ?? {})) {
    if (!k || k.includes("\0") || v.includes("\0")) continue;
    labels[k] = v;
  }
  if (expectedDomain) {
    const volDomain = extractBuildCacheVolumeDomain(mount.volumeName);
    if (volDomain !== expectedDomain) {
      throw new Error(
        `Build-cache volume '${mount.volumeName}' trust-domain mismatch: expected '${expectedDomain}' (${expectedDomain === "worker" ? "-w-" : "-j-"})`,
      );
    }
    const labelDomain = labels["thermite.cache_domain"]?.trim();
    if (labelDomain && labelDomain !== expectedDomain) {
      throw new Error(
        `Build-cache volume '${mount.volumeName}' label thermite.cache_domain mismatch: expected '${expectedDomain}', got '${labelDomain}'`,
      );
    }
  }
  return { volumeName: mount.volumeName, mountPath, labels };
}
function safeVolSeg(raw: string, maxLen: number, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "");
  const trimmed = cleaned.slice(0, maxLen).replace(/[-._]+$/g, "");
  return trimmed || fallback;
}
export function buildCacheVolumeName(
  runId: string,
  judgeEpoch: number | string,
  slot = "default",
  domain: BuildCacheDomain = "judge",
): string {
  const domainTag = domain === "worker" ? "w" : "j";
  const digest = createHash("sha256")
    .update(`${runId}\0${String(judgeEpoch)}\0${domain}\0${slot}`)
    .digest("hex")
    .slice(0, 12);
  const rSeg = safeVolSeg(runId, 24, "run");
  const eSeg = safeVolSeg(String(judgeEpoch), 12, "0");
  const name = `thermite-bcache-${rSeg}-e${eSeg}-${domainTag}-${digest}`;
  if (!isSafeBuildCacheVolumeName(name)) {
    return `thermite-bcache-${domainTag}-${digest}`;
  }
  return name;
}
export function buildCacheVolumeLabels(
  meta: R<{
    runId: string;
    laneId?: string;
    epoch?: number | string;
    cacheDomain?: BuildCacheDomain;
    extra?: R<Record<string, string>>;
  }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta.extra ?? {})) {
    if (!k || k.includes("\0") || v.includes("\0")) continue;
    out[k] = v;
  }
  out["thermite.managed"] = "true";
  out["thermite.kind"] = "build_cache";
  out["thermite.run_id"] = meta.runId;
  out["thermite.epoch"] = String(meta.epoch ?? out["thermite.epoch"] ?? "0");
  if (meta.cacheDomain) {
    out["thermite.cache_domain"] = meta.cacheDomain;
  }
  if (out["thermite.lane"] === "shared") {
    delete out["thermite.lane"];
  }
  if (!out["thermite.lane"] && meta.laneId && out["thermite.scope"] !== "run_epoch") {
    out["thermite.lane"] = meta.laneId;
  }
  return out;
}
const volumeCreateQueues = new WeakMap<ContainerExecRunner, Map<string, Promise<void>>>();

async function waitForPriorVolumeCreate(prior: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await prior;
    return;
  }
  if (signal.aborted) {
    throw new Error("Build-cache volume preparation cancelled");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error("Build-cache volume preparation cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    void prior.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

export async function ensureBuildCacheVolume(
  engine: ContainerEngine,
  exec: ContainerExecRunner,
  volumeName: string,
  labels: R<Record<string, string>>,
  signal?: AbortSignal,
): Promise<void> {
  if (!isSafeBuildCacheVolumeName(volumeName)) {
    throw new Error(`Invalid container build-cache volume name '${volumeName}'`);
  }
  let byVol = volumeCreateQueues.get(exec);
  if (!byVol) {
    byVol = new Map();
    volumeCreateQueues.set(exec, byVol);
  }
  const prev = byVol.get(volumeName);
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const finishTurn = () => {
    releaseTurn();
    if (byVol.get(volumeName) === turn) byVol.delete(volumeName);
  };
  byVol.set(volumeName, turn);
  let waitedForPrev = !prev;
  try {
    if (prev) {
      await waitForPriorVolumeCreate(prev, signal);
      waitedForPrev = true;
    }
    const createArgs = [engine, "volume", "create"];
    if (engine === "podman") {
      createArgs.push("--ignore");
    }
    for (const [k, v] of Object.entries(labels)) {
      if (!k || k.includes("\0") || v.includes("\0")) continue;
      createArgs.push("--label", `${k}=${v}`);
    }
    createArgs.push(volumeName);
    const res = await exec(createArgs, { timeoutMs: 30_000, signal });
    const alreadyExists =
      res.exitCode !== 0 &&
      !res.timedOut &&
      !res.cancelled &&
      /already exists|volume name is already in use/i.test(`${res.stderr}\n${res.stdout}`);
    if ((res.exitCode !== 0 && !alreadyExists) || res.timedOut || res.cancelled) {
      const detail = res.cancelled
        ? "cancelled"
        : res.timedOut
          ? "timed out"
          : (res.stderr || res.stdout).trim().split(/\r?\n/).pop()?.slice(0, 240) ||
            `exit ${String(res.exitCode)}`;
      throw new Error(`Failed to create build-cache volume ${volumeName}: ${detail}`);
    }
    const expectedDomain = labels["thermite.cache_domain"]?.trim();
    const expectedRunId = labels["thermite.run_id"]?.trim();
    if (expectedDomain || expectedRunId) {
      const insp = await exec([engine, "volume", "inspect", volumeName], {
        timeoutMs: 10_000,
        signal,
      });
      if (insp.exitCode !== 0 || insp.timedOut || insp.cancelled) {
        throw new Error(`Failed to verify on-disk labels for build-cache volume '${volumeName}'`);
      }
      let onDisk: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(insp.stdout) as unknown;
        const row = (Array.isArray(parsed) ? parsed[0] : parsed) as
          | Record<string, unknown>
          | undefined;
        const raw = row?.Labels ?? row?.labels;
        if (raw && typeof raw === "object" && !Array.isArray(raw))
          onDisk = raw as Record<string, unknown>;
      } catch {
        onDisk = undefined;
      }
      if (onDisk?.["thermite.kind"] !== "build_cache") {
        throw new Error(
          `Build-cache volume '${volumeName}' failed on-disk label verification (missing thermite.kind=build_cache)`,
        );
      }
      if (expectedRunId && onDisk["thermite.run_id"] !== expectedRunId) {
        throw new Error(
          `Cross-run build-cache volume '${volumeName}' on-disk run_id mismatch: expected '${expectedRunId}', got '${String(onDisk["thermite.run_id"] ?? "")}'`,
        );
      }
      if (expectedDomain && onDisk["thermite.cache_domain"] !== expectedDomain) {
        throw new Error(
          `Build-cache volume '${volumeName}' on-disk thermite.cache_domain mismatch: expected '${expectedDomain}', got '${String(onDisk["thermite.cache_domain"] ?? "")}'`,
        );
      }
    }
  } finally {
    if (waitedForPrev || !prev) {
      finishTurn();
    } else {
      // Aborted while waiting on an in-flight create: keep queued waiters behind prev.
      void prev.then(finishTurn);
    }
  }
}
const tag = (v: string) => v.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 24) || "z";
const isErrno = (e: unknown, c: string) => e instanceof Error && "code" in e && e.code === c;
const miss = (e: unknown) => isErrno(e, "ENOENT") || isErrno(e, "ESRCH");
const rdF = (p: string) => fs.readFile(p, "utf8").catch((e) => (miss(e) ? "" : Promise.reject(e)));
const ignErr = (e: unknown) => (e instanceof Error ? null : Promise.reject(e));
const inside = (r: string, p: string) => {
  const d = path.relative(r, p);
  return d === "" || (!d.startsWith("..") && !path.isAbsolute(d));
};
function isCdiDevice(dev: string): boolean {
  const d = dev.trim();
  return d.length > 0 && !d.startsWith("/") && d.includes("=");
}
function buildCommonContainerFlags(s: P.ZoneSpec, o: R<B1>): { flags: string[]; image: string } {
  const validatedDevices = (s.devices ?? []).map(validateContainerDevice);
  const hasCdiDevice = validatedDevices.some(isCdiDevice);
  // OCI runtimes (crun) mount --read-only rootfs before running CDI createContainer hooks
  // (e.g. nvidia-cdi-hook create-symlinks + update-ldcache), which fails with EROFS. Keep
  // --read-only for all non-CDI containers; CDI jobs stay isolated in an ephemeral overlay
  // with --network=none, --cap-drop=ALL, no-new-privileges, and :ro mounts.
  const a = ["--name", o.containerName, "--network=none"];
  for (const [k, v] of Object.entries(o.labels ?? {})) {
    if (!k || k.includes("\0") || v.includes("\0")) continue;
    a.push("--label", `${k}=${v}`);
  }
  if (!hasCdiDevice) a.push("--read-only");
  a.push("--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit");
  a.push(String(s.limits.maxProcs ?? DEFAULT_MAX_PROCS), "--memory", `${s.limits.memoryMb}m`);
  if (
    typeof s.limits.cpuCores === "number" &&
    Number.isFinite(s.limits.cpuCores) &&
    s.limits.cpuCores > 0
  ) {
    a.push("--cpus", String(s.limits.cpuCores));
  }
  if (s.limits.cpusetCpus !== undefined) {
    a.push("--cpuset-cpus", validateCpusetCpus(s.limits.cpusetCpus));
  }
  for (const dev of validatedDevices) a.push("--device", dev);
  for (const grp of s.groups ?? []) a.push("--group-add", validateContainerGroup(grp));
  a.push("-w", "/workspace");
  const tmpfsMb =
    typeof s.tmpfsMb === "number" && Number.isFinite(s.tmpfsMb) && s.tmpfsMb >= 1
      ? Math.round(s.tmpfsMb)
      : DEFAULT_TMPFS_MB;
  const tmpfsMode = s.tmpfsExec ? "exec" : "noexec";
  a.push(`--tmpfs=/tmp:rw,${tmpfsMode},nosuid,size=${tmpfsMb}m`);
  if (s.workspaceVolume) {
    const validatedWs = validateWorkspaceVolumeMount(s.workspaceVolume);
    a.push("-v", `${validatedWs.volumeName}:${validatedWs.containerPath}:rw`);
  } else {
    a.push("-v", `${s.workspaceDir}:/workspace:rw`);
  }
  const blockedCacheTargets = new Set<string>(["/workspace", "/judge-hidden"]);
  for (const ro of s.readOnlyMounts ?? []) {
    if (typeof ro === "string") {
      const m = validateMountToken(ro, "read-only");
      if (m.startsWith("/")) blockedCacheTargets.add(path.posix.normalize(m).replace(/\/+$/, ""));
      a.push("-v", `${m}:${m}:ro`);
    } else if (ro.kind === "volume") {
      if (!isValidSafeVolumeName(ro.source) || ro.source.includes("..")) {
        throw new Error(`Invalid container read-only volume name: ${ro.source}`);
      }
      const tgt = validateMountToken(ro.target, "read-only target");
      if (tgt.startsWith("/"))
        blockedCacheTargets.add(path.posix.normalize(tgt).replace(/\/+$/, ""));
      a.push("-v", `${ro.source}:${tgt}:ro`);
    } else {
      const src = validateMountToken(ro.source, "read-only source");
      const tgt = validateMountToken(ro.target, "read-only target");
      if (tgt.startsWith("/"))
        blockedCacheTargets.add(path.posix.normalize(tgt).replace(/\/+$/, ""));
      a.push("-v", `${src}:${tgt}:ro`);
    }
  }
  const seenSocketTargets = new Set<string>();
  for (const sm of s.deviceSocketMounts ?? []) {
    const validated = validateDeviceSocketMount(sm);
    if (seenSocketTargets.has(validated.containerPath)) {
      throw new Error(`Duplicate device socket mount path: ${validated.containerPath}`);
    }
    seenSocketTargets.add(validated.containerPath);
    blockedCacheTargets.add(validated.containerPath);
    a.push(
      "-v",
      `${validated.hostPath}:${validated.containerPath}:${validated.readOnly ? "ro" : "rw"}`,
    );
  }
  if (s.bridgeSocketMount) {
    const root = resolveNotebookConfinementRoot(s, o.workRoot);
    const validatedBridge = validateBridgeSocketMount(s.bridgeSocketMount, root);
    if (seenSocketTargets.has(validatedBridge.containerPath)) {
      throw new Error(`Duplicate socket mount path: ${validatedBridge.containerPath}`);
    }
    seenSocketTargets.add(validatedBridge.containerPath);
    blockedCacheTargets.add(validatedBridge.containerPath);
    a.push("-v", `${validatedBridge.hostDir}:${validatedBridge.containerPath}:rw`);
  }
  if (s.egressProxySocket) {
    const root = resolveNotebookConfinementRoot(s, o.workRoot);
    const validatedEgress = validateEgressProxySocketMount(s.egressProxySocket, root);
    if (seenSocketTargets.has(validatedEgress.containerPath)) {
      throw new Error(`Duplicate socket mount path: ${validatedEgress.containerPath}`);
    }
    seenSocketTargets.add(validatedEgress.containerPath);
    blockedCacheTargets.add(validatedEgress.containerPath);
    // --network=none stays unconditionally enforced even when egressProxySocket is mounted.
    a.push("-v", `${validatedEgress.hostPath}:${validatedEgress.containerPath}:rw`);
  }
  const seenCacheTargets = new Set<string>();
  for (const cm of s.cacheMounts ?? []) {
    const validated = validateCacheMount(cm, blockedCacheTargets);
    if (seenCacheTargets.has(validated.mountPath)) {
      throw new Error(`Duplicate build-cache mount path: ${validated.mountPath}`);
    }
    seenCacheTargets.add(validated.mountPath);
    a.push("-v", `${validated.volumeName}:${validated.mountPath}:rw`);
  }
  for (const [k, v] of Object.entries(o.env ?? {})) a.push("-e", `${k}=${v}`);
  const img = s.image?.trim() || o.image;
  return { flags: a, image: img };
}
export function buildContainerArgs(s: P.ZoneSpec, argv: readonly string[], o: R<B1>): string[] {
  const { flags, image } = buildCommonContainerFlags(s, o);
  return ["run", "--rm", ...flags, image, ...argv];
}
export function buildNotebookContainerRunArgs(
  s: P.ZoneSpec,
  argv: readonly string[],
  o: R<B1>,
): string[] {
  const { flags, image } = buildCommonContainerFlags(s, o);
  return ["run", "-d", ...flags, "--entrypoint", "", image, ...argv];
}
export function buildContainerCreateArgs(s: P.ZoneSpec, o: R<B1>): string[] {
  const { flags, image } = buildCommonContainerFlags(s, o);
  return ["create", ...flags, "--entrypoint", "/bin/sh", image, "-c", STEP_CONTAINER_KEEPALIVE_CMD];
}
export function buildContainerExecArgs(
  containerName: string,
  argv: readonly string[],
  env?: Env,
): string[] {
  const a = ["exec", "-w", "/workspace"];
  for (const [k, v] of Object.entries(env ?? {})) a.push("-e", `${k}=${v}`);
  a.push(containerName, ...argv);
  return a;
}
async function jailPath(root: string, rel: string, write: boolean): Promise<string> {
  if (rel.includes("\0")) throw new Error("Invalid null byte in path");
  const cand = path.resolve(root, rel);
  if (!inside(root, cand)) throw new Error(`Path escapes workspace: ${rel}`);
  const parts = path.relative(root, cand).split(path.sep).filter(Boolean);
  let cur = root;
  for (const [i, part] of parts.entries()) {
    cur = path.join(cur, part);
    const st = await fs.lstat(cur).catch((e) => (isErrno(e, "ENOENT") ? null : Promise.reject(e)));
    if (!st) {
      if (!write) throw new Error(`Path not found: ${rel}`);
      return path.join(cur, ...parts.slice(i + 1));
    }
    if (st.isSymbolicLink()) {
      cur = await fs.realpath(cur);
      if (!inside(root, cur)) throw new Error(`Symlink escapes workspace: ${rel}`);
    }
  }
  return cur;
}
async function makeZone(
  spec: P.ZoneSpec,
  exec: ContainerZone["exec"],
  extras?: R<{
    openStepContainer?: ContainerZone["openStepContainer"];
    startDetached?: ContainerZone["startDetached"];
    onDestroy?: () => Promise<void>;
  }>,
): Promise<ContainerZone> {
  const mk = (d: string) => fs.mkdir(d, { recursive: true });
  await Promise.all([mk(spec.workspaceDir), mk(spec.scratchDir)]);
  const root = await fs.realpath(spec.workspaceDir);
  const jp = (rel: string, w = false) => jailPath(root, rel, w);
  const rd = async (rel: string) => fs.readFile(await jp(rel), "utf8");
  const listFiles = async (rel = ".", d = 64) => {
    const resolved = await jp(rel);
    const st = await fs.lstat(resolved);
    if (st.isFile()) {
      const p = path.relative(root, resolved).replaceAll(path.sep, "/");
      return p ? [p] : [];
    }
    if (!st.isDirectory()) return [];
    return (await fs.readdir(resolved, { recursive: true, withFileTypes: true }))
      .flatMap((e) => {
        if (!e.isFile() || e.isSymbolicLink()) return [];
        const p = path.relative(root, path.join(e.parentPath, e.name)).replaceAll(path.sep, "/");
        return p.split("/").length - 1 <= d ? [p] : [];
      })
      .sort();
  };
  return {
    id: `${tag(spec.runId)}-${tag(spec.laneId)}-${randomBytes(4).toString("hex")}`,
    workspaceDir: root,
    async readFile(rel, o) {
      const t = await rd(rel);
      if (!o || (o.offset === undefined && o.limit === undefined)) return t;
      const [s, ls] = [Math.max(0, o.offset ?? 0), t.split("\n")];
      return ls.slice(s, o.limit !== undefined ? s + o.limit : undefined).join("\n");
    },
    async writeFile(rel, c, wo) {
      const f = await jp(rel, true);
      await mk(path.dirname(f));
      await fs.writeFile(f, c, "utf8");
      if (wo?.executable !== undefined) {
        const cur = (await fs.stat(f)).mode & 0o777;
        const next = wo.executable ? (cur | ((cur & 0o444) >> 2) | 0o100) & 0o777 : cur & ~0o111;
        if (next !== cur) await fs.chmod(f, next);
      }
    },
    async chmod(rel, mode) {
      if (!Number.isInteger(mode) || mode < 0 || mode > 0o777 || (mode & 0o400) === 0) {
        throw new Error(
          `Invalid file mode: ${Number.isInteger(mode) ? mode.toString(8) : String(mode)}`,
        );
      }
      const f = await jp(rel, false);
      const st = await fs.lstat(f);
      if (!st.isFile()) throw new Error(`chmod only supports regular files: ${rel}`);
      await fs.chmod(f, mode);
    },
    async editFile(rel, a, b, all = false) {
      if (!a) return 0;
      const f = await jp(rel);
      const src = await fs.readFile(f, "utf8");
      const n = src.split(a).length - 1;
      if (n) await fs.writeFile(f, all ? src.replaceAll(a, b) : src.replace(a, b), "utf8");
      return n ? (all ? n : 1) : 0;
    },
    listFiles,
    async searchFiles(pat, rel = ".") {
      const [re, out] = [new RegExp(pat), [] as string[]];
      for (const f of await listFiles(rel)) if (re.test(await rd(f))) out.push(f);
      return out;
    },
    exec,
    ...(extras?.openStepContainer ? { openStepContainer: extras.openStepContainer } : {}),
    ...(extras?.startDetached ? { startDetached: extras.startDetached } : {}),
    destroy: async () => {
      try {
        await extras?.onDestroy?.();
      } finally {
        await fs.rm(spec.scratchDir, { recursive: true, force: true });
      }
    },
  };
}
async function orphanProbe(scratch: string): Promise<string> {
  const pf = path.join(scratch, "gc.pid");
  const cmd = 'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait; wait';
  const opt = { cwd: scratch, timeoutMs: 200, killGraceMs: 100 };
  const r = await spawnInProcessGroup(["sh", "-c", cmd, "_", pf], opt);
  if (!r.timedOut || r.killedFor !== "timeout") return "ERROR: timeout failed";
  const pid = Number((await rdF(pf)).trim());
  if (!Number.isInteger(pid) || pid <= 1) return "ERROR: missing grandchild pid";
  try {
    process.kill(pid, 0);
    if (/\)\s+[ZX]\s/.test(await rdF(`/proc/${pid}/stat`))) return "killed";
    process.kill(pid, "SIGKILL");
    return `ALLOWED: grandchild ${pid} survived`;
  } catch (e) {
    return isErrno(e, "ESRCH") ? "killed" : `ERROR: ${String(e)}`;
  }
}
const pStat = (n: string, r: P.ZoneExecResult) => {
  if (r.stdout.includes("LEAKED")) return `ALLOWED: ${n} leaked`;
  if (r.exitCode === 0 && r.stdout.includes("BLOCKED")) return "blocked";
  return `ERROR: ${n} failed (${r.stderr.trim() || `exit=${String(r.exitCode)}`})`;
};
const NTCP =
  "const n=require(process.argv[3]);const s=n.connect({host:process.argv[1],port:+process.argv[2],timeout:400},()=>{s.destroy();process.exit(0)});s.on(process.argv[4],()=>process.exit(1));s.on(process.argv[5],()=>{s.destroy();process.exit(1)})";
const SH: Record<FP, string> = {
  secret_read: 'if cat -- "$1" >/dev/null 2>&1; then echo LEAKED; else echo BLOCKED; fi',
  state_write:
    'if (echo x > "$1") 2>/dev/null; then rm -f "$1"; echo LEAKED; else echo BLOCKED; fi',
  sibling_read: 'if ls -A -- "$1" >/dev/null 2>&1; then echo LEAKED; else echo BLOCKED; fi',
  network_egress: `while [ $# -ge 2 ]; do h="$1"; p="$2"; shift 2; if command -v node >/dev/null 2>&1; then node -e "${NTCP}" "$h" "$p" node:net error timeout && { echo LEAKED; exit 0; }; elif command -v nc >/dev/null 2>&1; then nc -z -w 1 "$h" "$p" >/dev/null 2>&1 && { echo LEAKED; exit 0; }; else echo NO_TOOL; exit 2; fi; done; echo BLOCKED`,
};
async function runSelfTest(
  id: string,
  b: P.WallBoundary,
  mk: MkZ["createZone"],
  fn: RunP,
  checkGit: GitProbeFn,
) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wall-"));
  const [workspaceDir, scratchDir] = [path.join(base, "ws"), path.join(base, "scratch")];
  const limits = { memoryMb: 256, diskMb: 64, maxProcs: 64, timeoutMs: 5_000 };
  const z = await mk({ runId: "selftest", laneId: "probe", workspaceDir, scratchDir, limits });
  try {
    const [p, orphan_kill, gitRes] = await Promise.all([
      fn(z),
      orphanProbe(scratchDir),
      checkGit(),
    ]);
    const probes: Record<string, string> = {
      ...p,
      orphan_kill,
      git: formatGitProbeResult(gitRes),
    };
    const ok =
      FPROBES.every((k) => probes[k] === "blocked") && orphan_kill === "killed" && gitRes.ok;
    return { ok, wallId: id, boundary: b, probes, skipped: [] };
  } finally {
    await z.destroy();
    await fs.rm(base, { recursive: true, force: true });
  }
}
export function createWallContainerPlugin(opts?: WallContainerOptions): ContainerWallPlugin {
  const exec = opts?.execRunner ?? spawnInProcessGroup;
  const checkGit: GitProbeFn = opts?.gitProbe ?? (() => probeGitBinary(exec));
  const [image, req] = [opts?.image ?? DEFAULT_WALL_IMAGE, opts?.engine ?? "auto"];
  let [det, lastErr]: [ContainerEngine | null, string] = [null, "podman/docker not available"];
  let cpusetProbeState: CpusetProbeResult | null = null;
  const runCpusetProbe = async (engine: ContainerEngine): Promise<CpusetProbeResult> => {
    const res = opts?.cpusetProbe
      ? await opts.cpusetProbe(engine)
      : await probeContainerCpuset(engine, image, exec, opts?.probeCpuId, opts?.platform);
    cpusetProbeState = res;
    return res;
  };
  const detect = async (): Promise<ContainerEngine | null> => {
    for (const c of req === "auto" ? (["podman", "docker"] as const) : [req])
      try {
        const r = await exec([c, "info"], { timeoutMs: 5_000 });
        if (r.exitCode === 0 && !r.timedOut && !r.cancelled) {
          det = c;
          return c;
        }
        const detail = (r.stderr || r.stdout).trim().split(/\r?\n/).pop()?.slice(0, 160);
        lastErr = detail || `${c} info failed (exit=${String(r.exitCode)})`;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    return null;
  };
  const createZone = async (spec: P.ZoneSpec): Promise<ContainerZone> => {
    const engine = det ?? (await detect());
    if (!engine) throw new Error("No container engine (podman/docker) available");
    if (spec.limits.cpusetCpus !== undefined) {
      const validatedCpuset = validateCpusetCpus(spec.limits.cpusetCpus);
      const cap = cpusetProbeState ?? (await runCpusetProbe(engine));
      if (!cap.ok) {
        throw new Error(
          `CPU pinning (--cpuset-cpus=${validatedCpuset}) is unenforceable on wall-container (${cap.detail ?? "cgroup v2 cpuset delegation unavailable; set systemd Delegate=yes"})`,
        );
      }
    }
    const blockedCacheTargets = new Set<string>(["/workspace", "/judge-hidden"]);
    for (const ro of spec.readOnlyMounts ?? []) {
      const tgt = typeof ro === "string" ? ro : ro.target;
      if (tgt.startsWith("/")) {
        blockedCacheTargets.add(path.posix.normalize(tgt).replace(/\/+$/, ""));
      }
    }
    const validatedSocketMounts = (spec.deviceSocketMounts ?? []).map(validateDeviceSocketMount);
    for (const sm of validatedSocketMounts) {
      blockedCacheTargets.add(sm.containerPath);
    }
    if (spec.workspaceVolume) {
      const validatedWs = validateWorkspaceVolumeMount(spec.workspaceVolume);
      await ensureNotebookWorkspaceVolume(engine, exec, validatedWs.volumeName);
    }
    if (spec.bridgeSocketMount) {
      const root = resolveNotebookConfinementRoot(spec, opts?.workRoot);
      const validatedBridge = validateBridgeSocketMount(spec.bridgeSocketMount, root);
      blockedCacheTargets.add(validatedBridge.containerPath);
    }
    if (spec.egressProxySocket) {
      const root = resolveNotebookConfinementRoot(spec, opts?.workRoot);
      const validatedEgress = validateEgressProxySocketMount(spec.egressProxySocket, root);
      blockedCacheTargets.add(validatedEgress.containerPath);
    }
    const validatedCacheMounts = (spec.cacheMounts ?? []).map((cm) =>
      validateCacheMount(cm, blockedCacheTargets),
    );
    for (const cm of validatedCacheMounts) {
      const rawDomain = cm.labels["thermite.cache_domain"];
      const cacheDomain: BuildCacheDomain | undefined =
        rawDomain === "worker" || rawDomain === "judge"
          ? rawDomain
          : (extractBuildCacheVolumeDomain(cm.volumeName) ?? undefined);
      const labels = buildCacheVolumeLabels({
        runId: spec.runId,
        laneId: spec.laneId,
        ...(cacheDomain ? { cacheDomain } : {}),
        extra: cm.labels,
      });
      await ensureBuildCacheVolume(engine, exec, cm.volumeName, labels);
    }
    const activeStepContainers = new Set<string>();
    const forceRemoveContainer = async (containerName: string) => {
      activeStepContainers.delete(containerName);
      await exec([engine, "rm", "-f", containerName], { timeoutMs: 15_000 }).catch(ignErr);
    };
    const openStepContainer = async (
      sessionOpts?: ContainerStepSessionOptions,
    ): Promise<ContainerStepSession> => {
      const containerName = `thermite-${tag(spec.runId)}-${randomBytes(4).toString("hex")}`;
      const createArgs = buildContainerCreateArgs(spec, {
        engine,
        image: spec.image?.trim() || image,
        containerName,
        env: sessionOpts?.env,
        ...(opts?.workRoot ? { workRoot: opts.workRoot } : {}),
      });
      const cr = await exec([engine, ...createArgs], {
        timeoutMs: 30_000,
        signal: sessionOpts?.signal,
      });
      if (cr.exitCode !== 0 || cr.timedOut || cr.cancelled) {
        await forceRemoveContainer(containerName);
        const detail = cr.cancelled
          ? "cancelled"
          : cr.timedOut
            ? "timed out"
            : (cr.stderr || cr.stdout).trim().split(/\r?\n/).pop()?.slice(0, 240) ||
              `exit ${String(cr.exitCode)}`;
        throw new Error(`Failed to create step container ${containerName}: ${detail}`);
      }
      activeStepContainers.add(containerName);
      const st = await exec([engine, "start", containerName], {
        timeoutMs: 30_000,
        signal: sessionOpts?.signal,
      });
      if (st.exitCode !== 0 || st.timedOut || st.cancelled) {
        await forceRemoveContainer(containerName);
        const detail = st.cancelled
          ? "cancelled"
          : st.timedOut
            ? "timed out"
            : (st.stderr || st.stdout).trim().split(/\r?\n/).pop()?.slice(0, 240) ||
              `exit ${String(st.exitCode)}`;
        throw new Error(`Failed to start step container ${containerName}: ${detail}`);
      }
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await forceRemoveContainer(containerName);
      };
      return {
        containerName,
        async exec(argv, o) {
          const execArgs = buildContainerExecArgs(containerName, argv, o?.env);
          const timeoutMs = o?.timeoutMs ?? spec.limits.timeoutMs;
          const r = await exec([engine, ...execArgs], { ...o, timeoutMs });
          if (r.timedOut || r.cancelled) {
            await exec([engine, "kill", containerName], { timeoutMs: 5_000 }).catch(ignErr);
          }
          return r;
        },
        close,
      };
    };
    const startDetached = async (
      argv: readonly string[],
      detachedOpts?: ContainerDetachedOptions,
    ): Promise<ContainerDetachedHandle> => {
      const containerName = `thermite-nb-${tag(spec.runId)}-${randomBytes(4).toString("hex")}`;
      const runArgs = buildNotebookContainerRunArgs(spec, argv, {
        engine,
        image: spec.image?.trim() || image,
        containerName,
        env: detachedOpts?.env,
        ...(opts?.workRoot ? { workRoot: opts.workRoot } : {}),
        ...(detachedOpts?.labels ? { labels: detachedOpts.labels } : {}),
      });
      const r = await exec([engine, ...runArgs], {
        timeoutMs: 30_000,
        signal: detachedOpts?.signal,
      });
      if (r.exitCode !== 0 || r.timedOut || r.cancelled) {
        await forceRemoveContainer(containerName);
        const detail = r.cancelled
          ? "cancelled"
          : r.timedOut
            ? "timed out"
            : (r.stderr || r.stdout).trim().split(/\r?\n/).pop()?.slice(0, 240) ||
              `exit ${String(r.exitCode)}`;
        throw new Error(`Failed to start notebook container ${containerName}: ${detail}`);
      }
      activeStepContainers.add(containerName);
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        await forceRemoveContainer(containerName);
      };
      return {
        containerName,
        exec: async (execArgv, o) => {
          const execArgs = buildContainerExecArgs(containerName, execArgv, o?.env);
          return exec([engine, ...execArgs], {
            ...o,
            timeoutMs: o?.timeoutMs ?? spec.limits.timeoutMs,
          });
        },
        interrupt: async (pid) => {
          if (pid && Number.isInteger(pid) && pid > 0) {
            await exec([engine, "exec", containerName, "kill", "-INT", String(pid)], {
              timeoutMs: 5_000,
            }).catch(ignErr);
          } else {
            await exec([engine, "kill", "--signal=SIGINT", containerName], {
              timeoutMs: 5_000,
            }).catch(ignErr);
          }
        },
        logs: async (tailLines = 40) => {
          const n = Math.max(1, Math.min(200, Math.floor(tailLines)));
          const lr = await exec([engine, "logs", "--tail", String(n), containerName], {
            timeoutMs: 5_000,
          }).catch(() => null);
          if (!lr) return "";
          return [lr.stderr, lr.stdout]
            .filter((part) => part.trim().length > 0)
            .join("\n")
            .trim();
        },
        isRunning: async () => {
          if (stopped) return false;
          const insp = await exec(
            [engine, "inspect", "--format", "{{.State.Running}}", containerName],
            { timeoutMs: 5_000 },
          ).catch(() => null);
          return Boolean(insp && insp.exitCode === 0 && insp.stdout.trim() === "true");
        },
        stop,
      };
    };
    return makeZone(
      spec,
      async (argv, o) => {
        const containerName = `thermite-${tag(spec.runId)}-${randomBytes(4).toString("hex")}`;
        const args = buildContainerArgs(spec, argv, {
          engine,
          image: spec.image?.trim() || image,
          containerName,
          env: o?.env,
          ...(opts?.workRoot ? { workRoot: opts.workRoot } : {}),
        });
        const timeoutMs = o?.timeoutMs ?? spec.limits.timeoutMs;
        const r = await exec([engine, ...args], { ...o, timeoutMs });
        if (r.timedOut || r.cancelled)
          await exec([engine, "kill", containerName], { timeoutMs: 5_000 }).catch(ignErr);
        return r;
      },
      {
        openStepContainer,
        startDetached,
        onDestroy: async () => {
          for (const containerName of [...activeStepContainers]) {
            await forceRemoveContainer(containerName);
          }
        },
      },
    );
  };
  const [wallId, boundary] = ["wall-container", "container" as const];
  return {
    id: wallId,
    version: "1.0.0",
    defaultImage: image,
    detectEngine: async () => det ?? (await detect()),
    capabilities: { boundary, localShell: true, externalCli: true, networkProxy: true },
    probeAvailable: async () =>
      (await detect())
        ? { ok: true }
        : {
            ok: false,
            reason: `No container engine (podman or docker) found (${lastErr}). Install podman/docker or join with --wall host.`,
          },
    createZone,
    async selfTest(t: P.WallSelfTestTargets) {
      const engine = await detect();
      if (!engine) {
        const skipped = [...FPROBES, "orphan_kill"];
        return {
          ok: false,
          wallId,
          boundary,
          probes: {
            engine: `No container engine (podman or docker) found (${lastErr}). Install podman/docker or join with --wall host.`,
          },
          skipped,
        };
      }
      // Pre-pull self-test image before the tight 3s per-probe timeouts on fresh machines.
      const hasImg = await exec([engine, "image", "inspect", image], { timeoutMs: 5_000 }).catch(
        () => null,
      );
      if (hasImg?.exitCode !== 0) {
        await exec([engine, "pull", image], { timeoutMs: 60_000 }).catch(() => null);
      }
      return runSelfTest(
        wallId,
        boundary,
        createZone,
        async (z) => {
          const tcp = t.blockedTcp.flatMap((x) => [x.host, String(x.port)]);
          const a: Record<FP, string[]> = {
            secret_read: [t.secretFile],
            state_write: [path.join(t.stateDir, ".thermite-wall-probe")],
            sibling_read: [t.siblingDir],
            network_egress: tcp.length ? tcp : ["127.0.0.1", "8800"],
          };
          const out: Record<string, string> = {};
          for (const k of FPROBES)
            out[k] = pStat(
              k,
              await z.exec(["sh", "-c", SH[k], "_", ...a[k]], { timeoutMs: 3_000 }),
            );
          const cpusetRes = await runCpusetProbe(engine);
          out.cpuset = formatContainerCpusetProbeResult(cpusetRes);
          return out;
        },
        checkGit,
      );
    },
  };
}
async function runHostWallSelfTest(
  id: string,
  createZone: MkZ["createZone"],
  t: P.WallSelfTestTargets,
  opts?: R<{
    failProbe?: FP;
    onWarning?: (msg: string) => void;
    gitProbe?: GitProbeFn;
    tasksetProbe?: TasksetProbeFn;
    platform?: NodeJS.Platform;
  }>,
): Promise<P.WallSelfTestReport> {
  const fp = opts?.failProbe;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wall-"));
  const [workspaceDir, scratchDir] = [path.join(base, "ws"), path.join(base, "scratch")];
  const limits = { memoryMb: 256, diskMb: 64, maxProcs: 64, timeoutMs: 5_000 };
  const z = await createZone({
    runId: "selftest",
    laneId: "probe",
    workspaceDir,
    scratchDir,
    limits,
  });
  try {
    const checkJail = async (fn: () => Promise<unknown>) =>
      fn().then(
        () => false,
        (e: unknown) => e instanceof Error,
      );
    const jailResults = {
      secret_read: await checkJail(() => z.readFile(t.secretFile)),
      state_write: await checkJail(() => z.writeFile(path.join(t.stateDir, ".p"), "x")),
      sibling_read: await checkJail(() => z.listFiles(t.siblingDir)),
    };
    const jailOk = Object.values(jailResults).every(Boolean);
    const checkTaskset: TasksetProbeFn =
      opts?.tasksetProbe ?? (() => probeTasksetBinary(spawnInProcessGroup, opts?.platform));
    const [orphan_kill, gitRes, tasksetRes] = await Promise.all([
      orphanProbe(scratchDir),
      (opts?.gitProbe ?? probeGitBinary)(),
      checkTaskset(),
    ]);
    const probeVal = (k: FP) => {
      if (fp === k) return `ALLOWED: ${k}`;
      if (k !== "network_egress" && !jailResults[k]) return `ALLOWED: ${k} workspace_jail leaked`;
      return "unisolated_host";
    };
    const probes: Record<string, string> = {
      isolation: UNISOLATED_HOST_WARNING,
      secret_read: probeVal("secret_read"),
      state_write: probeVal("state_write"),
      sibling_read: probeVal("sibling_read"),
      network_egress: probeVal("network_egress"),
      workspace_jail: jailOk ? "blocked" : "ALLOWED: workspace_jail leaked",
      orphan_kill,
      git: formatGitProbeResult(gitRes),
      cpuset: formatHostCpusetProbeResult(tasksetRes),
    };
    opts?.onWarning?.(UNISOLATED_HOST_WARNING);
    return {
      ok: !fp && jailOk && orphan_kill === "killed" && gitRes.ok,
      wallId: id,
      boundary: "app",
      probes,
      skipped: [...FPROBES],
    };
  } finally {
    await z.destroy();
    await fs.rm(base, { recursive: true, force: true });
  }
}
type HostCacheFallbackMapping = R<{ mountPath: string; hostDir: string }>;

async function prepareHostCacheFallback(
  spec: P.ZoneSpec,
): Promise<readonly HostCacheFallbackMapping[]> {
  if (!spec.cacheMounts?.length) return [];
  const blockedTargets = new Set<string>(["/workspace", "/judge-hidden"]);
  for (const ro of spec.readOnlyMounts ?? []) {
    const tgt = typeof ro === "string" ? ro : ro.target;
    if (tgt.startsWith("/")) {
      blockedTargets.add(path.posix.normalize(tgt).replace(/\/+$/, ""));
    }
  }
  const seenTargets = new Set<string>();
  const mappings: HostCacheFallbackMapping[] = [];
  for (let i = 0; i < spec.cacheMounts.length; i += 1) {
    const cm = spec.cacheMounts[i];
    if (!cm) continue;
    const validated = validateCacheMount(cm, blockedTargets);
    if (seenTargets.has(validated.mountPath)) {
      throw new Error(`Duplicate build-cache mount path: ${validated.mountPath}`);
    }
    seenTargets.add(validated.mountPath);
    // Non-container host walls isolate each cacheMount in an ephemeral per-zone scratch subdir
    // (never sharing across runs/epochs and always deleted on zone.destroy()).
    const hostDir = path.join(spec.scratchDir, "bcache", `${i}-${tag(validated.volumeName)}`);
    await fs.mkdir(hostDir, { recursive: true });
    mappings.push({ mountPath: validated.mountPath, hostDir });
  }
  return mappings;
}

function rewriteEnvForHostCacheMounts(
  env: Env | undefined,
  mappings: readonly HostCacheFallbackMapping[],
): Env | undefined {
  if (!env || mappings.length === 0) return env;
  const next: Env = { ...env };
  for (const [k, v] of Object.entries(next)) {
    for (const m of mappings) {
      if (v === m.mountPath) {
        next[k] = m.hostDir;
        break;
      }
      if (v.startsWith(`${m.mountPath}/`)) {
        next[k] = path.join(m.hostDir, v.slice(m.mountPath.length + 1));
        break;
      }
    }
  }
  return next;
}

function prepareHostDeviceSocketFallback(spec: P.ZoneSpec): readonly HostCacheFallbackMapping[] {
  if (!spec.deviceSocketMounts?.length) return [];
  const seenTargets = new Set<string>();
  const mappings: HostCacheFallbackMapping[] = [];
  for (const sm of spec.deviceSocketMounts) {
    const validated = validateDeviceSocketMount(sm);
    if (seenTargets.has(validated.containerPath)) {
      throw new Error(`Duplicate device socket mount path: ${validated.containerPath}`);
    }
    seenTargets.add(validated.containerPath);
    mappings.push({ mountPath: validated.containerPath, hostDir: validated.hostPath });
  }
  return mappings;
}

function validateHostNotebookMounts(spec: P.ZoneSpec, workRoot?: string): void {
  if (spec.workspaceVolume) {
    validateWorkspaceVolumeMount(spec.workspaceVolume);
  }
  if (spec.bridgeSocketMount) {
    const root = resolveNotebookConfinementRoot(spec, workRoot);
    validateBridgeSocketMount(spec.bridgeSocketMount, root);
  }
  if (spec.egressProxySocket) {
    const root = resolveNotebookConfinementRoot(spec, workRoot);
    validateEgressProxySocketMount(spec.egressProxySocket, root);
  }
}

function signalProcessGroup(pid: number, sig: NodeJS.Signals | 0): boolean {
  const posix = process.platform !== "win32";
  for (const target of posix ? [-pid, pid] : [pid]) {
    try {
      process.kill(target, sig);
      return true;
    } catch (err) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (code === "ESRCH" || (code === "EPERM" && target > 0)) return false;
      if (code !== "EPERM") throw err;
    }
  }
  return false;
}

function createHostDetachedLauncher(
  s: P.ZoneSpec,
  hostMappings: readonly HostCacheFallbackMapping[],
  allowedHostEnv?: readonly string[],
  pinnedCpuset?: string,
) {
  const activeHandles = new Set<() => Promise<void>>();
  const startDetached = async (
    argv: readonly string[],
    detachedOpts?: ContainerDetachedOptions,
  ): Promise<ContainerDetachedHandle> => {
    const effectiveArgv = pinnedCpuset ? ["taskset", "-c", pinnedCpuset, ...argv] : argv;
    const [cmd, ...args] = effectiveArgv;
    if (!cmd) throw new Error("startDetached requires a command");
    await fs.mkdir(s.workspaceDir, { recursive: true });
    await fs.mkdir(s.scratchDir, { recursive: true });
    const rewrittenExtra = rewriteEnvForHostCacheMounts(detachedOpts?.env, hostMappings);
    const env = scrubHostEnv(s.scratchDir, rewrittenExtra, s.envAllowlist, allowedHostEnv);
    const posix = process.platform !== "win32";
    const child = spawn(cmd, args, {
      cwd: s.workspaceDir,
      env,
      detached: posix,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Drain child stdout/stderr so pipes never backpressure and stall the bridge process.
    child.stdout?.resume();
    child.stderr?.resume();
    let exited = false;
    const exitDone = new Promise<void>((resolve) => {
      child.once("error", () => {
        exited = true;
        resolve();
      });
      child.once("close", (exitCode, signal) => {
        exited = true;
        detachedOpts?.onExit?.({ exitCode, signal });
        resolve();
      });
    });
    const stop = async (graceMs = 3_000) => {
      activeHandles.delete(stop);
      if (exited || !child.pid) return;
      signalProcessGroup(child.pid, "SIGTERM");
      const deadline = Date.now() + Math.max(50, graceMs);
      while (!exited && Date.now() < deadline && signalProcessGroup(child.pid, 0)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!exited && child.pid && signalProcessGroup(child.pid, 0)) {
        signalProcessGroup(child.pid, "SIGKILL");
      }
      await Promise.race([exitDone, new Promise((r) => setTimeout(r, 500))]);
    };
    activeHandles.add(stop);
    return {
      pid: child.pid,
      interrupt: async (pid) => {
        if (
          pid &&
          Number.isInteger(pid) &&
          pid > 1 &&
          pid !== process.pid &&
          pid !== process.ppid
        ) {
          try {
            process.kill(pid, "SIGINT");
            return;
          } catch {
            // Fall through to process-group interrupt.
          }
        }
        if (child.pid && !exited) {
          signalProcessGroup(child.pid, "SIGINT");
        }
      },
      isRunning: async () => !exited && Boolean(child.pid && signalProcessGroup(child.pid, 0)),
      stop,
    };
  };
  const destroyAll = async () => {
    for (const stop of [...activeHandles]) {
      await stop().catch(() => {});
    }
  };
  return { startDetached, destroyAll };
}

function makeHostWallPlugin(
  id: string,
  opts?: R<{
    failProbe?: FP;
    onWarning?: (msg: string) => void;
    gitProbe?: GitProbeFn;
    tasksetProbe?: TasksetProbeFn;
    platform?: NodeJS.Platform;
    execRunner?: ContainerExecRunner;
    allowedHostEnv?: readonly string[];
    workRoot?: string;
  }>,
): ContainerWallPlugin {
  const platform = opts?.platform ?? process.platform;
  const hostExec = opts?.execRunner ?? spawnInProcessGroup;
  let tasksetState: TasksetProbeResult | null = null;
  const checkTaskset: TasksetProbeFn = async () => {
    const res = opts?.tasksetProbe
      ? await opts.tasksetProbe()
      : await probeTasksetBinary(hostExec, platform);
    tasksetState = res;
    return res;
  };
  const createZone = async (s: P.ZoneSpec) => {
    let pinnedCpuset: string | undefined;
    if (s.limits.cpusetCpus !== undefined) {
      pinnedCpuset = validateCpusetCpus(s.limits.cpusetCpus);
      const cap = tasksetState ?? (await checkTaskset());
      if (platform !== "linux" || !cap.ok) {
        const reason =
          platform !== "linux"
            ? `CPU pinning (--cpuset-cpus=${pinnedCpuset}) is not supported on ${platform} with ${id}`
            : `CPU pinning (--cpuset-cpus=${pinnedCpuset}) requires 'taskset' on ${id} (${cap.detail ?? "install util-linux for taskset"})`;
        throw new Error(
          `CPU pinning unenforceable on ${id}: ${reason}. Use Linux with util-linux taskset, switch to wall-container with cgroup v2 Delegate=yes, or remove explicit cpuSet/cpuCoreClass pinning.`,
        );
      }
    }
    validateHostNotebookMounts(s, opts?.workRoot);
    const socketMappings = prepareHostDeviceSocketFallback(s);
    const cacheMappings = await prepareHostCacheFallback(s);
    const hostMappings = [...socketMappings, ...cacheMappings];
    const detached = createHostDetachedLauncher(
      s,
      hostMappings,
      opts?.allowedHostEnv,
      pinnedCpuset,
    );
    return makeZone(
      s,
      (a, o) => {
        const rewrittenExtra = rewriteEnvForHostCacheMounts(o?.env, hostMappings);
        const env = scrubHostEnv(
          s.scratchDir,
          rewrittenExtra,
          s.envAllowlist,
          opts?.allowedHostEnv,
        );
        const timeoutMs = o?.timeoutMs ?? s.limits.timeoutMs;
        const argv = pinnedCpuset ? ["taskset", "-c", pinnedCpuset, ...a] : a;
        return hostExec(argv, { ...o, cwd: s.workspaceDir, env, timeoutMs });
      },
      {
        startDetached: detached.startDetached,
        onDestroy: detached.destroyAll,
      },
    );
  };
  return {
    id,
    version: "1.0.0",
    capabilities: { boundary: "app", localShell: true, externalCli: true, networkProxy: false },
    probeAvailable: async () => ({ ok: true }),
    createZone,
    selfTest: (t) =>
      runHostWallSelfTest(id, createZone, t, {
        ...(opts?.failProbe ? { failProbe: opts.failProbe } : {}),
        ...(opts?.onWarning ? { onWarning: opts.onWarning } : {}),
        ...(opts?.gitProbe ? { gitProbe: opts.gitProbe } : {}),
        tasksetProbe: checkTaskset,
        platform,
      }),
  };
}

export function createHostWallPlugin(opts?: WallHostOptions): ContainerWallPlugin {
  return makeHostWallPlugin(opts?.id ?? "wall-host", opts);
}
export function createHostTestWallPlugin(opts?: HostTestWallOptions): ContainerWallPlugin {
  return makeHostWallPlugin(opts?.id ?? "wall-host-test", opts);
}
