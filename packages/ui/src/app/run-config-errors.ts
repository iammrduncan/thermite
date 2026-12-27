import { capabilityMatches, type PolicyGrant } from "@thermite/core/policy";
import type * as Api from "./api.ts";
import { isAllEditablePaths, parseEditablePathsInput } from "./campaign-draft.ts";

export type ConfigErrorKind = "editable_paths" | "build_loop" | "invalid_yaml" | "epoch_baseline";
export type ConfigFocusSection =
  "paths" | "commands" | "runtime" | "limits" | "yaml" | "history" | "compute";

export interface PathChipSuggestion {
  readonly label: string;
  readonly pattern: string;
  readonly kind: "file" | "dir" | "all";
}

export interface DetectedConfigError {
  readonly kind: ConfigErrorKind;
  readonly code: string;
  readonly summary: string;
  readonly ctaLabel: string;
  readonly focusSection: ConfigFocusSection;
  readonly needId?: string;
  readonly disallowedPaths: readonly string[];
  readonly pathChips: readonly PathChipSuggestion[];
}

export interface CloneCampaignPayload {
  readonly yaml: string;
  readonly name?: string;
  readonly repoUrl?: string;
  readonly sourceRunId?: string;
}

export const CLONE_DRAFT_STORAGE_KEY = "thermite:clone-campaign-draft";

const MODEL_ERR_HINT_RE =
  /model_not_found|no_model|no_provider|provider_auth|invalid_model|unsupported_effort|no enabled.*provider|provider auth failed/i;
const DISALLOWED_PATHS_RE =
  /disallowed editable path(?:\(s\)|s)?\s*:\s*([^\n]+?)(?:\s*\((?:allowed|editable_paths)[^)]*\)|\s*[;—]|$)/i;
const INVALID_YAML_RE =
  /invalid[_ ]yaml|missing[_ ]campaign|failed to parse.*yaml|yaml parse error|manifest.*invalid/i;
const VALID_SECTIONS = new Set<ConfigFocusSection>([
  "paths",
  "commands",
  "runtime",
  "limits",
  "yaml",
  "history",
  "compute",
]);

export function parseConfigQueryParam(raw: string | undefined | null): ConfigFocusSection | null {
  const clean = raw?.trim().toLowerCase() ?? "";
  return VALID_SECTIONS.has(clean as ConfigFocusSection) ? (clean as ConfigFocusSection) : null;
}

export function extractDisallowedPaths(text: string): string[] {
  if (!text) return [];
  const match = DISALLOWED_PATHS_RE.exec(text);
  const rawList = match?.[1]?.trim();
  if (!rawList) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of rawList.split(",")) {
    const cleaned = part
      .trim()
      .replace(/^[`'"]+|[`'".,;]+$/g, "")
      .replace(/^\.\//, "");
    if (!cleaned || cleaned.includes(" ") || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function buildPathChipSuggestions(
  disallowedPaths: readonly string[],
  currentPaths: readonly string[] = [],
): PathChipSuggestion[] {
  const existing = new Set(currentPaths.map((p) => p.trim()).filter(Boolean));
  const seenPatterns = new Set<string>();
  const chips: PathChipSuggestion[] = [];

  for (const rawPath of disallowedPaths) {
    const path = rawPath.trim().replace(/^\.\//, "");
    if (!path) continue;
    if (!existing.has(path) && !seenPatterns.has(path)) {
      seenPatterns.add(path);
      chips.push({ label: `+ Add ${path}`, pattern: path, kind: "file" });
    }
    const lastSlash = path.lastIndexOf("/");
    if (lastSlash > 0) {
      const dirGlob = `${path.slice(0, lastSlash)}/**`;
      if (!existing.has(dirGlob) && !seenPatterns.has(dirGlob)) {
        seenPatterns.add(dirGlob);
        chips.push({ label: `+ Add ${dirGlob}`, pattern: dirGlob, kind: "dir" });
      }
    }
  }

  if (!isAllEditablePaths([...existing]) && !seenPatterns.has("**")) {
    chips.push({ label: "+ Allow all (**)", pattern: "**", kind: "all" });
  }
  return chips;
}

export function applyPathChipToInput(currentValue: string, pattern: string): string {
  const cleanPattern = pattern.trim();
  if (!cleanPattern) return currentValue;
  if (cleanPattern === "**") return "**";
  const current = parseEditablePathsInput(currentValue).filter((p) => p !== "**");
  if (!current.includes(cleanPattern)) current.push(cleanPattern);
  return current.join(", ");
}

function latestPauseContext(
  events: readonly Api.EventListItem[],
  msgs: readonly Api.LiveMessage[],
): { reason: string; liveSummary: string } {
  const pEv = [...events]
    .sort((a, b) => b.seq - a.seq)
    .find((e) => e.type === "run.status_changed" && e.payload.status === "paused");
  const evReason = typeof pEv?.payload.reason === "string" ? pEv.payload.reason.trim() : "";

  const live = [...msgs]
    .reverse()
    .map((m) => (m.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null))
    .find((d) => d?.type === "control.blocked" && typeof d.reason === "string");
  const liveReason = typeof live?.reason === "string" ? live.reason.trim() : "";
  const liveSummary = typeof live?.summary === "string" ? live.summary.trim() : "";

  return { reason: evReason || liveReason, liveSummary };
}

export function detectConfigError(
  run: Pick<Api.RunDetail, "status"> | null,
  needs: readonly Api.NeedSummary[],
  events: readonly Api.EventListItem[],
  liveMessages: readonly Api.LiveMessage[],
  currentEditablePaths: readonly string[] = [],
): DetectedConfigError | null {
  if (
    !run ||
    run.status === "closed" ||
    run.status === "completed" ||
    run.status === "bootstrapping" ||
    run.status === "awaiting_confirmation"
  ) {
    return null;
  }

  const openNeeds = needs.filter((n) => !n.status || n.status === "open");
  const { reason, liveSummary } =
    run.status === "paused"
      ? latestPauseContext(events, liveMessages)
      : { reason: "", liveSummary: "" };
  const reasonLower = reason.toLowerCase();

  // 1. Disallowed editable paths (`trial_err` / worktree editable_paths violation)
  const editableNeed = openNeeds.find(
    (n) =>
      n.kind !== "model_error" &&
      !MODEL_ERR_HINT_RE.test(n.summary) &&
      (/disallowed editable path/i.test(n.summary) ||
        (n.needId.includes("_trial_err_") &&
          /editable_paths|disallowed.*path|outside editable/i.test(n.summary))),
  );
  const editableText = editableNeed?.summary || liveSummary;
  if (
    editableNeed ||
    (run.status === "paused" &&
      (reasonLower === "trial_err" || /disallowed editable path/i.test(liveSummary)) &&
      /disallowed editable path|editable_paths|outside editable/i.test(editableText))
  ) {
    const summary =
      editableNeed?.summary ||
      liveSummary ||
      "Run paused because worker edits touched files outside editable_paths.";
    const disallowedPaths = extractDisallowedPaths(summary);
    return {
      kind: "editable_paths",
      code: "trial_err",
      summary,
      ctaLabel: "Edit editable paths",
      focusSection: "paths",
      ...(editableNeed ? { needId: editableNeed.needId } : {}),
      disallowedPaths,
      pathChips: buildPathChipSuggestions(disallowedPaths, currentEditablePaths),
    };
  }

  // 2. Invalid YAML / missing campaign
  const yamlNeed = openNeeds.find(
    (n) =>
      n.kind !== "model_error" &&
      !MODEL_ERR_HINT_RE.test(n.summary) &&
      (/_(?:invalid_yaml|missing_campaign|yaml|campaign)_/i.test(n.needId) ||
        INVALID_YAML_RE.test(n.summary)),
  );
  if (
    yamlNeed ||
    (run.status === "paused" &&
      (reasonLower === "invalid_yaml" || reasonLower === "missing_campaign"))
  ) {
    const code =
      reasonLower === "missing_campaign"
        ? "missing_campaign"
        : reasonLower === "invalid_yaml"
          ? "invalid_yaml"
          : "invalid_yaml";
    const summary =
      yamlNeed?.summary || liveSummary || `Run paused (${code}). Fix the campaign YAML to resume.`;
    return {
      kind: "invalid_yaml",
      code,
      summary,
      ctaLabel: "Fix campaign YAML",
      focusSection: "yaml",
      ...(yamlNeed ? { needId: yamlNeed.needId } : {}),
      disallowedPaths: [],
      pathChips: [],
    };
  }

  // 3. Epoch baseline failure
  const baselineNeed = openNeeds.find(
    (n) =>
      n.kind !== "model_error" &&
      !MODEL_ERR_HINT_RE.test(n.summary) &&
      (/_epoch_baseline_/i.test(n.needId) || /\bepoch baseline\b/i.test(n.summary)),
  );
  if (
    baselineNeed ||
    (run.status === "paused" &&
      (reasonLower === "epoch_baseline" || reasonLower === "epoch_baseline_failed"))
  ) {
    const summary =
      baselineNeed?.summary ||
      liveSummary ||
      "Epoch baseline verification failed. Edit build or evaluation commands and resume.";
    return {
      kind: "epoch_baseline",
      code: "epoch_baseline",
      summary,
      ctaLabel: "Edit build & eval",
      focusSection: "commands",
      ...(baselineNeed ? { needId: baselineNeed.needId } : {}),
      disallowedPaths: [],
      pathChips: [],
    };
  }

  // 4. Build loop / command failure loop
  const buildNeed = openNeeds.find(
    (n) =>
      n.kind === "build_loop" ||
      (n.kind === "custom" &&
        !MODEL_ERR_HINT_RE.test(n.summary) &&
        (n.needId.includes("_build_loop_") ||
          /\bidentical build\b|\bbuild loop\b/i.test(n.summary))),
  );
  if (buildNeed || (run.status === "paused" && reasonLower === "build_loop")) {
    const summary =
      buildNeed?.summary ||
      liveSummary ||
      "Run paused after repeated build or evaluation failures. Edit build & eval commands to recover.";
    return {
      kind: "build_loop",
      code: "build_loop",
      summary,
      ctaLabel: "Edit build & eval",
      focusSection: "commands",
      ...(buildNeed ? { needId: buildNeed.needId } : {}),
      disallowedPaths: [],
      pathChips: [],
    };
  }

  return null;
}

function grantInScope(grant: PolicyGrant, runId?: string, campaignId?: string): boolean {
  const { runIds, campaignIds } = grant.scope ?? {};
  const hasRun = runIds !== undefined && runId !== undefined && runIds.includes(runId);
  if (campaignIds && campaignId !== undefined && !campaignIds.includes(campaignId)) return false;
  if (runIds && (runId === undefined || !hasRun)) return false;
  return true;
}

export function canGrantEditRun(
  grant: PolicyGrant | null | undefined,
  runId?: string,
  campaignId?: string,
): boolean {
  if (!grant || grant.revoked) return false;
  if (!grantInScope(grant, runId, campaignId)) return false;
  return grant.capabilities.some((c) => capabilityMatches(c, "runs:write"));
}

export function canGrantEditJudge(
  grant: PolicyGrant | null | undefined,
  runId?: string,
  campaignId?: string,
): boolean {
  if (!grant || grant.revoked) return false;
  if (!grantInScope(grant, runId, campaignId)) return false;
  return grant.capabilities.some((c) => capabilityMatches(c, "runs:edit_judge"));
}

export function buildCloneCampaignPayload(
  yaml: string,
  opts?: { sourceName?: string; repoUrl?: string | null; sourceRunId?: string },
): CloneCampaignPayload {
  const baseName = opts?.sourceName?.trim();
  const nextName = baseName
    ? baseName.endsWith("-copy")
      ? baseName
      : `${baseName}-copy`
    : undefined;
  return {
    yaml,
    ...(nextName ? { name: nextName } : {}),
    ...(opts?.repoUrl ? { repoUrl: opts.repoUrl } : {}),
    ...(opts?.sourceRunId ? { sourceRunId: opts.sourceRunId } : {}),
  };
}

export function saveCloneCampaignDraft(payload: CloneCampaignPayload): void {
  try {
    if (typeof window !== "undefined") {
      window.sessionStorage.setItem(CLONE_DRAFT_STORAGE_KEY, JSON.stringify(payload));
    }
  } catch {
    // Ignore unavailable storage (e.g. private browsing restrictions).
  }
}

export function consumeCloneCampaignDraft(): CloneCampaignPayload | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.sessionStorage.getItem(CLONE_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(CLONE_DRAFT_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<CloneCampaignPayload> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.yaml !== "string") return null;
    return {
      yaml: parsed.yaml,
      ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
      ...(typeof parsed.repoUrl === "string" ? { repoUrl: parsed.repoUrl } : {}),
      ...(typeof parsed.sourceRunId === "string" ? { sourceRunId: parsed.sourceRunId } : {}),
    };
  } catch {
    return null;
  }
}

export interface PendingCampaignRevisionInfo {
  readonly revision: number;
  readonly judgeEpoch: number;
  readonly changedFields: readonly string[];
  readonly activeRevision: number;
}

export function detectPendingCampaignRevision(
  run: Pick<
    Api.RunDetail,
    "status" | "campaignRevision" | "activeCampaignRevision" | "judgeEpoch"
  > | null,
  attempts: readonly Pick<Api.AttemptSummary, "campaignRevision">[],
  events: readonly Api.EventListItem[],
): PendingCampaignRevisionInfo | null {
  if (run?.status !== "running") return null;
  const rev = run.campaignRevision ?? 0;
  if (rev <= 0) return null;

  const latestUpdate = [...events]
    .sort((a, b) => b.seq - a.seq)
    .find((e) => e.type === "run.campaign_updated");
  if (!latestUpdate) return null;

  const applyMode =
    typeof latestUpdate.payload.applyMode === "string" ? latestUpdate.payload.applyMode : "";
  if (applyMode !== "next_attempt") return null;
  if (latestUpdate.payload.epochBumped === true) return null;

  if (
    events.some(
      (e) =>
        e.seq > latestUpdate.seq &&
        e.type === "run.status_changed" &&
        e.payload.status === "running",
    )
  ) {
    return null;
  }

  if (
    events.some(
      (e) =>
        e.type === "run.epoch_baseline_recorded" &&
        typeof e.payload.campaignRevision === "number" &&
        e.payload.campaignRevision >= rev,
    )
  ) {
    return null;
  }

  const latestAttemptRev = attempts.reduce((max, a) => Math.max(max, a.campaignRevision ?? 0), 0);
  if (latestAttemptRev >= rev) return null;

  let activeRevision: number;
  if (typeof run.activeCampaignRevision === "number") {
    if (run.activeCampaignRevision >= rev) return null;
    activeRevision = run.activeCampaignRevision;
  } else {
    if (latestAttemptRev === 0) return null;
    activeRevision = latestAttemptRev;
  }

  const changedFields = Array.isArray(latestUpdate.payload.changedFields)
    ? latestUpdate.payload.changedFields.filter((f): f is string => typeof f === "string")
    : [];
  return {
    revision: rev,
    judgeEpoch: run.judgeEpoch ?? 1,
    changedFields,
    activeRevision,
  };
}
