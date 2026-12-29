import {
  ATTEMPT_LOG_PREFIX,
  authorityForKind,
  isAttemptLogPath,
  type KbCompiledQuery,
  type MixedKbCandidate,
  normalizeKbPath,
} from "@thermite/core/kb";
import type { AttemptState, ControlState, JobState, RunState } from "@thermite/core/machine";

type S = string;
type R<T> = Readonly<T>;

export type KbTreeEntry = R<{
  path: S;
  name: S;
  type: "folder" | "file";
  itemId?: S;
  kind?: S;
  title?: S;
  virtual?: boolean;
  childCount?: number;
  updatedAt?: S;
  sizeBytes?: number;
}>;

export type KbTreeFileInput = R<{
  path: S;
  itemId: S;
  kind: S;
  title: S;
  virtual?: boolean;
  updatedAt?: S;
  sizeBytes?: number;
}>;

export type AttemptLogSnippetProvider = (
  runId: S,
  attemptId: S,
) => Promise<S | undefined> | S | undefined;

export type VirtualAttemptLogContext = R<{
  state: ControlState;
  campaignByCollectionId?: ReadonlyMap<S, S>;
  getAttemptLogSnippet?: AttemptLogSnippetProvider;
  includeHidden?: boolean;
}>;

export type ParsedVirtualAttemptLogId = R<
  { runId: S; kind: "summary"; path: S } | { runId: S; kind: "attempt"; attemptId: S; path: S }
>;

export type VirtualAttemptLogItem = R<{
  itemId: S;
  collectionId: S;
  runId: S;
  attemptId?: S;
  path: S;
  name: S;
  slot: "records";
  kind: "verdict" | "summary";
  virtual: true;
  title: S;
  content: S;
  outcome: S | null;
  authority: number;
  updatedAt: S;
  sizeBytes: number;
  meta: R<Record<S, unknown>>;
}>;

const MAX_LOG_SNIPPET_CHARS = 8_192;
const VIRTUAL_PREFIX_RE = /^virtual:/i;
const SAFE_SEG_RE = /^[A-Za-z0-9._:@-]+$/;

type VirtualStateIndex = R<{
  attemptsByRun: ReadonlyMap<S, readonly AttemptState[]>;
  nonPreviewJobsByRun: ReadonlyMap<S, readonly JobState[]>;
  nonPreviewJobsByRunAttempt: ReadonlyMap<S, readonly JobState[]>;
}>;

const virtualStateIndexCache = new WeakMap<ControlState, VirtualStateIndex>();

function getVirtualStateIndex(state: ControlState): VirtualStateIndex {
  const cached = virtualStateIndexCache.get(state);
  if (cached) return cached;
  const attemptsByRun = new Map<S, AttemptState[]>();
  for (const a of Object.values(state.attempts)) {
    const list = attemptsByRun.get(a.runId);
    if (list) list.push(a);
    else attemptsByRun.set(a.runId, [a]);
  }
  const nonPreviewJobsByRun = new Map<S, JobState[]>();
  const nonPreviewJobsByRunAttempt = new Map<S, JobState[]>();
  for (const j of Object.values(state.jobs)) {
    if (j.kind === "worker_preview") continue;
    const rList = nonPreviewJobsByRun.get(j.runId);
    if (rList) rList.push(j);
    else nonPreviewJobsByRun.set(j.runId, [j]);
    if (j.attemptId) {
      const key = `${j.runId}\0${j.attemptId}`;
      const aList = nonPreviewJobsByRunAttempt.get(key);
      if (aList) aList.push(j);
      else nonPreviewJobsByRunAttempt.set(key, [j]);
    }
  }
  const idx: VirtualStateIndex = {
    attemptsByRun,
    nonPreviewJobsByRun,
    nonPreviewJobsByRunAttempt,
  };
  virtualStateIndexCache.set(state, idx);
  return idx;
}

const isoMs = (ms: number | undefined): S =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0
    ? new Date(ms).toISOString()
    : new Date(0).toISOString();

function normPrefix(raw: S | undefined): S {
  if (!raw?.trim()) return "";
  try {
    return normalizeKbPath(raw);
  } catch (err) {
    void err;
    return "";
  }
}

export function pathMatchesPrefix(itemPath: S, prefix: S): boolean {
  if (!prefix) return true;
  return itemPath === prefix || itemPath.startsWith(`${prefix}/`);
}

export function parseVirtualAttemptLogId(raw: S): ParsedVirtualAttemptLogId | null {
  const cleaned = raw.trim().replace(VIRTUAL_PREFIX_RE, "");
  if (!cleaned || cleaned.includes("\0") || !isAttemptLogPath(cleaned)) return null;
  let norm: S;
  try {
    norm = normalizeKbPath(cleaned);
  } catch (err) {
    void err;
    return null;
  }
  const parts = norm.split("/");
  if (parts.length !== 3 || parts[0]?.toLowerCase() !== ATTEMPT_LOG_PREFIX) return null;
  const runId = parts[1] ?? "";
  const leaf = parts[2] ?? "";
  if (!runId || !SAFE_SEG_RE.test(runId) || !leaf.endsWith(".md")) return null;
  if (leaf === "summary.md") {
    return { runId, kind: "summary", path: `${ATTEMPT_LOG_PREFIX}/${runId}/summary.md` };
  }
  const attemptId = leaf.slice(0, -3);
  if (!attemptId || !SAFE_SEG_RE.test(attemptId)) return null;
  return {
    runId,
    kind: "attempt",
    attemptId,
    path: `${ATTEMPT_LOG_PREFIX}/${runId}/${attemptId}.md`,
  };
}

export function isVirtualAttemptLogId(raw: S): boolean {
  return parseVirtualAttemptLogId(raw) !== null;
}

function outcomeOfAttempt(a: AttemptState): S {
  if (a.status === "promoted") return "promoted";
  if (a.status === "invalidated") return "invalidated";
  if (a.status === "aborted") return "aborted";
  return a.verdict?.outcome ?? a.status;
}

function jobsForAttempt(state: ControlState, runId: S, attemptId: S): readonly JobState[] {
  return getVirtualStateIndex(state).nonPreviewJobsByRunAttempt.get(`${runId}\0${attemptId}`) ?? [];
}

function updatedAtMsOfAttempt(run: RunState, a: AttemptState): number {
  let latest = run.startedAt ?? run.createdAt ?? 0;
  if (a.submittedAt !== undefined && a.submittedAt > latest) latest = a.submittedAt;
  for (const v of a.verdicts) {
    if (v.judgedAt > latest) latest = v.judgedAt;
  }
  for (const r of a.rejudges) {
    if (r.judgedAt > latest) latest = r.judgedAt;
  }
  return latest;
}

function updatedAtOfAttempt(run: RunState, a: AttemptState, _jobs: readonly JobState[]): S {
  return isoMs(updatedAtMsOfAttempt(run, a));
}

function formatGoalChecks(
  details: Readonly<Record<S, unknown>> | undefined,
  includeHidden: boolean,
): S[] {
  const raw = details?.goalChecks;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const lines: S[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const gc = entry as Record<S, unknown>;
    if (!includeHidden && gc.hidden === true) continue;
    const gid =
      typeof gc.goalId === "string" ? gc.goalId : typeof gc.id === "string" ? gc.id : "goal";
    const status = typeof gc.status === "string" ? gc.status : gc.passed === true ? "pass" : "fail";
    const detail =
      typeof gc.detail === "string" && gc.detail.trim() ? ` — ${gc.detail.trim()}` : "";
    lines.push(`- **${gid}**: ${status}${detail}`);
  }
  return lines;
}

export function renderRunSummaryMarkdown(
  run: RunState,
  attempts: readonly AttemptState[],
  jobs: readonly JobState[],
): S {
  const counts: Record<S, number> = {
    promoted: 0,
    judged: 0,
    held: 0,
    submitted: 0,
    declined: 0,
    invalidated: 0,
    aborted: 0,
  };
  for (const a of attempts) counts[a.status] = (counts[a.status] ?? 0) + 1;

  const lines: S[] = [
    `# Run ${run.runId} — Attempt Log Summary`,
    "",
    `- **Campaign:** ${run.campaignId}`,
    `- **Mode:** ${run.mode}`,
    `- **Status:** ${run.status}`,
    `- **Judge Epoch:** ${run.judgeEpoch ?? 1}`,
    `- **Champion:** ${run.championAttemptId ?? "none"}`,
  ];
  if (run.mode === "goal") {
    lines.push(
      `- **Goal Frontier:** ${run.frontierAttemptId ?? "none"} (${run.frontierStage ?? "none"})`,
    );
    if (run.frontierMetMask?.length) {
      lines.push(`- **Frontier Met Goals:** ${run.frontierMetMask.join(", ")}`);
    }
  }
  lines.push(
    `- **Attempts:** ${attempts.length} total (${counts.promoted} promoted, ${counts.judged} judged, ${counts.held} held, ${counts.invalidated} invalidated, ${counts.aborted} aborted)`,
    `- **Recorded Judge Jobs:** ${jobs.filter((j) => j.kind !== "worker_preview").length}`,
  );
  if (attempts.length > 0) {
    lines.push("", "## Attempts", "");
    for (const a of attempts) {
      const outcome = outcomeOfAttempt(a);
      const metric =
        a.verdict?.metricDelta !== undefined
          ? ` · delta=${a.verdict.metricDelta}`
          : a.verdict?.score !== undefined
            ? ` · score=${a.verdict.score}`
            : "";
      const verdictTxt = a.verdict?.summary ? ` — ${a.verdict.summary}` : "";
      const abortTxt = a.abortedReason ? ` (${a.abortedReason})` : "";
      lines.push(
        `- **${a.attemptId}** [${a.status} · ${outcome}${metric}${abortTxt}] (${a.laneId}): ${a.summary}${verdictTxt}`,
      );
    }
  }
  return lines.join("\n");
}

export function renderAttemptMarkdown(
  run: RunState,
  attempt: AttemptState,
  jobs: readonly JobState[],
  opts?: R<{ logSnippet?: S; includeHidden?: boolean }>,
): S {
  const outcome = outcomeOfAttempt(attempt);
  const nonPreviewJobs = jobs.filter((j) => j.kind !== "worker_preview");
  const latestJob =
    [...nonPreviewJobs].reverse().find((j) => j.stepResults?.length) ?? nonPreviewJobs.at(-1);
  const includeHidden = Boolean(opts?.includeHidden);

  const lines: S[] = [
    `# Attempt ${attempt.attemptId} (${outcome})`,
    "",
    `- **Run:** ${attempt.runId}`,
    `- **Campaign:** ${run.campaignId}`,
    `- **Mode:** ${run.mode}`,
    `- **Lane:** ${attempt.laneId}`,
    `- **Status:** ${attempt.status}`,
    `- **Outcome:** ${outcome}`,
    `- **Judge Epoch:** ${attempt.verdicts.at(-1)?.judgeEpoch ?? attempt.judgeEpoch ?? 1}`,
    `- **Commit:** ${attempt.commitRef}`,
  ];
  if (attempt.parentId) lines.push(`- **Parent Attempt:** ${attempt.parentId}`);
  if (attempt.baseCommitRef) lines.push(`- **Base Commit:** ${attempt.baseCommitRef}`);
  if (attempt.ideaId) lines.push(`- **Idea:** ${attempt.ideaId}`);
  if (attempt.targetGoalIds?.length) {
    lines.push(`- **Target Goals:** ${attempt.targetGoalIds.join(", ")}`);
  }
  if (attempt.judgePlugin) {
    lines.push(
      `- **Judge:** ${attempt.judgePlugin}${attempt.judgeVersion ? `@${attempt.judgeVersion}` : ""}`,
    );
  }
  if (attempt.abortedReason) lines.push(`- **Aborted Reason:** ${attempt.abortedReason}`);
  if (attempt.verdict?.score !== undefined) lines.push(`- **Score:** ${attempt.verdict.score}`);
  if (attempt.verdict?.metricDelta !== undefined) {
    lines.push(`- **Metric Delta:** ${attempt.verdict.metricDelta}`);
  }
  if (attempt.verdict?.metrics?.primary !== undefined) {
    const unit = attempt.verdict.metrics.unit ? ` ${attempt.verdict.metrics.unit}` : "";
    lines.push(`- **Primary Metric:** ${attempt.verdict.metrics.primary}${unit}`);
  }
  if (attempt.changedFiles?.length) {
    lines.push(`- **Changed Files:** ${attempt.changedFiles.join(", ")}`);
  }

  lines.push("", "## Summary", "", attempt.summary || "(no summary)");

  if (attempt.verdict) {
    lines.push(
      "",
      "## Verdict",
      "",
      attempt.verdict.summary || `Outcome: ${attempt.verdict.outcome}`,
    );
    const goalLines = formatGoalChecks(attempt.verdict.details, includeHidden);
    if (goalLines.length > 0) {
      lines.push("", "### Goal Checks", "", ...goalLines);
    }
  }

  if (latestJob) {
    lines.push(
      "",
      "## Latest Judge Job",
      "",
      `- **Job ID:** ${latestJob.jobId} (${latestJob.kind})`,
      `- **Status:** ${latestJob.status}${latestJob.outcome ? ` · ${latestJob.outcome}` : ""}`,
    );
    if (latestJob.error) lines.push(`- **Error:** ${latestJob.error}`);
    if (latestJob.stepResults?.length) {
      lines.push("", "### Step Results", "");
      for (const sr of latestJob.stepResults) {
        const exitTxt =
          sr.exitCode !== undefined && sr.exitCode !== null ? ` (exit ${sr.exitCode})` : "";
        const durTxt = sr.durationMs !== undefined ? ` · ${sr.durationMs}ms` : "";
        const detailTxt = sr.error
          ? `\n  Error: ${sr.error}`
          : sr.detail
            ? `\n  Detail: ${sr.detail}`
            : "";
        lines.push(`- **${sr.id}** [${sr.kind}]: ${sr.outcome}${exitTxt}${durTxt}${detailTxt}`);
      }
    }
  }

  if (attempt.rejudges.length > 0 || attempt.verdicts.length > 1) {
    lines.push(
      "",
      "## Verdict History",
      "",
      `- **Verdicts:** ${attempt.verdicts.length} · **Rejudges:** ${attempt.rejudges.length}`,
    );
  }

  const rawLog = opts?.logSnippet?.trim();
  if (rawLog) {
    const clipped =
      rawLog.length > MAX_LOG_SNIPPET_CHARS
        ? `${rawLog.slice(0, MAX_LOG_SNIPPET_CHARS)}\n...[truncated]`
        : rawLog;
    lines.push("", "## Logs", "", "```text", clipped, "```");
  }

  return lines.join("\n");
}

function buildRunSummaryItem(
  state: ControlState,
  run: RunState,
  collectionId: S,
): VirtualAttemptLogItem {
  const idx = getVirtualStateIndex(state);
  const attempts = idx.attemptsByRun.get(run.runId) ?? [];
  const jobs = idx.nonPreviewJobsByRun.get(run.runId) ?? [];
  const path = `${ATTEMPT_LOG_PREFIX}/${run.runId}/summary.md`;
  const content = renderRunSummaryMarkdown(run, attempts, jobs);
  let latestMs = run.startedAt ?? run.createdAt ?? 0;
  for (const a of attempts) {
    const aMs = updatedAtMsOfAttempt(run, a);
    if (aMs > latestMs) latestMs = aMs;
  }
  return {
    itemId: path,
    collectionId,
    runId: run.runId,
    path,
    name: "summary.md",
    slot: "records",
    kind: "summary",
    virtual: true,
    title: `Run ${run.runId} Attempt Summary`,
    content,
    outcome: run.status,
    authority: authorityForKind("verdict"),
    updatedAt: isoMs(latestMs || state.lastNow),
    sizeBytes: Buffer.byteLength(content, "utf8"),
    meta: {
      virtual: true,
      runId: run.runId,
      campaignId: run.campaignId,
      mode: run.mode,
      attemptCount: attempts.length,
      judgeEpoch: run.judgeEpoch ?? 1,
    },
  };
}

function buildAttemptItem(
  state: ControlState,
  run: RunState,
  attempt: AttemptState,
  collectionId: S,
  opts?: R<{ logSnippet?: S; includeHidden?: boolean }>,
): VirtualAttemptLogItem {
  const jobs = jobsForAttempt(state, run.runId, attempt.attemptId);
  const outcome = outcomeOfAttempt(attempt);
  const path = `${ATTEMPT_LOG_PREFIX}/${run.runId}/${attempt.attemptId}.md`;
  const content = renderAttemptMarkdown(run, attempt, jobs, opts);
  const updatedAt = updatedAtOfAttempt(run, attempt, jobs);
  return {
    itemId: path,
    collectionId,
    runId: run.runId,
    attemptId: attempt.attemptId,
    path,
    name: `${attempt.attemptId}.md`,
    slot: "records",
    kind: "verdict",
    virtual: true,
    title: `Attempt ${attempt.attemptId} (${outcome})`,
    content,
    outcome,
    authority: attempt.status === "invalidated" ? 25 : authorityForKind("verdict"),
    updatedAt: updatedAt === isoMs(0) ? isoMs(state.lastNow) : updatedAt,
    sizeBytes: Buffer.byteLength(content, "utf8"),
    meta: {
      virtual: true,
      runId: run.runId,
      campaignId: run.campaignId,
      attemptId: attempt.attemptId,
      laneId: attempt.laneId,
      status: attempt.status,
      commitRef: attempt.commitRef,
      promoted: attempt.status === "promoted",
      judgeEpoch: attempt.verdicts.at(-1)?.judgeEpoch ?? attempt.judgeEpoch ?? 1,
    },
  };
}

export function projectVirtualAttemptLogItems(
  opts: R<{
    state: ControlState;
    collectionId: S;
    campaignId: S;
    runId?: S;
    includeHidden?: boolean;
  }>,
): VirtualAttemptLogItem[] {
  const idx = getVirtualStateIndex(opts.state);
  const runs = Object.values(opts.state.runs)
    .filter((r) => r.campaignId === opts.campaignId && (!opts.runId || r.runId === opts.runId))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.runId.localeCompare(b.runId));

  const out: VirtualAttemptLogItem[] = [];
  for (const run of runs) {
    out.push(buildRunSummaryItem(opts.state, run, opts.collectionId));
    const attempts = idx.attemptsByRun.get(run.runId) ?? [];
    for (const a of attempts) {
      out.push(
        buildAttemptItem(opts.state, run, a, opts.collectionId, {
          includeHidden: opts.includeHidden,
        }),
      );
    }
  }
  return out;
}

export async function getVirtualAttemptLogItem(
  opts: R<{
    state: ControlState;
    itemIdOrPath: S;
    collectionId?: S;
    campaignId?: S;
    getAttemptLogSnippet?: AttemptLogSnippetProvider;
    includeHidden?: boolean;
  }>,
): Promise<VirtualAttemptLogItem | null> {
  const parsed = parseVirtualAttemptLogId(opts.itemIdOrPath);
  if (!parsed) return null;
  const run = opts.state.runs[parsed.runId];
  if (!run) return null;
  if (opts.campaignId && run.campaignId !== opts.campaignId) return null;
  const collectionId = opts.collectionId ?? run.config.kb?.collectionId ?? "";
  if (parsed.kind === "summary") {
    return buildRunSummaryItem(opts.state, run, collectionId);
  }
  const attempt = opts.state.attempts[parsed.attemptId];
  if (!attempt || attempt.runId !== run.runId) return null;
  let logSnippet: S | undefined;
  if (opts.getAttemptLogSnippet) {
    try {
      logSnippet = await opts.getAttemptLogSnippet(run.runId, attempt.attemptId);
    } catch (err) {
      void err;
      logSnippet = undefined;
    }
  }
  return buildAttemptItem(opts.state, run, attempt, collectionId, {
    logSnippet,
    includeHidden: opts.includeHidden,
  });
}

/**
 * Metadata-only virtual attempt-log projection for `kb.tree` (zero Markdown rendering).
 * Uses `WeakMap`-cached `attemptsByRun` index and prunes outside `prefix`/`depth`.
 */
export function projectVirtualAttemptLogTreeFiles(
  opts: R<{
    state: ControlState;
    collectionId: S;
    campaignId: S;
    runId?: S;
    prefix?: S;
    depth?: number;
    includeHidden?: boolean;
  }>,
): KbTreeFileInput[] {
  const prefix = normPrefix(opts.prefix);
  if (prefix && prefix !== ATTEMPT_LOG_PREFIX && !prefix.startsWith(`${ATTEMPT_LOG_PREFIX}/`)) {
    return [];
  }
  let prefixRunId: S | undefined;
  if (prefix.startsWith(`${ATTEMPT_LOG_PREFIX}/`)) {
    const rest = prefix.slice(ATTEMPT_LOG_PREFIX.length + 1);
    const slash = rest.indexOf("/");
    // Virtual attempt logs live at depth 3 (`attempt-log/<runId>/<file>.md`); deeper prefixes have no children.
    if (slash >= 0) return [];
    prefixRunId = rest || undefined;
  }
  const effectiveRunId = opts.runId ?? prefixRunId;
  if (opts.runId && prefixRunId && opts.runId !== prefixRunId) return [];

  const idx = getVirtualStateIndex(opts.state);
  const runs: RunState[] = [];
  if (effectiveRunId) {
    const r = opts.state.runs[effectiveRunId];
    if (r && r.campaignId === opts.campaignId) runs.push(r);
  } else {
    for (const r of Object.values(opts.state.runs)) {
      if (r.campaignId === opts.campaignId) runs.push(r);
    }
    runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.runId.localeCompare(b.runId));
  }

  const rootDepth1 = prefix === "" && opts.depth === 1;
  const out: KbTreeFileInput[] = [];
  for (const run of runs) {
    const attempts = idx.attemptsByRun.get(run.runId) ?? [];
    let latestMs = run.startedAt ?? run.createdAt ?? 0;
    for (const a of attempts) {
      const aMs = updatedAtMsOfAttempt(run, a);
      if (aMs > latestMs) latestMs = aMs;
    }
    const summaryPath = `${ATTEMPT_LOG_PREFIX}/${run.runId}/summary.md`;
    out.push({
      path: summaryPath,
      itemId: summaryPath,
      kind: "summary",
      title: `Run ${run.runId} Attempt Summary`,
      virtual: true,
      updatedAt: isoMs(latestMs || opts.state.lastNow),
    });
    if (rootDepth1) continue;
    for (const a of attempts) {
      const outcome = outcomeOfAttempt(a);
      const path = `${ATTEMPT_LOG_PREFIX}/${run.runId}/${a.attemptId}.md`;
      const aMs = updatedAtMsOfAttempt(run, a);
      out.push({
        path,
        itemId: path,
        kind: "verdict",
        title: `Attempt ${a.attemptId} (${outcome})`,
        virtual: true,
        updatedAt: isoMs(aMs || opts.state.lastNow),
      });
    }
  }
  return out;
}

export function buildKbTreeEntries(
  opts: R<{ files: readonly KbTreeFileInput[]; prefix?: S; depth?: number }>,
): KbTreeEntry[] {
  const prefix = normPrefix(opts.prefix);
  const depth = Math.max(1, Math.min(16, Math.trunc(opts.depth ?? 1)));

  type FolderAcc = {
    path: S;
    name: S;
    directChildren: Set<S>;
    allVirtual: boolean;
    updatedAt?: S;
  };
  const folders = new Map<S, FolderAcc>();
  const visibleFiles: KbTreeEntry[] = [];

  const touchFolder = (folderPath: S, childName: S, isVirtual: boolean, updatedAt?: S) => {
    const cur = folders.get(folderPath);
    if (!cur) {
      const idx = folderPath.lastIndexOf("/");
      folders.set(folderPath, {
        path: folderPath,
        name: idx >= 0 ? folderPath.slice(idx + 1) : folderPath,
        directChildren: new Set([childName]),
        allVirtual: isVirtual,
        updatedAt,
      });
      return;
    }
    cur.directChildren.add(childName);
    if (!isVirtual) cur.allVirtual = false;
    if (updatedAt && (!cur.updatedAt || updatedAt > cur.updatedAt)) cur.updatedAt = updatedAt;
  };

  for (const f of opts.files) {
    if (!f.path) {
      if (prefix === "") {
        visibleFiles.push({
          path: "",
          name: f.title || `#${f.itemId}`,
          type: "file",
          itemId: f.itemId,
          kind: f.kind,
          title: f.title,
          ...(f.virtual ? { virtual: true } : {}),
          ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
          ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}),
        });
      }
      continue;
    }
    if (prefix) {
      if (!f.path.startsWith(`${prefix}/`)) continue;
    }
    const rel = prefix ? f.path.slice(prefix.length + 1) : f.path;
    const segs = rel.split("/").filter(Boolean);
    if (segs.length === 0) continue;

    const isVirt = Boolean(f.virtual);
    const maxFolderLevel = Math.min(segs.length - 1, depth);
    for (let lvl = 1; lvl <= maxFolderLevel; lvl += 1) {
      const relFolder = segs.slice(0, lvl).join("/");
      const fullFolder = prefix ? `${prefix}/${relFolder}` : relFolder;
      const nextChild = segs[lvl] ?? "";
      if (nextChild) touchFolder(fullFolder, nextChild, isVirt, f.updatedAt);
    }

    if (segs.length <= depth) {
      const leaf = segs[segs.length - 1] ?? f.path;
      visibleFiles.push({
        path: f.path,
        name: leaf,
        type: "file",
        itemId: f.itemId,
        kind: f.kind,
        title: f.title,
        ...(isVirt ? { virtual: true } : {}),
        ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
        ...(f.sizeBytes !== undefined ? { sizeBytes: f.sizeBytes } : {}),
      });
    }
  }

  const folderEntries: KbTreeEntry[] = [...folders.values()].map((acc) => ({
    path: acc.path,
    name: acc.name,
    type: "folder",
    childCount: acc.directChildren.size,
    ...(acc.allVirtual ? { virtual: true } : {}),
    ...(acc.updatedAt ? { updatedAt: acc.updatedAt } : {}),
  }));

  const parentOf = (p: S) => {
    const idx = p.lastIndexOf("/");
    return idx < 0 ? "" : p.slice(0, idx);
  };
  const all = [...folderEntries, ...visibleFiles];
  all.sort((a, b) => {
    const pa = parentOf(a.path);
    const pb = parentOf(b.path);
    if (pa !== pb) return pa.localeCompare(pb);
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return (a.itemId ?? "").localeCompare(b.itemId ?? "");
  });
  return all;
}

function makeVirtualSnippet(text: S, needles: readonly S[], maxLen = 240): S {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const low = clean.toLowerCase();
  let hit = -1;
  for (const n of needles) {
    const idx = n ? low.indexOf(n.toLowerCase()) : -1;
    if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
  }
  const start = hit > 40 ? Math.max(0, hit - 40) : 0;
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? "..." : ""}${clean.slice(start, end)}${end < clean.length ? "..." : ""}`;
}

export function searchVirtualAttemptLogs(
  opts: R<{
    query: KbCompiledQuery;
    items: readonly VirtualAttemptLogItem[];
    pathPrefix?: S;
    limit: number;
  }>,
): { candidates: MixedKbCandidate[]; itemsByKey: Map<S, VirtualAttemptLogItem> } {
  const itemsByKey = new Map<S, VirtualAttemptLogItem>();
  const candidates: MixedKbCandidate[] = [];
  if (opts.limit <= 0 || opts.items.length === 0) return { candidates, itemsByKey };

  const f = opts.query.filters;
  const reqPrefix = normPrefix(opts.pathPrefix);
  const inlinePrefixes = (f.pathPrefixes ?? []).map((p) => normPrefix(p)).filter(Boolean);
  const needles = [...opts.query.phrases, ...opts.query.terms];
  const lowExcluded = opts.query.excluded.map((e) => e.toLowerCase()).filter(Boolean);
  const lowPhrases = opts.query.phrases.map((p) => p.toLowerCase()).filter(Boolean);
  const lowTerms = opts.query.terms.map((t) => t.toLowerCase()).filter(Boolean);
  const isEmptyQuery = lowPhrases.length === 0 && lowTerms.length === 0;

  const scored: Array<{ item: VirtualAttemptLogItem; score: number }> = [];
  for (let idx = 0; idx < opts.items.length; idx += 1) {
    const item = opts.items[idx];
    if (!item) continue;
    if (reqPrefix && !pathMatchesPrefix(item.path, reqPrefix)) continue;
    if (inlinePrefixes.length > 0 && !inlinePrefixes.some((p) => pathMatchesPrefix(item.path, p))) {
      continue;
    }
    if (f.kinds?.length && !f.kinds.includes(item.kind)) continue;
    if (f.outcomes?.length && (!item.outcome || !f.outcomes.includes(item.outcome))) continue;
    if (f.slots?.length && !f.slots.includes(item.slot)) continue;

    const hayTitle = item.title.toLowerCase();
    const hayBody = item.content.toLowerCase();
    const hay = `${hayTitle}\n${hayBody}`;
    if (lowExcluded.some((ex) => hay.includes(ex))) continue;

    if (isEmptyQuery) {
      scored.push({ item, score: 1 / (1 + idx) });
      continue;
    }

    if (lowPhrases.some((ph) => !hay.includes(ph))) continue;
    let termHits = 0;
    let score = lowPhrases.length * 3;
    for (const ph of lowPhrases) {
      if (hayTitle.includes(ph)) score += 2;
    }
    for (const t of lowTerms) {
      if (hay.includes(t)) {
        termHits += 1;
        score += hayTitle.includes(t) ? 2.5 : 1;
      }
    }
    if (lowTerms.length > 0 && termHits === 0) continue;
    if (lowTerms.length > 0 && lowTerms.length <= 2 && termHits < lowTerms.length) continue;
    if (lowTerms.length >= 3 && termHits < Math.min(2, lowTerms.length)) continue;
    scored.push({ item, score: score * (item.authority / 100) });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.item.updatedAt.localeCompare(a.item.updatedAt) ||
      a.item.itemId.localeCompare(b.item.itemId),
  );

  for (const { item, score } of scored.slice(0, opts.limit)) {
    itemsByKey.set(item.itemId, item);
    candidates.push({
      key: item.itemId,
      score,
      snippet: makeVirtualSnippet(item.content, needles),
      headingPath: item.title,
    });
  }
  return { candidates, itemsByKey };
}
