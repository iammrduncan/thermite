import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { PlusIcon, XIcon } from "lucide-react";
import type * as Api from "./api.ts";
import {
  GIT_SYNC_OPTIONS,
  type GitSyncMode,
  type GoalDirection,
  GUARD_OPS,
  type GuardDraft,
  isAllEditablePaths,
  type MetricDraft,
  nextRowKey,
  parseEditablePathsInput,
} from "./campaign-draft.ts";
import { applyPathChipToInput, type PathChipSuggestion } from "./run-config-errors.ts";

export type GoalRowDraft = {
  key: string;
  id: string;
  run: string;
  metric: string;
  op: "" | Api.GuardOp;
  value: string;
  review: boolean;
};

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
    <div className="flex flex-col gap-2">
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
              className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 sm:grid-cols-[minmax(0,1.2fr)_110px_80px_minmax(0,1fr)_28px]"
            >
              <M.TextInput
                aria-label={`${title} metric key ${idx + 1}`}
                placeholder="metric_key"
                value={item.metric}
                disabled={disabled}
                onChange={(e) => update(idx, { metric: e.target.value })}
                className="h-7.5 max-w-none font-mono text-base sm:text-xs"
              />
              <M.Select
                aria-label={`${title} direction ${idx + 1}`}
                value={item.direction}
                disabled={disabled}
                onChange={(e) => update(idx, { direction: e.target.value as GoalDirection })}
                className="max-w-none [&_select]:h-7.5 [&_select]:text-base sm:[&_select]:text-xs"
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
                className="h-7.5 max-w-none font-mono text-base sm:text-xs"
              />
              <M.TextInput
                aria-label={`${title} label ${idx + 1}`}
                placeholder="Label (optional)"
                value={item.label}
                disabled={disabled}
                onChange={(e) => update(idx, { label: e.target.value })}
                className="h-7.5 max-w-none text-base sm:text-xs"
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
    <div className="flex flex-col gap-2">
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
              className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 sm:grid-cols-[minmax(0,1.2fr)_72px_96px_minmax(0,1fr)_28px]"
            >
              <M.TextInput
                aria-label={`Guard metric key ${idx + 1}`}
                placeholder="max_ram_mb"
                value={item.metric}
                disabled={disabled}
                onChange={(e) => update(idx, { metric: e.target.value })}
                className="h-7.5 max-w-none font-mono text-base sm:text-xs"
              />
              <M.Select
                aria-label={`Guard operator ${idx + 1}`}
                value={item.op}
                disabled={disabled}
                onChange={(e) => update(idx, { op: e.target.value as Api.GuardOp })}
                className="max-w-none [&_select]:h-7.5 [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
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
                className="h-7.5 max-w-none font-mono text-base sm:text-xs"
              />
              <M.TextInput
                aria-label={`Guard label ${idx + 1}`}
                placeholder="Label (optional)"
                value={item.label}
                disabled={disabled}
                onChange={(e) => update(idx, { label: e.target.value })}
                className="h-7.5 max-w-none text-base sm:text-xs"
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

export function GoalListEditor({
  items,
  onChange,
  disabled,
  idPrefix = "goal",
}: {
  items: readonly GoalRowDraft[];
  onChange: (next: GoalRowDraft[]) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const update = (idx: number, patch: Partial<GoalRowDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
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
      },
    ]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground">Goals</span>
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
          className="h-6 gap-1 px-2 text-xs text-brand-accent"
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          Add goal
        </P.Button>
      </div>
      {items.length === 0 ? (
        <p className="rounded-md border border-dashed bg-background px-3 py-2 text-xs text-quiet">
          No goals defined — add at least one goal with an ID and run command.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((g, idx) => (
            <div key={g.key} className="flex flex-col gap-2 rounded-md border bg-background p-2.5">
              <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[140px_minmax(0,1fr)_28px]">
                <M.TextInput
                  aria-label={`Goal id ${idx + 1}`}
                  placeholder="goal-id"
                  value={g.id}
                  disabled={disabled}
                  onChange={(e) => update(idx, { id: e.target.value })}
                  className="h-7.5 max-w-none font-mono text-base sm:text-xs"
                />
                <M.TextInput
                  aria-label={`Goal run command ${idx + 1}`}
                  placeholder="npm test"
                  value={g.run}
                  disabled={disabled}
                  onChange={(e) => update(idx, { run: e.target.value })}
                  className="h-7.5 max-w-none font-mono text-base sm:text-xs"
                />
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
              <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_96px_100px_auto]">
                <M.TextInput
                  aria-label={`Goal metric ${idx + 1}`}
                  placeholder="metric (optional)"
                  value={g.metric}
                  disabled={disabled}
                  onChange={(e) => update(idx, { metric: e.target.value })}
                  className="h-7.5 max-w-none font-mono text-base sm:text-xs"
                />
                <M.Select
                  aria-label={`Goal op ${idx + 1}`}
                  value={g.op}
                  disabled={disabled}
                  onChange={(e) => update(idx, { op: e.target.value as "" | Api.GuardOp })}
                  className="max-w-none [&_select]:h-7.5 [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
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
                  className="h-7.5 max-w-none font-mono text-base sm:text-xs"
                />
                <div className="inline-flex items-center gap-1.5 px-1 text-xs text-soft">
                  <P.Checkbox
                    id={`${idPrefix}-goal-review-${idx}`}
                    checked={g.review}
                    disabled={disabled}
                    onCheckedChange={(v) => update(idx, { review: v === true })}
                  />
                  <label
                    htmlFor={`${idPrefix}-goal-review-${idx}`}
                    className="cursor-pointer select-none"
                  >
                    Review
                  </label>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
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
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-semibold text-foreground">
          Git auto-sync on promoted champion (
          <span className="font-mono font-normal text-quiet">git.onChampion</span>)
        </span>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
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
        <div className={`grid grid-cols-1 gap-3 ${showBase ? "sm:grid-cols-2" : ""}`}>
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
  showRun?: boolean;
  showMetric?: boolean;
  disabled?: boolean;
  onChange: (patch: {
    build?: string;
    run?: string;
    check?: string;
    metric?: string;
    direction?: GoalDirection;
  }) => void;
}) {
  return (
    <div className="flex flex-col gap-3.5">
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
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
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
        </div>
      )}
    </div>
  );
}
