import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { CampaignManifestPatch, InputOf } from "@thermite/core/api";
import {
  applyCampaignManifestPatch,
  buildUnifiedDiff,
  type CampaignDiffClassification,
  type CampaignExtensionOverride,
  type CampaignExtensions,
  type CampaignManifest,
  classifyCampaignDiff,
  parseCampaignYaml,
  parseSimpleYaml,
  patchCampaignYamlTopLevel,
} from "@thermite/core/campaign";
import type { ThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  GitForkIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Api from "./api.ts";
import {
  CommandsAndScoreFields,
  EditablePathsField,
  GitSyncFields,
  GoalListEditor,
  type GoalRowDraft,
  GuardMetricListEditor,
  MetricSpecListEditor,
  ReadableCollectionsPicker,
  RuntimeFields,
} from "./CampaignFields.tsx";
import {
  createRuntimeDraft,
  filterCampaignReadableCollections,
  type GitSyncMode,
  GUARD_OPS,
  type GuardDraft,
  goalRowDraftToSpec,
  isAllEditablePaths,
  type MetricDraft,
  mergeRuntimeSlotIntoDraft,
  nextRowKey,
  parseEditablePathsInput,
  type RuntimeDraft,
  runtimeDraftToInput,
  runtimeDraftToSlotSpec,
  runtimeSpecToDraft,
  STANDARD_DEVICE_POOLS,
} from "./campaign-draft.ts";
import * as MP from "./ModelPicker.tsx";
import {
  normalizeCampaignExtensions,
  PluginErrorBoundary,
  PluginSlot,
  usePluginSlots,
} from "./plugin-bridge.ts";
import { FractionalPoolAllocator } from "./ResourceAllocationPicker.tsx";
import {
  buildCloneCampaignPayload,
  buildPathChipSuggestions,
  type ConfigFocusSection,
  canGrantEditJudge,
  canGrantEditRun,
  type DetectedConfigError,
  type PendingCampaignRevisionInfo,
  saveCloneCampaignDraft,
} from "./run-config-errors.ts";
import { formatRunMode } from "./ui.tsx";

type EditTab = "structured" | "yaml" | "history";
type ReadOnlyTab = "overview" | "yaml" | "history";

const APPLY_OPTS: readonly { value: Api.ModelApplyMode; label: string }[] = [
  { value: "next_attempt", label: "Graceful drain (next attempt)" },
  { value: "apply_now", label: "Cancel turn & apply now" },
];

const SCALE_DOWN_OPTS: readonly { value: Api.ModelApplyMode; label: string }[] = [
  { value: "next_attempt", label: "Graceful drain (next attempt)" },
  { value: "apply_now", label: "Abort removed & apply now" },
];

const SYSTEM1_MODE_OPTS: readonly { value: "off" | "prejudge" | "replace"; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "prejudge", label: "Pre-judge" },
  { value: "replace", label: "Replace" },
];

const ANSWER_GRADE_OPTS: readonly { value: "" | Api.AnswerGrade; label: string }[] = [
  { value: "", label: "Default" },
  { value: "minimal", label: "Minimal" },
  { value: "solid", label: "Solid" },
  { value: "thorough", label: "Thorough" },
  { value: "verified", label: "Verified" },
];

const QUESTION_KIND_OPTS: readonly { value: Api.ResearchQuestionKind; label: string }[] = [
  { value: "question", label: "Question" },
  { value: "hypothesis", label: "Hypothesis" },
  { value: "claim", label: "Claim" },
];

const RESEARCH_OUTPUT_OPTS: readonly {
  value: "" | "paper" | "report" | "brief" | "notes";
  label: string;
}[] = [
  { value: "", label: "Default (paper)" },
  { value: "paper", label: "Paper" },
  { value: "report", label: "Report" },
  { value: "brief", label: "Brief" },
  { value: "notes", label: "Notes" },
];

export type RunConfigFocusSection = ConfigFocusSection | "compute" | "git";

export interface ResearchQuestionRowDraft {
  readonly key: string;
  readonly id: string;
  readonly text: string;
  readonly kind: Api.ResearchQuestionKind;
  readonly targetGrade: "" | Api.AnswerGrade;
}

export type System1ConfigDraft = Readonly<{
  mode: "off" | "prejudge" | "replace";
  target: "reviewer" | "auditor" | "both";
  judgeId: string;
  passThreshold: string;
  failThreshold: string;
}>;

export function buildCampaignExtensionsPatch(
  prev: CampaignExtensions | undefined,
  nextRaw: CampaignExtensions | null | undefined,
): CampaignManifestPatch["extensions"] {
  const normalized = normalizeCampaignExtensions(nextRaw);
  if (!normalized) return null;
  const out: Record<string, CampaignExtensionOverride | null> = {};
  for (const slug of Object.keys(prev ?? {})) {
    if (!(slug in normalized)) out[slug] = null;
  }
  for (const [slug, cfg] of Object.entries(normalized)) {
    out[slug] = cfg;
  }
  return out;
}

export function isExtensionsOnlyDiff(
  diffInfo: Pick<CampaignDiffClassification, "changed" | "changedFields"> | null | undefined,
): boolean {
  return Boolean(
    diffInfo?.changed &&
      diffInfo.changedFields.length > 0 &&
      diffInfo.changedFields.every((f) => f === "extensions" || f.startsWith("extensions.")),
  );
}

export function buildRunCampaignUpdateInput(
  input: Readonly<{
    runId: string;
    editTab: EditTab;
    workingYaml: string;
    baseExtensions: CampaignExtensions | undefined;
    nextExtensions: CampaignExtensions | undefined;
    diffInfo: Pick<CampaignDiffClassification, "changed" | "changedFields"> | null;
    expectedRevision: number;
    applyMode: Api.ModelApplyMode;
    reason?: string;
    dryRun?: boolean;
    confirmComparabilityBreak?: boolean;
    calibrateAA?: boolean;
    resume?: boolean;
    resolveBlockingNeeds?: boolean;
  }>,
): InputOf<"runs.update_campaign"> {
  const useExtensionsPatch = input.editTab === "structured" && isExtensionsOnlyDiff(input.diffInfo);
  return {
    runId: input.runId,
    ...(useExtensionsPatch
      ? {
          patch: {
            extensions: buildCampaignExtensionsPatch(input.baseExtensions, input.nextExtensions),
          },
        }
      : { yaml: input.workingYaml }),
    expectedRevision: input.expectedRevision,
    applyMode: input.applyMode,
    ...(input.dryRun ? { dryRun: true } : {}),
    ...(input.confirmComparabilityBreak ? { confirmComparabilityBreak: true } : {}),
    ...(input.calibrateAA ? { calibrateAA: true } : {}),
    ...(input.resume ? { resume: true } : {}),
    ...(input.resolveBlockingNeeds ? { resolveBlockingNeeds: true } : {}),
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
  };
}

export function manifestToResearchQuestionDrafts(
  m: Pick<CampaignManifest, "questions" | "research">,
): ResearchQuestionRowDraft[] {
  const normalized = Api.normalizeManifestResearchQuestions(m);
  return normalized.map((q) => ({
    key: nextRowKey("rq"),
    id: q.id,
    text: q.text,
    kind: q.kind ?? "question",
    targetGrade: q.targetGrade ?? "",
  }));
}

export function researchQuestionDraftsToSpecs(
  rows: readonly ResearchQuestionRowDraft[],
): Api.ResearchQuestionSpec[] {
  const out: Api.ResearchQuestionSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (!r) continue;
    const text = r.text.trim();
    if (!text) continue;
    let qid = r.id.trim() || `q${i + 1}`;
    let suffix = 1;
    while (seen.has(qid)) {
      suffix += 1;
      qid = `${r.id.trim() || `q${i + 1}`}_${suffix}`;
    }
    seen.add(qid);
    out.push({
      id: qid,
      text,
      kind: r.kind,
      ...(r.targetGrade ? { targetGrade: r.targetGrade } : {}),
    });
  }
  return out;
}

export function manifestToSystem1Draft(judge: CampaignManifest["judge"]): System1ConfigDraft {
  const s1 = judge?.system1;
  if (!s1) {
    return {
      mode: "off",
      target: "reviewer",
      judgeId: "",
      passThreshold: "",
      failThreshold: "",
    };
  }
  return {
    mode: s1.mode,
    target: s1.target,
    judgeId: s1.judgeId ?? "",
    passThreshold: s1.passThreshold !== undefined ? String(s1.passThreshold) : "",
    failThreshold: s1.failThreshold !== undefined ? String(s1.failThreshold) : "",
  };
}

export function buildSystem1JudgePatch(
  currentJudge: CampaignManifest["judge"],
  draft: System1ConfigDraft,
): { ok: true; judge: CampaignManifestPatch["judge"] } | { ok: false; error: string } {
  if (draft.mode === "off") {
    if (currentJudge?.hidden) {
      return { ok: true, judge: { hidden: currentJudge.hidden } };
    }
    return { ok: true, judge: null };
  }
  const passRaw = draft.passThreshold.trim();
  const failRaw = draft.failThreshold.trim();
  const passThreshold = passRaw ? Number(passRaw) : undefined;
  const failThreshold = failRaw ? Number(failRaw) : undefined;
  if (
    passThreshold !== undefined &&
    (!Number.isFinite(passThreshold) || passThreshold < 0 || passThreshold > 1)
  ) {
    return { ok: false, error: "System-1 passThreshold must be a number between 0 and 1." };
  }
  if (
    failThreshold !== undefined &&
    (!Number.isFinite(failThreshold) || failThreshold < 0 || failThreshold > 1)
  ) {
    return { ok: false, error: "System-1 failThreshold must be a number between 0 and 1." };
  }
  if (passThreshold !== undefined && failThreshold !== undefined && failThreshold > passThreshold) {
    return { ok: false, error: "System-1 failThreshold cannot exceed passThreshold." };
  }
  const system1 = {
    mode: draft.mode,
    target: draft.target,
    ...(draft.judgeId.trim() ? { judgeId: draft.judgeId.trim() } : {}),
    ...(passThreshold !== undefined ? { passThreshold } : {}),
    ...(failThreshold !== undefined ? { failThreshold } : {}),
  };
  return {
    ok: true,
    judge: {
      ...(currentJudge?.hidden ? { hidden: currentJudge.hidden } : {}),
      system1,
    },
  };
}

export function LaneScaleDownSelector({
  fromLanes,
  toLanes,
  applyMode,
  disabled = false,
  onChange,
}: {
  fromLanes: number;
  toLanes: number;
  applyMode: Api.ModelApplyMode;
  disabled?: boolean;
  onChange: (next: Api.ModelApplyMode) => void;
}) {
  return (
    <div
      data-testid="config-lane-scaledown-selector"
      className="flex flex-col gap-2 rounded-md border border-border bg-sidebar/50 p-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          Scale-down transition ({fromLanes} → {toLanes} lanes)
        </span>
        <span className="font-mono text-[11px] text-quiet">Tier 1 · live topology reconcile</span>
      </div>
      <M.Segmented
        small
        label="Lane scale-down mode"
        options={SCALE_DOWN_OPTS}
        chosen={applyMode}
        onChoose={(next) => {
          if (!disabled) onChange(next);
        }}
      />
      <p className="text-[11px] text-quiet">
        {applyMode === "next_attempt"
          ? "Removed lanes finish their current attempt cleanly and stop without restarting active lanes."
          : "Removed lanes abort immediately while remaining lanes keep running undisturbed."}
      </p>
    </div>
  );
}

export function System1JudgeFields({
  idPrefix,
  draft,
  disabled = false,
  validationError,
  onChange,
}: {
  idPrefix: string;
  draft: System1ConfigDraft;
  disabled?: boolean;
  validationError?: string;
  onChange: (next: System1ConfigDraft) => void;
}) {
  return (
    <div data-testid="config-system1-section" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="text-xs font-semibold text-foreground">System-1 Decision Judge</span>
            <p className="text-[11px] text-quiet">
              Optional fast decision judge plugin (<span className="font-mono">prejudge</span>{" "}
              cascade or fail-closed <span className="font-mono">replace</span>).
            </p>
          </div>
          <M.Segmented
            small
            label="System-1 Decision Judge mode"
            options={SYSTEM1_MODE_OPTS}
            chosen={draft.mode}
            onChoose={(mode) => {
              if (!disabled) onChange({ ...draft, mode });
            }}
          />
        </div>
      </div>

      {draft.mode !== "off" && (
        <div className="flex flex-col gap-3 rounded-md border border-border bg-background p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-s1-target`}
                className="text-xs font-semibold text-foreground"
              >
                Target role
              </label>
              <M.Select
                id={`${idPrefix}-s1-target`}
                data-testid="config-system1-target"
                value={draft.target}
                disabled={disabled}
                onChange={(e) =>
                  onChange({
                    ...draft,
                    target: e.target.value as "reviewer" | "auditor" | "both",
                  })
                }
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="reviewer">Reviewer</P.NativeSelectOption>
                <P.NativeSelectOption value="auditor">Auditor</P.NativeSelectOption>
                <P.NativeSelectOption value="both">
                  Both (Reviewer &amp; Auditor)
                </P.NativeSelectOption>
              </M.Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-s1-judge-id`}
                className="text-xs font-semibold text-foreground"
              >
                Judge plugin ID (optional)
              </label>
              <M.TextInput
                id={`${idPrefix}-s1-judge-id`}
                data-testid="config-system1-judge-id"
                placeholder="e.g. decision-s1"
                value={draft.judgeId}
                disabled={disabled}
                onChange={(e) => onChange({ ...draft, judgeId: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:h-7 sm:text-xs"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-s1-pass`}
                className="text-xs font-semibold text-foreground"
              >
                Pass threshold (0..1)
              </label>
              <M.TextInput
                id={`${idPrefix}-s1-pass`}
                data-testid="config-system1-pass-threshold"
                inputMode="decimal"
                placeholder="0.85"
                value={draft.passThreshold}
                disabled={disabled}
                onChange={(e) => onChange({ ...draft, passThreshold: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:h-7 sm:text-xs"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-s1-fail`}
                className="text-xs font-semibold text-foreground"
              >
                Fail threshold (0..1)
              </label>
              <M.TextInput
                id={`${idPrefix}-s1-fail`}
                data-testid="config-system1-fail-threshold"
                inputMode="decimal"
                placeholder="0.15"
                value={draft.failThreshold}
                disabled={disabled}
                onChange={(e) => onChange({ ...draft, failThreshold: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:h-7 sm:text-xs"
              />
            </div>
          </div>

          {validationError && <p className="text-xs font-medium text-wrong">{validationError}</p>}

          {draft.mode === "replace" && (
            <M.Callout tone="neutral" className="px-2.5 py-2">
              <span className="text-[11px] leading-relaxed text-soft">
                Fail-closed replace mode: deterministic hidden checks always run first, uncertain
                scores or plugin errors fail closed (<span className="font-mono">audit_hold</span> /{" "}
                <span className="font-mono">fail</span>), and{" "}
                <span className="font-mono">calibrateAA()</span> verification is required.
              </span>
            </M.Callout>
          )}
        </div>
      )}
    </div>
  );
}

export function ResearchQuestionListEditor({
  items,
  disabled = false,
  onChange,
}: {
  items: readonly ResearchQuestionRowDraft[];
  disabled?: boolean;
  onChange: (next: ResearchQuestionRowDraft[]) => void;
}) {
  const update = (idx: number, patch: Partial<ResearchQuestionRowDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const add = () =>
    onChange([
      ...items,
      {
        key: nextRowKey("rq"),
        id: `q${items.length + 1}`,
        text: "",
        kind: "question",
        targetGrade: "",
      },
    ]);

  return (
    <div data-testid="config-research-questions-editor" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground">
            Research questions ({items.length})
          </span>
          <span className="ml-2 text-[11px] text-quiet">
            Graded independently by Reviewer (Unanswered → Verified)
          </span>
        </div>
        <P.Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={disabled}
          onClick={add}
          className="h-6 gap-1 px-2 text-xs text-brand-accent"
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          Add question
        </P.Button>
      </div>
      {items.length > 0 && (
        <div className="flex flex-col gap-2">
          {items.map((item, idx) => (
            <div
              key={item.key}
              className="grid grid-cols-1 items-center gap-2 rounded-md border border-border bg-background p-2 sm:grid-cols-[minmax(0,1.6fr)_110px_112px_28px]"
            >
              <M.TextInput
                aria-label={`Research question ${idx + 1}`}
                placeholder="Question, hypothesis, or claim to investigate..."
                value={item.text}
                disabled={disabled}
                onChange={(e) => update(idx, { text: e.target.value })}
                className="h-8 max-w-none text-base sm:h-7 sm:text-xs"
              />
              <M.Select
                aria-label={`Question kind ${idx + 1}`}
                value={item.kind}
                disabled={disabled}
                onChange={(e) => update(idx, { kind: e.target.value as Api.ResearchQuestionKind })}
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
              >
                {QUESTION_KIND_OPTS.map((opt) => (
                  <P.NativeSelectOption key={opt.value} value={opt.value}>
                    {opt.label}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <M.Select
                aria-label={`Target grade ${idx + 1}`}
                value={item.targetGrade}
                disabled={disabled}
                onChange={(e) =>
                  update(idx, { targetGrade: e.target.value as "" | Api.AnswerGrade })
                }
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
              >
                {ANSWER_GRADE_OPTS.map((opt) => (
                  <P.NativeSelectOption key={opt.value || "default"} value={opt.value}>
                    {opt.label}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <button
                type="button"
                disabled={disabled}
                onClick={() => remove(idx)}
                aria-label={`Remove question ${idx + 1}`}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function safeParseRawObject(yaml: string): Record<string, unknown> | undefined {
  try {
    const raw = parseSimpleYaml(yaml);
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function manifestToMetricDrafts(
  items: readonly Api.MetricSpec[] | undefined,
  prefix: string,
): MetricDraft[] {
  return (items ?? []).map((m) => ({
    key: nextRowKey(prefix),
    metric: m.metric,
    direction: m.direction ?? "min",
    unit: m.unit ?? "",
    label: m.label ?? "",
  }));
}

function manifestToGuardDrafts(items: readonly Api.GuardMetric[] | undefined): GuardDraft[] {
  return (items ?? []).map((g) => ({
    key: nextRowKey("grd"),
    metric: g.metric,
    op: g.op,
    value: String(g.value),
    label: g.label ?? "",
  }));
}

function manifestToGoalDrafts(items: readonly Api.BootstrapGoalSpec[] | undefined): GoalRowDraft[] {
  return (items ?? []).map((g) => ({
    key: nextRowKey("goal"),
    id: g.id,
    run: g.run,
    metric: g.metric ?? "",
    op: g.op ?? "",
    value: g.value !== undefined ? String(g.value) : "",
    review: Boolean(g.review),
    ...(g.kind ? { kind: g.kind } : {}),
    ...(g.hidden ? { hidden: true } : {}),
    ...(g.watchPaths?.length ? { watchPaths: g.watchPaths.join(", ") } : {}),
    ...(g.rubric ? { rubric: g.rubric } : {}),
  }));
}

function parseOptionalPosNum(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseOptionalNonNegNum(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseOptionalPosInt(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number.parseInt(t, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function tierTone(tier: string): M.Tone {
  if (tier === "judge") return "needs";
  if (tier === "immutable") return "wrong";
  if (tier === "scope" || tier === "runtime") return "working";
  return "none";
}

function tierLabel(tier: string): string {
  switch (tier) {
    case "runtime":
      return "Tier 1 · Runtime";
    case "scope":
      return "Tier 2 · Scope";
    case "judge":
      return "Tier 3 · Judge";
    case "immutable":
      return "Tier 4 · Immutable";
    case "bootstrap":
      return "Bootstrap";
    case "initial":
      return "Initial";
    default:
      return tier;
  }
}

interface RevisionSnapshot {
  yaml: string;
  prevYaml?: string;
}

function buildRevisionSnapshots(
  events: readonly Api.EventListItem[],
  currentRev: number,
  currentYaml: string,
): Map<number, RevisionSnapshot> {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const byRev = new Map<number, string>();
  let lastYaml = "";
  let nextInferredRev = 1;

  for (const ev of sorted) {
    if (ev.type === "run.created") {
      const y = typeof ev.payload.campaignYaml === "string" ? ev.payload.campaignYaml : "";
      if (y) {
        byRev.set(0, y);
        lastYaml = y;
      }
    } else if (ev.type === "run.bootstrap_confirmed") {
      const y = typeof ev.payload.yaml === "string" ? ev.payload.yaml : "";
      if (y) {
        byRev.set(0, y);
        lastYaml = y;
      }
    } else if (ev.type === "run.campaign_updated") {
      const y = typeof ev.payload.yaml === "string" ? ev.payload.yaml : "";
      const rev =
        typeof ev.payload.revision === "number" && Number.isInteger(ev.payload.revision)
          ? ev.payload.revision
          : nextInferredRev;
      nextInferredRev = Math.max(nextInferredRev, rev + 1);
      if (y) {
        byRev.set(rev, y);
        lastYaml = y;
      }
    }
  }

  if (currentYaml && !byRev.has(currentRev)) {
    byRev.set(currentRev, currentYaml);
  }
  if (!lastYaml && currentYaml && currentRev === 0) {
    byRev.set(0, currentYaml);
  }

  const orderedRevs = [...byRev.keys()].sort((a, b) => a - b);
  const out = new Map<number, RevisionSnapshot>();
  let prev: string | undefined;
  for (const rev of orderedRevs) {
    const yaml = byRev.get(rev) ?? "";
    out.set(rev, { yaml, ...(prev !== undefined ? { prevYaml: prev } : {}) });
    prev = yaml;
  }
  return out;
}

export function RunConfigSheet({
  open,
  onOpenChange,
  runId,
  run,
  client,
  grant,
  events,
  providers,
  catalog,
  configError,
  pendingConfigRev,
  initialFocusSection,
  gitPanel,
  onSaved,
  onNavigate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runId: string;
  run: Api.RunDetail;
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
  events: readonly Api.EventListItem[];
  providers: readonly Api.ProviderRecord[];
  catalog?: readonly Api.ProviderCatalogItem[];
  configError?: DetectedConfigError | null;
  pendingConfigRev?: PendingCampaignRevisionInfo | null;
  initialFocusSection?: RunConfigFocusSection | null;
  gitPanel?: ReactNode;
  onSaved: (result: Api.UpdateRunCampaignResult, applyMode: Api.ModelApplyMode) => void;
  onNavigate?: (hash: string) => void;
}) {
  const id = useId();
  const artifactSlots = usePluginSlots("runtime.artifacts");
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [campaign, setCampaign] = useState<Api.RunCampaignInfo | null>(null);
  const [machines, setMachines] = useState<readonly Api.MachineSummary[]>([]);
  const [runsList, setRunsList] = useState<readonly Api.RunSummary[]>([]);
  const [kbCollections, setKbCollections] = useState<readonly Api.KbCollection[]>([]);

  const [editTab, setEditTab] = useState<EditTab>("structured");
  const [readOnlyTab, setReadOnlyTab] = useState<ReadOnlyTab>("overview");
  const [workingYaml, setWorkingYaml] = useState("");
  const [workingManifest, setWorkingManifest] = useState<CampaignManifest | null>(null);
  const [editablePathsText, setEditablePathsText] = useState("");
  const [secDrafts, setSecDrafts] = useState<MetricDraft[]>([]);
  const [terDrafts, setTerDrafts] = useState<MetricDraft[]>([]);
  const [guardDrafts, setGuardDrafts] = useState<GuardDraft[]>([]);
  const [goalDrafts, setGoalDrafts] = useState<GoalRowDraft[]>([]);
  const [runtimeDraft, setRuntimeDraft] = useState<RuntimeDraft>(() =>
    createRuntimeDraft({ bootstrap: false }),
  );
  const [questionDrafts, setQuestionDrafts] = useState<ResearchQuestionRowDraft[]>([]);
  const [researchPacingText, setResearchPacingText] = useState({
    minDurationMs: "",
    noProgressCooldownMs: "",
  });
  const [seedsText, setSeedsText] = useState("");
  const [minEffectText, setMinEffectText] = useState("");
  const [eqBandText, setEqBandText] = useState("");
  const [scoreTargetText, setScoreTargetText] = useState("");
  const [scoreTargetOp, setScoreTargetOp] = useState<Api.GuardOp>("<=");
  const [maxBlocksVal, setMaxBlocksVal] = useState<"4" | "6" | "8">("4");
  const [system1Draft, setSystem1Draft] = useState<System1ConfigDraft>(() =>
    manifestToSystem1Draft(undefined),
  );
  const [system1Err, setSystem1Err] = useState("");
  const [briefingText, setBriefingText] = useState("");
  const [limitsText, setLimitsText] = useState({
    timeoutMs: "",
    memoryMb: "",
    maxTurns: "",
    maxAttempts: "",
    maxDurationMs: "",
    maxSpendUsd: "",
    maxFailedAttempts: "",
  });

  const [applyMode, setApplyMode] = useState<Api.ModelApplyMode>("next_attempt");
  const [reason, setReason] = useState("");
  const [showInlineDiff, setShowInlineDiff] = useState(false);
  const [reviewStep, setReviewStep] = useState(false);
  const [dryRunPreview, setDryRunPreview] = useState<Api.UpdateRunCampaignResult | null>(null);
  const [calibrateAA, setCalibrateAA] = useState(false);
  const [confirmJudgeBreak, setConfirmJudgeBreak] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [conflictErr, setConflictErr] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [expandedRev, setExpandedRev] = useState<number | null>(null);

  const pathsInputRef = useRef<HTMLInputElement>(null);
  const commandsSectionRef = useRef<HTMLElement>(null);
  const runtimeSectionRef = useRef<HTMLDivElement>(null);
  const limitsSectionRef = useRef<HTMLDivElement>(null);
  const gitSectionRef = useRef<HTMLDivElement>(null);
  const computeSectionRef = useRef<HTMLDivElement>(null);

  const hydrateFromManifest = useCallback((yaml: string, m: CampaignManifest) => {
    setWorkingYaml(yaml);
    setWorkingManifest(m);
    setEditablePathsText(isAllEditablePaths(m.editable_paths) ? "" : m.editable_paths.join(", "));
    setSecDrafts(manifestToMetricDrafts(m.secondaryMetrics, "sec"));
    setTerDrafts(manifestToMetricDrafts(m.informationalMetrics ?? m.tertiaryMetrics, "inf"));
    setGuardDrafts(manifestToGuardDrafts(m.guards));
    setGoalDrafts(manifestToGoalDrafts(m.goals));
    const rtDraft = runtimeSpecToDraft(m.runtime ?? null, { defaultBootstrap: false });
    rtDraft.bootstrap = false;
    setRuntimeDraft(rtDraft);
    setQuestionDrafts(manifestToResearchQuestionDrafts(m));
    setResearchPacingText({
      minDurationMs:
        m.research?.minDurationMs !== undefined ? String(m.research.minDurationMs) : "",
      noProgressCooldownMs:
        m.research?.noProgressCooldownMs !== undefined
          ? String(m.research.noProgressCooldownMs)
          : "",
    });
    setSeedsText((m.seeds ?? []).join("\n"));
    setMinEffectText(m.score.minEffect !== undefined ? String(m.score.minEffect) : "");
    setEqBandText(m.score.equivalenceBand !== undefined ? String(m.score.equivalenceBand) : "");
    setScoreTargetText(m.score.target !== undefined ? String(m.score.target) : "");
    setScoreTargetOp(m.score.targetOp ?? (m.score.direction === "max" ? ">=" : "<="));
    setMaxBlocksVal(m.score.maxBlocks === 6 ? "6" : m.score.maxBlocks === 8 ? "8" : "4");
    setSystem1Draft(manifestToSystem1Draft(m.judge));
    setSystem1Err("");
    setBriefingText(m.knowledge?.briefing?.map((b) => b.content).join("\n\n") ?? "");
    setLimitsText({
      timeoutMs: m.limits?.timeoutMs !== undefined ? String(m.limits.timeoutMs) : "",
      memoryMb: m.limits?.memoryMb !== undefined ? String(m.limits.memoryMb) : "",
      maxTurns: m.limits?.maxTurns !== undefined ? String(m.limits.maxTurns) : "",
      maxAttempts: m.limits?.maxAttempts !== undefined ? String(m.limits.maxAttempts) : "",
      maxDurationMs: m.limits?.maxDurationMs !== undefined ? String(m.limits.maxDurationMs) : "",
      maxSpendUsd: m.limits?.maxSpendUsd !== undefined ? String(m.limits.maxSpendUsd) : "",
      maxFailedAttempts:
        m.limits?.maxFailedAttempts !== undefined ? String(m.limits.maxFailedAttempts) : "",
    });
  }, []);

  const loadCampaign = useCallback(async () => {
    setLoading(true);
    setLoadErr("");
    setConflictErr("");
    setSaveErr("");
    try {
      const [campRes, machRes, runsRes, kbRes] = await Promise.all([
        client.call("runs.get_campaign", { runId, includeHistory: true }),
        Api.listMachines(client, {}).catch(() => ({ machines: [] as Api.MachineSummary[] })),
        Api.listRuns(client, { archived: false, includeCost: false }).catch(() => ({
          runs: [] as Api.RunSummary[],
        })),
        client
          .call("kb.collections_list", {})
          .catch(() => ({ collections: [] as Api.KbCollection[] })),
      ]);
      setCampaign(campRes);
      setMachines(machRes.machines);
      setRunsList(runsRes.runs);
      setKbCollections(kbRes.collections);

      const parsed = parseCampaignYaml(campRes.yaml);
      if (parsed.manifest) {
        hydrateFromManifest(campRes.yaml, parsed.manifest);
      } else {
        setWorkingYaml(campRes.yaml);
        setWorkingManifest(null);
      }
      setReviewStep(false);
      setDryRunPreview(null);
      setConfirmJudgeBreak(false);
      setCalibrateAA(false);
      setReason("");
      setShowInlineDiff(false);
    } catch (e) {
      setLoadErr(Api.errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [client, hydrateFromManifest, runId]);

  useEffect(() => {
    if (!open) return;
    void loadCampaign();
    if (initialFocusSection === "yaml") {
      setEditTab("yaml");
      setReadOnlyTab("yaml");
    } else if (initialFocusSection === "history") {
      setEditTab("history");
      setReadOnlyTab("history");
    } else {
      setEditTab("structured");
      setReadOnlyTab("overview");
    }
  }, [open, loadCampaign, initialFocusSection]);

  // Focus target section once loaded
  useEffect(() => {
    if (!open || loading || !campaign) return;
    const focus = initialFocusSection ?? configError?.focusSection;
    if (focus === "paths") {
      window.requestAnimationFrame(() => pathsInputRef.current?.focus());
    } else if (focus === "commands") {
      window.requestAnimationFrame(() =>
        commandsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    } else if (focus === "runtime") {
      window.requestAnimationFrame(() =>
        (runtimeSectionRef.current ?? commandsSectionRef.current)?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        }),
      );
    } else if (focus === "limits") {
      window.requestAnimationFrame(() =>
        limitsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    } else if (focus === "git") {
      window.requestAnimationFrame(() =>
        gitSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    } else if (focus === "compute") {
      window.requestAnimationFrame(() =>
        computeSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    }
  }, [open, loading, campaign, initialFocusSection, configError?.focusSection]);

  const baseParsed = useMemo(
    () => (campaign ? parseCampaignYaml(campaign.yaml) : null),
    [campaign],
  );
  const baseManifest = baseParsed?.manifest ?? null;
  const baseRaw = useMemo(
    () => (campaign ? safeParseRawObject(campaign.yaml) : undefined),
    [campaign],
  );

  const deferredWorkingYaml = useDeferredValue(workingYaml);

  const liveParsed = useMemo(
    () => (deferredWorkingYaml ? parseCampaignYaml(deferredWorkingYaml) : null),
    [deferredWorkingYaml],
  );
  const liveRaw = useMemo(
    () => (deferredWorkingYaml ? safeParseRawObject(deferredWorkingYaml) : undefined),
    [deferredWorkingYaml],
  );
  const yamlSyntaxError =
    deferredWorkingYaml.trim().length > 0 && liveParsed && !liveParsed.manifest
      ? liveParsed.errors[0] || "Invalid campaign YAML."
      : "";

  const isTerminal =
    (campaign?.status ?? run.status) === "completed" ||
    (campaign?.status ?? run.status) === "closed";
  const grantAllowsEdit = grant ? canGrantEditRun(grant, runId, run.campaignId) : true;
  const grantAllowsJudge = grant ? canGrantEditJudge(grant, runId, run.campaignId) : true;
  const isReadOnly =
    isTerminal || (campaign ? !campaign.mutability.canEdit : false) || !grantAllowsEdit;
  const canEditJudge =
    !isReadOnly && (campaign ? campaign.mutability.canEditJudge : true) && grantAllowsJudge;
  const canClone = grantAllowsEdit;

  const diffInfo = useMemo<CampaignDiffClassification | null>(() => {
    if (!baseManifest || !liveParsed?.manifest || !campaign) return null;
    return classifyCampaignDiff(baseManifest, liveParsed.manifest, {
      attemptsCount: run.attemptsCount,
      hasCurrentEpochAttempts: campaign.mutability.hasCurrentEpochAttempts,
      hasChampion: Boolean(run.championAttemptId),
      ...(baseRaw ? { prevRaw: baseRaw } : {}),
      ...(liveRaw ? { nextRaw: liveRaw } : {}),
    });
  }, [
    baseManifest,
    liveParsed?.manifest,
    campaign,
    run.attemptsCount,
    run.championAttemptId,
    baseRaw,
    liveRaw,
  ]);

  const unifiedDiff = useMemo(() => {
    if (!campaign || deferredWorkingYaml === campaign.yaml) return "";
    return buildUnifiedDiff(campaign.yaml, deferredWorkingYaml, "thermite.yaml");
  }, [campaign, deferredWorkingYaml]);

  const isDirty = Boolean(
    !isReadOnly &&
      campaign &&
      (diffInfo ? diffInfo.changed : workingYaml.trim() !== campaign.yaml.trim()),
  );
  const hasTier4Errors = Boolean(diffInfo && diffInfo.immutableFields.length > 0);
  const isTier3 = diffInfo?.tier === "judge";
  const needsJudgeConfirm = Boolean(
    isTier3 &&
      (diffInfo?.requiresJudgeConfirmation || campaign?.mutability.requiresJudgeConfirmation),
  );
  const hasRecoveryContext = Boolean(configError && run.status === "paused");

  const currentEditablePaths = useMemo(
    () => parseEditablePathsInput(editablePathsText),
    [editablePathsText],
  );
  const dynamicPathChips = useMemo(() => {
    if (!configError?.disallowedPaths.length) return [];
    return buildPathChipSuggestions(configError.disallowedPaths, currentEditablePaths);
  }, [configError?.disallowedPaths, currentEditablePaths]);

  const applyStructuredPatch = useCallback(
    (patch: CampaignManifestPatch, topLevelKeys: readonly string[]) => {
      const current = liveParsed?.manifest ?? workingManifest;
      if (!current) return;
      try {
        const nextManifest = applyCampaignManifestPatch(current, patch);
        const nextYaml = patchCampaignYamlTopLevel(workingYaml, topLevelKeys, nextManifest);
        setWorkingManifest(nextManifest);
        setWorkingYaml(nextYaml);
        setSaveErr("");
      } catch (e) {
        setSaveErr(Api.errMsg(e));
      }
    },
    [liveParsed?.manifest, workingManifest, workingYaml],
  );

  const handleEditablePathsChange = useCallback(
    (nextText: string) => {
      setEditablePathsText(nextText);
      const list = parseEditablePathsInput(nextText);
      applyStructuredPatch({ editable_paths: isAllEditablePaths(list) ? null : list }, [
        "editable_paths",
      ]);
    },
    [applyStructuredPatch],
  );

  const handleMetricsChange = useCallback(
    (key: "secondaryMetrics" | "informationalMetrics", next: MetricDraft[]) => {
      if (key === "secondaryMetrics") setSecDrafts(next);
      else setTerDrafts(next);
      const valid = next
        .filter((m) => m.metric.trim())
        .map((m) => ({
          metric: m.metric.trim(),
          direction: m.direction,
          ...(m.unit.trim() ? { unit: m.unit.trim() } : {}),
          ...(m.label.trim() ? { label: m.label.trim() } : {}),
        }));
      applyStructuredPatch({ [key]: valid.length ? valid : null }, [key]);
    },
    [applyStructuredPatch],
  );

  const handleResearchQuestionsChange = useCallback(
    (next: ResearchQuestionRowDraft[]) => {
      setQuestionDrafts(next);
      const specs = researchQuestionDraftsToSpecs(next);
      applyStructuredPatch({ questions: specs.length ? specs : null }, ["questions"]);
    },
    [applyStructuredPatch],
  );

  const handleResearchConfigPatch = useCallback(
    (patch: Partial<NonNullable<CampaignManifest["research"]>>) => {
      const current = liveParsed?.manifest?.research ?? workingManifest?.research ?? {};
      const merged: Record<string, unknown> = { ...current, ...patch };
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k];
      }
      applyStructuredPatch(
        {
          research:
            Object.keys(merged).length > 0
              ? (merged as NonNullable<CampaignManifestPatch["research"]>)
              : null,
        },
        ["research"],
      );
    },
    [applyStructuredPatch, liveParsed?.manifest?.research, workingManifest?.research],
  );

  const handleSystem1Change = useCallback(
    (nextDraft: System1ConfigDraft) => {
      setSystem1Draft(nextDraft);
      const currentJudge = liveParsed?.manifest?.judge ?? workingManifest?.judge;
      const res = buildSystem1JudgePatch(currentJudge, nextDraft);
      if (!res.ok) {
        setSystem1Err(res.error);
        return;
      }
      setSystem1Err("");
      applyStructuredPatch({ judge: res.judge }, ["judge"]);
    },
    [applyStructuredPatch, liveParsed?.manifest?.judge, workingManifest?.judge],
  );

  const handleGuardsChange = useCallback(
    (next: GuardDraft[]) => {
      setGuardDrafts(next);
      const valid = next
        .map((g) => ({ ...g, num: g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN }))
        .filter((g) => g.metric.trim() && Number.isFinite(g.num))
        .map((g) => ({
          metric: g.metric.trim(),
          op: g.op,
          value: g.num,
          ...(g.label.trim() ? { label: g.label.trim() } : {}),
        }));
      applyStructuredPatch({ guards: valid.length ? valid : null }, ["guards"]);
    },
    [applyStructuredPatch],
  );

  const handleGoalsChange = useCallback(
    (next: GoalRowDraft[]) => {
      setGoalDrafts(next);
      const valid = next
        .map(goalRowDraftToSpec)
        .filter((g): g is Api.BootstrapGoalSpec => g !== null);
      applyStructuredPatch({ goals: valid.length ? valid : null }, ["goals"]);
    },
    [applyStructuredPatch],
  );

  const handleLimitChange = useCallback(
    (field: keyof typeof limitsText, raw: string, parser: (s: string) => number | null) => {
      setLimitsText((prev) => ({ ...prev, [field]: raw }));
      applyStructuredPatch({ limits: { [field]: parser(raw) } }, ["limits"]);
    },
    [applyStructuredPatch],
  );

  const handleRuntimeChange = useCallback(
    (next: RuntimeDraft) => {
      const normalized = { ...next, bootstrap: false };
      setRuntimeDraft(normalized);
      const rtInput = runtimeDraftToInput(normalized, { allowBootstrap: false });
      applyStructuredPatch({ runtime: rtInput }, ["runtime"]);
    },
    [applyStructuredPatch],
  );

  const handleExtensionsChange = useCallback(
    (nextRaw: CampaignExtensions | null | undefined) => {
      const currentExts = liveParsed?.manifest?.extensions ?? workingManifest?.extensions;
      const extPatch = buildCampaignExtensionsPatch(currentExts, nextRaw);
      applyStructuredPatch({ extensions: extPatch }, ["extensions"]);
    },
    [applyStructuredPatch, liveParsed?.manifest?.extensions, workingManifest?.extensions],
  );

  const handleRevertImmutable = useCallback(() => {
    if (!baseManifest || !diffInfo?.immutableFields.length) return;
    const reverted = patchCampaignYamlTopLevel(workingYaml, diffInfo.immutableFields, baseManifest);
    const reparsed = parseCampaignYaml(reverted);
    if (reparsed.manifest) {
      hydrateFromManifest(reverted, reparsed.manifest);
    } else {
      setWorkingYaml(reverted);
    }
    setSaveErr("");
  }, [baseManifest, diffInfo?.immutableFields, hydrateFromManifest, workingYaml]);

  const handleCloneAsNew = useCallback(
    (yamlOverride?: string) => {
      const yamlToClone = yamlOverride ?? (workingYaml || campaign?.yaml || "");
      if (!yamlToClone) return;
      saveCloneCampaignDraft(
        buildCloneCampaignPayload(yamlToClone, {
          sourceName: campaign?.campaignName ?? run.campaignName,
          repoUrl: campaign?.repoUrl,
          sourceRunId: runId,
        }),
      );
      onOpenChange(false);
      if (onNavigate) onNavigate("#/campaigns/new");
      else window.location.hash = "#/campaigns/new";
    },
    [
      campaign?.campaignName,
      campaign?.repoUrl,
      campaign?.yaml,
      onNavigate,
      onOpenChange,
      run.campaignName,
      runId,
      workingYaml,
    ],
  );

  const copyYaml = useCallback((key: string, text: string) => {
    void M.copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 2000);
    });
  }, []);

  const handleSwitchEditTab = (next: string) => {
    const target = next as EditTab;
    if (editTab === "yaml" && target === "structured") {
      if (yamlSyntaxError || !liveParsed?.manifest) {
        setSaveErr(
          yamlSyntaxError || "Fix YAML syntax errors before switching to Structured mode.",
        );
        return;
      }
      hydrateFromManifest(workingYaml, liveParsed.manifest);
    }
    setEditTab(target);
    setReviewStep(false);
  };

  const handleSheetOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isDirty && !saving) {
      setConfirmDiscard(true);
      return;
    }
    onOpenChange(nextOpen);
  };

  const enterReviewStep = async () => {
    if (!campaign) return;
    setSaving(true);
    setSaveErr("");
    setConflictErr("");
    try {
      const nextExtensions = (liveParsed?.manifest ?? workingManifest)?.extensions;
      const preview = await client.call(
        "runs.update_campaign",
        buildRunCampaignUpdateInput({
          runId,
          editTab,
          workingYaml,
          baseExtensions: baseManifest?.extensions,
          nextExtensions,
          diffInfo,
          expectedRevision: campaign.revision,
          applyMode,
          dryRun: true,
          reason,
        }),
      );
      setDryRunPreview(preview);
      setConfirmJudgeBreak(false);
      setReviewStep(true);
    } catch (e) {
      if (isThermiteError(e) && e.code === "CONFLICT") {
        setConflictErr(e.message);
      } else {
        setSaveErr(Api.errMsg(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const commitSave = async (opts?: { resume?: boolean; resolveBlockingNeeds?: boolean }) => {
    if (!campaign) return;
    setSaving(true);
    setSaveErr("");
    setConflictErr("");
    try {
      const nextExtensions = (liveParsed?.manifest ?? workingManifest)?.extensions;
      const res = await client.call(
        "runs.update_campaign",
        buildRunCampaignUpdateInput({
          runId,
          editTab,
          workingYaml,
          baseExtensions: baseManifest?.extensions,
          nextExtensions,
          diffInfo,
          expectedRevision: campaign.revision,
          applyMode,
          confirmComparabilityBreak: needsJudgeConfirm,
          calibrateAA: isTier3 && calibrateAA,
          resume: opts?.resume,
          resolveBlockingNeeds: opts?.resolveBlockingNeeds,
          reason,
        }),
      );
      onSaved(res, applyMode);
      onOpenChange(false);
    } catch (e) {
      if (isThermiteError(e) && e.code === "CONFLICT") {
        setConflictErr(e.message);
      } else {
        setSaveErr(Api.errMsg(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const revisionSnapshots = useMemo(
    () => buildRevisionSnapshots(events, campaign?.revision ?? 0, campaign?.yaml ?? ""),
    [events, campaign?.revision, campaign?.yaml],
  );
  const revisionsNewestFirst = useMemo(
    () => [...(campaign?.revisions ?? [])].sort((a, b) => b.revision - a.revision),
    [campaign?.revisions],
  );

  const deviceOptions = useMemo(() => {
    const map = new Map<string, string>(STANDARD_DEVICE_POOLS.map((p) => [p.id, p.label]));
    for (const m of machines) {
      for (const d of m.devices) {
        const k = d.kind === "mps" || d.kind === "mlx" ? "metal" : d.kind;
        if (!map.has(k)) map.set(k, k);
      }
    }
    if (workingManifest?.device && !map.has(workingManifest.device)) {
      map.set(workingManifest.device, workingManifest.device);
    }
    return [...map.entries()].map(([value, label]) => ({ value, label: `${value} — ${label}` }));
  }, [machines, workingManifest?.device]);

  const activeManifest = liveParsed?.manifest ?? workingManifest ?? baseManifest;
  const activeMode = activeManifest?.mode ?? campaign?.mode ?? run.mode;
  const modeReqs =
    campaign?.modeRequirements ??
    run.modeRequirements ??
    Api.resolveModeRuntimeRequirements(activeMode);
  const matchedArtifacts = useMemo(() => {
    if (!activeManifest || modeReqs.devicePolicy === "none") return [];
    const online = machines.filter((m) => m.status === "online");
    const matched = online.filter((m) => Api.machineMatchesDevicePool(m, activeManifest.device));
    return (matched.length > 0 ? matched : online).flatMap((m) => m.artifacts ?? []);
  }, [activeManifest, machines, modeReqs.devicePolicy]);
  const activeEpoch = campaign?.judgeEpoch ?? run.judgeEpoch ?? 1;
  const activeRev = campaign?.revision ?? run.campaignRevision ?? 0;
  const hasAnyLimits = Boolean(
    limitsText.timeoutMs ||
      limitsText.memoryMb ||
      limitsText.maxTurns ||
      limitsText.maxAttempts ||
      limitsText.maxDurationMs ||
      limitsText.maxSpendUsd ||
      limitsText.maxFailedAttempts,
  );
  const baseWorkerLanes =
    baseManifest?.parallelism?.workerLanes ?? run.poolUtilization?.workerLanes ?? 1;
  const nextWorkerLanes = activeManifest?.parallelism?.workerLanes ?? 1;
  const isLaneScaleDown = nextWorkerLanes < baseWorkerLanes;
  const casesCount = activeManifest?.cases ? Object.keys(activeManifest.cases).length : 0;
  const campaignReadableKbCollections = useMemo(
    () => filterCampaignReadableCollections(kbCollections),
    [kbCollections],
  );
  const privateKbCollectionIds = useMemo(
    () => new Set(kbCollections.filter((c) => c.kind === "private").map((c) => c.collectionId)),
    [kbCollections],
  );

  const renderHistoryList = (allowLoad: boolean) => {
    if (!revisionsNewestFirst.length) {
      return (
        <M.Nothing>
          No revisions recorded yet — this run is using its initial campaign snapshot (rev{" "}
          {activeRev}
          ).
        </M.Nothing>
      );
    }
    return (
      <M.HairlineList>
        {revisionsNewestFirst.map((rev) => {
          const isExpanded = expandedRev === rev.revision;
          const snap = revisionSnapshots.get(rev.revision);
          const revDiff =
            snap && snap.prevYaml !== undefined
              ? buildUnifiedDiff(snap.prevYaml, snap.yaml, "thermite.yaml")
              : "";
          return (
            <div key={`${rev.revision}-${rev.yamlSha256}`} className="flex flex-col">
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => setExpandedRev(isExpanded ? null : rev.revision)}
                className="flex w-full cursor-pointer items-start gap-2 px-2.5 py-2.5 text-left text-xs transition-colors hover:bg-muted/50"
              >
                {isExpanded ? (
                  <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-quiet" />
                ) : (
                  <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-quiet" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="font-mono text-foreground tabular-nums">
                      rev {rev.revision}
                    </strong>
                    <span className="font-mono text-[11px] text-quiet tabular-nums">
                      Epoch {rev.judgeEpoch}
                    </span>
                    <M.Status tone={tierTone(rev.tier)}>{tierLabel(rev.tier)}</M.Status>
                    <span className="ml-auto font-mono text-[11px] text-quiet">
                      {Api.formatRelativeAge(rev.at)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-soft">
                    <span>{rev.actor.principalId}</span>
                    {rev.changedFields.length > 0 && (
                      <>
                        <span>·</span>
                        <span className="truncate">{rev.changedFields.join(", ")}</span>
                      </>
                    )}
                  </div>
                  {rev.reason && <p className="mt-1 text-xs text-soft">{rev.reason}</p>}
                </div>
              </button>
              {isExpanded && (
                <div className="flex flex-col gap-2 border-t bg-sidebar/40 px-3 py-2.5">
                  {revDiff ? (
                    <M.DiffView
                      title={`rev ${rev.revision} · thermite.yaml`}
                      diff={revDiff}
                      maxHeight="max-h-[260px]"
                    />
                  ) : snap?.yaml ? (
                    <pre className="m-0 max-h-[220px] overflow-auto rounded-md border bg-background p-2.5 font-mono text-[11px] text-foreground">
                      {snap.yaml}
                    </pre>
                  ) : (
                    <p className="text-xs text-quiet">
                      YAML snapshot diff is not cached in the recent event window (sha256:{" "}
                      <span className="font-mono">{rev.yamlSha256.slice(0, 12)}</span>).
                    </p>
                  )}
                  {allowLoad && snap?.yaml && rev.revision !== activeRev && (
                    <div className="flex justify-end">
                      <M.Act
                        type="button"
                        icon={RotateCcwIcon}
                        onClick={() => {
                          const parsed = parseCampaignYaml(snap.yaml);
                          if (parsed.manifest) {
                            hydrateFromManifest(snap.yaml, parsed.manifest);
                          } else {
                            setWorkingYaml(snap.yaml);
                          }
                          setEditTab("structured");
                          setReviewStep(false);
                        }}
                        className="h-7 px-2.5 text-xs"
                      >
                        Load into editor
                      </M.Act>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </M.HairlineList>
    );
  };

  return (
    <>
      <P.Sheet open={open} onOpenChange={handleSheetOpenChange}>
        <P.SheetContent
          side="right"
          showCloseButton={false}
          data-testid="run-config-sheet"
          className="flex h-dvh flex-col gap-0 border-l border-border bg-background p-0 data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:w-[700px] data-[side=right]:sm:max-w-[740px]"
        >
          {/* Sticky Header */}
          <div className="flex flex-none items-start justify-between gap-3 border-b bg-background px-4 py-3 sm:px-5">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <P.SheetTitle className="text-[15px] font-semibold tracking-tight text-foreground">
                  {reviewStep ? "Review & confirm" : "Config"}
                </P.SheetTitle>
                <span className="font-mono text-xs text-quiet tabular-nums">
                  rev {activeRev} · Epoch {activeEpoch}
                </span>
                <M.Status tone={Api.runTone(campaign?.status ?? run.status)}>
                  {campaign?.status ?? run.status}
                </M.Status>
                {pendingConfigRev && (
                  <P.Badge
                    variant="outline"
                    data-testid="config-sheet-queued-label"
                    title={`Config revision ${pendingConfigRev.revision} is queued and will apply after the current attempt finishes on rev ${pendingConfigRev.activeRevision}`}
                    className="border-working-edge bg-working-tint font-mono text-[10.5px] text-working tabular-nums"
                  >
                    Queued rev {pendingConfigRev.revision}
                  </P.Badge>
                )}
                {isReadOnly && (
                  <P.Badge variant="outline" className="font-mono text-[10.5px]">
                    Read-only
                  </P.Badge>
                )}
              </div>
              <P.SheetDescription className="mt-0.5 truncate text-xs text-quiet">
                {campaign?.campaignName ?? run.campaignName ?? runId} · {formatRunMode(activeMode)}
              </P.SheetDescription>
            </div>
            <button
              type="button"
              onClick={() => handleSheetOpenChange(false)}
              aria-label="Close config drawer"
              className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <XIcon className="size-4" aria-hidden="true" />
            </button>
          </div>

          {/* Pinned Recovery Error Context */}
          {configError && !reviewStep && (
            <M.Callout
              tone="wrong"
              className="flex-none rounded-none border-x-0 border-t-0 px-4 py-2.5 sm:px-5"
            >
              <span className="text-xs text-wrong">
                <strong className="font-semibold">Paused ({configError.code}):</strong>{" "}
                {configError.summary}
              </span>
            </M.Callout>
          )}

          {/* Stale Revision 409 Banner */}
          {conflictErr && (
            <div className="flex-none border-b px-4 py-2.5 sm:px-5">
              <M.Wrong said={conflictErr}>
                <M.Act
                  type="button"
                  look="plain"
                  icon={RefreshCwIcon}
                  data-testid="config-reload-latest-btn"
                  onClick={() => void loadCampaign()}
                  className="h-7 px-2.5 text-xs"
                >
                  Reload latest
                </M.Act>
              </M.Wrong>
            </div>
          )}

          {/* Subbar Tabs */}
          {!loading && !loadErr && campaign && !reviewStep && (
            <div className="no-scrollbar flex flex-none flex-wrap items-center justify-between gap-2 overflow-x-auto overflow-y-hidden border-b bg-background px-4 sm:px-5 [&_[role=tab]]:h-auto [&_[role=tab]]:min-h-[38px] [&_[role=tab]]:text-xs [&_[role=tablist]]:border-b-0">
              {isReadOnly ? (
                <M.Tabs
                  bare
                  label="Read-only config views"
                  tabs={[
                    { id: "overview", label: "Overview" },
                    { id: "yaml", label: "YAML" },
                    {
                      id: "history",
                      label: "History",
                      ...(revisionsNewestFirst.length > 0
                        ? { count: revisionsNewestFirst.length }
                        : {}),
                    },
                  ]}
                  chosen={readOnlyTab}
                  onChoose={(t) => setReadOnlyTab(t as ReadOnlyTab)}
                />
              ) : (
                <M.Tabs
                  bare
                  label="Config editor views"
                  tabs={[
                    { id: "structured", label: "Structured" },
                    { id: "yaml", label: "Raw YAML" },
                    {
                      id: "history",
                      label: "History",
                      ...(revisionsNewestFirst.length > 0
                        ? { count: revisionsNewestFirst.length }
                        : {}),
                    },
                  ]}
                  chosen={editTab}
                  onChoose={handleSwitchEditTab}
                />
              )}
              {campaign.source === "campaign_template" && (
                <span className="hidden font-mono text-[11px] text-quiet sm:inline">
                  template fallback
                </span>
              )}
            </div>
          )}

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
            {loading && <M.Loading what="Loading run configuration" />}
            {loadErr && <M.Failure said={loadErr} again={() => void loadCampaign()} />}

            {!loading && !loadErr && campaign && isReadOnly && (
              <div className="flex flex-col gap-4">
                {campaign.mutability.blockedReason && (
                  <M.Callout tone="neutral" className="px-3.5 py-2.5">
                    <span className="text-xs">{campaign.mutability.blockedReason}</span>
                  </M.Callout>
                )}

                {readOnlyTab === "overview" && (
                  <div className="flex flex-col gap-5">
                    <section className="rounded-md border bg-card p-4">
                      <h3 className="mb-3 text-xs font-semibold text-foreground">
                        Effective manifest
                      </h3>
                      <M.Facts
                        facts={[
                          {
                            label: "Run ID",
                            value: <M.CopyId id={campaign.runId} label="run ID" />,
                          },
                          {
                            label: "Campaign ID",
                            value: <M.CopyId id={campaign.campaignId} label="campaign ID" />,
                          },
                          { label: "Mode", value: formatRunMode(campaign.mode) },
                          { label: "Revision", value: <M.Mono>rev {campaign.revision}</M.Mono> },
                          {
                            label: "Judge epoch",
                            value: <M.Mono>Epoch {campaign.judgeEpoch}</M.Mono>,
                          },
                          {
                            label: "Repo",
                            value: campaign.repoUrl ? (
                              <M.Mono>{campaign.repoUrl}</M.Mono>
                            ) : (
                              "Bundled sample"
                            ),
                          },
                          ...(activeManifest
                            ? [
                                {
                                  label: "Device pool",
                                  value: <M.Mono>{activeManifest.device}</M.Mono>,
                                },
                                ...(activeManifest.runtime?.image ||
                                activeManifest.runtime?.dockerfile ||
                                activeManifest.runtime?.dockerfileInline ||
                                campaign.runtimeImageDigest
                                  ? [
                                      {
                                        label: "Runtime",
                                        value: (
                                          <M.Mono>
                                            {activeManifest.runtime?.image ??
                                              activeManifest.runtime?.dockerfile ??
                                              (activeManifest.runtime?.dockerfileInline
                                                ? "inline Dockerfile"
                                                : "default")}
                                            {campaign.runtimeImageDigest
                                              ? ` (${campaign.runtimeImageDigest.slice(0, 16)}…)`
                                              : ""}
                                          </M.Mono>
                                        ),
                                      },
                                    ]
                                  : []),
                                {
                                  label: "Editable paths",
                                  value: (
                                    <M.Mono>
                                      {isAllEditablePaths(activeManifest.editable_paths)
                                        ? "** (all files)"
                                        : activeManifest.editable_paths.join(", ")}
                                    </M.Mono>
                                  ),
                                },
                                ...(activeManifest.build
                                  ? [
                                      {
                                        label: "Build",
                                        value: <M.Mono>{activeManifest.build}</M.Mono>,
                                      },
                                    ]
                                  : []),
                                ...(activeManifest.run
                                  ? [{ label: "Run", value: <M.Mono>{activeManifest.run}</M.Mono> }]
                                  : []),
                                ...(activeManifest.check
                                  ? [
                                      {
                                        label: "Check",
                                        value: <M.Mono>{activeManifest.check}</M.Mono>,
                                      },
                                    ]
                                  : []),
                                {
                                  label: "Git sync",
                                  value: (
                                    <M.Mono>
                                      {activeManifest.git.onChampion}
                                      {activeManifest.git.branch
                                        ? ` · ${activeManifest.git.branch}`
                                        : ""}
                                    </M.Mono>
                                  ),
                                },
                                ...(activeManifest.parallelism?.workerLanes !== undefined
                                  ? [
                                      {
                                        label: "Parallelism",
                                        value: (
                                          <M.Mono>
                                            {activeManifest.parallelism.workerLanes} worker{" "}
                                            {activeManifest.parallelism.workerLanes === 1
                                              ? "lane"
                                              : "lanes"}
                                            {activeManifest.parallelism.judgeConcurrency !==
                                            undefined
                                              ? ` · ${activeManifest.parallelism.judgeConcurrency} judge`
                                              : ""}
                                          </M.Mono>
                                        ),
                                      },
                                    ]
                                  : []),
                                ...(activeManifest.judge?.system1
                                  ? [
                                      {
                                        label: "System-1 judge",
                                        value: (
                                          <M.Mono>
                                            {activeManifest.judge.system1.mode} ·{" "}
                                            {activeManifest.judge.system1.target}
                                          </M.Mono>
                                        ),
                                      },
                                    ]
                                  : []),
                                ...(activeManifest.teacherIntervalMs !== undefined
                                  ? [
                                      {
                                        label: "Teacher cadence",
                                        value: (
                                          <M.Mono>
                                            {MP.formatTeacherInterval(
                                              activeManifest.teacherIntervalMs,
                                            )}
                                          </M.Mono>
                                        ),
                                      },
                                    ]
                                  : []),
                              ]
                            : []),
                        ]}
                      />
                    </section>

                    {gitPanel && (
                      <section
                        ref={gitSectionRef}
                        data-testid="config-git-section"
                        className="rounded-md border bg-card p-4"
                      >
                        <h3 className="mb-3 text-xs font-semibold text-foreground">
                          Git &amp; Mirror
                        </h3>
                        {gitPanel}
                      </section>
                    )}

                    {campaign.epochBaseline && (
                      <section className="rounded-md border bg-card p-4">
                        <h3 className="mb-3 text-xs font-semibold text-foreground">
                          Epoch {campaign.epochBaseline.judgeEpoch} baseline
                        </h3>
                        <M.Facts
                          facts={[
                            {
                              label: "Status",
                              value: (
                                <M.Status
                                  tone={
                                    campaign.epochBaseline.status === "measured"
                                      ? "good"
                                      : campaign.epochBaseline.status === "failed"
                                        ? "wrong"
                                        : "working"
                                  }
                                >
                                  {campaign.epochBaseline.status}
                                </M.Status>
                              ),
                            },
                            {
                              label: "Base commit",
                              value: (
                                <M.CopyId
                                  id={campaign.epochBaseline.baseCommitRef}
                                  label="baseline commit"
                                />
                              ),
                            },
                            ...(campaign.epochBaseline.primary !== undefined
                              ? [
                                  {
                                    label: "Baseline primary",
                                    value: <M.Mono>{campaign.epochBaseline.primary}</M.Mono>,
                                  },
                                ]
                              : []),
                            ...(campaign.epochBaseline.noiseFloor !== undefined
                              ? [
                                  {
                                    label: "A/A noise floor",
                                    value: (
                                      <M.Mono>
                                        {(campaign.epochBaseline.noiseFloor * 100).toFixed(2)}%
                                      </M.Mono>
                                    ),
                                  },
                                ]
                              : []),
                            ...(campaign.epochBaseline.detail
                              ? [{ label: "Detail", value: campaign.epochBaseline.detail }]
                              : []),
                          ]}
                        />
                      </section>
                    )}
                  </div>
                )}

                {readOnlyTab === "yaml" && (
                  <div className="overflow-hidden rounded-md border bg-card">
                    <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2">
                      <span className="font-mono text-xs font-semibold text-foreground">
                        thermite.yaml
                      </span>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => copyYaml("ro-yaml", campaign.yaml)}
                        className="h-6 gap-1.5 px-2 text-xs"
                      >
                        {copiedKey === "ro-yaml" ? (
                          <>
                            <CheckIcon className="size-3 text-good" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <CopyIcon className="size-3" aria-hidden="true" />
                            Copy YAML
                          </>
                        )}
                      </P.Button>
                    </div>
                    <pre className="m-0 overflow-x-auto bg-sidebar/40 p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                      {campaign.yaml}
                    </pre>
                  </div>
                )}

                {readOnlyTab === "history" && renderHistoryList(false)}
              </div>
            )}

            {/* Writable Mode: Tier 3 Review & Confirm Step */}
            {!loading && !loadErr && campaign && !isReadOnly && reviewStep && (
              <div className="flex flex-col gap-4" data-testid="config-review-step">
                <div className="flex items-center justify-between gap-2">
                  <M.Act
                    type="button"
                    icon={ArrowLeftIcon}
                    disabled={saving}
                    onClick={() => setReviewStep(false)}
                    className="h-7 px-2.5 text-xs"
                  >
                    Back to editing
                  </M.Act>
                  <M.Status tone="working">
                    Epoch {activeEpoch} → Epoch {activeEpoch + 1}
                  </M.Status>
                </div>

                <M.Callout
                  tone="info"
                  eyebrow={`Judge contract change · Epoch ${activeEpoch} → ${activeEpoch + 1}`}
                  title={`Starts Judge Epoch ${activeEpoch + 1} and re-baselines the current champion`}
                >
                  Editing evaluation contract fields breaks numerical comparability with Epoch{" "}
                  {activeEpoch}. Control will re-materialize a read-only judge snapshot outside
                  worker worktrees, carry forward the current champion commit for re-baselining
                  before any worker turns run, and keep all Epoch {activeEpoch} attempts immutably
                  preserved.
                </M.Callout>

                {(dryRunPreview?.diff ?? diffInfo?.diff ?? []).length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">Changed fields</span>
                    <M.HairlineList>
                      {(dryRunPreview?.diff ?? diffInfo?.diff ?? []).map((item) => (
                        <div
                          key={item.field}
                          className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-mono font-semibold text-foreground">
                              {item.field}
                            </span>
                            <span className="ml-2 text-soft">{item.reason}</span>
                          </div>
                          <M.Status tone={tierTone(item.tier)}>{tierLabel(item.tier)}</M.Status>
                        </div>
                      ))}
                    </M.HairlineList>
                  </div>
                )}

                {(dryRunPreview?.warnings ?? []).length > 0 && (
                  <M.Callout tone="needs" eyebrow="Warnings" className="px-3 py-2.5">
                    <div className="flex flex-col gap-1 text-xs text-needs">
                      {(dryRunPreview?.warnings ?? []).map((w) => (
                        <div key={w}>{w}</div>
                      ))}
                    </div>
                  </M.Callout>
                )}

                {(dryRunPreview?.artifactSyncPreview?.length ?? 0) > 0 && (
                  <div className="flex flex-col gap-1.5" data-testid="config-artifact-sync-preview">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        Per-machine artifact resync plan (before Epoch {activeEpoch + 1} baseline)
                      </span>
                      <span className="font-mono text-[11px] text-quiet">prepare_artifacts</span>
                    </div>
                    <M.HairlineList>
                      {(dryRunPreview?.artifactSyncPreview ?? []).map((entry) => {
                        const hasMissing = entry.missingArtifacts.length > 0;
                        const willDownload = entry.downloadCount > 0;
                        const dlBytes = entry.downloadBytes ?? 0;
                        const tone: M.Tone = hasMissing
                          ? "wrong"
                          : willDownload
                            ? "working"
                            : "good";
                        const storageBadge =
                          entry.storageTarget === "runner_host"
                            ? "runner host"
                            : entry.storageTarget === "container_volume"
                              ? "container volume"
                              : undefined;
                        return (
                          <div
                            key={entry.machineId}
                            className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-semibold text-foreground">
                                  {entry.machineName || entry.machineId}
                                </span>
                                {storageBadge && (
                                  <span className="rounded-sm border border-border bg-sidebar px-1.5 py-0.5 font-mono text-[10px] text-quiet">
                                    {storageBadge}
                                  </span>
                                )}
                              </div>
                              {hasMissing && (
                                <div className="mt-0.5 text-[11px] text-wrong">
                                  Missing: {entry.missingArtifacts.join(", ")}
                                </div>
                              )}
                            </div>
                            <M.Status tone={tone}>
                              {hasMissing
                                ? `${entry.missingArtifacts.length} missing`
                                : willDownload
                                  ? dlBytes > 0
                                    ? `will download ${Api.formatBytes(dlBytes)} (${entry.downloadCount})`
                                    : `will stage ${entry.downloadCount} ${entry.downloadCount === 1 ? "artifact" : "artifacts"}`
                                  : `cached (${entry.cachedCount} instant)`}
                            </M.Status>
                          </div>
                        );
                      })}
                    </M.HairlineList>
                  </div>
                )}

                <M.DiffView
                  title="thermite.yaml"
                  diff={dryRunPreview?.unifiedDiff || unifiedDiff}
                  maxHeight="max-h-[280px]"
                />

                {activeMode === "hill_climb" && (
                  <div className="flex items-start gap-2 rounded-md border bg-sidebar px-3 py-2.5 text-xs">
                    <P.Checkbox
                      id={`${id}-calibrate-aa`}
                      checked={calibrateAA}
                      disabled={saving}
                      onCheckedChange={(v) => setCalibrateAA(v === true)}
                      className="mt-0.5"
                    />
                    <label htmlFor={`${id}-calibrate-aa`} className="cursor-pointer select-none">
                      <span className="font-semibold text-foreground">
                        Run 3-block A/A calibration
                      </span>
                      <span className="block text-quiet">
                        Measures baseline noise floor and false-positive rate (default runs 1 paired
                        verification block).
                      </span>
                    </label>
                  </div>
                )}

                {run.status === "running" && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">Apply timing</span>
                    <M.Segmented
                      small
                      label="Apply timing"
                      options={APPLY_OPTS}
                      chosen={applyMode}
                      onChoose={setApplyMode}
                    />
                  </div>
                )}

                <div className="flex items-start gap-2 rounded-md border border-needs-edge bg-background px-3 py-2.5 text-xs">
                  <P.Checkbox
                    id={`${id}-confirm-judge`}
                    data-testid="config-confirm-checkbox"
                    checked={confirmJudgeBreak}
                    disabled={saving}
                    onCheckedChange={(v) => setConfirmJudgeBreak(v === true)}
                    className="mt-0.5"
                  />
                  <label
                    htmlFor={`${id}-confirm-judge`}
                    className="cursor-pointer font-medium text-foreground select-none"
                  >
                    I understand this starts Judge Epoch {activeEpoch + 1} and re-baselines the
                    current champion.
                  </label>
                </div>

                {saveErr && <M.Wrong said={saveErr} />}
              </div>
            )}

            {/* Writable Mode: Main Tabs */}
            {!loading && !loadErr && campaign && !isReadOnly && !reviewStep && (
              <div className="flex flex-col gap-5">
                {saveErr && <M.Wrong said={saveErr} />}

                {editTab === "structured" && activeManifest && (
                  <>
                    {/* 1. Scope & Paths (Tier 2 — expanded) */}
                    <section className="flex flex-col gap-3.5 rounded-md border bg-card p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          1. Scope &amp; Paths
                        </h3>
                        <span className="font-mono text-[11px] text-quiet">
                          Tier 2 · preserves Epoch {activeEpoch}
                        </span>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-name`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Campaign display name
                        </label>
                        <M.TextInput
                          id={`${id}-name`}
                          value={activeManifest.name}
                          disabled={saving}
                          onChange={(e) => applyStructuredPatch({ name: e.target.value }, ["name"])}
                          className="max-w-none text-base sm:text-xs"
                        />
                      </div>

                      <EditablePathsField
                        id={`${id}-paths`}
                        inputRef={pathsInputRef}
                        value={editablePathsText}
                        disabled={saving}
                        onChange={handleEditablePathsChange}
                        suggestedChips={dynamicPathChips}
                        hint="Comma-separated globs workers may edit. Leave blank (or **) to allow edits anywhere in the repository."
                      />

                      {(activeMode === "hill_climb" || activeMode === "goal") && (
                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor={`${id}-objective`}
                            className="text-xs font-semibold text-foreground"
                          >
                            Objective
                          </label>
                          <M.TextArea
                            id={`${id}-objective`}
                            rows={3}
                            value={activeManifest.objective ?? ""}
                            disabled={saving}
                            onChange={(e) =>
                              applyStructuredPatch(
                                { objective: e.target.value.trim() ? e.target.value : null },
                                ["objective"],
                              )
                            }
                            className="max-w-none text-base sm:text-xs"
                          />
                        </div>
                      )}

                      {activeMode === "hill_climb" && (
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-mineff`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Min effect hurdle (score.minEffect)
                            </label>
                            <M.TextInput
                              id={`${id}-mineff`}
                              inputMode="decimal"
                              placeholder="0.01"
                              value={minEffectText}
                              disabled={saving}
                              onChange={(e) => {
                                setMinEffectText(e.target.value);
                                const v = parseOptionalNonNegNum(e.target.value);
                                if (v !== null) {
                                  applyStructuredPatch({ score: { minEffect: v } }, ["score"]);
                                }
                              }}
                              className="max-w-none font-mono text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-eqband`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Equivalence band (optional)
                            </label>
                            <M.TextInput
                              id={`${id}-eqband`}
                              inputMode="decimal"
                              placeholder="None"
                              value={eqBandText}
                              disabled={saving}
                              onChange={(e) => {
                                setEqBandText(e.target.value);
                                applyStructuredPatch(
                                  {
                                    score: {
                                      equivalenceBand: parseOptionalNonNegNum(e.target.value),
                                    },
                                  },
                                  ["score"],
                                );
                              }}
                              className="max-w-none font-mono text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-maxblocks`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Max AB/BA blocks
                            </label>
                            <M.Select
                              id={`${id}-maxblocks`}
                              data-testid="run-config-max-blocks"
                              value={maxBlocksVal}
                              disabled={saving}
                              onChange={(e) => {
                                const raw = e.target.value;
                                if (raw !== "4" && raw !== "6" && raw !== "8") return;
                                setMaxBlocksVal(raw);
                                applyStructuredPatch(
                                  {
                                    score: {
                                      maxBlocks: raw === "4" ? null : (Number(raw) as 6 | 8),
                                    },
                                  },
                                  ["score"],
                                );
                              }}
                              className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
                            >
                              <P.NativeSelectOption value="4">4 (default)</P.NativeSelectOption>
                              <P.NativeSelectOption value="6">6 (2 looks)</P.NativeSelectOption>
                              <P.NativeSelectOption value="8">8 (3 looks)</P.NativeSelectOption>
                            </M.Select>
                          </div>
                        </div>
                      )}

                      <M.Fold title="Knowledge scope">
                        <div className="flex flex-col gap-4">
                          {campaignReadableKbCollections.length > 0 && (
                            <div className="flex flex-col gap-2">
                              <span className="text-xs font-semibold text-foreground">
                                Readable KB collections
                              </span>
                              <ReadableCollectionsPicker
                                idPrefix={`${id}-cfg`}
                                collections={campaignReadableKbCollections}
                                selectedIds={(
                                  activeManifest.knowledge?.readableCollections ?? []
                                ).filter((cid) => !privateKbCollectionIds.has(cid))}
                                disabled={saving}
                                showItemCount={false}
                                onToggle={(collectionId) => {
                                  const cur = (
                                    activeManifest.knowledge?.readableCollections ?? []
                                  ).filter((cid) => !privateKbCollectionIds.has(cid));
                                  const selected = cur.includes(collectionId);
                                  const next = selected
                                    ? cur.filter((c) => c !== collectionId)
                                    : [...cur, collectionId];
                                  applyStructuredPatch(
                                    {
                                      knowledge: {
                                        readableCollections: next.length ? next : null,
                                      },
                                    },
                                    ["knowledge"],
                                  );
                                }}
                              />
                            </div>
                          )}
                          <div className="flex items-center gap-2 text-xs text-soft">
                            <P.Checkbox
                              id={`${id}-kb-own`}
                              checked={Boolean(activeManifest.knowledge?.ownRunOnly)}
                              disabled={saving}
                              onCheckedChange={(v) =>
                                applyStructuredPatch({ knowledge: { ownRunOnly: v === true } }, [
                                  "knowledge",
                                ])
                              }
                            />
                            <label htmlFor={`${id}-kb-own`} className="cursor-pointer select-none">
                              Restrict KB search to this run only (ownRunOnly)
                            </label>
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-kb-brief`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Briefing note (optional)
                            </label>
                            <M.TextArea
                              id={`${id}-kb-brief`}
                              rows={2}
                              value={briefingText}
                              disabled={saving}
                              onChange={(e) => {
                                setBriefingText(e.target.value);
                                applyStructuredPatch(
                                  {
                                    knowledge: {
                                      briefingText: e.target.value.trim() ? e.target.value : null,
                                    },
                                  },
                                  ["knowledge"],
                                );
                              }}
                              className="max-w-none text-base sm:text-xs"
                            />
                          </div>
                        </div>
                      </M.Fold>
                    </section>

                    {/* 2. Commands, Score & Goals (Tier 3) */}
                    <section
                      ref={commandsSectionRef}
                      className="flex flex-col gap-3.5 rounded-md border bg-card p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          2. Commands, Score &amp; Goals
                        </h3>
                        <span
                          className={`font-mono text-[11px] ${
                            diffInfo?.judgeFields.length ? "font-semibold text-needs" : "text-quiet"
                          }`}
                        >
                          {(run.attemptsCount ?? 0) > 0
                            ? `Changes start Epoch ${activeEpoch + 1}`
                            : "Tier 3 · Judge contract"}
                        </span>
                      </div>

                      {!canEditJudge && (
                        <M.Callout tone="neutral" className="px-3 py-2">
                          <span className="text-xs">
                            Judge contract fields require{" "}
                            <span className="font-mono text-foreground">runs:edit_judge</span>{" "}
                            capability and are read-only for your current grant.
                          </span>
                        </M.Callout>
                      )}

                      {modeReqs.wallPolicy === "none" ? (
                        <div className="flex flex-col gap-3.5">
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-research-objective`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Research objective
                            </label>
                            <M.TextArea
                              id={`${id}-research-objective`}
                              data-testid="config-research-objective"
                              rows={3}
                              placeholder="Primary research objective or question to investigate..."
                              value={activeManifest.objective ?? activeManifest.topic ?? ""}
                              disabled={saving || !canEditJudge}
                              onChange={(e) =>
                                applyStructuredPatch(
                                  {
                                    objective: e.target.value.trim() ? e.target.value : null,
                                  },
                                  ["objective"],
                                )
                              }
                              className="max-w-none text-base sm:text-xs"
                            />
                          </div>

                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-research-thesis`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Working thesis (optional)
                            </label>
                            <M.TextArea
                              id={`${id}-research-thesis`}
                              data-testid="config-research-thesis"
                              rows={2}
                              placeholder="Optional initial hypothesis or thesis to test and refine..."
                              value={activeManifest.thesis ?? ""}
                              disabled={saving || !canEditJudge}
                              onChange={(e) =>
                                applyStructuredPatch(
                                  { thesis: e.target.value.trim() ? e.target.value : null },
                                  ["thesis"],
                                )
                              }
                              className="max-w-none text-base sm:text-xs"
                            />
                          </div>

                          <ResearchQuestionListEditor
                            items={questionDrafts}
                            disabled={saving || !canEditJudge}
                            onChange={handleResearchQuestionsChange}
                          />

                          <M.Fold title="Advanced evaluation & pacing">
                            <div className="flex flex-col gap-3.5 text-foreground">
                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <div className="flex flex-col gap-1.5">
                                  <label
                                    htmlFor={`${id}-res-mindur`}
                                    className="text-xs font-semibold text-foreground"
                                  >
                                    Min active duration (ms)
                                  </label>
                                  <M.TextInput
                                    id={`${id}-res-mindur`}
                                    data-testid="config-research-min-duration"
                                    inputMode="numeric"
                                    placeholder="Off (no minimum)"
                                    value={researchPacingText.minDurationMs}
                                    disabled={saving || !canEditJudge}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      setResearchPacingText((prev) => ({
                                        ...prev,
                                        minDurationMs: raw,
                                      }));
                                      const parsed = parseOptionalPosInt(raw);
                                      handleResearchConfigPatch({
                                        minDurationMs: parsed ?? undefined,
                                      });
                                    }}
                                    className="max-w-none font-mono text-base sm:text-xs"
                                  />
                                </div>
                                <div className="flex flex-col gap-1.5">
                                  <label
                                    htmlFor={`${id}-res-cooldown`}
                                    className="text-xs font-semibold text-foreground"
                                  >
                                    No-progress cooldown (ms)
                                  </label>
                                  <M.TextInput
                                    id={`${id}-res-cooldown`}
                                    data-testid="config-research-cooldown"
                                    inputMode="numeric"
                                    placeholder="Off (no cooldown)"
                                    value={researchPacingText.noProgressCooldownMs}
                                    disabled={saving || !canEditJudge}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      setResearchPacingText((prev) => ({
                                        ...prev,
                                        noProgressCooldownMs: raw,
                                      }));
                                      const parsed = parseOptionalPosInt(raw);
                                      handleResearchConfigPatch({
                                        noProgressCooldownMs: parsed ?? undefined,
                                      });
                                    }}
                                    className="max-w-none font-mono text-base sm:text-xs"
                                  />
                                </div>
                              </div>

                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <div className="flex flex-col gap-1.5">
                                  <label
                                    htmlFor={`${id}-res-target-grade`}
                                    className="text-xs font-semibold text-foreground"
                                  >
                                    Default target grade
                                  </label>
                                  <M.Select
                                    id={`${id}-res-target-grade`}
                                    data-testid="config-research-target-grade"
                                    value={activeManifest.research?.targetGrade ?? ""}
                                    disabled={saving || !canEditJudge}
                                    onChange={(e) =>
                                      handleResearchConfigPatch({
                                        targetGrade: e.target.value
                                          ? (e.target.value as Api.AnswerGrade)
                                          : undefined,
                                      })
                                    }
                                    className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
                                  >
                                    {ANSWER_GRADE_OPTS.map((opt) => (
                                      <P.NativeSelectOption
                                        key={opt.value || "default"}
                                        value={opt.value}
                                      >
                                        {opt.label}
                                      </P.NativeSelectOption>
                                    ))}
                                  </M.Select>
                                </div>

                                <div className="flex flex-col gap-1.5">
                                  <label
                                    htmlFor={`${id}-res-output`}
                                    className="text-xs font-semibold text-foreground"
                                  >
                                    Output format
                                  </label>
                                  <M.Select
                                    id={`${id}-res-output`}
                                    value={activeManifest.research?.outputKind ?? ""}
                                    disabled={saving || !canEditJudge}
                                    onChange={(e) =>
                                      handleResearchConfigPatch({
                                        outputKind: e.target.value
                                          ? (e.target.value as
                                              | "paper"
                                              | "report"
                                              | "brief"
                                              | "notes")
                                          : undefined,
                                      })
                                    }
                                    className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
                                  >
                                    {RESEARCH_OUTPUT_OPTS.map((opt) => (
                                      <P.NativeSelectOption
                                        key={opt.value || "default"}
                                        value={opt.value}
                                      >
                                        {opt.label}
                                      </P.NativeSelectOption>
                                    ))}
                                  </M.Select>
                                </div>
                              </div>

                              <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2.5">
                                <div className="min-w-0">
                                  <label
                                    htmlFor={`${id}-res-allow-prop`}
                                    className="cursor-pointer text-xs font-semibold text-foreground"
                                  >
                                    Allow agent-proposed questions
                                  </label>
                                  <p className="text-[11px] text-quiet">
                                    Agents may propose follow-up questions as owner-approved Needs.
                                  </p>
                                </div>
                                <P.Switch
                                  id={`${id}-res-allow-prop`}
                                  data-testid="config-research-allow-proposed"
                                  checked={Boolean(
                                    activeManifest.research?.allowAgentProposedQuestions,
                                  )}
                                  disabled={saving || !canEditJudge}
                                  onCheckedChange={(checked) =>
                                    handleResearchConfigPatch({
                                      allowAgentProposedQuestions: checked ? true : undefined,
                                    })
                                  }
                                />
                              </div>

                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-seeds`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Seed URLs (one per line)
                                </label>
                                <M.TextArea
                                  id={`${id}-seeds`}
                                  rows={3}
                                  value={seedsText}
                                  disabled={saving || !canEditJudge}
                                  onChange={(e) => {
                                    setSeedsText(e.target.value);
                                    const ss = e.target.value
                                      .split(/\r?\n/)
                                      .map((s) => s.trim())
                                      .filter(Boolean);
                                    applyStructuredPatch({ seeds: ss.length ? ss : null }, [
                                      "seeds",
                                    ]);
                                  }}
                                  className="max-w-none font-mono text-base sm:text-xs"
                                />
                              </div>

                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-rounds`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Max research rounds (optional)
                                </label>
                                <M.TextInput
                                  id={`${id}-rounds`}
                                  inputMode="numeric"
                                  placeholder="No cap (unlimited)"
                                  value={
                                    activeManifest.maxRounds !== undefined
                                      ? String(activeManifest.maxRounds)
                                      : ""
                                  }
                                  disabled={saving}
                                  onChange={(e) =>
                                    applyStructuredPatch(
                                      { maxRounds: parseOptionalPosInt(e.target.value) },
                                      ["maxRounds"],
                                    )
                                  }
                                  className="max-w-[220px] font-mono text-base sm:text-xs"
                                />
                              </div>
                            </div>
                          </M.Fold>

                          <M.Fold title="Advanced">
                            <PluginSlot
                              slot="campaign.advanced.section"
                              client={client}
                              surface="config"
                              campaignMode={activeMode}
                              runId={runId}
                              device={activeManifest.device}
                              machines={machines}
                              extensions={activeManifest.extensions}
                              onChangeExtensions={handleExtensionsChange}
                              disabled={saving}
                              canEditJudge={canEditJudge}
                              navigate={onNavigate}
                              testId="config-advanced-section-slot"
                              trailing={<P.Separator />}
                            />
                            <System1JudgeFields
                              idPrefix={`${id}-res-s1`}
                              draft={system1Draft}
                              disabled={saving || !canEditJudge}
                              validationError={system1Err}
                              onChange={handleSystem1Change}
                            />
                          </M.Fold>
                        </div>
                      ) : (
                        <>
                          <CommandsAndScoreFields
                            idPrefix={`${id}-cmd`}
                            mode={
                              activeMode === "hill_climb" ||
                              activeMode === "goal" ||
                              activeMode === "research"
                                ? activeMode
                                : undefined
                            }
                            build={activeManifest.build ?? ""}
                            run={activeManifest.run ?? ""}
                            check={activeManifest.check ?? ""}
                            metric={activeManifest.score.metric}
                            direction={activeManifest.score.direction}
                            showRun={activeMode === "hill_climb"}
                            showMetric={activeMode === "hill_climb"}
                            disabled={saving || !canEditJudge}
                            onChange={(patch) => {
                              const keys: string[] = [];
                              const out: Record<string, unknown> = {};
                              if (patch.build !== undefined) {
                                out.build = patch.build.trim() ? patch.build : null;
                                keys.push("build");
                              }
                              if (patch.run !== undefined) {
                                out.run = patch.run.trim() ? patch.run : null;
                                keys.push("run");
                              }
                              if (patch.check !== undefined) {
                                out.check = patch.check.trim() ? patch.check : null;
                                keys.push("check");
                              }
                              if (patch.metric !== undefined || patch.direction !== undefined) {
                                out.score = {
                                  ...(patch.metric?.trim() ? { metric: patch.metric.trim() } : {}),
                                  ...(patch.direction !== undefined
                                    ? { direction: patch.direction }
                                    : {}),
                                };
                                keys.push("score");
                              }
                              applyStructuredPatch(out as CampaignManifestPatch, keys);
                            }}
                          />

                          {activeMode === "hill_climb" && (
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[120px_minmax(0,1fr)]">
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-score-target-op`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Target op
                                </label>
                                <M.Select
                                  id={`${id}-score-target-op`}
                                  data-testid="config-score-target-op"
                                  value={scoreTargetOp}
                                  disabled={saving || !canEditJudge}
                                  onChange={(e) => {
                                    const nextOp = e.target.value as Api.GuardOp;
                                    setScoreTargetOp(nextOp);
                                    const trimmed = scoreTargetText.trim();
                                    const num = trimmed ? Number(trimmed) : Number.NaN;
                                    if (Number.isFinite(num)) {
                                      applyStructuredPatch(
                                        { score: { target: num, targetOp: nextOp } },
                                        ["score"],
                                      );
                                    }
                                  }}
                                  className="max-w-none [&_select]:h-8 [&_select]:font-mono [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
                                >
                                  {GUARD_OPS.map((op) => (
                                    <P.NativeSelectOption key={op} value={op}>
                                      {op}
                                    </P.NativeSelectOption>
                                  ))}
                                </M.Select>
                              </div>
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-score-target`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Optional completion target (score.target)
                                </label>
                                <M.TextInput
                                  id={`${id}-score-target`}
                                  data-testid="config-score-target"
                                  inputMode="decimal"
                                  placeholder="No target (optimize continuously)"
                                  value={scoreTargetText}
                                  disabled={saving || !canEditJudge}
                                  onChange={(e) => {
                                    const raw = e.target.value;
                                    setScoreTargetText(raw);
                                    const trimmed = raw.trim();
                                    if (!trimmed) {
                                      applyStructuredPatch(
                                        { score: { target: null, targetOp: null } },
                                        ["score"],
                                      );
                                      return;
                                    }
                                    const num = Number(trimmed);
                                    if (Number.isFinite(num)) {
                                      applyStructuredPatch(
                                        { score: { target: num, targetOp: scoreTargetOp } },
                                        ["score"],
                                      );
                                    }
                                  }}
                                  className="max-w-none font-mono text-base sm:text-xs"
                                />
                              </div>
                            </div>
                          )}

                          {activeMode === "goal" && (
                            <>
                              <GoalListEditor
                                idPrefix={`${id}-g`}
                                items={goalDrafts}
                                disabled={saving || !canEditJudge}
                                onChange={handleGoalsChange}
                              />
                              <GuardMetricListEditor
                                items={guardDrafts}
                                disabled={saving || !canEditJudge}
                                onChange={handleGuardsChange}
                              />
                            </>
                          )}

                          {activeMode === "hill_climb" && (
                            <M.Fold title="Advanced evaluation & pacing">
                              <div className="flex flex-col gap-4 text-foreground">
                                <MetricSpecListEditor
                                  title="Secondary metrics (tiebreakers)"
                                  hint="Ordered tiebreakers evaluated strictly on neutral primary"
                                  items={secDrafts}
                                  disabled={saving || !canEditJudge}
                                  addLabel="Add secondary"
                                  onChange={(next) => handleMetricsChange("secondaryMetrics", next)}
                                />
                                <GuardMetricListEditor
                                  items={guardDrafts}
                                  disabled={saving || !canEditJudge}
                                  onChange={handleGuardsChange}
                                />
                                <MetricSpecListEditor
                                  title="Informational metrics"
                                  hint="Diagnostic metrics recorded with zero verdict impact"
                                  items={terDrafts}
                                  disabled={saving}
                                  addLabel="Add informational"
                                  onChange={(next) =>
                                    handleMetricsChange("informationalMetrics", next)
                                  }
                                />
                                <div className="flex flex-col gap-1.5 border-t border-border pt-3">
                                  <label
                                    htmlFor={`${id}-hc-max-failed`}
                                    className="text-xs font-semibold text-foreground"
                                  >
                                    Max consecutive failed attempts (optional, off by default)
                                  </label>
                                  <M.TextInput
                                    id={`${id}-hc-max-failed`}
                                    data-testid="config-max-failed-attempts"
                                    inputMode="numeric"
                                    placeholder="Off (unlimited)"
                                    value={limitsText.maxFailedAttempts}
                                    disabled={saving}
                                    onChange={(e) =>
                                      handleLimitChange(
                                        "maxFailedAttempts",
                                        e.target.value,
                                        parseOptionalPosInt,
                                      )
                                    }
                                    className="max-w-[220px] font-mono text-base sm:text-xs"
                                  />
                                  <span className="text-[11px] text-quiet">
                                    Leave blank to run without a consecutive-failure stop cap.
                                  </span>
                                </div>
                              </div>
                            </M.Fold>
                          )}

                          <M.Fold title="Advanced">
                            <PluginSlot
                              slot="campaign.advanced.section"
                              client={client}
                              surface="config"
                              campaignMode={activeMode}
                              runId={runId}
                              device={activeManifest.device}
                              machines={machines}
                              extensions={activeManifest.extensions}
                              onChangeExtensions={handleExtensionsChange}
                              disabled={saving}
                              canEditJudge={canEditJudge}
                              navigate={onNavigate}
                              testId="config-advanced-section-slot"
                              trailing={<P.Separator />}
                            />
                            <System1JudgeFields
                              idPrefix={`${id}-code-s1`}
                              draft={system1Draft}
                              disabled={saving || !canEditJudge}
                              validationError={system1Err}
                              onChange={handleSystem1Change}
                            />
                          </M.Fold>

                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-device`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Target device pool
                            </label>
                            <M.Select
                              id={`${id}-device`}
                              value={activeManifest.device}
                              disabled={saving || !canEditJudge}
                              onChange={(e) =>
                                applyStructuredPatch({ device: e.target.value }, ["device"])
                              }
                              className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
                            >
                              {deviceOptions.map((o) => (
                                <P.NativeSelectOption key={o.value} value={o.value}>
                                  {o.label}
                                </P.NativeSelectOption>
                              ))}
                            </M.Select>
                          </div>

                          {modeReqs.supportsRuntimeConfig && (
                            <div
                              ref={runtimeSectionRef}
                              data-testid="config-runtime-section"
                              className="flex flex-col gap-3 border-t pt-3.5"
                            >
                              <RuntimeFields
                                idPrefix={`${id}-cfg-rt`}
                                value={runtimeDraft}
                                onChange={handleRuntimeChange}
                                disabled={saving || !canEditJudge}
                                allowBootstrapToggle={false}
                                availableArtifacts={matchedArtifacts}
                                testIdPrefix="cfg-rt"
                              />
                              {artifactSlots.length > 0 && (
                                <div
                                  className="flex flex-col gap-3"
                                  data-testid="config-runtime-artifacts-slot"
                                >
                                  {artifactSlots.map((slot) => (
                                    <PluginErrorBoundary key={slot.id} pluginName={slot.pluginName}>
                                      {slot.render({
                                        client,
                                        pluginId: slot.id,
                                        surface: "config",
                                        mode: activeMode,
                                        device: activeManifest.device,
                                        machines,
                                        runtime: runtimeDraftToSlotSpec(runtimeDraft),
                                        onRuntimeChange: (next) =>
                                          handleRuntimeChange(
                                            mergeRuntimeSlotIntoDraft(runtimeDraft, next),
                                          ),
                                        disabled: saving || !canEditJudge,
                                        canEditJudge,
                                        navigate: onNavigate,
                                      })}
                                    </PluginErrorBoundary>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {activeMode === "hill_climb" && casesCount > 0 && (
                            <M.Callout
                              tone="neutral"
                              className="px-3 py-2"
                              action={
                                <M.Act
                                  type="button"
                                  look="text"
                                  onClick={() => setEditTab("yaml")}
                                  className="h-auto text-xs"
                                >
                                  Edit cases in Raw YAML
                                </M.Act>
                              }
                            >
                              <span className="text-xs">
                                Preserving{" "}
                                <strong className="font-mono text-foreground">{casesCount}</strong>{" "}
                                evaluation {casesCount === 1 ? "case" : "cases"} (including hidden
                                cases).
                              </span>
                            </M.Callout>
                          )}
                        </>
                      )}
                    </section>

                    {/* 3. Limits & Budgets */}
                    <div ref={limitsSectionRef}>
                      <details
                        open={hasAnyLimits || initialFocusSection === "limits"}
                        className="group rounded-md border bg-card"
                      >
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-semibold text-foreground select-none hover:bg-muted/40">
                          <span>3. Limits &amp; Budgets</span>
                          <ChevronDownIcon
                            className="size-3.5 text-quiet transition-transform group-open:rotate-180"
                            aria-hidden="true"
                          />
                        </summary>
                        <div className="flex flex-col gap-4 border-t p-4">
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-to`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Per-job timeout (ms)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-to`}
                                inputMode="numeric"
                                placeholder="Host default"
                                value={limitsText.timeoutMs}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "timeoutMs",
                                    e.target.value,
                                    parseOptionalPosNum,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-mem`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Memory limit (MB)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-mem`}
                                inputMode="numeric"
                                placeholder="Host default"
                                value={limitsText.memoryMb}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange("memoryMb", e.target.value, parseOptionalPosNum)
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-turns`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max turns
                              </label>
                              <M.TextInput
                                id={`${id}-lim-turns`}
                                inputMode="numeric"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxTurns}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange("maxTurns", e.target.value, parseOptionalPosInt)
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-att`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max attempts
                              </label>
                              <M.TextInput
                                id={`${id}-lim-att`}
                                inputMode="numeric"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxAttempts}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "maxAttempts",
                                    e.target.value,
                                    parseOptionalPosInt,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-dur`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max duration (ms)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-dur`}
                                inputMode="numeric"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxDurationMs}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "maxDurationMs",
                                    e.target.value,
                                    parseOptionalPosNum,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-usd`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max spend (USD)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-usd`}
                                inputMode="decimal"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxSpendUsd}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "maxSpendUsd",
                                    e.target.value,
                                    parseOptionalPosNum,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-3 border-t pt-3">
                            <label
                              htmlFor={`${id}-live`}
                              className="cursor-pointer text-xs font-semibold text-foreground"
                            >
                              Live public stream (
                              <span className="font-mono font-normal">live</span>)
                            </label>
                            <P.Switch
                              id={`${id}-live`}
                              checked={activeManifest.live}
                              disabled={saving}
                              onCheckedChange={(live) => applyStructuredPatch({ live }, ["live"])}
                            />
                          </div>
                        </div>
                      </details>
                    </div>

                    {/* 4. Git & Mirror (repository mirror, clone/push & champion sync) */}
                    <div ref={gitSectionRef} data-testid="config-git-section">
                      <details
                        open={initialFocusSection === "git" || undefined}
                        className="group rounded-md border bg-card"
                      >
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-semibold text-foreground select-none hover:bg-muted/40">
                          <span>4. Git &amp; Mirror</span>
                          <ChevronDownIcon
                            className="size-3.5 text-quiet transition-transform group-open:rotate-180"
                            aria-hidden="true"
                          />
                        </summary>
                        <div className="flex flex-col gap-4 border-t p-4">
                          {gitPanel && (
                            <>
                              {gitPanel}
                              <P.Separator />
                            </>
                          )}
                          <GitSyncFields
                            idPrefix={`${id}-git`}
                            mode={activeManifest.git.onChampion as GitSyncMode}
                            branch={activeManifest.git.branch ?? ""}
                            base={activeManifest.git.base ?? ""}
                            showBase
                            disabled={saving}
                            onModeChange={(onChampion) =>
                              applyStructuredPatch({ git: { onChampion } }, ["git"])
                            }
                            onBranchChange={(branch) =>
                              applyStructuredPatch(
                                { git: { branch: branch.trim() ? branch : null } },
                                ["git"],
                              )
                            }
                            onBaseChange={(base) =>
                              applyStructuredPatch({ git: { base: base.trim() ? base : null } }, [
                                "git",
                              ])
                            }
                          />
                        </div>
                      </details>
                    </div>

                    {/* 5. Models & Compute (Tier 1 live-editable) */}
                    <div ref={computeSectionRef} data-testid="config-models-compute-section">
                      <details
                        open={initialFocusSection === "compute" || isLaneScaleDown || undefined}
                        className="group rounded-md border bg-card"
                      >
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-semibold text-foreground select-none hover:bg-muted/40">
                          <span>5. Models &amp; Compute</span>
                          <ChevronDownIcon
                            className="size-3.5 text-quiet transition-transform group-open:rotate-180"
                            aria-hidden="true"
                          />
                        </summary>
                        <div className="flex flex-col gap-4 border-t p-4">
                          <MP.ModelPicker
                            compact
                            providers={providers.filter((p) => p.enabled)}
                            catalog={catalog}
                            value={
                              activeManifest.models ??
                              (activeManifest.model ? { default: activeManifest.model } : {})
                            }
                            teacherIntervalMs={activeManifest.teacherIntervalMs}
                            onTeacherIntervalMsChange={(nextMs) =>
                              applyStructuredPatch(
                                {
                                  teacherIntervalMs:
                                    nextMs === Api.DEFAULT_TEACHER_INTERVAL_MS ? null : nextMs,
                                },
                                ["teacherIntervalMs"],
                              )
                            }
                            disabled={saving}
                            onChange={(nextModels) => {
                              const prevModels =
                                activeManifest.models ??
                                (activeManifest.model
                                  ? { default: activeManifest.model }
                                  : undefined);
                              applyStructuredPatch(
                                {
                                  models:
                                    Object.keys(nextModels).length > 0
                                      ? MP.buildRunModelConfigPatch(prevModels, nextModels)
                                      : null,
                                },
                                ["models", "model"],
                              );
                            }}
                          />
                          <div className="flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/40 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                            <div className="min-w-0">
                              <label
                                htmlFor={`${id}-cfg-teacher-interval`}
                                className="block text-xs font-semibold text-foreground"
                              >
                                Periodic Teacher cadence{" "}
                                <span className="font-mono text-[11px] font-normal text-quiet">
                                  (teacherIntervalMs)
                                </span>
                              </label>
                              <p className="text-[11px] text-quiet">
                                Tier 1 runtime setting — updates cadence without resetting Epoch{" "}
                                {activeEpoch}.
                              </p>
                            </div>
                            <MP.TeacherCadenceSelect
                              id={`${id}-cfg-teacher-interval`}
                              testId="config-teacher-interval"
                              value={activeManifest.teacherIntervalMs}
                              disabled={saving}
                              onChange={(nextMs) =>
                                applyStructuredPatch(
                                  {
                                    teacherIntervalMs:
                                      nextMs === Api.DEFAULT_TEACHER_INTERVAL_MS ? null : nextMs,
                                  },
                                  ["teacherIntervalMs"],
                                )
                              }
                              className="w-full shrink-0 sm:w-[200px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                            />
                          </div>

                          <FractionalPoolAllocator
                            multiMachine
                            compact
                            autoAttachDefault={false}
                            mode={
                              activeMode === "hill_climb" ||
                              activeMode === "goal" ||
                              activeMode === "research"
                                ? activeMode
                                : undefined
                            }
                            targetDevice={activeManifest.device}
                            machines={machines}
                            runs={runsList}
                            value={activeManifest.resources ?? {}}
                            pools={activeManifest.resources?.pools}
                            parallelism={activeManifest.parallelism}
                            liveUtilization={run.poolUtilization ?? null}
                            disabled={saving}
                            onChange={(nextRes) =>
                              applyStructuredPatch(
                                {
                                  resources: Object.keys(nextRes).length > 0 ? nextRes : null,
                                },
                                ["resources"],
                              )
                            }
                            onPoolsChange={(nextPools) => {
                              const { pools: _old, ...restRes } = activeManifest.resources ?? {};
                              const nextRes = nextPools?.length
                                ? { ...restRes, pools: nextPools }
                                : restRes;
                              applyStructuredPatch(
                                {
                                  resources: Object.keys(nextRes).length > 0 ? nextRes : null,
                                },
                                ["resources"],
                              );
                            }}
                            onParallelismChange={(nextPar) =>
                              applyStructuredPatch(
                                {
                                  parallelism:
                                    nextPar && Object.keys(nextPar).length > 0 ? nextPar : null,
                                },
                                ["parallelism"],
                              )
                            }
                          />

                          {isLaneScaleDown && (
                            <LaneScaleDownSelector
                              fromLanes={baseWorkerLanes}
                              toLanes={nextWorkerLanes}
                              applyMode={applyMode}
                              disabled={saving}
                              onChange={setApplyMode}
                            />
                          )}
                        </div>
                      </details>
                    </div>

                    {/* 5. Immutable Identity */}
                    <section className="flex flex-col gap-3 rounded-md border bg-sidebar/50 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          5. Immutable Identity
                        </h3>
                        <M.Act
                          type="button"
                          icon={GitForkIcon}
                          data-testid="config-clone-btn"
                          onClick={() => handleCloneAsNew()}
                          className="h-7 px-2.5 text-xs"
                        >
                          Clone as new run
                        </M.Act>
                      </div>
                      <M.Facts
                        facts={[
                          { label: "Mode", value: formatRunMode(campaign.mode) },
                          {
                            label: "Repo",
                            value: campaign.repoUrl ? (
                              <M.Mono>{campaign.repoUrl}</M.Mono>
                            ) : (
                              "Bundled sample"
                            ),
                          },
                          {
                            label: "Campaign ID",
                            value: <M.CopyId id={campaign.campaignId} label="campaign ID" />,
                          },
                          {
                            label: "Run ID",
                            value: <M.CopyId id={campaign.runId} label="run ID" />,
                          },
                        ]}
                      />
                    </section>
                  </>
                )}

                {editTab === "yaml" && (
                  <div className="flex flex-col gap-3">
                    {yamlSyntaxError && <M.Wrong said={yamlSyntaxError} />}
                    {hasTier4Errors && diffInfo && (
                      <M.Wrong
                        said={`Immutable identity field(s) cannot be edited in place: ${diffInfo.immutableFields.join(", ")}.`}
                      >
                        <M.Act
                          type="button"
                          data-testid="config-revert-immutable-btn"
                          onClick={handleRevertImmutable}
                          className="h-7 px-2.5 text-xs"
                        >
                          Revert immutable fields
                        </M.Act>
                        <M.Act
                          type="button"
                          look="plain"
                          icon={GitForkIcon}
                          onClick={() => handleCloneAsNew(workingYaml)}
                          className="h-7 px-2.5 text-xs"
                        >
                          Clone as new run with this YAML
                        </M.Act>
                      </M.Wrong>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`${id}-raw-yaml`}
                        className="font-mono text-xs font-semibold text-foreground"
                      >
                        thermite.yaml
                      </label>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => copyYaml("raw-yaml", workingYaml)}
                        className="h-6 gap-1.5 px-2 text-xs"
                      >
                        {copiedKey === "raw-yaml" ? (
                          <>
                            <CheckIcon className="size-3 text-good" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <CopyIcon className="size-3" aria-hidden="true" />
                            Copy YAML
                          </>
                        )}
                      </P.Button>
                    </div>
                    <M.TextArea
                      id={`${id}-raw-yaml`}
                      data-testid="config-raw-yaml-textarea"
                      rows={20}
                      value={workingYaml}
                      disabled={saving}
                      onChange={(e) => {
                        setWorkingYaml(e.target.value);
                        setSaveErr("");
                      }}
                      className="max-w-none font-mono text-base leading-relaxed sm:text-xs"
                    />
                  </div>
                )}

                {editTab === "history" && renderHistoryList(true)}

                {showInlineDiff && unifiedDiff && editTab !== "history" && (
                  <M.DiffView
                    title="Pending diff · thermite.yaml"
                    diff={unifiedDiff}
                    maxHeight="max-h-[240px]"
                  />
                )}
              </div>
            )}
          </div>

          {/* Sticky Footer */}
          {!loading && !loadErr && campaign && (
            <div className="flex flex-none flex-col gap-2.5 border-t bg-background px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
              {isReadOnly ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <M.Act
                    type="button"
                    icon={copiedKey === "foot-yaml" ? CheckIcon : CopyIcon}
                    onClick={() => copyYaml("foot-yaml", campaign.yaml)}
                    className="h-8 px-3 text-xs"
                  >
                    {copiedKey === "foot-yaml" ? "Copied YAML" : "Copy YAML"}
                  </M.Act>
                  <div className="flex items-center gap-2">
                    {canClone && (
                      <M.Act
                        type="button"
                        look="main"
                        icon={GitForkIcon}
                        data-testid="config-clone-btn"
                        onClick={() => handleCloneAsNew(campaign.yaml)}
                        className="h-8 px-3 text-xs"
                      >
                        Clone as new run
                      </M.Act>
                    )}
                    <M.Act
                      type="button"
                      onClick={() => onOpenChange(false)}
                      className="h-8 px-3 text-xs"
                    >
                      Close
                    </M.Act>
                  </div>
                </div>
              ) : reviewStep ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <M.Act
                    type="button"
                    disabled={saving}
                    onClick={() => setReviewStep(false)}
                    className="h-8 px-3 text-xs"
                  >
                    Back
                  </M.Act>
                  <M.Act
                    type="button"
                    look="main"
                    data-testid="config-apply-rebaseline-btn"
                    disabled={
                      saving || !confirmJudgeBreak || hasTier4Errors || Boolean(yamlSyntaxError)
                    }
                    onClick={() =>
                      void commitSave(
                        hasRecoveryContext
                          ? { resume: true, resolveBlockingNeeds: true }
                          : undefined,
                      )
                    }
                    className="h-8 px-3.5 text-xs"
                  >
                    {saving ? "Applying..." : "Apply & re-baseline"}
                  </M.Act>
                </div>
              ) : (
                <>
                  {isDirty && diffInfo && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1.5 text-soft">
                        <M.Status tone={tierTone(diffInfo.tier)}>
                          {tierLabel(diffInfo.tier)}
                        </M.Status>
                        <span>
                          {diffInfo.changedFields.length}{" "}
                          {diffInfo.changedFields.length === 1 ? "field" : "fields"} changed
                        </span>
                      </span>
                      <div className="flex items-center gap-2">
                        {unifiedDiff && (
                          <button
                            type="button"
                            onClick={() => setShowInlineDiff((v) => !v)}
                            className="cursor-pointer font-medium text-brand-accent hover:underline"
                          >
                            {showInlineDiff ? "Hide diff" : "Review diff"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {isDirty && run.status === "running" && !needsJudgeConfirm && (
                    <M.Segmented
                      small
                      label="Apply timing"
                      options={APPLY_OPTS}
                      chosen={applyMode}
                      onChoose={setApplyMode}
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <M.TextInput
                      aria-label="Optional edit reason"
                      placeholder="Optional note for audit & revision history..."
                      value={reason}
                      disabled={saving}
                      onChange={(e) => setReason(e.target.value)}
                      className="h-8 min-w-[160px] flex-1 text-base sm:text-xs"
                    />

                    {needsJudgeConfirm ? (
                      <M.Act
                        type="button"
                        look="main"
                        data-testid="config-review-btn"
                        disabled={
                          saving ||
                          !isDirty ||
                          hasTier4Errors ||
                          Boolean(yamlSyntaxError) ||
                          !canEditJudge
                        }
                        onClick={() => void enterReviewStep()}
                        className="h-8 px-3.5 text-xs"
                      >
                        {saving ? "Checking..." : "Review & confirm"}
                      </M.Act>
                    ) : hasRecoveryContext ? (
                      <M.Act
                        type="button"
                        look="main"
                        data-testid="config-save-btn"
                        disabled={
                          saving ||
                          !isDirty ||
                          hasTier4Errors ||
                          Boolean(yamlSyntaxError) ||
                          (isTier3 && !canEditJudge)
                        }
                        onClick={() =>
                          void commitSave({ resume: true, resolveBlockingNeeds: true })
                        }
                        className="h-8 px-3.5 text-xs"
                      >
                        {saving ? "Saving..." : "Save & resume"}
                      </M.Act>
                    ) : (
                      <M.Act
                        type="button"
                        look="main"
                        data-testid="config-save-btn"
                        disabled={
                          saving ||
                          !isDirty ||
                          hasTier4Errors ||
                          Boolean(yamlSyntaxError) ||
                          (isTier3 && !canEditJudge)
                        }
                        onClick={() => void commitSave()}
                        className="h-8 px-3.5 text-xs"
                      >
                        {saving ? "Saving..." : "Save changes"}
                      </M.Act>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </P.SheetContent>
      </P.Sheet>

      <M.Confirm
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard unsaved configuration changes?"
        text="Your configuration edits have not been saved to this run yet. Discard them and close the drawer?"
        keep="Keep editing"
        lose="Discard changes"
        onLose={() => {
          setConfirmDiscard(false);
          onOpenChange(false);
        }}
      />
    </>
  );
}
