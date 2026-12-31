import { defineAction } from "@thermite/core/api";
import { z } from "zod";

export const ThermyPermissionModeSchema = z
  .enum(["ask", "auto", "yolo"])
  .describe("Tool approval mode for Thermy (ask, auto, or yolo).");
export const ThermyPermissionAnswerSchema = z
  .enum(["once", "always", "deny", "dismiss"])
  .describe("Decision for a pending Thermy tool permission ask.");
export const ThermyInboxFilterSchema = z
  .enum(["inbox", "starred", "done", "all"])
  .describe("Inbox view filter (inbox, starred, done, or all).");
export const ThermyScopeKindSchema = z
  .enum(["general", "campaign", "inbox", "page"])
  .describe("Conversation scope kind (general, campaign, inbox, or page).");
export const ThermySoulSourceSchema = z
  .enum(["default", "override", "external_plugin"])
  .describe("Active Thermy persona source (default, override, or external_plugin).");

export const ThermySurfaceSchema = z
  .enum(["corner", "workbench", "home", "inbox", "campaign_setup"])
  .describe("Control UI surface where the Thermy chat panel is open.");

export const ThermyCampaignSetupMetaSchema = z
  .object({
    entry: z
      .enum(["guided", "template_guided"])
      .optional()
      .describe("Campaign setup entry mode (guided or template_guided)."),
    templateId: z
      .string()
      .max(128)
      .optional()
      .describe("Selected starter template slug, if drafting from a template."),
    blankMode: z
      .enum(["hill_climb", "goal", "research"])
      .optional()
      .describe("Campaign mode selected for a blank draft."),
    draftName: z.string().max(160).optional().describe("Current draft campaign name."),
    draftMode: z
      .enum(["hill_climb", "goal", "research"])
      .optional()
      .describe("Current draft campaign mode."),
    draftDevice: z
      .string()
      .max(64)
      .optional()
      .describe("Target device kind in the draft campaign (e.g. cpu, cuda, metal)."),
    draftRepoUrl: z
      .string()
      .max(2048)
      .optional()
      .describe("Repository URL configured in the draft campaign."),
    draftYaml: z
      .string()
      .max(32_000)
      .optional()
      .describe("Current draft thermite.yaml contents being authored."),
    dryRunSummary: z
      .string()
      .max(1000)
      .optional()
      .describe("Latest campaign dry-run validation summary."),
  })
  .strict()
  .describe("In-progress guided campaign setup draft metadata.");

export const ThermyRouteContextSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(512)
      .describe("Current Control UI hash route path (e.g. /runs/run_123)."),
    label: z
      .string()
      .max(160)
      .optional()
      .describe("Human-readable title of the active Control UI screen."),
    surface: ThermySurfaceSchema.optional().describe(
      "Control UI surface where the chat message was sent.",
    ),
    runId: z.string().max(128).optional().describe("Active run ID shown on the current screen."),
    campaignId: z
      .string()
      .max(128)
      .optional()
      .describe("Active campaign ID shown on the current screen."),
    campaignName: z.string().max(160).optional().describe("Display name of the active campaign."),
    machineId: z
      .string()
      .max(128)
      .optional()
      .describe("Active machine ID shown on the current screen."),
    activeTab: z
      .string()
      .max(80)
      .optional()
      .describe("Active tab identifier on the current UI screen."),
    screenSummary: z
      .string()
      .max(4500)
      .optional()
      .describe("Plain-text summary of visible UI state passed as context."),
    clientId: z
      .string()
      .max(128)
      .optional()
      .describe("Stable browser client identifier for the active session."),
    view: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Structured view-specific context map from the active UI screen."),
    campaignSetup: ThermyCampaignSetupMetaSchema.optional().describe(
      "Guided campaign setup draft metadata when drafting a campaign.",
    ),
  })
  .describe("Current Control UI page and selection context attached to a Thermy turn.");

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

export const ThermyChatPartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("reasoning"),
    id: z.string().optional(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("text"),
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
  parts: z
    .array(ThermyChatPartSchema)
    .optional()
    .describe("Ordered turn timeline interleaving reasoning, assistant text, and tool calls."),
  reply: z.string().optional(),
  done: z.boolean(),
  error: z.string().optional(),
  createdAt: z.string().optional(),
});

export const ThermySessionSummarySchema = z.object({
  id: z.string().describe("Unique Thermy chat session ID."),
  title: z.string().describe("Session display title."),
  updatedAt: z.string().describe("ISO-8601 timestamp of the latest activity."),
  current: z.boolean().describe("Whether this is the caller's active session."),
  inboxItemId: z.string().optional().describe("Linked Inbox item ID, if any."),
  scopeKind: ThermyScopeKindSchema.optional(),
  scopeId: z.string().optional().describe("Scope identifier associated with the session."),
  campaignName: z
    .string()
    .optional()
    .describe("Associated campaign name, if scoped to a campaign."),
  runId: z.string().optional().describe("Associated run ID, if any."),
  compactedFrom: z.string().optional().describe("Prior session ID compacted into this session."),
  turnCount: z.number().int().nonnegative().describe("Number of user/assistant turns recorded."),
  lastPreview: z.string().optional().describe("Short text preview of the latest turn."),
});

export const ThermySessionDetailSchema = z.object({
  id: z.string().describe("Unique Thermy chat session ID."),
  title: z.string().describe("Session display title."),
  updatedAt: z.string().describe("ISO-8601 timestamp of the latest activity."),
  current: z.boolean().describe("Whether this is the caller's active session."),
  inboxItemId: z.string().optional().describe("Linked Inbox item ID, if any."),
  scopeKind: ThermyScopeKindSchema.optional(),
  scopeId: z.string().optional().describe("Scope identifier associated with the session."),
  campaignName: z.string().optional().describe("Associated campaign name, if any."),
  runId: z.string().optional().describe("Associated run ID, if any."),
  compactedFrom: z.string().optional().describe("Prior session ID compacted into this session."),
  turns: z.array(ThermyChatTurnSchema).describe("Ordered conversation turns in this session."),
  hasMore: z
    .boolean()
    .optional()
    .describe("True when older turns precede the returned page of turns."),
});

export const ThermyPermissionAskSchema = z.object({
  id: z.string().describe("Unique permission ask identifier."),
  sessionId: z.string().describe("Session ID that triggered the tool call."),
  tool: z.string().describe("Tool name requesting approval."),
  reason: z.string().optional().describe("Why approval was requested."),
  input: z.record(z.string(), z.unknown()).describe("Proposed tool input arguments."),
  state: z
    .enum(["open", "expired", "allowed", "always", "denied"])
    .describe("Current resolution state of the ask."),
  mandatoryHold: z
    .boolean()
    .optional()
    .describe(
      "True when this ask requires explicit per-call human approval (cannot be bypassed by yolo, auto, or Always allow).",
    ),
  createdAt: z.string().optional().describe("ISO-8601 timestamp when the ask was created."),
});

export const ThermyPermissionRuleSchema = z.object({
  id: z.string().describe("Saved allow rule identifier."),
  tool: z.string().describe("Allowed tool name."),
  input: z.string().optional().describe("Optional input pattern matched by the rule."),
  addedAt: z.string().describe("ISO-8601 timestamp when the rule was saved."),
});

export const ThermyBriefingStatusSchema = z
  .enum(["none", "queued", "investigating", "ready", "failed", "skipped"])
  .describe("Lifecycle state of Thermy's autonomous Inbox briefing.");

export const ThermyBriefingEffortSchema = z
  .enum(["default", "low", "medium", "high"])
  .describe(
    "Reasoning effort used for autonomous Inbox and Morning Desk briefings (default uses Thermy's main effort).",
  );

export const ThermyHomeBriefingSourceSchema = z
  .enum(["thermy", "deterministic"])
  .describe(
    "Whether this Morning Desk overview was written by Thermy or generated deterministically.",
  );

export const ThermyHomeBriefingStatusSchema = z
  .enum(["ready", "updating", "fallback", "failed"])
  .describe("Current Morning Desk written briefing lifecycle state.");

export const ThermyInboxBriefingSchema = z
  .object({
    status: ThermyBriefingStatusSchema,
    headline: z
      .string()
      .optional()
      .describe("Plain-English STE headline (<= 12 words) when ready."),
    bodyMarkdown: z
      .string()
      .optional()
      .describe("Structured 5-part STE Markdown briefing when ready."),
    sessionId: z
      .string()
      .optional()
      .describe(
        "Caller-owned linked Thermy inbox session ID (omitted across distinct principals).",
      ),
    turnId: z.string().optional().describe("Turn 1 message ID filtered out of Thread replies."),
    toolStepsCount: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Count of read-only tool calls executed during Turn 1."),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Wall-clock duration of the briefing investigation in milliseconds."),
    model: z.string().optional().describe("Model identifier that generated this briefing."),
    effort: z.string().optional().describe("Reasoning effort level used for this briefing."),
    error: z.string().optional().describe("Concise redacted error message when status is failed."),
    skipReason: z
      .string()
      .optional()
      .describe(
        "Machine reason when skipped (no_provider, offline_mode, spend_cap, disabled, superseded_by_reply, need_resolved, already_briefed).",
      ),
    updatedAt: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp of the latest briefing state change."),
  })
  .describe("Autonomous STE briefing metadata and content attached to an Inbox item.");

export const ThermyInboxInvestigationStepSchema = z
  .object({
    tool: z.string().describe("Read-only tool name called during Turn-1 investigation."),
    summary: z.string().describe("Concise sanitized summary of what the tool checked."),
    ok: z.boolean().describe("True when the tool call succeeded."),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Tool execution duration in milliseconds."),
  })
  .describe("Bounded summary of a Turn-1 read-only investigation tool step.");

export const ThermyInboxReplySummarySchema = z
  .object({
    id: z.string().describe("Follow-up turn identifier."),
    userText: z.string().optional().describe("Operator follow-up prompt text."),
    reply: z.string().optional().describe("Thermy follow-up reply text."),
    createdAt: z.string().optional().describe("ISO-8601 timestamp when the turn was created."),
  })
  .describe("Follow-up reply turn in an Inbox thread (excluding Turn-1 briefing).");

export const ThermyConfigSchema = z
  .object({
    providerId: z.string().max(128).optional().describe("Configured LLM provider ID for Thermy."),
    model: z.string().max(256).optional().describe("Model ID used by Thermy for chat turns."),
    effort: z
      .string()
      .max(64)
      .optional()
      .describe("Reasoning effort level passed to the model (e.g. low, medium, high)."),
    instructions: z
      .string()
      .max(16_000)
      .optional()
      .describe("Custom system instructions appended to Thermy's prompt."),
    dailySpendCapUsd: z
      .number()
      .nonnegative()
      .nullable()
      .optional()
      .describe("Optional daily spend cap in USD for Thermy (null removes the cap)."),
    soulOverride: z
      .string()
      .max(16_000)
      .nullable()
      .optional()
      .describe("Custom persona override text (null restores the default soul)."),
    idleCompactMinutes: z
      .number()
      .int()
      .refine((v) => v === 0 || (v >= 5 && v <= 1_440), {
        message: "Idle compaction timeout must be 0 (off) or between 5 and 1440 minutes.",
      })
      .optional()
      .describe("Idle timeout in minutes before auto-compacting sessions (0 disables; 5-1440)."),
    idleCompactTokens: z
      .number()
      .int()
      .min(1_000)
      .max(1_000_000)
      .optional()
      .describe("Minimum estimated session tokens before idle compaction runs."),
    compactProvider: z
      .string()
      .max(128)
      .nullable()
      .optional()
      .describe("Provider ID for session compaction (null uses Thermy's main provider)."),
    compactModel: z
      .string()
      .max(200)
      .nullable()
      .optional()
      .describe("Model ID for session compaction (null uses Thermy's main model)."),
    autoBriefInbox: z
      .boolean()
      .optional()
      .describe("Automatically investigate new open Inbox items and generate STE briefings."),
    autoBriefHome: z
      .boolean()
      .optional()
      .describe(
        "Automatically keep the Morning Desk Home overview written by Thermy as lab state changes.",
      ),
    autoBriefEffort: ThermyBriefingEffortSchema.optional().describe(
      "Reasoning effort used for autonomous Inbox and Morning Desk briefings.",
    ),
    autoBriefKinds: z
      .array(z.string().min(1).max(64).describe("NeedKind identifier eligible for auto-briefing."))
      .max(32)
      .optional()
      .describe(
        "Need kinds eligible for autonomous briefings (empty/omitted defaults to all actionable kinds).",
      ),
  })
  .describe(
    "Thermy model, instructions, persona, compaction, event reactions, and spend configuration.",
  );

export const ThermyConfigGetOutputSchema = ThermyConfigSchema.extend({
  defaultSoul: z.string().optional().describe("Built-in default Thermy persona prompt text."),
  effectiveSoulSource: ThermySoulSourceSchema.optional().describe(
    "Source of the active Thermy persona prompt.",
  ),
  soulCustomized: z
    .boolean()
    .optional()
    .describe("Whether a custom soul override or external persona is active."),
  bundledSkillsCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Number of bundled Thermy operator skills loaded."),
  docsCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Number of product documentation entries indexed for Thermy."),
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
  id: z.string().describe("Unique Inbox item identifier (matches needId)."),
  needId: z.string().describe("Underlying Need identifier."),
  needKind: z
    .string()
    .describe("Underlying NeedKind identifier (e.g. audit_hold, build_loop, infra_paused)."),
  runId: z.string().describe("Associated run identifier."),
  campaignName: z.string().describe("Human-readable campaign name for the run."),
  kindLabel: z.string().describe("Human-readable category label for the Need."),
  subject: z
    .string()
    .describe("Plain-English STE headline when briefed, or verbatim Need summary."),
  preview: z.string().describe("Short one-line preview shown in Inbox lists."),
  body: z.string().describe("STE briefing Markdown when ready, or verbatim Need summary."),
  rawSummary: z
    .string()
    .describe(
      "Verbatim machine-generated Need summary preserved for the Original technical alert fold.",
    ),
  evidenceLabel: z.string().optional().describe("Label for attached technical evidence snippet."),
  evidenceCode: z
    .string()
    .optional()
    .describe("Verbatim technical evidence excerpt (blocker, proposal, or attempt diagnostic)."),
  footnote: z.string().describe("Contextual campaign and run footnote."),
  createdAt: z.string().describe("ISO-8601 timestamp when the Need opened."),
  unread: z.boolean().describe("True when the item is unread for this caller."),
  starred: z.boolean().describe("True when the item is starred for this caller."),
  archived: z.boolean().describe("True when the item is archived for this caller."),
  status: z
    .enum(["open", "resolved"])
    .describe("Current Need lifecycle status (open or resolved)."),
  resolvedLabel: z.string().optional().describe("Resolution outcome label once resolved."),
  actions: z.array(ThermyInboxActionSchema).describe("Available 1-click decision actions."),
  sessionId: z
    .string()
    .optional()
    .describe("Caller-owned linked Thermy inbox session ID (omitted across distinct principals)."),
  briefing: ThermyInboxBriefingSchema.optional().describe(
    "Autonomous STE briefing state and content for this Inbox item.",
  ),
});

export const ThermyMemoryItemSchema = z.object({
  id: z.string().describe("Persistent memory identifier."),
  text: z.string().describe("Stored memory content."),
  updatedAt: z.string().describe("ISO-8601 timestamp of last update."),
  by: z.enum(["Thermy", "You"]).describe("Author who created the memory (Thermy or You)."),
});

export const ThermyLibraryItemSchema = z.object({
  id: z.string().describe("Uploaded library file identifier."),
  name: z.string().describe("Original filename."),
  type: z.string().describe("MIME content type."),
  sizeBytes: z.number().int().nonnegative().describe("File size in bytes."),
  updatedAt: z.string().describe("ISO-8601 upload or update timestamp."),
  previewText: z.string().optional().describe("Optional truncated text preview."),
});

export const ThermyBotPluginItemSchema = z.object({
  id: z.string().describe("fxbot plugin identifier."),
  name: z.string().describe("Human-readable plugin name."),
  kind: z.enum(["code", "mcp", "skill"]).describe("fxbot plugin type (code, mcp, or skill)."),
  summary: z.string().describe("Short plugin description."),
  enabled: z.boolean().describe("Whether the plugin is currently enabled."),
  core: z.boolean().describe("Whether the plugin is required by Thermy."),
  installed: z.boolean().describe("Whether the plugin is installed locally."),
  allowed: z.boolean().describe("Whether the plugin is permitted by Thermy's allowlist."),
  status: z.string().describe("Current runtime status string."),
});

export const ThermyBriefingHighlightSchema = z.object({
  kind: z
    .enum(["run", "need", "promotion", "breaker", "inbox"])
    .describe("Category of workspace highlight."),
  id: z.string().describe("Identifier of the highlighted entity."),
  title: z.string().describe("Short highlight headline."),
  detail: z.string().describe("Supporting status detail."),
  href: z.string().optional().describe("In-app hash route linking to the item."),
});

const ThermyAttachmentFilesSchema = z
  .array(
    z
      .object({
        id: z
          .string()
          .max(128)
          .optional()
          .describe("Uploaded Thermy Library file ID, if referencing a stored file."),
        name: z.string().min(1).max(255).describe("Original filename of the attachment."),
        type: z
          .string()
          .max(128)
          .optional()
          .describe(
            "MIME type of the attachment (e.g. image/png, text/plain, or application/pdf).",
          ),
      })
      .describe("File attachment metadata linked to this turn."),
  )
  .max(16)
  .describe("Optional file attachments (up to 16) included with the message.");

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
      enabled: z.boolean().describe("Whether Thermy is enabled on Control."),
      backend: z.enum(["fxbot", "stub"]).describe("Active Thermy runtime backend."),
      ready: z.boolean().describe("Whether Thermy is configured and ready to handle chat turns."),
      degradedReason: z
        .string()
        .optional()
        .describe("Human-readable reason when Thermy is not ready."),
      model: z.string().optional().describe("Active model ID configured for Thermy."),
      providerId: z.string().optional().describe("Active provider ID configured for Thermy."),
      effort: z.string().optional().describe("Configured reasoning effort level."),
      permissionMode: ThermyPermissionModeSchema,
      pendingAsksCount: z
        .number()
        .int()
        .nonnegative()
        .describe("Count of open tool permission prompts awaiting user approval."),
      unreadInboxCount: z.number().int().nonnegative().describe("Count of unread Inbox items."),
      activeSessionId: z
        .string()
        .optional()
        .describe("Most recently active Thermy chat session ID."),
      commands: z
        .array(ThermySlashCommandDefSchema)
        .optional()
        .describe("Slash commands supported in Thermy chat."),
    }),
  }),

  briefing_get: defineAction({
    name: "thermy.briefing_get",
    summary:
      "Return Thermy's Morning Desk lab overview (Thermy-written STE summary when ready, or clean deterministic overview).",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/briefing", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy briefing" },
    input: EmptyInput,
    output: z.object({
      generatedAt: z.string().describe("ISO-8601 timestamp when the briefing was generated."),
      source: ThermyHomeBriefingSourceSchema,
      status: ThermyHomeBriefingStatusSchema,
      headline: z.string().describe("Plain-English status headline summarizing workspace state."),
      summary: z.string().describe("Short narrative overview of runs, needs, and inbox state."),
      narrative: z
        .string()
        .describe(
          "Plain-English 1-2 paragraph ASD-STE100 written lab summary (zero raw markdown links, URLs, or duplicate card lists).",
        ),
      updatedAt: z
        .string()
        .optional()
        .describe("ISO-8601 timestamp when Thermy last generated the written summary."),
      model: z
        .string()
        .optional()
        .describe("Model identifier that generated the Morning Desk summary."),
      effort: z.string().optional().describe("Reasoning effort used for the Morning Desk summary."),
      error: z
        .string()
        .optional()
        .describe("Concise redacted error message when status is failed."),
      stale: z
        .boolean()
        .optional()
        .describe(
          "True when lab state changed after the cached narrative was written and a refresh is queued.",
        ),
      activeRunsCount: z.number().int().nonnegative().describe("Count of currently active runs."),
      openNeedsCount: z
        .number()
        .int()
        .nonnegative()
        .describe("Count of unresolved operator needs."),
      unreadInboxCount: z.number().int().nonnegative().describe("Count of unread Inbox items."),
      pendingAsksCount: z
        .number()
        .int()
        .nonnegative()
        .describe("Count of open Thermy permission asks."),
      highlights: z
        .array(ThermyBriefingHighlightSchema)
        .describe("Ordered list of notable run, need, promotion, breaker, and inbox highlights."),
    }),
  }),

  briefing_refresh: defineAction({
    name: "thermy.briefing_refresh",
    summary: "Regenerate Thermy's Morning Desk written lab summary immediately.",
    capability: "thermy:chat",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "POST", path: "/v1/plugins/thermy/briefing/refresh", cacheControl: "no-store" },
    cli: { path: "thermite plugin thermy briefing-refresh" },
    input: z.object({
      force: z
        .boolean()
        .optional()
        .describe("When true, regenerate even when the lab state fingerprint has not changed."),
    }),
    output: z.object({
      status: ThermyHomeBriefingStatusSchema,
      alreadyRunning: z
        .boolean()
        .describe("True when a Morning Desk refresh was already in flight."),
      skippedReason: z
        .string()
        .optional()
        .describe(
          "Reason when skipped without calling the model (quiet_lab, no_provider, offline_mode, spend_cap, unchanged).",
        ),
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
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum number of sessions to return (1-100)."),
      before: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe("Opaque pagination cursor returning sessions older than this marker."),
      scopeKind: ThermyScopeKindSchema.optional().describe("Filter sessions by scope kind."),
      scopeId: z
        .string()
        .max(160)
        .optional()
        .describe("Filter sessions matching this scope identifier (e.g. campaignId or itemId)."),
      includeSuperseded: z
        .boolean()
        .optional()
        .describe("Include older sessions superseded by compaction."),
    }),
    output: z.object({
      sessions: z.array(ThermySessionSummarySchema).describe("Matching Thermy session summaries."),
      next: z
        .string()
        .nullable()
        .describe("Cursor for the next page of sessions, or null when exhausted."),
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
      sessionId: z.string().min(1).max(128).describe("Identifier of the Thermy session to fetch."),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of most-recent turns to return (1-200)."),
      beforeTurnId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe("Pagination cursor returning turns strictly older than this turn ID."),
    }),
    output: z.object({
      session: ThermySessionDetailSchema.describe("Full session metadata and turn history."),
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
      text: z
        .string()
        .min(1)
        .max(64_000)
        .describe("Prompt text or slash command to send to Thermy."),
      shown: z
        .string()
        .max(64_000)
        .optional()
        .describe("Optional shorter display text recorded in the UI transcript."),
      sessionId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe("Target Thermy session ID (creates or resumes current session when omitted)."),
      scopeKind: ThermyScopeKindSchema.optional().describe(
        "Scope kind for routing or creating the session.",
      ),
      scopeId: z
        .string()
        .max(160)
        .optional()
        .describe("Scope identifier paired with scopeKind (e.g. campaignId or inbox item ID)."),
      clientId: z
        .string()
        .max(128)
        .optional()
        .describe("Browser client identifier for deduplicating streaming updates."),
      files: ThermyAttachmentFilesSchema.optional(),
      routeContext: ThermyRouteContextSchema.optional().describe(
        "Active Control UI route and screen context for grounding Thermy's response.",
      ),
    }),
    output: z.object({
      sessionId: z.string().describe("Session ID that received the turn."),
      messageId: z.string().describe("Unique identifier for the accepted turn."),
      handled: z
        .boolean()
        .optional()
        .describe("True when a slash command was handled synchronously without invoking an LLM."),
      movedFromSessionId: z
        .string()
        .optional()
        .describe("Prior session ID when compaction rotated the conversation into a new session."),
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
      sessionId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe("Session ID to cancel (defaults to the caller's active session)."),
    }),
    output: z.object({
      stopped: z.literal(true).describe("Confirmation that the stop request was applied."),
      sessionId: z.string().optional().describe("Session ID whose active turn was stopped."),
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
      title: z.string().max(160).optional().describe("Optional display title for the new session."),
      inboxItemId: z
        .string()
        .max(128)
        .optional()
        .describe("Inbox item ID to link with the new session."),
      scopeKind: ThermyScopeKindSchema.optional().describe("Scope kind for the new session."),
      scopeId: z.string().max(160).optional().describe("Scope identifier paired with scopeKind."),
      runId: z.string().max(128).optional().describe("Run ID associated with the new session."),
      handoff: z
        .string()
        .max(16_000)
        .optional()
        .describe("Optional handoff summary seeded as initial context for the new session."),
    }),
    output: z.object({
      sessionId: z.string().describe("Identifier of the newly created session."),
      title: z.string().describe("Resolved display title of the new session."),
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
      reviewerProvider: z
        .string()
        .optional()
        .describe("Provider ID for the automated permission reviewer in auto mode."),
      reviewerModel: z
        .string()
        .optional()
        .describe("Model ID for the automated permission reviewer in auto mode."),
      reviewerEffort: z
        .string()
        .optional()
        .describe("Reasoning effort level for the automated permission reviewer."),
      asks: z.array(ThermyPermissionAskSchema).describe("Pending and recent tool permission asks."),
      rules: z
        .array(ThermyPermissionRuleSchema)
        .describe("Persisted always-allow tool permission rules."),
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
      askId: z.string().min(1).max(128).describe("Pending permission ask identifier to resolve."),
      answer: ThermyPermissionAnswerSchema,
      note: z
        .string()
        .max(500)
        .optional()
        .describe("Optional operator note attached to the permission decision."),
    }),
    output: z.object({
      ok: z.literal(true).describe("Confirmation that the permission ask was resolved."),
      askId: z.string().describe("Resolved permission ask identifier."),
      answer: ThermyPermissionAnswerSchema,
      savedRule: z
        .boolean()
        .optional()
        .describe("True when answering always persisted a reusable allow rule."),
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
      mode: ThermyPermissionModeSchema.optional().describe("New tool approval mode to apply."),
      reviewerProvider: z
        .string()
        .max(128)
        .optional()
        .describe("Provider ID for the automated reviewer used in auto mode."),
      reviewerModel: z
        .string()
        .max(256)
        .optional()
        .describe("Model ID for the automated reviewer used in auto mode."),
      reviewerEffort: z
        .string()
        .max(64)
        .optional()
        .describe("Reasoning effort level for the automated reviewer."),
    }),
    output: z.object({
      mode: ThermyPermissionModeSchema,
      reviewerProvider: z.string().optional().describe("Updated reviewer provider ID."),
      reviewerModel: z.string().optional().describe("Updated reviewer model ID."),
      reviewerEffort: z.string().optional().describe("Updated reviewer reasoning effort."),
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
      ruleId: z.string().min(1).max(128).describe("Identifier of the saved allow rule to delete."),
    }),
    output: z.object({
      deleted: z.literal(true).describe("Confirmation that the rule was deleted."),
      ruleId: z.string().describe("Deleted permission rule identifier."),
    }),
  }),

  config_get: defineAction({
    name: "thermy.config_get",
    summary:
      "Get Thermy model, thinking effort, instructions, soul, compaction, event reactions, and daily spend cap.",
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
      "Update Thermy model, thinking effort, instructions, soul, compaction, event reactions, or daily spend cap.",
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
      filter: ThermyInboxFilterSchema.optional().describe("Inbox folder filter to apply."),
      query: z
        .string()
        .max(256)
        .optional()
        .describe(
          "Substring filter matched against item IDs, run IDs, subjects, campaigns, and bodies.",
        ),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of Inbox items to return (1-200)."),
    }),
    output: z.object({
      items: z.array(ThermyInboxItemSchema).describe("Matching Inbox items."),
      unreadCount: z.number().int().nonnegative().describe("Total unread Inbox items."),
      totalCount: z.number().int().nonnegative().describe("Total Inbox items matching the filter."),
    }),
  }),

  inbox_get: defineAction({
    name: "thermy.inbox_get",
    summary:
      "Retrieve a single Inbox item in full, including its STE briefing, verbatim raw alert, Turn-1 investigation steps, and caller-owned replies.",
    capability: "thermy:read",
    idempotent: true,
    deferScopeToHandler: true,
    http: { method: "GET", path: "/v1/plugins/thermy/inbox/:itemId", cacheControl: "no-store" },
    mcp: { readOnly: true },
    cli: { path: "thermite plugin thermy inbox-get" },
    input: z.object({
      itemId: z
        .string()
        .min(1)
        .max(512)
        .describe(
          "Inbox item / Need ID or pasted #/plugins/inbox?item=... URL to retrieve in full.",
        ),
    }),
    output: z.object({
      item: ThermyInboxItemSchema.describe(
        "Full Inbox item including STE briefing, rawSummary, evidence, and actions.",
      ),
      investigationSteps: z
        .array(ThermyInboxInvestigationStepSchema)
        .describe("Bounded summary of Turn-1 investigation tool steps stored with the briefing."),
      replies: z
        .array(ThermyInboxReplySummarySchema)
        .describe(
          "Follow-up thread replies visible to the calling principal (Turn-1 briefing turn filtered out; private cross-principal sessions omitted).",
        ),
    }),
  }),

  inbox_briefing_refresh: defineAction({
    name: "thermy.inbox_briefing_refresh",
    summary: "Generate or re-run Thermy's autonomous STE briefing for an Inbox item.",
    capability: "thermy:chat",
    idempotent: true,
    deferScopeToHandler: true,
    http: {
      method: "POST",
      path: "/v1/plugins/thermy/inbox/:itemId/briefing/refresh",
      cacheControl: "no-store",
    },
    cli: { path: "thermite plugin thermy inbox-briefing-refresh" },
    input: z.object({
      itemId: z.string().min(1).max(128).describe("Inbox item / Need ID to brief."),
      force: z.boolean().optional().describe("When true, re-run briefing even if already ready."),
    }),
    output: z.object({
      itemId: z.string().describe("Target Inbox item ID."),
      status: ThermyBriefingStatusSchema,
      sessionId: z.string().optional().describe("Caller-owned linked inbox session ID."),
      alreadyRunning: z
        .boolean()
        .describe("True when an active briefing investigation was already in flight."),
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
      ids: z
        .array(z.string().min(1).max(128))
        .min(1)
        .max(200)
        .describe("Inbox item IDs to update (1-200)."),
      unread: z
        .boolean()
        .optional()
        .describe("Mark matching items as unread (true) or read (false)."),
      starred: z.boolean().optional().describe("Star (true) or unstar (false) matching items."),
      archived: z
        .boolean()
        .optional()
        .describe("Archive (true) or unarchive (false) matching items."),
    }),
    output: z.object({
      updated: z.number().int().nonnegative().describe("Number of Inbox items updated."),
      ids: z.array(z.string()).describe("List of Inbox item IDs modified."),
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
      itemId: z.string().min(1).max(128).describe("Inbox item identifier to reply to."),
      text: z
        .string()
        .min(1)
        .max(32_000)
        .describe("Reply message sent to Thermy in the linked session."),
      files: ThermyAttachmentFilesSchema.optional(),
    }),
    output: z.object({
      itemId: z.string().describe("Inbox item identifier that was replied to."),
      sessionId: z.string().describe("Linked Thermy session ID created or continued."),
      messageId: z.string().describe("Identifier of the sent reply message."),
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
      query: z
        .string()
        .max(256)
        .optional()
        .describe("Optional search query filtering persistent memories by text."),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of memories to return (1-200)."),
    }),
    output: z.object({
      memories: z.array(ThermyMemoryItemSchema).describe("Matching persistent Thermy memories."),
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
      text: z
        .string()
        .min(1)
        .max(4000)
        .describe("Fact, preference, or convention to store in Thermy's persistent memory."),
    }),
    output: z.object({
      memory: ThermyMemoryItemSchema.describe("Created memory record."),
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
      memoryId: z
        .string()
        .min(1)
        .max(128)
        .describe("Identifier of the persistent memory to delete."),
    }),
    output: z.object({
      deleted: z.literal(true).describe("Confirmation that the memory was deleted."),
      memoryId: z.string().describe("Deleted memory identifier."),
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
      query: z
        .string()
        .max(256)
        .optional()
        .describe("Optional search query filtering library files by filename or content."),
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of library items to return (1-200)."),
    }),
    output: z.object({
      items: z
        .array(ThermyLibraryItemSchema)
        .describe("Uploaded files stored in Thermy's Library."),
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
      itemId: z
        .string()
        .min(1)
        .max(128)
        .describe("Identifier of the Thermy Library file to delete."),
    }),
    output: z.object({
      deleted: z.literal(true).describe("Confirmation that the file was deleted."),
      itemId: z.string().describe("Deleted Library item identifier."),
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
      plugins: z
        .array(ThermyBotPluginItemSchema)
        .describe("Allowlisted fxbot plugins and their enablement status."),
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
      pluginId: z
        .string()
        .min(1)
        .max(128)
        .describe("Identifier of the allowlisted fxbot plugin to toggle."),
      enabled: z.boolean().describe("Desired enabled state (true to enable, false to disable)."),
    }),
    output: z.object({
      pluginId: z.string().describe("Updated fxbot plugin identifier."),
      enabled: z.boolean().describe("Resulting enabled state."),
      status: z.string().describe("Current runtime status of the fxbot plugin."),
    }),
  }),
} as const;
