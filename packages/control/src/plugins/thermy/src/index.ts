import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type DoorExecutor, definePluginAction, normalizeInboxItemRef } from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import type { ControlState, NeedResolution, NeedState, RunState } from "@thermite/core/machine";
import * as P from "@thermite/core/plugin";
import { evaluatePolicy, type PolicyGrant } from "@thermite/core/policy";
import type { ProviderModelCache } from "../../../providers/cache.ts";
import { getProviderCatalogEntry } from "../../../providers/catalog.ts";
import type { ProviderAuthCoordinator } from "../../../providers/refresh.ts";
import type { ResolveProviderHost } from "../../../providers/ssrf.ts";
import type { ProviderRecord, ProviderStore } from "../../../providers/store.ts";
import type { SecretsStore } from "../../../secrets.ts";
import type { LlmExchangeStore } from "../../../telemetry/llm-store.ts";
import { mountPluginUiAssetRoute } from "../../loader.ts";
import { THERMY_PLUGIN_ACTIONS } from "./actions.ts";
import {
  createStubThermyBackend,
  isIsolatedOverlayScope,
  type ThermyBackend,
  type ThermyBriefingEffort,
  type ThermyBriefingStatus,
  type ThermyConfig,
  type ThermyHomeBriefingStatus,
  type ThermyPermissionMode,
  type ThermyRouteContext,
  type ThermyScopeKind,
  type ThermySoulSource,
} from "./backend.ts";
import { getThermyDocsManifestCount } from "./docs-index.ts";
import {
  assertNotThermyOrInternalActor,
  createThermyDoorBridge,
  type ThermyDoorBridge,
  type ThermyInboxReader,
} from "./door-bridge.ts";
import {
  createFxbotInProcessBackend,
  type FxbotSessionMetaRecord,
  isPlaceholderThermyTitle,
} from "./fxbot-backend.ts";
import { createHomeBriefingController, type HomeBriefingTimingOverrides } from "./home-briefing.ts";
import {
  createInboxBriefingController,
  extractNeedEvidence,
  type InboxBriefingRow,
  type InboxBriefingTimingOverrides,
  parseBriefingStepsJson,
  projectInboxBriefingRow,
  type ThermyInboxBriefingProjection,
} from "./inbox-briefing.ts";
import { BUNDLED_THERMY_SKILL_SLUGS } from "./skills.ts";
import { DEFAULT_THERMY_SOUL } from "./soul.ts";

export * from "./actions.ts";
export * from "./backend.ts";
export * from "./docs-index.ts";
export * from "./door-bridge.ts";
export * from "./fxbot-backend.ts";
export * from "./home-briefing.ts";
export * from "./inbox-briefing.ts";
export * from "./llm-bridge.ts";
export * from "./skills.ts";
export * from "./soul.ts";

export const THERMY_PLUGIN_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");
const OVERLAY_SQL = readFileSync(
  new URL("../migrations/002_context_overlay.sql", import.meta.url),
  "utf8",
);
const PAGE_SCOPE_SQL = readFileSync(
  new URL("../migrations/003_page_overlay_scope.sql", import.meta.url),
  "utf8",
);
const INBOX_BRIEFINGS_SQL = readFileSync(
  new URL("../migrations/004_inbox_briefings.sql", import.meta.url),
  "utf8",
);
const UI_CLIENT_URL = new URL("../ui/client.mjs", import.meta.url);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_UI_CALLBACK_BYTES = 16_384;
const PAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_IDLE_COMPACT_MINUTES = 30;
const DEFAULT_IDLE_COMPACT_TOKENS = 30_000;
const NO_PROVIDER_DEGRADED_REASON =
  "Connect a model provider in Setup › Providers to start chatting.";

/**
 * Shared truthy parser for environment feature flags such as `THERMITE_DISABLE_THERMY`.
 * Accepts `"1"`, `"true"`, and `"yes"` (case-insensitive, trimmed).
 */
export function isEnvTruthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export type ThermyPluginOptions = Readonly<{
  getState?: () => ControlState;
  getCampaignNames?: () => Promise<ReadonlyMap<string, string>>;
  getDoor?: () => DoorExecutor | null;
  resolveInstalledPluginPrefixes?: () => readonly string[];
  subscribePluginActionsChanged?: (listener: () => void) => () => void;
  providerStore?: ProviderStore;
  providerModelCache?: ProviderModelCache;
  authCoordinator?: ProviderAuthCoordinator;
  llmStore?: LlmExchangeStore;
  getDailySpendUsd?: (dayStartMs: number) => Promise<number>;
  secrets?: SecretsStore;
  thermyDatabaseUrl?: string;
  dataDir?: string;
  backend?: ThermyBackend;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  now?: () => number;
  streamKeepaliveMs?: number;
  inboxBriefingTimings?: InboxBriefingTimingOverrides;
  homeBriefingTimings?: HomeBriefingTimingOverrides;
}>;

export type ThermyProvidedApi = Readonly<{
  manifest: P.PluginManifest;
  backend: ThermyBackend;
  doorBridge: ThermyDoorBridge | null;
  syncDoorTools: () => void;
  waitForBackgroundBriefings?: () => Promise<void>;
}>;

type InboxStateRow = {
  item_id: string;
  owner_principal_id: string;
  unread: boolean;
  starred: boolean;
  archived: boolean;
  session_id: string | null;
};

type ConfigRow = {
  owner_principal_id: string;
  provider_id: string | null;
  model: string | null;
  effort: string;
  instructions: string;
  daily_spend_cap_usd: number | null;
  permission_mode: ThermyPermissionMode;
  reviewer_provider: string | null;
  reviewer_model: string | null;
  reviewer_effort: string | null;
  soul_override: string | null;
  idle_compact_minutes: number | null;
  idle_compact_tokens: number | null;
  compact_provider_id: string | null;
  compact_model: string | null;
  meta_json: Record<string, unknown> | string | null;
  auto_brief_inbox: boolean | null;
  auto_brief_home: boolean | null;
  auto_brief_effort: string | null;
  auto_brief_kinds: unknown;
};

function parseAutoBriefEffort(raw: unknown): ThermyBriefingEffort {
  if (raw === "default" || raw === "low" || raw === "medium" || raw === "high") {
    return raw;
  }
  return "low";
}

function parseAutoBriefKinds(raw: unknown): string[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim().slice(0, 64));
    }
  }
  return out.slice(0, 32);
}

function hasGrantScopeRestriction(
  scope?: {
    readonly campaignIds?: readonly string[];
    readonly runIds?: readonly string[];
    readonly collectionIds?: readonly string[];
  } | null,
): boolean {
  if (!scope) return false;
  return (
    scope.campaignIds !== undefined ||
    scope.runIds !== undefined ||
    scope.collectionIds !== undefined
  );
}

export function resolveThermyOwnerPrincipal(
  principalId?: string,
  grant?: {
    principalKind?: string;
    capabilities?: readonly string[];
    scope?: {
      readonly campaignIds?: readonly string[];
      readonly runIds?: readonly string[];
      readonly collectionIds?: readonly string[];
    };
  } | null,
): string {
  const trimmed = principalId?.trim() ?? "";
  if (!trimmed || trimmed === "owner" || trimmed.startsWith("owner:")) {
    return "owner";
  }
  if (
    trimmed.startsWith("token:") &&
    !hasGrantScopeRestriction(grant?.scope) &&
    (grant?.principalKind === "owner_session" ||
      (Array.isArray(grant?.capabilities) && grant.capabilities.includes("*")))
  ) {
    return "owner";
  }
  return trimmed;
}

function needKindLabel(kind: NeedState["kind"]): string {
  switch (kind) {
    case "approval":
      return "Approval";
    case "audit_hold":
      return "Audit hold";
    case "audit_timeout":
      return "Audit timeout";
    case "infra_paused":
      return "Infra paused";
    case "build_loop":
      return "Build loop";
    case "goal_stalled":
      return "Goal stalled";
    case "worker_blocked":
      return "Blocked";
    case "planner_failed":
      return "Planner failed";
    case "research_oscillation":
      return "Oscillation";
    case "research_question_proposal":
      return "Question proposal";
    default:
      return "Notice";
  }
}

export function defaultInboxActions(
  need: NeedState,
): Array<{ resolution: NeedResolution; label: string; primary?: boolean }> {
  switch (need.kind) {
    case "audit_hold":
      return [
        { resolution: "approve", label: "Override hold & allow attempt", primary: true },
        { resolution: "decline", label: "Decline attempt & continue" },
      ];
    case "audit_timeout":
      return [
        { resolution: "approve", label: "Allow attempt (skip audit)", primary: true },
        { resolution: "decline", label: "Decline attempt & continue" },
      ];
    case "approval":
      return [
        { resolution: "approve", label: "Approve attempt", primary: true },
        { resolution: "decline", label: "Decline attempt" },
      ];
    case "research_question_proposal":
      return [
        { resolution: "approve", label: "Add to research", primary: true },
        { resolution: "dismiss", label: "Dismiss" },
      ];
    case "research_oscillation":
      return [
        { resolution: "resume", label: "Keep researching", primary: true },
        { resolution: "dismiss", label: "Accept grade & settle" },
      ];
    case "worker_blocked":
      return need.advisory === true
        ? need.scope.goalId
          ? [
              { resolution: "dismiss", label: "Acknowledge", primary: true },
              { resolution: "override", label: "Redirect lane to other goal" },
            ]
          : [{ resolution: "dismiss", label: "Acknowledge", primary: true }]
        : need.scope.goalId
          ? [
              { resolution: "resume", label: "Resolve & resume lane", primary: true },
              { resolution: "override", label: "Redirect lane to other goal" },
              { resolution: "dismiss", label: "Dismiss" },
            ]
          : [
              { resolution: "resume", label: "Resolve & resume lane", primary: true },
              { resolution: "dismiss", label: "Dismiss" },
            ];
    case "build_loop":
    case "goal_stalled":
      return [
        { resolution: "resume", label: "Resume lane", primary: true },
        { resolution: "override", label: "Override" },
      ];
    case "infra_paused":
      return [
        { resolution: "resume", label: "Resume run", primary: true },
        { resolution: "dismiss", label: "Dismiss" },
      ];
    default:
      return [{ resolution: "dismiss", label: "Dismiss", primary: true }];
  }
}

function readProviderDefaultModel(provider: ProviderRecord | undefined): string | undefined {
  if (!provider) return undefined;
  const dm = provider.config.defaultModel;
  if (typeof dm === "string" && dm.trim()) return dm.trim();
  const ids = provider.config.modelIds;
  if (Array.isArray(ids)) {
    const first = ids.find((m): m is string => typeof m === "string" && m.trim().length > 0);
    if (first) return first.trim();
  }
  const cat = getProviderCatalogEntry(provider.kind);
  const catFirst = cat?.defaultModels?.[0];
  return typeof catFirst === "string" && catFirst.trim() ? catFirst.trim() : undefined;
}

function resolveRunCampaignName(
  run: RunState | undefined,
  fallbackId: string,
  campaignNames?: ReadonlyMap<string, string>,
): string {
  if (run) {
    const runParsed =
      run.campaignYaml !== undefined ? parseCampaignYaml(run.campaignYaml) : undefined;
    if (run.campaignRevision && run.campaignRevision > 0 && runParsed?.manifest?.name) {
      return runParsed.manifest.name;
    }
    const fromTable = campaignNames?.get(run.campaignId);
    if (fromTable?.trim()) return fromTable.trim();
    if (runParsed?.manifest?.name) return runParsed.manifest.name;
    if (run.campaignId) return run.campaignId;
  }
  return fallbackId;
}

function stripMarkdownSnippet(md: string): string {
  const plain = md
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const firstSentence = plain.split(/(?<=[.!?])\s+/)[0] ?? plain;
  return firstSentence.length > 140 ? `${firstSentence.slice(0, 139).trimEnd()}…` : firstSentence;
}

function isNeedAuthorizedForGrant(
  grant: PolicyGrant | undefined,
  principalId: string,
  need: NeedState,
  run: RunState | undefined,
  nowMs: number,
): boolean {
  if (!grant?.scope) return true;
  return evaluatePolicy(
    grant,
    {
      principalId,
      capability: "runs:read",
      runId: need.runId,
      ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
    },
    nowMs,
  ).ok;
}

function buildInboxItemsFromState(
  state: ControlState | undefined,
  overlays: ReadonlyMap<string, InboxStateRow>,
  campaignNames?: ReadonlyMap<string, string>,
  extra?: {
    grant?: PolicyGrant;
    principalId?: string;
    nowMs?: number;
    ownBriefings?: ReadonlyMap<string, InboxBriefingRow>;
    ownerFallbackBriefings?: ReadonlyMap<string, InboxBriefingRow>;
  },
) {
  if (!state) return [];
  const items: Array<{
    id: string;
    needId: string;
    needKind: string;
    runId: string;
    campaignName: string;
    kindLabel: string;
    subject: string;
    preview: string;
    body: string;
    rawSummary: string;
    evidenceLabel?: string;
    evidenceCode?: string;
    footnote: string;
    createdAt: string;
    unread: boolean;
    starred: boolean;
    archived: boolean;
    status: "open" | "resolved";
    resolvedLabel?: string;
    actions: Array<{ resolution: NeedResolution; label: string; primary?: boolean }>;
    sessionId?: string;
    briefing?: ThermyInboxBriefingProjection;
  }> = [];

  const principalId = extra?.principalId ?? "owner";
  const nowMs = extra?.nowMs ?? Date.now();

  for (const need of Object.values(state.needs)) {
    const run = state.runs[need.runId];
    if (!isNeedAuthorizedForGrant(extra?.grant, principalId, need, run, nowMs)) {
      continue;
    }
    const campaignName = resolveRunCampaignName(run, need.runId, campaignNames);
    const id = need.needId;
    const ov = overlays.get(id);
    const isResolved = need.status !== "open";
    const rawSummary = need.summary || `${needKindLabel(need.kind)} on ${campaignName}`;
    const createdAt = new Date(need.openedAt).toISOString();

    const ownBrief = extra?.ownBriefings?.get(id);
    const fallbackBrief = extra?.ownerFallbackBriefings?.get(id);
    const chosenBrief = ownBrief ?? fallbackBrief;
    const isOwnBrief = Boolean(ownBrief);
    const briefing = projectInboxBriefingRow(chosenBrief, {
      includePrivateSession: isOwnBrief,
    });
    const isReadyBrief = Boolean(
      briefing?.status === "ready" && briefing.headline && briefing.bodyMarkdown,
    );
    const subject = isReadyBrief && briefing?.headline ? briefing.headline : rawSummary;
    const body = isReadyBrief && briefing?.bodyMarkdown ? briefing.bodyMarkdown : rawSummary;
    const preview =
      isReadyBrief && briefing?.bodyMarkdown
        ? stripMarkdownSnippet(briefing.bodyMarkdown) || subject.slice(0, 140)
        : rawSummary.slice(0, 140);
    const evidence = extractNeedEvidence(need, state);
    const callerSessionId =
      ov?.session_id ?? (isOwnBrief ? ownBrief?.session_id : null) ?? undefined;

    items.push({
      id,
      needId: need.needId,
      needKind: need.kind,
      runId: need.runId,
      campaignName,
      kindLabel: needKindLabel(need.kind),
      subject,
      preview,
      body,
      rawSummary,
      ...(evidence.evidenceLabel ? { evidenceLabel: evidence.evidenceLabel } : {}),
      ...(evidence.evidenceCode ? { evidenceCode: evidence.evidenceCode } : {}),
      footnote: `${campaignName} · ${need.runId}`,
      createdAt,
      unread: ov ? Boolean(ov.unread) : !isResolved,
      starred: ov ? Boolean(ov.starred) : false,
      archived: ov ? Boolean(ov.archived) : isResolved,
      status: isResolved ? "resolved" : "open",
      ...(isResolved && need.resolution ? { resolvedLabel: String(need.resolution) } : {}),
      actions: defaultInboxActions(need),
      ...(callerSessionId ? { sessionId: callerSessionId } : {}),
      ...(briefing ? { briefing } : {}),
    });
  }

  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items;
}

function buildInboxRouteContext(
  itemId: string,
  state: ControlState | undefined,
  overlays: ReadonlyMap<string, InboxStateRow>,
  campaignNames?: ReadonlyMap<string, string>,
  extra?: {
    grant?: PolicyGrant;
    principalId?: string;
    nowMs?: number;
    ownBriefings?: ReadonlyMap<string, InboxBriefingRow>;
    ownerFallbackBriefings?: ReadonlyMap<string, InboxBriefingRow>;
  },
): {
  matchedItem?: ReturnType<typeof buildInboxItemsFromState>[number];
  routeContext: ThermyRouteContext;
} {
  const matchedItem = buildInboxItemsFromState(state, overlays, campaignNames, extra).find(
    (i) => i.id === itemId,
  );
  const need = state?.needs[itemId];
  const runId = matchedItem?.runId ?? need?.runId;
  const run = runId ? state?.runs[runId] : undefined;
  const campaignId = run?.campaignId;
  const campaignName = matchedItem?.campaignName;
  const attemptId = need?.scope.attemptId;
  const laneId = need?.scope.laneId;
  const goalId = need?.scope.goalId;
  const actions = matchedItem?.actions ?? (need ? defaultInboxActions(need) : []);
  const actionsList = actions.map((a) => `${a.label} (${a.resolution})`).join(", ");
  const summaryParts: string[] = [
    `Inbox item ${itemId}`,
    ...(matchedItem ? [`Kind: ${matchedItem.kindLabel}`, `Status: ${matchedItem.status}`] : []),
    ...(campaignName ? [`Campaign: ${campaignName}`] : []),
    ...(runId ? [`Run: ${runId}`] : []),
    ...(attemptId ? [`Attempt: ${attemptId}`] : []),
    ...(laneId ? [`Lane: ${laneId}`] : []),
    ...(goalId ? [`Goal: ${goalId}`] : []),
    ...(matchedItem?.briefing?.status === "ready" && matchedItem.briefing.headline
      ? [`STE Briefing Headline: ${matchedItem.briefing.headline}`]
      : []),
    ...(matchedItem?.body ? [`Summary: ${matchedItem.body}`] : []),
    ...(matchedItem?.rawSummary && matchedItem.rawSummary !== matchedItem.body
      ? [`Original Alert: ${matchedItem.rawSummary}`]
      : []),
    ...(actionsList ? [`Available Inbox buttons: ${actionsList}`] : []),
  ];
  const routeContext: ThermyRouteContext = {
    path: "#/plugins/inbox",
    surface: "inbox",
    label: matchedItem
      ? `${matchedItem.kindLabel} · ${matchedItem.campaignName}`
      : `Inbox · ${itemId}`,
    ...(runId ? { runId } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(campaignName ? { campaignName } : {}),
    screenSummary: summaryParts.join("\n").slice(0, 2_500),
    view: {
      surface: "inbox",
      itemId,
      ...(need
        ? {
            needId: need.needId,
            needKind: need.kind,
            needStatus: need.status,
            scope: need.scope,
          }
        : {}),
      ...(matchedItem
        ? {
            kindLabel: matchedItem.kindLabel,
            campaignName: matchedItem.campaignName,
            subject: matchedItem.subject,
            body: matchedItem.body,
            rawSummary: matchedItem.rawSummary,
            status: matchedItem.status,
          }
        : {}),
      ...(actions.length > 0
        ? {
            actions: actions.map((a) => ({
              resolution: a.resolution,
              label: a.label,
              ...(a.primary ? { primary: true } : {}),
            })),
          }
        : {}),
    },
  };
  return {
    ...(matchedItem ? { matchedItem } : {}),
    routeContext,
  };
}

export function createThermyPlugin(opts: ThermyPluginOptions = {}): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    const now = opts.now ?? (() => Date.now());
    const sql = t.sql;

    if (sql.unsafe) {
      for (const migrationSql of [INIT_SQL, OVERLAY_SQL, PAGE_SCOPE_SQL, INBOX_BRIEFINGS_SQL]) {
        for (const stmt of migrationSql.split(/;\s*\n/)) {
          const trimmed = stmt.trim();
          if (trimmed) await sql.unsafe(trimmed);
        }
      }
    }

    let offlineModeCached = await t.isOfflineMode().catch(() => false);
    const isOfflineMode = () => offlineModeCached;
    const refreshOfflineMode = async (): Promise<boolean> => {
      offlineModeCached = await t.isOfflineMode().catch(() => offlineModeCached);
      return offlineModeCached;
    };

    const loadConfigRow = async (ownerPrincipalId: string): Promise<ConfigRow | null> => {
      const [row] = await sql<ConfigRow>`
        SELECT owner_principal_id, provider_id, model, effort, instructions,
               daily_spend_cap_usd, permission_mode, reviewer_provider, reviewer_model, reviewer_effort,
               soul_override, idle_compact_minutes, idle_compact_tokens,
               compact_provider_id, compact_model, meta_json,
               auto_brief_inbox, auto_brief_home, auto_brief_effort, auto_brief_kinds
        FROM config
        WHERE owner_principal_id = ${ownerPrincipalId}
      `;
      return row ?? null;
    };

    const parseMetaJson = (raw: ConfigRow["meta_json"]): Record<string, unknown> => {
      if (!raw) return {};
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      }
      return typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
    };

    const loadInboxOverlays = async (
      ownerPrincipalId: string,
    ): Promise<Map<string, InboxStateRow>> => {
      const rows = await sql<InboxStateRow>`
        SELECT item_id, owner_principal_id, unread, starred, archived, session_id
        FROM inbox_state
        WHERE owner_principal_id = ${ownerPrincipalId}
      `;
      return new Map(rows.map((r) => [r.item_id, r]));
    };

    type SessionOwnerRow = {
      session_id: string;
      owner_principal_id: string;
      title: string;
      inbox_item_id: string | null;
      scope_kind: ThermyScopeKind;
      scope_id: string;
      run_id: string | null;
      superseded_at: string | Date | null;
      compacted_from: string | null;
      handoff: string | null;
      last_turn_at: string | Date | null;
      approx_text_bytes: number;
      created_at: string | Date | null;
      updated_at: string | Date | null;
    };

    const toIsoOpt = (v: string | Date | null | undefined): string | null => {
      if (!v) return null;
      if (v instanceof Date) return v.toISOString();
      return String(v);
    };

    const toSessionMetaRecord = (row: SessionOwnerRow): FxbotSessionMetaRecord => ({
      sessionId: row.session_id,
      ownerPrincipalId: row.owner_principal_id,
      title: row.title,
      inboxItemId: row.inbox_item_id,
      scopeKind: row.scope_kind ?? "general",
      scopeId: row.scope_id ?? "",
      runId: row.run_id,
      supersededAt: toIsoOpt(row.superseded_at),
      compactedFrom: row.compacted_from,
      handoff: row.handoff ?? null,
      lastTurnAt: toIsoOpt(row.last_turn_at),
      approxTextBytes: Number(row.approx_text_bytes ?? 0) || 0,
      createdAt: toIsoOpt(row.created_at),
      updatedAt: toIsoOpt(row.updated_at),
    });

    const loadSessionOwnerRow = async (sessionId: string): Promise<SessionOwnerRow | null> => {
      const [row] = await sql<SessionOwnerRow>`
        SELECT session_id, owner_principal_id, title, inbox_item_id,
               scope_kind, scope_id, run_id, superseded_at, compacted_from, handoff,
               last_turn_at, approx_text_bytes, created_at, updated_at
        FROM session_owners
        WHERE session_id = ${sessionId}
      `;
      return row ?? null;
    };

    const CAMPAIGN_NAMES_TTL_MS = 5_000;
    let cachedCampaignNames: ReadonlyMap<string, string> | undefined;
    let cachedCampaignNamesAt = 0;
    let campaignNamesInFlight: Promise<ReadonlyMap<string, string> | undefined> | null = null;
    const getCampaignNamesCached = async (): Promise<ReadonlyMap<string, string> | undefined> => {
      if (!opts.getCampaignNames) return undefined;
      const tNow = now();
      if (cachedCampaignNames && tNow - cachedCampaignNamesAt < CAMPAIGN_NAMES_TTL_MS) {
        return cachedCampaignNames;
      }
      if (campaignNamesInFlight) return campaignNamesInFlight;
      campaignNamesInFlight = opts
        .getCampaignNames()
        .then((names) => {
          cachedCampaignNames = names;
          cachedCampaignNamesAt = now();
          return names;
        })
        .catch(() => cachedCampaignNames)
        .finally(() => {
          campaignNamesInFlight = null;
        });
      return campaignNamesInFlight;
    };

    const loadSessionOwnersForOwner = async (
      ownerPrincipalId: string,
    ): Promise<Map<string, SessionOwnerRow>> => {
      const rows = await sql<SessionOwnerRow>`
        SELECT session_id, owner_principal_id, title, inbox_item_id,
               scope_kind, scope_id, run_id, superseded_at, compacted_from, handoff,
               last_turn_at, approx_text_bytes, created_at, updated_at
        FROM session_owners
        WHERE owner_principal_id = ${ownerPrincipalId}
        ORDER BY updated_at DESC
      `;
      return new Map(rows.map((r) => [r.session_id, r]));
    };

    const upsertSessionOwnerRow = async (params: {
      sessionId: string;
      ownerPrincipalId: string;
      title: string;
      inboxItemId?: string | null;
      scopeKind: ThermyScopeKind;
      scopeId: string;
      runId?: string | null;
      compactedFrom?: string | null;
      handoff?: string | null;
      supersedeExistingActive?: boolean;
    }): Promise<void> => {
      const existingRow = await loadSessionOwnerRow(params.sessionId);
      const isAlreadySuperseded = Boolean(existingRow?.superseded_at);
      if (
        !isAlreadySuperseded &&
        params.supersedeExistingActive &&
        isIsolatedOverlayScope(params.scopeKind)
      ) {
        await sql`
          UPDATE session_owners
          SET superseded_at = NOW(), updated_at = NOW()
          WHERE owner_principal_id = ${params.ownerPrincipalId}
            AND scope_kind = ${params.scopeKind}
            AND scope_id = ${params.scopeId}
            AND superseded_at IS NULL
            AND session_id <> ${params.sessionId}
        `;
      }
      const hasHandoffUpdate = params.handoff !== undefined;
      const handoffVal = params.handoff ?? null;
      await sql`
        INSERT INTO session_owners (
          session_id, owner_principal_id, title, inbox_item_id,
          scope_kind, scope_id, run_id, compacted_from, handoff, superseded_at, updated_at
        )
        VALUES (
          ${params.sessionId}, ${params.ownerPrincipalId}, ${params.title}, ${params.inboxItemId ?? null},
          ${params.scopeKind}, ${params.scopeId}, ${params.runId ?? null}, ${params.compactedFrom ?? null},
          ${handoffVal}, NULL, NOW()
        )
        ON CONFLICT (session_id) DO UPDATE SET
          title = CASE
            WHEN session_owners.scope_kind IN ('campaign', 'inbox', 'page')
                 AND session_owners.title IS NOT NULL
                 AND session_owners.title <> ''
                 AND session_owners.title NOT IN ('New conversation', 'Current conversation', 'Conversation')
            THEN session_owners.title
            ELSE COALESCE(NULLIF(EXCLUDED.title, ''), session_owners.title)
          END,
          inbox_item_id = COALESCE(EXCLUDED.inbox_item_id, session_owners.inbox_item_id),
          scope_kind = EXCLUDED.scope_kind,
          scope_id = EXCLUDED.scope_id,
          run_id = COALESCE(EXCLUDED.run_id, session_owners.run_id),
          compacted_from = COALESCE(EXCLUDED.compacted_from, session_owners.compacted_from),
          handoff = CASE WHEN ${hasHandoffUpdate} THEN EXCLUDED.handoff ELSE session_owners.handoff END,
          updated_at = NOW()
      `;
    };

    const assertSessionAccess = async (
      ownerPrincipalId: string,
      sessionId: string,
    ): Promise<SessionOwnerRow | null> => {
      const row = await loadSessionOwnerRow(sessionId);
      if (row && row.owner_principal_id !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Thermy session "${sessionId}" not found.`);
      }
      return row;
    };

    let doorBridge: ThermyDoorBridge | null = null;
    let inboxReaderRef: ThermyInboxReader | null = null;
    const ensureDoorBridge = (): ThermyDoorBridge | null => {
      if (doorBridge) return doorBridge;
      const door = opts.getDoor?.();
      if (!door) return null;
      doorBridge = createThermyDoorBridge({
        door,
        now,
        isOfflineMode,
        ...(opts.resolveInstalledPluginPrefixes
          ? { resolveInstalledPluginPrefixes: opts.resolveInstalledPluginPrefixes }
          : {}),
      });
      if (inboxReaderRef) doorBridge.setInboxReader(inboxReaderRef);
      return doorBridge;
    };

    const unsubPluginActionsChanged = opts.subscribePluginActionsChanged?.(() => {
      ensureDoorBridge()?.notifyToolsChanged();
    });

    const ownerContext = new AsyncLocalStorage<string>();
    const withOwnerContext = <T>(owner: string, fn: () => T): T => ownerContext.run(owner, fn);

    type ProfileOwnerRow = { profile_id: string; owner_principal_id: string };

    const sessionStoreAdapter = {
      getActiveScopedSession: async (
        ownerPrincipalId: string,
        scopeKind: ThermyScopeKind,
        scopeId: string,
      ): Promise<FxbotSessionMetaRecord | null> => {
        const [row] = await sql<SessionOwnerRow>`
          SELECT session_id, owner_principal_id, title, inbox_item_id,
                 scope_kind, scope_id, run_id, superseded_at, compacted_from, handoff,
                 last_turn_at, approx_text_bytes, created_at, updated_at
          FROM session_owners
          WHERE owner_principal_id = ${ownerPrincipalId}
            AND scope_kind = ${scopeKind}
            AND scope_id = ${scopeId}
            AND superseded_at IS NULL
          ORDER BY updated_at DESC
          LIMIT 1
        `;
        return row ? toSessionMetaRecord(row) : null;
      },
      getSessionMeta: async (sessionId: string): Promise<FxbotSessionMetaRecord | null> => {
        const row = await loadSessionOwnerRow(sessionId);
        return row ? toSessionMetaRecord(row) : null;
      },
      listSessionMetas: async (
        ownerPrincipalId: string,
        q?: { scopeKind?: ThermyScopeKind; scopeId?: string; includeSuperseded?: boolean },
      ): Promise<FxbotSessionMetaRecord[]> => {
        const rows = await sql<SessionOwnerRow>`
          SELECT session_id, owner_principal_id, title, inbox_item_id,
                 scope_kind, scope_id, run_id, superseded_at, compacted_from, handoff,
                 last_turn_at, approx_text_bytes, created_at, updated_at
          FROM session_owners
          WHERE owner_principal_id = ${ownerPrincipalId}
          ORDER BY updated_at DESC
        `;
        return rows
          .filter((r) => (q?.includeSuperseded ? true : !r.superseded_at))
          .filter((r) => (q?.scopeKind ? (r.scope_kind ?? "general") === q.scopeKind : true))
          .filter((r) => (q?.scopeId !== undefined ? (r.scope_id ?? "") === q.scopeId : true))
          .map(toSessionMetaRecord);
      },
      upsertSessionMeta: upsertSessionOwnerRow,
      clearSessionHandoff: async (sessionId: string): Promise<void> => {
        await sql`
          UPDATE session_owners
          SET handoff = NULL, updated_at = NOW()
          WHERE session_id = ${sessionId}
        `;
      },
      supersedeSession: async (sessionId: string, ownerPrincipalId: string): Promise<void> => {
        await sql`
          UPDATE session_owners
          SET superseded_at = NOW(), updated_at = NOW()
          WHERE session_id = ${sessionId} AND owner_principal_id = ${ownerPrincipalId}
        `;
      },
      recordTurnStats: async (sessionId: string, addedTextBytes: number): Promise<void> => {
        const bytes = Math.max(0, Math.floor(addedTextBytes));
        await sql`
          UPDATE session_owners
          SET last_turn_at = NOW(),
              approx_text_bytes = COALESCE(approx_text_bytes, 0) + ${bytes},
              updated_at = NOW()
          WHERE session_id = ${sessionId}
        `;
      },
      listIdleCampaignSessions: async (
        idleCutoffIso: string,
        minTextBytes: number,
      ): Promise<FxbotSessionMetaRecord[]> => {
        const rows = await sql<SessionOwnerRow>`
          SELECT session_id, owner_principal_id, title, inbox_item_id,
                 scope_kind, scope_id, run_id, superseded_at, compacted_from, handoff,
                 last_turn_at, approx_text_bytes, created_at, updated_at
          FROM session_owners
          WHERE scope_kind IN ('campaign', 'page')
            AND superseded_at IS NULL
            AND last_turn_at IS NOT NULL
            AND last_turn_at < ${idleCutoffIso}::timestamptz
            AND approx_text_bytes >= ${minTextBytes}
          ORDER BY last_turn_at ASC
        `;
        return rows.map(toSessionMetaRecord);
      },
    };

    const skillOverridesAdapter = {
      listDisabled: async (ownerPrincipalId: string): Promise<readonly string[]> => {
        const rows = await sql<{ slug: string }>`
          SELECT slug FROM skill_overrides
          WHERE owner_principal_id = ${ownerPrincipalId} AND enabled = FALSE
        `;
        return rows.map((r) => r.slug);
      },
      setEnabled: async (
        ownerPrincipalId: string,
        slug: string,
        enabled: boolean,
      ): Promise<void> => {
        await sql`
          INSERT INTO skill_overrides (owner_principal_id, slug, enabled, updated_at)
          VALUES (${ownerPrincipalId}, ${slug}, ${enabled}, NOW())
          ON CONFLICT (owner_principal_id, slug) DO UPDATE SET
            enabled = EXCLUDED.enabled,
            updated_at = NOW()
        `;
      },
    };

    const configMetaAdapter = {
      getSoulOverride: async (ownerPrincipalId: string): Promise<string | null> => {
        const row = await loadConfigRow(ownerPrincipalId);
        return row?.soul_override ?? null;
      },
      getMetaJson: async (ownerPrincipalId: string): Promise<Record<string, unknown>> => {
        const row = await loadConfigRow(ownerPrincipalId);
        return parseMetaJson(row?.meta_json ?? null);
      },
      setMetaJsonKey: async (
        ownerPrincipalId: string,
        key: string,
        value: unknown,
      ): Promise<void> => {
        const patch = JSON.stringify({ [key]: value });
        await sql`
          INSERT INTO config (owner_principal_id, meta_json, updated_at)
          VALUES (${ownerPrincipalId}, ${patch}::jsonb, NOW())
          ON CONFLICT (owner_principal_id) DO UPDATE SET
            meta_json = COALESCE(config.meta_json, '{}'::jsonb) || ${patch}::jsonb,
            updated_at = NOW()
        `;
      },
    };

    const backend: ThermyBackend =
      opts.backend ??
      (opts.thermyDatabaseUrl && opts.secrets && opts.providerStore
        ? createFxbotInProcessBackend({
            databaseUrl: opts.thermyDatabaseUrl,
            secrets: opts.secrets,
            ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
            isOfflineMode,
            refreshOfflineMode,
            llmBridge: {
              providerStore: opts.providerStore,
              ...(opts.providerModelCache ? { providerModelCache: opts.providerModelCache } : {}),
              ...(opts.authCoordinator ? { authCoordinator: opts.authCoordinator } : {}),
              ...(opts.llmStore ? { llmStore: opts.llmStore } : {}),
              ...(opts.fetch ? { baseFetch: opts.fetch } : {}),
              ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
              isOfflineMode: refreshOfflineMode,
              getEffort: async () =>
                (await loadConfigRow(ownerContext.getStore() ?? "owner"))?.effort || undefined,
              getDailySpendCapUsd: async () =>
                (await loadConfigRow(ownerContext.getStore() ?? "owner"))?.daily_spend_cap_usd ??
                null,
              ...(opts.getDailySpendUsd ? { getDailySpendUsd: opts.getDailySpendUsd } : {}),
              now,
              onLog: (m) => t.log(m),
            },
            doorBridge:
              ensureDoorBridge() ??
              createThermyDoorBridge({
                door: {
                  listActions: () => [],
                  getAction: () => undefined,
                  registerPluginActions: () => undefined,
                  unregisterPluginActions: () => undefined,
                  execute: async () => {
                    throw new ThermiteError("INTERNAL", "Door executor unavailable.");
                  },
                },
                now,
                isOfflineMode,
                ...(opts.resolveInstalledPluginPrefixes
                  ? { resolveInstalledPluginPrefixes: opts.resolveInstalledPluginPrefixes }
                  : {}),
              }),
            profileOwners: {
              list: async () => {
                const rows = await sql<ProfileOwnerRow>`
                  SELECT profile_id, owner_principal_id FROM profile_owners
                `;
                return rows.map((r) => ({
                  profileId: r.profile_id,
                  ownerPrincipalId: r.owner_principal_id,
                }));
              },
              save: async (profileId, ownerPrincipalId) => {
                await sql`
                  INSERT INTO profile_owners (profile_id, owner_principal_id, updated_at)
                  VALUES (${profileId}, ${ownerPrincipalId}, NOW())
                  ON CONFLICT (owner_principal_id) DO UPDATE SET
                    profile_id = EXCLUDED.profile_id,
                    updated_at = NOW()
                `;
              },
            },
            defaultBotPluginsSeed: {
              load: async () => {
                const [row] = await sql<{ value: string }>`
                  SELECT value FROM meta WHERE key = 'seeded_default_bot_plugins' LIMIT 1
                `;
                if (!row?.value) return [];
                try {
                  const parsed = JSON.parse(row.value);
                  return Array.isArray(parsed)
                    ? parsed.filter((s): s is string => typeof s === "string")
                    : [];
                } catch {
                  return [];
                }
              },
              save: async (slugs) => {
                await sql`
                  INSERT INTO meta (key, value, updated_at)
                  VALUES ('seeded_default_bot_plugins', ${JSON.stringify(slugs)}, NOW())
                  ON CONFLICT (key) DO UPDATE SET
                    value = EXCLUDED.value,
                    updated_at = NOW()
                `;
              },
            },
            skillOverrides: skillOverridesAdapter,
            configMeta: configMetaAdapter,
            sessionStore: sessionStoreAdapter,
            onLog: (m) => t.log(m),
            now,
          })
        : createStubThermyBackend({
            now,
            ...(ensureDoorBridge() ? { doorBridge: ensureDoorBridge() as ThermyDoorBridge } : {}),
          }));

    const activeDoorBridge = ensureDoorBridge();
    if (activeDoorBridge && backend.emitUiCommand) {
      activeDoorBridge.setUiCommandDispatcher((owner, clientId, commandId, command) =>
        backend.emitUiCommand ? backend.emitUiCommand(owner, clientId, commandId, command) : false,
      );
    }

    const lastSyncedConfigSig = new Map<string, string>();

    const resolveEffectiveProviderConfig = async (
      owner: string,
      explicit?: ThermyConfig,
    ): Promise<{
      hasEnabledProviders: boolean | null;
      chosenProviderAuthKind?: string;
      config: ThermyConfig;
      degradedReason?: string;
    }> => {
      const [cfg, providers, workspaceDefaultId] = await Promise.all([
        explicit ? Promise.resolve(null) : loadConfigRow(owner),
        opts.providerStore ? opts.providerStore.listProviders() : Promise.resolve(null),
        opts.providerStore?.getWorkspaceDefaultProviderId
          ? opts.providerStore.getWorkspaceDefaultProviderId().catch(() => null)
          : Promise.resolve(null),
      ]);
      let providerId = explicit?.providerId ?? cfg?.provider_id ?? undefined;
      let model = explicit?.model ?? cfg?.model ?? undefined;
      const effort = explicit?.effort ?? cfg?.effort ?? "medium";
      const instructions = explicit?.instructions ?? cfg?.instructions ?? "";
      const dailySpendCapUsd =
        explicit?.dailySpendCapUsd !== undefined
          ? explicit.dailySpendCapUsd
          : (cfg?.daily_spend_cap_usd ?? null);
      const soulOverride =
        explicit?.soulOverride !== undefined ? explicit.soulOverride : (cfg?.soul_override ?? null);
      const idleCompactMinutes =
        explicit?.idleCompactMinutes !== undefined
          ? explicit.idleCompactMinutes
          : (cfg?.idle_compact_minutes ?? DEFAULT_IDLE_COMPACT_MINUTES);
      const idleCompactTokens =
        explicit?.idleCompactTokens !== undefined
          ? explicit.idleCompactTokens
          : (cfg?.idle_compact_tokens ?? DEFAULT_IDLE_COMPACT_TOKENS);
      const compactProvider =
        explicit?.compactProvider !== undefined
          ? explicit.compactProvider
          : (cfg?.compact_provider_id ?? null);
      const compactModel =
        explicit?.compactModel !== undefined ? explicit.compactModel : (cfg?.compact_model ?? null);
      const autoBriefInbox =
        explicit?.autoBriefInbox !== undefined
          ? explicit.autoBriefInbox
          : (cfg?.auto_brief_inbox ?? true);
      const autoBriefHome =
        explicit?.autoBriefHome !== undefined
          ? explicit.autoBriefHome
          : (cfg?.auto_brief_home ?? true);
      const autoBriefEffort =
        explicit?.autoBriefEffort !== undefined
          ? explicit.autoBriefEffort
          : parseAutoBriefEffort(cfg?.auto_brief_effort);
      const autoBriefKinds =
        explicit?.autoBriefKinds !== undefined
          ? [...explicit.autoBriefKinds]
          : parseAutoBriefKinds(cfg?.auto_brief_kinds);

      const commonFields = {
        effort,
        instructions,
        dailySpendCapUsd,
        soulOverride,
        idleCompactMinutes,
        idleCompactTokens,
        compactProvider,
        compactModel,
        autoBriefInbox,
        autoBriefHome,
        autoBriefEffort,
        autoBriefKinds,
      };

      if (providers !== null) {
        const enabledProviders = providers.filter((p) => p.enabled);
        if (enabledProviders.length === 0) {
          return {
            hasEnabledProviders: false,
            degradedReason: NO_PROVIDER_DEGRADED_REASON,
            config: {
              ...(providerId ? { providerId } : {}),
              ...(model ? { model } : {}),
              ...commonFields,
            },
          };
        }
        const chosenProvider =
          (providerId ? enabledProviders.find((p) => p.id === providerId) : undefined) ??
          (workspaceDefaultId
            ? enabledProviders.find((p) => p.id === workspaceDefaultId)
            : undefined) ??
          enabledProviders[0];
        if (chosenProvider) {
          if (!providerId || !enabledProviders.some((p) => p.id === providerId)) {
            providerId = chosenProvider.id;
          }
          if (!model) {
            model = readProviderDefaultModel(chosenProvider);
          }
        }
        return {
          hasEnabledProviders: true,
          ...(chosenProvider?.authKind ? { chosenProviderAuthKind: chosenProvider.authKind } : {}),
          config: {
            ...(providerId ? { providerId } : {}),
            ...(model ? { model } : {}),
            ...commonFields,
          },
        };
      }
      return {
        hasEnabledProviders: null,
        config: {
          ...(providerId ? { providerId } : {}),
          ...(model ? { model } : {}),
          ...commonFields,
        },
      };
    };

    const ensureBackendConfigSynced = async (
      owner: string,
      explicit?: ThermyConfig,
    ): Promise<ThermyConfig> => {
      const resolved = await resolveEffectiveProviderConfig(owner, explicit);
      const cfg = resolved.config;
      const shouldSync = Boolean(cfg.providerId || explicit);
      if (shouldSync && resolved.hasEnabledProviders !== false) {
        const sig = JSON.stringify({
          providerId: cfg.providerId ?? null,
          model: cfg.model ?? null,
          effort: cfg.effort ?? null,
          instructions: cfg.instructions ?? null,
          soulOverride: cfg.soulOverride ?? null,
          idleCompactMinutes: cfg.idleCompactMinutes ?? null,
          idleCompactTokens: cfg.idleCompactTokens ?? null,
          compactProvider: cfg.compactProvider ?? null,
          compactModel: cfg.compactModel ?? null,
        });
        if (explicit || lastSyncedConfigSig.get(owner) !== sig) {
          await withOwnerContext(owner, () => backend.syncConfig(owner, cfg));
          lastSyncedConfigSig.set(owner, sig);
        }
      }
      return cfg;
    };

    const buildConfigOutput = async (cfg: ThermyConfig) => {
      const externalSoulEnabled =
        (await backend.isExternalSoulEnabled?.().catch(() => false)) ?? false;
      const trimmedOverride =
        typeof cfg.soulOverride === "string" && cfg.soulOverride.trim()
          ? cfg.soulOverride.trim()
          : null;
      const soulCustomized = trimmedOverride !== null;
      const effectiveSoulSource: ThermySoulSource = externalSoulEnabled
        ? "external_plugin"
        : soulCustomized
          ? "override"
          : "default";
      return {
        ...(cfg.providerId ? { providerId: cfg.providerId } : {}),
        ...(cfg.model ? { model: cfg.model } : {}),
        effort: cfg.effort ?? "medium",
        instructions: cfg.instructions ?? "",
        dailySpendCapUsd: cfg.dailySpendCapUsd ?? null,
        soulOverride: trimmedOverride,
        idleCompactMinutes: cfg.idleCompactMinutes ?? DEFAULT_IDLE_COMPACT_MINUTES,
        idleCompactTokens: cfg.idleCompactTokens ?? DEFAULT_IDLE_COMPACT_TOKENS,
        compactProvider: cfg.compactProvider ?? null,
        compactModel: cfg.compactModel ?? null,
        autoBriefInbox: cfg.autoBriefInbox ?? true,
        autoBriefHome: cfg.autoBriefHome ?? true,
        autoBriefEffort: cfg.autoBriefEffort ?? "low",
        autoBriefKinds: cfg.autoBriefKinds ? [...cfg.autoBriefKinds] : [],
        defaultSoul: DEFAULT_THERMY_SOUL,
        effectiveSoulSource,
        soulCustomized,
        bundledSkillsCount: BUNDLED_THERMY_SKILL_SLUGS.length,
        docsCount: getThermyDocsManifestCount(),
      };
    };

    const resolveCanonicalScope = (params: {
      scopeKind?: ThermyScopeKind;
      scopeId?: string;
      runId?: string;
      inboxItemId?: string;
      sessionId?: string;
      routeContext?: {
        path?: string;
        surface?: string;
        runId?: string;
        campaignId?: string;
        machineId?: string;
        view?: Record<string, unknown>;
      };
      prevOwnerRow?: SessionOwnerRow | null;
    }): { scopeKind: ThermyScopeKind; scopeId: string; runId?: string } => {
      const view =
        params.routeContext?.view && typeof params.routeContext.view === "object"
          ? params.routeContext.view
          : null;
      const viewRun =
        view?.run && typeof view.run === "object" ? (view.run as Record<string, unknown>) : null;
      const viewRoute =
        view?.route && typeof view.route === "object"
          ? (view.route as Record<string, unknown>)
          : null;
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim() ? v.trim() : undefined;

      const scopeIdRunId =
        params.scopeKind === "campaign" && params.scopeId?.trim().startsWith("run:")
          ? params.scopeId.trim().slice(4) || undefined
          : undefined;
      const resolvedRunId =
        params.runId?.trim() ||
        params.routeContext?.runId?.trim() ||
        str(viewRun?.runId) ||
        str(viewRoute?.runId) ||
        scopeIdRunId ||
        params.prevOwnerRow?.run_id ||
        undefined;

      if (
        params.scopeKind === "inbox" ||
        params.inboxItemId?.trim() ||
        (!params.scopeKind && params.prevOwnerRow?.scope_kind === "inbox")
      ) {
        const sid =
          params.scopeId?.trim() ||
          params.inboxItemId?.trim() ||
          params.prevOwnerRow?.scope_id ||
          params.prevOwnerRow?.inbox_item_id ||
          "";
        return {
          scopeKind: "inbox",
          scopeId: sid,
          ...(resolvedRunId ? { runId: resolvedRunId } : {}),
        };
      }

      const routeCampaignId =
        params.routeContext?.campaignId?.trim() ||
        str(viewRun?.campaignId) ||
        str(viewRoute?.campaignId) ||
        undefined;
      const stateCampaignId = resolvedRunId
        ? opts.getState?.()?.runs[resolvedRunId]?.campaignId
        : undefined;

      const wantsCampaign =
        params.scopeKind === "campaign" ||
        (!params.scopeKind && params.prevOwnerRow?.scope_kind === "campaign") ||
        (!params.scopeKind &&
          !params.sessionId &&
          params.routeContext?.surface === "corner" &&
          Boolean(resolvedRunId || routeCampaignId));

      if (wantsCampaign) {
        const canonicalCampaignId =
          stateCampaignId ||
          params.scopeId?.trim() ||
          routeCampaignId ||
          (params.prevOwnerRow?.scope_kind === "campaign"
            ? params.prevOwnerRow.scope_id
            : undefined) ||
          (resolvedRunId ? `run:${resolvedRunId}` : undefined);
        if (canonicalCampaignId) {
          return {
            scopeKind: "campaign",
            scopeId: canonicalCampaignId,
            ...(resolvedRunId ? { runId: resolvedRunId } : {}),
          };
        }
      }

      if (
        params.scopeKind === "page" ||
        (!params.scopeKind && params.prevOwnerRow?.scope_kind === "page")
      ) {
        const pageScopeId =
          params.scopeId?.trim() ||
          (params.prevOwnerRow?.scope_kind === "page" ? params.prevOwnerRow.scope_id : "") ||
          "";
        if (pageScopeId) {
          return {
            scopeKind: "page",
            scopeId: pageScopeId,
            ...(resolvedRunId ? { runId: resolvedRunId } : {}),
          };
        }
      }

      if (
        params.routeContext?.surface === "campaign_setup" &&
        (!params.scopeKind || params.scopeKind === "general") &&
        !params.sessionId
      ) {
        const setupScopeId =
          params.scopeId?.trim() || `campaign_setup:${randomUUID().slice(0, 12)}`;
        return {
          scopeKind: "page",
          scopeId: setupScopeId,
          ...(resolvedRunId ? { runId: resolvedRunId } : {}),
        };
      }

      if (!params.scopeKind && !params.sessionId && params.routeContext?.surface === "corner") {
        const routeKind = str(viewRoute?.kind);
        const routeMachineId = params.routeContext.machineId?.trim() || str(viewRoute?.machineId);
        const routePluginId = str(viewRoute?.pluginId);
        const rawPath = (params.routeContext.path ?? str(viewRoute?.path) ?? "").replace(/^#/, "");
        let inferredPageId = "";
        if (routeKind === "machine" || routeMachineId) {
          inferredPageId = routeMachineId ? `machine:${routeMachineId}` : "compute";
        } else if (routeKind === "plugin" || routePluginId) {
          if (routePluginId && routePluginId !== "thermy") {
            inferredPageId = `plugin:${routePluginId}`;
          }
        } else if (routeKind === "setup" || rawPath.startsWith("/setup")) {
          inferredPageId = "setup";
        } else if (routeKind === "campaigns" || rawPath.startsWith("/campaigns")) {
          inferredPageId = rawPath.startsWith("/campaigns/new") ? "campaigns:new" : "campaigns";
        } else if (routeKind && routeKind !== "home") {
          inferredPageId = routeKind;
        } else if (rawPath && rawPath !== "/") {
          const seg = rawPath.replace(/^\/+/, "").split("/")[0]?.trim();
          if (seg && seg !== "home") inferredPageId = seg;
        }
        if (inferredPageId) {
          return {
            scopeKind: "page",
            scopeId: inferredPageId,
            ...(resolvedRunId ? { runId: resolvedRunId } : {}),
          };
        }
      }

      return {
        scopeKind: params.scopeKind ?? params.prevOwnerRow?.scope_kind ?? "general",
        scopeId: params.scopeId?.trim() ?? params.prevOwnerRow?.scope_id ?? "",
        ...(resolvedRunId ? { runId: resolvedRunId } : {}),
      };
    };

    // Open SSE stream registry for scope-checked "inbox" and unscoped "briefing" live pushes (0 extra sockets).
    const openStreams = new Set<{
      ownerPrincipalId: string;
      grant?: PolicyGrant;
      writeEvent: (event: string, data: Record<string, unknown>) => void;
    }>();

    const emitInboxStreamEvent = (ev: {
      itemId: string;
      runId: string;
      campaignId?: string;
      kind: "opened" | "briefing_updated" | "resolved";
      status?: ThermyBriefingStatus;
      ownerPrincipalId: string;
      sessionId?: string;
      updatedAt: string;
    }) => {
      const nowMs = now();
      for (const stream of openStreams) {
        if (ev.ownerPrincipalId !== "owner" && stream.ownerPrincipalId !== ev.ownerPrincipalId) {
          continue;
        }
        if (stream.grant?.scope) {
          const decision = evaluatePolicy(
            stream.grant,
            {
              principalId: stream.ownerPrincipalId,
              capability: "runs:read",
              runId: ev.runId,
              ...(ev.campaignId ? { campaignId: ev.campaignId } : {}),
            },
            nowMs,
          );
          if (!decision.ok) continue;
        }
        stream.writeEvent("inbox", {
          itemId: ev.itemId,
          runId: ev.runId,
          kind: ev.kind,
          ...(ev.status ? { status: ev.status } : {}),
          ...(ev.sessionId && stream.ownerPrincipalId === ev.ownerPrincipalId
            ? { sessionId: ev.sessionId }
            : {}),
          updatedAt: ev.updatedAt,
        });
      }
    };

    const emitBriefingStreamEvent = (ev: {
      status: ThermyHomeBriefingStatus;
      updatedAt: string;
    }) => {
      for (const stream of openStreams) {
        if (stream.grant?.scope) continue;
        stream.writeEvent("briefing", {
          status: ev.status,
          updatedAt: ev.updatedAt,
        });
      }
    };

    const checkDailySpendCapReached = async (ownerPrincipalId: string): Promise<boolean> => {
      const row = await loadConfigRow(ownerPrincipalId);
      const capUsd = row?.daily_spend_cap_usd;
      if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd < 0) return false;
      if (!opts.getDailySpendUsd) return false;
      const dayStartMs = Math.floor(now() / 86_400_000) * 86_400_000;
      const spent = await opts.getDailySpendUsd(dayStartMs).catch(() => 0);
      return spent >= capUsd;
    };

    let homeBriefingControllerRef: ReturnType<typeof createHomeBriefingController> | null = null;

    const inboxBriefingController = createInboxBriefingController({
      sql,
      backend,
      getState: () => opts.getState?.(),
      getCampaignName: async (run, fallbackId) =>
        resolveRunCampaignName(run, fallbackId, await getCampaignNamesCached()),
      getActionsForNeed: defaultInboxActions,
      getNeedKindLabel: needKindLabel,
      loadConfig: async (ownerPrincipalId) => {
        const row = await loadConfigRow(ownerPrincipalId);
        return {
          autoBriefInbox: row?.auto_brief_inbox ?? true,
          autoBriefEffort: parseAutoBriefEffort(row?.auto_brief_effort),
          autoBriefKinds: parseAutoBriefKinds(row?.auto_brief_kinds),
          ...(row?.model ? { model: row.model } : {}),
        };
      },
      resolveProviderCheck: async (ownerPrincipalId) => {
        const resolved = await resolveEffectiveProviderConfig(ownerPrincipalId);
        return {
          hasEnabledProviders: resolved.hasEnabledProviders,
          ...(resolved.chosenProviderAuthKind ? { authKind: resolved.chosenProviderAuthKind } : {}),
          ...(resolved.config.model ? { model: resolved.config.model } : {}),
        };
      },
      ensureBackendConfigSynced: (ownerPrincipalId) => ensureBackendConfigSynced(ownerPrincipalId),
      isOfflineMode: refreshOfflineMode,
      isDailySpendCapReached: () => checkDailySpendCapReached("owner"),
      emitInboxStreamEvent,
      onBriefingReady: (itemId) => {
        homeBriefingControllerRef?.notifyInboxBriefingReady(itemId);
      },
      now,
      log: (m) => t.log(m),
      ...(opts.inboxBriefingTimings ? { timings: opts.inboxBriefingTimings } : {}),
    });

    const homeBriefingController = createHomeBriefingController({
      sql,
      backend,
      getState: () => opts.getState?.(),
      getCampaignNames: getCampaignNamesCached,
      getNeedKindLabel: needKindLabel,
      loadConfig: async (ownerPrincipalId) => {
        const row = await loadConfigRow(ownerPrincipalId);
        return {
          autoBriefHome: row?.auto_brief_home ?? true,
          autoBriefEffort: parseAutoBriefEffort(row?.auto_brief_effort),
          ...(row?.model ? { model: row.model } : {}),
        };
      },
      resolveProviderCheck: async (ownerPrincipalId) => {
        const resolved = await resolveEffectiveProviderConfig(ownerPrincipalId);
        return {
          hasEnabledProviders: resolved.hasEnabledProviders,
          ...(resolved.chosenProviderAuthKind ? { authKind: resolved.chosenProviderAuthKind } : {}),
          ...(resolved.config.model ? { model: resolved.config.model } : {}),
        };
      },
      ensureBackendConfigSynced: (ownerPrincipalId) => ensureBackendConfigSynced(ownerPrincipalId),
      isOfflineMode: refreshOfflineMode,
      isDailySpendCapReached: () => checkDailySpendCapReached("owner"),
      loadOwnerInboxBriefings: async () =>
        (await inboxBriefingController.loadBriefingsForCaller("owner")).own,
      emitBriefingStreamEvent,
      now,
      log: (m) => t.log(m),
      ...(opts.homeBriefingTimings ? { timings: opts.homeBriefingTimings } : {}),
    });
    homeBriefingControllerRef = homeBriefingController;

    // Mark any pre-restart active inbox/home briefing rows cleanly BEFORE starting event reactors.
    await inboxBriefingController.cleanupRestartOrphans().catch((err) => {
      t.log(`thermy inbox orphan cleanup warning: ${String(err)}`);
    });
    await homeBriefingController.cleanupRestartOrphans().catch((err) => {
      t.log(`thermy home orphan cleanup warning: ${String(err)}`);
    });

    inboxBriefingController.registerReactor(t);
    homeBriefingController.registerReactor(t);

    const readInboxListForCaller = async (
      input: { filter?: "inbox" | "starred" | "done" | "all"; query?: string; limit?: number },
      auth: { grant: PolicyGrant; principalId: string },
    ) => {
      const owner = resolveThermyOwnerPrincipal(auth.principalId, auth.grant);
      const [overlays, briefings, campaignNames] = await Promise.all([
        loadInboxOverlays(owner),
        inboxBriefingController.loadBriefingsForCaller(owner),
        getCampaignNamesCached(),
      ]);
      const allItems = buildInboxItemsFromState(opts.getState?.(), overlays, campaignNames, {
        grant: auth.grant,
        principalId: auth.principalId,
        nowMs: now(),
        ownBriefings: briefings.own,
        ownerFallbackBriefings: briefings.ownerFallback,
      });
      const unreadCount = allItems.filter(
        (i) => i.status === "open" && i.unread && !i.archived,
      ).length;

      const filter = input.filter ?? "inbox";
      const query = input.query?.trim().toLowerCase() ?? "";
      const limit = input.limit ?? 100;

      const filtered = allItems
        .filter((item) => {
          if (filter === "inbox") return item.status === "open" && !item.archived;
          if (filter === "starred") return item.starred;
          if (filter === "done") return item.archived || item.status === "resolved";
          return true;
        })
        .filter(
          (item) =>
            !query ||
            item.id.toLowerCase().includes(query) ||
            (item.runId?.toLowerCase().includes(query) ?? false) ||
            item.subject.toLowerCase().includes(query) ||
            item.rawSummary.toLowerCase().includes(query) ||
            item.campaignName.toLowerCase().includes(query) ||
            item.body.toLowerCase().includes(query),
        )
        .slice(0, limit);

      return {
        items: filtered,
        unreadCount,
        totalCount: allItems.length,
      };
    };

    const readInboxItemForCaller = async (
      rawItemId: string,
      auth: { grant: PolicyGrant; principalId: string },
    ) => {
      const itemId = normalizeInboxItemRef(rawItemId);
      const state = opts.getState?.();
      const need = itemId ? state?.needs[itemId] : undefined;
      if (!need) {
        if (auth.grant.scope) {
          throw new ThermiteError("FORBIDDEN", "Policy scope denied for inbox item.");
        }
        throw new ThermiteError("NOT_FOUND", `Inbox item "${itemId || rawItemId}" not found.`);
      }
      const run = state?.runs[need.runId];
      if (auth.grant.scope) {
        const scopeDecision = evaluatePolicy(
          auth.grant,
          {
            principalId: auth.principalId,
            capability: "runs:read",
            runId: need.runId,
            ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
          },
          now(),
        );
        if (!scopeDecision.ok) {
          throw new ThermiteError("FORBIDDEN", scopeDecision.reason);
        }
      }
      const owner = resolveThermyOwnerPrincipal(auth.principalId, auth.grant);
      const [overlays, briefLookup, campaignNames] = await Promise.all([
        loadInboxOverlays(owner),
        inboxBriefingController.loadBriefingRow(owner, itemId),
        getCampaignNamesCached(),
      ]);
      const ownBriefings = new Map<string, InboxBriefingRow>();
      const ownerFallbackBriefings = new Map<string, InboxBriefingRow>();
      if (briefLookup.row) {
        if (briefLookup.isOwn) ownBriefings.set(itemId, briefLookup.row);
        else ownerFallbackBriefings.set(itemId, briefLookup.row);
      }
      const item = buildInboxItemsFromState(state, overlays, campaignNames, {
        grant: auth.grant,
        principalId: auth.principalId,
        nowMs: now(),
        ownBriefings,
        ownerFallbackBriefings,
      }).find((i) => i.id === itemId);
      if (!item) {
        throw new ThermiteError("NOT_FOUND", `Inbox item "${itemId}" not found.`);
      }

      const investigationSteps = parseBriefingStepsJson(briefLookup.row?.steps_json);
      let replies: Array<{
        id: string;
        userText?: string;
        reply?: string;
        createdAt?: string;
      }> = [];
      if (item.sessionId) {
        const sess = await backend.getSession(owner, item.sessionId).catch(() => null);
        if (sess) {
          const excludeTurnId = briefLookup.isOwn
            ? (briefLookup.row?.turn_id ?? undefined)
            : undefined;
          replies = sess.turns
            .filter((turn) => !excludeTurnId || turn.id !== excludeTurnId)
            .map((turn) => ({
              id: turn.id,
              ...(turn.userText !== undefined ? { userText: turn.userText } : {}),
              ...(turn.reply !== undefined ? { reply: turn.reply } : {}),
              ...(turn.createdAt !== undefined ? { createdAt: turn.createdAt } : {}),
            }));
        }
      }
      return { item, investigationSteps, replies };
    };

    inboxReaderRef = {
      list: readInboxListForCaller,
      get: readInboxItemForCaller,
    };
    ensureDoorBridge()?.setInboxReader(inboxReaderRef);

    t.onEvent("need.resolved", (ev) => {
      const state = opts.getState?.();
      const need = state?.needs[ev.needId];
      const runId = ev.runId ?? need?.runId ?? "";
      if (!runId) return;
      const run = state?.runs[runId];
      emitInboxStreamEvent({
        itemId: ev.needId,
        runId,
        ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
        kind: "resolved",
        ownerPrincipalId: "owner",
        updatedAt: new Date(now()).toISOString(),
      });
    });

    // Cleanup returned from PluginSetup is invoked on plugin unload.

    // 1. Bounded public UI asset route
    await mountPluginUiAssetRoute(t, {
      pluginName: "thermy",
      filePath: UI_CLIENT_URL,
      fallbackContent: "export function activate() {}\n",
    });

    // 2. Bounded live SSE stream route (chat events + permission cards + session_moved + ui_command)
    t.route(
      "GET",
      "/stream",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const sessionId = req.query.sessionId?.trim() || undefined;
        const clientId = req.query.clientId?.trim() || undefined;
        const encoder = new TextEncoder();

        const streamKeepaliveMs =
          typeof opts.streamKeepaliveMs === "number" && opts.streamKeepaliveMs > 0
            ? opts.streamKeepaliveMs
            : 15_000;
        const pingBytes = encoder.encode(": ping\n\n");
        let cleanupStream: (() => void) | null = null;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            let keepalive: ReturnType<typeof setInterval> | null = null;
            let unsub: (() => void) | null = null;
            let streamEntry: {
              ownerPrincipalId: string;
              grant?: PolicyGrant;
              writeEvent: (event: string, data: Record<string, unknown>) => void;
            } | null = null;

            const cleanup = () => {
              if (closed) return;
              closed = true;
              if (streamEntry) {
                openStreams.delete(streamEntry);
                streamEntry = null;
              }
              if (keepalive) {
                clearInterval(keepalive);
                keepalive = null;
              }
              unsub?.();
              unsub = null;
              if (clientId) {
                ensureDoorBridge()?.evictClientContext(ownerPrincipalId, clientId);
              }
              try {
                controller.close();
              } catch {
                // Ignore double close.
              }
            };
            cleanupStream = cleanup;

            const writeEvent = (event: string, data: Record<string, unknown>) => {
              if (closed) return;
              try {
                controller.enqueue(
                  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
                );
              } catch {
                cleanup();
              }
            };

            streamEntry = {
              ownerPrincipalId,
              ...(req.grant ? { grant: req.grant } : {}),
              writeEvent,
            };
            openStreams.add(streamEntry);

            writeEvent("ready", {
              backend: backend.kind,
              ...(sessionId ? { sessionId } : {}),
              ...(clientId ? { clientId } : {}),
              at: new Date(now()).toISOString(),
            });

            unsub = backend.subscribe(
              ownerPrincipalId,
              sessionId,
              (ev) => writeEvent(ev.event, ev.data as Record<string, unknown>),
              req.signal,
              clientId,
            );

            keepalive = setInterval(() => {
              if (closed) return;
              try {
                controller.enqueue(pingBytes);
              } catch {
                cleanup();
              }
            }, streamKeepaliveMs);
            keepalive.unref?.();

            req.signal.addEventListener("abort", cleanup, { once: true });
          },
          cancel() {
            cleanupStream?.();
          },
        });

        return {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
          body: stream,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    // 2b. Bounded UI live view-context push route (paired with SSE stream clientId)
    t.route(
      "POST",
      "/ui/context",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const rawBody = req.body;
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          throw new ThermiteError("VALIDATION_ERROR", "Request body must be a JSON object.");
        }
        if (Buffer.byteLength(JSON.stringify(rawBody), "utf8") > MAX_UI_CALLBACK_BYTES) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `UI context payload exceeds ${MAX_UI_CALLBACK_BYTES} bytes.`,
          );
        }
        const body = rawBody as {
          clientId?: unknown;
          view?: unknown;
          visibleSummary?: unknown;
        };
        const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
        if (!clientId || clientId.length > 128) {
          throw new ThermiteError("VALIDATION_ERROR", "Valid clientId (1..128 chars) is required.");
        }
        if (!body.view || typeof body.view !== "object" || Array.isArray(body.view)) {
          throw new ThermiteError("VALIDATION_ERROR", "view object is required.");
        }
        const visibleSummary =
          typeof body.visibleSummary === "string" ? body.visibleSummary.slice(0, 4500) : undefined;
        ensureDoorBridge()?.setClientContext(ownerPrincipalId, clientId, {
          view: body.view as Record<string, unknown>,
          ...(visibleSummary !== undefined ? { visibleSummary } : {}),
        });
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: { ok: true },
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    // 2c. Bounded UI navigation command ACK route (single-use commandId + owner match)
    t.route(
      "POST",
      "/ui/command-result",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const rawBody = req.body;
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          throw new ThermiteError("VALIDATION_ERROR", "Request body must be a JSON object.");
        }
        if (Buffer.byteLength(JSON.stringify(rawBody), "utf8") > MAX_UI_CALLBACK_BYTES) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `UI command result exceeds ${MAX_UI_CALLBACK_BYTES} bytes.`,
          );
        }
        const body = rawBody as {
          commandId?: unknown;
          clientId?: unknown;
          ok?: unknown;
          error?: unknown;
          view?: unknown;
          visibleSummary?: unknown;
        };
        const commandId = typeof body.commandId === "string" ? body.commandId.trim() : "";
        if (!commandId || commandId.length > 128) {
          throw new ThermiteError("VALIDATION_ERROR", "Valid commandId is required.");
        }
        if (typeof body.ok !== "boolean") {
          throw new ThermiteError("VALIDATION_ERROR", "ok boolean is required.");
        }
        const clientId =
          typeof body.clientId === "string" && body.clientId.trim()
            ? body.clientId.trim().slice(0, 128)
            : undefined;
        const error =
          typeof body.error === "string" && body.error.trim()
            ? body.error.trim().slice(0, 1000)
            : undefined;
        const view =
          body.view && typeof body.view === "object" && !Array.isArray(body.view)
            ? (body.view as Record<string, unknown>)
            : undefined;
        const visibleSummary =
          typeof body.visibleSummary === "string" ? body.visibleSummary.slice(0, 4500) : undefined;
        const bridge = ensureDoorBridge();
        if (!bridge) {
          throw new ThermiteError("NOT_FOUND", `Pending UI command "${commandId}" not found.`);
        }
        bridge.resolveUiCommandResult(ownerPrincipalId, {
          commandId,
          ...(clientId ? { clientId } : {}),
          ok: body.ok,
          ...(error ? { error } : {}),
          ...(view ? { view } : {}),
          ...(visibleSummary !== undefined ? { visibleSummary } : {}),
        });
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: { ok: true },
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    const SAFE_INLINE_LIBRARY_MIMES = new Set([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "text/plain",
      "application/pdf",
    ]);
    const hasAsciiControlChars = (value: string): boolean => {
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
      }
      return false;
    };
    const sanitizeDispositionFilename = (raw: string): string => {
      let out = "";
      for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f || code === 0x22 || code === 0x5c) continue;
        out += raw[i] ?? "";
      }
      return out.trim() || "download";
    };

    // 3. Bounded Library binary upload route
    t.route(
      "POST",
      "/library/upload",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
          name?: unknown;
          contentType?: unknown;
          contentBase64?: unknown;
          text?: unknown;
        };
        const rawName = typeof body.name === "string" ? body.name : "";
        if (hasAsciiControlChars(rawName)) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "File name must not contain control characters.",
          );
        }
        const name = rawName.trim();
        if (!name || name.length > 255 || name.includes("/") || name.includes("\\")) {
          throw new ThermiteError("VALIDATION_ERROR", "Valid file name is required.");
        }
        if (typeof body.contentType === "string" && hasAsciiControlChars(body.contentType)) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Content-Type must not contain control characters.",
          );
        }
        const rawContentType =
          typeof body.contentType === "string" && body.contentType.trim()
            ? body.contentType.trim()
            : typeof body.text === "string"
              ? "text/plain; charset=utf-8"
              : "application/octet-stream";
        if (hasAsciiControlChars(rawContentType)) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Content-Type must not contain control characters.",
          );
        }
        const baseContentType = (rawContentType.split(";")[0] ?? "").trim().toLowerCase();
        const contentType =
          baseContentType === "image/jpg"
            ? "image/jpeg"
            : baseContentType.startsWith("image/")
              ? baseContentType
              : rawContentType;

        let data: Uint8Array;
        if (typeof body.contentBase64 === "string") {
          data = new Uint8Array(Buffer.from(body.contentBase64, "base64"));
        } else if (typeof body.text === "string") {
          data = new TextEncoder().encode(body.text);
        } else {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Library upload requires either contentBase64 or text.",
          );
        }
        if (data.byteLength > MAX_UPLOAD_BYTES) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Library upload exceeds ${MAX_UPLOAD_BYTES} bytes.`,
          );
        }
        const item = await backend.uploadLibrary(ownerPrincipalId, { name, contentType, data });
        return {
          status: 201,
          headers: { "cache-control": "no-store" },
          body: { item },
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    // 4. Bounded Library file download route
    t.route(
      "GET",
      "/library/:id",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = req.params?.id?.trim() ?? "";
        if (!id) throw new ThermiteError("VALIDATION_ERROR", "Library file id is required.");
        const file = await backend.getLibraryFile(ownerPrincipalId, id);
        const baseType = (file.type.split(";")[0] ?? "").trim().toLowerCase();
        const isSafeInline = SAFE_INLINE_LIBRARY_MIMES.has(baseType);
        const isHtml = baseType === "text/html" || baseType === "application/xhtml+xml";
        const servedType = isSafeInline
          ? baseType === "text/plain"
            ? "text/plain; charset=utf-8"
            : baseType
          : isHtml
            ? "text/plain; charset=utf-8"
            : "application/octet-stream";
        const disposition = isSafeInline ? "inline" : "attachment";
        const safeFilename = sanitizeDispositionFilename(file.name);
        return {
          status: 200,
          headers: {
            "content-type": servedType,
            "content-disposition": `${disposition}; filename="${safeFilename}"`,
            "content-security-policy": "default-src 'none'; sandbox",
            etag: `"${file.sha256}"`,
            "cache-control": "private, max-age=60",
            "x-content-type-options": "nosniff",
          },
          body: file.data,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    const parsePageIdParam = (raw: string | undefined): string => {
      const id = (raw ?? "").trim();
      if (!id || !PAGE_ID_RE.test(id)) {
        throw new ThermiteError("VALIDATION_ERROR", "Valid page id is required.");
      }
      return id;
    };

    const parsePageVersionNum = (raw: unknown, field = "version"): number => {
      const n = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 100_000) {
        throw new ThermiteError("VALIDATION_ERROR", `Valid positive integer ${field} is required.`);
      }
      return n;
    };

    // 5. Bounded owner-scoped Thermy Pages routes (Markdown + sandboxed HTML, zero wildcard /fx/*)
    t.route(
      "GET",
      "/pages/:id",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const rawVer = req.query.version?.trim();
        const version = rawVer ? parsePageVersionNum(rawVer, "version") : undefined;
        const page = await backend.getPage(
          ownerPrincipalId,
          id,
          version !== undefined ? { version } : undefined,
        );
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: { page },
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    t.route(
      "GET",
      "/pages/:id/versions/:n/shell",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const n = parsePageVersionNum(req.params?.n, "n");
        const asset = await backend.getPageHtmlAsset(ownerPrincipalId, id, n, "shell");
        return {
          status: asset.status,
          headers: { ...asset.headers },
          body: asset.body,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    t.route(
      "GET",
      "/pages/:id/versions/:n/frame",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const n = parsePageVersionNum(req.params?.n, "n");
        const asset = await backend.getPageHtmlAsset(ownerPrincipalId, id, n, "frame");
        return {
          status: asset.status,
          headers: { ...asset.headers },
          body: asset.body,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    t.route(
      "GET",
      "/pages/:id/data",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const n = parsePageVersionNum(req.query.n, "n");
        const snapshot = await backend.getPageData(ownerPrincipalId, id, n);
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: snapshot,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    t.route(
      "POST",
      "/pages/:id/allow",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as { n?: unknown };
        const n = parsePageVersionNum(body.n, "n");
        const out = await backend.allowPageData(ownerPrincipalId, id, n);
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: out,
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    t.route(
      "POST",
      "/pages/:id/tick",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
          n?: unknown;
          line?: unknown;
          done?: unknown;
        };
        const n = parsePageVersionNum(body.n, "n");
        const line = typeof body.line === "number" ? body.line : Number(body.line);
        if (!Number.isInteger(line) || line < 0 || line > 100_000) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Valid non-negative integer line is required.",
          );
        }
        if (typeof body.done !== "boolean") {
          throw new ThermiteError("VALIDATION_ERROR", "done boolean is required.");
        }
        const out = await backend.tickPageTask(ownerPrincipalId, id, { n, line, done: body.done });
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: out,
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    t.route(
      "POST",
      "/pages/:id/restore",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as { n?: unknown };
        const n = parsePageVersionNum(body.n, "n");
        const out = await backend.restorePageVersion(ownerPrincipalId, id, n);
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: out,
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    t.route(
      "POST",
      "/pages/:id/saved",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = parsePageIdParam(req.params?.id);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
          op?: unknown;
          key?: unknown;
          value?: unknown;
        };
        const op = body.op;
        if (op !== "get" && op !== "set" && op !== "del" && op !== "list") {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Valid saved op (get|set|del|list) is required.",
          );
        }
        if (typeof body.key !== "string") {
          throw new ThermiteError("VALIDATION_ERROR", "key string is required.");
        }
        const out = await backend.savedPageOp(ownerPrincipalId, id, {
          op,
          key: body.key,
          ...(typeof body.value === "string" ? { value: body.value } : {}),
        });
        return {
          status: 200,
          headers: { "cache-control": "no-store" },
          body: out,
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    t.route(
      "POST",
      "/pages/:id/say",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
          text?: unknown;
        };
        const id = parsePageIdParam(req.params?.id);
        const text = typeof body.text === "string" ? body.text : "";
        if (!text.trim() || text.length > 4000 || text.trimStart().startsWith("/")) {
          throw new ThermiteError("VALIDATION_ERROR", "A page cannot send that message.");
        }
        return withOwnerContext(ownerPrincipalId, async () => {
          await ensureBackendConfigSynced(ownerPrincipalId);
          const out = await backend.sayFromPage(ownerPrincipalId, id, text, req.grant);
          return {
            status: 200,
            headers: { "cache-control": "no-store" },
            body: out,
          };
        });
      },
      { auth: { capability: "thermy:chat" } },
    );

    // Register all 26 explicit thermy.* actions (ZERO wildcard proxies!)
    t.registerActions([
      definePluginAction(THERMY_PLUGIN_ACTIONS.status, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        await refreshOfflineMode();
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const [bStatus, resolved, perms, overlays] = await Promise.all([
            backend.status(owner),
            resolveEffectiveProviderConfig(owner),
            backend.getPermissions(owner),
            loadInboxOverlays(owner),
          ]);
          const inboxItems = buildInboxItemsFromState(opts.getState?.(), overlays, undefined, {
            grant: ctx.grant,
            principalId: ctx.actor.principalId,
            nowMs: now(),
          });
          const unreadInboxCount = inboxItems.filter(
            (i) => i.status === "open" && i.unread && !i.archived,
          ).length;
          const pendingAsksCount = perms.asks.filter((a) => a.state === "open").length;

          const ready = resolved.hasEnabledProviders === false ? false : bStatus.ready;
          const degradedReason =
            resolved.hasEnabledProviders === false
              ? resolved.degradedReason
              : bStatus.degradedReason;
          const providerId = resolved.config.providerId;
          const model = resolved.config.model;

          if (ready && providerId) {
            await ensureBackendConfigSynced(owner).catch((err) => {
              t.log(
                `thermy lazy syncConfig warning: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          }

          return {
            enabled: true,
            backend: bStatus.backend,
            ready,
            ...(degradedReason ? { degradedReason } : {}),
            ...(model ? { model } : {}),
            ...(providerId ? { providerId } : {}),
            ...(resolved.config.effort ? { effort: resolved.config.effort } : {}),
            permissionMode: perms.mode,
            pendingAsksCount,
            unreadInboxCount,
            ...(bStatus.activeSessionId ? { activeSessionId: bStatus.activeSessionId } : {}),
            ...(bStatus.commands?.length ? { commands: [...bStatus.commands] } : {}),
          };
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.briefing_get, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const [perms, overlays, briefings, campaignNames] = await Promise.all([
          backend.getPermissions(owner),
          loadInboxOverlays(owner),
          inboxBriefingController.loadBriefingsForCaller(owner),
          getCampaignNamesCached(),
        ]);
        const inboxItems = buildInboxItemsFromState(opts.getState?.(), overlays, campaignNames, {
          grant: ctx.grant,
          principalId: ctx.actor.principalId,
          nowMs: now(),
          ownBriefings: briefings.own,
          ownerFallbackBriefings: briefings.ownerFallback,
        });
        const unreadInboxCount = inboxItems.filter(
          (i) => i.status === "open" && i.unread && !i.archived,
        ).length;
        const pendingAsksCount = perms.asks.filter((a) => a.state === "open").length;
        return homeBriefingController.getBriefing({
          ownerPrincipalId: owner,
          grant: ctx.grant,
          unreadInboxCount,
          pendingAsksCount,
          inboxBriefings: briefings.ownerFallback,
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.briefing_refresh, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        if (ctx.grant.scope) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Scoped tokens cannot trigger lab-wide Morning Desk summary refresh.",
          );
        }
        return withOwnerContext("owner", () =>
          homeBriefingController.refreshManual({ force: input.force === true }),
        );
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.sessions_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const state = opts.getState?.();
        const canonicalQueryScopeId =
          input.scopeKind === "campaign" && input.scopeId?.trim().startsWith("run:")
            ? (state?.runs[input.scopeId.trim().slice(4)]?.campaignId ?? input.scopeId.trim())
            : input.scopeId;
        const [res, owners, campaignNames] = await Promise.all([
          backend.listSessions(owner, {
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.before !== undefined ? { before: input.before } : {}),
            ...(input.scopeKind !== undefined ? { scopeKind: input.scopeKind } : {}),
            ...(canonicalQueryScopeId !== undefined ? { scopeId: canonicalQueryScopeId } : {}),
            ...(input.includeSuperseded !== undefined
              ? { includeSuperseded: input.includeSuperseded }
              : {}),
          }),
          loadSessionOwnersForOwner(owner),
          getCampaignNamesCached(),
        ]);
        const sessions = res.sessions
          .filter((s) => {
            const row = owners.get(s.id);
            if (row && row.owner_principal_id !== owner) return false;
            const scopeKind = row?.scope_kind ?? s.scopeKind ?? "general";
            const scopeId = row?.scope_id ?? s.scopeId ?? "";
            if (!input.includeSuperseded && row?.superseded_at) return false;
            if (input.scopeKind && scopeKind !== input.scopeKind) return false;
            if (canonicalQueryScopeId !== undefined && scopeId !== canonicalQueryScopeId) {
              return false;
            }
            return true;
          })
          .map((s) => {
            const row = owners.get(s.id);
            const scopeKind = row?.scope_kind ?? s.scopeKind ?? "general";
            const scopeId = row?.scope_id || s.scopeId || "";
            const runId = row?.run_id || s.runId || undefined;
            const compactedFrom = row?.compacted_from || s.compactedFrom || undefined;
            const campaignName =
              s.campaignName ||
              (scopeKind === "campaign" && scopeId
                ? (campaignNames?.get(scopeId) ??
                  (runId
                    ? resolveRunCampaignName(state?.runs[runId], scopeId, campaignNames)
                    : undefined))
                : undefined);
            return {
              ...s,
              ...(row?.title && s.title === "Conversation" ? { title: row.title } : {}),
              ...(row?.inbox_item_id && !s.inboxItemId ? { inboxItemId: row.inbox_item_id } : {}),
              scopeKind,
              ...(scopeId ? { scopeId } : {}),
              ...(campaignName ? { campaignName } : {}),
              ...(runId ? { runId } : {}),
              ...(compactedFrom ? { compactedFrom } : {}),
            };
          });
        return { sessions, next: res.next };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.session_get, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const [ownerRow, session, campaignNames] = await Promise.all([
          assertSessionAccess(owner, input.sessionId),
          backend.getSession(owner, input.sessionId, {
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.beforeTurnId !== undefined ? { beforeTurnId: input.beforeTurnId } : {}),
          }),
          getCampaignNamesCached(),
        ]);
        const state = opts.getState?.();
        const scopeKind = ownerRow?.scope_kind ?? session.scopeKind ?? "general";
        const scopeId = ownerRow?.scope_id || session.scopeId || "";
        const runId = ownerRow?.run_id || session.runId || undefined;
        const compactedFrom = ownerRow?.compacted_from || session.compactedFrom || undefined;
        const campaignName =
          session.campaignName ||
          (scopeKind === "campaign" && scopeId
            ? (campaignNames?.get(scopeId) ??
              (runId
                ? resolveRunCampaignName(state?.runs[runId], scopeId, campaignNames)
                : undefined))
            : undefined);
        return {
          session: {
            id: session.id,
            title:
              ownerRow?.title && session.title === "Conversation" ? ownerRow.title : session.title,
            updatedAt: session.updatedAt,
            current: session.current,
            ...(session.inboxItemId || ownerRow?.inbox_item_id
              ? { inboxItemId: session.inboxItemId ?? ownerRow?.inbox_item_id ?? undefined }
              : {}),
            scopeKind,
            ...(scopeId ? { scopeId } : {}),
            ...(campaignName ? { campaignName } : {}),
            ...(runId ? { runId } : {}),
            ...(compactedFrom ? { compactedFrom } : {}),
            turns: session.turns.map((turn) => ({
              id: turn.id,
              ...(turn.userText !== undefined ? { userText: turn.userText } : {}),
              ...(turn.files ? { files: [...turn.files] } : {}),
              ...(turn.steps ? { steps: turn.steps.map((s) => ({ ...s })) } : {}),
              ...(turn.parts ? { parts: turn.parts.map((p) => ({ ...p })) } : {}),
              ...(turn.reply !== undefined ? { reply: turn.reply } : {}),
              done: turn.done,
              ...(turn.error !== undefined ? { error: turn.error } : {}),
              ...(turn.createdAt !== undefined ? { createdAt: turn.createdAt } : {}),
            })),
            ...(session.hasMore !== undefined ? { hasMore: session.hasMore } : {}),
          },
        };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.send, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        await refreshOfflineMode();
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const prevOwnerRow = input.sessionId
            ? await assertSessionAccess(owner, input.sessionId)
            : null;
          await ensureBackendConfigSynced(owner);
          const scope = resolveCanonicalScope({
            ...(input.scopeKind !== undefined ? { scopeKind: input.scopeKind } : {}),
            ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            ...(input.routeContext !== undefined ? { routeContext: input.routeContext } : {}),
            prevOwnerRow,
          });
          const clientId = input.clientId ?? input.routeContext?.clientId;
          const res = await backend.send({
            ownerPrincipalId: owner,
            callerGrant: ctx.grant,
            text: input.text,
            ...(input.shown !== undefined ? { shown: input.shown } : {}),
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            scopeKind: scope.scopeKind,
            ...(scope.scopeId ? { scopeId: scope.scopeId } : {}),
            ...(scope.runId ? { runId: scope.runId } : {}),
            ...(clientId ? { clientId } : {}),
            ...(input.files !== undefined ? { files: input.files } : {}),
            ...(input.routeContext !== undefined ? { routeContext: input.routeContext } : {}),
          });

          const bridge = ensureDoorBridge();
          if (bridge) {
            if (clientId) {
              bridge.bindTurnClient(
                { sessionId: res.sessionId, messageId: res.messageId },
                owner,
                clientId,
              );
            }
            if (input.routeContext) {
              bridge.setScreenContext(
                { sessionId: res.sessionId, messageId: res.messageId },
                { ...input.routeContext, ...(clientId ? { clientId } : {}) },
              );
            }
          }

          if (backend.kind === "stub") {
            if (input.sessionId && input.sessionId !== res.sessionId && !res.movedFromSessionId) {
              await sql`
                DELETE FROM session_owners
                WHERE session_id = ${input.sessionId} AND owner_principal_id = ${owner}
              `;
            }
            if (res.movedFromSessionId && res.movedFromSessionId !== res.sessionId) {
              await sessionStoreAdapter.supersedeSession(res.movedFromSessionId, owner);
            }
            const isStubCompaction = /^\s*\/compact(?:\s|$)/i.test(input.text);
            const title =
              prevOwnerRow?.title && !isPlaceholderThermyTitle(prevOwnerRow.title)
                ? prevOwnerRow.title
                : scope.scopeKind === "campaign" && input.routeContext?.campaignName
                  ? input.routeContext.campaignName
                  : scope.scopeKind === "page" && input.routeContext?.label
                    ? input.routeContext.label.split(" · ")[0]?.trim() || input.routeContext.label
                    : (input.shown ?? input.text).slice(0, 64);
            await upsertSessionOwnerRow({
              sessionId: res.sessionId,
              ownerPrincipalId: owner,
              title,
              inboxItemId:
                prevOwnerRow?.inbox_item_id ?? (scope.scopeKind === "inbox" ? scope.scopeId : null),
              scopeKind: scope.scopeKind,
              scopeId: scope.scopeId,
              runId: scope.runId ?? prevOwnerRow?.run_id ?? null,
              compactedFrom: isStubCompaction ? (res.movedFromSessionId ?? null) : null,
              supersedeExistingActive: scope.scopeKind !== "general",
            });
            if (!res.handled) {
              await sessionStoreAdapter.recordTurnStats(
                res.sessionId,
                Buffer.byteLength(input.text, "utf8"),
              );
            }
          }
          return res;
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.stop, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        if (input.sessionId) {
          await assertSessionAccess(owner, input.sessionId);
        }
        return backend.stop(owner, input.sessionId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.new_session, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          await ensureBackendConfigSynced(owner);
          const scope = resolveCanonicalScope({
            ...(input.scopeKind !== undefined ? { scopeKind: input.scopeKind } : {}),
            ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.inboxItemId !== undefined ? { inboxItemId: input.inboxItemId } : {}),
          });
          const res = await backend.newSession(owner, {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.inboxItemId !== undefined ? { inboxItemId: input.inboxItemId } : {}),
            scopeKind: scope.scopeKind,
            ...(scope.scopeId ? { scopeId: scope.scopeId } : {}),
            ...(scope.runId ? { runId: scope.runId } : {}),
            ...(input.handoff !== undefined ? { handoff: input.handoff } : {}),
          });
          if (backend.kind === "stub") {
            await upsertSessionOwnerRow({
              sessionId: res.sessionId,
              ownerPrincipalId: owner,
              title: res.title,
              inboxItemId:
                input.inboxItemId ?? (scope.scopeKind === "inbox" ? scope.scopeId : null),
              scopeKind: scope.scopeKind,
              scopeId: scope.scopeId,
              runId: scope.runId ?? null,
              handoff: input.handoff?.trim() || null,
              supersedeExistingActive: scope.scopeKind !== "general",
            });
          }
          return res;
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_get, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const snap = await backend.getPermissions(owner);
        return {
          mode: snap.mode,
          ...(snap.reviewerProvider ? { reviewerProvider: snap.reviewerProvider } : {}),
          ...(snap.reviewerModel ? { reviewerModel: snap.reviewerModel } : {}),
          ...(snap.reviewerEffort ? { reviewerEffort: snap.reviewerEffort } : {}),
          asks: [...snap.asks],
          rules: [...snap.rules],
        };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_resolve, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, () =>
          backend.resolvePermission({
            ownerPrincipalId: owner,
            callerGrant: ctx.grant,
            askId: input.askId,
            answer: input.answer,
            ...(input.note !== undefined ? { note: input.note } : {}),
          }),
        );
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_set_mode, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const updated = await backend.setPermissionMode({
            ownerPrincipalId: owner,
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.reviewerProvider !== undefined
              ? { reviewerProvider: input.reviewerProvider }
              : {}),
            ...(input.reviewerModel !== undefined ? { reviewerModel: input.reviewerModel } : {}),
            ...(input.reviewerEffort !== undefined ? { reviewerEffort: input.reviewerEffort } : {}),
          });
          await sql`
            INSERT INTO config (owner_principal_id, permission_mode, reviewer_provider, reviewer_model, reviewer_effort, updated_at)
            VALUES (${owner}, ${updated.mode}, ${updated.reviewerProvider ?? null}, ${updated.reviewerModel ?? null}, ${updated.reviewerEffort ?? null}, NOW())
            ON CONFLICT (owner_principal_id) DO UPDATE SET
              permission_mode = EXCLUDED.permission_mode,
              reviewer_provider = EXCLUDED.reviewer_provider,
              reviewer_model = EXCLUDED.reviewer_model,
              reviewer_effort = EXCLUDED.reviewer_effort,
              updated_at = NOW()
          `;
          return updated;
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_rule_delete, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.deletePermissionRule(owner, input.ruleId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.config_get, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const row = await loadConfigRow(owner);
        const cfg: ThermyConfig = !row
          ? {
              effort: "medium",
              instructions: "",
              dailySpendCapUsd: null,
              soulOverride: null,
              idleCompactMinutes: DEFAULT_IDLE_COMPACT_MINUTES,
              idleCompactTokens: DEFAULT_IDLE_COMPACT_TOKENS,
              compactProvider: null,
              compactModel: null,
              autoBriefInbox: true,
              autoBriefHome: true,
              autoBriefEffort: "low",
              autoBriefKinds: [],
            }
          : {
              ...(row.provider_id ? { providerId: row.provider_id } : {}),
              ...(row.model ? { model: row.model } : {}),
              effort: row.effort,
              instructions: row.instructions,
              dailySpendCapUsd: row.daily_spend_cap_usd,
              soulOverride: row.soul_override ?? null,
              idleCompactMinutes: row.idle_compact_minutes ?? DEFAULT_IDLE_COMPACT_MINUTES,
              idleCompactTokens: row.idle_compact_tokens ?? DEFAULT_IDLE_COMPACT_TOKENS,
              compactProvider: row.compact_provider_id ?? null,
              compactModel: row.compact_model ?? null,
              autoBriefInbox: row.auto_brief_inbox ?? true,
              autoBriefHome: row.auto_brief_home ?? true,
              autoBriefEffort: parseAutoBriefEffort(row.auto_brief_effort),
              autoBriefKinds: parseAutoBriefKinds(row.auto_brief_kinds),
            };
        return buildConfigOutput(cfg);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.config_update, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const existing = await loadConfigRow(owner);
          const nextSoulOverride =
            input.soulOverride !== undefined
              ? input.soulOverride?.trim()
                ? input.soulOverride.trim()
                : null
              : (existing?.soul_override ?? null);
          const nextCompactProvider =
            input.compactProvider !== undefined
              ? input.compactProvider?.trim()
                ? input.compactProvider.trim()
                : null
              : (existing?.compact_provider_id ?? null);
          let nextCompactModel =
            input.compactModel !== undefined
              ? input.compactModel?.trim()
                ? input.compactModel.trim()
                : null
              : (existing?.compact_model ?? null);

          if (nextCompactProvider && !nextCompactModel && opts.providerStore) {
            const compactProv = await opts.providerStore
              .getProvider(nextCompactProvider)
              .catch(() => null);
            const fallbackModel = compactProv?.enabled
              ? readProviderDefaultModel(compactProv)
              : undefined;
            if (fallbackModel) {
              nextCompactModel = fallbackModel.slice(0, 200);
            } else {
              throw new ThermiteError(
                "VALIDATION_ERROR",
                `compactModel is required when compactProvider "${nextCompactProvider}" has no enabled default model.`,
              );
            }
          }

          const draft: ThermyConfig = {
            ...(input.providerId !== undefined
              ? { providerId: input.providerId }
              : existing?.provider_id
                ? { providerId: existing.provider_id }
                : {}),
            ...(input.model !== undefined
              ? { model: input.model }
              : existing?.model
                ? { model: existing.model }
                : {}),
            effort: input.effort ?? existing?.effort ?? "medium",
            instructions: input.instructions ?? existing?.instructions ?? "",
            dailySpendCapUsd:
              input.dailySpendCapUsd !== undefined
                ? input.dailySpendCapUsd
                : (existing?.daily_spend_cap_usd ?? null),
            soulOverride: nextSoulOverride,
            idleCompactMinutes:
              input.idleCompactMinutes ??
              existing?.idle_compact_minutes ??
              DEFAULT_IDLE_COMPACT_MINUTES,
            idleCompactTokens:
              input.idleCompactTokens ??
              existing?.idle_compact_tokens ??
              DEFAULT_IDLE_COMPACT_TOKENS,
            compactProvider: nextCompactProvider,
            compactModel: nextCompactModel,
            autoBriefInbox:
              input.autoBriefInbox !== undefined
                ? input.autoBriefInbox
                : (existing?.auto_brief_inbox ?? true),
            autoBriefHome:
              input.autoBriefHome !== undefined
                ? input.autoBriefHome
                : (existing?.auto_brief_home ?? true),
            autoBriefEffort:
              input.autoBriefEffort !== undefined
                ? input.autoBriefEffort
                : parseAutoBriefEffort(existing?.auto_brief_effort),
            autoBriefKinds:
              input.autoBriefKinds !== undefined
                ? [...new Set(input.autoBriefKinds.map((k) => k.trim()).filter(Boolean))]
                : parseAutoBriefKinds(existing?.auto_brief_kinds),
          };
          lastSyncedConfigSig.delete(owner);
          const resolved = await resolveEffectiveProviderConfig(owner, draft);
          const next = resolved.config;
          const autoBriefKindsJson = JSON.stringify(next.autoBriefKinds ?? []);
          await sql`
            INSERT INTO config (
              owner_principal_id, provider_id, model, effort, instructions, daily_spend_cap_usd,
              soul_override, idle_compact_minutes, idle_compact_tokens,
              compact_provider_id, compact_model,
              auto_brief_inbox, auto_brief_home, auto_brief_effort, auto_brief_kinds, updated_at
            )
            VALUES (
              ${owner}, ${next.providerId ?? null}, ${next.model ?? null},
              ${next.effort ?? "medium"}, ${next.instructions ?? ""}, ${next.dailySpendCapUsd ?? null},
              ${next.soulOverride ?? null},
              ${next.idleCompactMinutes ?? DEFAULT_IDLE_COMPACT_MINUTES},
              ${next.idleCompactTokens ?? DEFAULT_IDLE_COMPACT_TOKENS},
              ${next.compactProvider ?? null}, ${next.compactModel ?? null},
              ${next.autoBriefInbox ?? true}, ${next.autoBriefHome ?? true},
              ${next.autoBriefEffort ?? "low"}, ${autoBriefKindsJson}::jsonb, NOW()
            )
            ON CONFLICT (owner_principal_id) DO UPDATE SET
              provider_id = EXCLUDED.provider_id,
              model = EXCLUDED.model,
              effort = EXCLUDED.effort,
              instructions = EXCLUDED.instructions,
              daily_spend_cap_usd = EXCLUDED.daily_spend_cap_usd,
              soul_override = EXCLUDED.soul_override,
              idle_compact_minutes = EXCLUDED.idle_compact_minutes,
              idle_compact_tokens = EXCLUDED.idle_compact_tokens,
              compact_provider_id = EXCLUDED.compact_provider_id,
              compact_model = EXCLUDED.compact_model,
              auto_brief_inbox = EXCLUDED.auto_brief_inbox,
              auto_brief_home = EXCLUDED.auto_brief_home,
              auto_brief_effort = EXCLUDED.auto_brief_effort,
              auto_brief_kinds = EXCLUDED.auto_brief_kinds,
              updated_at = NOW()
          `;
          inboxBriefingController.resetCircuit();
          homeBriefingController.resetCircuit();
          await ensureBackendConfigSynced(owner, next);
          return buildConfigOutput(next);
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        return readInboxListForCaller(input, {
          grant: ctx.grant,
          principalId: ctx.actor.principalId,
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_get, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        return readInboxItemForCaller(input.itemId, {
          grant: ctx.grant,
          principalId: ctx.actor.principalId,
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_briefing_refresh, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const state = opts.getState?.();
        const need = state?.needs[input.itemId];
        if (!need) {
          if (ctx.grant.scope) {
            throw new ThermiteError("FORBIDDEN", "Policy scope denied for inbox item.");
          }
          throw new ThermiteError("NOT_FOUND", `Inbox item "${input.itemId}" not found.`);
        }
        const run = state?.runs[need.runId];
        if (ctx.grant.scope) {
          const scopeDecision = evaluatePolicy(
            ctx.grant,
            {
              principalId: ctx.actor.principalId,
              capability: "runs:read",
              runId: need.runId,
              ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
            },
            now(),
          );
          if (!scopeDecision.ok) {
            throw new ThermiteError("FORBIDDEN", scopeDecision.reason);
          }
        }
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, () =>
          inboxBriefingController.refreshItemBriefing({
            ownerPrincipalId: owner,
            itemId: input.itemId,
            force: input.force === true,
            ...(owner !== "owner" || ctx.grant.scope ? { callerGrant: ctx.grant } : {}),
          }),
        );
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_update, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const overlays = await loadInboxOverlays(owner);
        for (const itemId of input.ids) {
          const prev = overlays.get(itemId);
          const unread = input.unread ?? prev?.unread ?? true;
          const starred = input.starred ?? prev?.starred ?? false;
          const archived = input.archived ?? prev?.archived ?? false;
          await sql`
            INSERT INTO inbox_state (item_id, owner_principal_id, unread, starred, archived, session_id, updated_at)
            VALUES (${itemId}, ${owner}, ${unread}, ${starred}, ${archived}, ${prev?.session_id ?? null}, NOW())
            ON CONFLICT (owner_principal_id, item_id) DO UPDATE SET
              unread = EXCLUDED.unread,
              starred = EXCLUDED.starred,
              archived = EXCLUDED.archived,
              updated_at = NOW()
          `;
        }
        return { updated: input.ids.length, ids: [...input.ids] };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_reply, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const state = opts.getState?.();
        const need = state?.needs[input.itemId];
        if (need && ctx.grant.scope) {
          const run = state?.runs[need.runId];
          const scopeDecision = evaluatePolicy(
            ctx.grant,
            {
              principalId: ctx.actor.principalId,
              capability: "runs:read",
              runId: need.runId,
              ...(run?.campaignId ? { campaignId: run.campaignId } : {}),
            },
            now(),
          );
          if (!scopeDecision.ok) {
            throw new ThermiteError("FORBIDDEN", scopeDecision.reason);
          }
        }
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          // Cancel any queued/in-flight Turn-1 briefing BEFORE entering the item mutex to avoid
          // deadlock and prevent steer:true from joining a cancelling Turn 1.
          await inboxBriefingController.supersedeForReply(owner, input.itemId);
          return inboxBriefingController.withInboxItemLock(owner, input.itemId, async () => {
            await ensureBackendConfigSynced(owner);
            const [overlays, briefings, campaignNames] = await Promise.all([
              loadInboxOverlays(owner),
              inboxBriefingController.loadBriefingsForCaller(owner),
              getCampaignNamesCached(),
            ]);
            const prev = overlays.get(input.itemId);
            const { matchedItem, routeContext } = buildInboxRouteContext(
              input.itemId,
              opts.getState?.(),
              overlays,
              campaignNames,
              {
                grant: ctx.grant,
                principalId: ctx.actor.principalId,
                nowMs: now(),
                ownBriefings: briefings.own,
                ownerFallbackBriefings: briefings.ownerFallback,
              },
            );
            const sessionTitle = matchedItem
              ? `Inbox: ${matchedItem.kindLabel} · ${matchedItem.campaignName}`.slice(0, 80)
              : `Inbox: ${input.itemId}`;
            let sessionId = prev?.session_id ?? undefined;
            if (!sessionId) {
              const created = await backend.newSession(owner, {
                title: sessionTitle,
                inboxItemId: input.itemId,
                scopeKind: "inbox",
                scopeId: input.itemId,
                ...(routeContext.runId ? { runId: routeContext.runId } : {}),
              });
              sessionId = created.sessionId;
            }
            const sent = await backend.send({
              ownerPrincipalId: owner,
              callerGrant: ctx.grant,
              sessionId,
              scopeKind: "inbox",
              scopeId: input.itemId,
              ...(routeContext.runId ? { runId: routeContext.runId } : {}),
              text: input.text,
              shown: input.text,
              ...(input.files !== undefined ? { files: input.files } : {}),
              routeContext,
            });
            ensureDoorBridge()?.setScreenContext(
              { sessionId: sent.sessionId, messageId: sent.messageId },
              routeContext,
            );
            if (backend.kind === "stub") {
              if (sessionId && sessionId !== sent.sessionId && !sent.movedFromSessionId) {
                await sql`
                  DELETE FROM session_owners
                  WHERE session_id = ${sessionId} AND owner_principal_id = ${owner}
                `;
              }
              await upsertSessionOwnerRow({
                sessionId: sent.sessionId,
                ownerPrincipalId: owner,
                title: sessionTitle,
                inboxItemId: input.itemId,
                scopeKind: "inbox",
                scopeId: input.itemId,
                runId: routeContext.runId ?? null,
                compactedFrom: null,
                supersedeExistingActive: true,
              });
            }
            await sql`
              INSERT INTO inbox_state (item_id, owner_principal_id, unread, starred, archived, session_id, updated_at)
              VALUES (${input.itemId}, ${owner}, FALSE, ${prev?.starred ?? false}, ${prev?.archived ?? false}, ${sent.sessionId}, NOW())
              ON CONFLICT (owner_principal_id, item_id) DO UPDATE SET
                unread = FALSE,
                session_id = EXCLUDED.session_id,
                updated_at = NOW()
            `;
            return {
              itemId: input.itemId,
              sessionId: sent.sessionId,
              messageId: sent.messageId,
            };
          });
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.memories_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const memories = await backend.listMemories(owner, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
        return { memories };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.memories_add, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const memory = await backend.addMemory(owner, input.text);
        return { memory };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.memories_delete, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.deleteMemory(owner, input.memoryId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.library_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const items = await backend.listLibrary(owner, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
        return { items };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.library_delete, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.deleteLibrary(owner, input.itemId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.bot_plugins_list, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        await refreshOfflineMode();
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const plugins = await backend.listBotPlugins(owner);
        return { plugins };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.bot_plugins_set_enabled, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        await refreshOfflineMode();
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.setBotPluginEnabled(input.pluginId, input.enabled, owner);
      }),
    ]);

    const provided: ThermyProvidedApi = {
      manifest: THERMY_PLUGIN_MANIFEST,
      backend,
      doorBridge: ensureDoorBridge(),
      syncDoorTools: () => {
        ensureDoorBridge()?.notifyToolsChanged();
      },
      waitForBackgroundBriefings: async () => {
        await Promise.all([
          inboxBriefingController.waitForIdle(),
          homeBriefingController.waitForIdle(),
        ]);
      },
    };
    t.provide(provided);

    return async () => {
      try {
        unsubPluginActionsChanged?.();
      } catch {
        // Ignore unsubscribe errors during plugin teardown.
      }
      await inboxBriefingController.dispose().catch((err) => {
        t.log(`thermy inbox briefing dispose warning: ${String(err)}`);
      });
      await homeBriefingController.dispose().catch((err) => {
        t.log(`thermy home briefing dispose warning: ${String(err)}`);
      });
      await backend.close({ timeoutMs: 10_000 }).catch((err) => {
        t.log(`thermy close warning: ${err instanceof Error ? err.message : String(err)}`);
      });
    };
  };

  return { manifest: THERMY_PLUGIN_MANIFEST, setup };
}

export default createThermyPlugin;
