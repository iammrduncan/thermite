import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import { isSafeNotebookWorkspaceVolumeName } from "@thermite/core/plugin";
import { normalizeDeviceAllocateOptions, remapContainerCudaEnv } from "../devices/index.ts";
import { fetchCommitFromControl } from "../git-fetch.ts";
import type { RunnerNotebookBus, RunnerUnsubscribe } from "../nats.ts";
import { spawnInProcessGroup } from "../pgid.ts";
import {
  matchImageGlob,
  type PreparedRuntime,
  type RunnerRuntimePolicy,
  type RuntimeProvisioner,
} from "../runtime-provisioner.ts";
import {
  buildNotebookWorkspaceVolumeName,
  type ContainerDetachedHandle,
  type ContainerEngine,
  type ContainerExecRunner,
  type ContainerWallPlugin,
  type ContainerZone,
  removeNotebookWorkspaceVolume,
} from "../wall/index.ts";
import {
  isTransientDeviceBusyError,
  type RunnerDevicePlugin,
  resolveJobRepoUrl,
} from "../worker.ts";
import {
  type BridgeInboundEvent,
  createNotebookBridgeServer,
  type JupyterWireMessage,
  type NotebookBridgeServer,
} from "./bridge-client.ts";
import {
  type DialTargetFn,
  type NotebookEgressProxy,
  type ResolveHostFn,
  startNotebookEgressProxy,
} from "./egress-proxy.ts";
import type {
  NotebookCtrlCommand,
  NotebookCtrlErrorCode,
  NotebookCtrlReply,
  NotebookIoEnvelope,
  NotebookReconciledSession,
  NotebookRunnerSessionState,
  NotebookWorkspaceFileEntry,
} from "./types.ts";

type R<T> = Readonly<T>;

export const DEFAULT_NOTEBOOK_IMAGE = "quay.io/jupyter/minimal-notebook:python-3.12";
export const DEFAULT_NOTEBOOK_IDLE_TIMEOUT_SEC = 1_800;
export const DEFAULT_NOTEBOOK_TELEMETRY_MS = 10_000;
export const DEFAULT_NOTEBOOK_IDLE_CHECK_MS = 15_000;
export const DEFAULT_NOTEBOOK_INTERRUPT_FALLBACK_MS = 3_000;
export const DEFAULT_NOTEBOOK_READY_TIMEOUT_MS = 30_000;
export const DEFAULT_NOTEBOOK_PREFLIGHT_TIMEOUT_MS = 15_000;
export const MAX_NOTEBOOK_FILES_LIST_ENTRIES = 500;
export const MAX_NOTEBOOK_FILES_LIST_DEPTH = 4;

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_KERNEL_SPEC_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DEFAULT_BRIDGE_SCRIPT_PATH = fileURLToPath(new URL("./bridge.py", import.meta.url));

const PYTHON_PREFLIGHT_DEFAULT =
  "import importlib.util, sys; missing=[m for m in ('ipykernel','jupyter_client') if importlib.util.find_spec(m) is None]; sys.stderr.write('missing:' + ','.join(missing) + '\\n') if missing else None; sys.exit(0 if not missing else 42)";

const PYTHON_PREFLIGHT_NAMED =
  "import importlib.util, sys\n" +
  "if importlib.util.find_spec('jupyter_client') is None:\n" +
  "  sys.stderr.write('missing:jupyter_client\\n'); sys.exit(42)\n" +
  "from jupyter_client.kernelspec import KernelSpecManager\n" +
  "name = sys.argv[1]\n" +
  "specs = KernelSpecManager().find_kernel_specs()\n" +
  "if name not in specs:\n" +
  "  sys.stderr.write('missing_kernelspec:' + name + '\\n'); sys.exit(43)\n";

const CONTAINER_FILES_LIST_PY =
  "import datetime, json, os, sys\n" +
  "root = '/workspace'\n" +
  "sub = sys.argv[1] if len(sys.argv) > 1 else ''\n" +
  "max_depth = max(0, min(4, int(sys.argv[2])))\n" +
  "max_entries = max(1, min(500, int(sys.argv[3])))\n" +
  "cur = root\n" +
  "if sub:\n" +
  "  for seg in sub.split('/'):\n" +
  "    if not seg or seg in ('.', '..'): sys.exit(2)\n" +
  "    cur = os.path.join(cur, seg)\n" +
  "    st = os.lstat(cur)\n" +
  "    if os.path.islink(cur) or not os.path.isdir(cur): sys.exit(2)\n" +
  "entries = []\n" +
  "truncated = False\n" +
  "def walk(dir_path, rel_prefix, depth):\n" +
  "  global truncated\n" +
  "  try:\n" +
  "    items = sorted(os.scandir(dir_path), key=lambda e: e.name)\n" +
  "  except OSError:\n" +
  "    return\n" +
  "  for item in items:\n" +
  "    if item.is_symlink(): continue\n" +
  "    try:\n" +
  "      st = os.lstat(item.path)\n" +
  "    except OSError:\n" +
  "      continue\n" +
  "    is_dir = item.is_dir(follow_symlinks=False)\n" +
  "    is_file = item.is_file(follow_symlinks=False)\n" +
  "    if not is_dir and not is_file: continue\n" +
  "    if len(entries) >= max_entries:\n" +
  "      truncated = True\n" +
  "      return\n" +
  "    rel = f'{rel_prefix}/{item.name}' if rel_prefix else item.name\n" +
  "    mtime = datetime.datetime.fromtimestamp(st.st_mtime, tz=datetime.timezone.utc).isoformat()\n" +
  "    entries.append({'path': rel, 'name': item.name, 'kind': 'dir' if is_dir else 'file', 'sizeBytes': 0 if is_dir else int(st.st_size), 'modifiedAt': mtime})\n" +
  "    if is_dir and depth < max_depth:\n" +
  "      walk(item.path, rel, depth + 1)\n" +
  "      if truncated: return\n" +
  "walk(cur, sub, 0)\n" +
  "print(json.dumps({'files': entries, 'truncated': truncated}))\n";

export type NotebookSupervisorOptions = R<{
  machineId: string;
  bootId: string;
  wall: P.WallPlugin;
  workRoot: string;
  devicePlugins: readonly RunnerDevicePlugin[];
  provisioner: RuntimeProvisioner;
  notebookBus: RunnerNotebookBus;
  runtimePolicy?: RunnerRuntimePolicy;
  controlUrl?: string;
  forceControlGitProxy?: boolean;
  bridgeScriptPath?: string;
  fetchCommit?: typeof fetchCommitFromControl;
  onGitTokenRevoked?: (info: {
    jobToken: string;
    sessionId: string;
    runId: string;
  }) => void | Promise<void>;
  interruptFallbackMs?: number;
  telemetryIntervalMs?: number;
  idleCheckIntervalMs?: number;
  kernelReadyTimeoutMs?: number;
  preflightTimeoutMs?: number;
  egressResolveHost?: ResolveHostFn;
  egressDialTarget?: DialTargetFn;
  execRunner?: ContainerExecRunner;
  now?: () => number;
  onError?: (err: unknown, ctx: string) => void;
  onSessionChanged?: () => void;
}>;

export type NotebookSupervisor = R<{
  start(): Promise<void>;
  stop(): Promise<void>;
  handleCommand(cmd: NotebookCtrlCommand): Promise<NotebookCtrlReply>;
  activeSessionIds(): readonly string[];
  hasIdleWatchdogTimer(): boolean;
}>;

type AllocatedDevices = R<{
  env: Record<string, string>;
  containerDevices: string[];
  containerGroups: string[];
  readOnlyMounts: P.ReadOnlyMount[];
  deviceSocketMounts: P.DeviceSocketMount[];
  release(): Promise<void>;
}>;

type ActiveSession = {
  sessionId: string;
  notebookId: string;
  kernelSpec: string;
  deviceIds: readonly string[];
  milliShare: number;
  workspaceMode: "persistent" | "ephemeral";
  workspaceDir: string;
  workspaceVolume?: string;
  sessionDir: string;
  pythonBin: string;
  isContainer: boolean;
  idleTimeoutSec: number;
  state: NotebookRunnerSessionState;
  lastActivityAt: number;
  kernelPid?: number;
  stopping: boolean;
  stopPromise?: Promise<void>;
  zone: ContainerZone;
  detached: ContainerDetachedHandle;
  bridge: NotebookBridgeServer;
  egressProxy: NotebookEgressProxy | null;
  alloc: AllocatedDevices;
  prepared: PreparedRuntime | null;
  inSub: RunnerUnsubscribe | null;
  telemetryTimer: NodeJS.Timeout | null;
  idleWaiters: Set<() => void>;
  restartWaiter: { resolve: (pid?: number) => void; reject: (err: Error) => void } | null;
};

function sanitizeSubPath(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === "/") return "";
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new Error(`Invalid workspace subpath: ${raw}`);
  }
  let normalized = trimmed;
  if (normalized === "/workspace") return "";
  if (normalized.startsWith("/workspace/")) {
    normalized = normalized.slice("/workspace/".length);
  }
  const stripped = normalized.replace(/^\/+|\/+$/g, "");
  if (!stripped) return "";
  const segs = stripped.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`Unsafe workspace subpath: ${raw}`);
  }
  return segs.join("/");
}

/**
 * Safely lists files inside a notebook workspace directory using strictly `lstat` (zero symlink
 * traversal), bounded by `maxDepth <= 4` and `maxEntries <= 500`.
 */
export async function listWorkspaceFilesSafe(
  rootDir: string,
  opts?: R<{ subPath?: string; maxDepth?: number; maxEntries?: number }>,
): Promise<R<{ files: readonly NotebookWorkspaceFileEntry[]; truncated: boolean }>> {
  const subPath = sanitizeSubPath(opts?.subPath);
  const maxDepth = Math.max(
    0,
    Math.min(
      MAX_NOTEBOOK_FILES_LIST_DEPTH,
      Math.floor(opts?.maxDepth ?? MAX_NOTEBOOK_FILES_LIST_DEPTH),
    ),
  );
  const maxEntries = Math.max(
    1,
    Math.min(
      MAX_NOTEBOOK_FILES_LIST_ENTRIES,
      Math.floor(opts?.maxEntries ?? MAX_NOTEBOOK_FILES_LIST_ENTRIES),
    ),
  );

  let startDir = rootDir;
  if (subPath) {
    for (const seg of subPath.split("/")) {
      startDir = path.join(startDir, seg);
      const st = await fs.lstat(startDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Workspace path '${subPath}' is not an accessible directory`);
      }
    }
  } else {
    const st = await fs.lstat(startDir).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      return { files: [], truncated: false };
    }
  }

  const files: NotebookWorkspaceFileEntry[] = [];
  let truncated = false;

  const walk = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
    let dirents: import("node:fs").Dirent[];
    try {
      dirents = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, dirent.name);
      let st: import("node:fs").Stats;
      try {
        st = await fs.lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const isDir = st.isDirectory();
      const isFile = st.isFile();
      if (!isDir && !isFile) continue;
      if (files.length >= maxEntries) {
        truncated = true;
        return;
      }
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      files.push({
        path: rel,
        name: dirent.name,
        kind: isDir ? "dir" : "file",
        sizeBytes: isDir ? 0 : st.size,
        modifiedAt: st.mtime.toISOString(),
      });
      if (isDir && depth < maxDepth) {
        await walk(fullPath, rel, depth + 1);
        if (truncated) return;
      }
    }
  };

  await walk(startDir, subPath, 0);
  return { files, truncated };
}

function isImagePolicyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /allowlist|image.*not allowed|digest.*pin|requireDigestPin/i.test(msg);
}

function safeToken(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!SAFE_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  return trimmed;
}

export function createNotebookSupervisor(opts: NotebookSupervisorOptions): NotebookSupervisor {
  const now = opts.now ?? Date.now;
  const execRunner = opts.execRunner ?? spawnInProcessGroup;
  const fetchCommit = opts.fetchCommit ?? fetchCommitFromControl;
  const bridgeScriptPath = opts.bridgeScriptPath ?? DEFAULT_BRIDGE_SCRIPT_PATH;
  const interruptFallbackMs = Math.max(
    10,
    Math.floor(opts.interruptFallbackMs ?? DEFAULT_NOTEBOOK_INTERRUPT_FALLBACK_MS),
  );
  const telemetryIntervalMs = Math.max(
    100,
    Math.floor(opts.telemetryIntervalMs ?? DEFAULT_NOTEBOOK_TELEMETRY_MS),
  );
  const idleCheckIntervalMs = Math.max(
    20,
    Math.floor(opts.idleCheckIntervalMs ?? DEFAULT_NOTEBOOK_IDLE_CHECK_MS),
  );
  const kernelReadyTimeoutMs = Math.max(
    200,
    Math.floor(opts.kernelReadyTimeoutMs ?? DEFAULT_NOTEBOOK_READY_TIMEOUT_MS),
  );
  const preflightTimeoutMs = Math.max(
    100,
    Math.floor(opts.preflightTimeoutMs ?? DEFAULT_NOTEBOOK_PREFLIGHT_TIMEOUT_MS),
  );
  const wallWithMeta = opts.wall as ContainerWallPlugin;
  const isContainerWall = opts.wall.capabilities.boundary === "container";

  const sessions = new Map<string, ActiveSession>();
  let ctrlSub: RunnerUnsubscribe | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let started = false;
  let stopped = false;

  const detectEngine = async (): Promise<ContainerEngine | null> => {
    if (!isContainerWall) return null;
    if (wallWithMeta.detectEngine) {
      const eng = await wallWithMeta.detectEngine().catch(() => null);
      if (eng) return eng;
    }
    return opts.provisioner.detectEngine().catch(() => null);
  };

  const syncIdleWatchdogTimer = () => {
    if (sessions.size === 0 || stopped) {
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      return;
    }
    if (!idleTimer) {
      idleTimer = setInterval(() => {
        const curMs = now();
        for (const session of [...sessions.values()]) {
          if (session.stopping || session.idleTimeoutSec <= 0) continue;
          if (session.state === "busy") continue;
          if (curMs - session.lastActivityAt >= session.idleTimeoutSec * 1000) {
            void teardownSession(session, "idle_timeout", "Session exceeded idle timeout").catch(
              (err) => opts.onError?.(err, "nb_idle_reap"),
            );
          }
        }
      }, idleCheckIntervalMs);
      idleTimer.unref?.();
    }
  };

  const notifyIdleWaiters = (session: ActiveSession) => {
    for (const wake of [...session.idleWaiters]) {
      session.idleWaiters.delete(wake);
      wake();
    }
  };

  const allocNotebookDevices = async (
    ids: readonly string[],
    sessionId: string,
    milliShare: number,
    exclusive?: boolean,
  ): Promise<AllocatedDevices> => {
    const env: Record<string, string> = {};
    const containerDevices: string[] = [];
    const containerGroups: string[] = [];
    const readOnlyMounts: P.ReadOnlyMount[] = [];
    const deviceSocketMounts: P.DeviceSocketMount[] = [];
    const seenSocketTargets = new Set<string>();
    const rels: Array<() => Promise<void>> = [];
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await Promise.all([...rels].reverse().map((fn) => fn().catch(() => {})));
    };
    if (ids.length === 0) {
      return {
        env,
        containerDevices,
        containerGroups,
        readOnlyMounts,
        deviceSocketMounts,
        release,
      };
    }

    const perDeviceMilli =
      milliShare > M.WHOLE_GPU_MILLI_SHARE
        ? M.WHOLE_GPU_MILLI_SHARE
        : milliShare > 0
          ? milliShare
          : undefined;
    const wantExclusive =
      exclusive !== undefined
        ? exclusive
        : perDeviceMilli !== undefined
          ? perDeviceMilli >= M.WHOLE_GPU_MILLI_SHARE
          : true;
    const allocOpts: P.DeviceAllocateOptions = {
      ...(perDeviceMilli !== undefined ? { milliShare: perDeviceMilli } : {}),
      exclusive: wantExclusive,
    };

    const matchedIds = new Set<string>();
    try {
      for (const p of opts.devicePlugins) {
        const probed = await p.probe();
        const known = new Set(probed.map((d) => d.id));
        const hit = ids.filter((id) => known.has(id));
        if (!hit.length) continue;
        const { opts: effectiveOpts } = normalizeDeviceAllocateOptions(probed, hit, allocOpts);
        const a =
          effectiveOpts !== undefined
            ? await p.allocate(hit, `nb:${sessionId}`, effectiveOpts)
            : await p.allocate(hit, `nb:${sessionId}`);
        for (const id of hit) matchedIds.add(id);
        Object.assign(env, a.env);
        for (const d of a.containerDevices ?? []) {
          if (!containerDevices.includes(d)) containerDevices.push(d);
        }
        for (const g of a.containerGroups ?? []) {
          if (!containerGroups.includes(g)) containerGroups.push(g);
        }
        for (const m of a.readOnlyMounts ?? []) readOnlyMounts.push(m);
        for (const sm of a.deviceSocketMounts ?? []) {
          if (!seenSocketTargets.has(sm.containerPath)) {
            seenSocketTargets.add(sm.containerPath);
            deviceSocketMounts.push(sm);
          }
        }
        rels.push(() => a.release());
      }
      const missing = ids.filter((id) => !matchedIds.has(id));
      if (missing.length > 0) {
        throw new Error(`Unknown device(s) requested for notebook session: ${missing.join(", ")}`);
      }
    } catch (err) {
      await release();
      throw err;
    }

    return { env, containerDevices, containerGroups, readOnlyMounts, deviceSocketMounts, release };
  };

  const emitTelemetry = async (session: ActiveSession) => {
    if (session.stopping || stopped) return;
    const curMs = now();
    const idleSec =
      session.state === "busy"
        ? 0
        : Math.max(0, Math.floor((curMs - session.lastActivityAt) / 1000));
    let vramUsedBytes: number | undefined;
    let vramTotalBytes: number | undefined;
    if (session.deviceIds.length > 0) {
      const targetSet = new Set(session.deviceIds);
      let used = 0;
      let total = 0;
      let anyVram = false;
      for (const p of opts.devicePlugins) {
        if (!p.telemetry) continue;
        const rows = await p.telemetry().catch(() => []);
        for (const row of rows) {
          if (!targetSet.has(row.id)) continue;
          if (typeof row.memoryUsedBytes === "number" && Number.isFinite(row.memoryUsedBytes)) {
            used += row.memoryUsedBytes;
            anyVram = true;
            if (typeof row.memoryFreeBytes === "number" && Number.isFinite(row.memoryFreeBytes)) {
              total += row.memoryUsedBytes + row.memoryFreeBytes;
            }
          }
        }
      }
      if (anyVram) {
        vramUsedBytes = used;
        if (total > 0) vramTotalBytes = total;
      }
    }
    const frame: NotebookIoEnvelope = {
      v: 1,
      kind: "kernel.telemetry",
      sessionId: session.sessionId,
      at: curMs,
      state: session.state,
      ...(vramUsedBytes !== undefined ? { vramUsedBytes } : {}),
      ...(vramTotalBytes !== undefined ? { vramTotalBytes } : {}),
      idleSec,
      lastActivityAt: session.lastActivityAt,
    };
    await opts.notebookBus.publishOut(session.sessionId, frame).catch((err) => {
      opts.onError?.(err, "nb_telemetry");
    });
  };

  const teardownSession = async (
    session: ActiveSession,
    reason: "stopped" | "idle_timeout" | "kernel_exited" | "runner_shutdown" | "error",
    detail?: string,
  ): Promise<void> => {
    if (session.stopPromise) return session.stopPromise;
    session.stopping = true;
    session.state = "stopped";
    notifyIdleWaiters(session);
    if (session.restartWaiter) {
      session.restartWaiter.reject(new Error(`Session stopped (${reason})`));
      session.restartWaiter = null;
    }

    const work = (async () => {
      sessions.delete(session.sessionId);
      syncIdleWatchdogTimer();
      if (session.telemetryTimer) {
        clearInterval(session.telemetryTimer);
        session.telemetryTimer = null;
      }
      try {
        if (session.inSub) {
          const u = session.inSub;
          session.inSub = null;
          await (typeof u === "function" ? u() : u.unsubscribe());
        }
      } catch (err) {
        opts.onError?.(err, "nb_unsub_in");
      }
      try {
        session.bridge.sendControl({ type: "shutdown", restart: false });
      } catch {
        // Ignore write error if bridge already closed.
      }
      try {
        await session.detached.stop(3_000);
      } catch (err) {
        opts.onError?.(err, "nb_stop_detached");
      }
      try {
        await session.bridge.close();
      } catch (err) {
        opts.onError?.(err, "nb_close_bridge");
      }
      if (session.egressProxy) {
        await session.egressProxy.close().catch((err) => opts.onError?.(err, "nb_close_egress"));
      }
      await session.zone.destroy().catch((err) => opts.onError?.(err, "nb_destroy_zone"));
      await session.alloc.release().catch((err) => opts.onError?.(err, "nb_release_device"));
      if (session.prepared) {
        await session.prepared.release().catch((err) => opts.onError?.(err, "nb_release_runtime"));
      }
      // Clean per-session ipc/scratch/repo/ephemeral workspace (persistent volumes and host
      // <workRoot>/nb-workspaces/<notebookId> live outside sessionDir and are preserved!).
      await fs.rm(session.sessionDir, { recursive: true, force: true }).catch(() => {});

      const stoppedFrame: NotebookIoEnvelope = {
        v: 1,
        kind: "session.stopped",
        sessionId: session.sessionId,
        at: now(),
        reason,
        ...(detail ? { detail } : {}),
      };
      await opts.notebookBus.publishOut(session.sessionId, stoppedFrame).catch(() => {});
      opts.onSessionChanged?.();
    })();
    session.stopPromise = work;
    return work;
  };

  const failReply = (
    reqId: string,
    errorCode: NotebookCtrlErrorCode,
    error: string,
    sessionId?: string,
  ): NotebookCtrlReply => ({
    reqId,
    ok: false,
    machineId: opts.machineId,
    bootId: opts.bootId,
    ...(sessionId ? { sessionId } : {}),
    errorCode,
    error,
  });

  const handleStart = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.start" }>,
  ): Promise<NotebookCtrlReply> => {
    let sessionId: string;
    let notebookId: string;
    try {
      sessionId = safeToken(cmd.sessionId, "sessionId");
      notebookId = safeToken(cmd.notebookId, "notebookId");
    } catch (err) {
      return failReply(
        cmd.reqId,
        "INVALID_REQUEST",
        err instanceof Error ? err.message : String(err),
        cmd.sessionId,
      );
    }

    if (sessions.has(sessionId)) {
      return failReply(
        cmd.reqId,
        "RUNNER_BUSY",
        `Notebook session '${sessionId}' is already active on this runner`,
        sessionId,
      );
    }

    const kernelSpec = (cmd.kernelSpec?.trim() || "python3").trim();
    if (!SAFE_KERNEL_SPEC_RE.test(kernelSpec)) {
      return failReply(
        cmd.reqId,
        "INVALID_REQUEST",
        `Invalid kernelSpec '${kernelSpec}'`,
        sessionId,
      );
    }

    if (cmd.networkMode === "egress" && opts.runtimePolicy?.allowNotebookEgress !== true) {
      return failReply(
        cmd.reqId,
        "EGRESS_DENIED",
        "Notebook egress is disabled by runner policy (allowNotebookEgress: false).",
        sessionId,
      );
    }

    const requestedImage =
      cmd.image?.trim() ||
      opts.runtimePolicy?.defaultNotebookImage?.trim() ||
      (isContainerWall ? DEFAULT_NOTEBOOK_IMAGE : wallWithMeta.defaultImage);

    if (isContainerWall && opts.runtimePolicy?.imagePolicyMode === "allowlist" && requestedImage) {
      const allowed = opts.runtimePolicy.allowedImages ?? [];
      if (!allowed.some((pat) => matchImageGlob(requestedImage, pat))) {
        return failReply(
          cmd.reqId,
          "IMAGE_DENIED",
          `Notebook image '${requestedImage}' is not permitted by runner allowlist policy.`,
          sessionId,
        );
      }
    }

    let workspaceVolume: string | undefined;
    if (cmd.workspaceMode === "persistent") {
      if (cmd.workspaceVolume) {
        if (!isSafeNotebookWorkspaceVolumeName(cmd.workspaceVolume)) {
          return failReply(
            cmd.reqId,
            "INVALID_REQUEST",
            `Invalid notebook workspace volume name '${cmd.workspaceVolume}'`,
            sessionId,
          );
        }
        workspaceVolume = cmd.workspaceVolume;
      } else {
        workspaceVolume = buildNotebookWorkspaceVolumeName(notebookId);
      }
    }

    const sessionDir = path.join(opts.workRoot, "nb", sessionId);
    const ipcDir = path.join(sessionDir, "ipc");
    const scratchDir = path.join(sessionDir, "scratch");
    const egressDir = path.join(sessionDir, "egress");
    const workspaceDir =
      !isContainerWall && cmd.workspaceMode === "persistent"
        ? path.join(opts.workRoot, "nb-workspaces", notebookId)
        : path.join(sessionDir, "workspace");

    let alloc: AllocatedDevices | null = null;
    let prepared: PreparedRuntime | null = null;
    let egressProxy: NotebookEgressProxy | null = null;
    let bridge: NotebookBridgeServer | null = null;
    let zone: ContainerZone | null = null;
    let detached: ContainerDetachedHandle | null = null;
    let inSub: RunnerUnsubscribe | null = null;
    let bridgeAuthToken = "";

    const rollback = async () => {
      if (inSub) {
        await Promise.resolve(typeof inSub === "function" ? inSub() : inSub.unsubscribe()).catch(
          () => {},
        );
      }
      if (detached) await detached.stop(1_000).catch(() => {});
      if (bridge) await bridge.close().catch(() => {});
      if (egressProxy) await egressProxy.close().catch(() => {});
      if (zone) await zone.destroy().catch(() => {});
      if (alloc) await alloc.release().catch(() => {});
      if (prepared) await prepared.release().catch(() => {});
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    };

    try {
      // Keep parent sessionDir strictly 0700 on host so other local host users can never
      // traverse into per-session sockets or workspaces; inside container walls, ipcDir/egressDir
      // are bind-mounted into the container so non-root container UIDs (e.g. jovyan UID 1000)
      // need 0755 dir + 0666 socket (still authenticated by the 32-byte constant-time bridge token).
      await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
      await fs.chmod(sessionDir, 0o700);
      const ipcDirMode = isContainerWall ? 0o755 : 0o700;
      const sockMode = isContainerWall ? 0o666 : 0o660;
      await fs.mkdir(ipcDir, { recursive: true, mode: ipcDirMode });
      await fs.chmod(ipcDir, ipcDirMode);
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(workspaceDir, { recursive: true });
      if (isContainerWall && !workspaceVolume) {
        await fs.chmod(workspaceDir, 0o777).catch(() => {});
      }

      // 1. Optional Run champion :ro checkout (always revoking/dropping jobToken immediately).
      let repoDir: string | undefined;
      if (cmd.attachRun) {
        repoDir = path.join(sessionDir, "repo");
        const resolvedRepoUrl = resolveJobRepoUrl(
          cmd.attachRun.repoUrl,
          opts.controlUrl,
          opts.forceControlGitProxy,
        );
        try {
          await fetchCommit({
            repoUrl: resolvedRepoUrl,
            commitRef: cmd.attachRun.commitRef,
            jobToken: cmd.attachRun.jobToken,
            targetDir: repoDir,
          });
        } finally {
          await opts.onGitTokenRevoked?.({
            jobToken: cmd.attachRun.jobToken,
            sessionId,
            runId: cmd.attachRun.runId,
          });
        }
      }

      // 2. Optional image & :ro artifact/ML model mounts via RuntimeProvisioner.
      if (isContainerWall || (cmd.mounts && cmd.mounts.length > 0)) {
        try {
          prepared = await opts.provisioner.prepare({
            jobId: `nb:${sessionId}`,
            runtime: {
              ...(requestedImage ? { image: requestedImage } : {}),
              ...(cmd.mounts?.length ? { mounts: cmd.mounts } : {}),
              ...(cmd.artifactPrepToken ? { artifactPrepToken: cmd.artifactPrepToken } : {}),
              ...(cmd.controlUrl ? { controlUrl: cmd.controlUrl } : {}),
              ...(cmd.env ? { env: cmd.env } : {}),
            },
            skipImage: !isContainerWall,
          });
        } catch (err) {
          await rollback();
          const detail = err instanceof Error ? err.message : String(err);
          return failReply(
            cmd.reqId,
            isImagePolicyError(err) ? "IMAGE_DENIED" : "WALL_FAILED",
            detail,
            sessionId,
          );
        }
      }

      // 3. Coordinated whole/fractional device allocation.
      try {
        alloc = await allocNotebookDevices(cmd.deviceIds, sessionId, cmd.milliShare, cmd.exclusive);
      } catch (err) {
        await rollback();
        const detail = err instanceof Error ? err.message : String(err);
        return failReply(
          cmd.reqId,
          isTransientDeviceBusyError(err) ? "RUNNER_BUSY" : "INVALID_REQUEST",
          detail,
          sessionId,
        );
      }

      // 4. Optional runner-hosted SSRF-filtering egress proxy (container still stays --network=none!).
      let egressSockPath: string | undefined;
      if (cmd.networkMode === "egress" && opts.runtimePolicy?.allowNotebookEgress === true) {
        await fs.mkdir(egressDir, { recursive: true, mode: ipcDirMode });
        await fs.chmod(egressDir, ipcDirMode);
        egressSockPath = path.join(egressDir, "egress.sock");
        egressProxy = await startNotebookEgressProxy({
          socketPath: egressSockPath,
          dirMode: ipcDirMode,
          socketMode: sockMode,
          allowedDomains: opts.runtimePolicy.allowedNotebookEgressDomains,
          resolveHost: opts.egressResolveHost,
          dialTarget: opts.egressDialTarget,
        });
      }

      // 5. Build read-only mounts + Wall zone.
      const readOnlyMounts: P.ReadOnlyMount[] = [
        ...alloc.readOnlyMounts,
        ...(prepared?.mounts ?? []),
        ...(repoDir ? [{ kind: "bind" as const, source: repoDir, target: "/workspace/repo" }] : []),
        ...(isContainerWall
          ? [
              {
                kind: "bind" as const,
                source: bridgeScriptPath,
                target: "/opt/thermite-nb/bridge.py",
              },
            ]
          : []),
      ];

      const effectiveImage = prepared?.image ?? requestedImage;
      const zoneSpec: P.ZoneSpec = {
        runId: `nb-${notebookId}`,
        laneId: sessionId,
        workspaceDir,
        scratchDir,
        ...(effectiveImage ? { image: effectiveImage } : {}),
        ...(alloc.containerDevices.length ? { devices: alloc.containerDevices } : {}),
        ...(alloc.containerGroups.length ? { groups: alloc.containerGroups } : {}),
        ...(readOnlyMounts.length ? { readOnlyMounts } : {}),
        ...(alloc.deviceSocketMounts.length
          ? { deviceSocketMounts: alloc.deviceSocketMounts }
          : {}),
        bridgeSocketMount: { hostDir: ipcDir, containerPath: "/run/thermite-nb" },
        ...(isContainerWall && workspaceVolume
          ? { workspaceVolume: { volumeName: workspaceVolume, containerPath: "/workspace" } }
          : {}),
        ...(egressSockPath
          ? {
              egressProxySocket: {
                hostPath: egressSockPath,
                containerPath: "/run/thermite-nb/egress.sock",
              },
            }
          : {}),
        limits: {
          memoryMb: Math.max(256, Math.round(cmd.memoryMb ?? 2048)),
          diskMb: 2048,
          ...(cmd.cpuCores && cmd.cpuCores > 0 ? { cpuCores: cmd.cpuCores } : {}),
          maxProcs: 1024,
          timeoutMs: 30_000,
        },
      };

      try {
        zone = (await opts.wall.createZone(zoneSpec)) as ContainerZone;
      } catch (err) {
        await rollback();
        return failReply(
          cmd.reqId,
          "WALL_FAILED",
          err instanceof Error ? err.message : String(err),
          sessionId,
        );
      }

      const pythonBin = isContainerWall
        ? "python3"
        : opts.runtimePolicy?.notebookPythonBin?.trim() || "python3";

      const effectiveAllocEnv = remapContainerCudaEnv(
        alloc.env,
        alloc.containerDevices,
        opts.wall.capabilities.boundary,
      );
      const baseEnv: Record<string, string> = {
        ...(isContainerWall
          ? {
              JUPYTER_RUNTIME_DIR: "/tmp/jupyter-runtime",
              JUPYTER_DATA_DIR: "/tmp/jupyter-data",
              IPYTHONDIR: "/tmp/ipython",
              MPLCONFIGDIR: "/tmp/matplotlib",
              XDG_CACHE_HOME: "/tmp/.cache",
            }
          : {}),
        ...effectiveAllocEnv,
        ...(prepared?.env ?? {}),
        ...(cmd.mounts?.length ? { HF_HUB_OFFLINE: "1" } : {}),
        ...(repoDir && !isContainerWall ? { THERMITE_NB_REPO_DIR: repoDir } : {}),
        ...(cmd.env ?? {}),
      };
      delete baseEnv.THERMITE_NB_BRIDGE_TOKEN;

      // 6. Fast (< 500 ms) ipykernel / jupyter_client preflight.
      const runtimeLabel = isContainerWall ? `image '${effectiveImage ?? "default"}'` : "host";
      if (typeof zone.exec === "function") {
        const preflightArgv =
          kernelSpec === "python3"
            ? [pythonBin, "-c", PYTHON_PREFLIGHT_DEFAULT]
            : [pythonBin, "-c", PYTHON_PREFLIGHT_NAMED, kernelSpec];
        let preflightRes: P.ZoneExecResult;
        try {
          preflightRes = await zone.exec(preflightArgv, {
            timeoutMs: preflightTimeoutMs,
            env: baseEnv,
          });
        } catch (err) {
          await rollback();
          const detail = err instanceof Error ? err.message : String(err);
          return failReply(
            cmd.reqId,
            "KERNEL_SPEC_MISSING",
            `Python kernel runtime unavailable in ${runtimeLabel} (${detail}). Select an image with python3, ipykernel, and jupyter_client (default: ${DEFAULT_NOTEBOOK_IMAGE}).`,
            sessionId,
          );
        }
        if (preflightRes.exitCode !== 0) {
          await rollback();
          const stderr = (preflightRes.stderr || preflightRes.stdout).trim().slice(0, 240);
          return failReply(
            cmd.reqId,
            "KERNEL_SPEC_MISSING",
            `Kernel spec '${kernelSpec}' requires ipykernel and jupyter_client in ${runtimeLabel} (${stderr || `exit ${String(preflightRes.exitCode)}`}). Install with: pip install ipykernel jupyter_client (or use ${DEFAULT_NOTEBOOK_IMAGE}).`,
            sessionId,
          );
        }
      }

      // 7. Start runner-side Unix domain socket bridge server with 32-byte per-session token.
      const bridgeSockPath = path.join(ipcDir, "bridge.sock");
      const authToken = randomBytes(32).toString("hex");
      bridgeAuthToken = authToken;
      let activeSessionRef: ActiveSession | null = null;
      let resolveReady!: (info: { kernelPid?: number }) => void;
      let rejectReady!: (err: { code: NotebookCtrlErrorCode; message: string }) => void;
      let readySettled = false;
      const readyPromise = new Promise<{ kernelPid?: number }>((res, rej) => {
        resolveReady = (info) => {
          if (readySettled) return;
          readySettled = true;
          res(info);
        };
        rejectReady = (err) => {
          if (readySettled) return;
          readySettled = true;
          rej(err);
        };
      });

      const onBridgeEvent = (ev: BridgeInboundEvent) => {
        if (ev.type === "ready") {
          resolveReady({ kernelPid: ev.kernelPid });
          if (activeSessionRef && ev.kernelPid) {
            activeSessionRef.kernelPid = ev.kernelPid;
          }
          return;
        }
        if (ev.type === "error") {
          const code: NotebookCtrlErrorCode =
            ev.code === "KERNEL_SPEC_MISSING"
              ? "KERNEL_SPEC_MISSING"
              : ev.code === "KERNEL_START_TIMEOUT"
                ? "TIMEOUT"
                : "INTERNAL";
          rejectReady({ code, message: ev.detail });
          return;
        }
        const sess = activeSessionRef;
        if (!sess || sess.stopping) return;

        if (ev.type === "restarted") {
          if (ev.kernelPid) sess.kernelPid = ev.kernelPid;
          sess.state = "idle";
          sess.lastActivityAt = now();
          notifyIdleWaiters(sess);
          if (sess.restartWaiter) {
            const waiter = sess.restartWaiter;
            sess.restartWaiter = null;
            waiter.resolve(ev.kernelPid);
          }
          return;
        }
        if (ev.type === "kernel_died") {
          void teardownSession(sess, "kernel_exited", "Kernel process exited unexpectedly").catch(
            (err) => opts.onError?.(err, "nb_kernel_died"),
          );
          return;
        }
        if (ev.type === "msg") {
          const msg: JupyterWireMessage = ev.msg;
          sess.lastActivityAt = now();
          if (msg.channel === "iopub" && msg.header.msg_type === "status") {
            const execState = msg.content.execution_state;
            if (execState === "busy") {
              sess.state = "busy";
            } else if (execState === "idle") {
              sess.state = "idle";
              notifyIdleWaiters(sess);
            }
          }
          const envelope: NotebookIoEnvelope = {
            v: 1,
            kind: "jupyter",
            sessionId,
            channel: msg.channel,
            header: msg.header,
            parent_header: msg.parent_header,
            metadata: msg.metadata,
            content: msg.content,
            ...(msg.buffers?.length ? { buffersB64: msg.buffers } : {}),
          };
          void opts.notebookBus.publishOut(sessionId, envelope).catch((err) => {
            opts.onError?.(err, "nb_publish_out");
          });
        }
      };

      bridge = await createNotebookBridgeServer({
        socketPath: bridgeSockPath,
        authToken,
        dirMode: ipcDirMode,
        socketMode: sockMode,
        now,
        onEvent: onBridgeEvent,
        onDisconnect: (err) => {
          rejectReady({
            code: "INTERNAL",
            message: err
              ? `Bridge disconnected: ${err.message}`
              : "Bridge disconnected before ready",
          });
          if (activeSessionRef && !activeSessionRef.stopping) {
            void teardownSession(
              activeSessionRef,
              "kernel_exited",
              "Bridge connection closed",
            ).catch((e) => opts.onError?.(e, "nb_bridge_disconnect"));
          }
        },
      });

      // 8. Launch in-wall bridge.py (container or host wall).
      const bridgeArgv = isContainerWall
        ? [
            pythonBin,
            "/opt/thermite-nb/bridge.py",
            "--sock",
            "/run/thermite-nb/bridge.sock",
            "--kernel",
            kernelSpec,
            ...(egressSockPath ? ["--egress-sock", "/run/thermite-nb/egress.sock"] : []),
          ]
        : [
            pythonBin,
            bridgeScriptPath,
            "--sock",
            bridgeSockPath,
            "--kernel",
            kernelSpec,
            ...(egressSockPath ? ["--egress-sock", egressSockPath] : []),
          ];

      const launchEnv: Record<string, string> = {
        ...baseEnv,
        THERMITE_NB_BRIDGE_TOKEN: authToken,
      };
      const containerLabels: Record<string, string> = {
        "thermite.managed": "true",
        "thermite.kind": "notebook_kernel",
        "thermite.boot_id": opts.bootId,
        "thermite.session_id": sessionId,
        "thermite.notebook_id": notebookId,
      };

      if (typeof zone.startDetached === "function") {
        detached = await zone.startDetached(bridgeArgv, {
          env: launchEnv,
          labels: containerLabels,
          onExit: ({ exitCode, signal }) => {
            rejectReady({
              code: "INTERNAL",
              message: `Bridge process exited early (code=${String(exitCode)}, signal=${String(signal)})`,
            });
            if (activeSessionRef && !activeSessionRef.stopping) {
              void teardownSession(
                activeSessionRef,
                "kernel_exited",
                `Bridge exited (code=${String(exitCode)})`,
              ).catch((e) => opts.onError?.(e, "nb_exit"));
            }
          },
        });
      } else if (typeof zone.exec === "function") {
        const ac = new AbortController();
        let exited = false;
        const execDone = zone
          .exec(bridgeArgv, { env: launchEnv, signal: ac.signal })
          .then((res) => {
            exited = true;
            rejectReady({
              code: "INTERNAL",
              message: `Bridge exited early (code=${String(res.exitCode)})`,
            });
          })
          .catch((err) => {
            exited = true;
            rejectReady({
              code: "INTERNAL",
              message: err instanceof Error ? err.message : String(err),
            });
          });
        detached = {
          isRunning: async () => !exited,
          stop: async () => {
            ac.abort("session_stopped");
            await Promise.race([execDone, new Promise((r) => setTimeout(r, 1_000))]);
          },
        };
      } else {
        throw new Error(`Wall ${opts.wall.id} does not support detached execution`);
      }

      // Wait for bridge.py to authenticate, scrub env, start kernel, and send "ready".
      let readyTimer: NodeJS.Timeout | undefined;
      const readyInfo = await Promise.race([
        readyPromise,
        new Promise<never>((_res, rej) => {
          readyTimer = setTimeout(() => {
            rej({
              code: "TIMEOUT" as const,
              message: `Kernel '${kernelSpec}' did not become ready within ${kernelReadyTimeoutMs}ms`,
            });
          }, kernelReadyTimeoutMs);
          readyTimer.unref?.();
        }),
      ]).finally(() => {
        if (readyTimer) clearTimeout(readyTimer);
      });

      const idleTimeoutSec =
        typeof cmd.idleTimeoutSec === "number" &&
        Number.isFinite(cmd.idleTimeoutSec) &&
        cmd.idleTimeoutSec >= 0
          ? Math.floor(cmd.idleTimeoutSec)
          : DEFAULT_NOTEBOOK_IDLE_TIMEOUT_SEC;

      const session: ActiveSession = {
        sessionId,
        notebookId,
        kernelSpec,
        deviceIds: [...cmd.deviceIds],
        milliShare: cmd.milliShare,
        workspaceMode: cmd.workspaceMode,
        workspaceDir,
        ...(workspaceVolume ? { workspaceVolume } : {}),
        sessionDir,
        pythonBin,
        isContainer: isContainerWall,
        idleTimeoutSec,
        state: "idle",
        lastActivityAt: now(),
        ...(readyInfo.kernelPid !== undefined ? { kernelPid: readyInfo.kernelPid } : {}),
        stopping: false,
        zone,
        detached,
        bridge,
        egressProxy,
        alloc,
        prepared,
        inSub: null,
        telemetryTimer: null,
        idleWaiters: new Set(),
        restartWaiter: null,
      };
      activeSessionRef = session;

      // 9. Subscribe to inbound Jupyter frames on t.machine.<m>.nb.<sid>.in before registering session.
      inSub = await opts.notebookBus.subscribeIn(sessionId, (envelope) => {
        if (session.stopping || envelope.kind !== "jupyter") return;
        if (
          envelope.channel !== "shell" &&
          envelope.channel !== "control" &&
          envelope.channel !== "stdin"
        ) {
          return;
        }
        session.lastActivityAt = now();
        session.bridge.sendMessage({
          channel: envelope.channel,
          header: envelope.header,
          parent_header: envelope.parent_header,
          metadata: envelope.metadata,
          content: envelope.content,
          ...(envelope.buffersB64?.length ? { buffers: envelope.buffersB64 } : {}),
        });
      });
      session.inSub = inSub;
      sessions.set(sessionId, session);

      // 10. Start per-session telemetry + lazy idle watchdog.
      session.telemetryTimer = setInterval(() => {
        void emitTelemetry(session);
      }, telemetryIntervalMs);
      session.telemetryTimer.unref?.();
      syncIdleWatchdogTimer();
      opts.onSessionChanged?.();

      return {
        reqId: cmd.reqId,
        ok: true,
        machineId: opts.machineId,
        bootId: opts.bootId,
        sessionId,
        wallId: opts.wall.id,
        ...(effectiveImage ? { image: effectiveImage } : {}),
        ...(prepared?.imageDigest ? { imageDigest: prepared.imageDigest } : {}),
        kernelSpec,
        state: session.state,
      };
    } catch (err) {
      let capturedLogs = "";
      if (detached && typeof detached.logs === "function") {
        try {
          const rawLogs = await detached.logs(30);
          const scrubbed =
            bridgeAuthToken && rawLogs
              ? rawLogs.replaceAll(bridgeAuthToken, "[redacted]")
              : rawLogs;
          const lines = scrubbed
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          capturedLogs = lines.slice(-3).join(" | ").slice(0, 320);
        } catch {
          // Best-effort diagnostics before rollback removes the container.
        }
      }
      await rollback();
      const baseCode: NotebookCtrlErrorCode =
        err && typeof err === "object" && "code" in err && "message" in err
          ? (err as { code: NotebookCtrlErrorCode }).code
          : "INTERNAL";
      const baseMsg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : err instanceof Error
            ? err.message
            : String(err);
      const finalMsg =
        capturedLogs && !baseMsg.includes(capturedLogs) ? `${baseMsg} (${capturedLogs})` : baseMsg;
      return failReply(cmd.reqId, baseCode, finalMsg, sessionId);
    }
  };

  const handleStop = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.stop" }>,
  ): Promise<NotebookCtrlReply> => {
    const session = sessions.get(cmd.sessionId);
    if (!session) {
      return {
        reqId: cmd.reqId,
        ok: true,
        machineId: opts.machineId,
        bootId: opts.bootId,
        sessionId: cmd.sessionId,
        state: "stopped",
      };
    }
    const reason = cmd.reason === "idle_timeout" ? "idle_timeout" : "stopped";
    await teardownSession(session, reason, cmd.reason);
    return {
      reqId: cmd.reqId,
      ok: true,
      machineId: opts.machineId,
      bootId: opts.bootId,
      sessionId: cmd.sessionId,
      state: "stopped",
    };
  };

  const handleRestart = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.restart" }>,
  ): Promise<NotebookCtrlReply> => {
    const session = sessions.get(cmd.sessionId);
    if (!session || session.stopping) {
      return failReply(
        cmd.reqId,
        "NOT_FOUND",
        `Notebook session '${cmd.sessionId}' not found`,
        cmd.sessionId,
      );
    }
    session.state = "restarting";
    session.lastActivityAt = now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const restarted = new Promise<number | undefined>((resolve, reject) => {
        session.restartWaiter = { resolve, reject };
        timer = setTimeout(() => {
          if (session.restartWaiter) {
            session.restartWaiter = null;
            reject(new Error(`Kernel restart timed out after ${kernelReadyTimeoutMs}ms`));
          }
        }, kernelReadyTimeoutMs);
        timer.unref?.();
      });
      if (!session.bridge.sendControl({ type: "restart" })) {
        session.restartWaiter = null;
        return failReply(cmd.reqId, "INTERNAL", "Bridge connection is not writable", cmd.sessionId);
      }
      await restarted;
      return {
        reqId: cmd.reqId,
        ok: true,
        machineId: opts.machineId,
        bootId: opts.bootId,
        sessionId: cmd.sessionId,
        state: session.state,
      };
    } catch (err) {
      session.state = "idle";
      return failReply(
        cmd.reqId,
        "TIMEOUT",
        err instanceof Error ? err.message : String(err),
        cmd.sessionId,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const handleInterrupt = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.interrupt" }>,
  ): Promise<NotebookCtrlReply> => {
    const session = sessions.get(cmd.sessionId);
    if (!session || session.stopping) {
      return failReply(
        cmd.reqId,
        "NOT_FOUND",
        `Notebook session '${cmd.sessionId}' not found`,
        cmd.sessionId,
      );
    }
    session.lastActivityAt = now();

    // 1. Send Jupyter v5.3 control channel interrupt_request first.
    session.bridge.sendMessage({
      channel: "control",
      header: {
        msg_id: randomUUID(),
        msg_type: "interrupt_request",
        session: session.sessionId,
        username: "thermite",
        date: new Date(now()).toISOString(),
        version: "5.3",
      },
      parent_header: {},
      metadata: {},
      content: {},
    });

    // 2. If kernel is busy, wait up to interruptFallbackMs (default 3s) for idle, then fall back to SIGINT.
    if (session.state === "busy") {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          session.idleWaiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, interruptFallbackMs);
        timer.unref?.();
        session.idleWaiters.add(finish);
      });
      if (session.state === "busy" && !session.stopping) {
        session.bridge.sendControl({ type: "interrupt" });
        await session.detached.interrupt?.(session.kernelPid).catch((err) => {
          opts.onError?.(err, "nb_interrupt_sigint");
        });
      }
    }

    return {
      reqId: cmd.reqId,
      ok: true,
      machineId: opts.machineId,
      bootId: opts.bootId,
      sessionId: cmd.sessionId,
      state: session.state,
    };
  };

  const handleFilesList = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.files_list" }>,
  ): Promise<NotebookCtrlReply> => {
    const session = sessions.get(cmd.sessionId);
    if (!session || session.stopping) {
      return failReply(
        cmd.reqId,
        "NOT_FOUND",
        `Notebook session '${cmd.sessionId}' not found`,
        cmd.sessionId,
      );
    }
    try {
      const subPath = sanitizeSubPath(cmd.path);
      const maxDepth = Math.max(
        0,
        Math.min(
          MAX_NOTEBOOK_FILES_LIST_DEPTH,
          Math.floor(cmd.maxDepth ?? MAX_NOTEBOOK_FILES_LIST_DEPTH),
        ),
      );
      const maxEntries = Math.max(
        1,
        Math.min(
          MAX_NOTEBOOK_FILES_LIST_ENTRIES,
          Math.floor(cmd.maxEntries ?? MAX_NOTEBOOK_FILES_LIST_ENTRIES),
        ),
      );
      if (session.isContainer && session.workspaceMode === "persistent" && session.detached.exec) {
        const res = await session.detached.exec(
          [
            session.pythonBin,
            "-c",
            CONTAINER_FILES_LIST_PY,
            subPath,
            String(maxDepth),
            String(maxEntries),
          ],
          { timeoutMs: 5_000 },
        );
        if (res.exitCode !== 0) {
          return failReply(
            cmd.reqId,
            "INVALID_REQUEST",
            res.stderr.trim() || `Failed to list workspace files (exit ${String(res.exitCode)})`,
            cmd.sessionId,
          );
        }
        const parsed = JSON.parse(res.stdout) as {
          files?: NotebookWorkspaceFileEntry[];
          truncated?: boolean;
        };
        return {
          reqId: cmd.reqId,
          ok: true,
          machineId: opts.machineId,
          bootId: opts.bootId,
          sessionId: cmd.sessionId,
          files: parsed.files ?? [],
          truncated: parsed.truncated === true,
        };
      }
      const listed = await listWorkspaceFilesSafe(session.workspaceDir, {
        subPath,
        maxDepth,
        maxEntries,
      });
      return {
        reqId: cmd.reqId,
        ok: true,
        machineId: opts.machineId,
        bootId: opts.bootId,
        sessionId: cmd.sessionId,
        files: listed.files,
        truncated: listed.truncated,
      };
    } catch (err) {
      return failReply(
        cmd.reqId,
        "INVALID_REQUEST",
        err instanceof Error ? err.message : String(err),
        cmd.sessionId,
      );
    }
  };

  const handleResetWorkspace = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.reset_workspace" }>,
  ): Promise<NotebookCtrlReply> => {
    let notebookId: string;
    try {
      notebookId = safeToken(cmd.notebookId, "notebookId");
    } catch (err) {
      return failReply(
        cmd.reqId,
        "INVALID_REQUEST",
        err instanceof Error ? err.message : String(err),
      );
    }

    if (cmd.workspaceVolume && !isSafeNotebookWorkspaceVolumeName(cmd.workspaceVolume)) {
      return failReply(
        cmd.reqId,
        "INVALID_REQUEST",
        `Invalid notebook workspace volume name '${cmd.workspaceVolume}'`,
      );
    }

    // Stop any running sessions for this notebook first.
    for (const session of [...sessions.values()]) {
      if (session.notebookId === notebookId) {
        await teardownSession(session, "stopped", "workspace_reset");
      }
    }

    const volumeName = cmd.workspaceVolume ?? buildNotebookWorkspaceVolumeName(notebookId);
    try {
      if (isContainerWall) {
        const engine = await detectEngine();
        if (engine) {
          await removeNotebookWorkspaceVolume(engine, execRunner, volumeName);
        }
      }
      const hostWsDir = path.join(opts.workRoot, "nb-workspaces", notebookId);
      await fs.rm(hostWsDir, { recursive: true, force: true });
      return {
        reqId: cmd.reqId,
        ok: true,
        machineId: opts.machineId,
        bootId: opts.bootId,
        removed: true,
      };
    } catch (err) {
      return failReply(cmd.reqId, "INTERNAL", err instanceof Error ? err.message : String(err));
    }
  };

  const handleReconcile = async (
    cmd: Extract<NotebookCtrlCommand, { type: "session.reconcile" }>,
  ): Promise<NotebookCtrlReply> => {
    const filter = cmd.sessionIds?.length ? new Set(cmd.sessionIds) : null;
    const live: NotebookReconciledSession[] = [];
    for (const session of [...sessions.values()]) {
      if (session.stopping) continue;
      const running = await session.detached.isRunning().catch(() => false);
      if (!running) {
        await teardownSession(session, "kernel_exited", "Detected dead kernel during reconcile");
        continue;
      }
      if (filter && !filter.has(session.sessionId)) continue;
      live.push({
        sessionId: session.sessionId,
        notebookId: session.notebookId,
        state: session.state,
        bootId: opts.bootId,
        lastActivityAt: session.lastActivityAt,
        deviceIds: session.deviceIds,
        milliShare: session.milliShare,
      });
    }
    return {
      reqId: cmd.reqId,
      ok: true,
      machineId: opts.machineId,
      bootId: opts.bootId,
      sessions: live,
    };
  };

  const handleCommand = async (cmd: NotebookCtrlCommand): Promise<NotebookCtrlReply> => {
    switch (cmd.type) {
      case "session.start":
        return handleStart(cmd);
      case "session.stop":
        return handleStop(cmd);
      case "session.restart":
        return handleRestart(cmd);
      case "session.interrupt":
        return handleInterrupt(cmd);
      case "session.files_list":
        return handleFilesList(cmd);
      case "session.reset_workspace":
        return handleResetWorkspace(cmd);
      case "session.reconcile":
        return handleReconcile(cmd);
    }
  };

  return {
    async start() {
      if (started) return;
      started = true;
      stopped = false;
      ctrlSub = await opts.notebookBus.subscribeCtrl(async (cmd) => {
        if (stopped) return;
        let reply: NotebookCtrlReply;
        try {
          reply = await handleCommand(cmd);
        } catch (err) {
          reply = failReply(
            cmd.reqId,
            "INTERNAL",
            err instanceof Error ? err.message : String(err),
          );
        }
        await opts.notebookBus.publishCtrlReply(reply).catch((err) => {
          opts.onError?.(err, "nb_ctrl_reply");
        });
      });
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      if (ctrlSub) {
        const u = ctrlSub;
        ctrlSub = null;
        await Promise.resolve(typeof u === "function" ? u() : u.unsubscribe()).catch(() => {});
      }
      await Promise.allSettled(
        [...sessions.values()].map((s) =>
          teardownSession(s, "runner_shutdown", "Runner shutting down"),
        ),
      );
      sessions.clear();
    },
    handleCommand,
    activeSessionIds: () => [...sessions.keys()],
    hasIdleWatchdogTimer: () => idleTimer !== null,
  };
}
