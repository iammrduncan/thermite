import { CheckIcon, ChevronsUpDownIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useId, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "../primitives/button.tsx";
import { Input } from "../primitives/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../primitives/popover.tsx";
import type { ProviderModel } from "./types.ts";

/** Formats known model capabilities into a short metadata line (context window, tools, vision, reasoning). */
export function aboutModel(m: ProviderModel): string {
  const n = m.contextWindow;
  const tokens = n ? (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}K`) : "";
  return [
    tokens && `${tokens} context`,
    m.supportsToolUse && "tools",
    m.supportsVision && "images",
    m.supportsReasoning && "reasoning",
  ]
    .filter(Boolean)
    .join(" · ");
}

const optionValue = (m: ProviderModel): string => m.value ?? m.id;

function orderByGroup(items: readonly ProviderModel[]): ProviderModel[] {
  const keys = [...new Set(items.map((m) => m.group ?? ""))];
  if (keys.length <= 1 && !keys[0]) return [...items];
  return keys.flatMap((k) => items.filter((m) => (m.group ?? "") === k));
}

function capOptions(items: readonly ProviderModel[], hasQuery: boolean): ProviderModel[] {
  const limit = hasQuery ? 80 : 60;
  if (items.length <= limit) return [...items];
  const groups: string[] = [];
  const byGroup = new Map<string, ProviderModel[]>();
  for (const m of items) {
    const g = m.group ?? "";
    let list = byGroup.get(g);
    if (!list) {
      list = [];
      byGroup.set(g, list);
      groups.push(g);
    }
    list.push(m);
  }
  if (groups.length <= 1) return items.slice(0, limit);
  const perGroup = Math.max(8, Math.floor(limit / groups.length));
  const out: ProviderModel[] = [];
  for (const g of groups) {
    const list = byGroup.get(g) ?? [];
    out.push(...list.slice(0, perGroup));
  }
  return out;
}

export interface ModelComboboxProps {
  id?: string;
  models: readonly ProviderModel[] | null;
  loading?: boolean;
  error?: string;
  value: string;
  onChange: (modelId: string) => void;
  onOpen?: () => void;
  onRetry?: () => void;
  disabled?: boolean;
  placeholder?: string;
  size?: "sm" | "md";
  allowClear?: boolean;
  clearLabel?: string;
  onRefresh?: () => void;
  refreshing?: boolean;
  notice?: ReactNode;
  renderGroupHeader?: (group: string) => ReactNode;
  triggerLabel?: ReactNode;
  className?: string;
}

/**
 * API-agnostic searchable model picker with keyboard navigation, optional grouping, render cap,
 * and typed-ID fallback so users can select a listed model or enter any unlisted model ID directly.
 */
export function ModelCombobox(props: ModelComboboxProps) {
  const { models, value, onChange, loading = false, error = "" } = props;
  const autoId = useId();
  const id = props.id ?? autoId;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const typed = query.trim();
  const q = typed.toLowerCase();
  const available = models ?? [];
  const ordered = orderByGroup(available);
  const matched = q
    ? ordered.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.name?.toLowerCase().includes(q) ||
          m.group?.toLowerCase().includes(q),
      )
    : ordered;
  const shown = capOptions(matched, Boolean(q));
  const hasExact = !typed || available.some((m) => m.id === typed || optionValue(m) === typed);
  const options = hasExact ? shown : [...shown, { id: typed, value: typed, name: "Use this id" }];
  const safeActive = options.length ? Math.min(active, options.length - 1) : 0;
  const optionId = (i: number) => `models-${id}-${i}`;
  const showClear = (props.allowClear ?? true) && Boolean(value);
  const selectedModel = available.find((m) => optionValue(m) === value);
  const triggerContent =
    props.triggerLabel !== undefined
      ? props.triggerLabel
      : value
        ? (selectedModel?.id ?? value)
        : (props.placeholder ?? "Pick a model");

  function toggle(next: boolean) {
    setOpen(next);
    if (!next) return;
    setQuery("");
    const idx = capOptions(ordered, false).findIndex((m) => optionValue(m) === value);
    setActive(Math.max(0, idx));
    props.onOpen?.();
  }

  function pick(model: string) {
    onChange(model);
    setOpen(false);
  }

  useEffect(() => {
    if (open) {
      document.getElementById(`models-${id}-${safeActive}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [open, id, safeActive]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const max = Math.max(options.length - 1, 0);
      setActive(Math.min(Math.max(safeActive + (event.key === "ArrowDown" ? 1 : -1), 0), max));
    } else if (event.key === "Enter") {
      const target = options[safeActive];
      if (!target) return;
      event.preventDefault();
      pick(optionValue(target));
    }
  }

  return (
    <div className={cn("grid gap-1", props.className)}>
      <Popover open={open} onOpenChange={toggle}>
        <PopoverTrigger asChild disabled={props.disabled}>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className={cn(
              "w-full justify-between font-normal",
              props.size === "sm" ? "h-8 px-2.5 text-[13px]" : "h-(--control-h) px-3",
            )}
          >
            <span
              className={cn(
                "flex min-w-0 items-center gap-1.5 truncate",
                !value && "text-muted-foreground",
              )}
            >
              {triggerContent}
            </span>
            <ChevronsUpDownIcon className="shrink-0 text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-(--radix-popover-trigger-width) min-w-64 gap-0 p-0"
        >
          <div className={cn("flex items-center border-b", props.onRefresh && "gap-1 pr-1")}>
            <Input
              autoFocus
              role="combobox"
              aria-expanded
              aria-controls={`models-${id}`}
              aria-activedescendant={options[safeActive] ? optionId(safeActive) : undefined}
              aria-label="Search models, or type a model id"
              placeholder={
                available.length > 1
                  ? `Search ${available.length} models, or type a model id`
                  : "Search, or type a model id"
              }
              className="flex-1 rounded-none border-0 bg-transparent text-base shadow-none focus-visible:ring-0 sm:text-[13px] md:text-[13px] dark:bg-transparent"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
            />
            {props.onRefresh && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={props.refreshing}
                aria-label="Refresh models"
                className="shrink-0 text-muted-foreground hover:text-foreground"
                onMouseDown={(e) => e.preventDefault()}
                onClick={props.onRefresh}
              >
                <RefreshCwIcon className={cn("size-3.5", props.refreshing && "animate-spin")} />
              </Button>
            )}
          </div>
          <div id={`models-${id}`} role="listbox" className="max-h-72 overflow-y-auto p-1">
            {(loading || (models === null && !error)) && (
              <p className="flex items-center gap-2 p-2 text-muted-foreground">
                <LoaderCircleIcon className="size-4 animate-spin" /> Loading models
              </p>
            )}
            {!loading && models !== null && options.length === 0 && (
              <p className="p-2 text-muted-foreground">This provider lists no models.</p>
            )}
            {options.map((m, i) => {
              const prevGroup = i > 0 ? options[i - 1]?.group : undefined;
              const detail = [m.name !== m.id && m.name, aboutModel(m)].filter(Boolean).join(" · ");
              const optVal = optionValue(m);
              const isSelected = optVal === value;
              const key = m.value ?? (m.group ? `${m.group}:${m.id}` : m.id);
              return (
                <Fragment key={key}>
                  {m.group && m.group !== prevGroup && (
                    <div
                      role="presentation"
                      className={cn(
                        "px-2 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground",
                        i > 0 ? "mt-1.5 border-t pt-2" : "pt-1",
                      )}
                    >
                      {props.renderGroupHeader ? props.renderGroupHeader(m.group) : m.group}
                    </div>
                  )}
                  {!m.group && prevGroup && <div role="presentation" className="my-1 border-t" />}
                  {/* biome-ignore lint/a11y/useFocusableInteractive: focus remains on the combobox input via aria-activedescendant */}
                  {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection handled by combobox input */}
                  <div
                    id={optionId(i)}
                    role="option"
                    aria-selected={isSelected}
                    className={cn(
                      "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5",
                      i === safeActive && "bg-accent text-accent-foreground",
                    )}
                    onMouseMove={() => setActive(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(optVal)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{m.id}</span>
                      {detail && (
                        <span className="block truncate text-xs text-muted-foreground">
                          {detail}
                        </span>
                      )}
                    </span>
                    {isSelected && <CheckIcon className="size-4 shrink-0" />}
                  </div>
                </Fragment>
              );
            })}
          </div>
          {matched.length > shown.length && (
            <p className="border-t px-2.5 py-1.5 text-xs text-muted-foreground">
              Showing {shown.length} of {matched.length} —{" "}
              {q ? "keep typing to narrow" : "type to filter"}
            </p>
          )}
          {props.notice && (
            <div className="border-t px-2.5 py-1.5 text-xs text-muted-foreground">
              {props.notice}
            </div>
          )}
          {(error || showClear) && (
            <div className="flex items-center gap-2 border-t p-1.5">
              {error && (
                <span className="min-w-0 flex-1 px-1 text-xs text-destructive">{error}</span>
              )}
              {error && props.onRetry && (
                <Button type="button" size="xs" variant="ghost" onClick={props.onRetry}>
                  Try again
                </Button>
              )}
              {showClear && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="ml-auto"
                  onClick={() => pick("")}
                >
                  {props.clearLabel ?? "Clear"}
                </Button>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>
      {error && !open && <span className="text-xs font-normal text-destructive">{error}</span>}
    </div>
  );
}
