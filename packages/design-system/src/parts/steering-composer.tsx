import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useRef,
} from "react";
import { cn } from "../lib/utils.ts";
import { Checkbox } from "../primitives/checkbox.tsx";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "../primitives/input-group.tsx";
import { NativeSelect, NativeSelectOption } from "../primitives/native-select.tsx";
import { Act } from "./act.tsx";
import { type Tone, toneChip, toneChipDot } from "./tone.ts";

export type SteeringRuleKind = "focus" | "avoid" | "constraint";

export interface SteeringLaneOption {
  id: string;
  label: string;
}

export interface SteeringStatusBadge {
  tone: Tone;
  label: string;
}

export interface SteeringComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  lanes?: readonly SteeringLaneOption[];
  /** Selected lane id, or `""` / `undefined` for `"All lanes"`. */
  laneId?: string;
  /** Emits the chosen lane id, or `""` when `"All lanes"` is selected. */
  onLaneChange?: (laneId: string) => void;
  keepAsRule?: boolean;
  onKeepAsRuleChange?: (keep: boolean) => void;
  ruleKind?: SteeringRuleKind;
  onRuleKindChange?: (kind: SteeringRuleKind) => void;
  disabled?: boolean;
  /** When set alongside `disabled`, renders a compact read-only strip instead of the input box. */
  disabledReason?: string;
  disabledAction?: ReactNode;
  sending?: boolean;
  statusBadge?: SteeringStatusBadge | null;
  hint?: ReactNode;
  error?: string | null;
  placeholder?: string;
  ariaLabel?: string;
  submitLabel?: string;
  /** Ref forwarded to the underlying `<textarea>` for external focus shortcuts. */
  inputRef?: Ref<HTMLTextAreaElement>;
  className?: string;
  innerClassName?: string;
}

const RULE_KINDS: readonly { value: SteeringRuleKind; label: string }[] = [
  { value: "focus", label: "Focus" },
  { value: "avoid", label: "Avoid" },
  { value: "constraint", label: "Constraint" },
];

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");

const matchMedia = (query: string) =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia(query).matches;

/** Bottom-docked CLI-style steering composer built on `InputGroup` + `InputGroupTextarea`. */
export function SteeringComposer({
  value,
  onChange,
  onSubmit,
  lanes,
  laneId,
  onLaneChange,
  keepAsRule = false,
  onKeepAsRuleChange,
  ruleKind = "focus",
  onRuleKindChange,
  disabled = false,
  disabledReason,
  disabledAction,
  sending = false,
  statusBadge,
  hint,
  error,
  placeholder = "Steer active turn… (Enter to send, Shift+Enter for newline)",
  ariaLabel = "Steer agent",
  submitLabel = "Send",
  inputRef,
  className,
  innerClassName,
}: SteeringComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const ruleCheckboxId = useId();
  const locked = disabled || sending;
  const canSubmit = !locked && value.trim().length > 0;

  const setTextareaRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      internalRef.current = node;
      if (typeof inputRef === "function") inputRef(node);
      else if (inputRef && "current" in inputRef) inputRef.current = node;
    },
    [inputRef],
  );

  // Firefox fallback when CSS `field-sizing: content` is unavailable.
  useEffect(() => {
    if (SUPPORTS_FIELD_SIZING) return;
    const el = internalRef.current;
    if (!el) return;
    if (value.length === 0) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    const maxHeight = matchMedia("(min-width: 768px)") ? 168 : 104;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [value]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSubmit) onSubmit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.currentTarget.blur();
      return;
    }
    if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.shiftKey || event.altKey) return;
    if (matchMedia("(pointer: coarse)") && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    if (canSubmit) onSubmit();
  };

  const currentLane = laneId ?? "";
  const seen = new Set<string>();
  const laneOptions: SteeringLaneOption[] = [];
  for (const lane of lanes ?? []) {
    if (!lane.id || seen.has(lane.id)) continue;
    seen.add(lane.id);
    laneOptions.push(lane);
  }
  if (currentLane && !seen.has(currentLane)) {
    laneOptions.unshift({ id: currentLane, label: currentLane });
  }

  return (
    <div
      data-slot="steering-composer"
      data-testid="steering-composer"
      className={cn(
        "w-full border-t bg-background px-3 py-2 in-data-[slot=thread-viewport-footer]:pb-0 md:px-4",
        className,
      )}
    >
      <div className={cn("mx-auto flex w-full max-w-4xl flex-col gap-1.5", innerClassName)}>
        {disabled && disabledReason ? (
          <div
            data-slot="steering-composer-readonly"
            className="flex min-h-9 items-center justify-between gap-2.5 rounded-md border bg-sidebar px-2.5 py-1.5 text-xs text-quiet"
          >
            <span>{disabledReason}</span>
            {disabledAction}
          </div>
        ) : (
          <>
            {hint != null && <div className="text-xs text-quiet">{hint}</div>}
            <form onSubmit={handleSubmit}>
              <InputGroup
                data-disabled={locked ? "true" : undefined}
                className="rounded-md border-edge bg-card dark:bg-card"
              >
                <div className="flex w-full items-start gap-2 px-2.5 pt-2 pb-1">
                  <span
                    aria-hidden="true"
                    className="select-none pt-0.5 font-mono text-sm leading-[1.45] font-semibold text-brand-accent"
                  >
                    &gt;
                  </span>
                  <InputGroupTextarea
                    ref={setTextareaRef}
                    rows={1}
                    value={value}
                    onChange={(event) => onChange(event.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder={placeholder}
                    disabled={locked}
                    aria-label={ariaLabel}
                    aria-invalid={error ? true : undefined}
                    data-testid="composer-textarea"
                    className="max-h-[104px] min-h-0 overflow-y-auto px-0 py-0.5 text-base leading-[1.45] placeholder:text-quiet sm:text-sm md:max-h-[168px]"
                  />
                </div>

                <InputGroupAddon
                  align="block-end"
                  className="w-full cursor-default flex-wrap items-center justify-between gap-2 rounded-b-[calc(var(--radius-md)-1px)] border-t bg-sidebar px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {onLaneChange && (
                      <NativeSelect
                        size="sm"
                        aria-label="Target lane"
                        data-testid="composer-target"
                        value={currentLane}
                        onChange={(event) => onLaneChange(event.target.value)}
                        disabled={locked}
                        className="w-auto [&_select]:h-8 [&_select]:rounded-sm [&_select]:border-edge [&_select]:bg-background [&_select]:pr-7 [&_select]:pl-2 [&_select]:font-mono [&_select]:text-base [&_select]:font-medium [&_select]:text-foreground sm:[&_select]:h-6.5 sm:[&_select]:text-xs dark:[&_select]:bg-background"
                      >
                        {laneOptions.map((lane) => (
                          <NativeSelectOption key={lane.id} value={lane.id}>
                            {lane.label}
                          </NativeSelectOption>
                        ))}
                        <NativeSelectOption value="">All lanes</NativeSelectOption>
                      </NativeSelect>
                    )}

                    {onKeepAsRuleChange && (
                      <label
                        htmlFor={ruleCheckboxId}
                        className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-normal whitespace-nowrap text-soft select-none"
                      >
                        <Checkbox
                          id={ruleCheckboxId}
                          data-testid="keep-as-rule"
                          checked={keepAsRule}
                          onCheckedChange={(checked) => onKeepAsRuleChange(checked === true)}
                          disabled={locked}
                        />
                        <span>Keep as active rule</span>
                      </label>
                    )}

                    {keepAsRule && onRuleKindChange && (
                      <fieldset
                        aria-label="Rule kind"
                        className="m-0 inline-flex items-center gap-0.5 rounded-sm border bg-muted p-0.5"
                      >
                        {RULE_KINDS.map((item) => {
                          const active = ruleKind === item.value;
                          return (
                            <button
                              key={item.value}
                              type="button"
                              aria-pressed={active}
                              disabled={locked}
                              onClick={() => onRuleKindChange(item.value)}
                              className={cn(
                                "h-5.5 cursor-pointer rounded-[3px] px-2 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                                active
                                  ? "bg-background font-semibold text-foreground"
                                  : "text-soft hover:text-foreground",
                              )}
                            >
                              {item.label}
                            </button>
                          );
                        })}
                      </fieldset>
                    )}
                  </div>

                  <div className="ml-auto flex shrink-0 items-center gap-2">
                    {statusBadge && (
                      <span
                        data-testid="delivery-badge"
                        className={cn(
                          "inline-flex h-5 flex-none items-center gap-1 rounded-sm border bg-background px-1.5 font-mono text-[10.5px] font-semibold whitespace-nowrap",
                          toneChip[statusBadge.tone],
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 flex-none rounded-full",
                            toneChipDot[statusBadge.tone],
                          )}
                        />
                        {statusBadge.label}
                      </span>
                    )}

                    <span
                      aria-hidden="true"
                      className="hidden font-mono text-[11px] font-normal whitespace-nowrap text-quiet sm:inline [@media(pointer:coarse)]:hidden"
                    >
                      Enter ↵
                    </span>

                    <Act
                      look="main"
                      type="submit"
                      disabled={!canSubmit}
                      className="h-7 rounded-md px-3 text-xs"
                    >
                      {sending ? "Sending…" : submitLabel}
                    </Act>
                  </div>
                </InputGroupAddon>
              </InputGroup>
            </form>
            {error && (
              <p role="alert" className="text-xs font-medium text-wrong">
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
