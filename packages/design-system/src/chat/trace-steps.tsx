import { CircleAlertIcon, CircleCheckIcon, LoaderCircleIcon, WrenchIcon } from "lucide-react";
import { type ComponentType, memo, type ReactNode, useMemo, useState } from "react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../primitives/trace.tsx";

export interface TraceReasoningStep {
  type: "reasoning";
  text: string;
}

export interface TraceToolStep {
  type: "tool";
  id: string;
  name: string;
  input?: unknown;
  inputPreview?: string;
  output?: string;
  error?: boolean;
  done: boolean;
  durationMs?: number;
}

export type TraceStep = TraceReasoningStep | TraceToolStep;

export interface ToolLabelSpec {
  icon?: ComponentType<{ className?: string }>;
  doing: string;
  done: string;
  failed: string;
  gist?: (input: Record<string, unknown> | undefined) => unknown;
}

const DEFAULT_MAX_CHARS = 4000;

const isFailedCall = (call: TraceToolStep) =>
  call.error === true || (call.done && call.output === undefined);

const firstText = (input: Record<string, unknown> | undefined) =>
  Object.values(input ?? {}).find((v): v is string => typeof v === "string" && v.trim() !== "");

function parsePreviewObject(preview: string | undefined): Record<string, unknown> | undefined {
  if (!preview) return undefined;
  const trimmed = preview.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Truncated JSON preview: fall back to single-line extraction below.
  }
  return undefined;
}

function gistFromPreview(preview: string | undefined): string {
  if (!preview) return "";
  const trimmed = preview.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    const match = trimmed.match(/"[^"\\]+"\s*:\s*"((?:[^"\\]|\\.)+)"/);
    if (match?.[1]) {
      const extracted = match[1]
        .replace(/\\n/g, " ")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
        .replace(/\s+/g, " ")
        .trim();
      if (extracted) return extracted;
    }
  }
  return trimmed.replace(/\s+/g, " ");
}

function formatDurationMs(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSecs = Math.round(seconds % 60);
  return remSecs === 0 ? `${mins}m` : `${mins}m ${remSecs}s`;
}

/**
 * API-agnostic collapsible agent trace rendering reasoning thoughts and tool invocations on top
 * of the stock `Trace` primitive. Reasoning starts folded with user-controlled expansion, while
 * compact 1-line tool rows stay stably visible across `turn_end` without violent auto-collapse.
 */
export const TraceSteps = memo(function TraceSteps({
  steps,
  working = false,
  toolLabels,
  renderToolBody,
  maxOutputChars = DEFAULT_MAX_CHARS,
}: {
  steps: readonly TraceStep[];
  working?: boolean;
  toolLabels?: Readonly<Record<string, ToolLabelSpec>>;
  /** Optional custom body renderer inside a tool's expanded trace panel. */
  renderToolBody?: (call: TraceToolStep) => ReactNode | undefined;
  maxOutputChars?: number;
}) {
  if (steps.length === 0) return null;

  const rows = steps.map((step, i) =>
    step.type === "reasoning" ? (
      <ThinkingRow
        // biome-ignore lint/suspicious/noArrayIndexKey: reasoning steps are ordered sequentially within a turn
        key={`reasoning-${i}`}
        text={step.text}
        running={working && i === steps.length - 1}
      />
    ) : (
      <ToolCallRow
        key={step.id}
        call={step}
        known={toolLabels?.[step.name]}
        renderToolBody={renderToolBody}
        maxOutputChars={maxOutputChars}
      />
    ),
  );

  return <Trace>{rows}</Trace>;
});

const ThinkingRow = memo(function ThinkingRow({
  text,
  running,
}: {
  text: string;
  running: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? "running" : undefined}>
          <TraceIcon>
            {running ? <LoaderCircleIcon className="animate-spin" /> : <CircleCheckIcon />}
          </TraceIcon>
          <TraceTitle>{running ? "Thinking" : "Thought"}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="whitespace-pre-wrap">
        {open ? text : null}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
});

const ToolCallRow = memo(function ToolCallRow({
  call,
  known,
  renderToolBody,
  maxOutputChars,
}: {
  call: TraceToolStep;
  known?: ToolLabelSpec;
  renderToolBody?: (call: TraceToolStep) => ReactNode | undefined;
  maxOutputChars: number;
}) {
  const [open, setOpen] = useState(false);
  const input = useMemo(
    () =>
      call.input && typeof call.input === "object"
        ? (call.input as Record<string, unknown>)
        : parsePreviewObject(call.inputPreview),
    [call.input, call.inputPreview],
  );
  const failed = isFailedCall(call);
  const Icon = !call.done
    ? LoaderCircleIcon
    : failed
      ? CircleAlertIcon
      : (known?.icon ?? WrenchIcon);
  const nameEl = <code className="font-mono text-[0.85em]">{call.name}</code>;
  const title = known ? (
    !call.done ? (
      known.doing
    ) : failed ? (
      known.failed
    ) : (
      known.done
    )
  ) : !call.done ? (
    <>Running {nameEl}</>
  ) : failed ? (
    <>{nameEl} failed</>
  ) : (
    <>Ran {nameEl}</>
  );
  const gist = useMemo(() => {
    const gistValue = known?.gist ? known.gist(input) : firstText(input);
    return gistValue != null && String(gistValue).trim() !== ""
      ? String(gistValue).replace(/\s+/g, " ").trim()
      : gistFromPreview(call.inputPreview);
  }, [known, input, call.inputPreview]);
  const duration = formatDurationMs(call.durationMs);

  // Compute formatted JSON input & truncated output lazily ONLY when expanded.
  const expandedContent = useMemo(() => {
    if (!open) return null;
    const customBody = renderToolBody?.(call);
    if (customBody !== undefined) return { customBody, inputText: "", shown: undefined };
    const inputText =
      call.inputPreview !== undefined
        ? call.inputPreview
        : JSON.stringify(call.input ?? {}, null, 2);
    const shown =
      call.output !== undefined && call.output.length > maxOutputChars
        ? `${call.output.slice(0, maxOutputChars)}…`
        : call.output;
    return { customBody: undefined, inputText, shown };
  }, [open, renderToolBody, call, maxOutputChars]);

  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>
        <TraceLine status={!call.done ? "running" : failed ? "error" : undefined}>
          <TraceIcon>
            <Icon className={call.done ? undefined : "animate-spin"} />
          </TraceIcon>
          <TraceTitle
            className={failed ? "shrink-0 font-medium" : "shrink-0 font-medium text-foreground"}
          >
            {title}
          </TraceTitle>
          {gist && <TraceDescription className="min-w-0 shrink truncate">{gist}</TraceDescription>}
          {duration && (
            <TraceDescription className="font-mono text-[11px] tabular-nums">
              {duration}
            </TraceDescription>
          )}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="grid gap-2">
        {open && expandedContent ? (
          <>
            {expandedContent.customBody !== undefined ? (
              expandedContent.customBody
            ) : (
              <>
                <ToolOutput label="Input" text={expandedContent.inputText} />
                {expandedContent.shown !== undefined && (
                  <ToolOutput
                    label={call.error ? "Error" : "Result"}
                    text={expandedContent.shown}
                    error={call.error}
                  />
                )}
              </>
            )}
            {call.done && call.output === undefined && (
              <p className="text-sm text-destructive">The turn ended before this tool returned.</p>
            )}
          </>
        ) : null}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
});

function ToolOutput({ label, text, error }: { label: string; text: string; error?: boolean }) {
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium text-foreground">{label}</span>
      <pre
        className={`max-h-64 overflow-auto rounded-md border p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words ${error ? "border-destructive/30 bg-destructive/5 text-destructive" : "bg-muted/50"}`}
      >
        {text}
      </pre>
    </div>
  );
}
