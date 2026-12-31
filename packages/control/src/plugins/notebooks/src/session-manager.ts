import { randomUUID } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import {
  type CampaignRuntimeMount,
  type ControlState,
  canAdmitJobOnMachine,
  type DomainEvent,
  deriveDeviceLeaseSummary,
  type ExternalMachineLease,
  filterMachinesByIsolationPreference,
  isContainerIsolatedMachine,
  type MachineState,
  type ResourceLease,
} from "@thermite/core/machine";
import type { ArtifactPrepTokenRequest } from "@thermite/core/plugin";
import { evaluatePolicy, type PolicyGrant } from "@thermite/core/policy";
import type {
  ControlBus,
  NotebookAttachRunSpec,
  NotebookCtrlCommand,
  NotebookCtrlErrorCode,
  NotebookCtrlReply,
  NotebookIoEnvelope,
  NotebookJupyterFrame,
  NotebookWorkspaceFileEntry,
  SubscriptionHandle,
} from "../../../bus/control-bus.ts";
import type { NbOutput } from "./nbformat.ts";
import {
  canGrantAccessNotebookRow,
  isGrantScoped,
  type KernelClientKind,
  type KernelSessionRecord,
  type KernelSessionState,
  type NotebookAttachRun,
  type NotebookNetworkMode,
  type NotebookScope,
  type NotebookSummary,
  type NotebooksStore,
  type NotebookWorkspaceMode,
} from "./store.ts";

export const DEFAULT_IDLE_TIMEOUT_SEC = 1800;
export const MAX_CELL_EXECUTE_TIMEOUT_MS = 300_000;
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 15_000;
const GIT_CHECKOUT_TOKEN_TTL_MS = 15 * 60_000;
const ARTIFACT_PREP_TOKEN_TTL_MS = 15 * 60_000;

export type NotebooksPluginDeps = Readonly<{
  getState?: () => ControlState;
  bus?: ControlBus;
  getExternalMachineLeases?: (machineId?: string) => readonly ExternalMachineLease[];
  issueGitReadToken?: (opts: {
    jobId: string;
    machineId: string;
    repoId: string;
    ttlMs?: number;
  }) => string;
  revokeGitReadToken?: (token: string) => void;
  resolveRunRepo?: (
    runId: string,
  ) =>
    | Promise<{ repoId: string; repoUrl: string } | null>
    | { repoId: string; repoUrl: string }
    | null;
  issueArtifactPrepToken?: (
    providerId: string,
    req: ArtifactPrepTokenRequest,
  ) => Promise<string | null>;
  revokeArtifactPrepToken?: (jobId: string) => Promise<void>;
  getMachineNames?: () =>
    | Promise<Readonly<Record<string, string>>>
    | Readonly<Record<string, string>>;
  getControlUrl?: () => string;
  now?: () => number;
  idleCheckIntervalMs?: number;
  audit?: (entry: {
    action: string;
    capability: string;
    principalId: string;
    principalKind: string;
    grantId: string;
    ok: boolean;
    errorCode?: string;
    scope?: Record<string, unknown>;
  }) => Promise<void>;
}>;

export interface StartKernelInput {
  readonly notebookId?: string | null;
  readonly machineId?: string;
  readonly deviceIds?: readonly string[];
  readonly gpuMilliShare?: number;
  readonly cpuCores?: number;
  readonly memoryMb?: number;
  readonly exclusive?: boolean;
  readonly image?: string;
  readonly kernelSpec?: string;
  readonly runnerKernelSpec?: string;
  readonly networkMode?: NotebookNetworkMode;
  readonly workspaceMode?: NotebookWorkspaceMode;
  readonly idleTimeoutSec?: number;
  readonly attachRun?: NotebookAttachRun | null;
  readonly mounts?: readonly CampaignRuntimeMount[];
  readonly clientKind?: KernelClientKind;
  readonly viaWebPairing?: boolean;
  readonly jupyterPath?: string;
  readonly jupyterName?: string;
}

export interface SessionSummaryView extends KernelSessionRecord {
  readonly kernelSpec: string;
  readonly workspaceMode: NotebookWorkspaceMode;
  readonly wallProofDigest?: string;
  readonly imageDigest?: string;
  readonly jupyterPath?: string;
  readonly jupyterName?: string;
  readonly connections: number;
  readonly telemetry?: Readonly<{
    at: number;
    rssBytes?: number;
    vramUsedBytes?: number;
    vramTotalBytes?: number;
    idleSec: number;
  }>;
}

export interface CellExecuteInput {
  readonly code: string;
  readonly cellId?: string;
  readonly timeoutMs?: number;
  readonly storeHistory?: boolean;
  readonly stopOnError?: boolean;
}

export interface CellExecuteResult {
  readonly sessionId: string;
  readonly msgId: string;
  readonly executionCount: number | null;
  readonly status: "ok" | "error" | "abort";
  readonly durationMs: number;
  readonly outputs: readonly NbOutput[];
  readonly error?: Readonly<{
    ename: string;
    evalue: string;
    traceback: readonly string[];
  }>;
  readonly notebookRevision?: number;
}

interface LiveSession {
  record: KernelSessionRecord;
  scopeMeta: Readonly<{
    scope: NotebookScope;
    scopeId: string | null;
    scopeRunIds: readonly string[] | null;
    scopeCampaignIds: readonly string[] | null;
  }> | null;
  resourceLease: ResourceLease;
  kernelSpec: string;
  wallProofDigest?: string;
  imageDigest?: string;
  workspaceMode: NotebookWorkspaceMode;
  workspaceVolume?: string;
  jupyterPath?: string;
  jupyterName?: string;
  previewMode: boolean;
  executionCount: number;
  telemetry?: {
    at: number;
    rssBytes?: number;
    vramUsedBytes?: number;
    vramTotalBytes?: number;
    idleSec: number;
  };
  wsListeners: Set<(env: NotebookIoEnvelope) => void>;
  busUnsub?: SubscriptionHandle;
}

function isActiveState(state: KernelSessionState): boolean {
  return state === "starting" || state === "idle" || state === "busy" || state === "restarting";
}

function isGpuDeviceId(id: string): boolean {
  const lower = id.toLowerCase();
  return !lower.startsWith("cpu");
}

function mapCtrlErrorToThermiteError(
  errorCode: NotebookCtrlErrorCode | undefined,
  message: string,
  machineId: string,
): ThermiteError {
  switch (errorCode) {
    case "RUNNER_BUSY":
      return new ThermiteError("CONFLICT", message, { code: errorCode, machineId });
    case "KERNEL_SPEC_MISSING":
      return new ThermiteError("CONFLICT", message, { code: errorCode, machineId });
    case "WALL_FAILED":
      return new ThermiteError("CONFLICT", message, { code: errorCode, machineId });
    case "IMAGE_DENIED":
    case "EGRESS_DENIED":
      return new ThermiteError("FORBIDDEN", message, { code: errorCode, machineId });
    case "NOT_FOUND":
      return new ThermiteError("NOT_FOUND", message, { code: errorCode, machineId });
    case "INVALID_REQUEST":
      return new ThermiteError("VALIDATION_ERROR", message, { code: errorCode, machineId });
    case "TIMEOUT":
      return new ThermiteError("SERVICE_UNAVAILABLE", message, { code: errorCode, machineId });
    default:
      return new ThermiteError("INTERNAL", message, {
        code: errorCode ?? "INTERNAL",
        machineId,
      });
  }
}

function makeJupyterHeader(msgType: string, sessionId: string, username = "thermite") {
  return {
    msg_id: randomUUID(),
    msg_type: msgType,
    username,
    session: sessionId,
    date: new Date().toISOString(),
    version: "5.3",
  };
}

function evaluatePreviewPython(
  code: string,
  executionCount: number,
): Readonly<{
  stdout?: string;
  result?: string;
  error?: { ename: string; evalue: string; traceback: string[] };
}> {
  const trimmed = code.trim();
  if (!trimmed) return {};
  if (/^\s*raise\s+([A-Za-z_]\w*)\s*\((.*)\)\s*$/.test(trimmed)) {
    const m = trimmed.match(/^\s*raise\s+([A-Za-z_]\w*)\s*\((.*)\)\s*$/);
    const ename = m?.[1] ?? "RuntimeError";
    const evalue = (m?.[2] ?? "").replace(/^['"]|['"]$/g, "");
    return {
      error: {
        ename,
        evalue,
        traceback: [`${ename}: ${evalue}`],
      },
    };
  }
  const printLines: string[] = [];
  const lines = trimmed.split("\n");
  let lastExpr: string | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const pm = line.match(/^print\s*\((.*)\)\s*$/);
    if (pm) {
      const inner = (pm[1] ?? "").trim();
      const unquoted = inner.replace(/^(['"])(.*)\1$/, "$2");
      printLines.push(unquoted);
      lastExpr = null;
    } else {
      lastExpr = line;
    }
  }
  const stdout = printLines.length > 0 ? `${printLines.join("\n")}\n` : undefined;
  if (lastExpr && /^[0-9+\-*/().\s]+$/.test(lastExpr)) {
    const addMatch = lastExpr.match(/^(\d+)\s*\+\s*(\d+)$/);
    if (addMatch) {
      const sum = Number(addMatch[1]) + Number(addMatch[2]);
      return { ...(stdout ? { stdout } : {}), result: String(sum) };
    }
  }
  if (!stdout && lastExpr) {
    return {
      stdout: `[preview-kernel #${executionCount}] ${lastExpr.slice(0, 200)}\n`,
    };
  }
  return stdout ? { stdout } : {};
}

export interface NotebookSessionManager {
  getExternalMachineLeases(machineId?: string): readonly ExternalMachineLease[];
  listSessions(
    grant: PolicyGrant,
    filter?: Readonly<{
      notebookId?: string;
      machineId?: string;
      state?: KernelSessionState;
      activeOnly?: boolean;
    }>,
  ): Promise<SessionSummaryView[]>;
  getSession(grant: PolicyGrant, sessionId: string): Promise<SessionSummaryView>;
  findActiveSessionForNotebook(notebookId: string): SessionSummaryView | null;
  isTargetAdmittable(
    machineId: string,
    deviceIds: readonly string[],
    gpuMilliShare: number,
  ): boolean;
  updateSessionMetadata(
    grant: PolicyGrant,
    sessionId: string,
    patch: Readonly<{ jupyterPath?: string; jupyterName?: string }>,
  ): Promise<SessionSummaryView>;
  startKernel(
    grant: PolicyGrant,
    principalId: string,
    input: StartKernelInput,
  ): Promise<SessionSummaryView>;
  stopKernel(
    grant: PolicyGrant,
    sessionId: string,
    reason?: string,
  ): Promise<{ stopped: true; sessionId: string }>;
  restartKernel(grant: PolicyGrant, sessionId: string): Promise<SessionSummaryView>;
  interruptKernel(
    grant: PolicyGrant,
    sessionId: string,
  ): Promise<{ interrupted: true; sessionId: string }>;
  executeCellSync(
    grant: PolicyGrant,
    principalId: string,
    sessionId: string,
    input: CellExecuteInput,
  ): Promise<CellExecuteResult>;
  listFiles(
    grant: PolicyGrant,
    sessionId: string,
    opts?: Readonly<{ path?: string; maxDepth?: number; maxEntries?: number }>,
  ): Promise<{
    sessionId: string;
    path: string;
    files: readonly NotebookWorkspaceFileEntry[];
    truncated: boolean;
  }>;
  resetWorkspace(
    grant: PolicyGrant,
    notebookId: string,
    opts?: Readonly<{ machineId?: string; forceStop?: boolean; canExecute?: boolean }>,
  ): Promise<{ reset: true; notebookId: string; workspaceVolume: string; queued: boolean }>;
  queueWorkspaceCleanupOnDelete(
    notebookId: string,
    workspaceVolume: string,
    machineId?: string,
  ): Promise<void>;
  sendJupyterFrame(
    grant: PolicyGrant,
    sessionId: string,
    frame: Omit<NotebookJupyterFrame, "v" | "kind" | "sessionId">,
  ): Promise<void>;
  subscribeSessionOutput(
    grant: PolicyGrant,
    sessionId: string,
    listener: (env: NotebookIoEnvelope) => void,
  ): Promise<() => void>;
  assertSessionReadable(grant: PolicyGrant, sessionId: string): Promise<SessionSummaryView>;
  handleDomainEvent(ev: DomainEvent): Promise<void>;
  reconcileOnBoot(): Promise<void>;
  hasIdleTimer(): boolean;
  close(): Promise<void>;
}

export function createNotebookSessionManager(
  store: NotebooksStore,
  deps: NotebooksPluginDeps = {},
): NotebookSessionManager {
  const now = deps.now ?? Date.now;
  const idleCheckIntervalMs = deps.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS;
  const liveSessions = new Map<string, LiveSession>();
  const pendingWorkspaceTombstones = new Map<
    string,
    { notebookId: string; workspaceVolume: string; machineId: string }
  >();
  let idleTimer: ReturnType<typeof setInterval> | null = null;

  function activeSessionsList(): LiveSession[] {
    const out: LiveSession[] = [];
    for (const s of liveSessions.values()) {
      if (isActiveState(s.record.state)) out.push(s);
    }
    return out;
  }

  function maybeClearIdleTimer(): void {
    if (idleTimer && activeSessionsList().length === 0) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  }

  function ensureIdleTimer(): void {
    if (idleTimer || activeSessionsList().length === 0) return;
    idleTimer = setInterval(() => {
      void sweepIdleSessions();
    }, idleCheckIntervalMs);
    idleTimer.unref?.();
  }

  async function sweepIdleSessions(): Promise<void> {
    const nowMs = now();
    const expired: LiveSession[] = [];
    for (const live of activeSessionsList()) {
      if (live.record.idleTimeoutSec <= 0) continue;
      if (live.record.state === "busy") continue;
      const lastMs = Date.parse(live.record.lastActivityAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs >= live.record.idleTimeoutSec * 1000) {
        expired.push(live);
      }
    }
    for (const live of expired) {
      await stopLiveSessionInternal(live, "idle_timeout");
    }
    maybeClearIdleTimer();
  }

  function toView(live: LiveSession): SessionSummaryView {
    return {
      ...live.record,
      kernelSpec: live.kernelSpec,
      workspaceMode: live.workspaceMode,
      ...(live.wallProofDigest ? { wallProofDigest: live.wallProofDigest } : {}),
      ...(live.imageDigest ? { imageDigest: live.imageDigest } : {}),
      ...(live.jupyterPath ? { jupyterPath: live.jupyterPath } : {}),
      ...(live.jupyterName ? { jupyterName: live.jupyterName } : {}),
      connections: live.wsListeners.size,
      ...(live.telemetry ? { telemetry: live.telemetry } : {}),
    };
  }

  function toOfflineView(rec: KernelSessionRecord): SessionSummaryView {
    return {
      ...rec,
      kernelSpec: "python3",
      workspaceMode: "persistent",
      connections: 0,
    };
  }

  async function canGrantAccessSessionRecord(
    grant: PolicyGrant,
    rec: KernelSessionRecord,
    cachedScope?: LiveSession["scopeMeta"],
  ): Promise<boolean> {
    if (!isGrantScoped(grant)) return true;
    if (cachedScope) {
      return canGrantAccessNotebookRow(grant, {
        scope: cachedScope.scope,
        scope_id: cachedScope.scopeId,
        scope_run_ids: cachedScope.scopeRunIds,
        scope_campaign_ids: cachedScope.scopeCampaignIds,
      });
    }
    if (rec.notebookId) {
      const summary = await store.getRawSummaryUnscoped(rec.notebookId);
      if (summary) {
        return canGrantAccessNotebookRow(grant, {
          scope: summary.scope,
          scope_id: summary.scopeId,
          scope_run_ids: summary.scopeRunIds,
          scope_campaign_ids: summary.scopeCampaignIds,
        });
      }
    }
    if (rec.attachRunId) {
      return Boolean(grant.scope?.runIds?.includes(rec.attachRunId));
    }
    return false;
  }

  function getExternalMachineLeases(machineId?: string): readonly ExternalMachineLease[] {
    const out: ExternalMachineLease[] = [];
    for (const live of activeSessionsList()) {
      if (machineId && live.record.machineId !== machineId) continue;
      out.push({
        leaseId: `nb:${live.record.sessionId}`,
        machineId: live.record.machineId,
        resourceLease: live.resourceLease,
      });
    }
    return out;
  }

  function combinedExternalLeasesForMachine(machineId: string): readonly ExternalMachineLease[] {
    const byId = new Map<string, ExternalMachineLease>();
    for (const ext of deps.getExternalMachineLeases?.(machineId) ?? []) {
      byId.set(ext.leaseId, ext);
    }
    for (const own of getExternalMachineLeases(machineId)) {
      byId.set(own.leaseId, own);
    }
    return [...byId.values()];
  }

  function isTargetAdmittable(
    machineId: string,
    deviceIds: readonly string[],
    gpuMilliShare: number,
  ): boolean {
    const state = deps.getState?.();
    if (!state) return true;
    const machine = state.machines[machineId];
    if (!machine) return false;
    if (
      machine.status !== "online" ||
      !machine.wallPassed ||
      machine.degraded ||
      machine.runtimeCapabilities?.notebooksSupported !== true
    ) {
      return false;
    }
    const { lease } = buildResourceLease(
      machine,
      deviceIds,
      gpuMilliShare,
      undefined,
      undefined,
      undefined,
    );
    return canAdmitJobOnMachine(state, machine, lease, combinedExternalLeasesForMachine(machineId))
      .ok;
  }

  function describeLeaseHolders(
    state: ControlState,
    machineId: string,
    deviceId: string,
    externalLeases: readonly ExternalMachineLease[],
  ): string {
    const summary = deriveDeviceLeaseSummary(state, machineId, deviceId, externalLeases);
    if (summary.activeJobIds.length === 0) return "";
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const holderId of summary.activeJobIds) {
      let label = holderId;
      if (holderId.startsWith("nb:")) {
        const sid = holderId.slice(3);
        const sess = liveSessions.get(sid);
        label = sess?.record.notebookId
          ? `notebook session (${sess.record.notebookId})`
          : `notebook session (${sid})`;
      } else {
        const job = state.jobs[holderId];
        let runId = job?.runId;
        if (!runId && holderId.startsWith("preview:")) {
          runId = holderId.split(":")[1];
        }
        const run = runId ? state.runs[runId] : undefined;
        const yamlName = run?.campaignYaml
          ?.match(/^\s*name:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1]
          ?.trim();
        const campaignLabel = yamlName || run?.campaignId;
        if (runId && campaignLabel) {
          label = `active run "${campaignLabel}" (${runId})`;
        } else if (runId) {
          label = `active run ${runId}`;
        } else {
          label = `active job ${holderId}`;
        }
      }
      if (!seen.has(label)) {
        seen.add(label);
        labels.push(label);
      }
    }
    return labels.join(", ");
  }

  function findFreeAlternativeTargets(
    state: ControlState,
    machineNames: Readonly<Record<string, string>> | undefined,
    excludeMachineId: string,
    excludeDeviceIds: readonly string[],
  ): string[] {
    const excludeKey = `${excludeMachineId}:${[...excludeDeviceIds].sort().join(",")}`;
    const suggestions: string[] = [];
    const eligible = Object.values(state.machines)
      .filter(
        (m) =>
          m.status === "online" &&
          m.wallPassed &&
          !m.degraded &&
          m.runtimeCapabilities?.notebooksSupported === true,
      )
      .sort((a, b) => {
        const aLabel = machineNames?.[a.machineId]?.trim() || a.machineId;
        const bLabel = machineNames?.[b.machineId]?.trim() || b.machineId;
        return aLabel.localeCompare(bLabel);
      });

    for (const m of eligible) {
      const mLabel = machineNames?.[m.machineId]?.trim() || m.machineId;
      const ext = combinedExternalLeasesForMachine(m.machineId);
      const gpuDevs = m.devices.filter((d) => isGpuDeviceId(d.id));
      const freeGpus = gpuDevs.filter(
        (d) =>
          canAdmitJobOnMachine(
            state,
            m,
            { gpuMilliShare: 1000, deviceIds: [d.id], exclusive: true },
            ext,
          ).ok,
      );
      if (freeGpus.length === 0) continue;
      if (
        freeGpus.length === gpuDevs.length &&
        gpuDevs.length > 1 &&
        `${m.machineId}:${gpuDevs
          .map((d) => d.id)
          .sort()
          .join(",")}` !== excludeKey
      ) {
        suggestions.push(`${mLabel} › All ${gpuDevs.length} GPUs`);
      } else {
        for (const d of freeGpus) {
          if (`${m.machineId}:${d.id}` === excludeKey) continue;
          suggestions.push(`${mLabel} › ${d.id}`);
        }
      }
      if (suggestions.length >= 3) break;
    }
    return suggestions.slice(0, 3);
  }

  function formatAdmissionConflictMessage(
    state: ControlState,
    machine: MachineState,
    requestedDeviceIds: readonly string[],
    reason: string | undefined,
    machineNames: Readonly<Record<string, string>> | undefined,
    externalLeases: readonly ExternalMachineLease[],
  ): string {
    const machineLabel = machineNames?.[machine.machineId]?.trim() || machine.machineId;
    const rawReason = reason ?? "device_busy";
    let base = `Cannot start notebook kernel on "${machineLabel}": ${rawReason}.`;
    const colonIdx = rawReason.indexOf(":");
    const kind = colonIdx > 0 ? rawReason.slice(0, colonIdx) : rawReason;
    const busyDevId = colonIdx > 0 ? rawReason.slice(colonIdx + 1) : "";

    if (
      busyDevId &&
      (kind === "device_exclusively_leased" ||
        kind === "device_busy_for_exclusive_lease" ||
        kind === "insufficient_device_milli_share")
    ) {
      const holders = describeLeaseHolders(state, machine.machineId, busyDevId, externalLeases);
      const holderSuffix = holders ? ` by ${holders}` : "";
      if (kind === "device_exclusively_leased") {
        base = `Cannot start notebook kernel on "${machineLabel}": ${busyDevId} is exclusively leased${holderSuffix}.`;
      } else if (kind === "device_busy_for_exclusive_lease") {
        base = `Cannot start notebook kernel on "${machineLabel}": ${busyDevId} is busy${holderSuffix} and cannot grant an exclusive lease.`;
      } else {
        base = `Cannot start notebook kernel on "${machineLabel}": ${busyDevId} does not have enough free GPU capacity${holderSuffix}.`;
      }
    }

    const freeAlternatives = findFreeAlternativeTargets(
      state,
      machineNames,
      machine.machineId,
      requestedDeviceIds,
    );
    if (freeAlternatives.length > 0) {
      return `${base} Free GPU targets available: ${freeAlternatives.join(", ")}.`;
    }
    return `${base} Switch to a free device or wait for active jobs to finish.`;
  }

  function broadcastToListeners(live: LiveSession, env: NotebookIoEnvelope): void {
    for (const listener of [...live.wsListeners]) {
      try {
        listener(env);
      } catch {
        // Isolate misbehaving socket listeners so other subscribers stay healthy.
      }
    }
  }

  async function handleIncomingEnvelope(live: LiveSession, env: NotebookIoEnvelope): Promise<void> {
    const nowIso = new Date(now()).toISOString();
    if (env.kind === "kernel.telemetry") {
      live.telemetry = {
        at: env.at,
        ...(env.rssBytes !== undefined ? { rssBytes: env.rssBytes } : {}),
        ...(env.vramUsedBytes !== undefined ? { vramUsedBytes: env.vramUsedBytes } : {}),
        ...(env.vramTotalBytes !== undefined ? { vramTotalBytes: env.vramTotalBytes } : {}),
        idleSec: env.idleSec,
      };
      if (env.state && env.state !== live.record.state && isActiveState(live.record.state)) {
        live.record = {
          ...live.record,
          state: env.state,
          lastActivityAt: new Date(env.lastActivityAt || now()).toISOString(),
        };
        await store
          .updateSession(live.record.sessionId, {
            state: live.record.state,
            lastActivityAt: live.record.lastActivityAt,
          })
          .catch(() => {});
      }
      broadcastToListeners(live, env);
      return;
    }

    if (env.kind === "session.stopped") {
      const stopIso = new Date(env.at || now()).toISOString();
      live.record = {
        ...live.record,
        state: "stopped",
        stoppedAt: stopIso,
        stopReason: env.reason,
      };
      try {
        live.busUnsub?.unsubscribe();
      } catch {
        // Ignore already-closed subscription.
      }
      live.busUnsub = undefined;
      await store
        .updateSession(live.record.sessionId, {
          state: "stopped",
          stoppedAt: stopIso,
          stopReason: env.reason,
        })
        .catch(() => {});
      broadcastToListeners(live, env);
      liveSessions.delete(live.record.sessionId);
      maybeClearIdleTimer();
      return;
    }

    // Jupyter wire frame
    live.record = { ...live.record, lastActivityAt: nowIso };
    if (env.channel === "iopub" && env.header.msg_type === "status") {
      const execState = env.content.execution_state;
      if (execState === "busy" || execState === "idle" || execState === "starting") {
        if (live.record.state !== execState) {
          live.record = { ...live.record, state: execState };
          await store
            .updateSession(live.record.sessionId, { state: execState, lastActivityAt: nowIso })
            .catch(() => {});
        }
      }
    }
    broadcastToListeners(live, env);
  }

  async function stopLiveSessionInternal(live: LiveSession, reason: string): Promise<void> {
    const sid = live.record.sessionId;
    const stopIso = new Date(now()).toISOString();
    const nbBus = deps.bus?.notebookBus;
    if (!live.previewMode && nbBus) {
      const cmd: NotebookCtrlCommand = {
        reqId: randomUUID(),
        type: "session.stop",
        sessionId: sid,
        reason,
      };
      await nbBus.sendCtrl(live.record.machineId, cmd, { timeoutMs: 15_000 }).catch(() => null);
    }
    try {
      live.busUnsub?.unsubscribe();
    } catch {
      // Ignore already-closed subscription.
    }
    live.busUnsub = undefined;
    live.record = {
      ...live.record,
      state: "stopped",
      stoppedAt: stopIso,
      stopReason: reason,
    };
    await store
      .updateSession(sid, {
        state: "stopped",
        stoppedAt: stopIso,
        stopReason: reason,
      })
      .catch(() => {});
    broadcastToListeners(live, {
      v: 1,
      kind: "session.stopped",
      sessionId: sid,
      at: now(),
      reason: reason === "idle_timeout" ? "idle_timeout" : "stopped",
    });
    liveSessions.delete(sid);
    maybeClearIdleTimer();
  }

  function buildResourceLease(
    machine: MachineState | undefined,
    requestedDeviceIds: readonly string[],
    requestedMilliShare: number | undefined,
    cpuCores: number | undefined,
    memoryMb: number | undefined,
    exclusive: boolean | undefined,
  ): { deviceIds: string[]; lease: ResourceLease } {
    let deviceIds = [...requestedDeviceIds];
    if (deviceIds.length === 0 && machine?.devices.length) {
      const firstGpu = machine.devices.find((d) => isGpuDeviceId(d.id));
      deviceIds = [firstGpu?.id ?? machine.devices[0]?.id ?? "cpu:0"];
    }
    const gpuIds = deviceIds.filter(isGpuDeviceId);
    const gpuMilliShare =
      requestedMilliShare !== undefined
        ? requestedMilliShare
        : gpuIds.length > 0
          ? gpuIds.length * 1000
          : 0;
    const isExclusive =
      exclusive !== undefined ? exclusive : gpuMilliShare >= 1000 && gpuIds.length > 0;
    const lease: ResourceLease = {
      gpuMilliShare,
      ...(deviceIds.length > 0 ? { deviceIds } : {}),
      ...(cpuCores !== undefined ? { cpuCores } : {}),
      ...(memoryMb !== undefined ? { memoryMb } : {}),
      ...(isExclusive ? { exclusive: true } : {}),
    };
    return { deviceIds, lease };
  }

  async function resolveAttachRunSpec(
    grant: PolicyGrant,
    principalId: string,
    sessionId: string,
    machineId: string,
    attachRun: NotebookAttachRun,
    state: ControlState | undefined,
  ): Promise<{ spec: NotebookAttachRunSpec; issuedToken: string; commitRef: string }> {
    const run = state?.runs[attachRun.runId];
    const dec = evaluatePolicy(
      grant,
      {
        capability: "runs:read",
        principalId,
        runId: attachRun.runId,
        ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
      },
      now(),
    );
    if (!dec.ok) {
      throw new ThermiteError(dec.code, dec.reason);
    }
    const resolved = deps.resolveRunRepo ? await deps.resolveRunRepo(attachRun.runId) : null;
    const repoId = resolved?.repoId ?? run?.repoId;
    const repoUrl =
      resolved?.repoUrl ??
      (repoId && deps.getControlUrl
        ? `${deps.getControlUrl().replace(/\/+$/, "")}/git/${encodeURIComponent(repoId)}.git`
        : undefined);

    const championAttemptId =
      run?.championAttemptId ?? run?.bestFrontierAttemptId ?? run?.frontierAttemptId;
    const championCommit = championAttemptId
      ? state?.attempts[championAttemptId]?.commitRef
      : undefined;
    const commitRef = attachRun.commitRef?.trim() || championCommit || "HEAD";

    if (!repoId || !repoUrl || !deps.issueGitReadToken) {
      return {
        spec: {
          runId: attachRun.runId,
          repoId: repoId ?? attachRun.runId,
          repoUrl: repoUrl ?? "",
          commitRef,
          jobToken: "",
        },
        issuedToken: "",
        commitRef,
      };
    }

    const token = deps.issueGitReadToken({
      jobId: `nb:${sessionId}`,
      machineId,
      repoId,
      ttlMs: GIT_CHECKOUT_TOKEN_TTL_MS,
    });
    return {
      spec: {
        runId: attachRun.runId,
        repoId,
        repoUrl,
        commitRef,
        jobToken: token,
      },
      issuedToken: token,
      commitRef,
    };
  }

  async function startKernel(
    grant: PolicyGrant,
    principalId: string,
    input: StartKernelInput,
  ): Promise<SessionSummaryView> {
    let notebookSummary: NotebookSummary | null = null;
    if (input.notebookId) {
      const nb = await store.get(grant, input.notebookId);
      notebookSummary = nb;
    }

    const defaults = notebookSummary?.defaultTarget ?? {};
    const networkMode: NotebookNetworkMode = input.networkMode ?? defaults.networkMode ?? "offline";
    if (networkMode === "egress" && input.viaWebPairing) {
      throw new ThermiteError(
        "FORBIDDEN",
        "Starting a notebook kernel with networkMode='egress' is blocked over web pairing.",
        { code: "EGRESS_DENIED" },
      );
    }

    const state = deps.getState?.();
    let machineId = input.machineId?.trim() || defaults.machineId?.trim() || "";
    if (!machineId && state) {
      const candidates = Object.values(state.machines).filter(
        (m) =>
          m.status === "online" &&
          m.wallPassed &&
          !m.degraded &&
          m.runtimeCapabilities?.notebooksSupported === true,
      );
      const preferred = filterMachinesByIsolationPreference(candidates).sort(
        (a, b) =>
          Number(isContainerIsolatedMachine(b)) - Number(isContainerIsolatedMachine(a)) ||
          a.activeJobs.length - b.activeJobs.length ||
          a.machineId.localeCompare(b.machineId),
      );
      machineId = preferred[0]?.machineId ?? Object.keys(state.machines)[0] ?? "";
    }
    if (!machineId) {
      if (!state && !deps.bus?.notebookBus) {
        machineId = "preview-local";
      } else {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Target machineId is required to start kernel.",
        );
      }
    }

    const machine = state?.machines[machineId];
    const machineNames = state
      ? await Promise.resolve(deps.getMachineNames?.()).catch(() => undefined)
      : undefined;
    const machineLabel = machineNames?.[machineId]?.trim() || machineId;
    const hasRealBus = Boolean(deps.bus?.notebookBus);
    const previewMode = !hasRealBus;

    if (state) {
      if (!machine) {
        throw new ThermiteError("NOT_FOUND", `Target machine "${machineLabel}" not found.`);
      }
      if (machine.runtimeCapabilities?.notebooksSupported !== true) {
        throw new ThermiteError(
          "CONFLICT",
          `Runner on "${machineLabel}" does not support remote notebooks (RUNNER_UPGRADE_REQUIRED). Run 'join.sh --upgrade' on that machine.`,
          { code: "RUNNER_UPGRADE_REQUIRED", machineId },
        );
      }
      if (machine.status !== "online" || !machine.wallPassed || machine.degraded) {
        throw new ThermiteError(
          "CONFLICT",
          `Machine "${machineLabel}" is not eligible for notebook execution (status=${machine.status}, wallPassed=${String(machine.wallPassed)}, degraded=${String(machine.degraded)}).`,
          { code: "MACHINE_INELIGIBLE", machineId },
        );
      }
      if (networkMode === "egress" && machine.runtimeCapabilities?.allowNotebookEgress !== true) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Machine "${machineLabel}" does not permit notebook egress (allowNotebookEgress is false).`,
          { code: "EGRESS_DENIED", machineId },
        );
      }
    }

    const requestedDeviceIds = input.deviceIds ?? defaults.deviceIds ?? [];
    const { deviceIds, lease } = buildResourceLease(
      machine,
      requestedDeviceIds,
      input.gpuMilliShare ?? defaults.gpuMilliShare,
      input.cpuCores ?? defaults.cpuCores,
      input.memoryMb ?? defaults.memoryMb,
      input.exclusive ?? defaults.exclusive,
    );

    if (state && machine) {
      const extLeases = combinedExternalLeasesForMachine(machineId);
      const admit = canAdmitJobOnMachine(state, machine, lease, extLeases);
      if (!admit.ok) {
        throw new ThermiteError(
          "CONFLICT",
          formatAdmissionConflictMessage(
            state,
            machine,
            deviceIds,
            admit.reason,
            machineNames,
            extLeases,
          ),
          { code: "DEVICE_BUSY", reason: admit.reason, machineId },
        );
      }
    }

    const attachRun =
      input.attachRun !== undefined ? input.attachRun : (defaults.attachRun ?? null);
    if (!notebookSummary && isGrantScoped(grant)) {
      if (!attachRun || !grant.scope?.runIds?.includes(attachRun.runId)) {
        throw new ThermiteError(
          "FORBIDDEN",
          "Scoped grant must target an in-scope notebook or attachRun.",
        );
      }
    }

    const sessionId = `nbs_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const mounts = input.mounts ?? defaults.mounts ?? [];
    const workspaceMode: NotebookWorkspaceMode =
      input.workspaceMode ?? defaults.workspaceMode ?? "persistent";
    const idleTimeoutSec =
      input.idleTimeoutSec ?? defaults.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC;
    if (
      !Number.isInteger(idleTimeoutSec) ||
      (idleTimeoutSec !== 0 && (idleTimeoutSec < 60 || idleTimeoutSec > 86_400))
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "idleTimeoutSec must be 0 (disabled) or between 60 and 86400 seconds.",
      );
    }

    const kernelSpec = input.kernelSpec ?? defaults.kernelSpec ?? "python3";
    const runnerKernelSpec =
      input.runnerKernelSpec ?? (kernelSpec.startsWith("thermite-") ? "python3" : kernelSpec);
    const image = input.image ?? defaults.image ?? null;
    const workspaceVolume =
      workspaceMode === "persistent" ? notebookSummary?.workspaceVolume : undefined;

    let attachSpec: NotebookAttachRunSpec | undefined;
    let issuedGitToken = "";
    if (attachRun) {
      const resolved = await resolveAttachRunSpec(
        grant,
        principalId,
        sessionId,
        machineId,
        attachRun,
        state,
      );
      attachSpec = resolved.spec;
      issuedGitToken = resolved.issuedToken;
    }

    let artifactPrepToken: string | undefined;
    const prepJobId = `nb:${sessionId}`;
    if (mounts.length > 0 && deps.issueArtifactPrepToken) {
      const providerId = mounts.find((m) => m.provider)?.provider;
      if (providerId) {
        const tok = await deps
          .issueArtifactPrepToken(providerId, {
            jobId: prepJobId,
            machineId,
            mounts: mounts.filter((m) => m.provider === providerId),
            ttlMs: ARTIFACT_PREP_TOKEN_TTL_MS,
          })
          .catch(() => null);
        if (tok) artifactPrepToken = tok;
      }
    }

    const nowIso = new Date(now()).toISOString();
    const record: KernelSessionRecord = {
      sessionId,
      notebookId: notebookSummary?.id ?? null,
      machineId,
      runnerBootId: machine?.bootId ?? null,
      deviceIds,
      milliShare: lease.gpuMilliShare,
      wallId: machine?.wallPlugin ?? (previewMode ? "preview" : null),
      image,
      networkMode,
      attachRunId: attachRun?.runId ?? null,
      attachCommitRef: attachSpec?.commitRef ?? attachRun?.commitRef ?? null,
      mounts,
      clientKind: input.clientKind ?? "web",
      state: previewMode ? "idle" : "starting",
      idleTimeoutSec,
      startedBy: principalId,
      startedAt: nowIso,
      lastActivityAt: nowIso,
      stoppedAt: null,
      stopReason: null,
    };

    const live: LiveSession = {
      record,
      scopeMeta: notebookSummary
        ? {
            scope: notebookSummary.scope,
            scopeId: notebookSummary.scopeId,
            scopeRunIds: notebookSummary.scopeRunIds,
            scopeCampaignIds: notebookSummary.scopeCampaignIds,
          }
        : attachRun
          ? {
              scope: "run",
              scopeId: attachRun.runId,
              scopeRunIds: [attachRun.runId],
              scopeCampaignIds: null,
            }
          : null,
      resourceLease: lease,
      kernelSpec,
      ...(machine?.wallProofDigest ? { wallProofDigest: machine.wallProofDigest } : {}),
      workspaceMode,
      ...(workspaceVolume ? { workspaceVolume } : {}),
      ...(input.jupyterPath ? { jupyterPath: input.jupyterPath } : {}),
      ...(input.jupyterName ? { jupyterName: input.jupyterName } : {}),
      previewMode,
      executionCount: 0,
      wsListeners: new Set(),
    };

    // Reserve lease immediately before async dispatch to prevent concurrent admission races.
    liveSessions.set(sessionId, live);
    await store.insertSession(record);

    if (previewMode) {
      ensureIdleTimer();
      return toView(live);
    }

    const nbBus = deps.bus?.notebookBus;
    if (!nbBus) {
      ensureIdleTimer();
      return toView(live);
    }

    try {
      live.busUnsub = await nbBus.subscribeOut(machineId, sessionId, (env) =>
        handleIncomingEnvelope(live, env),
      );

      const cmd: NotebookCtrlCommand = {
        reqId: randomUUID(),
        type: "session.start",
        sessionId,
        notebookId: notebookSummary?.id ?? sessionId,
        kernelSpec: runnerKernelSpec,
        deviceIds,
        milliShare: lease.gpuMilliShare,
        ...(lease.exclusive ? { exclusive: true } : {}),
        ...(lease.cpuCores !== undefined ? { cpuCores: lease.cpuCores } : {}),
        ...(lease.memoryMb !== undefined ? { memoryMb: lease.memoryMb } : {}),
        ...(machine?.wallPlugin ? { wallId: machine.wallPlugin } : {}),
        ...(image ? { image } : {}),
        networkMode: networkMode === "egress" ? "egress" : "none",
        workspaceMode,
        ...(workspaceVolume ? { workspaceVolume } : {}),
        idleTimeoutSec,
        ...(attachSpec?.repoUrl ? { attachRun: attachSpec } : {}),
        ...(mounts.length > 0 ? { mounts } : {}),
        ...(artifactPrepToken ? { artifactPrepToken } : {}),
        ...(deps.getControlUrl ? { controlUrl: deps.getControlUrl() } : {}),
      };

      const reply: NotebookCtrlReply = await nbBus.sendCtrl(machineId, cmd, {
        timeoutMs: 300_000,
      });

      if (!reply.ok) {
        throw mapCtrlErrorToThermiteError(
          reply.errorCode,
          reply.error ?? `Failed to start kernel on "${machineId}".`,
          machineId,
        );
      }

      const readyIso = new Date(now()).toISOString();
      live.record = {
        ...live.record,
        runnerBootId: reply.bootId ?? live.record.runnerBootId,
        wallId: reply.wallId ?? live.record.wallId,
        image: reply.image ?? live.record.image,
        state: reply.state ?? "idle",
        lastActivityAt: readyIso,
      };
      if (reply.wallProofDigest) live.wallProofDigest = reply.wallProofDigest;
      if (reply.imageDigest) live.imageDigest = reply.imageDigest;
      if (reply.kernelSpec && !kernelSpec.startsWith("thermite-")) {
        live.kernelSpec = reply.kernelSpec;
      }

      await store.updateSession(sessionId, {
        runnerBootId: live.record.runnerBootId,
        wallId: live.record.wallId,
        image: live.record.image,
        state: live.record.state,
        lastActivityAt: readyIso,
      });

      ensureIdleTimer();
      return toView(live);
    } catch (err) {
      try {
        live.busUnsub?.unsubscribe();
      } catch {
        // Ignore cleanup failure.
      }
      live.busUnsub = undefined;
      liveSessions.delete(sessionId);
      const stopIso = new Date(now()).toISOString();
      const reason = err instanceof ThermiteError ? err.code : "start_failed";
      await store
        .updateSession(sessionId, {
          state: "stopped",
          stoppedAt: stopIso,
          stopReason: reason,
        })
        .catch(() => {});
      maybeClearIdleTimer();
      throw err;
    } finally {
      if (issuedGitToken) {
        try {
          deps.revokeGitReadToken?.(issuedGitToken);
        } catch {
          // Best-effort revocation after checkout.
        }
      }
      if (artifactPrepToken) {
        await deps.revokeArtifactPrepToken?.(prepJobId).catch(() => {});
      }
    }
  }

  async function requireSession(
    grant: PolicyGrant,
    sessionId: string,
  ): Promise<{ live?: LiveSession; record: KernelSessionRecord }> {
    const live = liveSessions.get(sessionId);
    const record = live?.record ?? (await store.getSession(sessionId));
    if (!record) {
      throw new ThermiteError("NOT_FOUND", `Kernel session "${sessionId}" not found.`);
    }
    const ok = await canGrantAccessSessionRecord(grant, record, live?.scopeMeta);
    if (!ok) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Kernel session "${sessionId}" is outside caller scope.`,
      );
    }
    return { live, record };
  }

  async function listSessions(
    grant: PolicyGrant,
    filter?: Readonly<{
      notebookId?: string;
      machineId?: string;
      state?: KernelSessionState;
      activeOnly?: boolean;
    }>,
  ): Promise<SessionSummaryView[]> {
    const rows = await store.listSessions(filter);
    const out: SessionSummaryView[] = [];
    for (const row of rows) {
      const live = liveSessions.get(row.sessionId);
      const ok = await canGrantAccessSessionRecord(grant, live?.record ?? row, live?.scopeMeta);
      if (!ok) continue;
      out.push(live ? toView(live) : toOfflineView(row));
    }
    return out;
  }

  async function getSession(grant: PolicyGrant, sessionId: string): Promise<SessionSummaryView> {
    const { live, record } = await requireSession(grant, sessionId);
    return live ? toView(live) : toOfflineView(record);
  }

  function findActiveSessionForNotebook(notebookId: string): SessionSummaryView | null {
    for (const live of activeSessionsList()) {
      if (live.record.notebookId === notebookId) return toView(live);
    }
    return null;
  }

  async function updateSessionMetadata(
    grant: PolicyGrant,
    sessionId: string,
    patch: Readonly<{ jupyterPath?: string; jupyterName?: string }>,
  ): Promise<SessionSummaryView> {
    const { live, record } = await requireSession(grant, sessionId);
    if (!live) return toOfflineView(record);
    const trimmedPath = patch.jupyterPath?.trim();
    if (trimmedPath) {
      live.jupyterPath = trimmedPath;
    }
    const trimmedName = patch.jupyterName?.trim();
    if (trimmedName) {
      live.jupyterName = trimmedName;
    }
    return toView(live);
  }

  async function stopKernel(
    grant: PolicyGrant,
    sessionId: string,
    reason = "stopped",
  ): Promise<{ stopped: true; sessionId: string }> {
    const { live, record } = await requireSession(grant, sessionId);
    if (live) {
      await stopLiveSessionInternal(live, reason);
      return { stopped: true, sessionId };
    }
    if (isActiveState(record.state)) {
      const stopIso = new Date(now()).toISOString();
      await store.updateSession(sessionId, {
        state: "stopped",
        stoppedAt: stopIso,
        stopReason: reason,
      });
    }
    return { stopped: true, sessionId };
  }

  async function restartKernel(grant: PolicyGrant, sessionId: string): Promise<SessionSummaryView> {
    const { live } = await requireSession(grant, sessionId);
    if (!live || !isActiveState(live.record.state)) {
      throw new ThermiteError("CONFLICT", `Kernel session "${sessionId}" is not running.`);
    }
    const nowIso = new Date(now()).toISOString();
    live.record = { ...live.record, state: "restarting", lastActivityAt: nowIso };
    await store.updateSession(sessionId, { state: "restarting", lastActivityAt: nowIso });

    const nbBus = deps.bus?.notebookBus;
    if (!live.previewMode && nbBus) {
      const reply = await nbBus.sendCtrl(
        live.record.machineId,
        { reqId: randomUUID(), type: "session.restart", sessionId },
        { timeoutMs: 30_000 },
      );
      if (!reply.ok) {
        throw mapCtrlErrorToThermiteError(
          reply.errorCode,
          reply.error ?? "Kernel restart failed.",
          live.record.machineId,
        );
      }
    }

    live.executionCount = 0;
    const readyIso = new Date(now()).toISOString();
    live.record = { ...live.record, state: "idle", lastActivityAt: readyIso };
    await store.updateSession(sessionId, { state: "idle", lastActivityAt: readyIso });
    broadcastToListeners(live, {
      v: 1,
      kind: "jupyter",
      sessionId,
      channel: "iopub",
      header: makeJupyterHeader("status", sessionId),
      parent_header: {},
      metadata: {},
      content: { execution_state: "idle" },
    });
    return toView(live);
  }

  async function interruptKernel(
    grant: PolicyGrant,
    sessionId: string,
  ): Promise<{ interrupted: true; sessionId: string }> {
    const { live } = await requireSession(grant, sessionId);
    if (!live || !isActiveState(live.record.state)) {
      throw new ThermiteError("CONFLICT", `Kernel session "${sessionId}" is not running.`);
    }
    const nowIso = new Date(now()).toISOString();
    live.record = { ...live.record, lastActivityAt: nowIso };
    const nbBus = deps.bus?.notebookBus;
    if (!live.previewMode && nbBus) {
      const reply = await nbBus.sendCtrl(
        live.record.machineId,
        { reqId: randomUUID(), type: "session.interrupt", sessionId },
        { timeoutMs: 15_000 },
      );
      if (!reply.ok) {
        throw mapCtrlErrorToThermiteError(
          reply.errorCode,
          reply.error ?? "Kernel interrupt failed.",
          live.record.machineId,
        );
      }
    }
    return { interrupted: true, sessionId };
  }

  async function dispatchPreviewFrame(
    live: LiveSession,
    frame: NotebookJupyterFrame,
  ): Promise<void> {
    const sid = live.record.sessionId;
    const msgType = String(frame.header.msg_type ?? "");
    const parent = frame.header;
    const emit = (
      channel: NotebookJupyterFrame["channel"],
      type: string,
      content: Record<string, unknown>,
    ) => {
      const env: NotebookJupyterFrame = {
        v: 1,
        kind: "jupyter",
        sessionId: sid,
        channel,
        header: makeJupyterHeader(type, sid),
        parent_header: parent,
        metadata: {},
        content,
      };
      void handleIncomingEnvelope(live, env);
    };

    if (msgType === "kernel_info_request") {
      emit("iopub", "status", { execution_state: "busy" });
      emit("shell", "kernel_info_reply", {
        status: "ok",
        protocol_version: "5.3",
        implementation: "thermite_preview_ipykernel",
        implementation_version: "1.0.0",
        language_info: {
          name: "python",
          version: "3.12.0",
          mimetype: "text/x-python",
          file_extension: ".py",
        },
        banner: "Thermite Preview Kernel (in-memory)",
      });
      emit("iopub", "status", { execution_state: "idle" });
      return;
    }

    if (msgType === "execute_request") {
      const code = typeof frame.content.code === "string" ? frame.content.code : "";
      const storeHistory = frame.content.store_history !== false;
      if (storeHistory) live.executionCount += 1;
      const execCount = live.executionCount;

      emit("iopub", "status", { execution_state: "busy" });
      emit("iopub", "execute_input", { code, execution_count: execCount });

      const evalRes = evaluatePreviewPython(code, execCount);
      if (evalRes.stdout) {
        emit("iopub", "stream", { name: "stdout", text: evalRes.stdout });
      }
      if (evalRes.result !== undefined) {
        emit("iopub", "execute_result", {
          execution_count: execCount,
          data: { "text/plain": evalRes.result },
          metadata: {},
        });
      }
      if (evalRes.error) {
        emit("iopub", "error", evalRes.error);
        emit("shell", "execute_reply", {
          status: "error",
          execution_count: execCount,
          ...evalRes.error,
        });
      } else {
        emit("shell", "execute_reply", {
          status: "ok",
          execution_count: execCount,
          payload: [],
          user_expressions: {},
        });
      }
      emit("iopub", "status", { execution_state: "idle" });
      return;
    }

    if (msgType === "complete_request") {
      const code = typeof frame.content.code === "string" ? frame.content.code : "";
      const pos =
        typeof frame.content.cursor_pos === "number" ? frame.content.cursor_pos : code.length;
      emit("shell", "complete_reply", {
        status: "ok",
        matches: [],
        cursor_start: pos,
        cursor_end: pos,
        metadata: {},
      });
      return;
    }

    if (msgType === "is_complete_request") {
      emit("shell", "is_complete_reply", { status: "complete", indent: "" });
      return;
    }

    if (msgType === "inspect_request") {
      emit("shell", "inspect_reply", { status: "ok", found: false, data: {}, metadata: {} });
      return;
    }

    if (msgType === "interrupt_request") {
      emit("control", "interrupt_reply", { status: "ok" });
      return;
    }

    if (msgType === "shutdown_request") {
      const restart = Boolean(frame.content.restart);
      emit("control", "shutdown_reply", { status: "ok", restart });
      if (!restart) {
        await stopLiveSessionInternal(live, "stopped");
      }
      return;
    }

    if (msgType === "comm_info_request") {
      emit("shell", "comm_info_reply", { status: "ok", comms: {} });
    }
  }

  async function sendJupyterFrame(
    grant: PolicyGrant,
    sessionId: string,
    frame: Omit<NotebookJupyterFrame, "v" | "kind" | "sessionId">,
  ): Promise<void> {
    const { live } = await requireSession(grant, sessionId);
    if (!live || !isActiveState(live.record.state)) {
      throw new ThermiteError("CONFLICT", `Kernel session "${sessionId}" is not active.`);
    }
    const nowIso = new Date(now()).toISOString();
    live.record = { ...live.record, lastActivityAt: nowIso };

    const fullFrame: NotebookJupyterFrame = {
      v: 1,
      kind: "jupyter",
      sessionId,
      ...frame,
    };

    if (live.previewMode || !deps.bus?.notebookBus) {
      queueMicrotask(() => {
        void dispatchPreviewFrame(live, fullFrame);
      });
      return;
    }
    await deps.bus.notebookBus.sendIn(live.record.machineId, sessionId, fullFrame);
  }

  async function subscribeSessionOutput(
    grant: PolicyGrant,
    sessionId: string,
    listener: (env: NotebookIoEnvelope) => void,
  ): Promise<() => void> {
    const { live } = await requireSession(grant, sessionId);
    if (!live) {
      throw new ThermiteError("CONFLICT", `Kernel session "${sessionId}" is not active.`);
    }
    live.wsListeners.add(listener);
    return () => {
      live.wsListeners.delete(listener);
    };
  }

  async function assertSessionReadable(
    grant: PolicyGrant,
    sessionId: string,
  ): Promise<SessionSummaryView> {
    return getSession(grant, sessionId);
  }

  async function executeCellSync(
    grant: PolicyGrant,
    principalId: string,
    sessionId: string,
    input: CellExecuteInput,
  ): Promise<CellExecuteResult> {
    const { live } = await requireSession(grant, sessionId);
    if (!live || !isActiveState(live.record.state)) {
      throw new ThermiteError("CONFLICT", `Kernel session "${sessionId}" is not active.`);
    }
    const timeoutMs = Math.min(
      MAX_CELL_EXECUTE_TIMEOUT_MS,
      Math.max(1_000, input.timeoutMs ?? 60_000),
    );
    const startedMs = now();
    const header = makeJupyterHeader("execute_request", sessionId, principalId);
    const msgId = header.msg_id;
    const outputs: NbOutput[] = [];

    const replyPromise = new Promise<{
      status: "ok" | "error" | "abort";
      executionCount: number | null;
      error?: { ename: string; evalue: string; traceback: string[] };
    }>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        live.wsListeners.delete(listener);
        fn();
      };

      const listener = (env: NotebookIoEnvelope) => {
        if (env.kind === "session.stopped") {
          finish(() =>
            reject(
              new ThermiteError(
                "CONFLICT",
                `Kernel session "${sessionId}" stopped during cell execution (${env.reason}).`,
              ),
            ),
          );
          return;
        }
        if (env.kind !== "jupyter") return;
        if (env.parent_header?.msg_id !== msgId) return;

        const mt = String(env.header.msg_type ?? "");
        if (env.channel === "iopub") {
          if (mt === "clear_output") {
            outputs.length = 0;
          } else if (mt === "stream") {
            outputs.push({
              output_type: "stream",
              name: typeof env.content.name === "string" ? env.content.name : "stdout",
              text: typeof env.content.text === "string" ? env.content.text : "",
            });
          } else if (mt === "display_data" || mt === "update_display_data") {
            outputs.push({
              output_type: mt,
              data:
                typeof env.content.data === "object" && env.content.data !== null
                  ? (env.content.data as Record<string, unknown>)
                  : {},
              metadata:
                typeof env.content.metadata === "object" && env.content.metadata !== null
                  ? (env.content.metadata as Record<string, unknown>)
                  : {},
            });
          } else if (mt === "execute_result") {
            outputs.push({
              output_type: "execute_result",
              execution_count:
                typeof env.content.execution_count === "number"
                  ? env.content.execution_count
                  : null,
              data:
                typeof env.content.data === "object" && env.content.data !== null
                  ? (env.content.data as Record<string, unknown>)
                  : {},
              metadata:
                typeof env.content.metadata === "object" && env.content.metadata !== null
                  ? (env.content.metadata as Record<string, unknown>)
                  : {},
            });
          } else if (mt === "error") {
            outputs.push({
              output_type: "error",
              ename: typeof env.content.ename === "string" ? env.content.ename : "Error",
              evalue: typeof env.content.evalue === "string" ? env.content.evalue : "",
              traceback: Array.isArray(env.content.traceback)
                ? env.content.traceback.map(String)
                : [],
            });
          }
        } else if (env.channel === "shell" && mt === "execute_reply") {
          const st =
            env.content.status === "error"
              ? "error"
              : env.content.status === "abort"
                ? "abort"
                : "ok";
          const ec =
            typeof env.content.execution_count === "number" ? env.content.execution_count : null;
          const errObj =
            st === "error"
              ? {
                  ename: typeof env.content.ename === "string" ? env.content.ename : "Error",
                  evalue: typeof env.content.evalue === "string" ? env.content.evalue : "",
                  traceback: Array.isArray(env.content.traceback)
                    ? env.content.traceback.map(String)
                    : [],
                }
              : undefined;
          finish(() =>
            resolve({ status: st, executionCount: ec, ...(errObj ? { error: errObj } : {}) }),
          );
        }
      };

      const timer = setTimeout(() => {
        void interruptKernel(grant, sessionId).catch(() => {});
        finish(() =>
          reject(
            new ThermiteError(
              "SERVICE_UNAVAILABLE",
              `Cell execution timed out after ${timeoutMs} ms.`,
              { code: "EXECUTE_TIMEOUT", sessionId, timeoutMs },
            ),
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      live.wsListeners.add(listener);
    });

    await sendJupyterFrame(grant, sessionId, {
      channel: "shell",
      header,
      parent_header: {},
      metadata: {},
      content: {
        code: input.code,
        silent: false,
        store_history: input.storeHistory ?? true,
        user_expressions: {},
        allow_stdin: false,
        stop_on_error: input.stopOnError ?? true,
      },
    });

    const reply = await replyPromise;
    let notebookRevision: number | undefined;
    if (input.cellId && live.record.notebookId) {
      const updated = await store.updateCellOutputs(
        live.record.notebookId,
        input.cellId,
        reply.executionCount,
        outputs,
        principalId,
      );
      if (updated) notebookRevision = updated.revision;
    }

    return {
      sessionId,
      msgId,
      executionCount: reply.executionCount,
      status: reply.status,
      durationMs: Math.max(0, now() - startedMs),
      outputs,
      ...(reply.error ? { error: reply.error } : {}),
      ...(notebookRevision !== undefined ? { notebookRevision } : {}),
    };
  }

  async function listFiles(
    grant: PolicyGrant,
    sessionId: string,
    opts?: Readonly<{ path?: string; maxDepth?: number; maxEntries?: number }>,
  ): Promise<{
    sessionId: string;
    path: string;
    files: readonly NotebookWorkspaceFileEntry[];
    truncated: boolean;
  }> {
    const { live } = await requireSession(grant, sessionId);
    if (!live || !isActiveState(live.record.state)) {
      throw new ThermiteError("CONFLICT", `Kernel session "${sessionId}" is not running.`);
    }
    const rawPath = (opts?.path ?? "").trim();
    const runnerSubPath =
      !rawPath ||
      rawPath === "/" ||
      rawPath === "." ||
      rawPath === "/workspace" ||
      rawPath === "/workspace/"
        ? ""
        : rawPath.startsWith("/workspace/")
          ? rawPath.slice("/workspace/".length).replace(/^\/+|\/+$/g, "")
          : rawPath.replace(/^\/+|\/+$/g, "");
    const displayPath = runnerSubPath ? `/workspace/${runnerSubPath}` : "/workspace";
    const maxDepth = Math.min(4, Math.max(1, opts?.maxDepth ?? 4));
    const maxEntries = Math.min(500, Math.max(1, opts?.maxEntries ?? 500));

    if (live.previewMode || !deps.bus?.notebookBus) {
      const previewFiles: NotebookWorkspaceFileEntry[] = [
        { path: "/workspace", name: "workspace", kind: "dir", sizeBytes: 0 },
      ];
      if (live.record.attachRunId) {
        previewFiles.push({
          path: "/workspace/repo",
          name: "repo",
          kind: "dir",
          sizeBytes: 0,
        });
      }
      return { sessionId, path: displayPath, files: previewFiles, truncated: false };
    }

    const reply = await deps.bus.notebookBus.sendCtrl(
      live.record.machineId,
      {
        reqId: randomUUID(),
        type: "session.files_list",
        sessionId,
        ...(runnerSubPath ? { path: runnerSubPath } : {}),
        maxDepth,
        maxEntries,
      },
      { timeoutMs: 15_000 },
    );
    if (!reply.ok) {
      throw mapCtrlErrorToThermiteError(
        reply.errorCode,
        reply.error ?? "Failed to list workspace files.",
        live.record.machineId,
      );
    }
    return {
      sessionId,
      path: displayPath,
      files: reply.files ?? [],
      truncated: Boolean(reply.truncated),
    };
  }

  async function dispatchWorkspaceResetOrTombstone(
    notebookId: string,
    workspaceVolume: string,
    machineId: string | undefined,
  ): Promise<boolean> {
    if (!machineId) return false;
    const nbBus = deps.bus?.notebookBus;
    const state = deps.getState?.();
    const machine = state?.machines[machineId];
    const isOnline =
      Boolean(nbBus) &&
      (!state ||
        (machine?.status === "online" && machine.runtimeCapabilities?.notebooksSupported === true));

    if (isOnline && nbBus) {
      const reply = await nbBus
        .sendCtrl(
          machineId,
          {
            reqId: randomUUID(),
            type: "session.reset_workspace",
            notebookId,
            workspaceVolume,
          },
          { timeoutMs: 20_000 },
        )
        .catch(() => null);
      if (reply?.ok) {
        pendingWorkspaceTombstones.delete(`${machineId}:${workspaceVolume}`);
        return false;
      }
    }
    pendingWorkspaceTombstones.set(`${machineId}:${workspaceVolume}`, {
      notebookId,
      workspaceVolume,
      machineId,
    });
    return true;
  }

  async function resetWorkspace(
    grant: PolicyGrant,
    notebookId: string,
    opts?: Readonly<{ machineId?: string; forceStop?: boolean; canExecute?: boolean }>,
  ): Promise<{ reset: true; notebookId: string; workspaceVolume: string; queued: boolean }> {
    const nb = await store.get(grant, notebookId);
    const active = activeSessionsList().filter((s) => s.record.notebookId === notebookId);
    for (const live of active) {
      await stopLiveSessionInternal(live, "workspace_reset");
    }
    const targetMachine =
      opts?.machineId ?? active[0]?.record.machineId ?? nb.defaultTarget.machineId;
    const queued = await dispatchWorkspaceResetOrTombstone(
      notebookId,
      nb.workspaceVolume,
      targetMachine,
    );
    return {
      reset: true,
      notebookId,
      workspaceVolume: nb.workspaceVolume,
      queued,
    };
  }

  async function queueWorkspaceCleanupOnDelete(
    notebookId: string,
    workspaceVolume: string,
    machineId?: string,
  ): Promise<void> {
    await dispatchWorkspaceResetOrTombstone(notebookId, workspaceVolume, machineId);
  }

  async function replayTombstonesForMachine(machineId: string): Promise<void> {
    const nbBus = deps.bus?.notebookBus;
    if (!nbBus) return;
    for (const [key, entry] of [...pendingWorkspaceTombstones.entries()]) {
      if (entry.machineId !== machineId) continue;
      const reply = await nbBus
        .sendCtrl(
          machineId,
          {
            reqId: randomUUID(),
            type: "session.reset_workspace",
            notebookId: entry.notebookId,
            workspaceVolume: entry.workspaceVolume,
          },
          { timeoutMs: 15_000 },
        )
        .catch(() => null);
      if (reply?.ok) {
        pendingWorkspaceTombstones.delete(key);
      }
    }
  }

  async function disconnectMachineSessions(
    machineId: string,
    reason: string,
    onlyMismatchBootId?: string,
  ): Promise<void> {
    const nowIso = new Date(now()).toISOString();
    const affected: LiveSession[] = [];
    for (const live of activeSessionsList()) {
      if (live.record.machineId !== machineId || live.previewMode) continue;
      if (
        onlyMismatchBootId &&
        live.record.runnerBootId &&
        live.record.runnerBootId === onlyMismatchBootId
      ) {
        continue;
      }
      if (onlyMismatchBootId && !live.record.runnerBootId) {
        live.record = { ...live.record, runnerBootId: onlyMismatchBootId };
        await store
          .updateSession(live.record.sessionId, { runnerBootId: onlyMismatchBootId })
          .catch(() => {});
        continue;
      }
      affected.push(live);
    }

    for (const live of affected) {
      try {
        live.busUnsub?.unsubscribe();
      } catch {
        // Ignore cleanup failure.
      }
      live.busUnsub = undefined;
      live.record = {
        ...live.record,
        state: "disconnected",
        stoppedAt: nowIso,
        stopReason: reason,
      };
      await store
        .updateSession(live.record.sessionId, {
          state: "disconnected",
          stoppedAt: nowIso,
          stopReason: reason,
        })
        .catch(() => {});
      broadcastToListeners(live, {
        v: 1,
        kind: "session.stopped",
        sessionId: live.record.sessionId,
        at: now(),
        reason: "runner_shutdown",
        detail: reason,
      });
      liveSessions.delete(live.record.sessionId);
    }
    if (!onlyMismatchBootId) {
      await store.markMachineSessionsDisconnected(machineId, reason, nowIso).catch(() => {});
    }
    maybeClearIdleTimer();
  }

  async function handleDomainEvent(ev: DomainEvent): Promise<void> {
    if (ev.type === "machine.heartbeat") {
      if (ev.bootId) {
        await disconnectMachineSessions(ev.machineId, "runner_boot_changed", ev.bootId);
      }
      await replayTombstonesForMachine(ev.machineId);
      return;
    }
    if (ev.type === "machine.status_changed") {
      if (ev.status !== "online") {
        await disconnectMachineSessions(ev.machineId, `machine_${ev.status}`);
      } else {
        await replayTombstonesForMachine(ev.machineId);
      }
    }
  }

  async function reconcileOnBoot(): Promise<void> {
    const persisted = await store.listSessions({ activeOnly: true });
    if (persisted.length === 0) return;

    const nbBus = deps.bus?.notebookBus;
    const state = deps.getState?.();
    const byMachine = new Map<string, KernelSessionRecord[]>();
    for (const rec of persisted) {
      const list = byMachine.get(rec.machineId) ?? [];
      list.push(rec);
      byMachine.set(rec.machineId, list);
    }

    const nowIso = new Date(now()).toISOString();
    for (const [machineId, sessions] of byMachine) {
      const machine = state?.machines[machineId];
      const canQuery =
        Boolean(nbBus) &&
        (!state ||
          (machine?.status === "online" &&
            machine.runtimeCapabilities?.notebooksSupported === true));

      let reconciledById = new Map<
        string,
        { state: KernelSessionState; bootId: string; lastActivityAt: number }
      >();
      if (canQuery && nbBus) {
        const reply = await nbBus
          .sendCtrl(
            machineId,
            {
              reqId: randomUUID(),
              type: "session.reconcile",
              sessionIds: sessions.map((s) => s.sessionId),
            },
            { timeoutMs: 10_000 },
          )
          .catch(() => null);
        if (reply?.ok && reply.sessions) {
          reconciledById = new Map(
            reply.sessions.map((s) => [
              s.sessionId,
              {
                state: s.state as KernelSessionState,
                bootId: s.bootId,
                lastActivityAt: s.lastActivityAt,
              },
            ]),
          );
        }
      }

      for (const rec of sessions) {
        const matched = reconciledById.get(rec.sessionId);
        const bootMatches =
          matched &&
          (!rec.runnerBootId || matched.bootId === rec.runnerBootId) &&
          isActiveState(matched.state);

        if (bootMatches && nbBus) {
          const summary = rec.notebookId ? await store.getRawSummaryUnscoped(rec.notebookId) : null;
          const updatedRecord: KernelSessionRecord = {
            ...rec,
            state: matched.state,
            runnerBootId: matched.bootId,
            lastActivityAt: new Date(matched.lastActivityAt || now()).toISOString(),
          };
          const live: LiveSession = {
            record: updatedRecord,
            scopeMeta: summary
              ? {
                  scope: summary.scope,
                  scopeId: summary.scopeId,
                  scopeRunIds: summary.scopeRunIds,
                  scopeCampaignIds: summary.scopeCampaignIds,
                }
              : rec.attachRunId
                ? {
                    scope: "run",
                    scopeId: rec.attachRunId,
                    scopeRunIds: [rec.attachRunId],
                    scopeCampaignIds: null,
                  }
                : null,
            resourceLease: {
              gpuMilliShare: rec.milliShare,
              ...(rec.deviceIds.length > 0 ? { deviceIds: rec.deviceIds } : {}),
              ...(rec.milliShare >= 1000 ? { exclusive: true } : {}),
            },
            kernelSpec: "python3",
            workspaceMode: "persistent",
            previewMode: false,
            executionCount: 0,
            wsListeners: new Set(),
          };
          live.busUnsub = await nbBus.subscribeOut(machineId, rec.sessionId, (env) =>
            handleIncomingEnvelope(live, env),
          );
          liveSessions.set(rec.sessionId, live);
          await store.updateSession(rec.sessionId, {
            state: updatedRecord.state,
            runnerBootId: updatedRecord.runnerBootId,
            lastActivityAt: updatedRecord.lastActivityAt,
          });
        } else {
          await store.updateSession(rec.sessionId, {
            state: "stopped",
            stoppedAt: nowIso,
            stopReason: "runner_lost",
          });
        }
      }
    }

    ensureIdleTimer();
    maybeClearIdleTimer();
  }

  async function close(): Promise<void> {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    for (const live of liveSessions.values()) {
      try {
        live.busUnsub?.unsubscribe();
      } catch {
        // Ignore teardown error.
      }
      live.busUnsub = undefined;
      live.wsListeners.clear();
    }
    liveSessions.clear();
  }

  return {
    getExternalMachineLeases,
    listSessions,
    getSession,
    findActiveSessionForNotebook,
    isTargetAdmittable,
    updateSessionMetadata,
    startKernel,
    stopKernel,
    restartKernel,
    interruptKernel,
    executeCellSync,
    listFiles,
    resetWorkspace,
    queueWorkspaceCleanupOnDelete,
    sendJupyterFrame,
    subscribeSessionOutput,
    assertSessionReadable,
    handleDomainEvent,
    reconcileOnBoot,
    hasIdleTimer: () => idleTimer !== null,
    close,
  };
}
