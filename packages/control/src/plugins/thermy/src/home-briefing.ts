import { createHash } from "node:crypto";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import type { ControlState, NeedKind, NeedState, RunState } from "@thermite/core/machine";
import type { EventReactorHandle, PluginApi, PluginSql } from "@thermite/core/plugin";
import { evaluatePolicy, type PolicyGrant } from "@thermite/core/policy";
import { z } from "zod";
import type {
  ThermyBackend,
  ThermyBriefingEffort,
  ThermyHomeBriefingSource,
  ThermyHomeBriefingStatus,
} from "./backend.ts";
import { THERMY_UNTRUSTED_DATA_NOTICE } from "./door-bridge.ts";
import { type InboxBriefingRow, redactBriefingError } from "./inbox-briefing.ts";

export const THERMY_HOME_BRIEFING_REACTOR_ID = "thermy:home-briefing" as const;

export const HOME_URGENT_DEBOUNCE_MS = 15_000;
export const HOME_URGENT_MIN_GAP_MS = 30_000;
export const HOME_ROUTINE_MIN_GAP_MS = 300_000;
export const HOME_STALE_REFRESH_MS = 15 * 60_000;
export const HOME_SNAPSHOT_MAX_BYTES = 12_288;
export const HOME_NARRATIVE_MAX_CHARS = 750;
export const HOME_BRIEFING_MAX_OUTPUT_TOKENS: Readonly<Record<ThermyBriefingEffort, number>> = {
  low: 4_096,
  default: 4_096,
  medium: 8_192,
  high: 16_384,
};
export const HOME_BRIEFING_TIMEOUT_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_HIGHLIGHT_TITLE_CHARS = 90;
const MAX_HEADLINE_WORDS = 12;
const MAX_HEADLINE_CHARS = 120;

/**
 * Resolves output-token headroom for Morning Desk synthesis.
 * Reasoning models count internal thinking tokens against `max_output_tokens` /
 * `max_completion_tokens` / `max_tokens`, so a flat 500-token cap exhausts reasoning
 * before emitting the JSON summary on non-Anthropic reasoning providers.
 */
export function resolveHomeBriefingMaxOutputTokens(effort?: ThermyBriefingEffort | string): number {
  switch (effort) {
    case "high":
      return HOME_BRIEFING_MAX_OUTPUT_TOKENS.high;
    case "medium":
      return HOME_BRIEFING_MAX_OUTPUT_TOKENS.medium;
    case "low":
      return HOME_BRIEFING_MAX_OUTPUT_TOKENS.low;
    default:
      return HOME_BRIEFING_MAX_OUTPUT_TOKENS.default;
  }
}

/**
 * Clamps the requested Morning Desk output limit against known model ceilings so
 * small-context or lower-output-limit models neither return HTTP 400 nor trip libfx's
 * `maxOutputTokens < contextWindow` guard.
 */
export function clampHomeBriefingMaxOutputTokens(
  requested: number,
  limits?: Readonly<{ contextWindow?: number | null; maxOutputTokens?: number | null }>,
): number {
  let limit = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : 4_096;
  if (
    typeof limits?.maxOutputTokens === "number" &&
    Number.isFinite(limits.maxOutputTokens) &&
    limits.maxOutputTokens >= 1
  ) {
    limit = Math.min(limit, Math.floor(limits.maxOutputTokens));
  }
  if (
    typeof limits?.contextWindow === "number" &&
    Number.isFinite(limits.contextWindow) &&
    limits.contextWindow >= 2
  ) {
    const cw = Math.floor(limits.contextWindow);
    const safeCap = Math.min(cw - 1, Math.max(1, Math.floor(cw / 2)));
    limit = Math.min(limit, safeCap);
  }
  return Math.max(1, limit);
}

export type HomeBriefingRow = {
  owner_principal_id: string;
  status: ThermyHomeBriefingStatus;
  state_fingerprint: string | null;
  headline: string | null;
  narrative: string | null;
  model: string | null;
  effort: string | null;
  duration_ms: number | null;
  error: string | null;
  updated_at: string | Date | null;
};

export type HomeBriefingHighlight = Readonly<{
  kind: "run" | "need" | "promotion" | "breaker" | "inbox";
  id: string;
  title: string;
  detail: string;
  href?: string;
}>;

export type HomeBriefingOutput = Readonly<{
  generatedAt: string;
  source: ThermyHomeBriefingSource;
  status: ThermyHomeBriefingStatus;
  headline: string;
  summary: string;
  narrative: string;
  updatedAt?: string;
  model?: string;
  effort?: string;
  error?: string;
  stale?: boolean;
  activeRunsCount: number;
  openNeedsCount: number;
  unreadInboxCount: number;
  pendingAsksCount: number;
  highlights: HomeBriefingHighlight[];
}>;

export type HomeBriefingConfigSlice = Readonly<{
  autoBriefHome: boolean;
  autoBriefEffort: ThermyBriefingEffort;
  model?: string;
}>;

export type HomeBriefingProviderCheck = Readonly<{
  hasEnabledProviders: boolean | null;
  authKind?: string;
  model?: string;
}>;

export type HomeBriefingTimingOverrides = Readonly<{
  urgentDebounceMs?: number;
  urgentMinGapMs?: number;
  routineMinGapMs?: number;
  staleRefreshMs?: number;
}>;

export type HomeBriefingControllerDeps = Readonly<{
  sql: PluginSql;
  backend: ThermyBackend;
  getState: () => ControlState | undefined;
  getCampaignNames: () => Promise<ReadonlyMap<string, string> | undefined>;
  getNeedKindLabel: (kind: NeedKind) => string;
  loadConfig: (ownerPrincipalId: string) => Promise<HomeBriefingConfigSlice>;
  resolveProviderCheck: (ownerPrincipalId: string) => Promise<HomeBriefingProviderCheck>;
  ensureBackendConfigSynced: (ownerPrincipalId: string) => Promise<unknown>;
  isOfflineMode: () => Promise<boolean>;
  isDailySpendCapReached: () => Promise<boolean>;
  loadOwnerInboxBriefings: () => Promise<ReadonlyMap<string, InboxBriefingRow>>;
  emitBriefingStreamEvent: (ev: { status: ThermyHomeBriefingStatus; updatedAt: string }) => void;
  now?: () => number;
  log?: (msg: string) => void;
  timings?: HomeBriefingTimingOverrides;
}>;

const HomeBriefingModelResponseSchema = z.object({
  headline: z.string().min(1),
  narrative: z.string().min(1),
});

function resolveCampaignLabel(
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

function isRunActive(run: RunState): boolean {
  return (
    !run.archivedAt &&
    (run.status === "running" ||
      run.status === "bootstrapping" ||
      run.status === "awaiting_confirmation" ||
      run.status === "paused")
  );
}

function isRunRecent24h(run: RunState, nowMs: number): boolean {
  if (run.archivedAt || isRunActive(run)) return false;
  const ts = Math.max(run.startedAt ?? 0, run.createdAt ?? 0, run.lastWorkerActivityAt ?? 0);
  return ts > 0 && nowMs - ts <= DAY_MS;
}

function isRunAuthorized(
  grant: PolicyGrant | undefined,
  principalId: string,
  runId: string,
  campaignId: string | undefined,
  nowMs: number,
): boolean {
  if (!grant?.scope) return true;
  return evaluatePolicy(
    grant,
    {
      principalId,
      capability: "runs:read",
      runId,
      ...(campaignId ? { campaignId } : {}),
    },
    nowMs,
  ).ok;
}

export function cleanHighlightTitle(raw: string, fallback: string): string {
  const oneLine = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\*\*|__|[*`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const base = oneLine || fallback;
  if (base.length <= MAX_HIGHLIGHT_TITLE_CHARS) return base;
  return `${base.slice(0, MAX_HIGHLIGHT_TITLE_CHARS - 1).trimEnd()}…`;
}

/**
 * Sanitizes Morning Desk prose so it contains strictly 1-2 short link-free paragraphs
 * allowing only bold (`**...**`) and inline code (`` `...` ``), with zero Markdown links,
 * bare URLs, HTML tags, headings, or duplicate bullet/numbered lists.
 */
export function sanitizeHomeBriefingProse(raw: string): string {
  const stripped = raw
    .replace(/\r\n/g, "\n")
    // Strip markdown links [text](url) -> text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Strip autolinks <https://...> or <mailto:...>
    .replace(/<(?:https?:\/\/|mailto:)[^>]+>/gi, "")
    // Strip HTML tags
    .replace(/<[^>]+>/g, "")
    // Strip bare URLs
    .replace(/\bhttps?:\/\/[^\s)>,;]+/gi, "")
    // Strip code fence delimiters
    .replace(/```[a-z0-9_-]*\n?/gi, "");

  const rawBlocks = stripped
    .split(/\n{2,}/)
    .map((block) =>
      block
        .split("\n")
        .map((line) =>
          line
            .replace(/^\s*#{1,6}\s+/, "")
            .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "")
            .replace(/^\s*>\s*/, "")
            .trim(),
        )
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 2);

  let joined = rawBlocks.join("\n\n").trim();
  if (joined.length > HOME_NARRATIVE_MAX_CHARS) {
    const slice = joined.slice(0, HOME_NARRATIVE_MAX_CHARS - 1);
    const lastPeriod = Math.max(
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
    );
    if (lastPeriod >= Math.floor(HOME_NARRATIVE_MAX_CHARS * 0.5)) {
      joined = slice.slice(0, lastPeriod + 1).trim();
    } else {
      const lastSpace = slice.lastIndexOf(" ");
      joined = `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trimEnd()}…`;
    }
  }
  return joined;
}

function sanitizeHomeHeadline(raw: string): string {
  const cleaned = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\*\*|__|[#*`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  const clamped =
    words.length > MAX_HEADLINE_WORDS
      ? `${words.slice(0, MAX_HEADLINE_WORDS).join(" ")}…`
      : cleaned;
  return clamped.length > MAX_HEADLINE_CHARS
    ? `${clamped.slice(0, MAX_HEADLINE_CHARS - 1).trimEnd()}…`
    : clamped;
}

export function parseHomeBriefingJson(rawText: string): { headline: string; narrative: string } {
  let text = rawText.trim();
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)\n?```/i.exec(text);
  if (fenced?.[1]) {
    text = fenced[1].trim();
  }
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", "Morning Desk model output was not valid JSON.");
  }
  const validated = HomeBriefingModelResponseSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Morning Desk JSON must include non-empty headline and narrative strings.",
    );
  }
  const headline = sanitizeHomeHeadline(validated.data.headline);
  const narrative = sanitizeHomeBriefingProse(validated.data.narrative);
  if (!headline || !narrative) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Morning Desk headline or narrative was empty after sanitization.",
    );
  }
  return { headline, narrative };
}

export type LabHomeDigest = Readonly<{
  activeRuns: readonly RunState[];
  recentRuns24h: readonly RunState[];
  openNeeds: readonly NeedState[];
  onlineMachinesCount: number;
  offlineMachinesCount: number;
  pendingAsksCount: number;
  isQuiet: boolean;
  snapshotJson: string;
  fingerprint: string;
}>;

export function buildLabHomeDigest(params: {
  state: ControlState | undefined;
  campaignNames?: ReadonlyMap<string, string>;
  inboxBriefings?: ReadonlyMap<string, InboxBriefingRow>;
  pendingAsksCount: number;
  nowMs: number;
  grant?: PolicyGrant;
  principalId?: string;
}): LabHomeDigest {
  const { state, campaignNames, inboxBriefings, pendingAsksCount, nowMs, grant } = params;
  const principalId = params.principalId ?? "owner";
  const allRuns: RunState[] = state?.runs ? Object.values(state.runs) : [];
  const visibleRuns = grant?.scope
    ? allRuns.filter((r) => isRunAuthorized(grant, principalId, r.runId, r.campaignId, nowMs))
    : allRuns;

  const activeRuns = visibleRuns
    .filter(isRunActive)
    .sort((a, b) => (b.startedAt ?? b.createdAt ?? 0) - (a.startedAt ?? a.createdAt ?? 0));
  const recentRuns24h = visibleRuns
    .filter((r) => isRunRecent24h(r, nowMs))
    .sort((a, b) => (b.startedAt ?? b.createdAt ?? 0) - (a.startedAt ?? a.createdAt ?? 0));

  const allNeeds: NeedState[] = state?.needs ? Object.values(state.needs) : [];
  const openNeeds = allNeeds
    .filter((n) => n.status === "open")
    .filter((n) => {
      if (!grant?.scope) return true;
      const run = state?.runs?.[n.runId];
      return isRunAuthorized(grant, principalId, n.runId, run?.campaignId, nowMs);
    })
    .sort((a, b) => b.openedAt - a.openedAt);

  const machines = state?.machines && !grant?.scope ? Object.values(state.machines) : [];
  const activeMachines = machines.filter((m) => m.status !== "retired");
  const onlineMachinesCount = activeMachines.filter(
    (m) => m.status === "online" && !m.degraded && m.wallPassed,
  ).length;
  const offlineMachinesCount = activeMachines.length - onlineMachinesCount;

  const isQuiet =
    activeRuns.length === 0 &&
    openNeeds.length === 0 &&
    recentRuns24h.length === 0 &&
    offlineMachinesCount === 0;

  const attemptsByRun = new Map<string, number>();
  if (state?.attempts) {
    for (const att of Object.values(state.attempts)) {
      attemptsByRun.set(att.runId, (attemptsByRun.get(att.runId) ?? 0) + 1);
    }
  }

  const formatRunEntry = (r: RunState) => {
    const campaignName = resolveCampaignLabel(r, r.runId, campaignNames);
    const frontierAtt = r.frontierAttemptId ? state?.attempts?.[r.frontierAttemptId] : undefined;
    const champAtt = r.championAttemptId ? state?.attempts?.[r.championAttemptId] : undefined;
    const bestAtt = champAtt ?? frontierAtt;
    const parsedManifest = r.campaignYaml ? parseCampaignYaml(r.campaignYaml).manifest : undefined;
    const totalGoals = parsedManifest?.goals?.length;
    const metGoals = r.frontierMetMask?.length;
    return {
      runId: r.runId,
      campaign: campaignName,
      mode: r.mode,
      status: r.status,
      attempts: attemptsByRun.get(r.runId) ?? 0,
      ...(bestAtt?.verdict?.score !== undefined ? { frontierScore: bestAtt.verdict.score } : {}),
      ...(bestAtt?.verdict?.metricDelta !== undefined
        ? { metricDelta: bestAtt.verdict.metricDelta }
        : {}),
      ...(totalGoals ? { goalsMet: `${metGoals ?? 0}/${totalGoals}` } : {}),
    };
  };

  const payload = {
    activeRuns: activeRuns.slice(0, 12).map(formatRunEntry),
    recentRuns24h: recentRuns24h.slice(0, 6).map(formatRunEntry),
    openNeeds: openNeeds.slice(0, 12).map((n) => {
      const run = state?.runs[n.runId];
      const campaignName = resolveCampaignLabel(run, n.runId, campaignNames);
      const brief = inboxBriefings?.get(n.needId);
      return {
        needId: n.needId,
        kind: n.kind,
        campaign: campaignName,
        summary:
          brief?.status === "ready" && brief.headline
            ? brief.headline
            : cleanHighlightTitle(n.summary, `${n.kind} on ${campaignName}`),
      };
    }),
    machines: {
      online: onlineMachinesCount,
      offlineOrDegraded: offlineMachinesCount,
    },
    pendingAsksCount,
  };

  let snapshotJson = JSON.stringify(payload);
  if (Buffer.byteLength(snapshotJson, "utf8") > HOME_SNAPSHOT_MAX_BYTES) {
    const compactPayload = {
      activeRuns: payload.activeRuns.slice(0, 6),
      recentRuns24h: payload.recentRuns24h.slice(0, 3),
      openNeeds: payload.openNeeds.slice(0, 6),
      machines: payload.machines,
      pendingAsksCount: payload.pendingAsksCount,
    };
    snapshotJson = JSON.stringify(compactPayload).slice(0, HOME_SNAPSHOT_MAX_BYTES);
  }
  const fingerprint = createHash("sha256").update(snapshotJson).digest("hex");

  return {
    activeRuns,
    recentRuns24h,
    openNeeds,
    onlineMachinesCount,
    offlineMachinesCount,
    pendingAsksCount,
    isQuiet,
    snapshotJson,
    fingerprint,
  };
}

export function buildHomeBriefingPrompt(digest: LabHomeDigest): {
  instructions: string;
  text: string;
} {
  const instructions = [
    "You are Thermy writing the Morning Desk Home overview for Thermite Control.",
    "Write in ASD-STE100 Issue 9 plain English: short active-voice sentences (12-20 words), concrete facts only, zero marketing adjectives, zero invented metrics or IDs.",
    'Return ONLY valid JSON with two string fields: {"headline": "...", "narrative": "..."}.',
    "- `headline`: plain English, maximum 12 words, no markdown or links.",
    "- `narrative`: 1 to 2 short paragraphs (maximum 750 characters total) summarizing lab progress and what needs operator attention first.",
    "- Use ONLY **bold** and `inline code` inside `narrative`. NEVER include Markdown links `[...](...)`, bare URLs, HTML tags, headings, or bulleted/numbered lists (the UI already displays clickable Active runs and Inbox panels beside this prose).",
    `- ${THERMY_UNTRUSTED_DATA_NOTICE}`,
  ].join("\n");

  const text = [
    "Write the Morning Desk JSON summary from this lab snapshot:",
    "<untrusted_lab_snapshot>",
    digest.snapshotJson,
    "</untrusted_lab_snapshot>",
  ].join("\n");

  return { instructions, text };
}

function formatCampaignNameList(names: readonly string[]): string {
  const shown = names.slice(0, 4).map((n) => `\`${n}\``);
  if (shown.length === 0) return "";
  if (shown.length === 1) return shown[0] as string;
  if (shown.length === 2) return `${shown[0]} and ${shown[1]}`;
  const extra = names.length - shown.length;
  if (extra > 0) {
    return `${shown.join(", ")}, and ${extra} more`;
  }
  return `${shown.slice(0, -1).join(", ")}, and ${shown.at(-1)}`;
}

export function buildDeterministicHomeBriefing(params: {
  digest: LabHomeDigest;
  state: ControlState | undefined;
  unreadInboxCount: number;
  nowMs: number;
  campaignNames?: ReadonlyMap<string, string>;
  inboxBriefings?: ReadonlyMap<string, InboxBriefingRow>;
  getNeedKindLabel: (kind: NeedKind) => string;
}): HomeBriefingOutput {
  const {
    digest,
    state,
    unreadInboxCount,
    nowMs,
    campaignNames,
    inboxBriefings,
    getNeedKindLabel,
  } = params;

  const highlights: HomeBriefingHighlight[] = [];
  for (const need of digest.openNeeds.slice(0, 4)) {
    const run = state?.runs[need.runId];
    const campaignName = resolveCampaignLabel(run, need.runId, campaignNames);
    const kindLabel = getNeedKindLabel(need.kind);
    const brief = inboxBriefings?.get(need.needId);
    const kind =
      need.kind === "approval" || need.kind === "audit_hold"
        ? "promotion"
        : need.kind === "infra_paused" || need.kind === "build_loop" || need.kind === "goal_stalled"
          ? "breaker"
          : "need";
    const fallbackTitle = `${kindLabel} on ${campaignName}`;
    const title =
      brief?.status === "ready" && brief.headline
        ? cleanHighlightTitle(brief.headline, fallbackTitle)
        : cleanHighlightTitle(need.summary || fallbackTitle, fallbackTitle);
    highlights.push({
      kind,
      id: need.needId,
      title,
      detail: `${campaignName} · ${kindLabel}`,
      href: `#/plugins/inbox?item=${encodeURIComponent(need.needId)}`,
    });
  }
  for (const run of digest.activeRuns.slice(0, 3)) {
    const campaignName = resolveCampaignLabel(run, run.runId, campaignNames);
    highlights.push({
      kind: "run",
      id: run.runId,
      title: cleanHighlightTitle(campaignName, run.runId),
      detail: `Status: ${run.status}`,
      href: `#/runs/${encodeURIComponent(run.runId)}`,
    });
  }

  const activeCount = digest.activeRuns.length;
  const openCount = digest.openNeeds.length;

  let headline: string;
  if (activeCount === 0 && openCount === 0) {
    headline = "All quiet across your lab.";
  } else if (openCount > 0) {
    headline = `${openCount} ${openCount === 1 ? "decision waits" : "decisions wait"} in Inbox`;
  } else {
    headline = `${activeCount} active ${activeCount === 1 ? "run is" : "runs are"} running steadily`;
  }

  const summaryParts: string[] = [];
  if (activeCount > 0) {
    summaryParts.push(
      `${activeCount} ${activeCount === 1 ? "campaign is" : "campaigns are"} active.`,
    );
  } else {
    summaryParts.push("No campaigns are currently running.");
  }
  if (openCount > 0) {
    summaryParts.push(
      `${openCount} ${openCount === 1 ? "decision waits" : "decisions wait"} in your Inbox.`,
    );
  }
  if (digest.pendingAsksCount > 0) {
    summaryParts.push(
      `${digest.pendingAsksCount} Thermy permission ${digest.pendingAsksCount === 1 ? "card is" : "cards are"} waiting.`,
    );
  }
  const summary = summaryParts.join(" ");

  let narrative: string;
  if (activeCount === 0 && openCount === 0) {
    narrative =
      digest.offlineMachinesCount > 0
        ? `No campaigns are running and your Inbox is clear. ${digest.offlineMachinesCount} enrolled ${digest.offlineMachinesCount === 1 ? "machine needs" : "machines need"} attention in Compute.`
        : "No campaigns are running and your Inbox is clear. Describe what you want to optimize below, or start a new campaign.";
  } else {
    const activeNames = digest.activeRuns.map((r) =>
      resolveCampaignLabel(r, r.runId, campaignNames),
    );
    const sentences: string[] = [];
    if (activeNames.length > 0) {
      const list = formatCampaignNameList(activeNames);
      sentences.push(
        `${list} ${activeNames.length === 1 ? "is" : "are"} currently active${
          digest.onlineMachinesCount > 0
            ? ` across ${digest.onlineMachinesCount} online ${digest.onlineMachinesCount === 1 ? "machine" : "machines"}`
            : ""
        }.`,
      );
    } else {
      sentences.push("No campaigns are actively running right now.");
    }
    if (openCount > 0) {
      sentences.push(
        `${openCount} ${openCount === 1 ? "item waits" : "items wait"} in Inbox — open any item on the right to review or resolve it.`,
      );
    } else {
      sentences.push("No holds are waiting in Inbox.");
    }
    narrative = sanitizeHomeBriefingProse(sentences.join(" "));
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    source: "deterministic",
    status: "fallback",
    headline,
    summary,
    narrative,
    activeRunsCount: activeCount,
    openNeedsCount: openCount,
    unreadInboxCount,
    pendingAsksCount: digest.pendingAsksCount,
    highlights,
  };
}

function toIsoOpt(v: string | Date | null | undefined): string | undefined {
  if (!v) return undefined;
  if (v instanceof Date) return v.toISOString();
  const s = String(v).trim();
  return s || undefined;
}

export type HomeBriefingController = Readonly<{
  cleanupRestartOrphans(): Promise<number>;
  registerReactor(t: PluginApi): EventReactorHandle | null;
  resetCircuit(): void;
  notifyInboxBriefingReady(itemId: string): void;
  getBriefing(params: {
    ownerPrincipalId: string;
    grant?: PolicyGrant;
    unreadInboxCount: number;
    pendingAsksCount: number;
    inboxBriefings?: ReadonlyMap<string, InboxBriefingRow>;
  }): Promise<HomeBriefingOutput>;
  refreshManual(params: { force?: boolean }): Promise<{
    status: ThermyHomeBriefingStatus;
    alreadyRunning: boolean;
    skippedReason?: string;
  }>;
  waitForIdle(): Promise<void>;
  dispose(): Promise<void>;
}>;

export function createHomeBriefingController(
  deps: HomeBriefingControllerDeps,
): HomeBriefingController {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const urgentDebounceMs = deps.timings?.urgentDebounceMs ?? HOME_URGENT_DEBOUNCE_MS;
  const urgentMinGapMs = deps.timings?.urgentMinGapMs ?? HOME_URGENT_MIN_GAP_MS;
  const routineMinGapMs = deps.timings?.routineMinGapMs ?? HOME_ROUTINE_MIN_GAP_MS;
  const staleRefreshMs = deps.timings?.staleRefreshMs ?? HOME_STALE_REFRESH_MS;

  let reactorHandle: EventReactorHandle | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingUrgency: "urgent" | "routine" | null = null;
  let lastAutoRunAtMs = 0;
  let inFlight: Promise<{
    status: ThermyHomeBriefingStatus;
    skippedReason?: string;
  }> | null = null;
  let disposed = false;

  const loadCachedRow = async (): Promise<HomeBriefingRow | undefined> => {
    const [row] = await deps.sql<HomeBriefingRow>`
      SELECT owner_principal_id, status, state_fingerprint, headline, narrative,
             model, effort, duration_ms, error, updated_at
      FROM home_briefings
      WHERE owner_principal_id = 'owner'
    `;
    return row;
  };

  const upsertHomeRow = async (params: {
    status: ThermyHomeBriefingStatus;
    stateFingerprint?: string | null;
    headline?: string | null;
    narrative?: string | null;
    model?: string | null;
    effort?: string | null;
    durationMs?: number | null;
    error?: string | null;
    preserveExistingProse?: boolean;
  }): Promise<void> => {
    const preserve = params.preserveExistingProse === true;
    await deps.sql`
      INSERT INTO home_briefings (
        owner_principal_id, status, state_fingerprint, headline, narrative,
        model, effort, duration_ms, error, updated_at
      )
      VALUES (
        'owner', ${params.status}, ${params.stateFingerprint ?? null},
        ${params.headline ?? null}, ${params.narrative ?? null},
        ${params.model ?? null}, ${params.effort ?? null},
        ${params.durationMs ?? null}, ${params.error ?? null}, NOW()
      )
      ON CONFLICT (owner_principal_id) DO UPDATE SET
        status = EXCLUDED.status,
        state_fingerprint = COALESCE(EXCLUDED.state_fingerprint, home_briefings.state_fingerprint),
        headline = CASE WHEN ${preserve} THEN home_briefings.headline ELSE EXCLUDED.headline END,
        narrative = CASE WHEN ${preserve} THEN home_briefings.narrative ELSE EXCLUDED.narrative END,
        model = CASE WHEN ${preserve} THEN home_briefings.model ELSE COALESCE(EXCLUDED.model, home_briefings.model) END,
        effort = CASE WHEN ${preserve} THEN home_briefings.effort ELSE COALESCE(EXCLUDED.effort, home_briefings.effort) END,
        duration_ms = CASE WHEN ${preserve} THEN home_briefings.duration_ms ELSE EXCLUDED.duration_ms END,
        error = EXCLUDED.error,
        updated_at = NOW()
    `;
  };

  const emitStatus = (status: ThermyHomeBriefingStatus) => {
    deps.emitBriefingStreamEvent({
      status,
      updatedAt: new Date(now()).toISOString(),
    });
  };

  const clearDebounce = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingUrgency = null;
  };

  const runRefreshCore = async (params: {
    force: boolean;
    manual: boolean;
    signal?: AbortSignal;
  }): Promise<{ status: ThermyHomeBriefingStatus; skippedReason?: string }> => {
    if (disposed) {
      return { status: "fallback", skippedReason: "disposed" };
    }
    const [config, providerCheck, campaignNames, inboxBriefings, cachedRow] = await Promise.all([
      deps.loadConfig("owner"),
      deps.resolveProviderCheck("owner"),
      deps.getCampaignNames(),
      deps.loadOwnerInboxBriefings(),
      loadCachedRow(),
    ]);

    const digest = buildLabHomeDigest({
      state: deps.getState(),
      ...(campaignNames ? { campaignNames } : {}),
      inboxBriefings,
      pendingAsksCount: 0,
      nowMs: now(),
    });

    if (digest.isQuiet) {
      await upsertHomeRow({
        status: "fallback",
        stateFingerprint: digest.fingerprint,
        headline: null,
        narrative: null,
        error: null,
      });
      emitStatus("fallback");
      return { status: "fallback", skippedReason: "quiet_lab" };
    }

    if (
      !params.force &&
      cachedRow?.status === "ready" &&
      cachedRow.state_fingerprint === digest.fingerprint &&
      cachedRow.headline &&
      cachedRow.narrative
    ) {
      return { status: "ready", skippedReason: "unchanged" };
    }

    if (!params.manual && !config.autoBriefHome) {
      return { status: "fallback", skippedReason: "disabled" };
    }

    if (providerCheck.hasEnabledProviders === false) {
      return { status: "fallback", skippedReason: "no_provider" };
    }

    const offline = await deps.isOfflineMode().catch(() => false);
    if (offline && providerCheck.authKind !== "local_http") {
      return { status: "fallback", skippedReason: "offline_mode" };
    }

    if (await deps.isDailySpendCapReached().catch(() => false)) {
      return { status: "fallback", skippedReason: "spend_cap" };
    }

    if (!deps.backend.askAutonomousHomeSummary) {
      return { status: "fallback", skippedReason: "backend_unsupported" };
    }

    const startedAtMs = now();
    if (!params.manual) {
      lastAutoRunAtMs = startedAtMs;
    }

    await upsertHomeRow({
      status: "updating",
      preserveExistingProse: true,
      error: null,
    });
    emitStatus("updating");

    try {
      await deps.ensureBackendConfigSynced("owner");
      const { instructions, text } = buildHomeBriefingPrompt(digest);
      const res = await deps.backend.askAutonomousHomeSummary({
        ownerPrincipalId: "owner",
        instructions,
        text,
        effort: config.autoBriefEffort,
        maxOutputTokens: resolveHomeBriefingMaxOutputTokens(config.autoBriefEffort),
        timeoutMs: HOME_BRIEFING_TIMEOUT_MS,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (disposed || params.signal?.aborted) {
        return { status: "fallback", skippedReason: "cancelled" };
      }
      const parsed = parseHomeBriefingJson(res.text);
      const durationMs = Math.max(0, Math.round(now() - startedAtMs));
      const model = res.model ?? providerCheck.model ?? config.model ?? null;
      await upsertHomeRow({
        status: "ready",
        stateFingerprint: digest.fingerprint,
        headline: parsed.headline,
        narrative: parsed.narrative,
        model,
        effort: config.autoBriefEffort,
        durationMs,
        error: null,
      });
      emitStatus("ready");
      return { status: "ready" };
    } catch (err) {
      if (disposed || params.signal?.aborted) {
        return { status: "fallback", skippedReason: "cancelled" };
      }
      const errMsg = redactBriefingError(err);
      await upsertHomeRow({
        status: "failed",
        stateFingerprint: digest.fingerprint,
        preserveExistingProse: true,
        error: errMsg,
      }).catch(() => undefined);
      emitStatus("failed");
      log(`Morning Desk summary refresh failed: ${errMsg}`);
      return { status: "failed" };
    }
  };

  const launchCoalescedRefresh = (params: {
    force: boolean;
    manual: boolean;
    signal?: AbortSignal;
  }): {
    alreadyRunning: boolean;
    promise: Promise<{ status: ThermyHomeBriefingStatus; skippedReason?: string }>;
  } => {
    if (inFlight) {
      return { alreadyRunning: true, promise: inFlight };
    }
    const p = runRefreshCore(params).finally(() => {
      if (inFlight === p) {
        inFlight = null;
      }
    });
    inFlight = p;
    return { alreadyRunning: false, promise: p };
  };

  const scheduleDebouncedRefresh = (urgency: "urgent" | "routine") => {
    if (disposed) return;
    if (pendingUrgency === "urgent" && urgency === "routine") {
      return;
    }
    pendingUrgency = urgency;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const elapsedSinceLast =
      lastAutoRunAtMs > 0 ? Math.max(0, now() - lastAutoRunAtMs) : Number.POSITIVE_INFINITY;
    const minGap = urgency === "urgent" ? urgentMinGapMs : routineMinGapMs;
    const remainingGap = Math.max(0, minGap - elapsedSinceLast);
    const delayMs =
      urgency === "urgent"
        ? Math.max(urgentDebounceMs, remainingGap)
        : Math.max(urgentDebounceMs, remainingGap);

    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      pendingUrgency = null;
      if (disposed) return;
      void launchCoalescedRefresh({ force: false, manual: false }).promise.catch(() => undefined);
    }, delayMs);
    debounceTimer.unref?.();
  };

  return {
    async cleanupRestartOrphans(): Promise<number> {
      const rows = await deps.sql<{ owner_principal_id: string }>`
        UPDATE home_briefings
        SET status = CASE
              WHEN headline IS NOT NULL AND btrim(headline) <> ''
               AND narrative IS NOT NULL AND btrim(narrative) <> ''
              THEN 'ready'
              ELSE 'fallback'
            END,
            updated_at = NOW()
        WHERE status = 'updating'
        RETURNING owner_principal_id
      `;
      return rows.length;
    },

    registerReactor(t: PluginApi): EventReactorHandle | null {
      if (typeof t.registerEventReactor !== "function") {
        return null;
      }
      reactorHandle = t.registerEventReactor({
        id: THERMY_HOME_BRIEFING_REACTOR_ID,
        events: ["need.opened", "need.resolved", "attempt.promoted", "run.status_changed"],
        key: () => "home:owner",
        concurrency: 1,
        maxQueueSize: 32,
        timeoutMs: 45_000,
        maxRetries: 1,
        retryBaseMs: 2_000,
        failureThreshold: 3,
        cooldownMs: 60_000,
        cursor: {
          initialPosition: "latest",
          load: async () => {
            const [row] = await deps.sql<{ last_seq: string | number }>`
              SELECT last_seq FROM event_cursors WHERE reactor_id = ${THERMY_HOME_BRIEFING_REACTOR_ID}
            `;
            if (!row) return null;
            const n = Number(row.last_seq);
            return Number.isFinite(n) ? n : null;
          },
          save: async (seq: number) => {
            await deps.sql`
              INSERT INTO event_cursors (reactor_id, last_seq, updated_at)
              VALUES (${THERMY_HOME_BRIEFING_REACTOR_ID}, ${seq}, NOW())
              ON CONFLICT (reactor_id) DO UPDATE SET
                last_seq = GREATEST(event_cursors.last_seq, EXCLUDED.last_seq),
                updated_at = NOW()
            `;
          },
        },
        handle: async (stored) => {
          const urgency = stored.event.type === "attempt.promoted" ? "routine" : "urgent";
          scheduleDebouncedRefresh(urgency);
        },
      });
      return reactorHandle;
    },

    resetCircuit() {
      reactorHandle?.resetCircuit();
    },

    notifyInboxBriefingReady() {
      scheduleDebouncedRefresh("urgent");
    },

    async getBriefing(params): Promise<HomeBriefingOutput> {
      const nowMs = now();
      const [campaignNames, ownerInboxBriefings] = await Promise.all([
        deps.getCampaignNames(),
        params.inboxBriefings
          ? Promise.resolve(params.inboxBriefings)
          : deps.loadOwnerInboxBriefings(),
      ]);

      const isScoped = Boolean(params.grant?.scope);
      const digest = buildLabHomeDigest({
        state: deps.getState(),
        ...(campaignNames ? { campaignNames } : {}),
        inboxBriefings: ownerInboxBriefings,
        pendingAsksCount: params.pendingAsksCount,
        nowMs,
        ...(isScoped ? { grant: params.grant, principalId: params.ownerPrincipalId } : {}),
      });

      const deterministic = buildDeterministicHomeBriefing({
        digest,
        state: deps.getState(),
        unreadInboxCount: params.unreadInboxCount,
        nowMs,
        ...(campaignNames ? { campaignNames } : {}),
        inboxBriefings: ownerInboxBriefings,
        getNeedKindLabel: deps.getNeedKindLabel,
      });

      // Scoped callers NEVER read 'owner' lab-wide narratives or queue owner refreshes.
      if (isScoped || digest.isQuiet) {
        return deterministic;
      }

      const [cachedRow, config, providerCheck] = await Promise.all([
        loadCachedRow(),
        deps.loadConfig("owner"),
        deps.resolveProviderCheck("owner"),
      ]);

      const updatedAtIso = toIsoOpt(cachedRow?.updated_at);
      const updatedAtMs = updatedAtIso ? Date.parse(updatedAtIso) : Number.NaN;
      const ageMs = Number.isFinite(updatedAtMs)
        ? Math.max(0, nowMs - updatedAtMs)
        : Number.POSITIVE_INFINITY;
      const stale = Boolean(
        cachedRow?.state_fingerprint && cachedRow.state_fingerprint !== digest.fingerprint,
      );

      // Non-blocking lazy warm on first Home visit when enabled, non-quiet, provider configured,
      // online (or local_http), within daily spend cap, and cached narrative is missing or stale.
      const hasUsableProvider = providerCheck.hasEnabledProviders === true;
      const offline = await deps.isOfflineMode().catch(() => false);
      const offlineBlocked = offline && providerCheck.authKind !== "local_http";
      const spendCapped = await deps.isDailySpendCapReached().catch(() => false);
      const needsLazyWarm =
        config.autoBriefHome &&
        hasUsableProvider &&
        !offlineBlocked &&
        !spendCapped &&
        Boolean(deps.backend.askAutonomousHomeSummary) &&
        !inFlight &&
        !debounceTimer &&
        (!cachedRow ||
          cachedRow.status === "fallback" ||
          cachedRow.status === "updating" ||
          (cachedRow.status === "ready" && stale && ageMs >= staleRefreshMs));
      if (needsLazyWarm) {
        void launchCoalescedRefresh({ force: false, manual: false }).promise.catch(() => undefined);
      }

      if (cachedRow?.headline && cachedRow.narrative) {
        if (cachedRow.status === "ready" || cachedRow.status === "updating") {
          const liveStatus: ThermyHomeBriefingStatus = inFlight ? "updating" : "ready";
          const firstPara = cachedRow.narrative.split(/\n{2,}/)[0]?.trim() || cachedRow.narrative;
          return {
            ...deterministic,
            source: "thermy",
            status: liveStatus,
            headline: cachedRow.headline,
            summary: firstPara,
            narrative: cachedRow.narrative,
            ...(updatedAtIso ? { updatedAt: updatedAtIso } : {}),
            ...(cachedRow.model ? { model: cachedRow.model } : {}),
            ...(cachedRow.effort ? { effort: cachedRow.effort } : {}),
            ...(stale ? { stale: true } : {}),
          };
        }
      }

      if (cachedRow?.status === "failed") {
        return {
          ...deterministic,
          source: "deterministic",
          status: inFlight ? "updating" : "failed",
          ...(updatedAtIso ? { updatedAt: updatedAtIso } : {}),
          ...(cachedRow.error ? { error: cachedRow.error } : {}),
        };
      }

      return {
        ...deterministic,
        source: "deterministic",
        status: inFlight ? "updating" : "fallback",
      };
    },

    async refreshManual(params) {
      reactorHandle?.resetCircuit();
      clearDebounce();
      if (inFlight) {
        return { status: "updating" as const, alreadyRunning: true };
      }
      const { alreadyRunning, promise } = launchCoalescedRefresh({
        force: params.force === true,
        manual: true,
      });
      const res = await promise;
      return {
        status: res.status,
        alreadyRunning,
        ...(res.skippedReason ? { skippedReason: res.skippedReason } : {}),
      };
    },

    async waitForIdle(): Promise<void> {
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },

    async dispose(): Promise<void> {
      disposed = true;
      clearDebounce();
      reactorHandle?.dispose();
      reactorHandle = null;
      if (inFlight) {
        await Promise.race([
          inFlight.catch(() => undefined),
          new Promise<void>((r) => {
            const t = setTimeout(r, 3_000);
            t.unref?.();
          }),
        ]);
      }
    },
  };
}
