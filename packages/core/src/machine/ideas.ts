import type { ActorRef } from "../policy/index.ts";
import type { ControlState } from "./state.ts";
import type { MetricDirection, RunMode } from "./types.ts";

type R<X> = Readonly<X>;
type Strs = readonly string[];

export const IDEA_PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export type IdeaPriority = (typeof IDEA_PRIORITIES)[number];
export const IDEA_PRIORITY_RANK: Readonly<Record<IdeaPriority, number>> = {
  low: 0,
  normal: 1,
  high: 2,
  urgent: 3,
};

export const IDEA_STATUSES = [
  "queued",
  "claimed",
  "completed",
  "dismissed",
  "superseded",
  "stalled",
] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];

export const IDEA_PRODUCER_KINDS = [
  "owner",
  "worker",
  "teacher",
  "reviewer",
  "auditor",
  "mcp",
  "thermy",
  "system",
] as const;
export type IdeaProducerKind = (typeof IDEA_PRODUCER_KINDS)[number];

export const MAX_IDEA_RELEASE_RETRIES = 3 as const;
export const DEFAULT_IDEA_LEASE_MS = 900_000 as const;
export const MAX_TERMINAL_IDEAS_PER_RUN = 200 as const;
export const MAX_QUEUED_IDEAS_PER_RUN = 500 as const;
export const MAX_IDEA_TITLE_CHARS = 200 as const;
export const MAX_IDEA_BODY_CHARS = 8_000 as const;

export type IdeaResearchStance = "support" | "refute" | "explore" | "verify";

export type GoalIdeaPayload = R<{
  mode: "goal";
  targetGoalIds?: Strs;
  baseAttemptId?: string;
  forceBase?: boolean;
  filesHint?: Strs;
  strategyTag?: string;
}>;
export type HillClimbIdeaPayload = R<{
  mode: "hill_climb";
  hypothesis?: string;
  expectedDirection?: MetricDirection;
  baseAttemptId?: string;
  filesHint?: Strs;
}>;
export type ResearchIdeaPayload = R<{
  mode: "research";
  questionId?: string;
  hypothesisId?: string;
  researchPath?: string;
  seedUrls?: Strs;
  stance?: IdeaResearchStance;
}>;
export type IdeaPayload = GoalIdeaPayload | HillClimbIdeaPayload | ResearchIdeaPayload;

export type IdeaProvenance = R<{
  producerKind: IdeaProducerKind;
  producerId: string;
  actor?: ActorRef;
  sourceAttemptId?: string;
  parentIdeaId?: string;
  novel?: boolean;
}>;

type IdeaCore = {
  ideaId: string;
  runId: string;
  title: string;
  body?: string;
  priority: IdeaPriority;
  score?: number;
  status: IdeaStatus;
  laneId?: string;
  payload: IdeaPayload;
  provenance: IdeaProvenance;
  dedupeKey: string;
  endorsements: number;
  endorsedBy: Strs;
  enqueuedAt: number;
  updatedAt: number;
};
type IdeaLease = {
  claimedByLaneId?: string;
  claimToken?: number;
  claimedAt?: number;
  leaseUntil?: number;
  releaseRetries: number;
  lastReleaseReason?: string;
  lastReleasedByLaneId?: string;
};
type IdeaOutcome = {
  completedAttemptId?: string;
  completedAt?: number;
  completedOutcome?: string;
  dismissedReason?: string;
  supersededByIdeaId?: string;
  dismissedAt?: number;
};
export type IdeaState = R<IdeaCore & IdeaLease & IdeaOutcome>;

export function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isTerminalIdeaStatus(status: IdeaStatus): boolean {
  return (
    status === "completed" ||
    status === "dismissed" ||
    status === "superseded" ||
    status === "stalled"
  );
}

export function maxIdeaPriority(a: IdeaPriority, b: IdeaPriority): IdeaPriority {
  return IDEA_PRIORITY_RANK[a] >= IDEA_PRIORITY_RANK[b] ? a : b;
}

export function clampWorkerIdeaPriority(priority: IdeaPriority, isBlocker = false): IdeaPriority {
  if (priority === "urgent") return isBlocker ? "high" : "normal";
  if (priority === "high" && !isBlocker) return "normal";
  return priority;
}

export function ideaEndorserKey(
  provenance: Pick<IdeaProvenance, "producerKind" | "producerId">,
): string {
  const id = provenance.producerId.trim() || "unknown";
  return `${provenance.producerKind}:${id}`;
}

function normToken(raw: string | undefined, maxLen = 160): string {
  if (!raw) return "";
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, maxLen);
}

function normSortedList(items?: Strs): string {
  if (!items?.length) return "";
  const seen = new Set<string>();
  for (const item of items) {
    const n = normToken(item, 96);
    if (n) seen.add(n);
  }
  return [...seen].sort(asciiCompare).join(",");
}

export function normalizeIdeaFilesHint(filesHint?: Strs): Strs {
  if (!filesHint?.length) return [];
  const seen = new Set<string>();
  for (const raw of filesHint) {
    const cleaned = raw
      .trim()
      .replaceAll("\\", "/")
      .replace(/\/{2,}/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "");
    if (cleaned) seen.add(cleaned);
  }
  return [...seen].sort(asciiCompare);
}

export function getIdeaFilesHint(payload: IdeaPayload): Strs {
  if (payload.mode === "research") return [];
  return normalizeIdeaFilesHint(payload.filesHint);
}

/**
 * Pure Sans-I/O deduplication key derivation (zero `crypto.*`):
 * incorporates campaign mode, canonicalized target goals / research IDs, and normalized title.
 */
export function computeIdeaDedupeKey(
  mode: RunMode,
  title: string,
  payload?: Partial<IdeaPayload>,
): string {
  const normTitle = normToken(title, 160);
  if (mode === "goal") {
    const goals =
      payload && "targetGoalIds" in payload ? normSortedList(payload.targetGoalIds) : "";
    return `goal|${goals}|${normTitle}`;
  }
  if (mode === "research") {
    const qid = payload && "questionId" in payload ? normToken(payload.questionId, 96) : "";
    const hid = payload && "hypothesisId" in payload ? normToken(payload.hypothesisId, 96) : "";
    return `research|${qid}|${hid}|${normTitle}`;
  }
  const dir =
    payload && "expectedDirection" in payload && payload.expectedDirection
      ? payload.expectedDirection
      : "";
  return `hill_climb|${dir}|${normTitle}`;
}

export function hasActiveIdeaExecution(
  state: Pick<ControlState, "jobs" | "attempts">,
  idea: IdeaState,
): boolean {
  if (idea.claimedByLaneId !== undefined) {
    for (const j of Object.values(state.jobs)) {
      if (j.runId !== idea.runId || j.status === "finished") continue;
      const isPreview = j.kind === "worker_preview" || j.executionRole === "worker_preview";
      if (isPreview && j.laneId === idea.claimedByLaneId) return true;
    }
  }
  for (const a of Object.values(state.attempts)) {
    if (a.runId !== idea.runId || a.status !== "submitted") continue;
    if (a.ideaId !== idea.ideaId) continue;
    if (
      idea.claimToken === undefined ||
      a.ideaClaimToken === undefined ||
      a.ideaClaimToken === idea.claimToken
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic Priority Idea Queue selector for a lane:
 * - Filters `status === "queued" && (!idea.laneId || idea.laneId === laneId)`.
 * - Applies a soft anti-collision penalty (-1 priority tier) when `filesHint` overlaps
 *   another lane's currently-claimed (non-expired) idea.
 * - Sorts strictly with ASCII `< / >` tie-breaking:
 *   `(laneExactMatch desc, effectivePriority desc, overlap asc, score desc, endorsements desc, enqueuedAt asc, ideaId asc)`.
 */
export function selectNextIdea(
  state: Pick<ControlState, "ideas">,
  runId: string,
  laneId: string,
  now: number,
): IdeaState | undefined {
  const otherClaimedFiles = new Set<string>();
  const candidates: IdeaState[] = [];
  for (const idea of Object.values(state.ideas)) {
    if (idea.runId !== runId) continue;
    if (
      idea.status === "claimed" &&
      idea.claimedByLaneId !== undefined &&
      idea.claimedByLaneId !== laneId &&
      (idea.leaseUntil === undefined || idea.leaseUntil > now)
    ) {
      for (const f of getIdeaFilesHint(idea.payload)) otherClaimedFiles.add(f);
      continue;
    }
    if (idea.status !== "queued") continue;
    if (idea.laneId !== undefined && idea.laneId !== laneId) continue;
    candidates.push(idea);
  }
  if (candidates.length === 0) return undefined;

  const scored = candidates.map((idea) => {
    const hints = getIdeaFilesHint(idea.payload);
    const overlaps =
      otherClaimedFiles.size > 0 && hints.length > 0 && hints.some((f) => otherClaimedFiles.has(f));
    const exactLane = idea.laneId === laneId ? 1 : 0;
    const baseRank = IDEA_PRIORITY_RANK[idea.priority];
    const effectiveRank = overlaps ? baseRank - 1 : baseRank;
    const sameLaneRetry = idea.releaseRetries > 0 && idea.lastReleasedByLaneId === laneId ? 1 : 0;
    const score = typeof idea.score === "number" && Number.isFinite(idea.score) ? idea.score : 0;
    return {
      idea,
      exactLane,
      effectiveRank,
      overlapPenalty: overlaps ? 1 : 0,
      sameLaneRetry,
      releaseRetries: idea.releaseRetries,
      score,
    };
  });

  scored.sort(
    (a, b) =>
      b.exactLane - a.exactLane ||
      b.effectiveRank - a.effectiveRank ||
      a.overlapPenalty - b.overlapPenalty ||
      a.sameLaneRetry - b.sameLaneRetry ||
      a.releaseRetries - b.releaseRetries ||
      b.score - a.score ||
      b.idea.endorsements - a.idea.endorsements ||
      a.idea.enqueuedAt - b.idea.enqueuedAt ||
      asciiCompare(a.idea.ideaId, b.idea.ideaId),
  );
  return scored[0]?.idea;
}

/**
 * Deterministically prunes terminal ideas for `runId` past `cap` (keeping the newest `cap`).
 * Returns the exact input reference when nothing is pruned so `diffProjections` stays O(1).
 */
export function pruneTerminalIdeas(
  ideas: Readonly<Record<string, IdeaState>>,
  runId: string,
  cap = MAX_TERMINAL_IDEAS_PER_RUN,
): Readonly<Record<string, IdeaState>> {
  const limit = Math.max(0, Math.trunc(cap));
  const terminal: IdeaState[] = [];
  for (const idea of Object.values(ideas)) {
    if (idea.runId === runId && isTerminalIdeaStatus(idea.status)) terminal.push(idea);
  }
  if (terminal.length <= limit) return ideas;
  const termAt = (i: IdeaState) => i.completedAt ?? i.dismissedAt ?? i.updatedAt;
  terminal.sort(
    (a, b) =>
      termAt(b) - termAt(a) || b.enqueuedAt - a.enqueuedAt || asciiCompare(b.ideaId, a.ideaId),
  );
  const drop = new Set(terminal.slice(limit).map((i) => i.ideaId));
  const next: Record<string, IdeaState> = {};
  for (const [k, v] of Object.entries(ideas)) {
    if (!drop.has(k)) next[k] = v;
  }
  return next;
}

/**
 * Removes all ideas belonging to `runId` (used on permanent `runs.close`).
 * Returns the exact input reference when no matching ideas exist.
 */
export function purgeRunIdeas(
  ideas: Readonly<Record<string, IdeaState>>,
  runId: string,
): Readonly<Record<string, IdeaState>> {
  let found = false;
  for (const idea of Object.values(ideas)) {
    if (idea.runId === runId) {
      found = true;
      break;
    }
  }
  if (!found) return ideas;
  const next: Record<string, IdeaState> = {};
  for (const [k, v] of Object.entries(ideas)) {
    if (v.runId !== runId) next[k] = v;
  }
  return next;
}
