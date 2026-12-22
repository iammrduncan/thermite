import { ThermiteError } from "../errors.ts";
import type { RunMode } from "../machine/index.ts";
import { scrubLogText, sliceUtf8HeadTail } from "../telemetry/redact.ts";
import { utf8ByteLength } from "../telemetry/types.ts";

type R<T> = Readonly<T>;
type P<T> = Promise<T>;

export const PLUGIN_HOOK_EVENTS = [
  "run.started",
  "teacher.before_round",
  "teacher.after_round",
  "worker.research_requested",
] as const;
export type PluginHookEvent = (typeof PLUGIN_HOOK_EVENTS)[number];

export const DEFAULT_PLUGIN_HOOK_PRIORITY = 100;
export const DEFAULT_PLUGIN_HOOK_TIMEOUT_MS = 5_000;
export const MIN_PLUGIN_HOOK_TIMEOUT_MS = 1;
export const MAX_PLUGIN_HOOK_TIMEOUT_MS = 60_000;
export const MAX_HOOK_EXTRA_PROMPT_BYTES = 4_096;
export const MAX_HOOK_TEXT_FIELD_BYTES = 512;

export type WorkerResearchRequestUrgency = "low" | "normal" | "high";
export type WorkerResearchRequest = R<{
  requestId: string;
  laneId: string;
  attemptId?: string;
  question: string;
  context?: string;
  urgency?: WorkerResearchRequestUrgency;
  requestedAt?: number;
}>;
export type PluginHookTriggerTeacher = R<{ reason: string; topic?: string }>;

export type PluginHookPayloads = R<{
  "run.started": {
    input: R<{
      runId: string;
      campaignId: string;
      mode: RunMode;
      objective?: string;
      hasActiveWebTools: boolean;
    }>;
    output: R<{ triggerTeacher?: PluginHookTriggerTeacher }> | undefined;
  };
  "teacher.before_round": {
    input: R<{
      runId: string;
      mode: RunMode;
      reason: string;
      targetId?: string;
      focusTopic?: string;
      pendingRequests: readonly WorkerResearchRequest[];
    }>;
    output: R<{ skip?: boolean; skipReason?: string; extraPrompt?: string }> | undefined;
  };
  "teacher.after_round": {
    input: R<{
      runId: string;
      mode: RunMode;
      reason: string;
      sessionId?: string;
      directiveCount: number;
      summary?: string;
    }>;
    output: undefined;
  };
  "worker.research_requested": {
    input: R<{
      runId: string;
      laneId: string;
      attemptId?: string;
      request: WorkerResearchRequest;
    }>;
    output:
      | R<{ suppressTrigger?: boolean; topicOverride?: string; extraPrompt?: string }>
      | undefined;
  };
}>;

export type PluginHookInput<E extends PluginHookEvent> = PluginHookPayloads[E]["input"];
export type PluginHookOutput<E extends PluginHookEvent> = PluginHookPayloads[E]["output"];
export type PluginHookContext = R<{ signal?: AbortSignal }>;
export type PluginHookHandler<E extends PluginHookEvent> =
  | ((input: PluginHookInput<E>, ctx: PluginHookContext) => void)
  | ((input: PluginHookInput<E>, ctx: PluginHookContext) => P<void>)
  | ((
      input: PluginHookInput<E>,
      ctx: PluginHookContext,
    ) => PluginHookOutput<E> | P<PluginHookOutput<E>>);

export type PluginHookOptions = R<{ priority?: number; timeoutMs?: number }>;
export type PluginHookRegistration<E extends PluginHookEvent = PluginHookEvent> = R<{
  id: string;
  pluginName: string;
  event: E;
  priority: number;
  order: number;
  timeoutMs: number;
  handler: PluginHookHandler<E>;
}>;
export type AnyPluginHookRegistration = {
  [K in PluginHookEvent]: PluginHookRegistration<K>;
}[PluginHookEvent];
export type PluginHookTimeoutRunner = <T>(fn: () => P<T>, timeoutMs: number) => P<T>;
export type PluginHookFailure = R<{
  hookId: string;
  pluginName: string;
  event: PluginHookEvent;
  error: string;
  timedOut: boolean;
}>;

export class PluginHookTimeoutError extends Error {
  override readonly name = "PluginHookTimeoutError";
  readonly timeoutMs: number;
  constructor(timeoutMs: number, message?: string) {
    super(message ?? `Plugin hook timed out after ${timeoutMs}ms.`);
    this.timeoutMs = timeoutMs;
  }
}

export type RunPluginHooksOptions = R<{
  withTimeout?: PluginHookTimeoutRunner;
  defaultTimeoutMs?: number;
  maxExtraPromptBytes?: number;
  signal?: AbortSignal;
  onError?: (failure: PluginHookFailure) => void;
}>;
export type PluginHookRunResult = R<{
  event: PluginHookEvent;
  executedCount: number;
  skip: boolean;
  skipReason?: string;
  suppressTrigger: boolean;
  topicOverride?: string;
  extraPrompt?: string;
  extraPromptBytes: number;
  extraPromptTruncated: boolean;
  triggerTeacher?: PluginHookTriggerTeacher;
  errors: readonly PluginHookFailure[];
}>;

const HOOK_EVENT_SET: ReadonlySet<string> = new Set(PLUGIN_HOOK_EVENTS);
const clampTimeout = (ms: number) =>
  Math.max(MIN_PLUGIN_HOOK_TIMEOUT_MS, Math.min(MAX_PLUGIN_HOOK_TIMEOUT_MS, Math.floor(ms)));
const cmpReg = (
  a: Pick<PluginHookRegistration, "priority" | "order">,
  b: Pick<PluginHookRegistration, "priority" | "order">,
) => a.priority - b.priority || a.order - b.order;

export const isPluginHookEvent = (v: unknown): v is PluginHookEvent =>
  typeof v === "string" && HOOK_EVENT_SET.has(v);

export function normalizePluginHookPriority(priority?: number): number {
  if (priority === undefined) return DEFAULT_PLUGIN_HOOK_PRIORITY;
  if (typeof priority !== "number" || !Number.isFinite(priority)) {
    throw new ThermiteError("VALIDATION_ERROR", "Plugin hook priority must be a finite number.");
  }
  return Math.trunc(priority);
}

export function normalizePluginHookTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_PLUGIN_HOOK_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Plugin hook timeoutMs must be a positive finite number.",
    );
  }
  return clampTimeout(timeoutMs);
}

function cleanText(raw: unknown, maxBytes = MAX_HOOK_TEXT_FIELD_BYTES): string | undefined {
  if (typeof raw !== "string") return undefined;
  const scrubbed = scrubLogText(raw.trim()).trim();
  if (!scrubbed) return undefined;
  return utf8ByteLength(scrubbed) > maxBytes ? sliceUtf8HeadTail(scrubbed, maxBytes) : scrubbed;
}

function isTimeoutFailure(err: unknown): boolean {
  if (err instanceof PluginHookTimeoutError) return true;
  if (typeof err === "object" && err !== null && "name" in err) {
    const n = (err as { readonly name?: unknown }).name;
    if (n === "TimeoutError" || n === "AbortError") return true;
  }
  return err instanceof Error && /\btimed?\s*out\b/i.test(err.message);
}

/** Pure Sans-I/O hook runner: priority ASC / order ASC, injectable timeout, fail-open, <= 4 KiB prompt. */
export async function runPluginHooks<E extends PluginHookEvent>(
  registrations: readonly AnyPluginHookRegistration[],
  event: E,
  input: PluginHookInput<E>,
  opts?: RunPluginHooksOptions,
): P<PluginHookRunResult> {
  const matching = registrations
    .filter((r) => r.event === event)
    .map((r) => r as unknown as PluginHookRegistration<E>)
    .sort(cmpReg);
  if (matching.length === 0) {
    return Object.freeze({
      event,
      executedCount: 0,
      skip: false,
      suppressTrigger: false,
      extraPromptBytes: 0,
      extraPromptTruncated: false,
      errors: Object.freeze([]),
    });
  }

  const rawMax = opts?.maxExtraPromptBytes ?? MAX_HOOK_EXTRA_PROMPT_BYTES;
  const maxPromptBytes = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(MAX_HOOK_EXTRA_PROMPT_BYTES, Math.floor(rawMax)))
    : MAX_HOOK_EXTRA_PROMPT_BYTES;
  const fallbackTimeout =
    opts?.defaultTimeoutMs !== undefined
      ? normalizePluginHookTimeoutMs(opts.defaultTimeoutMs)
      : DEFAULT_PLUGIN_HOOK_TIMEOUT_MS;
  const hookCtx: PluginHookContext = Object.freeze(opts?.signal ? { signal: opts.signal } : {});

  let skip = false;
  let skipReason: string | undefined;
  let suppressTrigger = false;
  let topicOverride: string | undefined;
  let triggerTeacher: PluginHookTriggerTeacher | undefined;
  const chunks: string[] = [];
  let promptBytes = 0;
  let truncated = false;
  const errors: PluginHookFailure[] = [];

  const appendPrompt = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const scrubbed = scrubLogText(raw.trim()).trim();
    if (!scrubbed) return;
    const sep = chunks.length > 0 ? 2 : 0;
    const rem = maxPromptBytes - promptBytes - sep;
    if (rem <= 0) {
      truncated = true;
      return;
    }
    const bytes = utf8ByteLength(scrubbed);
    if (bytes <= rem) {
      chunks.push(scrubbed);
      promptBytes += sep + bytes;
      return;
    }
    const bounded = sliceUtf8HeadTail(scrubbed, rem);
    const bBytes = utf8ByteLength(bounded);
    if (bounded.length > 0 && promptBytes + sep + bBytes <= maxPromptBytes) {
      chunks.push(bounded);
      promptBytes += sep + bBytes;
    }
    truncated = true;
  };

  for (const reg of matching) {
    const timeoutMs =
      Number.isFinite(reg.timeoutMs) && reg.timeoutMs > 0
        ? clampTimeout(reg.timeoutMs)
        : fallbackTimeout;
    let rawOut: unknown;
    try {
      const invoke = async () => await reg.handler(input, hookCtx);
      rawOut = opts?.withTimeout ? await opts.withTimeout(invoke, timeoutMs) : await invoke();
    } catch (err) {
      const rawErr = err instanceof Error ? err.message || err.name : String(err);
      const failure: PluginHookFailure = Object.freeze({
        hookId: reg.id,
        pluginName: reg.pluginName,
        event,
        error: cleanText(rawErr) ?? "Plugin hook failed.",
        timedOut: isTimeoutFailure(err),
      });
      errors.push(failure);
      try {
        opts?.onError?.(failure);
      } catch {
        // Observer errors must never violate fail-open isolation.
      }
      continue;
    }

    if (!rawOut || typeof rawOut !== "object" || Array.isArray(rawOut)) continue;
    const out = rawOut as Record<string, unknown>;
    if (event === "run.started") {
      const t = out.triggerTeacher;
      if (t && typeof t === "object" && !Array.isArray(t)) {
        const rec = t as Record<string, unknown>;
        const reason = cleanText(rec.reason);
        const topic = cleanText(rec.topic);
        if (reason) {
          if (!triggerTeacher)
            triggerTeacher = Object.freeze({ reason, ...(topic ? { topic } : {}) });
          else if (!triggerTeacher.topic && topic)
            triggerTeacher = Object.freeze({ ...triggerTeacher, topic });
        }
      }
    } else if (event === "teacher.before_round") {
      if (out.skip === true) {
        skip = true;
        if (!skipReason) skipReason = cleanText(out.skipReason);
      }
      appendPrompt(out.extraPrompt);
    } else if (event === "worker.research_requested") {
      if (out.suppressTrigger === true) suppressTrigger = true;
      if (!topicOverride) topicOverride = cleanText(out.topicOverride);
      appendPrompt(out.extraPrompt);
    }
  }

  let extraPrompt = chunks.length > 0 ? chunks.join("\n\n") : undefined;
  if (extraPrompt !== undefined && utf8ByteLength(extraPrompt) > maxPromptBytes) {
    extraPrompt = sliceUtf8HeadTail(extraPrompt, maxPromptBytes);
    truncated = true;
  }
  return Object.freeze({
    event,
    executedCount: matching.length,
    skip,
    ...(skipReason !== undefined ? { skipReason } : {}),
    suppressTrigger,
    ...(topicOverride !== undefined ? { topicOverride } : {}),
    ...(extraPrompt !== undefined ? { extraPrompt } : {}),
    extraPromptBytes: extraPrompt !== undefined ? utf8ByteLength(extraPrompt) : 0,
    extraPromptTruncated: truncated,
    ...(triggerTeacher !== undefined ? { triggerTeacher } : {}),
    errors: Object.freeze(errors),
  });
}

export type PluginHookRegistry = R<{
  register<E extends PluginHookEvent>(
    pluginName: string,
    event: E,
    handler: PluginHookHandler<E>,
    opts?: PluginHookOptions,
  ): () => void;
  unregisterPlugin(pluginName: string): number;
  list<E extends PluginHookEvent>(event: E): readonly PluginHookRegistration<E>[];
  list(): readonly AnyPluginHookRegistration[];
  list<E extends PluginHookEvent>(
    event?: E,
  ): readonly (PluginHookRegistration<E> | AnyPluginHookRegistration)[];
  has(event: PluginHookEvent): boolean;
  size(): number;
  run<E extends PluginHookEvent>(
    event: E,
    input: PluginHookInput<E>,
    opts?: RunPluginHooksOptions,
  ): P<PluginHookRunResult>;
}>;

export function createPluginHookRegistry(): PluginHookRegistry {
  let nextOrder = 0;
  const byEvent = new Map<PluginHookEvent, AnyPluginHookRegistration[]>();

  const register = <E extends PluginHookEvent>(
    pluginName: string,
    event: E,
    handler: PluginHookHandler<E>,
    opts?: PluginHookOptions,
  ): (() => void) => {
    const cleanPlugin = typeof pluginName === "string" ? pluginName.trim() : "";
    if (!cleanPlugin)
      throw new ThermiteError("VALIDATION_ERROR", "Plugin hook pluginName must be non-empty.");
    if (!isPluginHookEvent(event))
      throw new ThermiteError("VALIDATION_ERROR", `Unknown plugin hook event "${String(event)}".`);
    if (typeof handler !== "function")
      throw new ThermiteError("VALIDATION_ERROR", "Plugin hook handler must be a function.");
    const order = nextOrder++;
    const stored = Object.freeze({
      id: `${cleanPlugin}:${event}:${order}`,
      pluginName: cleanPlugin,
      event,
      priority: normalizePluginHookPriority(opts?.priority),
      order,
      timeoutMs: normalizePluginHookTimeoutMs(opts?.timeoutMs),
      handler,
    }) as unknown as AnyPluginHookRegistration;
    const bucket = byEvent.get(event) ?? [];
    bucket.push(stored);
    byEvent.set(event, bucket);

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const b = byEvent.get(event);
      if (!b) return;
      const i = b.indexOf(stored);
      if (i >= 0) b.splice(i, 1);
      if (b.length === 0) byEvent.delete(event);
    };
  };

  function list<E extends PluginHookEvent>(event: E): readonly PluginHookRegistration<E>[];
  function list(): readonly AnyPluginHookRegistration[];
  function list<E extends PluginHookEvent>(
    event?: E,
  ): readonly (PluginHookRegistration<E> | AnyPluginHookRegistration)[] {
    if (event !== undefined) {
      return Object.freeze(
        [...(byEvent.get(event) ?? [])].sort(cmpReg) as unknown as PluginHookRegistration<E>[],
      );
    }
    return Object.freeze([...byEvent.values()].flat().sort(cmpReg));
  }

  return Object.freeze({
    register,
    unregisterPlugin(pluginName: string) {
      let removed = 0;
      for (const [ev, b] of [...byEvent.entries()]) {
        for (let i = b.length - 1; i >= 0; i -= 1) {
          if (b[i]?.pluginName === pluginName) {
            b.splice(i, 1);
            removed += 1;
          }
        }
        if (b.length === 0) byEvent.delete(ev);
      }
      return removed;
    },
    list,
    has: (event: PluginHookEvent) => (byEvent.get(event)?.length ?? 0) > 0,
    size: () => [...byEvent.values()].reduce((acc, b) => acc + b.length, 0),
    run: <E extends PluginHookEvent>(
      event: E,
      input: PluginHookInput<E>,
      opts?: RunPluginHooksOptions,
    ) => runPluginHooks([...(byEvent.get(event) ?? [])], event, input, opts),
  });
}
