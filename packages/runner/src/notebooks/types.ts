import type { CampaignRuntimeMount } from "@thermite/core/machine";

type R<T> = Readonly<T>;

export type NotebookCtrlErrorCode =
  | "RUNNER_BUSY"
  | "KERNEL_SPEC_MISSING"
  | "IMAGE_DENIED"
  | "EGRESS_DENIED"
  | "NOT_FOUND"
  | "WALL_FAILED"
  | "INVALID_REQUEST"
  | "TIMEOUT"
  | "INTERNAL";

export type NotebookRunnerSessionState =
  | "starting"
  | "idle"
  | "busy"
  | "restarting"
  | "stopped"
  | "disconnected";

export type NotebookAttachRunSpec = R<{
  runId: string;
  repoId: string;
  repoUrl: string;
  commitRef: string;
  jobToken: string;
}>;

export type NotebookCtrlCommand =
  | R<{
      reqId: string;
      type: "session.start";
      sessionId: string;
      notebookId: string;
      kernelSpec?: string;
      deviceIds: readonly string[];
      milliShare: number;
      exclusive?: boolean;
      cpuCores?: number;
      memoryMb?: number;
      wallId?: string;
      image?: string;
      networkMode: "none" | "egress";
      workspaceMode: "persistent" | "ephemeral";
      workspaceVolume?: string;
      idleTimeoutSec: number;
      attachRun?: NotebookAttachRunSpec;
      mounts?: readonly CampaignRuntimeMount[];
      artifactPrepToken?: string;
      controlUrl?: string;
      env?: R<Record<string, string>>;
    }>
  | R<{
      reqId: string;
      type: "session.stop";
      sessionId: string;
      reason?: string;
    }>
  | R<{
      reqId: string;
      type: "session.restart";
      sessionId: string;
    }>
  | R<{
      reqId: string;
      type: "session.interrupt";
      sessionId: string;
    }>
  | R<{
      reqId: string;
      type: "session.files_list";
      sessionId: string;
      path?: string;
      maxDepth?: number;
      maxEntries?: number;
    }>
  | R<{
      reqId: string;
      type: "session.reset_workspace";
      notebookId: string;
      workspaceVolume?: string;
    }>
  | R<{
      reqId: string;
      type: "session.reconcile";
      sessionIds?: readonly string[];
    }>;

export type NotebookWorkspaceFileEntry = R<{
  path: string;
  name: string;
  kind: "file" | "dir";
  sizeBytes: number;
  modifiedAt?: string;
}>;

export type NotebookReconciledSession = R<{
  sessionId: string;
  notebookId: string;
  state: NotebookRunnerSessionState;
  bootId: string;
  lastActivityAt: number;
  deviceIds: readonly string[];
  milliShare: number;
}>;

export type NotebookKernelSpecInfo = R<{
  name: string;
  displayName: string;
  language?: string;
}>;

export type NotebookCtrlReply = R<{
  reqId: string;
  ok: boolean;
  machineId?: string;
  bootId?: string;
  sessionId?: string;
  errorCode?: NotebookCtrlErrorCode;
  error?: string;
  wallId?: string;
  wallProofDigest?: string;
  image?: string;
  imageDigest?: string;
  kernelSpec?: string;
  kernelSpecs?: readonly NotebookKernelSpecInfo[];
  state?: NotebookRunnerSessionState;
  files?: readonly NotebookWorkspaceFileEntry[];
  truncated?: boolean;
  sessions?: readonly NotebookReconciledSession[];
  removed?: boolean;
}>;

export type NotebookJupyterChannel = "shell" | "iopub" | "stdin" | "control" | "hb";

export type NotebookJupyterFrame = R<{
  v: 1;
  kind: "jupyter";
  sessionId: string;
  channel: NotebookJupyterChannel;
  header: R<Record<string, unknown>>;
  parent_header: R<Record<string, unknown>>;
  metadata: R<Record<string, unknown>>;
  content: R<Record<string, unknown>>;
  buffersB64?: readonly string[];
}>;

export type NotebookKernelTelemetryFrame = R<{
  v: 1;
  kind: "kernel.telemetry";
  sessionId: string;
  at: number;
  state: NotebookRunnerSessionState;
  rssBytes?: number;
  vramUsedBytes?: number;
  vramTotalBytes?: number;
  idleSec: number;
  lastActivityAt: number;
}>;

export type NotebookSessionStoppedFrame = R<{
  v: 1;
  kind: "session.stopped";
  sessionId: string;
  at: number;
  reason: "stopped" | "idle_timeout" | "kernel_exited" | "runner_shutdown" | "error";
  detail?: string;
  exitCode?: number | null;
}>;

export type NotebookIoEnvelope =
  | NotebookJupyterFrame
  | NotebookKernelTelemetryFrame
  | NotebookSessionStoppedFrame;
