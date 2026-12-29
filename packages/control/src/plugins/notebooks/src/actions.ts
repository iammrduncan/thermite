import { defineAction, definePluginAction, type PluginActionBinding } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginApi } from "@thermite/core/plugin";
import { checkPolicyAccess } from "@thermite/core/policy";
import { z } from "zod";
import { NOTEBOOK_ID_RE, renderNotebookToMarkdown, StarterTemplateSchema } from "./nbformat.ts";
import type { NotebookSessionManager } from "./session-manager.ts";
import type { NotebooksStore } from "./store.ts";

const MAX_CELL_EXECUTE_TIMEOUT_MS = 300_000;

const NotebookIdSchema = z
  .string()
  .regex(NOTEBOOK_ID_RE, "Invalid notebookId.")
  .describe("Unique notebook slug or identifier.");
const SessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .describe("Live notebook kernel session identifier.");
const NotebookScopeSchema = z
  .enum(["workspace", "run", "campaign"])
  .describe("Visibility scope for the notebook (workspace, run, or campaign).");
const NetworkModeSchema = z
  .enum(["offline", "egress"])
  .describe("Kernel container network mode (offline blocks outbound network; egress allows it).");
const WorkspaceModeSchema = z
  .enum(["persistent", "ephemeral"])
  .describe("Workspace storage mode (persistent volume vs. ephemeral per session).");
const KernelSessionStateSchema = z
  .enum(["starting", "idle", "busy", "restarting", "disconnected", "stopped"])
  .describe("Current lifecycle state of the kernel session.");
const ClientKindSchema = z
  .enum(["web", "vscode", "mcp", "cli", "api"])
  .describe("Client surface that initiated the kernel session.");

export const NotebookAttachRunSchema = z
  .object({
    runId: z
      .string()
      .min(1)
      .max(128)
      .describe("Run ID whose repository snapshot is attached read-only into the kernel."),
    commitRef: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Optional Git commit SHA or ref to check out (defaults to latest champion/HEAD)."),
  })
  .describe("Read-only run repository checkout mounted inside the kernel workspace.");

export const NotebookMountSchema = z
  .object({
    artifact: z
      .string()
      .min(1)
      .max(256)
      .describe("Logical artifact name or model/dataset identifier to mount."),
    target: z
      .string()
      .min(1)
      .max(512)
      .describe("Destination mount path inside the kernel container."),
    env: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Optional environment variable populated with the mounted path."),
    optional: z
      .boolean()
      .optional()
      .describe("When true, kernel start continues if this artifact is unavailable."),
    provider: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Artifact provider plugin ID (e.g. machinelearning-models)."),
    source: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Provider-specific source repository or URI for the artifact."),
    revision: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Pinned artifact revision, tag, or commit."),
    files: z
      .array(z.string().min(1).max(512))
      .max(64)
      .optional()
      .describe("Optional allowlist of relative file patterns to stage from the artifact."),
    digest: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Expected content digest (e.g. sha256:...) verifying staged files."),
  })
  .describe("Read-only artifact or model mount specification for a notebook kernel.");

export const NotebookTargetDefaultsSchema = z
  .object({
    machineId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Preferred enrolled machine ID to run the kernel on."),
    deviceIds: z
      .array(z.string().min(1).max(128))
      .max(16)
      .optional()
      .describe("Specific device IDs on the target machine to allocate to the kernel."),
    gpuMilliShare: z
      .number()
      .int()
      .min(0)
      .max(16_000)
      .optional()
      .describe("GPU share in milli-devices (1000 = 1 full GPU; 0 for CPU-only)."),
    cpuCores: z
      .number()
      .min(0)
      .max(512)
      .optional()
      .describe("CPU core limit allocated to the kernel container."),
    memoryMb: z
      .number()
      .int()
      .min(64)
      .max(4_194_304)
      .optional()
      .describe("Memory limit in MiB allocated to the kernel container."),
    exclusive: z
      .boolean()
      .optional()
      .describe("Reserve target device(s) exclusively without sharing across jobs."),
    image: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("Container image used to launch the notebook kernel."),
    kernelSpec: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Jupyter kernelspec name inside the container (e.g. python3)."),
    networkMode: NetworkModeSchema.optional().describe(
      "Container network policy for the kernel (offline or egress).",
    ),
    workspaceMode: WorkspaceModeSchema.optional().describe(
      "Workspace persistence mode for /workspace (persistent or ephemeral).",
    ),
    idleTimeoutSec: z
      .number()
      .int()
      .min(0)
      .max(86_400)
      .optional()
      .describe("Seconds of inactivity before automatically stopping the kernel (0 disables)."),
    attachRun: NotebookAttachRunSchema.nullable()
      .optional()
      .describe("Run repository checkout attached read-only into the kernel (null clears)."),
    mounts: z
      .array(NotebookMountSchema)
      .max(32)
      .optional()
      .describe("Read-only artifact mounts attached when launching the kernel."),
  })
  .describe("Default hardware, image, isolation, and mount settings for launching a kernel.");

export const SessionSummarySchema = z.object({
  sessionId: z.string().describe("Unique kernel session identifier."),
  notebookId: z.string().nullable().describe("Notebook ID bound to this session, if any."),
  machineId: z.string().describe("Enrolled machine ID hosting the kernel."),
  runnerBootId: z.string().nullable().describe("Runner boot generation ID, if reported."),
  deviceIds: z.array(z.string()).describe("Device IDs leased by the kernel."),
  milliShare: z.number().int().describe("GPU milli-device share allocated (1000 = 1 GPU)."),
  wallId: z.string().nullable().describe("Execution wall plugin ID enforcing kernel isolation."),
  image: z.string().nullable().describe("Container image running the kernel."),
  networkMode: NetworkModeSchema,
  attachRunId: z.string().nullable().describe("Attached read-only run ID, if any."),
  attachCommitRef: z.string().nullable().describe("Checked-out commit ref for attachRun, if any."),
  mounts: z.array(z.record(z.string(), z.unknown())).describe("Active read-only artifact mounts."),
  clientKind: z.string().describe("Client surface that launched the kernel."),
  state: KernelSessionStateSchema,
  idleTimeoutSec: z.number().int().describe("Configured inactivity auto-stop timeout in seconds."),
  startedBy: z.string().nullable().describe("Principal ID that started the kernel."),
  startedAt: z.string().describe("ISO-8601 timestamp when the kernel started."),
  lastActivityAt: z.string().describe("ISO-8601 timestamp of most recent execution or message."),
  stoppedAt: z.string().nullable().describe("ISO-8601 timestamp when the kernel stopped, or null."),
  stopReason: z.string().nullable().describe("Recorded stop reason, or null while running."),
  kernelSpec: z.string().describe("Jupyter kernelspec name."),
  workspaceMode: WorkspaceModeSchema,
  wallProofDigest: z
    .string()
    .optional()
    .describe("SHA-256 digest of the runner wall self-test proof."),
  imageDigest: z.string().optional().describe("Resolved container image digest."),
  connections: z.number().int().min(0).describe("Active WebSocket client connections attached."),
  telemetry: z
    .object({
      at: z.number().describe("Telemetry sample epoch timestamp in milliseconds."),
      rssBytes: z.number().optional().describe("Kernel resident memory usage in bytes."),
      vramUsedBytes: z.number().optional().describe("Observed GPU VRAM used in bytes."),
      vramTotalBytes: z.number().optional().describe("Total GPU VRAM available in bytes."),
      idleSec: z.number().describe("Seconds since last kernel execution."),
    })
    .optional()
    .describe("Latest memory, VRAM, and idle telemetry sample."),
});

export const NotebookSummarySchema = z.object({
  id: z.string().describe("Unique notebook identifier."),
  title: z.string().describe("Notebook display title."),
  description: z.string().describe("Notebook summary text."),
  scope: NotebookScopeSchema,
  scopeId: z.string().nullable().describe("Primary run or campaign scope ID, or null."),
  scopeRunIds: z.array(z.string()).nullable().describe("Additional scoped run IDs, if any."),
  scopeCampaignIds: z
    .array(z.string())
    .nullable()
    .describe("Additional scoped campaign IDs, if any."),
  defaultTarget: NotebookTargetDefaultsSchema,
  revision: z.number().int().min(1).describe("Monotonic optimistic-concurrency revision number."),
  htmlTrusted: z.boolean().describe("Whether rich HTML outputs are marked trusted."),
  workspaceVolume: z.string().describe("Persistent workspace volume identifier on runners."),
  cellCount: z.number().int().min(0).describe("Number of cells in the notebook."),
  createdBy: z.string().nullable().describe("Principal ID that created the notebook."),
  createdAt: z.string().describe("ISO-8601 creation timestamp."),
  updatedAt: z.string().describe("ISO-8601 last-update timestamp."),
  activeSession: SessionSummarySchema.nullable()
    .optional()
    .describe("Currently running kernel session, if any."),
});

export const NotebookRecordSchema = NotebookSummarySchema.extend({
  doc: z.record(z.string(), z.unknown()).describe("Full nbformat v4.5 JSON notebook document."),
});

export const WorkspaceFileEntrySchema = z.object({
  path: z.string().describe("Relative file path inside /workspace."),
  name: z.string().describe("Basename of the file or directory."),
  kind: z.enum(["file", "dir"]).describe("Entry kind (file or dir)."),
  sizeBytes: z.number().int().min(0).describe("File size in bytes (0 for directories)."),
  modifiedAt: z.string().optional().describe("ISO-8601 last-modified timestamp."),
});

// Input & output schemas for all 15 notebooks.* actions
export const NotebooksListInputSchema = z.object({
  scope: NotebookScopeSchema.optional().describe("Filter notebooks by visibility scope."),
  scopeId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Filter notebooks matching this run or campaign scope ID."),
  runId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Filter notebooks linked to a specific run ID."),
  machineId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Filter notebooks whose default target or active session uses this machine ID."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Maximum number of notebooks to return (1-200)."),
  offset: z.coerce
    .number()
    .int()
    .min(0)
    .max(100_000)
    .optional()
    .describe("Number of matching notebooks to skip for pagination."),
});
export const NotebooksListOutputSchema = z.object({
  notebooks: z
    .array(NotebookSummarySchema)
    .describe("Notebooks visible to the caller with active kernel summaries."),
});

export const NotebooksGetInputSchema = z.object({
  notebookId: NotebookIdSchema,
});
export const NotebooksGetOutputSchema = z.object({
  notebook: NotebookRecordSchema.describe("Full notebook metadata and nbformat v4.5 document."),
  activeSession: SessionSummarySchema.nullable().describe(
    "Currently running kernel session for this notebook, or null.",
  ),
});

export const NotebooksCreateInputSchema = z.object({
  id: NotebookIdSchema.optional().describe(
    "Optional custom notebook slug (auto-generated when omitted).",
  ),
  title: z.string().trim().min(1).max(200).describe("Display title for the new notebook."),
  description: z
    .string()
    .max(2000)
    .optional()
    .describe("Optional summary describing the notebook's purpose."),
  template: StarterTemplateSchema.optional().describe(
    "Starter template used to seed initial cells (blank, champion_inspect, or gpu_benchmark).",
  ),
  scope: NotebookScopeSchema.optional().describe("Visibility scope (defaults to workspace)."),
  scopeId: z
    .string()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe("Run or campaign ID when scope is run or campaign."),
  scopeRunIds: z
    .array(z.string().min(1).max(128))
    .max(64)
    .nullable()
    .optional()
    .describe("Additional run IDs granted scoped access to this notebook."),
  scopeCampaignIds: z
    .array(z.string().min(1).max(128))
    .max(64)
    .nullable()
    .optional()
    .describe("Additional campaign IDs granted scoped access to this notebook."),
  defaultTarget: NotebookTargetDefaultsSchema.optional().describe(
    "Default compute target, container image, and mounts for kernel launches.",
  ),
  doc: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional initial nbformat v4.5 JSON document."),
});
export const NotebooksCreateOutputSchema = z.object({
  notebook: NotebookRecordSchema.describe("Newly created notebook record."),
});

export const NotebooksSaveInputSchema = z.object({
  notebookId: NotebookIdSchema,
  expectedRevision: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Expected current revision number for optimistic compare-and-swap protection."),
  title: z.string().trim().min(1).max(200).optional().describe("Updated notebook display title."),
  description: z.string().max(2000).optional().describe("Updated notebook description."),
  scope: NotebookScopeSchema.optional().describe("Updated visibility scope."),
  scopeId: z
    .string()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe("Updated primary run or campaign scope ID."),
  scopeRunIds: z
    .array(z.string().min(1).max(128))
    .max(64)
    .nullable()
    .optional()
    .describe("Updated list of scoped run IDs."),
  scopeCampaignIds: z
    .array(z.string().min(1).max(128))
    .max(64)
    .nullable()
    .optional()
    .describe("Updated list of scoped campaign IDs."),
  defaultTarget: NotebookTargetDefaultsSchema.optional().describe(
    "Updated default hardware, image, and mount configuration.",
  ),
  doc: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Updated nbformat v4.5 notebook JSON document."),
  trustHtml: z
    .boolean()
    .optional()
    .describe("Mark rich HTML cell outputs as trusted (requires notebooks:execute capability)."),
});
export const NotebooksSaveOutputSchema = z.object({
  notebook: NotebookRecordSchema.describe("Saved notebook record at its incremented revision."),
});

export const NotebooksDeleteInputSchema = z.object({
  notebookId: NotebookIdSchema,
});
export const NotebooksDeleteOutputSchema = z.object({
  deleted: z.literal(true).describe("Confirmation that the notebook was deleted."),
  notebookId: NotebookIdSchema,
  workspaceVolume: z.string().describe("Persistent workspace volume name queued for cleanup."),
});

export const NotebooksImportInputSchema = z.object({
  id: NotebookIdSchema.optional().describe(
    "Optional custom notebook slug (auto-generated when omitted).",
  ),
  title: z.string().trim().min(1).max(200).describe("Display title for the imported notebook."),
  description: z.string().max(2000).optional().describe("Optional notebook description."),
  scope: NotebookScopeSchema.optional().describe("Visibility scope (defaults to workspace)."),
  scopeId: z
    .string()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .describe("Run or campaign ID when scope is run or campaign."),
  scopeRunIds: z
    .array(z.string().min(1).max(128))
    .max(64)
    .nullable()
    .optional()
    .describe("Additional run IDs granted scoped access."),
  scopeCampaignIds: z
    .array(z.string().min(1).max(128))
    .max(64)
    .nullable()
    .optional()
    .describe("Additional campaign IDs granted scoped access."),
  defaultTarget: NotebookTargetDefaultsSchema.optional().describe(
    "Default compute target and mounts for kernel launches.",
  ),
  ipynb: z
    .record(z.string(), z.unknown())
    .describe("Raw nbformat v4.x .ipynb JSON payload to normalize and import as untrusted."),
});
export const NotebooksImportOutputSchema = z.object({
  notebook: NotebookRecordSchema.describe("Imported and normalized notebook record."),
});

export const NotebooksSessionsListInputSchema = z.object({
  notebookId: NotebookIdSchema.optional().describe(
    "Filter sessions belonging to this notebook ID.",
  ),
  machineId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Filter sessions running on this machine ID."),
  state: KernelSessionStateSchema.optional().describe("Filter sessions by kernel lifecycle state."),
  activeOnly: z.boolean().optional().describe("When true, exclude stopped kernel sessions."),
});
export const NotebooksSessionsListOutputSchema = z.object({
  sessions: z.array(SessionSummarySchema).describe("Matching notebook kernel session summaries."),
});

export const NotebooksKernelStartInputSchema = z.object({
  notebookId: NotebookIdSchema,
  machineId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Override target machine ID (defaults to notebook's defaultTarget.machineId)."),
  deviceIds: z
    .array(z.string().min(1).max(128))
    .max(16)
    .optional()
    .describe("Specific device IDs on the target machine to lease for this kernel."),
  gpuMilliShare: z
    .number()
    .int()
    .min(0)
    .max(16_000)
    .optional()
    .describe("GPU share in milli-devices (1000 = 1 GPU; 0 for CPU-only)."),
  cpuCores: z
    .number()
    .min(0)
    .max(512)
    .optional()
    .describe("CPU cores allocated to the kernel container."),
  memoryMb: z
    .number()
    .int()
    .min(64)
    .max(4_194_304)
    .optional()
    .describe("Memory limit in MiB for the kernel container."),
  exclusive: z
    .boolean()
    .optional()
    .describe("Request exclusive device reservation for this kernel session."),
  image: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe("Container image reference for launching the kernel."),
  kernelSpec: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Jupyter kernelspec name to launch inside the container."),
  networkMode: NetworkModeSchema.optional().describe("Container network policy override."),
  workspaceMode: WorkspaceModeSchema.optional().describe("Workspace volume persistence override."),
  idleTimeoutSec: z
    .number()
    .int()
    .min(0)
    .max(86_400)
    .optional()
    .describe("Idle auto-shutdown timeout in seconds (0 disables)."),
  attachRun: NotebookAttachRunSchema.nullable()
    .optional()
    .describe("Run repository checkout to mount read-only (null disables attachment)."),
  mounts: z
    .array(NotebookMountSchema)
    .max(32)
    .optional()
    .describe("Artifact or model mounts to attach for this session."),
  clientKind: ClientKindSchema.optional().describe(
    "Originating client surface (web, vscode, mcp, cli, or api).",
  ),
});
export const NotebooksKernelStartOutputSchema = z.object({
  session: SessionSummarySchema.describe("Started notebook kernel session summary."),
});

export const NotebooksKernelStopInputSchema = z.object({
  sessionId: SessionIdSchema,
  reason: z
    .string()
    .max(128)
    .optional()
    .describe("Optional audit reason recorded for stopping the kernel."),
});
export const NotebooksKernelStopOutputSchema = z.object({
  stopped: z.literal(true).describe("Confirmation that the kernel session was stopped."),
  sessionId: z.string().describe("Stopped kernel session identifier."),
});

export const NotebooksKernelRestartInputSchema = z.object({
  sessionId: SessionIdSchema,
});
export const NotebooksKernelRestartOutputSchema = z.object({
  session: SessionSummarySchema.describe("Restarted kernel session summary."),
});

export const NotebooksKernelInterruptInputSchema = z.object({
  sessionId: SessionIdSchema,
});
export const NotebooksKernelInterruptOutputSchema = z.object({
  interrupted: z.literal(true).describe("Confirmation that SIGINT was dispatched to the kernel."),
  sessionId: z.string().describe("Interrupted kernel session identifier."),
});

export const NotebooksCellExecuteInputSchema = z.object({
  sessionId: SessionIdSchema,
  code: z
    .string()
    .max(512 * 1024)
    .describe("Source code string to execute on the kernel."),
  cellId: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional notebook cell ID to persist execution outputs onto."),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_CELL_EXECUTE_TIMEOUT_MS)
    .optional()
    .describe("Maximum synchronous execution timeout in milliseconds (1000-300000)."),
  storeHistory: z
    .boolean()
    .optional()
    .describe("Record this execution in the kernel's IPython history."),
  stopOnError: z
    .boolean()
    .optional()
    .describe("Abort queued executions if this cell raises an unhandled error."),
});
export const NotebooksCellExecuteOutputSchema = z.object({
  sessionId: z.string().describe("Kernel session ID where code executed."),
  msgId: z.string().describe("Jupyter protocol message ID for this execution."),
  executionCount: z
    .number()
    .int()
    .nullable()
    .describe("Monotonic kernel execution counter, or null if not incremented."),
  status: z
    .enum(["ok", "error", "abort"])
    .describe("Execution outcome status (ok, error, or abort)."),
  durationMs: z.number().min(0).describe("Wall-clock execution duration in milliseconds."),
  outputs: z
    .array(z.record(z.string(), z.unknown()))
    .describe("Captured Jupyter nbformat output objects (streams, display data, errors)."),
  error: z
    .object({
      ename: z.string().describe("Exception class or error name."),
      evalue: z.string().describe("Exception message value."),
      traceback: z.array(z.string()).describe("Formatted traceback lines."),
    })
    .optional()
    .describe("Structured error payload when status is error."),
  notebookRevision: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Updated notebook revision if cell outputs were saved to cellId."),
});

export const NotebooksFilesListInputSchema = z.object({
  sessionId: SessionIdSchema,
  path: z
    .string()
    .max(512)
    .optional()
    .describe("Relative directory path inside /workspace to list (defaults to workspace root)."),
  maxDepth: z
    .number()
    .int()
    .min(1)
    .max(4)
    .optional()
    .describe("Maximum directory traversal depth (1-4)."),
  maxEntries: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum number of file/directory entries to return (1-500)."),
});
export const NotebooksFilesListOutputSchema = z.object({
  sessionId: z.string().describe("Kernel session ID queried."),
  path: z.string().describe("Resolved relative directory path listed."),
  files: z.array(WorkspaceFileEntrySchema).describe("Entries found under the requested directory."),
  truncated: z.boolean().describe("True when additional entries exceeded maxEntries."),
});

export const NotebooksResetWorkspaceInputSchema = z.object({
  notebookId: NotebookIdSchema,
  machineId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Target machine ID whose persistent workspace volume should be removed."),
});
export const NotebooksResetWorkspaceOutputSchema = z.object({
  reset: z.literal(true).describe("Confirmation that workspace reset was accepted."),
  notebookId: NotebookIdSchema,
  workspaceVolume: z.string().describe("Name of the workspace volume reset or queued for removal."),
  queued: z
    .boolean()
    .describe("True when volume deletion was queued for the runner rather than completed inline."),
});

export const NotebooksSnapshotKbInputSchema = z.object({
  notebookId: NotebookIdSchema,
  collectionId: z
    .string()
    .min(1)
    .max(128)
    .describe("Destination Knowledge Base collection ID for the rendered snapshot."),
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Optional KB item title (defaults to notebook title and revision)."),
  path: z
    .string()
    .max(512)
    .optional()
    .describe("Optional virtual path inside the destination KB collection."),
  tags: z
    .array(z.string().min(1).max(64))
    .max(32)
    .optional()
    .describe("Optional tags attached to the created KB item."),
  includeOutputs: z
    .boolean()
    .optional()
    .describe("Include rendered cell outputs in the Markdown snapshot (defaults to true)."),
});
export const NotebooksSnapshotKbOutputSchema = z.object({
  itemId: z.string().describe("Created or updated KB item ID."),
  versionId: z.string().describe("Created KB item version ID."),
  collectionId: z.string().describe("Destination KB collection ID."),
  path: z.string().optional().describe("Stored virtual path inside the KB collection."),
  version: z.number().int().min(1).describe("KB item version number."),
  notebookId: NotebookIdSchema,
  notebookRevision: z
    .number()
    .int()
    .min(1)
    .describe("Notebook revision that was rendered into the snapshot."),
});

export const NOTEBOOKS_PLUGIN_ACTIONS = {
  list: defineAction({
    name: "notebooks.list",
    summary: "List notebooks visible within caller scope with active kernel summaries.",
    capability: "notebooks:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/notebooks/items", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite notebooks list" },
    input: NotebooksListInputSchema,
    output: NotebooksListOutputSchema,
  }),
  get: defineAction({
    name: "notebooks.get",
    summary: "Fetch a notebook document (nbformat v4.5), revision, defaults, and active kernel.",
    capability: "notebooks:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "GET",
      path: "/v1/plugins/notebooks/items/:notebookId",
      cacheControl: "no-store",
    },
    mcp: { readOnly: true },
    cli: { path: "thermite notebooks get" },
    input: NotebooksGetInputSchema,
    output: NotebooksGetOutputSchema,
  }),
  create: defineAction({
    name: "notebooks.create",
    summary: "Create a new blank or starter nbformat v4.5 notebook.",
    capability: "notebooks:write",
    idempotent: false,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/items",
      status: 201,
      cacheControl: "no-store",
      maxBodyBytes: 10 * 1024 * 1024,
    },
    cli: { path: "thermite notebooks create" },
    input: NotebooksCreateInputSchema,
    output: NotebooksCreateOutputSchema,
  }),
  save: defineAction({
    name: "notebooks.save",
    summary: "Save notebook cells, metadata, defaults, or HTML trust with expectedRevision CAS.",
    capability: "notebooks:write",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "PATCH",
      path: "/v1/plugins/notebooks/items/:notebookId",
      cacheControl: "no-store",
      maxBodyBytes: 10 * 1024 * 1024,
    },
    cli: { path: "thermite notebooks save" },
    input: NotebooksSaveInputSchema,
    output: NotebooksSaveOutputSchema,
  }),
  delete: defineAction({
    name: "notebooks.delete",
    summary: "Delete a notebook, stop any active kernel, and remove its persistent workspace.",
    capability: "notebooks:write",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "DELETE",
      path: "/v1/plugins/notebooks/items/:notebookId",
      cacheControl: "no-store",
    },
    mcp: { destructive: true },
    cli: { path: "thermite notebooks delete" },
    input: NotebooksDeleteInputSchema,
    output: NotebooksDeleteOutputSchema,
  }),
  import: defineAction({
    name: "notebooks.import",
    summary: "Import and normalize an nbformat v4.x .ipynb notebook (always untrusted on import).",
    capability: "notebooks:write",
    idempotent: false,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/import",
      status: 201,
      cacheControl: "no-store",
      maxBodyBytes: 10 * 1024 * 1024,
    },
    cli: { path: "thermite notebooks import" },
    input: NotebooksImportInputSchema,
    output: NotebooksImportOutputSchema,
  }),
  sessions_list: defineAction({
    name: "notebooks.sessions_list",
    summary: "List active and recent notebook kernel sessions across enrolled target machines.",
    capability: "notebooks:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/notebooks/sessions", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite notebooks sessions-list" },
    input: NotebooksSessionsListInputSchema,
    output: NotebooksSessionsListOutputSchema,
  }),
  kernel_start: defineAction({
    name: "notebooks.kernel_start",
    summary: "Start an isolated notebook kernel session on an eligible target machine.",
    capability: "notebooks:execute",
    idempotent: false,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/items/:notebookId/kernel/start",
      status: 201,
      cacheControl: "no-store",
    },
    cli: { path: "thermite notebooks kernel-start" },
    input: NotebooksKernelStartInputSchema,
    output: NotebooksKernelStartOutputSchema,
  }),
  kernel_stop: defineAction({
    name: "notebooks.kernel_stop",
    summary: "Stop a running notebook kernel session and release its device lease.",
    capability: "notebooks:execute",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/sessions/:sessionId/stop",
      cacheControl: "no-store",
    },
    cli: { path: "thermite notebooks kernel-stop" },
    input: NotebooksKernelStopInputSchema,
    output: NotebooksKernelStopOutputSchema,
  }),
  kernel_restart: defineAction({
    name: "notebooks.kernel_restart",
    summary: "Restart a running notebook kernel in place while preserving /workspace and mounts.",
    capability: "notebooks:execute",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/sessions/:sessionId/restart",
      cacheControl: "no-store",
    },
    cli: { path: "thermite notebooks kernel-restart" },
    input: NotebooksKernelRestartInputSchema,
    output: NotebooksKernelRestartOutputSchema,
  }),
  kernel_interrupt: defineAction({
    name: "notebooks.kernel_interrupt",
    summary: "Interrupt the currently executing cell on a notebook kernel session.",
    capability: "notebooks:execute",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/sessions/:sessionId/interrupt",
      cacheControl: "no-store",
    },
    cli: { path: "thermite notebooks kernel-interrupt" },
    input: NotebooksKernelInterruptInputSchema,
    output: NotebooksKernelInterruptOutputSchema,
  }),
  cell_execute: defineAction({
    name: "notebooks.cell_execute",
    summary: "Execute code synchronously on an active notebook kernel (bounded <= 300s).",
    capability: "notebooks:execute",
    idempotent: false,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/sessions/:sessionId/execute",
      cacheControl: "no-store",
    },
    cli: { path: "thermite notebooks cell-execute" },
    input: NotebooksCellExecuteInputSchema,
    output: NotebooksCellExecuteOutputSchema,
  }),
  files_list: defineAction({
    name: "notebooks.files_list",
    summary: "List read-only workspace files in a live notebook kernel session.",
    capability: "notebooks:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "GET",
      path: "/v1/plugins/notebooks/sessions/:sessionId/files",
      cacheControl: "no-store",
    },
    mcp: { readOnly: true },
    cli: { path: "thermite notebooks files-list" },
    input: NotebooksFilesListInputSchema,
    output: NotebooksFilesListOutputSchema,
  }),
  reset_workspace: defineAction({
    name: "notebooks.reset_workspace",
    summary: "Stop any active kernel on a notebook and delete its persistent workspace volume.",
    capability: "notebooks:execute",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/items/:notebookId/reset-workspace",
      cacheControl: "no-store",
    },
    mcp: { destructive: true },
    cli: { path: "thermite notebooks reset-workspace" },
    input: NotebooksResetWorkspaceInputSchema,
    output: NotebooksResetWorkspaceOutputSchema,
  }),
  snapshot_kb: defineAction({
    name: "notebooks.snapshot_kb",
    summary: "Render a notebook and its outputs to Markdown and save into a Knowledge collection.",
    capability: "notebooks:write",
    idempotent: false,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/notebooks/items/:notebookId/snapshot-kb",
      status: 201,
      cacheControl: "no-store",
    },
    cli: { path: "thermite notebooks snapshot-kb" },
    input: NotebooksSnapshotKbInputSchema,
    output: NotebooksSnapshotKbOutputSchema,
  }),
} as const;

export function buildNotebookActionBindings(
  t: PluginApi,
  store: NotebooksStore,
  sessions: NotebookSessionManager,
): readonly PluginActionBinding[] {
  return [
    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.list, async (input, ctx) => {
      const items = await store.list(ctx.grant, {
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
      });
      return {
        notebooks: items.map((nb) => ({
          ...nb,
          defaultTarget: { ...nb.defaultTarget },
          activeSession: sessions.findActiveSessionForNotebook(nb.id),
        })) as z.output<typeof NotebooksListOutputSchema>["notebooks"],
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.get, async (input, ctx) => {
      const nb = await store.get(ctx.grant, input.notebookId);
      const activeSession = sessions.findActiveSessionForNotebook(nb.id);
      return {
        notebook: { ...nb, activeSession } as unknown as z.output<typeof NotebookRecordSchema>,
        activeSession: activeSession as z.output<typeof SessionSummarySchema> | null,
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.create, async (input, ctx) => {
      const nb = await store.create(ctx.grant, ctx.actor.principalId, {
        ...(input.id !== undefined ? { id: input.id } : {}),
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.template !== undefined ? { template: input.template } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
        ...(input.scopeRunIds !== undefined ? { scopeRunIds: input.scopeRunIds } : {}),
        ...(input.scopeCampaignIds !== undefined
          ? { scopeCampaignIds: input.scopeCampaignIds }
          : {}),
        ...(input.defaultTarget !== undefined
          ? {
              defaultTarget: input.defaultTarget as Parameters<
                NotebooksStore["create"]
              >[2]["defaultTarget"],
            }
          : {}),
        ...(input.doc !== undefined ? { doc: input.doc } : {}),
      });
      return {
        notebook: nb as unknown as z.output<typeof NotebookRecordSchema>,
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.save, async (input, ctx) => {
      if (input.trustHtml === true) {
        const execCheck = checkPolicyAccess(ctx.grant, "notebooks:execute", ctx.nowMs, {
          installedPluginPrefixes: ["notebooks"],
        });
        if (!execCheck.ok) {
          throw new ThermiteError(
            "FORBIDDEN",
            'Setting trustHtml=true requires "notebooks:execute" capability.',
          );
        }
      }
      const nb = await store.save(ctx.grant, ctx.actor.principalId, {
        notebookId: input.notebookId,
        ...(input.expectedRevision !== undefined
          ? { expectedRevision: input.expectedRevision }
          : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
        ...(input.scopeRunIds !== undefined ? { scopeRunIds: input.scopeRunIds } : {}),
        ...(input.scopeCampaignIds !== undefined
          ? { scopeCampaignIds: input.scopeCampaignIds }
          : {}),
        ...(input.defaultTarget !== undefined
          ? {
              defaultTarget: input.defaultTarget as Parameters<
                NotebooksStore["save"]
              >[2]["defaultTarget"],
            }
          : {}),
        ...(input.doc !== undefined ? { doc: input.doc } : {}),
        ...(input.trustHtml !== undefined ? { trustHtml: input.trustHtml } : {}),
      });
      return {
        notebook: nb as unknown as z.output<typeof NotebookRecordSchema>,
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.delete, async (input, ctx) => {
      // Enforce notebook existence and PolicyScope before probing live kernel sessions.
      await store.get(ctx.grant, input.notebookId);
      const active = sessions.findActiveSessionForNotebook(input.notebookId);
      if (active) {
        const execCheck = checkPolicyAccess(ctx.grant, "notebooks:execute", ctx.nowMs, {
          installedPluginPrefixes: ["notebooks"],
        });
        if (!execCheck.ok) {
          throw new ThermiteError(
            "FORBIDDEN",
            'Deleting a notebook with an active kernel requires "notebooks:execute" capability.',
          );
        }
        await sessions.stopKernel(ctx.grant, active.sessionId, "notebook_deleted");
      }
      const res = await store.delete(ctx.grant, input.notebookId);
      await sessions.queueWorkspaceCleanupOnDelete(
        res.notebookId,
        res.workspaceVolume,
        active?.machineId ?? res.machineId,
      );
      return {
        deleted: true as const,
        notebookId: res.notebookId,
        workspaceVolume: res.workspaceVolume,
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.import, async (input, ctx) => {
      const nb = await store.importNotebook(ctx.grant, ctx.actor.principalId, {
        ...(input.id !== undefined ? { id: input.id } : {}),
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
        ...(input.scopeRunIds !== undefined ? { scopeRunIds: input.scopeRunIds } : {}),
        ...(input.scopeCampaignIds !== undefined
          ? { scopeCampaignIds: input.scopeCampaignIds }
          : {}),
        ...(input.defaultTarget !== undefined
          ? {
              defaultTarget: input.defaultTarget as Parameters<
                NotebooksStore["importNotebook"]
              >[2]["defaultTarget"],
            }
          : {}),
        ipynb: input.ipynb,
      });
      return {
        notebook: nb as unknown as z.output<typeof NotebookRecordSchema>,
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.sessions_list, async (input, ctx) => {
      const list = await sessions.listSessions(ctx.grant, {
        ...(input.notebookId !== undefined ? { notebookId: input.notebookId } : {}),
        ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.activeOnly !== undefined ? { activeOnly: input.activeOnly } : {}),
      });
      return {
        sessions: list as unknown as z.output<typeof NotebooksSessionsListOutputSchema>["sessions"],
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.kernel_start, async (input, ctx) => {
      const session = await sessions.startKernel(ctx.grant, ctx.actor.principalId, {
        notebookId: input.notebookId,
        ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
        ...(input.deviceIds !== undefined ? { deviceIds: input.deviceIds } : {}),
        ...(input.gpuMilliShare !== undefined ? { gpuMilliShare: input.gpuMilliShare } : {}),
        ...(input.cpuCores !== undefined ? { cpuCores: input.cpuCores } : {}),
        ...(input.memoryMb !== undefined ? { memoryMb: input.memoryMb } : {}),
        ...(input.exclusive !== undefined ? { exclusive: input.exclusive } : {}),
        ...(input.image !== undefined ? { image: input.image } : {}),
        ...(input.kernelSpec !== undefined ? { kernelSpec: input.kernelSpec } : {}),
        ...(input.networkMode !== undefined ? { networkMode: input.networkMode } : {}),
        ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
        ...(input.idleTimeoutSec !== undefined ? { idleTimeoutSec: input.idleTimeoutSec } : {}),
        ...(input.attachRun !== undefined ? { attachRun: input.attachRun } : {}),
        ...(input.mounts !== undefined ? { mounts: input.mounts } : {}),
        ...(input.clientKind !== undefined ? { clientKind: input.clientKind } : {}),
        ...(ctx.viaWebPairing ? { viaWebPairing: true } : {}),
      });
      return { session: session as unknown as z.output<typeof SessionSummarySchema> };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.kernel_stop, async (input, ctx) =>
      sessions.stopKernel(ctx.grant, input.sessionId, input.reason),
    ),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.kernel_restart, async (input, ctx) => {
      const session = await sessions.restartKernel(ctx.grant, input.sessionId);
      return { session: session as unknown as z.output<typeof SessionSummarySchema> };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.kernel_interrupt, async (input, ctx) =>
      sessions.interruptKernel(ctx.grant, input.sessionId),
    ),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.cell_execute, async (input, ctx) => {
      const result = await sessions.executeCellSync(
        ctx.grant,
        ctx.actor.principalId,
        input.sessionId,
        {
          code: input.code,
          ...(input.cellId !== undefined ? { cellId: input.cellId } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.storeHistory !== undefined ? { storeHistory: input.storeHistory } : {}),
          ...(input.stopOnError !== undefined ? { stopOnError: input.stopOnError } : {}),
        },
      );
      return result as unknown as z.output<typeof NotebooksCellExecuteOutputSchema>;
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.files_list, async (input, ctx) => {
      const res = await sessions.listFiles(ctx.grant, input.sessionId, {
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
        ...(input.maxEntries !== undefined ? { maxEntries: input.maxEntries } : {}),
      });
      return {
        sessionId: res.sessionId,
        path: res.path,
        files: [...res.files],
        truncated: res.truncated,
      };
    }),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.reset_workspace, async (input, ctx) =>
      sessions.resetWorkspace(ctx.grant, input.notebookId, {
        ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
      }),
    ),

    definePluginAction(NOTEBOOKS_PLUGIN_ACTIONS.snapshot_kb, async (input, ctx) => {
      const nb = await store.get(ctx.grant, input.notebookId);
      const md = renderNotebookToMarkdown(input.title ?? nb.title, nb.doc, {
        notebookId: nb.id,
        revision: nb.revision,
        description: nb.description,
        includeOutputs: input.includeOutputs ?? true,
      });
      const written = await t.callAction(
        "kb.item_write",
        {
          collectionId: input.collectionId,
          title: input.title ?? `${nb.title} (r${nb.revision})`,
          content: md,
          kind: "note",
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(nb.scope === "run" && nb.scopeId ? { runId: nb.scopeId } : {}),
          ...(nb.scope === "campaign" && nb.scopeId ? { campaignId: nb.scopeId } : {}),
        },
        ctx.grant,
      );
      return {
        itemId: written.itemId,
        versionId: written.versionId,
        collectionId: written.collectionId,
        ...(written.path !== undefined ? { path: written.path } : {}),
        version: written.version ?? 1,
        notebookId: nb.id,
        notebookRevision: nb.revision,
      };
    }),
  ];
}
