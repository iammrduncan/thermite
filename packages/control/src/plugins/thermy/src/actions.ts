import { defineAction } from "@thermite/core/api";
import { z } from "zod";

export const ThermyPermissionModeSchema = z.enum(["ask", "auto", "yolo"]);
export const ThermyPermissionAnswerSchema = z.enum(["once", "always", "deny", "dismiss"]);
export const ThermyInboxFilterSchema = z.enum(["inbox", "starred", "done", "all"]);
export const ThermyScopeKindSchema = z.enum(["general", "campaign", "inbox", "page"]);
export const ThermySoulSourceSchema = z.enum(["default", "override", "external_plugin"]);

export const ThermySurfaceSchema = z.enum([
  "corner",
  "workbench",
  "home",
  "inbox",
  "campaign_setup",
]);

export const ThermyCampaignSetupMetaSchema = z
  .object({
    entry: z.enum(["guided", "template_guided"]).optional(),
    templateId: z.string().max(128).optional(),
    blankMode: z.enum(["hill_climb", "goal", "research"]).optional(),
    draftName: z.string().max(160).optional(),
    draftMode: z.enum(["hill_climb", "goal", "research"]).optional(),
    draftDevice: z.string().max(64).optional(),
    draftRepoUrl: z.string().max(2048).optional(),
    draftYaml: z.string().max(32_000).optional(),
    dryRunSummary: z.string().max(1000).optional(),
  })
  .strict();

export const ThermyRouteContextSchema = z.object({
  path: z.string().min(1).max(512),
  label: z.string().max(160).optional(),
  surface: ThermySurfaceSchema.optional(),
  runId: z.string().max(128).optional(),
  campaignId: z.string().max(128).optional(),
  campaignName: z.string().max(160).optional(),
  machineId: z.string().max(128).optional(),
  activeTab: z.string().max(80).optional(),
  screenSummary: z.string().max(4500).optional(),
  clientId: z.string().max(128).optional(),
  view: z.record(z.string(), z.unknown()).optional(),
  campaignSetup: ThermyCampaignSetupMetaSchema.optional(),
});

export const ThermyChatStepSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("reasoning"),
    id: z.string().optional(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("tool"),
    id: z.string(),
    name: z.string(),
    done: z.boolean(),
    error: z.boolean().optional(),
    input: z.unknown().optional(),
    inputPreview: z.string().optional(),
    output: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
  }),
]);

export const ThermyChatTurnSchema = z.object({
  id: z.string(),
  userText: z.string().optional(),
  files: z.array(z.string()).optional(),
  steps: z.array(ThermyChatStepSchema).optional(),
  reply: z.string().optional(),
  done: z.boolean(),
  error: z.string().optional(),
  createdAt: z.string().optional(),
});

export const ThermySessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  current: z.boolean(),
  inboxItemId: z.string().optional(),
  scopeKind: ThermyScopeKindSchema.optional(),
  scopeId: z.string().optional(),
  campaignName: z.string().optional(),
  runId: z.string().optional(),
  compactedFrom: z.string().optional(),
  turnCount: z.number().int().nonnegative(),
  lastPreview: z.string().optional(),
});

export const ThermySessionDetailSchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  current: z.boolean(),
  inboxItemId: z.string().optional(),
  scopeKind: ThermyScopeKindSchema.optional(),
  scopeId: z.string().optional(),
  campaignName: z.string().optional(),
  runId: z.string().optional(),
  compactedFrom: z.string().optional(),
  turns: z.array(ThermyChatTurnSchema),
});

export const ThermyPermissionAskSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  tool: z.string(),
  reason: z.string().optional(),
  input: z.record(z.string(), z.unknown()),
  state: z.enum(["open", "expired", "allowed", "always", "denied"]),
  createdAt: z.string().optional(),
});

export const ThermyPermissionRuleSchema = z.object({
  id: z.string(),
  tool: z.string(),
  input: z.string().optional(),
  addedAt: z.string(),
});

export const ThermyConfigSchema = z.object({
  providerId: z.string().max(128).optional(),
  model: z.string().max(256).optional(),
  effort: z.string().max(64).optional(),
  instructions: z.string().max(16_000).optional(),
  dailySpendCapUsd: z.number().nonnegative().nullable().optional(),
  soulOverride: z.string().max(16_000).nullable().optional(),
  idleCompactMinutes: z
    .number()
    .int()
    .refine((v) => v === 0 || (v >= 5 && v <= 1_440), {
      message: "Idle compaction timeout must be 0 (off) or between 5 and 1440 minutes.",
    })
    .optional(),
  idleCompactTokens: z.number().int().min(1_000).max(1_000_000).optional(),
  compactProvider: z.string().max(128).nullable().optional(),
  compactModel: z.string().max(200).nullable().optional(),
});

export const ThermyConfigGetOutputSchema = ThermyConfigSchema.extend({
  defaultSoul: z.string().optional(),
  effectiveSoulSource: ThermySoulSourceSchema.optional(),
  soulCustomized: z.boolean().optional(),
  bundledSkillsCount: z.number().int().nonnegative().optional(),
  docsCount: z.number().int().nonnegative().optional(),
});

export const ThermyInboxResolutionSchema = z.enum([
  "approve",
  "decline",
  "override",
  "resume",
  "dismiss",
]);

export const ThermyInboxActionSchema = z.object({
  resolution: ThermyInboxResolutionSchema,
  label: z.string(),
  primary: z.boolean().optional(),
});

export const ThermyInboxItemSchema = z.object({
  id: z.string(),
  needId: z.string(),
  runId: z.string(),
  campaignName: z.string(),
  kindLabel: z.string(),
  subject: z.string(),
  preview: z.string(),
  body: z.string(),
  evidenceLabel: z.string().optional(),
  evidenceCode: z.string().optional(),
  footnote: z.string(),
  createdAt: z.string(),
  unread: z.boolean(),
  starred: z.boolean(),
  archived: z.boolean(),
  status: z.enum(["open", "resolved"]),
  resolvedLabel: z.string().optional(),
  actions: z.array(ThermyInboxActionSchema),
  sessionId: z.string().optional(),
});

export const ThermyMemoryItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  updatedAt: z.string(),
  by: z.enum(["Thermy", "You"]),
});

export const ThermyLibraryItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  previewText: z.string().optional(),
});

export const ThermyBotPluginItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["code", "mcp", "skill"]),
  summary: z.string(),
  enabled: z.boolean(),
  core: z.boolean(),
  installed: z.boolean(),
  allowed: z.boolean(),
  status: z.string(),
});

export const ThermyBriefingHighlightSchema = z.object({
  kind: z.enum(["run", "need", "promotion", "breaker", "inbox"]),
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  href: z.string().optional(),
});

const EmptyInput = z.object({});

export const ThermySlashCommandDefSchema = z.object({
  name: z.string(),
  description: z.string(),
});

export const THERMY_PLUGIN_ACTIONS = {
  status: defineAction({
    name: "thermy.status",
    summary: "Return Thermy copilot health, active model, permission mode, and unread counts.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/status", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy status" },
    input: EmptyInput,
    output: z.object({
      enabled: z.boolean(),
      backend: z.enum(["fxbot", "stub"]),
      ready: z.boolean(),
      degradedReason: z.string().optional(),
      model: z.string().optional(),
      providerId: z.string().optional(),
      effort: z.string().optional(),
      permissionMode: ThermyPermissionModeSchema,
      pendingAsksCount: z.number().int().nonnegative(),
      unreadInboxCount: z.number().int().nonnegative(),
      activeSessionId: z.string().optional(),
      commands: z.array(ThermySlashCommandDefSchema).optional(),
    }),
  }),

  briefing_get: defineAction({
    name: "thermy.briefing_get",
    summary: "Build a deterministic zero-token morning brief from runs, needs, and inbox.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/briefing", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy briefing" },
    input: EmptyInput,
    output: z.object({
      generatedAt: z.string(),
      headline: z.string(),
      summary: z.string(),
      activeRunsCount: z.number().int().nonnegative(),
      openNeedsCount: z.number().int().nonnegative(),
      unreadInboxCount: z.number().int().nonnegative(),
      pendingAsksCount: z.number().int().nonnegative(),
      highlights: z.array(ThermyBriefingHighlightSchema),
    }),
  }),

  sessions_list: defineAction({
    name: "thermy.sessions_list",
    summary: "List durable Thermy chat sessions owned by the caller.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/sessions", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy sessions" },
    input: z.object({
      limit: z.coerce.number().int().min(1).max(100).optional(),
      before: z.string().min(1).max(128).optional(),
      scopeKind: ThermyScopeKindSchema.optional(),
      scopeId: z.string().max(160).optional(),
      includeSuperseded: z.boolean().optional(),
    }),
    output: z.object({
      sessions: z.array(ThermySessionSummarySchema),
      next: z.string().nullable(),
    }),
  }),

  session_get: defineAction({
    name: "thermy.session_get",
    summary: "Inspect a single Thermy chat session and its turns.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "GET",
      path: "/v1/plugins/thermy/sessions/:sessionId",
      cacheControl: "no-store",
    },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy session" },
    input: z.object({
      sessionId: z.string().min(1).max(128),
    }),
    output: z.object({
      session: ThermySessionDetailSchema,
    }),
  }),

  send: defineAction({
    name: "thermy.send",
    summary: "Send a chat turn to Thermy with optional page routeContext and attachments.",
    capability: "thermy:chat",
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/thermy/send", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy send" },
    input: z.object({
      text: z.string().min(1).max(64_000),
      shown: z.string().max(64_000).optional(),
      sessionId: z.string().min(1).max(128).optional(),
      scopeKind: ThermyScopeKindSchema.optional(),
      scopeId: z.string().max(160).optional(),
      clientId: z.string().max(128).optional(),
      files: z
        .array(
          z.object({
            id: z.string().max(128).optional(),
            name: z.string().min(1).max(255),
            type: z.string().max(128).optional(),
          }),
        )
        .max(16)
        .optional(),
      routeContext: ThermyRouteContextSchema.optional(),
    }),
    output: z.object({
      sessionId: z.string(),
      messageId: z.string(),
      handled: z.boolean().optional(),
      movedFromSessionId: z.string().optional(),
    }),
  }),

  stop: defineAction({
    name: "thermy.stop",
    summary: "Stop an active Thermy turn.",
    capability: "thermy:chat",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/thermy/stop", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy stop" },
    input: z.object({
      sessionId: z.string().min(1).max(128).optional(),
    }),
    output: z.object({
      stopped: z.literal(true),
      sessionId: z.string().optional(),
    }),
  }),

  new_session: defineAction({
    name: "thermy.new_session",
    summary: "Start a fresh Thermy conversation session.",
    capability: "thermy:chat",
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/thermy/sessions/new", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy new-session" },
    input: z.object({
      title: z.string().max(160).optional(),
      inboxItemId: z.string().max(128).optional(),
      scopeKind: ThermyScopeKindSchema.optional(),
      scopeId: z.string().max(160).optional(),
      runId: z.string().max(128).optional(),
      handoff: z.string().max(16_000).optional(),
    }),
    output: z.object({
      sessionId: z.string(),
      title: z.string(),
    }),
  }),

  permissions_get: defineAction({
    name: "thermy.permissions_get",
    summary: "Get Thermy permission mode, reviewer model, open asks, and saved allow rules.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/permissions", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy permissions" },
    input: EmptyInput,
    output: z.object({
      mode: ThermyPermissionModeSchema,
      reviewerProvider: z.string().optional(),
      reviewerModel: z.string().optional(),
      reviewerEffort: z.string().optional(),
      asks: z.array(ThermyPermissionAskSchema),
      rules: z.array(ThermyPermissionRuleSchema),
    }),
  }),

  permissions_resolve: defineAction({
    name: "thermy.permissions_resolve",
    summary: "Resolve a pending Thermy permission ask card (once, always, deny, or dismiss).",
    capability: "thermy:approve",
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/thermy/permissions/asks/:askId/resolve",
      cacheControl: "no-store",
    },
    cli: { path: "thermite plugin thermy permissions-resolve" },
    input: z.object({
      askId: z.string().min(1).max(128),
      answer: ThermyPermissionAnswerSchema,
      note: z.string().max(500).optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      askId: z.string(),
      answer: ThermyPermissionAnswerSchema,
      savedRule: z.boolean().optional(),
    }),
  }),

  permissions_set_mode: defineAction({
    name: "thermy.permissions_set_mode",
    summary: "Update Thermy permission mode (ask, auto, yolo) and optional reviewer model.",
    capability: "thermy:manage",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "PATCH",
      path: "/v1/plugins/thermy/permissions/mode",
      cacheControl: "no-store",
    },
    cli: { path: "thermite plugin thermy permissions-mode" },
    input: z.object({
      mode: ThermyPermissionModeSchema.optional(),
      reviewerProvider: z.string().max(128).optional(),
      reviewerModel: z.string().max(256).optional(),
      reviewerEffort: z.string().max(64).optional(),
    }),
    output: z.object({
      mode: ThermyPermissionModeSchema,
      reviewerProvider: z.string().optional(),
      reviewerModel: z.string().optional(),
      reviewerEffort: z.string().optional(),
    }),
  }),

  permissions_rule_delete: defineAction({
    name: "thermy.permissions_rule_delete",
    summary: "Delete a saved Thermy always-allow permission rule.",
    capability: "thermy:manage",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "DELETE",
      path: "/v1/plugins/thermy/permissions/rules/:ruleId",
      cacheControl: "no-store",
    },
    mcp: { destructive: true },
    cli: { path: "thermite plugin thermy permissions-rule-delete" },
    input: z.object({
      ruleId: z.string().min(1).max(128),
    }),
    output: z.object({
      deleted: z.literal(true),
      ruleId: z.string(),
    }),
  }),

  config_get: defineAction({
    name: "thermy.config_get",
    summary:
      "Get Thermy model, thinking effort, instructions, soul, compaction, and daily spend cap.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/config", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy config" },
    input: EmptyInput,
    output: ThermyConfigGetOutputSchema,
  }),

  config_update: defineAction({
    name: "thermy.config_update",
    summary:
      "Update Thermy model, thinking effort, instructions, soul, compaction, or daily spend cap.",
    capability: "thermy:manage",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "PATCH", path: "/v1/plugins/thermy/config", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy config-update" },
    input: ThermyConfigSchema,
    output: ThermyConfigGetOutputSchema,
  }),

  inbox_list: defineAction({
    name: "thermy.inbox_list",
    summary: "List Gmail-style Inbox items (needs, alerts, and run escalations).",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/inbox", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy inbox" },
    input: z.object({
      filter: ThermyInboxFilterSchema.optional(),
      query: z.string().max(256).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({
      items: z.array(ThermyInboxItemSchema),
      unreadCount: z.number().int().nonnegative(),
      totalCount: z.number().int().nonnegative(),
    }),
  }),

  inbox_update: defineAction({
    name: "thermy.inbox_update",
    summary: "Batch update read, starred, or archived flags on Inbox items.",
    capability: "thermy:chat",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/thermy/inbox/update", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy inbox-update" },
    input: z.object({
      ids: z.array(z.string().min(1).max(128)).min(1).max(200),
      unread: z.boolean().optional(),
      starred: z.boolean().optional(),
      archived: z.boolean().optional(),
    }),
    output: z.object({
      updated: z.number().int().nonnegative(),
      ids: z.array(z.string()),
    }),
  }),

  inbox_reply: defineAction({
    name: "thermy.inbox_reply",
    summary: "Reply to an Inbox item, spawning or continuing a linked Thermy chat session.",
    capability: "thermy:chat",
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/thermy/inbox/:itemId/reply",
      cacheControl: "no-store",
    },
    cli: { path: "thermite plugin thermy inbox-reply" },
    input: z.object({
      itemId: z.string().min(1).max(128),
      text: z.string().min(1).max(32_000),
    }),
    output: z.object({
      itemId: z.string(),
      sessionId: z.string(),
      messageId: z.string(),
    }),
  }),

  memories_list: defineAction({
    name: "thermy.memories_list",
    summary: "List or search persistent Thermy memories.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/memories", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy memories" },
    input: z.object({
      query: z.string().max(256).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({
      memories: z.array(ThermyMemoryItemSchema),
    }),
  }),

  memories_add: defineAction({
    name: "thermy.memories_add",
    summary: "Add a persistent memory to Thermy.",
    capability: "thermy:manage",
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/thermy/memories", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy memories-add" },
    input: z.object({
      text: z.string().min(1).max(4000),
    }),
    output: z.object({
      memory: ThermyMemoryItemSchema,
    }),
  }),

  memories_delete: defineAction({
    name: "thermy.memories_delete",
    summary: "Delete a persistent Thermy memory.",
    capability: "thermy:manage",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "DELETE",
      path: "/v1/plugins/thermy/memories/:memoryId",
      cacheControl: "no-store",
    },
    mcp: { destructive: true },
    cli: { path: "thermite plugin thermy memories-delete" },
    input: z.object({
      memoryId: z.string().min(1).max(128),
    }),
    output: z.object({
      deleted: z.literal(true),
      memoryId: z.string(),
    }),
  }),

  library_list: defineAction({
    name: "thermy.library_list",
    summary: "List uploaded files in Thermy's Library.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/library", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy library" },
    input: z.object({
      query: z.string().max(256).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({
      items: z.array(ThermyLibraryItemSchema),
    }),
  }),

  library_delete: defineAction({
    name: "thermy.library_delete",
    summary: "Delete an uploaded file from Thermy's Library.",
    capability: "thermy:manage",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "DELETE",
      path: "/v1/plugins/thermy/library/:itemId",
      cacheControl: "no-store",
    },
    mcp: { destructive: true },
    cli: { path: "thermite plugin thermy library-delete" },
    input: z.object({
      itemId: z.string().min(1).max(128),
    }),
    output: z.object({
      deleted: z.literal(true),
      itemId: z.string(),
    }),
  }),

  bot_plugins_list: defineAction({
    name: "thermy.bot_plugins_list",
    summary: "List allowlisted first-class fxbot plugins available to Thermy.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/bot-plugins", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy bot-plugins" },
    input: EmptyInput,
    output: z.object({
      plugins: z.array(ThermyBotPluginItemSchema),
    }),
  }),

  bot_plugins_set_enabled: defineAction({
    name: "thermy.bot_plugins_set_enabled",
    summary: "Enable or disable an allowlisted first-class fxbot plugin.",
    capability: "thermy:manage",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/thermy/bot-plugins/:pluginId/enabled",
      cacheControl: "no-store",
    },
    cli: { path: "thermite plugin thermy bot-plugins-set-enabled" },
    input: z.object({
      pluginId: z.string().min(1).max(128),
      enabled: z.boolean(),
    }),
    output: z.object({
      pluginId: z.string(),
      enabled: z.boolean(),
      status: z.string(),
    }),
  }),
} as const;
