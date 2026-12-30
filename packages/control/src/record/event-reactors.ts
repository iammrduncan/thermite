import { AsyncLocalStorage } from "node:async_hooks";
import {
  type CoreReadActionName,
  type DoorExecutor,
  type InputOf,
  isCoreReadActionName,
  type OutputOf,
} from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { ControlState, PersistedDomainEvent, StoredEvent } from "@thermite/core/machine";
import {
  type ContiguousWatermarkTracker,
  computeReactorRetryDelayMs,
  createContiguousWatermarkTracker,
  createEventReactorCircuitBreaker,
  type EventReactorContext,
  type EventReactorHandle,
  EventReactorSkipError,
  MAX_REACTION_DEPTH,
  type NormalizedEventReactorSpec,
  type PersistedEventType,
  type PluginHostEventReactorBridge,
  type PluginSql,
  REACTOR_READ_CAPABILITIES,
  REACTOR_READ_CAPABILITY_SET,
  reactorInterestedEventTypes,
  reactorMatchesCancelOn,
  reactorMatchesEvent,
  resolveReactorCancelKeys,
  resolveReactorCancelOnKeys,
  resolveReactorDedupeKey,
} from "@thermite/core/plugin";
import type { Capability, PolicyGrant } from "@thermite/core/policy";
import { type Clock, createSystemClock } from "../lib/task-scope.ts";

export type ReactorCausalMeta = Readonly<{
  readonly originReactor: string;
  readonly depth: number;
}>;

export const reactorAls = new AsyncLocalStorage<ReactorCausalMeta>();

export function getReactorCausalMeta(): ReactorCausalMeta | undefined {
  return reactorAls.getStore();
}

export function runOutsideReactorAls<T>(fn: () => T): T {
  return reactorAls.exit(fn);
}

export type EventReactorHostDeps = Readonly<{
  readonly sql: PluginSql;
  readonly getState: () => ControlState;
  readonly getDoor?: () => DoorExecutor | null;
  readonly isOfflineMode?: () => Promise<boolean> | boolean;
  readonly clock?: Clock;
  readonly shutdownSignal?: AbortSignal;
  readonly log?: (msg: string) => void;
}>;

export type EventReactorStats = Readonly<{
  readonly qualifiedId: string;
  readonly pluginName: string;
  readonly mode: "catching_up" | "live";
  readonly watermark: number;
  readonly spilledFromSeq: number | null;
  readonly queued: number;
  readonly inFlight: number;
  readonly droppedCount: number;
}>;

export type EventReactorHost = Readonly<{
  readonly pluginHostBridge: PluginHostEventReactorBridge;
  register(
    pluginName: string,
    spec: NormalizedEventReactorSpec,
    pluginSignal: AbortSignal,
  ): EventReactorHandle;
  notifyPersisted(
    events: readonly StoredEvent[],
    headSeq: number,
    causalMeta?: ReactorCausalMeta,
  ): void;
  abortAll(reason?: string): void;
  drainPlugin(pluginName: string, opts?: Readonly<{ graceMs?: number }>): Promise<void>;
  drain(opts?: Readonly<{ graceMs?: number }>): Promise<void>;
  getStats(qualifiedId: string): EventReactorStats | null;
  size(): number;
}>;

type EventRow = {
  seq: string | number;
  at: string | number;
  payload: string | PersistedDomainEvent;
};

type QueuedEntry = {
  stored: StoredEvent;
  delivery: "live" | "catchup";
  dedupeKey: string;
  cancelKeys: readonly string[];
  incomingDepth: number;
  retryAttempt: number;
  readyAtMs: number;
  retryWaitAc?: AbortController;
};

type InFlightEntry = {
  readonly seq: number;
  readonly dedupeKey: string;
  readonly cancelKeys: readonly string[];
  readonly ac: AbortController;
  cancelled: boolean;
  timedOut: boolean;
  done: Promise<void>;
};

type BufferedLiveEvent = Readonly<{
  readonly stored: StoredEvent;
  readonly causalMeta?: ReactorCausalMeta;
}>;

const DEFAULT_UNLOAD_GRACE_MS = 3_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const DEFAULT_CANCEL_GRACE_MS = 3_000;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

async function queryEventPage(
  sql: PluginSql,
  interestedTypes: readonly PersistedEventType[] | "*",
  afterSeq: number,
  maxSeq: number | null,
  limit: number,
): Promise<StoredEvent[]> {
  let rows: EventRow[];
  if (interestedTypes === "*") {
    if (maxSeq !== null) {
      rows = await sql<EventRow>`
        SELECT seq, at, payload FROM thermite_events
        WHERE seq > ${afterSeq} AND seq <= ${maxSeq}
        ORDER BY seq ASC
        LIMIT ${limit}
      `;
    } else {
      rows = await sql<EventRow>`
        SELECT seq, at, payload FROM thermite_events
        WHERE seq > ${afterSeq}
        ORDER BY seq ASC
        LIMIT ${limit}
      `;
    }
  } else {
    const typesArr = [...interestedTypes];
    if (sql.unsafe) {
      rows =
        maxSeq !== null
          ? await sql.unsafe<EventRow>(
              "SELECT seq, at, payload FROM thermite_events WHERE seq > $1 AND seq <= $2 AND type = ANY($3::text[]) ORDER BY seq ASC LIMIT $4",
              [afterSeq, maxSeq, typesArr, limit],
            )
          : await sql.unsafe<EventRow>(
              "SELECT seq, at, payload FROM thermite_events WHERE seq > $1 AND type = ANY($2::text[]) ORDER BY seq ASC LIMIT $3",
              [afterSeq, typesArr, limit],
            );
    } else if (maxSeq !== null) {
      rows = await sql<EventRow>`
        SELECT seq, at, payload FROM thermite_events
        WHERE seq > ${afterSeq} AND seq <= ${maxSeq} AND type = ANY(${typesArr}::text[])
        ORDER BY seq ASC
        LIMIT ${limit}
      `;
    } else {
      rows = await sql<EventRow>`
        SELECT seq, at, payload FROM thermite_events
        WHERE seq > ${afterSeq} AND type = ANY(${typesArr}::text[])
        ORDER BY seq ASC
        LIMIT ${limit}
      `;
    }
  }
  return rows.map((r) => ({
    seq: Number(r.seq),
    at: Number(r.at),
    event:
      typeof r.payload === "string" ? (JSON.parse(r.payload) as PersistedDomainEvent) : r.payload,
  }));
}

function resolveEventRunId(stored: StoredEvent, state: ControlState): string | undefined {
  const ev = stored.event;
  if ("runId" in ev && typeof ev.runId === "string" && ev.runId.length > 0) {
    return ev.runId;
  }
  if (ev.type === "need.resolved") {
    return state.needs[ev.needId]?.runId;
  }
  if (ev.type === "job.finished") {
    return state.jobs[ev.jobId]?.runId;
  }
  return undefined;
}

const REACTOR_EXCLUDED_CAPABILITIES: readonly Capability[] = Object.freeze([
  "thermy:*",
  "tokens:*",
  "settings:*",
  "plugins:*",
  "web:*",
]);

function buildReactorReadGrant(
  qualifiedId: string,
  stored: StoredEvent,
  state: ControlState,
): PolicyGrant {
  const runId = resolveEventRunId(stored, state);
  const campaignId = runId ? state.runs[runId]?.campaignId : undefined;
  const scope = runId
    ? Object.freeze({
        runIds: Object.freeze([runId]),
        ...(campaignId ? { campaignIds: Object.freeze([campaignId]) } : {}),
      })
    : undefined;
  return Object.freeze({
    id: `reactor:${qualifiedId}`,
    label: `Event reactor ${qualifiedId}`,
    principalKind: "delegated_agent",
    capabilities: REACTOR_READ_CAPABILITIES,
    excludedCapabilities: REACTOR_EXCLUDED_CAPABILITIES,
    grantedBy: "system",
    ...(scope ? { scope } : {}),
  });
}

function entryMatchesKey(
  entry: Readonly<{ dedupeKey: string; cancelKeys: readonly string[] }>,
  key: string,
): boolean {
  return entry.dedupeKey === key || entry.cancelKeys.includes(key);
}

function entryMatchesAnyKey(
  entry: Readonly<{ dedupeKey: string; cancelKeys: readonly string[] }>,
  keys: readonly string[],
): boolean {
  for (const k of keys) {
    if (entryMatchesKey(entry, k)) return true;
  }
  return false;
}

/**
 * Creates the Control-side `EventReactorHost` backing `PluginApi.registerEventReactor(spec)`.
 * Zero Core SQL migrations and O(1) zero-allocation no-op when no reactor is registered.
 */
export function createEventReactorHost(deps: EventReactorHostDeps): EventReactorHost {
  const clock = deps.clock ?? createSystemClock();
  const log = deps.log ?? (() => {});

  type ReactorRuntime = {
    readonly pluginName: string;
    readonly spec: NormalizedEventReactorSpec;
    readonly qualifiedId: string;
    readonly handle: EventReactorHandle;
    onPersisted(events: readonly StoredEvent[], causalMeta?: ReactorCausalMeta): void;
    abort(reason: string): void;
    disposeAndCollectTasks(reason: string): Promise<void>[];
    getStats(): EventReactorStats;
  };

  const reactors = new Map<string, ReactorRuntime>();
  const retiredTasksByPlugin = new Map<string, Set<Promise<void>>>();
  let closed = false;

  const trackRetired = (pluginName: string, tasks: readonly Promise<void>[]): void => {
    if (tasks.length === 0) return;
    let bucket = retiredTasksByPlugin.get(pluginName);
    if (!bucket) {
      bucket = new Set<Promise<void>>();
      retiredTasksByPlugin.set(pluginName, bucket);
    }
    for (const t of tasks) {
      const settled = t.then(
        () => undefined,
        () => undefined,
      );
      bucket.add(settled);
      void settled.finally(() => {
        bucket.delete(settled);
        if (bucket.size === 0 && retiredTasksByPlugin.get(pluginName) === bucket) {
          retiredTasksByPlugin.delete(pluginName);
        }
      });
    }
  };

  const executeScopedReadAction = async <K extends CoreReadActionName>(
    pluginName: string,
    qualifiedId: string,
    stored: StoredEvent,
    action: K,
    input: InputOf<K>,
  ): Promise<OutputOf<K>> => {
    if (!isCoreReadActionName(action)) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Event reactor "${qualifiedId}" cannot invoke non-read action "${String(action)}".`,
      );
    }
    const door = deps.getDoor?.() ?? null;
    if (!door) {
      throw new ThermiteError("INTERNAL", "Control door not initialized.");
    }
    const def = door.getAction(action);
    if (!def) {
      throw new ThermiteError("NOT_FOUND", `Unknown action "${action}".`);
    }
    if (def.mcp?.readOnly !== true || !REACTOR_READ_CAPABILITY_SET.has(def.capability)) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Event reactor "${qualifiedId}" is restricted to read-only capabilities; "${action}" (${def.capability}) is forbidden.`,
      );
    }
    const grant = buildReactorReadGrant(qualifiedId, stored, deps.getState());
    return door.execute(action, input, {
      principalId: `reactor:${pluginName}`,
      grant,
      nowMs: clock.now(),
    });
  };

  function createReactorRuntime(
    pluginName: string,
    spec: NormalizedEventReactorSpec,
    pluginSignal: AbortSignal,
  ): ReactorRuntime {
    const qualifiedId = spec.qualifiedId;
    const interestedTypes = reactorInterestedEventTypes(spec);
    const reactorAc = new AbortController();
    const circuit = createEventReactorCircuitBreaker({
      failureThreshold: spec.failureThreshold,
      cooldownMs: spec.cooldownMs,
    });
    const queue: QueuedEntry[] = [];
    const inFlight = new Map<number, InFlightEntry>();
    let liveBuffer: BufferedLiveEvent[] = [];
    let tracker: ContiguousWatermarkTracker = createContiguousWatermarkTracker(0);
    let mode: "catching_up" | "live" = spec.cursor ? "catching_up" : "live";
    let disposed = false;
    let pumpScheduled = false;
    let spilloverFetchRunning = false;
    let spilloverTask: Promise<void> | null = null;
    let bootTask: Promise<void> | null = null;
    let circuitWaitAc: AbortController | null = null;
    let droppedCount = 0;

    let persistedWatermark = 0;
    let latestRequestedSave = 0;
    let saveRunning = false;
    let saveDrainPromise: Promise<void> = Promise.resolve();

    const clearCircuitWait = () => {
      if (circuitWaitAc) {
        circuitWaitAc.abort();
        circuitWaitAc = null;
      }
    };

    const persistWatermarkIfAdvanced = () => {
      const cursor = spec.cursor;
      if (!cursor || disposed) return;
      const target = tracker.watermark;
      if (target <= latestRequestedSave) return;
      latestRequestedSave = target;
      if (saveRunning) return;
      saveRunning = true;
      saveDrainPromise = (async () => {
        try {
          while (latestRequestedSave > persistedWatermark) {
            const nextSeq = latestRequestedSave;
            try {
              await cursor.save(nextSeq);
              persistedWatermark = nextSeq;
            } catch (err) {
              log(`[event-reactor:${qualifiedId}] cursor.save(${nextSeq}) failed: ${errMsg(err)}`);
              break;
            }
          }
        } finally {
          saveRunning = false;
        }
      })();
    };

    const settleAndPersist = (seq: number) => {
      tracker.settleImmediate(seq);
      persistWatermarkIfAdvanced();
    };

    const settleTrackedAndPersist = (seq: number) => {
      tracker.settle(seq);
      persistWatermarkIfAdvanced();
    };

    const schedulePump = () => {
      if (pumpScheduled || disposed || reactorAc.signal.aborted) return;
      pumpScheduled = true;
      queueMicrotask(() => {
        pumpScheduled = false;
        pump();
      });
    };

    const cancelMatchingInRam = (
      keys: readonly string[],
      reason: string,
    ): readonly Promise<void>[] => {
      if (keys.length === 0) return [];
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const item = queue[i];
        if (!item || !entryMatchesAnyKey(item, keys)) continue;
        item.retryWaitAc?.abort();
        queue.splice(i, 1);
        settleTrackedAndPersist(item.stored.seq);
      }
      if (liveBuffer.length > 0) {
        liveBuffer = liveBuffer.filter((buf) => {
          if (!reactorMatchesEvent(spec, buf.stored.event.type)) return true;
          const bDedupe = resolveReactorDedupeKey(spec, buf.stored);
          const bCancel = resolveReactorCancelKeys(spec, buf.stored);
          return !entryMatchesAnyKey({ dedupeKey: bDedupe, cancelKeys: bCancel }, keys);
        });
      }
      const inFlightDones: Promise<void>[] = [];
      for (const active of inFlight.values()) {
        if (!entryMatchesAnyKey(active, keys)) continue;
        active.cancelled = true;
        active.ac.abort(reason);
        inFlightDones.push(active.done);
      }
      return inFlightDones;
    };

    const maybeTriggerSpilloverRecovery = () => {
      const cursor = spec.cursor;
      if (
        !cursor ||
        disposed ||
        reactorAc.signal.aborted ||
        mode !== "live" ||
        spilloverFetchRunning ||
        tracker.spilledFromSeq === null
      ) {
        return;
      }
      if (queue.length > Math.floor(spec.maxQueueSize / 2)) return;
      spilloverFetchRunning = true;
      spilloverTask = (async () => {
        try {
          while (
            !disposed &&
            !reactorAc.signal.aborted &&
            tracker.spilledFromSeq !== null &&
            queue.length < spec.maxQueueSize
          ) {
            const fromSeq = tracker.spilledFromSeq;
            const currentHeadSeq = deps.getState().seq;
            const availableSlots = Math.max(1, spec.maxQueueSize - queue.length);
            const batchLimit = Math.min(cursor.catchUpBatchSize, Math.max(availableSlots * 2, 16));
            const rows = await queryEventPage(
              deps.sql,
              interestedTypes,
              fromSeq - 1,
              currentHeadSeq,
              batchLimit,
            );
            if (disposed || reactorAc.signal.aborted) return;
            if (rows.length === 0) {
              if (deps.getState().seq > currentHeadSeq) {
                tracker.setSpillover(currentHeadSeq + 1);
                continue;
              }
              tracker.setSpillover(null);
              settleAndPersist(currentHeadSeq);
              break;
            }
            let overflowSeq: number | null = null;
            const settledImmediateInBatch: number[] = [];
            const settledTrackedInBatch: number[] = [];
            const flushBatchSettlements = () => {
              for (const seq of settledTrackedInBatch) tracker.settle(seq);
              for (const seq of settledImmediateInBatch) tracker.settleImmediate(seq);
            };
            for (const row of rows) {
              if (overflowSeq !== null) {
                if (reactorMatchesCancelOn(spec, row.event.type)) {
                  cancelMatchingInRam(resolveReactorCancelOnKeys(spec, row), "cancelled_by_event");
                }
                continue;
              }
              if (reactorMatchesCancelOn(spec, row.event.type)) {
                cancelMatchingInRam(resolveReactorCancelOnKeys(spec, row), "cancelled_by_event");
              }
              if (!reactorMatchesEvent(spec, row.event.type)) {
                settledImmediateInBatch.push(row.seq);
                continue;
              }
              if (spec.filter) {
                let keep = false;
                try {
                  keep = Boolean(spec.filter(row));
                } catch (err) {
                  log(
                    `[event-reactor:${qualifiedId}] filter error at seq=${row.seq}: ${errMsg(err)}`,
                  );
                  keep = false;
                }
                if (!keep) {
                  settledImmediateInBatch.push(row.seq);
                  continue;
                }
              }
              const dedupeKey = resolveReactorDedupeKey(spec, row);
              const cancelKeys = resolveReactorCancelKeys(spec, row);
              const existingIdx = queue.findIndex((q) => q.dedupeKey === dedupeKey);
              const prev = existingIdx >= 0 ? queue[existingIdx] : undefined;
              if (prev) {
                prev.retryWaitAc?.abort();
                tracker.track(row.seq);
                settledTrackedInBatch.push(prev.stored.seq);
                queue[existingIdx] = {
                  stored: row,
                  delivery: "catchup",
                  dedupeKey,
                  cancelKeys,
                  incomingDepth: 0,
                  retryAttempt: 0,
                  readyAtMs: 0,
                };
                continue;
              }
              if (queue.length >= spec.maxQueueSize) {
                overflowSeq = row.seq;
                continue;
              }
              tracker.track(row.seq);
              queue.push({
                stored: row,
                delivery: "catchup",
                dedupeKey,
                cancelKeys,
                incomingDepth: 0,
                retryAttempt: 0,
                readyAtMs: 0,
              });
            }
            if (overflowSeq !== null) {
              tracker.setSpillover(overflowSeq);
              flushBatchSettlements();
              persistWatermarkIfAdvanced();
              break;
            }
            const lastRow = rows[rows.length - 1];
            if (rows.length === batchLimit && lastRow) {
              tracker.setSpillover(lastRow.seq + 1);
              flushBatchSettlements();
              persistWatermarkIfAdvanced();
              continue;
            }
            if (deps.getState().seq > currentHeadSeq) {
              tracker.setSpillover(currentHeadSeq + 1);
              flushBatchSettlements();
              persistWatermarkIfAdvanced();
              continue;
            }
            tracker.setSpillover(null);
            flushBatchSettlements();
            tracker.settleImmediate(currentHeadSeq);
            persistWatermarkIfAdvanced();
            break;
          }
        } catch (err) {
          if (!disposed && !reactorAc.signal.aborted) {
            log(`[event-reactor:${qualifiedId}] spillover recovery error: ${errMsg(err)}`);
          }
        } finally {
          spilloverFetchRunning = false;
          spilloverTask = null;
          schedulePump();
        }
      })();
    };

    const ingestEvent = (
      stored: StoredEvent,
      delivery: "live" | "catchup",
      causalMeta?: ReactorCausalMeta,
    ) => {
      if (disposed || reactorAc.signal.aborted) return;
      if (stored.seq <= tracker.watermark) return;

      const isCancel = reactorMatchesCancelOn(spec, stored.event.type);
      const isTarget = reactorMatchesEvent(spec, stored.event.type);
      if (isCancel) {
        cancelMatchingInRam(resolveReactorCancelOnKeys(spec, stored), "cancelled_by_event");
      }
      if (!isTarget) {
        if (tracker.spilledFromSeq === null || stored.seq < tracker.spilledFromSeq) {
          settleAndPersist(stored.seq);
        }
        return;
      }

      if (causalMeta) {
        if (causalMeta.originReactor === qualifiedId) {
          if (tracker.spilledFromSeq === null || stored.seq < tracker.spilledFromSeq) {
            settleAndPersist(stored.seq);
          }
          return;
        }
        if (causalMeta.depth >= MAX_REACTION_DEPTH) {
          log(
            `[event-reactor:${qualifiedId}] dropped event seq=${stored.seq} (${stored.event.type}): reaction depth ${causalMeta.depth + 1} exceeds MAX_REACTION_DEPTH=${MAX_REACTION_DEPTH} (origin=${causalMeta.originReactor})`,
          );
          if (tracker.spilledFromSeq === null || stored.seq < tracker.spilledFromSeq) {
            settleAndPersist(stored.seq);
          }
          return;
        }
      }

      if (delivery === "live" && tracker.spilledFromSeq !== null) {
        tracker.markSpilled(stored.seq);
        maybeTriggerSpilloverRecovery();
        return;
      }
      if (
        delivery === "catchup" &&
        tracker.spilledFromSeq !== null &&
        stored.seq >= tracker.spilledFromSeq
      ) {
        return;
      }

      if (spec.filter) {
        let keep = false;
        try {
          keep = Boolean(spec.filter(stored));
        } catch (err) {
          log(`[event-reactor:${qualifiedId}] filter error at seq=${stored.seq}: ${errMsg(err)}`);
          keep = false;
        }
        if (!keep) {
          settleAndPersist(stored.seq);
          return;
        }
      }

      const dedupeKey = resolveReactorDedupeKey(spec, stored);
      const cancelKeys = resolveReactorCancelKeys(spec, stored);
      const existingIdx = queue.findIndex((q) => q.dedupeKey === dedupeKey);
      const prev = existingIdx >= 0 ? queue[existingIdx] : undefined;
      if (prev) {
        prev.retryWaitAc?.abort();
        tracker.track(stored.seq);
        settleTrackedAndPersist(prev.stored.seq);
        queue[existingIdx] = {
          stored,
          delivery,
          dedupeKey,
          cancelKeys,
          incomingDepth: causalMeta?.depth ?? 0,
          retryAttempt: 0,
          readyAtMs: 0,
        };
        if (mode === "live") schedulePump();
        return;
      }

      if (queue.length >= spec.maxQueueSize) {
        if (spec.cursor) {
          tracker.markSpilled(stored.seq);
          schedulePump();
          return;
        }
        droppedCount += 1;
        log(
          `[event-reactor:${qualifiedId}] queue full (${spec.maxQueueSize}); dropped ephemeral event seq=${stored.seq} (${stored.event.type}) (totalDropped=${droppedCount})`,
        );
        return;
      }

      tracker.track(stored.seq);
      queue.push({
        stored,
        delivery,
        dedupeKey,
        cancelKeys,
        incomingDepth: causalMeta?.depth ?? 0,
        retryAttempt: 0,
        readyAtMs: 0,
      });
      if (mode === "live") schedulePump();
    };

    const startInFlight = (item: QueuedEntry) => {
      const ac = new AbortController();
      const onReactorAbort = () => ac.abort(reactorAc.signal.reason ?? "reactor_stopped");
      if (reactorAc.signal.aborted) {
        onReactorAbort();
      } else {
        reactorAc.signal.addEventListener("abort", onReactorAbort, { once: true });
      }
      const timeoutStopAc = new AbortController();
      const entry: InFlightEntry = {
        seq: item.stored.seq,
        dedupeKey: item.dedupeKey,
        cancelKeys: item.cancelKeys,
        ac,
        cancelled: false,
        timedOut: false,
        done: Promise.resolve(),
      };

      void clock.sleep(spec.timeoutMs, timeoutStopAc.signal).then((elapsed) => {
        if (!elapsed || ac.signal.aborted || entry.cancelled) return;
        entry.timedOut = true;
        ac.abort(
          new ThermiteError(
            "SERVICE_UNAVAILABLE",
            `EventReactor "${qualifiedId}" timed out after ${spec.timeoutMs}ms.`,
          ),
        );
      });

      const ctx: EventReactorContext = Object.freeze({
        signal: ac.signal,
        delivery: item.delivery,
        attempt: item.retryAttempt + 1,
        headSeq: deps.getState().seq,
        isOfflineMode: async () => Boolean(await deps.isOfflineMode?.()),
        callReadAction: <K extends CoreReadActionName>(action: K, input: InputOf<K>) =>
          executeScopedReadAction(pluginName, qualifiedId, item.stored, action, input),
      });

      const run = async () => {
        try {
          await reactorAls.run({ originReactor: qualifiedId, depth: item.incomingDepth + 1 }, () =>
            spec.handle(item.stored, ctx),
          );
          circuit.recordSuccess();
          settleTrackedAndPersist(item.stored.seq);
        } catch (err) {
          if (err instanceof EventReactorSkipError) {
            settleTrackedAndPersist(item.stored.seq);
            return;
          }
          if (entry.cancelled && !entry.timedOut) {
            settleTrackedAndPersist(item.stored.seq);
            return;
          }
          if ((disposed || reactorAc.signal.aborted) && !entry.timedOut) {
            // Aborted due to plugin unload or Control shutdown: preserve prior cursor watermark
            // so the next boot replays this event instead of silently skipping it.
            return;
          }
          const failNow = clock.now();
          const cb = circuit.recordFailure(failNow);
          if (cb.tripped) {
            log(
              `[event-reactor:${qualifiedId}] circuit breaker tripped (cooldownMs=${cb.cooldownMs}) after error on seq=${item.stored.seq}: ${errMsg(err)}`,
            );
          }
          if (item.retryAttempt < spec.maxRetries && !disposed && !reactorAc.signal.aborted) {
            const superseded = queue.some((q) => q.dedupeKey === item.dedupeKey);
            if (superseded) {
              settleTrackedAndPersist(item.stored.seq);
              return;
            }
            const delayMs = computeReactorRetryDelayMs(spec.retryBaseMs, item.retryAttempt + 1);
            const retryWaitAc = new AbortController();
            const retryItem: QueuedEntry = {
              ...item,
              retryAttempt: item.retryAttempt + 1,
              readyAtMs: failNow + delayMs,
              retryWaitAc,
            };
            queue.push(retryItem);
            void clock.sleep(delayMs, retryWaitAc.signal).then((elapsed) => {
              if (elapsed && !disposed && !reactorAc.signal.aborted) schedulePump();
            });
            return;
          }
          log(
            `[event-reactor:${qualifiedId}] dead-lettered seq=${item.stored.seq} (${item.stored.event.type}) after ${item.retryAttempt + 1} attempt(s): ${errMsg(err)}`,
          );
          settleTrackedAndPersist(item.stored.seq);
        } finally {
          timeoutStopAc.abort();
          reactorAc.signal.removeEventListener("abort", onReactorAbort);
          inFlight.delete(item.stored.seq);
          if (!disposed && !reactorAc.signal.aborted) {
            maybeTriggerSpilloverRecovery();
            schedulePump();
          }
        }
      };

      entry.done = run();
      inFlight.set(item.stored.seq, entry);
    };

    const pump = () => {
      if (disposed || reactorAc.signal.aborted) return;
      if (mode === "catching_up" && tracker.spilledFromSeq === null) return;
      const nowMs = clock.now();
      if (circuit.isOpen(nowMs)) {
        if (!circuitWaitAc) {
          const waitAc = new AbortController();
          circuitWaitAc = waitAc;
          const remaining = circuit.remainingCooldownMs(nowMs);
          void clock.sleep(remaining, waitAc.signal).then((elapsed) => {
            if (circuitWaitAc === waitAc) circuitWaitAc = null;
            if (elapsed && !disposed && !reactorAc.signal.aborted) schedulePump();
          });
        }
        return;
      }
      clearCircuitWait();

      while (inFlight.size < spec.concurrency) {
        let nextIdx = -1;
        for (let i = 0; i < queue.length; i += 1) {
          const cand = queue[i];
          if (!cand || cand.readyAtMs > nowMs) continue;
          let keyBusy = false;
          for (const active of inFlight.values()) {
            if (active.dedupeKey === cand.dedupeKey) {
              keyBusy = true;
              break;
            }
          }
          if (!keyBusy) {
            nextIdx = i;
            break;
          }
        }
        if (nextIdx < 0) break;
        const [item] = queue.splice(nextIdx, 1);
        if (!item) break;
        item.retryWaitAc?.abort();
        startInFlight(item);
        maybeTriggerSpilloverRecovery();
      }
    };

    if (spec.cursor) {
      const cursor = spec.cursor;
      const bootHeadSeq = deps.getState().seq;
      bootTask = (async () => {
        try {
          const loaded = await cursor.load();
          if (disposed || reactorAc.signal.aborted) return;
          if (loaded === null && cursor.initialPosition === "latest") {
            tracker = createContiguousWatermarkTracker(bootHeadSeq);
            persistedWatermark = bootHeadSeq;
            latestRequestedSave = bootHeadSeq;
            await cursor.save(bootHeadSeq);
          } else {
            const startSeq =
              loaded !== null && Number.isFinite(loaded) && loaded > 0 ? Math.floor(loaded) : 0;
            tracker = createContiguousWatermarkTracker(startSeq);
            persistedWatermark = startSeq;
            latestRequestedSave = startSeq;
            let scanSeq = startSeq;
            const batchSize = cursor.catchUpBatchSize;
            while (scanSeq < bootHeadSeq && !disposed && !reactorAc.signal.aborted) {
              if (tracker.spilledFromSeq !== null) break;
              const rows = await queryEventPage(
                deps.sql,
                interestedTypes,
                scanSeq,
                bootHeadSeq,
                batchSize,
              );
              if (disposed || reactorAc.signal.aborted) return;
              if (rows.length === 0) {
                scanSeq = bootHeadSeq;
                break;
              }
              for (const row of rows) {
                ingestEvent(row, "catchup");
              }
              const lastRow = rows[rows.length - 1];
              scanSeq = lastRow ? lastRow.seq : bootHeadSeq;
              if (rows.length < batchSize) {
                scanSeq = bootHeadSeq;
                break;
              }
            }
            if (!disposed && !reactorAc.signal.aborted && tracker.spilledFromSeq === null) {
              settleAndPersist(bootHeadSeq);
            }
          }
          if (disposed || reactorAc.signal.aborted) return;
          const buffered = liveBuffer;
          liveBuffer = [];
          if (tracker.spilledFromSeq !== null) {
            for (const item of buffered) {
              if (reactorMatchesCancelOn(spec, item.stored.event.type)) {
                cancelMatchingInRam(
                  resolveReactorCancelOnKeys(spec, item.stored),
                  "cancelled_by_event",
                );
              }
            }
          } else {
            for (const item of buffered) {
              if (item.stored.seq <= bootHeadSeq) continue;
              ingestEvent(item.stored, "live", item.causalMeta);
            }
          }
          mode = "live";
          maybeTriggerSpilloverRecovery();
          schedulePump();
        } catch (err) {
          if (!disposed && !reactorAc.signal.aborted) {
            log(`[event-reactor:${qualifiedId}] boot catch-up failed: ${errMsg(err)}`);
            mode = "live";
            liveBuffer = [];
            schedulePump();
          }
        } finally {
          bootTask = null;
        }
      })();
    }

    const abort = (reason: string) => {
      clearCircuitWait();
      for (const item of queue) item.retryWaitAc?.abort();
      queue.length = 0;
      liveBuffer = [];
      if (!reactorAc.signal.aborted) reactorAc.abort(reason);
    };

    const disposeAndCollectTasks = (reason: string): Promise<void>[] => {
      disposed = true;
      reactors.delete(qualifiedId);
      pluginSignal.removeEventListener("abort", onPluginAbort);
      abort(reason);
      const tasks: Promise<void>[] = [];
      if (bootTask) tasks.push(bootTask);
      if (spilloverTask) tasks.push(spilloverTask);
      for (const active of inFlight.values()) tasks.push(active.done);
      tasks.push(saveDrainPromise);
      return tasks;
    };

    const handle: EventReactorHandle = Object.freeze({
      dispose() {
        if (disposed) return;
        const tasks = disposeAndCollectTasks("disposed");
        trackRetired(pluginName, tasks);
      },
      async cancelByKey(key: string) {
        const clean = typeof key === "string" ? key.trim() : "";
        if (!clean) return;
        const activeDones = cancelMatchingInRam([clean], "cancelled_by_key");
        if (activeDones.length === 0) return;
        const graceAc = new AbortController();
        try {
          await Promise.race([
            Promise.allSettled(activeDones),
            clock.sleep(DEFAULT_CANCEL_GRACE_MS, graceAc.signal),
          ]);
        } finally {
          graceAc.abort();
        }
      },
      resetCircuit() {
        circuit.reset();
        clearCircuitWait();
        schedulePump();
      },
    });

    const onPluginAbort = () => {
      if (disposed) return;
      const tasks = disposeAndCollectTasks("plugin_unloaded");
      trackRetired(pluginName, tasks);
    };
    if (pluginSignal.aborted) {
      disposed = true;
      abort("plugin_unloaded");
    } else {
      pluginSignal.addEventListener("abort", onPluginAbort, { once: true });
    }

    return {
      pluginName,
      spec,
      qualifiedId,
      handle,
      onPersisted(events, causalMeta) {
        if (disposed || reactorAc.signal.aborted) return;
        for (const stored of events) {
          const isMatch =
            reactorMatchesEvent(spec, stored.event.type) ||
            reactorMatchesCancelOn(spec, stored.event.type);
          if (!isMatch) continue;
          if (mode === "catching_up") {
            liveBuffer.push(causalMeta ? { stored, causalMeta } : { stored });
          } else {
            ingestEvent(stored, "live", causalMeta);
          }
        }
      },
      abort,
      disposeAndCollectTasks,
      getStats: () =>
        Object.freeze({
          qualifiedId,
          pluginName,
          mode,
          watermark: tracker.watermark,
          spilledFromSeq: tracker.spilledFromSeq,
          queued: queue.length,
          inFlight: inFlight.size,
          droppedCount,
        }),
    };
  }

  const register = (
    pluginName: string,
    spec: NormalizedEventReactorSpec,
    pluginSignal: AbortSignal,
  ): EventReactorHandle => {
    if (closed) {
      throw new ThermiteError("CONFLICT", "EventReactorHost is shutting down.");
    }
    if (reactors.has(spec.qualifiedId)) {
      throw new ThermiteError("CONFLICT", `EventReactor "${spec.qualifiedId}" already registered.`);
    }
    const rt = createReactorRuntime(pluginName, spec, pluginSignal);
    if (!pluginSignal.aborted) {
      reactors.set(spec.qualifiedId, rt);
    }
    return rt.handle;
  };

  const notifyPersisted = (
    events: readonly StoredEvent[],
    _headSeq: number,
    causalMeta?: ReactorCausalMeta,
  ): void => {
    if (closed || reactors.size === 0 || events.length === 0) return;
    for (const rt of [...reactors.values()]) {
      rt.onPersisted(events, causalMeta);
    }
  };

  const abortAll = (reason = "shutdown"): void => {
    closed = true;
    for (const rt of reactors.values()) {
      rt.abort(reason);
    }
  };

  const awaitBounded = async (tasks: readonly Promise<void>[], graceMs: number): Promise<void> => {
    if (tasks.length === 0) return;
    const graceAc = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled(tasks),
        clock.sleep(Math.max(1, Math.floor(graceMs)), graceAc.signal),
      ]);
    } finally {
      graceAc.abort();
    }
  };

  const drainPlugin = async (
    pluginName: string,
    opts?: Readonly<{ graceMs?: number }>,
  ): Promise<void> => {
    const tasks: Promise<void>[] = [];
    for (const rt of [...reactors.values()]) {
      if (rt.pluginName !== pluginName) continue;
      tasks.push(...rt.disposeAndCollectTasks("plugin_unloaded"));
    }
    const retired = retiredTasksByPlugin.get(pluginName);
    if (retired) {
      for (const t of retired) tasks.push(t);
    }
    await awaitBounded(tasks, opts?.graceMs ?? DEFAULT_UNLOAD_GRACE_MS);
  };

  const drain = async (opts?: Readonly<{ graceMs?: number }>): Promise<void> => {
    closed = true;
    const tasks: Promise<void>[] = [];
    for (const rt of [...reactors.values()]) {
      tasks.push(...rt.disposeAndCollectTasks("shutdown"));
    }
    for (const bucket of retiredTasksByPlugin.values()) {
      for (const t of bucket) tasks.push(t);
    }
    await awaitBounded(tasks, opts?.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
  };

  if (deps.shutdownSignal) {
    if (deps.shutdownSignal.aborted) {
      abortAll("shutdown");
    } else {
      deps.shutdownSignal.addEventListener("abort", () => abortAll("shutdown"), { once: true });
    }
  }

  const pluginHostBridge: PluginHostEventReactorBridge = Object.freeze({
    register,
    drainPlugin,
  });

  return Object.freeze({
    pluginHostBridge,
    register,
    notifyPersisted,
    abortAll,
    drainPlugin,
    drain,
    getStats: (qualifiedId: string) => reactors.get(qualifiedId)?.getStats() ?? null,
    size: () => reactors.size,
  });
}
