import { defineAction, definePluginAction, type PluginActionBinding } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginApi } from "@thermite/core/plugin";
import { checkPolicyAccess } from "@thermite/core/policy";
import { z } from "zod";
import { NOTEBOOK_ID_RE, renderNotebookToMarkdown, StarterTemplateSchema } from "./nbformat.ts";
import { MAX_CELL_EXECUTE_TIMEOUT_MS, type NotebookSessionManager } from "./session-manager.ts";
import type { NotebooksStore } from "./store.ts";

const NotebookIdSchema = z.string().regex(NOTEBOOK_ID_RE, "Invalid notebookId.");
const SessionIdSchema = z.string().min(1).max(128);
const NotebookScopeSchema = z.enum(["workspace", "run", "campaign"]);
const NetworkModeSchema = z.enum(["offline", "egress"]);
const WorkspaceModeSchema = z.enum(["persistent", "ephemeral"]);
const KernelSessionStateSchema = z.enum([
  "starting",
  "idle",
  "busy",
  "restarting",
  "disconnected",
  "stopped",
]);
const ClientKindSchema = z.enum(["web", "vscode", "mcp", "cli", "api"]);

export const NotebookAttachRunSchema = z.object({
  runId: z.string().min(1).max(128),
  commitRef: z.string().min(1).max(256).optional(),
});

export const NotebookMountSchema = z.object({
  artifact: z.string().min(1).max(256),
  target: z.string().min(1).max(512),
  env: z.string().min(1).max(128).optional(),
  optional: z.boolean().optional(),
  provider: z.string().min(1).max(128).optional(),
  source: z.string().min(1).max(256).optional(),
  revision: z.string().min(1).max(256).optional(),
  files: z.array(z.string().min(1).max(512)).max(64).optional(),
  digest: z.string().min(1).max(256).optional(),
});

export const NotebookTargetDefaultsSchema = z.object({
  machineId: z.string().min(1).max(128).optional(),
  deviceIds: z.array(z.string().min(1).max(128)).max(16).optional(),
  gpuMilliShare: z.number().int().min(0).max(16_000).optional(),
  cpuCores: z.number().min(0).max(512).optional(),
  memoryMb: z.number().int().min(64).max(4_194_304).optional(),
  exclusive: z.boolean().optional(),
  image: z.string().min(1).max(512).optional(),
  kernelSpec: z.string().min(1).max(128).optional(),
  networkMode: NetworkModeSchema.optional(),
  workspaceMode: WorkspaceModeSchema.optional(),
  idleTimeoutSec: z.number().int().min(0).max(86_400).optional(),
  attachRun: NotebookAttachRunSchema.nullable().optional(),
  mounts: z.array(NotebookMountSchema).max(32).optional(),
});

export const SessionSummarySchema = z.object({
  sessionId: z.string(),
  notebookId: z.string().nullable(),
  machineId: z.string(),
  runnerBootId: z.string().nullable(),
  deviceIds: z.array(z.string()),
  milliShare: z.number().int(),
  wallId: z.string().nullable(),
  image: z.string().nullable(),
  networkMode: NetworkModeSchema,
  attachRunId: z.string().nullable(),
  attachCommitRef: z.string().nullable(),
  mounts: z.array(z.record(z.string(), z.unknown())),
  clientKind: z.string(),
  state: KernelSessionStateSchema,
  idleTimeoutSec: z.number().int(),
  startedBy: z.string().nullable(),
  startedAt: z.string(),
  lastActivityAt: z.string(),
  stoppedAt: z.string().nullable(),
  stopReason: z.string().nullable(),
  kernelSpec: z.string(),
  workspaceMode: WorkspaceModeSchema,
  wallProofDigest: z.string().optional(),
  imageDigest: z.string().optional(),
  connections: z.number().int().min(0),
  telemetry: z
    .object({
      at: z.number(),
      rssBytes: z.number().optional(),
      vramUsedBytes: z.number().optional(),
      vramTotalBytes: z.number().optional(),
      idleSec: z.number(),
    })
    .optional(),
});

export const NotebookSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  scope: NotebookScopeSchema,
  scopeId: z.string().nullable(),
  scopeRunIds: z.array(z.string()).nullable(),
  scopeCampaignIds: z.array(z.string()).nullable(),
  defaultTarget: NotebookTargetDefaultsSchema,
  revision: z.number().int().min(1),
  htmlTrusted: z.boolean(),
  workspaceVolume: z.string(),
  cellCount: z.number().int().min(0),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  activeSession: SessionSummarySchema.nullable().optional(),
});

export const NotebookRecordSchema = NotebookSummarySchema.extend({
  doc: z.record(z.string(), z.unknown()),
});

export const WorkspaceFileEntrySchema = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.enum(["file", "dir"]),
  sizeBytes: z.number().int().min(0),
  modifiedAt: z.string().optional(),
});

// Input & output schemas for all 15 notebooks.* actions
export const NotebooksListInputSchema = z.object({
  scope: NotebookScopeSchema.optional(),
  scopeId: z.string().min(1).max(128).optional(),
  runId: z.string().min(1).max(128).optional(),
  machineId: z.string().min(1).max(128).optional(),
});
export const NotebooksListOutputSchema = z.object({
  notebooks: z.array(NotebookSummarySchema),
});

export const NotebooksGetInputSchema = z.object({
  notebookId: NotebookIdSchema,
});
export const NotebooksGetOutputSchema = z.object({
  notebook: NotebookRecordSchema,
  activeSession: SessionSummarySchema.nullable(),
});

export const NotebooksCreateInputSchema = z.object({
  id: NotebookIdSchema.optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  template: StarterTemplateSchema.optional(),
  scope: NotebookScopeSchema.optional(),
  scopeId: z.string().min(1).max(128).nullable().optional(),
  scopeRunIds: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
  scopeCampaignIds: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
  defaultTarget: NotebookTargetDefaultsSchema.optional(),
  doc: z.record(z.string(), z.unknown()).optional(),
});
export const NotebooksCreateOutputSchema = z.object({
  notebook: NotebookRecordSchema,
});

export const NotebooksSaveInputSchema = z.object({
  notebookId: NotebookIdSchema,
  expectedRevision: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  scope: NotebookScopeSchema.optional(),
  scopeId: z.string().min(1).max(128).nullable().optional(),
  scopeRunIds: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
  scopeCampaignIds: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
  defaultTarget: NotebookTargetDefaultsSchema.optional(),
  doc: z.record(z.string(), z.unknown()).optional(),
  trustHtml: z.boolean().optional(),
});
export const NotebooksSaveOutputSchema = z.object({
  notebook: NotebookRecordSchema,
});

export const NotebooksDeleteInputSchema = z.object({
  notebookId: NotebookIdSchema,
});
export const NotebooksDeleteOutputSchema = z.object({
  deleted: z.literal(true),
  notebookId: NotebookIdSchema,
  workspaceVolume: z.string(),
});

export const NotebooksImportInputSchema = z.object({
  id: NotebookIdSchema.optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  scope: NotebookScopeSchema.optional(),
  scopeId: z.string().min(1).max(128).nullable().optional(),
  scopeRunIds: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
  scopeCampaignIds: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
  defaultTarget: NotebookTargetDefaultsSchema.optional(),
  ipynb: z.record(z.string(), z.unknown()),
});
export const NotebooksImportOutputSchema = z.object({
  notebook: NotebookRecordSchema,
});

export const NotebooksSessionsListInputSchema = z.object({
  notebookId: NotebookIdSchema.optional(),
  machineId: z.string().min(1).max(128).optional(),
  state: KernelSessionStateSchema.optional(),
  activeOnly: z.boolean().optional(),
});
export const NotebooksSessionsListOutputSchema = z.object({
  sessions: z.array(SessionSummarySchema),
});

export const NotebooksKernelStartInputSchema = z.object({
  notebookId: NotebookIdSchema,
  machineId: z.string().min(1).max(128).optional(),
  deviceIds: z.array(z.string().min(1).max(128)).max(16).optional(),
  gpuMilliShare: z.number().int().min(0).max(16_000).optional(),
  cpuCores: z.number().min(0).max(512).optional(),
  memoryMb: z.number().int().min(64).max(4_194_304).optional(),
  exclusive: z.boolean().optional(),
  image: z.string().min(1).max(512).optional(),
  kernelSpec: z.string().min(1).max(128).optional(),
  networkMode: NetworkModeSchema.optional(),
  workspaceMode: WorkspaceModeSchema.optional(),
  idleTimeoutSec: z.number().int().min(0).max(86_400).optional(),
  attachRun: NotebookAttachRunSchema.nullable().optional(),
  mounts: z.array(NotebookMountSchema).max(32).optional(),
  clientKind: ClientKindSchema.optional(),
});
export const NotebooksKernelStartOutputSchema = z.object({
  session: SessionSummarySchema,
});

export const NotebooksKernelStopInputSchema = z.object({
  sessionId: SessionIdSchema,
  reason: z.string().max(128).optional(),
});
export const NotebooksKernelStopOutputSchema = z.object({
  stopped: z.literal(true),
  sessionId: z.string(),
});

export const NotebooksKernelRestartInputSchema = z.object({
  sessionId: SessionIdSchema,
});
export const NotebooksKernelRestartOutputSchema = z.object({
  session: SessionSummarySchema,
});

export const NotebooksKernelInterruptInputSchema = z.object({
  sessionId: SessionIdSchema,
});
export const NotebooksKernelInterruptOutputSchema = z.object({
  interrupted: z.literal(true),
  sessionId: z.string(),
});

export const NotebooksCellExecuteInputSchema = z.object({
  sessionId: SessionIdSchema,
  code: z.string().max(512 * 1024),
  cellId: z.string().min(1).max(64).optional(),
  timeoutMs: z.number().int().min(1_000).max(MAX_CELL_EXECUTE_TIMEOUT_MS).optional(),
  storeHistory: z.boolean().optional(),
  stopOnError: z.boolean().optional(),
});
export const NotebooksCellExecuteOutputSchema = z.object({
  sessionId: z.string(),
  msgId: z.string(),
  executionCount: z.number().int().nullable(),
  status: z.enum(["ok", "error", "abort"]),
  durationMs: z.number().min(0),
  outputs: z.array(z.record(z.string(), z.unknown())),
  error: z
    .object({
      ename: z.string(),
      evalue: z.string(),
      traceback: z.array(z.string()),
    })
    .optional(),
  notebookRevision: z.number().int().min(1).optional(),
});

export const NotebooksFilesListInputSchema = z.object({
  sessionId: SessionIdSchema,
  path: z.string().max(512).optional(),
  maxDepth: z.number().int().min(1).max(4).optional(),
  maxEntries: z.number().int().min(1).max(500).optional(),
});
export const NotebooksFilesListOutputSchema = z.object({
  sessionId: z.string(),
  path: z.string(),
  files: z.array(WorkspaceFileEntrySchema),
  truncated: z.boolean(),
});

export const NotebooksResetWorkspaceInputSchema = z.object({
  notebookId: NotebookIdSchema,
  machineId: z.string().min(1).max(128).optional(),
});
export const NotebooksResetWorkspaceOutputSchema = z.object({
  reset: z.literal(true),
  notebookId: NotebookIdSchema,
  workspaceVolume: z.string(),
  queued: z.boolean(),
});

export const NotebooksSnapshotKbInputSchema = z.object({
  notebookId: NotebookIdSchema,
  collectionId: z.string().min(1).max(128),
  title: z.string().trim().min(1).max(200).optional(),
  path: z.string().max(512).optional(),
  tags: z.array(z.string().min(1).max(64)).max(32).optional(),
  includeOutputs: z.boolean().optional(),
});
export const NotebooksSnapshotKbOutputSchema = z.object({
  itemId: z.string(),
  versionId: z.string(),
  collectionId: z.string(),
  path: z.string().optional(),
  version: z.number().int().min(1),
  notebookId: NotebookIdSchema,
  notebookRevision: z.number().int().min(1),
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
