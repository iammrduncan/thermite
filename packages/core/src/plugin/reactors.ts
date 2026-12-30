import type { CoreReadActionName, InputOf, OutputOf } from "../api/index.ts";
import { ThermiteError } from "../errors.ts";
import {
  DOMAIN_EVENT_TYPES,
  EPHEMERAL_EVENT_TYPES,
  type PersistedDomainEvent,
  type StoredEvent,
} from "../machine/index.ts";

export type PersistedEventType = PersistedDomainEvent["type"];

const EPHEMERAL_SET: ReadonlySet<string> = new Set(EPHEMERAL_EVENT_TYPES);
export const PERSISTED_EVENT_TYPES: readonly PersistedEventType[] = Object.freeze(
  DOMAIN_EVENT_TYPES.filter((t): t is PersistedEventType => !EPHEMERAL_SET.has(t)),
);
export const PERSISTED_EVENT_TYPE_SET: ReadonlySet<string> = new Set(PERSISTED_EVENT_TYPES);

export const EVENT_REACTOR_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const MAX_REACTION_DEPTH = 2;
export const MAX_REACTOR_COOLDOWN_MS = 900_000;

export const REACTOR_READ_CAPABILITIES = [
  "runs:read",
  "compute:read",
  "kb:read",
  "dashboards:read",
  "notebooks:read",
] as const;
export type ReactorReadCapability = (typeof REACTOR_READ_CAPABILITIES)[number];
export const REACTOR_READ_CAPABILITY_SET: ReadonlySet<string> = new Set(REACTOR_READ_CAPABILITIES);

export const REACTOR_READ_ACTION_NAMES = [
  "campaigns.list",
  "campaigns.validate",
  "campaigns.dry_run",
  "campaigns.inspect_repo",
  "campaigns.drafts_list",
  "campaigns.drafts_get",
  "events.list",
  "logs.query",
  "logs.facets",
  "logs.context",
  "llm_requests.list",
  "llm_requests.get",
  "runs.list",
  "runs.get",
  "runs.get_campaign",
  "ideas.list",
  "runs.bootstrap_log",
  "attempts.list",
  "attempts.diff",
  "attempts.logs",
  "attempts.artifacts",
  "attempts.artifact_get",
  "needs.list",
  "machines.list",
  "machines.local_host_get",
  "machines.get",
  "kb.collections_list",
  "kb.tree",
  "kb.search",
  "kb.item_get",
  "kb.grants_list",
  "samples.matmul_cpu",
  "templates.list",
  "templates.get",
  "explorer.views_list",
  "analytics.query",
] as const satisfies readonly CoreReadActionName[];
export type ReactorReadActionName = (typeof REACTOR_READ_ACTION_NAMES)[number];
export const REACTOR_READ_ACTION_NAME_SET: ReadonlySet<string> = new Set(REACTOR_READ_ACTION_NAMES);
export function isReactorReadActionName(name: string): name is ReactorReadActionName {
  return REACTOR_READ_ACTION_NAME_SET.has(name);
}

export const EVENT_REACTOR_DEFAULTS = Object.freeze({
  concurrency: 1,
  maxQueueSize: 64,
  timeoutMs: 120_000,
  maxRetries: 2,
  retryBaseMs: 2_000,
  failureThreshold: 3,
  cooldownMs: 60_000,
  initialPosition: "latest" as const,
  catchUpBatchSize: 100,
});

export const EVENT_REACTOR_BOUNDS = Object.freeze({
  concurrency: Object.freeze({ min: 1, max: 4 }),
  maxQueueSize: Object.freeze({ min: 1, max: 256 }),
  timeoutMs: Object.freeze({ min: 1_000, max: 600_000 }),
  maxRetries: Object.freeze({ min: 0, max: 5 }),
  retryBaseMs: Object.freeze({ min: 1, max: 300_000 }),
  failureThreshold: Object.freeze({ min: 1, max: 20 }),
  cooldownMs: Object.freeze({ min: 1, max: MAX_REACTOR_COOLDOWN_MS }),
  catchUpBatchSize: Object.freeze({ min: 1, max: 500 }),
});

export type EventReactorCursor = Readonly<{
  load(): Promise<number | null>;
  save(seq: number): Promise<void>;
  initialPosition?: "latest" | "beginning";
  catchUpBatchSize?: number;
}>;

export type EventReactorContext = Readonly<{
  readonly signal: AbortSignal;
  readonly delivery: "live" | "catchup";
  readonly attempt: number;
  readonly headSeq: number;
  readonly isOfflineMode: () => Promise<boolean>;
  readonly callReadAction: <K extends ReactorReadActionName>(
    action: K,
    input: InputOf<K>,
  ) => Promise<OutputOf<K>>;
}>;

export type EventReactorSpec = Readonly<{
  readonly id: string;
  readonly events: readonly PersistedEventType[] | "*";
  readonly filter?: (stored: StoredEvent) => boolean;
  readonly key?: (stored: StoredEvent) => string;
  readonly cancelKeys?: (stored: StoredEvent) => readonly string[];
  readonly cancelOn?: Readonly<{
    readonly events: readonly PersistedEventType[];
    readonly keys: (stored: StoredEvent) => readonly string[];
  }>;
  readonly concurrency?: number;
  readonly maxQueueSize?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseMs?: number;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly cursor?: EventReactorCursor;
  handle(stored: StoredEvent, ctx: EventReactorContext): Promise<void>;
}>;

export type EventReactorHandle = Readonly<{
  dispose(): void;
  cancelByKey(key: string): Promise<void>;
  resetCircuit(): void;
}>;

export class EventReactorSkipError extends Error {
  override readonly name = "EventReactorSkipError";
  readonly reason: string;

  constructor(reason: string, message?: string) {
    const clean = typeof reason === "string" && reason.trim() ? reason.trim() : "skipped";
    super(message ?? `Event reactor skipped (${clean}).`);
    this.reason = clean;
  }
}

export type NormalizedEventReactorCursor = Readonly<{
  load: () => Promise<number | null>;
  save: (seq: number) => Promise<void>;
  initialPosition: "latest" | "beginning";
  catchUpBatchSize: number;
}>;

export type NormalizedEventReactorCancelOn = Readonly<{
  readonly events: readonly PersistedEventType[];
  readonly eventSet: ReadonlySet<PersistedEventType>;
  readonly keys: (stored: StoredEvent) => readonly string[];
}>;

export type NormalizedEventReactorSpec = Readonly<{
  readonly id: string;
  readonly qualifiedId: string;
  readonly events: readonly PersistedEventType[] | "*";
  readonly eventSet: ReadonlySet<PersistedEventType> | null;
  readonly filter?: (stored: StoredEvent) => boolean;
  readonly key?: (stored: StoredEvent) => string;
  readonly cancelKeys?: (stored: StoredEvent) => readonly string[];
  readonly cancelOn?: NormalizedEventReactorCancelOn;
  readonly concurrency: number;
  readonly maxQueueSize: number;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryBaseMs: number;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly cursor?: NormalizedEventReactorCursor;
  readonly handle: (stored: StoredEvent, ctx: EventReactorContext) => Promise<void>;
}>;

export const isPersistedEventType = (v: unknown): v is PersistedEventType =>
  typeof v === "string" && PERSISTED_EVENT_TYPE_SET.has(v);

function clampInt(
  raw: number | undefined,
  fallback: number,
  bounds: Readonly<{ min: number; max: number }>,
  label: string,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", `EventReactor ${label} must be a finite number.`);
  }
  const n = Math.floor(raw);
  return Math.max(bounds.min, Math.min(bounds.max, n));
}

function normalizePersistedEventList(
  raw: readonly PersistedEventType[],
  label: string,
): readonly PersistedEventType[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `EventReactor ${label} must be a non-empty array of persisted event types.`,
    );
  }
  const out: PersistedEventType[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPersistedEventType(item)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `EventReactor ${label} contains invalid or ephemeral event type "${String(item)}".`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

/**
 * Validates and normalizes an `EventReactorSpec`.
 * When `pluginName` is provided, accepts either a bare local id matching `EVENT_REACTOR_ID_RE`
 * (`"inbox-briefing"`) or a self-prefixed id (`"${pluginName}:inbox-briefing"`), rejecting
 * cross-plugin prefixes and canonicalizing `qualifiedId` to `"${pluginName}:${localId}"`.
 */
export function normalizeEventReactorSpec(
  spec: EventReactorSpec,
  pluginName?: string,
): NormalizedEventReactorSpec {
  if (!spec || typeof spec !== "object") {
    throw new ThermiteError("VALIDATION_ERROR", "EventReactor spec must be an object.");
  }
  const rawId = typeof spec.id === "string" ? spec.id.trim() : "";
  let localId = rawId;
  if (pluginName !== undefined) {
    const prefix = `${pluginName}:`;
    if (rawId.startsWith(prefix)) {
      localId = rawId.slice(prefix.length);
    }
  }
  if (!EVENT_REACTOR_ID_RE.test(localId)) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Invalid EventReactor id "${spec.id}" (must match ${EVENT_REACTOR_ID_RE.source}).`,
    );
  }
  const qualifiedId = pluginName !== undefined ? `${pluginName}:${localId}` : localId;

  let events: readonly PersistedEventType[] | "*";
  let eventSet: ReadonlySet<PersistedEventType> | null;
  if (spec.events === "*") {
    events = "*";
    eventSet = null;
  } else {
    events = normalizePersistedEventList(spec.events, "events");
    eventSet = new Set(events);
  }

  if (spec.filter !== undefined && typeof spec.filter !== "function") {
    throw new ThermiteError("VALIDATION_ERROR", "EventReactor filter must be a function.");
  }
  if (spec.key !== undefined && typeof spec.key !== "function") {
    throw new ThermiteError("VALIDATION_ERROR", "EventReactor key must be a function.");
  }
  if (spec.cancelKeys !== undefined && typeof spec.cancelKeys !== "function") {
    throw new ThermiteError("VALIDATION_ERROR", "EventReactor cancelKeys must be a function.");
  }
  if (typeof spec.handle !== "function") {
    throw new ThermiteError("VALIDATION_ERROR", "EventReactor handle must be a function.");
  }

  let cancelOn: NormalizedEventReactorCancelOn | undefined;
  if (spec.cancelOn !== undefined) {
    if (!spec.cancelOn || typeof spec.cancelOn !== "object") {
      throw new ThermiteError("VALIDATION_ERROR", "EventReactor cancelOn must be an object.");
    }
    if (typeof spec.cancelOn.keys !== "function") {
      throw new ThermiteError("VALIDATION_ERROR", "EventReactor cancelOn.keys must be a function.");
    }
    const cancelEvents = normalizePersistedEventList(spec.cancelOn.events, "cancelOn.events");
    cancelOn = Object.freeze({
      events: cancelEvents,
      eventSet: new Set(cancelEvents),
      keys: spec.cancelOn.keys,
    });
  }

  let cursor: NormalizedEventReactorCursor | undefined;
  if (spec.cursor !== undefined) {
    if (!spec.cursor || typeof spec.cursor !== "object") {
      throw new ThermiteError("VALIDATION_ERROR", "EventReactor cursor must be an object.");
    }
    if (typeof spec.cursor.load !== "function" || typeof spec.cursor.save !== "function") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "EventReactor cursor must provide load() and save(seq) functions.",
      );
    }
    const initialPosition = spec.cursor.initialPosition ?? EVENT_REACTOR_DEFAULTS.initialPosition;
    if (initialPosition !== "latest" && initialPosition !== "beginning") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `EventReactor cursor.initialPosition must be "latest" or "beginning".`,
      );
    }
    const catchUpBatchSize = clampInt(
      spec.cursor.catchUpBatchSize,
      EVENT_REACTOR_DEFAULTS.catchUpBatchSize,
      EVENT_REACTOR_BOUNDS.catchUpBatchSize,
      "cursor.catchUpBatchSize",
    );
    const rawCursor = spec.cursor;
    cursor = Object.freeze({
      load: () => rawCursor.load(),
      save: (seq: number) => rawCursor.save(seq),
      initialPosition,
      catchUpBatchSize,
    });
  }

  return Object.freeze({
    id: localId,
    qualifiedId,
    events,
    eventSet,
    ...(spec.filter ? { filter: spec.filter } : {}),
    ...(spec.key ? { key: spec.key } : {}),
    ...(spec.cancelKeys ? { cancelKeys: spec.cancelKeys } : {}),
    ...(cancelOn ? { cancelOn } : {}),
    concurrency: clampInt(
      spec.concurrency,
      EVENT_REACTOR_DEFAULTS.concurrency,
      EVENT_REACTOR_BOUNDS.concurrency,
      "concurrency",
    ),
    maxQueueSize: clampInt(
      spec.maxQueueSize,
      EVENT_REACTOR_DEFAULTS.maxQueueSize,
      EVENT_REACTOR_BOUNDS.maxQueueSize,
      "maxQueueSize",
    ),
    timeoutMs: clampInt(
      spec.timeoutMs,
      EVENT_REACTOR_DEFAULTS.timeoutMs,
      EVENT_REACTOR_BOUNDS.timeoutMs,
      "timeoutMs",
    ),
    maxRetries: clampInt(
      spec.maxRetries,
      EVENT_REACTOR_DEFAULTS.maxRetries,
      EVENT_REACTOR_BOUNDS.maxRetries,
      "maxRetries",
    ),
    retryBaseMs: clampInt(
      spec.retryBaseMs,
      EVENT_REACTOR_DEFAULTS.retryBaseMs,
      EVENT_REACTOR_BOUNDS.retryBaseMs,
      "retryBaseMs",
    ),
    failureThreshold: clampInt(
      spec.failureThreshold,
      EVENT_REACTOR_DEFAULTS.failureThreshold,
      EVENT_REACTOR_BOUNDS.failureThreshold,
      "failureThreshold",
    ),
    cooldownMs: clampInt(
      spec.cooldownMs,
      EVENT_REACTOR_DEFAULTS.cooldownMs,
      EVENT_REACTOR_BOUNDS.cooldownMs,
      "cooldownMs",
    ),
    ...(cursor ? { cursor } : {}),
    handle: (stored, ctx) => spec.handle(stored, ctx),
  });
}

export const validateEventReactorSpec = normalizeEventReactorSpec;

export function reactorMatchesEvent(
  spec: NormalizedEventReactorSpec,
  type: PersistedEventType,
): boolean {
  return spec.eventSet === null || spec.eventSet.has(type);
}

export function reactorMatchesCancelOn(
  spec: NormalizedEventReactorSpec,
  type: PersistedEventType,
): boolean {
  return spec.cancelOn?.eventSet.has(type) === true;
}

/**
 * Returns the deduplicated union of `spec.events` and `spec.cancelOn.events` (or `"*"` when
 * `spec.events === "*"`) for paginated catch-up and spillover SQL queries over `thermite_events`.
 */
export function reactorInterestedEventTypes(
  spec: NormalizedEventReactorSpec,
): readonly PersistedEventType[] | "*" {
  if (spec.events === "*") return "*";
  if (!spec.cancelOn) return spec.events;
  const out = [...spec.events];
  const seen = new Set<PersistedEventType>(spec.events);
  for (const evType of spec.cancelOn.events) {
    if (!seen.has(evType)) {
      seen.add(evType);
      out.push(evType);
    }
  }
  return Object.freeze(out);
}

export function resolveReactorDedupeKey(
  spec: NormalizedEventReactorSpec,
  stored: StoredEvent,
): string {
  const raw = spec.key ? spec.key(stored) : "";
  const clean = typeof raw === "string" ? raw.trim() : "";
  return clean || `ev:${stored.seq}`;
}

function normalizeKeyList(raw: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = typeof item === "string" ? item.trim() : "";
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return Object.freeze(out);
}

export function resolveReactorCancelKeys(
  spec: NormalizedEventReactorSpec,
  stored: StoredEvent,
): readonly string[] {
  if (!spec.cancelKeys) return Object.freeze([resolveReactorDedupeKey(spec, stored)]);
  const raw = spec.cancelKeys(stored);
  const normalized = Array.isArray(raw) ? normalizeKeyList(raw) : Object.freeze([]);
  return normalized.length > 0
    ? normalized
    : Object.freeze([resolveReactorDedupeKey(spec, stored)]);
}

export function resolveReactorCancelOnKeys(
  spec: NormalizedEventReactorSpec,
  stored: StoredEvent,
): readonly string[] {
  if (!spec.cancelOn?.eventSet.has(stored.event.type)) return Object.freeze([]);
  const raw = spec.cancelOn.keys(stored);
  return Array.isArray(raw) ? normalizeKeyList(raw) : Object.freeze([]);
}

export type ContiguousWatermarkSnapshot = Readonly<{
  readonly watermark: number;
  readonly spilledFromSeq: number | null;
  readonly pendingSeqs: readonly number[];
  readonly settledAboveWatermark: readonly number[];
}>;

export type ContiguousWatermarkTracker = Readonly<{
  readonly watermark: number;
  readonly spilledFromSeq: number | null;
  readonly pendingCount: number;
  track(seq: number): void;
  settle(seq: number): number;
  settleImmediate(seq: number): number;
  markSpilled(seq: number): number;
  setSpillover(nextSpilledFromSeq: number | null): number;
  snapshot(): ContiguousWatermarkSnapshot;
}>;

/**
 * Pure Sans-I/O contiguous watermark & spillover clamp tracker.
 * Guarantees:
 * - Watermark advances strictly to the highest contiguous settled `seq` with zero earlier pending seqs.
 * - `settleImmediate(seq)` settles `filter === false` / pre-enqueue skips immediately without waiting
 *   on unrelated work while still respecting any earlier pending seqs.
 * - While `spilledFromSeq !== null`, `watermark` is strictly clamped `<= spilledFromSeq - 1`.
 */
export function createContiguousWatermarkTracker(initialWatermark = 0): ContiguousWatermarkTracker {
  let watermark =
    Number.isFinite(initialWatermark) && initialWatermark > 0 ? Math.floor(initialWatermark) : 0;
  let spilledFromSeq: number | null = null;
  const pending = new Set<number>();
  const settled = new Set<number>();

  const recompute = (): number => {
    let ceiling = Number.POSITIVE_INFINITY;
    for (const seq of pending) {
      if (seq - 1 < ceiling) ceiling = seq - 1;
    }
    if (spilledFromSeq !== null) {
      ceiling = Math.min(ceiling, spilledFromSeq - 1);
    }
    for (const seq of [...settled]) {
      if (seq <= ceiling) {
        if (seq > watermark) watermark = seq;
        settled.delete(seq);
      }
    }
    return watermark;
  };

  const track = (seq: number): void => {
    const s = Math.floor(seq);
    if (!Number.isFinite(s) || s <= watermark) return;
    settled.delete(s);
    pending.add(s);
  };

  const settle = (seq: number): number => {
    const s = Math.floor(seq);
    if (!Number.isFinite(s)) return watermark;
    pending.delete(s);
    if (s > watermark) settled.add(s);
    return recompute();
  };

  const settleImmediate = (seq: number): number => {
    const s = Math.floor(seq);
    if (!Number.isFinite(s) || pending.has(s)) return watermark;
    if (s > watermark) settled.add(s);
    return recompute();
  };

  const markSpilled = (seq: number): number => {
    const s = Math.max(watermark + 1, Math.floor(seq));
    spilledFromSeq = spilledFromSeq === null ? s : Math.min(spilledFromSeq, s);
    recompute();
    return spilledFromSeq;
  };

  const setSpillover = (nextSpilledFromSeq: number | null): number => {
    if (nextSpilledFromSeq === null) {
      spilledFromSeq = null;
    } else {
      spilledFromSeq = Math.max(watermark + 1, Math.floor(nextSpilledFromSeq));
    }
    return recompute();
  };

  return {
    get watermark() {
      return watermark;
    },
    get spilledFromSeq() {
      return spilledFromSeq;
    },
    get pendingCount() {
      return pending.size;
    },
    track,
    settle,
    settleImmediate,
    markSpilled,
    setSpillover,
    snapshot: () =>
      Object.freeze({
        watermark,
        spilledFromSeq,
        pendingSeqs: Object.freeze([...pending].sort((a, b) => a - b)),
        settledAboveWatermark: Object.freeze([...settled].sort((a, b) => a - b)),
      }),
  };
}

export function computeReactorRetryDelayMs(retryBaseMs: number, failedAttempt: number): number {
  const base = Math.max(0, Math.floor(retryBaseMs));
  const exp = Math.max(0, Math.min(10, Math.floor(failedAttempt) - 1));
  return Math.min(MAX_REACTOR_COOLDOWN_MS, base * 2 ** exp);
}

export type ReactorCircuitState = Readonly<{
  readonly consecutiveFailures: number;
  readonly trips: number;
  readonly openUntilMs: number | null;
}>;

export type ReactorCircuitFailureResult = Readonly<{
  readonly tripped: boolean;
  readonly cooldownMs: number;
  readonly openUntilMs: number | null;
}>;

export type EventReactorCircuitBreaker = Readonly<{
  isOpen(nowMs: number): boolean;
  remainingCooldownMs(nowMs: number): number;
  recordSuccess(): void;
  recordFailure(nowMs: number): ReactorCircuitFailureResult;
  reset(): void;
  snapshot(): ReactorCircuitState;
}>;

/**
 * Pure Sans-I/O circuit breaker for reactor failure protection.
 * Trips after `failureThreshold` consecutive non-skip, non-cancelled failures, applying
 * exponential cooldown up to `MAX_REACTOR_COOLDOWN_MS` (15 minutes).
 */
export function createEventReactorCircuitBreaker(
  opts?: Readonly<{ failureThreshold?: number; cooldownMs?: number }>,
): EventReactorCircuitBreaker {
  const threshold = clampInt(
    opts?.failureThreshold,
    EVENT_REACTOR_DEFAULTS.failureThreshold,
    EVENT_REACTOR_BOUNDS.failureThreshold,
    "failureThreshold",
  );
  const baseCooldownMs = clampInt(
    opts?.cooldownMs,
    EVENT_REACTOR_DEFAULTS.cooldownMs,
    EVENT_REACTOR_BOUNDS.cooldownMs,
    "cooldownMs",
  );
  let consecutiveFailures = 0;
  let trips = 0;
  let openUntilMs: number | null = null;

  return {
    isOpen: (nowMs: number) => openUntilMs !== null && nowMs < openUntilMs,
    remainingCooldownMs: (nowMs: number) =>
      openUntilMs !== null && nowMs < openUntilMs ? openUntilMs - nowMs : 0,
    recordSuccess() {
      consecutiveFailures = 0;
      trips = 0;
      openUntilMs = null;
    },
    recordFailure(nowMs: number): ReactorCircuitFailureResult {
      consecutiveFailures += 1;
      if (consecutiveFailures < threshold) {
        return Object.freeze({ tripped: false, cooldownMs: 0, openUntilMs });
      }
      trips += 1;
      const cooldownMs = Math.min(
        MAX_REACTOR_COOLDOWN_MS,
        baseCooldownMs * 2 ** Math.min(trips - 1, 6),
      );
      openUntilMs = nowMs + cooldownMs;
      return Object.freeze({ tripped: true, cooldownMs, openUntilMs });
    },
    reset() {
      consecutiveFailures = 0;
      trips = 0;
      openUntilMs = null;
    },
    snapshot: () =>
      Object.freeze({
        consecutiveFailures,
        trips,
        openUntilMs,
      }),
  };
}
