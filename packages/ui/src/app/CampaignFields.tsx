import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import * as Api from "./api.ts";
import {
  filterCampaignReadableCollections,
  GIT_SYNC_OPTIONS,
  type GitSyncMode,
  type GoalDirection,
  type GoalRowDraft,
  GUARD_OPS,
  type GuardDraft,
  type HillClimbMaxBlocks,
  hasPartialGoalThreshold,
  isAllEditablePaths,
  isCompleteGoalThreshold,
  type MetricDraft,
  nextRowKey,
  parseEditablePathsInput,
  type RuntimeDraft,
  type RuntimeEnvDraft,
  type RuntimeMode,
  type RuntimeMountDraft,
  runtimeModeLabel,
  utf8ByteLength,
} from "./campaign-draft.ts";
import { applyPathChipToInput, type PathChipSuggestion } from "./run-config-errors.ts";

export type { GoalRowDraft };

export function MetricSpecListEditor({
  title,
  hint,
  items,
  onChange,
  disabled,
  addLabel,
}: {
  title: string;
  hint?: string;
  items: readonly MetricDraft[];
  onChange: (next: MetricDraft[]) => void;
  disabled?: boolean;
  addLabel: string;
}) {
  const update = (idx: number, patch: Partial<MetricDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const add = () =>
    onChange([
      ...items,
      { key: nextRowKey("metric"), metric: "", direction: "min", unit: "", label: "" },
    ]);

  return (
    <div className="@container flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground">{title}</span>
          {hint && <span className="ml-2 text-[11px] text-quiet">{hint}</span>}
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
          {addLabel}
        </P.Button>
      </div>
      {items.length > 0 && (
        <div className="flex flex-col gap-2">
          {items.map((item, idx) => (
            <div
              key={item.key}
              className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 @[540px]:grid-cols-[minmax(0,1.2fr)_110px_80px_minmax(0,1fr)_28px]"
            >
              <M.TextInput
                aria-label={`${title} metric key ${idx + 1}`}
                placeholder="metric_key"
                value={item.metric}
                disabled={disabled}
                onChange={(e) => update(idx, { metric: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:text-xs"
              />
              <M.Select
                aria-label={`${title} direction ${idx + 1}`}
                value={item.direction}
                disabled={disabled}
                onChange={(e) => update(idx, { direction: e.target.value as GoalDirection })}
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="min">Minimize</P.NativeSelectOption>
                <P.NativeSelectOption value="max">Maximize</P.NativeSelectOption>
              </M.Select>
              <M.TextInput
                aria-label={`${title} unit ${idx + 1}`}
                placeholder="unit"
                value={item.unit}
                disabled={disabled}
                onChange={(e) => update(idx, { unit: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:text-xs"
              />
              <M.TextInput
                aria-label={`${title} label ${idx + 1}`}
                placeholder="Label (optional)"
                value={item.label}
                disabled={disabled}
                onChange={(e) => update(idx, { label: e.target.value })}
                className="h-8 max-w-none text-base sm:text-xs"
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => remove(idx)}
                aria-label={`Remove ${title} row ${idx + 1}`}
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

export function GuardMetricListEditor({
  items,
  onChange,
  disabled,
  hint = "Hard constraints that reject any attempt violating them",
}: {
  items: readonly GuardDraft[];
  onChange: (next: GuardDraft[]) => void;
  disabled?: boolean;
  hint?: string;
}) {
  const update = (idx: number, patch: Partial<GuardDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const add = () =>
    onChange([...items, { key: nextRowKey("guard"), metric: "", op: "<=", value: "", label: "" }]);

  return (
    <div className="@container flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground">Guard metrics</span>
          {hint && <span className="ml-2 text-[11px] text-quiet">{hint}</span>}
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
          Add guard
        </P.Button>
      </div>
      {items.length > 0 && (
        <div className="flex flex-col gap-2">
          {items.map((item, idx) => (
            <div
              key={item.key}
              className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 @[540px]:grid-cols-[minmax(0,1.2fr)_72px_96px_minmax(0,1fr)_28px]"
            >
              <M.TextInput
                aria-label={`Guard metric key ${idx + 1}`}
                placeholder="max_ram_mb"
                value={item.metric}
                disabled={disabled}
                onChange={(e) => update(idx, { metric: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:text-xs"
              />
              <M.Select
                aria-label={`Guard operator ${idx + 1}`}
                value={item.op}
                disabled={disabled}
                onChange={(e) => update(idx, { op: e.target.value as Api.GuardOp })}
                className="max-w-none [&_select]:h-8 [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
              >
                {GUARD_OPS.map((op) => (
                  <P.NativeSelectOption key={op} value={op}>
                    {op}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <M.TextInput
                aria-label={`Guard threshold value ${idx + 1}`}
                inputMode="decimal"
                placeholder="e.g. 4096"
                value={item.value}
                disabled={disabled}
                onChange={(e) => update(idx, { value: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:text-xs"
              />
              <M.TextInput
                aria-label={`Guard label ${idx + 1}`}
                placeholder="Label (optional)"
                value={item.label}
                disabled={disabled}
                onChange={(e) => update(idx, { label: e.target.value })}
                className="h-8 max-w-none text-base sm:text-xs"
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => remove(idx)}
                aria-label={`Remove guard ${idx + 1}`}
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

type GoalJudgeOption = Api.GoalKind | "system1";

const GOAL_KIND_OPTIONS: readonly Readonly<{ value: GoalJudgeOption; label: string }>[] = [
  { value: "deterministic", label: "Deterministic" },
  { value: "llm", label: "LLM Judge" },
  { value: "hybrid", label: "Hybrid" },
  { value: "system1", label: "System-1" },
];

export function GoalListEditor({
  items,
  onChange,
  disabled,
  idPrefix = "goal",
  emptyText = "No goals defined — leave empty for Teacher bootstrap, or add explicit verifiable goals.",
  defaultExpandedKeys = [],
}: {
  items: readonly GoalRowDraft[];
  onChange: (next: GoalRowDraft[]) => void;
  disabled?: boolean;
  idPrefix?: string;
  emptyText?: string;
  defaultExpandedKeys?: readonly string[];
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(defaultExpandedKeys.map((k) => [k, true])),
  );
  const update = (idx: number, patch: Partial<GoalRowDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => {
    const key = items[idx]?.key;
    if (key) {
      setExpanded((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
    onChange(items.filter((_, i) => i !== idx));
  };
  const add = () =>
    onChange([
      ...items,
      {
        key: nextRowKey("goal"),
        id: `goal-${items.length + 1}`,
        run: "",
        metric: "",
        op: "",
        value: "",
        review: false,
        kind: "deterministic",
        hidden: false,
        watchPaths: "",
        rubric: "",
      },
    ]);
  const toggleOptions = (key: string) => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div className="@container flex flex-col gap-2" data-testid={`${idPrefix}-list-editor`}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xs font-semibold text-foreground">Goals ({items.length})</span>
          <span className="ml-2 text-[11px] text-quiet">
            Verifiable target criteria checked on each attempt
          </span>
        </div>
        <P.Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={disabled}
          onClick={add}
          data-testid={`${idPrefix}-add-btn`}
          className="h-6 shrink-0 gap-1 px-2 text-xs text-brand-accent"
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          Add goal
        </P.Button>
      </div>
      {items.length === 0 ? (
        <p className="rounded-md border border-dashed bg-background px-3 py-2 text-xs text-quiet">
          {emptyText}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((g, idx) => {
            const optOpen = Boolean(expanded[g.key]);
            const judgeKind: Api.GoalKind = g.kind ?? (g.review ? "hybrid" : "deterministic");
            const isSystem1 = Boolean(g.judgeId?.trim());
            const judgeOption: GoalJudgeOption = isSystem1 ? "system1" : judgeKind;
            const completeThreshold = isCompleteGoalThreshold(g);
            const partialThreshold = hasPartialGoalThreshold(g);
            const hasWatchPaths = Boolean(g.watchPaths?.trim());
            const optionsCustomized =
              isSystem1 ||
              judgeKind !== "deterministic" ||
              Boolean(g.hidden) ||
              hasWatchPaths ||
              completeThreshold ||
              partialThreshold ||
              Boolean(g.rubric?.trim());

            return (
              <div
                key={g.key}
                data-testid={`${idPrefix}-row-${idx}`}
                className="flex flex-col rounded-md border border-border bg-background"
              >
                <div className="grid grid-cols-1 items-center gap-2 p-2 @[540px]:grid-cols-[150px_minmax(0,1fr)_auto]">
                  <M.TextInput
                    aria-label={`Goal id ${idx + 1}`}
                    placeholder="goal-id"
                    value={g.id}
                    disabled={disabled}
                    onChange={(e) => update(idx, { id: e.target.value })}
                    className="h-8 max-w-none font-mono text-base sm:text-xs"
                  />
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 @[540px]:flex-nowrap">
                    <M.TextInput
                      aria-label={`Goal run command ${idx + 1}`}
                      placeholder="ctest --output-on-failure"
                      value={g.run}
                      disabled={disabled}
                      onChange={(e) => update(idx, { run: e.target.value })}
                      className="h-8 min-w-[140px] max-w-none flex-1 font-mono text-base sm:text-xs"
                    />
                    {g.hidden && (
                      <P.Badge
                        variant="outline"
                        data-testid={`${idPrefix}-hidden-badge-${idx}`}
                        className="shrink-0 border-needs-edge bg-needs-tint font-mono text-[10px] text-needs"
                      >
                        Hidden
                      </P.Badge>
                    )}
                    {isSystem1 ? (
                      <P.Badge
                        variant="outline"
                        data-testid={`${idPrefix}-kind-badge-${idx}`}
                        className="shrink-0 border-working-edge bg-working-tint font-mono text-[10px] text-working"
                      >
                        System-1
                      </P.Badge>
                    ) : (
                      judgeKind !== "deterministic" && (
                        <P.Badge
                          variant="outline"
                          data-testid={`${idPrefix}-kind-badge-${idx}`}
                          className="shrink-0 font-mono text-[10px]"
                        >
                          {judgeKind === "llm" ? "LLM" : "Hybrid"}
                        </P.Badge>
                      )
                    )}
                    {completeThreshold && (
                      <span className="shrink-0 rounded-sm border border-border bg-sidebar px-1.5 py-0.5 font-mono text-[10px] text-soft">
                        {g.metric.trim()} {g.op} {g.value.trim()}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-end gap-1">
                    <P.Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-expanded={optOpen}
                      data-testid={`${idPrefix}-options-toggle-${idx}`}
                      onClick={() => toggleOptions(g.key)}
                      className={
                        optionsCustomized
                          ? "h-7 gap-1 px-2 text-xs text-foreground"
                          : "h-7 gap-1 px-2 text-xs text-quiet"
                      }
                    >
                      {optOpen ? (
                        <ChevronDownIcon className="size-3" aria-hidden="true" />
                      ) : (
                        <ChevronRightIcon className="size-3" aria-hidden="true" />
                      )}
                      Options
                    </P.Button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => remove(idx)}
                      aria-label={`Remove goal ${idx + 1}`}
                      className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {optOpen && (
                  <div
                    data-testid={`${idPrefix}-options-panel-${idx}`}
                    className="flex flex-col gap-3 border-t border-border bg-sidebar/40 px-2.5 py-2.5"
                  >
                    <div className="grid grid-cols-1 items-end gap-2.5 @[540px]:grid-cols-[150px_minmax(0,1fr)_auto]">
                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor={`${idPrefix}-kind-${idx}`}
                          className="text-[11px] font-semibold text-foreground"
                        >
                          Judge type
                        </label>
                        <M.Select
                          id={`${idPrefix}-kind-${idx}`}
                          aria-label={`Goal judge type ${idx + 1}`}
                          value={judgeOption}
                          disabled={disabled}
                          onChange={(e) => {
                            const nextOpt = e.target.value as GoalJudgeOption;
                            if (nextOpt === "system1") {
                              update(idx, {
                                kind: "hybrid",
                                judgeId: g.judgeId?.trim() || "decision-s1",
                                review: false,
                              });
                            } else {
                              update(idx, {
                                kind: nextOpt,
                                judgeId: undefined,
                                review: nextOpt === "deterministic" ? false : g.review,
                              });
                            }
                          }}
                          className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                        >
                          {GOAL_KIND_OPTIONS.map((opt) => (
                            <P.NativeSelectOption key={opt.value} value={opt.value}>
                              {opt.label}
                            </P.NativeSelectOption>
                          ))}
                        </M.Select>
                      </div>

                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor={`${idPrefix}-watch-${idx}`}
                          className="text-[11px] font-semibold text-foreground"
                        >
                          watchPaths{" "}
                          <span className="font-normal text-quiet">(affected-only re-run)</span>
                        </label>
                        <M.TextInput
                          id={`${idPrefix}-watch-${idx}`}
                          aria-label={`Goal watch paths ${idx + 1}`}
                          placeholder="src/kernels/**, include/**"
                          value={g.watchPaths ?? ""}
                          disabled={disabled}
                          onChange={(e) => update(idx, { watchPaths: e.target.value })}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                      </div>

                      <div className="inline-flex h-8 items-center gap-1.5 px-1 text-xs text-soft">
                        <P.Checkbox
                          id={`${idPrefix}-hidden-${idx}`}
                          checked={Boolean(g.hidden)}
                          disabled={disabled}
                          onCheckedChange={(v) => update(idx, { hidden: v === true })}
                        />
                        <label
                          htmlFor={`${idPrefix}-hidden-${idx}`}
                          className="cursor-pointer whitespace-nowrap select-none"
                        >
                          Hidden (Judge-only)
                        </label>
                      </div>
                    </div>

                    {isSystem1 && (
                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor={`${idPrefix}-judge-id-${idx}`}
                          className="text-[11px] font-semibold text-foreground"
                        >
                          System-1 judge ID{" "}
                          <span className="font-mono font-normal text-quiet">
                            (goals[].judgeId)
                          </span>
                        </label>
                        <M.TextInput
                          id={`${idPrefix}-judge-id-${idx}`}
                          aria-label={`Goal System-1 judge ID ${idx + 1}`}
                          placeholder="decision-s1"
                          value={g.judgeId ?? ""}
                          disabled={disabled}
                          onChange={(e) => update(idx, { judgeId: e.target.value })}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                      </div>
                    )}

                    {(isSystem1 ||
                      judgeKind === "llm" ||
                      judgeKind === "hybrid" ||
                      Boolean(g.rubric)) && (
                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor={`${idPrefix}-rubric-${idx}`}
                          className="text-[11px] font-semibold text-foreground"
                        >
                          Judge rubric (optional)
                        </label>
                        <M.TextInput
                          id={`${idPrefix}-rubric-${idx}`}
                          aria-label={`Goal rubric ${idx + 1}`}
                          placeholder="Acceptance rubric checked by Reviewer / Auditor..."
                          value={g.rubric ?? ""}
                          disabled={disabled}
                          onChange={(e) => update(idx, { rubric: e.target.value })}
                          className="h-8 max-w-none text-base sm:text-xs"
                        />
                      </div>
                    )}

                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] font-semibold text-foreground">
                        Metric threshold{" "}
                        <span className="font-normal text-quiet">
                          (optional — complete all 3 fields, or leave blank for exit 0)
                        </span>
                      </span>
                      <div className="grid grid-cols-1 items-center gap-2 @[540px]:grid-cols-[minmax(0,1fr)_96px_110px]">
                        <M.TextInput
                          aria-label={`Goal metric ${idx + 1}`}
                          placeholder="metric (e.g. tok_s)"
                          value={g.metric}
                          disabled={disabled}
                          onChange={(e) => update(idx, { metric: e.target.value })}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                        <M.Select
                          aria-label={`Goal op ${idx + 1}`}
                          value={g.op}
                          disabled={disabled}
                          onChange={(e) => update(idx, { op: e.target.value as "" | Api.GuardOp })}
                          className="max-w-none [&_select]:h-8 [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
                        >
                          <P.NativeSelectOption value="">exit 0</P.NativeSelectOption>
                          {GUARD_OPS.map((op) => (
                            <P.NativeSelectOption key={op} value={op}>
                              {op}
                            </P.NativeSelectOption>
                          ))}
                        </M.Select>
                        <M.TextInput
                          aria-label={`Goal value ${idx + 1}`}
                          inputMode="decimal"
                          placeholder="target"
                          value={g.value}
                          disabled={disabled}
                          onChange={(e) => update(idx, { value: e.target.value })}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                      </div>
                      {partialThreshold && (
                        <p
                          data-testid={`${idPrefix}-threshold-warn-${idx}`}
                          className="text-[11px] text-needs"
                        >
                          Set metric, operator, and a numeric target together; incomplete thresholds
                          are omitted from YAML and evaluated by exit code only.
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ReadableCollectionsPicker({
  idPrefix,
  collections,
  selectedIds,
  onToggle,
  disabled,
  emptyText = "No existing collections yet — a campaign collection will be created on launch.",
  showItemCount = true,
}: {
  idPrefix: string;
  collections: readonly Api.KbCollection[];
  selectedIds: readonly string[];
  onToggle: (collectionId: string) => void;
  disabled?: boolean;
  emptyText?: string;
  showItemCount?: boolean;
}) {
  const visible = filterCampaignReadableCollections(collections);
  if (visible.length === 0) {
    return <p className="text-xs text-quiet">{emptyText}</p>;
  }
  return (
    <div
      data-testid={`${idPrefix}-readable-kb-picker`}
      className="grid grid-cols-1 gap-1.5 @[540px]:grid-cols-2"
    >
      {visible.map((col) => {
        const checked = selectedIds.includes(col.collectionId);
        const cbId = `${idPrefix}-kb-col-${col.collectionId}`;
        const isAutoGranted = col.kind === "shared" && col.autoGrantNewCampaigns === true;
        return (
          <div
            key={col.collectionId}
            data-testid={`${idPrefix}-kb-col-row-${col.collectionId}`}
            className="flex items-center gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs hover:bg-muted/50"
          >
            <P.Checkbox
              id={cbId}
              checked={checked}
              disabled={disabled}
              onCheckedChange={() => onToggle(col.collectionId)}
            />
            <label
              htmlFor={cbId}
              className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 select-none"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-medium text-foreground">{col.name}</span>
                {isAutoGranted && (
                  <P.Badge
                    variant="outline"
                    data-testid={`${idPrefix}-kb-auto-granted-${col.collectionId}`}
                    className="shrink-0 border-good-edge bg-good-tint font-mono text-[10px] text-good"
                  >
                    Auto-granted
                  </P.Badge>
                )}
              </span>
              {showItemCount && (
                <span className="shrink-0 font-mono text-[11px] text-quiet tabular-nums">
                  {col.itemCount ?? 0} {col.itemCount === 1 ? "item" : "items"}
                </span>
              )}
            </label>
          </div>
        );
      })}
    </div>
  );
}

export function EditablePathsField({
  id,
  label = "Editable paths (comma-separated)",
  value,
  onChange,
  disabled,
  placeholder = "Leave blank for all files (**), or e.g. src/**, zig/**",
  hint,
  showCount = true,
  suggestedChips,
  inputRef,
}: {
  id: string;
  label?: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  placeholder?: string;
  hint?: string;
  showCount?: boolean;
  suggestedChips?: readonly PathChipSuggestion[];
  inputRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const parsed = parseEditablePathsInput(value);
  const allFiles = isAllEditablePaths(parsed);
  const activeCountLabel = allFiles
    ? "All files (**)"
    : `${parsed.length} ${parsed.length === 1 ? "pattern" : "patterns"}`;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-semibold text-foreground">
          {label}
        </label>
        {showCount && <span className="font-mono text-[11px] text-quiet">{activeCountLabel}</span>}
      </div>
      <M.TextInput
        ref={inputRef}
        id={id}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="max-w-none font-mono text-base sm:text-xs"
      />
      {suggestedChips && suggestedChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {suggestedChips.map((chip) => (
            <button
              key={chip.pattern}
              type="button"
              disabled={disabled}
              data-testid={`path-chip-${chip.kind}`}
              onClick={() => onChange(applyPathChipToInput(value, chip.pattern))}
              className="inline-flex h-6 cursor-pointer items-center rounded-sm border border-brand-accent/40 bg-brand-accent-tint px-2 font-mono text-[11px] font-medium text-brand-accent transition-colors hover:bg-muted disabled:opacity-50"
            >
              {chip.label}
            </button>
          ))}
        </div>
      )}
      {hint && <p className="text-[11.5px] text-quiet">{hint}</p>}
    </div>
  );
}

export function GitSyncFields({
  idPrefix,
  mode,
  onModeChange,
  branch,
  onBranchChange,
  base,
  onBaseChange,
  showBase = false,
  disabled,
}: {
  idPrefix: string;
  mode: GitSyncMode;
  onModeChange: (next: GitSyncMode) => void;
  branch: string;
  onBranchChange: (next: string) => void;
  base?: string;
  onBaseChange?: (next: string) => void;
  showBase?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="@container flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-semibold text-foreground">
          Git auto-sync on promoted champion (
          <span className="font-mono font-normal text-quiet">git.onChampion</span>)
        </span>
        <div className="grid grid-cols-2 gap-2 @[540px]:grid-cols-4">
          {GIT_SYNC_OPTIONS.map((opt) => {
            const selected = mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled}
                aria-pressed={selected}
                onClick={() => onModeChange(opt.id)}
                className={
                  selected
                    ? "flex cursor-pointer flex-col gap-0.5 rounded-md border border-brand-accent bg-sidebar px-3 py-2 text-left outline-none ring-1 ring-brand-accent/25 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    : "flex cursor-pointer flex-col gap-0.5 rounded-md border border-border bg-background px-3 py-2 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                }
              >
                <span
                  className={
                    selected
                      ? "text-[13px] font-semibold text-brand-accent"
                      : "text-[13px] font-semibold text-foreground"
                  }
                >
                  {opt.label}
                </span>
                <span className="text-[11.5px] text-quiet">{opt.sub}</span>
              </button>
            );
          })}
        </div>
      </div>
      {mode !== "none" && (
        <div className={`grid grid-cols-1 gap-3 ${showBase ? "@[540px]:grid-cols-2" : ""}`}>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor={`${idPrefix}-git-branch`}
              className="text-xs font-semibold text-foreground"
            >
              Git branch
            </label>
            <M.TextInput
              id={`${idPrefix}-git-branch`}
              placeholder="thermite/champion"
              value={branch}
              disabled={disabled}
              onChange={(e) => onBranchChange(e.target.value)}
              className="max-w-none font-mono text-base sm:text-xs"
            />
          </div>
          {showBase && onBaseChange && (
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-git-base`}
                className="text-xs font-semibold text-foreground"
              >
                PR base branch (optional)
              </label>
              <M.TextInput
                id={`${idPrefix}-git-base`}
                placeholder="main"
                value={base ?? ""}
                disabled={disabled}
                onChange={(e) => onBaseChange(e.target.value)}
                className="max-w-none font-mono text-base sm:text-xs"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function CommandsAndScoreFields({
  idPrefix,
  mode,
  build,
  run,
  check,
  metric,
  direction,
  maxBlocks,
  showRun = true,
  showMetric = true,
  disabled,
  onChange,
}: {
  idPrefix: string;
  mode?: string;
  build: string;
  run: string;
  check: string;
  metric: string;
  direction: GoalDirection;
  maxBlocks?: HillClimbMaxBlocks;
  showRun?: boolean;
  showMetric?: boolean;
  disabled?: boolean;
  onChange: (patch: {
    build?: string;
    run?: string;
    check?: string;
    metric?: string;
    direction?: GoalDirection;
    maxBlocks?: HillClimbMaxBlocks;
  }) => void;
}) {
  return (
    <div className="@container flex flex-col gap-3.5">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-build`} className="text-xs font-semibold text-foreground">
          Build command (optional)
        </label>
        <M.TextInput
          id={`${idPrefix}-build`}
          placeholder="npm run build"
          value={build}
          disabled={disabled}
          onChange={(e) => onChange({ build: e.target.value })}
          className="max-w-none font-mono text-base sm:text-xs"
        />
      </div>

      {showRun && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-run`} className="text-xs font-semibold text-foreground">
            Measure / run command
          </label>
          <M.TextInput
            id={`${idPrefix}-run`}
            placeholder={
              mode === "goal" ? "npm test" : "node bench.mjs --size {size} --out {out}/res.json"
            }
            value={run}
            disabled={disabled}
            onChange={(e) => onChange({ run: e.target.value })}
            className="max-w-none font-mono text-base sm:text-xs"
          />
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-check`} className="text-xs font-semibold text-foreground">
          Check / verifier script
        </label>
        <M.TextInput
          id={`${idPrefix}-check`}
          placeholder="node check.mjs {out}/res.json"
          value={check}
          disabled={disabled}
          onChange={(e) => onChange({ check: e.target.value })}
          className="max-w-none font-mono text-base sm:text-xs"
        />
      </div>

      {showMetric && (
        <div className="grid grid-cols-1 gap-3.5 @[540px]:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${idPrefix}-metric`} className="text-xs font-semibold text-foreground">
              Primary metric key
            </label>
            <M.TextInput
              id={`${idPrefix}-metric`}
              placeholder="time_ms or tok_s"
              value={metric}
              disabled={disabled}
              onChange={(e) => onChange({ metric: e.target.value })}
              className="max-w-none font-mono text-base sm:text-xs"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${idPrefix}-dir`} className="text-xs font-semibold text-foreground">
              Goal direction
            </label>
            <M.Select
              id={`${idPrefix}-dir`}
              value={direction}
              disabled={disabled}
              onChange={(e) => onChange({ direction: e.target.value as GoalDirection })}
              className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
            >
              <P.NativeSelectOption value="min">Minimize (lower is better)</P.NativeSelectOption>
              <P.NativeSelectOption value="max">Maximize (higher is better)</P.NativeSelectOption>
            </M.Select>
          </div>
          {mode === "hill_climb" && maxBlocks !== undefined && (
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <label
                htmlFor={`${idPrefix}-max-blocks`}
                className="text-xs font-semibold text-foreground"
              >
                Max AB/BA blocks (optional)
              </label>
              <M.Select
                id={`${idPrefix}-max-blocks`}
                data-testid="score-max-blocks-select"
                value={String(maxBlocks)}
                disabled={disabled}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v === 4 || v === 6 || v === 8) onChange({ maxBlocks: v });
                }}
                className="max-w-[280px] [&_select]:text-base sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="4">4 (default)</P.NativeSelectOption>
                <P.NativeSelectOption value="6">
                  6 (extend inconclusive · 2 looks)
                </P.NativeSelectOption>
                <P.NativeSelectOption value="8">
                  8 (extend inconclusive · 3 looks)
                </P.NativeSelectOption>
              </M.Select>
              <span className="text-[11px] text-quiet">
                Regressing or flat patches stop at Block 2; promotions always require at least 4
                balanced blocks.
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const RUNTIME_MODE_OPTIONS: readonly { value: RuntimeMode; label: string }[] = [
  { value: "default", label: "Default" },
  { value: "oci", label: "OCI image" },
  { value: "dockerfile", label: "Repo Dockerfile" },
  { value: "inline", label: "Inline Dockerfile" },
];

export function RuntimeFields({
  idPrefix,
  value,
  onChange,
  disabled,
  allowBootstrapToggle = false,
  chosenByBootstrapMode,
  showJudgeSnapshotNotice = false,
  availableArtifacts = [],
  testIdPrefix = "rt",
}: {
  idPrefix: string;
  value: RuntimeDraft;
  onChange: (next: RuntimeDraft) => void;
  disabled?: boolean;
  allowBootstrapToggle?: boolean;
  chosenByBootstrapMode?: RuntimeMode;
  showJudgeSnapshotNotice?: boolean;
  availableArtifacts?: readonly Api.MachineArtifactInfo[];
  testIdPrefix?: string;
}) {
  const [expandedMounts, setExpandedMounts] = useState<Record<string, boolean>>({});
  const patch = (partial: Partial<RuntimeDraft>) => onChange({ ...value, ...partial });

  const hasV2MountMeta = (m: RuntimeMountDraft) =>
    Boolean(
      m.provider?.trim() ||
        m.source?.trim() ||
        m.revision?.trim() ||
        (m.files && m.files.length > 0) ||
        m.digest?.trim(),
    );

  const updateMount = (idx: number, partial: Partial<RuntimeMountDraft>) =>
    patch({
      mounts: value.mounts.map((m, i) => (i === idx ? { ...m, ...partial } : m)),
    });
  const removeMount = (idx: number) => patch({ mounts: value.mounts.filter((_, i) => i !== idx) });
  const addMount = (artifactName?: string) => {
    const clean = artifactName?.trim() ?? "";
    const defaultTarget = clean
      ? clean.startsWith("datasets/")
        ? `/data/${clean.slice("datasets/".length)}`
        : clean.startsWith("data/")
          ? `/${clean}`
          : `/artifacts/${clean}`
      : "";
    patch({
      mounts: [
        ...value.mounts,
        { key: nextRowKey("rtm"), artifact: clean, target: defaultTarget, env: "" },
      ],
    });
  };

  const updateEnv = (idx: number, partial: Partial<RuntimeEnvDraft>) =>
    patch({
      env: value.env.map((item, i) => (i === idx ? { ...item, ...partial } : item)),
    });
  const removeEnv = (idx: number) => patch({ env: value.env.filter((_, i) => i !== idx) });
  const addEnv = () =>
    patch({ env: [...value.env, { key: nextRowKey("rtenv"), name: "", value: "" }] });

  const inlineBytes = utf8ByteLength(value.dockerfileInline);
  const inlineTooLarge = inlineBytes > Api.MAX_DOCKERFILE_INLINE_BYTES;
  const unpinnedOci =
    !value.bootstrap &&
    value.mode === "oci" &&
    value.image.trim().length > 0 &&
    Api.isUnpinnedRuntimeImage(value.image.trim());
  const dedupedArtifacts = [
    ...new Map(availableArtifacts.filter((a) => a.available).map((a) => [a.name, a])).values(),
  ];
  const datalistId = `${idPrefix}-artifacts-list`;

  return (
    <div className="@container flex flex-col gap-3" data-testid={`${testIdPrefix}-runtime-section`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">Runtime Environment</span>
        {chosenByBootstrapMode ? (
          <span
            data-testid="boot-chosen-badge"
            className="inline-flex items-center rounded-sm border border-border px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-accent"
          >
            Chosen by bootstrap: {runtimeModeLabel(chosenByBootstrapMode)}
          </span>
        ) : (
          <span className="text-[11.5px] text-quiet">
            Prepared online (zero secrets), executed offline (
            <span className="font-mono">--network=none</span>).
          </span>
        )}
      </div>

      {allowBootstrapToggle && (
        <div className="flex items-start gap-2.5 rounded-md border border-border bg-background px-3 py-2.5">
          <P.Checkbox
            id={`${idPrefix}-rt-bootstrap`}
            data-testid="check-runtime-bootstrap"
            checked={value.bootstrap}
            disabled={disabled}
            onCheckedChange={(checked) => patch({ bootstrap: checked === true })}
            className="mt-0.5"
          />
          <label
            htmlFor={`${idPrefix}-rt-bootstrap`}
            className="min-w-0 flex-1 cursor-pointer text-xs select-none"
          >
            <span className="font-semibold text-foreground">
              Let bootstrap choose runtime{" "}
              <span className="font-mono text-[11px] font-normal text-quiet">(default)</span>
            </span>
            <span className="mt-0.5 block text-[11.5px] leading-relaxed text-quiet">
              Bootstrap Teacher inspects the repo and matched machines, chooses freely among
              Default, OCI image, Repo Dockerfile, or Inline Dockerfile (plus limits &amp; mounts),
              and lets you edit or switch before launch.
            </span>
          </label>
        </div>
      )}

      {allowBootstrapToggle && value.bootstrap ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={`${idPrefix}-rt-guidance`}
              className="text-xs font-semibold text-foreground"
            >
              Runtime guidance (optional)
            </label>
            <span className="font-mono text-[11px] text-quiet">runtime.guidance</span>
          </div>
          <M.TextInput
            id={`${idPrefix}-rt-guidance`}
            data-testid="input-bootstrap-guidance"
            placeholder="e.g. CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"
            value={value.guidance}
            disabled={disabled}
            onChange={(e) => patch({ guidance: e.target.value })}
            className="max-w-none text-base sm:text-xs"
          />
          <p className="text-[11.5px] text-quiet">
            Optional toolchain or base-image hints for Teacher. Uncheck above to configure runtime
            manually right now.
          </p>
        </div>
      ) : (
        <>
          <div
            role="radiogroup"
            aria-label="Runtime source"
            className="grid w-full grid-cols-2 gap-1 rounded-md border border-border bg-muted p-0.5 sm:inline-flex sm:w-auto sm:self-start"
          >
            {RUNTIME_MODE_OPTIONS.map((opt) => {
              const selected = value.mode === opt.value;
              return (
                // biome-ignore lint/a11y/useSemanticElements: segmented mode switcher
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={disabled}
                  data-testid={`${testIdPrefix}-mode-${opt.value}`}
                  onClick={() => patch({ mode: opt.value })}
                  className={`inline-flex h-7 cursor-pointer items-center justify-center rounded-sm px-2.5 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                    selected
                      ? "bg-background font-semibold text-foreground shadow-xs"
                      : "text-soft hover:text-foreground"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {showJudgeSnapshotNotice && (
            <M.Callout
              tone="info"
              eyebrow="proposed runtime · judge-snapshotted · not built yet"
              className="px-3 py-2"
            >
              <span className="text-xs">
                Review, switch modes, or edit the runtime below. Nothing is built or pulled on
                runners until you click <strong>Confirm &amp; start run</strong>.
              </span>
            </M.Callout>
          )}

          {value.mode === "default" && (
            <M.Callout
              tone="neutral"
              className="px-3 py-2"
              action={
                allowBootstrapToggle ? (
                  <P.Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => patch({ mode: "oci" })}
                  >
                    Configure OCI image
                  </P.Button>
                ) : undefined
              }
            >
              <span className="text-xs">
                Uses the runner default container (
                <span className="font-mono">{Api.DEFAULT_RUNTIME_TMPFS_MB} MiB /tmp</span> ·{" "}
                <span className="font-mono">{Api.DEFAULT_RUNTIME_MAX_PROCS} pids</span> ·{" "}
                <span className="font-mono">--network=none</span>).
              </span>
            </M.Callout>
          )}

          {value.mode === "oci" && (
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-rt-image`}
                className="text-xs font-semibold text-foreground"
              >
                OCI image reference (
                <span className="font-mono font-normal text-quiet">runtime.image</span>)
              </label>
              <M.TextInput
                id={`${idPrefix}-rt-image`}
                data-testid={`${testIdPrefix}-oci-image`}
                placeholder="ghcr.io/org/cuda12.9-zig0.17@sha256:..."
                value={value.image}
                disabled={disabled}
                onChange={(e) => patch({ image: e.target.value })}
                className="max-w-none font-mono text-base sm:text-xs"
              />
              {unpinnedOci && (
                <p className="text-[11.5px] text-needs">
                  Image tag omits <span className="font-mono">@sha256:…</span> — runner will pin its
                  digest per Judge epoch on first prepare.
                </p>
              )}
            </div>
          )}

          {value.mode === "dockerfile" && (
            <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={`${idPrefix}-rt-df`}
                  className="text-xs font-semibold text-foreground"
                >
                  Dockerfile path (Judge-snapshotted)
                </label>
                <M.TextInput
                  id={`${idPrefix}-rt-df`}
                  data-testid={`${testIdPrefix}-repo-dockerfile`}
                  placeholder=".thermite/Dockerfile"
                  value={value.dockerfile}
                  disabled={disabled}
                  onChange={(e) => patch({ dockerfile: e.target.value })}
                  className="max-w-none font-mono text-base sm:text-xs"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={`${idPrefix}-rt-ctx`}
                  className="text-xs font-semibold text-foreground"
                >
                  Build context
                </label>
                <M.TextInput
                  id={`${idPrefix}-rt-ctx`}
                  placeholder="."
                  value={value.context}
                  disabled={disabled}
                  onChange={(e) => patch({ context: e.target.value })}
                  className="max-w-none font-mono text-base sm:text-xs"
                />
              </div>
            </div>
          )}

          {value.mode === "inline" && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`${idPrefix}-rt-inline`}
                  className="text-xs font-semibold text-foreground"
                >
                  Inline Dockerfile (
                  <span className="font-mono font-normal text-quiet">
                    runtime.dockerfile_inline
                  </span>
                  )
                </label>
                <span
                  data-testid={`${testIdPrefix}-inline-bytes`}
                  className={`font-mono text-[11px] tabular-nums ${
                    inlineTooLarge ? "font-semibold text-wrong" : "text-quiet"
                  }`}
                >
                  {inlineBytes} / {Api.MAX_DOCKERFILE_INLINE_BYTES} B
                </span>
              </div>
              <M.TextArea
                id={`${idPrefix}-rt-inline`}
                data-testid={`${testIdPrefix}-inline-dockerfile`}
                rows={7}
                spellCheck={false}
                placeholder={
                  "# Author your Dockerfile here (<= 16 KiB)\nFROM nvidia/cuda:12.9.0-devel-ubuntu24.04\nRUN apt-get update && apt-get install -y --no-install-recommends python3\nWORKDIR /workspace"
                }
                value={value.dockerfileInline}
                disabled={disabled}
                onChange={(e) => patch({ dockerfileInline: e.target.value })}
                className="max-w-none font-mono text-base leading-relaxed sm:text-xs"
              />
              <p className="text-[11.5px] text-quiet">
                Stored immutably in <span className="font-mono">thermite.yaml</span> and
                materialized read-only in the Judge Snapshot (workers cannot edit it; later edits
                require Tier 3 <span className="font-mono">runs:edit_judge</span>).
              </p>
            </div>
          )}

          {value.mode !== "default" && (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor={`${idPrefix}-rt-tmpfs`}
                      className="text-xs font-semibold text-foreground"
                    >
                      tmpfs_mb (MiB)
                    </label>
                    <span className="font-mono text-[11px] text-quiet">
                      default {Api.DEFAULT_RUNTIME_TMPFS_MB}
                    </span>
                  </div>
                  <M.TextInput
                    id={`${idPrefix}-rt-tmpfs`}
                    type="number"
                    min={64}
                    max={16384}
                    value={value.tmpfsMb}
                    disabled={disabled}
                    onChange={(e) => patch({ tmpfsMb: e.target.value })}
                    className="max-w-none font-mono text-base sm:text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor={`${idPrefix}-rt-pids`}
                      className="text-xs font-semibold text-foreground"
                    >
                      max_procs (pids)
                    </label>
                    <span className="font-mono text-[11px] text-quiet">
                      default {Api.DEFAULT_RUNTIME_MAX_PROCS}
                    </span>
                  </div>
                  <M.TextInput
                    id={`${idPrefix}-rt-pids`}
                    type="number"
                    min={64}
                    max={8192}
                    value={value.maxProcs}
                    disabled={disabled}
                    onChange={(e) => patch({ maxProcs: e.target.value })}
                    className="max-w-none font-mono text-base sm:text-xs"
                  />
                </div>
              </div>

              <div className="flex items-center gap-2 text-xs text-soft">
                <P.Checkbox
                  id={`${idPrefix}-rt-tmpfs-exec`}
                  checked={value.tmpfsExec}
                  disabled={disabled}
                  onCheckedChange={(checked) => patch({ tmpfsExec: checked === true })}
                />
                <label htmlFor={`${idPrefix}-rt-tmpfs-exec`} className="cursor-pointer select-none">
                  Allow execution from <span className="font-mono">/tmp</span> (
                  <span className="font-mono">tmpfs_exec</span>, opt-in for JITs / compilers)
                </label>
              </div>

              {/* Named read-only Artifact mounts */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Artifact mounts (<span className="font-mono font-normal text-quiet">:ro</span>)
                  </span>
                  <P.Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => addMount()}
                    className="h-6 gap-1 px-2 text-xs text-brand-accent"
                  >
                    <PlusIcon className="size-3" aria-hidden="true" />
                    Add mount
                  </P.Button>
                </div>

                {dedupedArtifacts.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-quiet">
                    <span>Registered on matched machines:</span>
                    {dedupedArtifacts.map((art) => (
                      <button
                        key={art.name}
                        type="button"
                        disabled={disabled}
                        onClick={() => addMount(art.name)}
                        className="inline-flex h-5 cursor-pointer items-center rounded-sm border border-border bg-sidebar px-1.5 font-mono text-[10.5px] text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      >
                        + {art.name}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11.5px] text-quiet">
                    No named artifacts registered on matched machines — configure logical aliases in{" "}
                    <span className="font-mono">runner.json</span> or attach a provider-backed
                    artifact (mounted <span className="font-mono">:ro</span> under{" "}
                    <span className="font-mono">/artifacts/</span>,{" "}
                    <span className="font-mono">/data/</span>, or a provider-registered mount
                    prefix).
                  </p>
                )}

                {dedupedArtifacts.length > 0 && (
                  <datalist id={datalistId}>
                    {dedupedArtifacts.map((art) => (
                      <option key={art.name} value={art.name} />
                    ))}
                  </datalist>
                )}

                {value.mounts.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {value.mounts.map((m, idx) => {
                      const showMeta = expandedMounts[m.key] ?? hasV2MountMeta(m);
                      return (
                        <div
                          key={m.key}
                          className="flex flex-col gap-2 rounded-md border bg-background p-2"
                        >
                          <div className="grid grid-cols-1 items-center gap-2 @[540px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.85fr)_auto_auto_28px]">
                            <M.TextInput
                              aria-label={`Artifact name ${idx + 1}`}
                              list={dedupedArtifacts.length > 0 ? datalistId : undefined}
                              placeholder="datasets/bench"
                              value={m.artifact}
                              disabled={disabled}
                              onChange={(e) => updateMount(idx, { artifact: e.target.value })}
                              className="h-8 max-w-none font-mono text-base sm:text-xs"
                            />
                            <M.TextInput
                              aria-label={`Mount target ${idx + 1}`}
                              placeholder="/artifacts/dataset"
                              value={m.target}
                              disabled={disabled}
                              onChange={(e) => updateMount(idx, { target: e.target.value })}
                              className="h-8 max-w-none font-mono text-base sm:text-xs"
                            />
                            <M.TextInput
                              aria-label={`Mount env var ${idx + 1}`}
                              placeholder="ARTIFACT_PATH (opt)"
                              value={m.env}
                              disabled={disabled}
                              onChange={(e) => updateMount(idx, { env: e.target.value })}
                              className="h-8 max-w-none font-mono text-base sm:text-xs"
                            />
                            <span
                              title="Read-only mount"
                              className="inline-flex h-5 items-center justify-center rounded-sm border border-border bg-sidebar px-1.5 font-mono text-[10.5px] font-semibold text-soft"
                            >
                              ro
                            </span>
                            <button
                              type="button"
                              aria-expanded={showMeta}
                              aria-label={`Toggle provider source fields for mount ${idx + 1}`}
                              onClick={() =>
                                setExpandedMounts((prev) => ({
                                  ...prev,
                                  [m.key]: !showMeta,
                                }))
                              }
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-sm border border-border bg-sidebar px-1.5 font-mono text-[10.5px] text-soft hover:bg-muted hover:text-foreground"
                            >
                              {showMeta ? (
                                <ChevronDownIcon className="size-3" aria-hidden="true" />
                              ) : (
                                <ChevronRightIcon className="size-3" aria-hidden="true" />
                              )}
                              <span>Source</span>
                            </button>
                            <button
                              type="button"
                              disabled={disabled}
                              onClick={() => removeMount(idx)}
                              aria-label={`Remove artifact mount ${idx + 1}`}
                              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
                            >
                              <XIcon className="size-3.5" aria-hidden="true" />
                            </button>
                          </div>

                          {showMeta && (
                            <div className="grid grid-cols-1 gap-2 border-t border-border pt-2 @[540px]:grid-cols-2">
                              <M.TextInput
                                aria-label={`Mount provider ${idx + 1}`}
                                placeholder="Provider ID (e.g. artifact-s3)"
                                value={m.provider ?? ""}
                                disabled={disabled}
                                onChange={(e) => updateMount(idx, { provider: e.target.value })}
                                className="h-8 max-w-none font-mono text-base sm:text-xs"
                              />
                              <M.TextInput
                                aria-label={`Mount source ${idx + 1}`}
                                placeholder="Source ref (e.g. s3://bucket/prefix)"
                                value={m.source ?? ""}
                                disabled={disabled}
                                onChange={(e) => updateMount(idx, { source: e.target.value })}
                                className="h-8 max-w-none font-mono text-base sm:text-xs"
                              />
                              <M.TextInput
                                aria-label={`Mount revision ${idx + 1}`}
                                placeholder="Revision / version (opt)"
                                value={m.revision ?? ""}
                                disabled={disabled}
                                onChange={(e) => updateMount(idx, { revision: e.target.value })}
                                className="h-8 max-w-none font-mono text-base sm:text-xs"
                              />
                              <M.TextInput
                                aria-label={`Mount files ${idx + 1}`}
                                placeholder="File globs, comma-separated (opt)"
                                value={(m.files ?? []).join(", ")}
                                disabled={disabled}
                                onChange={(e) => {
                                  const nextFiles = e.target.value
                                    .split(",")
                                    .map((s) => s.trim())
                                    .filter(Boolean);
                                  updateMount(idx, { files: nextFiles });
                                }}
                                className="h-8 max-w-none font-mono text-base sm:text-xs"
                              />
                              <div className="@[540px]:col-span-2">
                                <M.TextInput
                                  aria-label={`Mount digest ${idx + 1}`}
                                  placeholder="Pinned digest sha256:... (opt)"
                                  value={m.digest ?? ""}
                                  disabled={disabled}
                                  onChange={(e) => updateMount(idx, { digest: e.target.value })}
                                  className="h-8 max-w-none font-mono text-base sm:text-xs"
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Non-secret campaign env vars */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Non-secret env (
                    <span className="font-mono font-normal text-quiet">runtime.env</span>)
                  </span>
                  <P.Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={disabled}
                    onClick={addEnv}
                    className="h-6 gap-1 px-2 text-xs text-brand-accent"
                  >
                    <PlusIcon className="size-3" aria-hidden="true" />
                    Add env
                  </P.Button>
                </div>
                {value.env.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {value.env.map((item, idx) => (
                      <div
                        key={item.key}
                        className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 @[540px]:grid-cols-[minmax(0,0.85fr)_minmax(0,1.2fr)_28px]"
                      >
                        <M.TextInput
                          aria-label={`Runtime env key ${idx + 1}`}
                          placeholder="OPTIMIZE_ARCH"
                          value={item.name}
                          disabled={disabled}
                          onChange={(e) => updateEnv(idx, { name: e.target.value })}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                        <M.TextInput
                          aria-label={`Runtime env value ${idx + 1}`}
                          placeholder="sm_70"
                          value={item.value}
                          disabled={disabled}
                          onChange={(e) => updateEnv(idx, { value: e.target.value })}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => removeEnv(idx)}
                          aria-label={`Remove runtime env ${idx + 1}`}
                          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
                        >
                          <XIcon className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
