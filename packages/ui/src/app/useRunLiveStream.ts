import type { ThermiteClient } from "@thermite/core/client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  type AgentThreadState,
  applySnapshot,
  createInitialThreadState,
  createThreadDedupStore,
  handleSseStatusChange,
  type LiveMessage as ReducerLiveMessage,
  reduceLiveBatch,
  reduceLiveMessage,
  seedPersistedEvents,
  seedPersistedTrace,
  type TraceLogEntry,
} from "./agentThreadReducer.ts";
import * as Api from "./api.ts";

export const DEFAULT_TRACE_HISTORY_PAGE_LIMIT = 300;

export interface LaneTraceHydrationState {
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly nextCursor: string | null;
  readonly error: string | null;
}

export const IDLE_LANE_TRACE_HYDRATION: LaneTraceHydrationState = Object.freeze({
  loading: false,
  loaded: false,
  nextCursor: null,
  error: null,
});

const NON_HYDRATABLE_TRACE_LANES = new Set(["all", "*", "control", "bootstrap"]);

export function isHydratableTraceLane(laneKey: string): boolean {
  const clean = laneKey.trim();
  return clean.length > 0 && !NON_HYDRATABLE_TRACE_LANES.has(clean);
}

export type FetchTracePageFn = (
  input: Api.LogsQueryInput,
) => Promise<Pick<Api.LogsQueryResult, "entries" | "nextCursor">>;

export interface RunLiveStore {
  getSnapshot: () => AgentThreadState;
  getTraceHydrationSnapshot: () => Readonly<Record<string, LaneTraceHydrationState>>;
  subscribe: (listener: () => void) => () => void;
  reset: (nextRunId?: string) => void;
  seedPersisted: (events: readonly Api.EventListItem[]) => void;
  seedPersistedTrace: (laneKey: string, entries: readonly TraceLogEntry[]) => void;
  ensureLaneTraceHydrated: (
    runId: string,
    laneKey: string,
    opts?: Readonly<{ force?: boolean }>,
  ) => Promise<void>;
  loadEarlierLaneTrace: (runId: string, laneKey: string) => Promise<void>;
  applyLiveSnapshot: (snapshot: Api.RunLiveSnapshot) => void;
  enqueueLive: (msg: Api.LiveMessage) => void;
  appendLocal: (msg: ReducerLiveMessage) => void;
  setSseStatus: (status: Api.LiveStatus) => void;
  flushPending: () => void;
  cancelPendingFlush: () => void;
}

function isControlBlocked(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  return (data as Record<string, unknown>).type === "control.blocked";
}

export function createRunLiveStore(callbacks?: {
  initialRunId?: string;
  onControlBlocked?: () => ((msg: Api.LiveMessage) => void) | undefined;
  onReconnect?: () => (() => void) | undefined;
  fetchTracePage?: () => FetchTracePageFn | undefined;
}): RunLiveStore {
  let state: AgentThreadState = createInitialThreadState();
  let dedup = createThreadDedupStore();
  let traceHydration: Readonly<Record<string, LaneTraceHydrationState>> = {};
  let currentRunId: string | null = callbacks?.initialRunId ?? null;
  let resetEpoch = 0;
  const listeners = new Set<() => void>();
  const pendingQueue: ReducerLiveMessage[] = [];
  const VISIBLE_FLUSH_MS = 55;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let lastFlushMs = 0;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const cancelPendingFlush = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const flush = () => {
    rafId = null;
    timerId = null;
    if (pendingQueue.length === 0) return;
    if (typeof document !== "undefined" && document.hidden) return;
    lastFlushMs = Date.now();
    const batch = pendingQueue.splice(0);
    const next = reduceLiveBatch(state, batch, lastFlushMs, dedup);
    if (next !== state) {
      state = next;
      notify();
    }
  };

  const scheduleFlush = () => {
    if (rafId !== null || timerId !== null) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const elapsed = Date.now() - lastFlushMs;
    const waitMs = Math.max(0, VISIBLE_FLUSH_MS - elapsed);
    if (waitMs === 0 && typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(flush);
    } else {
      timerId = setTimeout(() => {
        timerId = null;
        if (typeof document !== "undefined" && document.hidden) return;
        if (typeof requestAnimationFrame === "function") {
          rafId = requestAnimationFrame(flush);
        } else {
          flush();
        }
      }, waitMs || VISIBLE_FLUSH_MS);
    }
  };

  const resetStore = (nextRunId?: string) => {
    if (nextRunId !== undefined && currentRunId === nextRunId) return;
    cancelPendingFlush();
    pendingQueue.length = 0;
    resetEpoch += 1;
    currentRunId = nextRunId ?? null;
    state = createInitialThreadState();
    dedup = createThreadDedupStore();
    traceHydration = {};
    lastFlushMs = 0;
    notify();
  };

  const setLaneHydration = (lane: string, next: LaneTraceHydrationState) => {
    traceHydration = { ...traceHydration, [lane]: next };
  };

  const fetchAndSeedLane = async (
    runId: string,
    laneKey: string,
    opts?: Readonly<{ cursor?: string; force?: boolean }>,
  ) => {
    const cleanRunId = runId.trim();
    const lane = laneKey.trim();
    if (!cleanRunId || !isHydratableTraceLane(lane)) return;
    const fetcher = callbacks?.fetchTracePage?.();
    if (!fetcher) return;

    if (currentRunId !== null && currentRunId !== cleanRunId) {
      resetStore(cleanRunId);
    } else if (currentRunId === null) {
      currentRunId = cleanRunId;
    }

    const cur = traceHydration[lane];
    if (cur?.loading) return;
    if (!opts?.cursor) {
      if (cur?.loaded && !opts?.force) return;
      if (cur?.error && !opts?.force) return;
    } else if (!cur?.nextCursor) {
      return;
    }

    const reqEpoch = resetEpoch;
    const activeCursor = opts?.cursor;
    setLaneHydration(lane, {
      loading: true,
      loaded: cur?.loaded ?? false,
      nextCursor: cur?.nextCursor ?? null,
      error: null,
    });
    notify();

    try {
      const res = await fetcher({
        runId: cleanRunId,
        sources: ["agent_trace"],
        laneId: lane,
        order: "desc",
        limit: DEFAULT_TRACE_HISTORY_PAGE_LIMIT,
        includeHistogram: false,
        ...(activeCursor ? { cursor: activeCursor } : {}),
      });
      if (reqEpoch !== resetEpoch || currentRunId !== cleanRunId) return;
      if (res.entries.length > 0) {
        const next = seedPersistedTrace(state, lane, res.entries, Date.now(), dedup);
        if (next !== state) state = next;
      }
      const nextCursor = res.nextCursor && res.nextCursor !== activeCursor ? res.nextCursor : null;
      setLaneHydration(lane, {
        loading: false,
        loaded: true,
        nextCursor,
        error: null,
      });
      notify();
    } catch (err) {
      if (reqEpoch !== resetEpoch || currentRunId !== cleanRunId) return;
      setLaneHydration(lane, {
        loading: false,
        loaded: cur?.loaded ?? false,
        nextCursor: cur?.nextCursor ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      notify();
    }
  };

  return {
    getSnapshot: () => state,
    getTraceHydrationSnapshot: () => traceHydration,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flushPending: () => {
      cancelPendingFlush();
      flush();
    },
    cancelPendingFlush,
    reset: resetStore,
    seedPersisted: (events) => {
      if (events.length === 0) return;
      const next = seedPersistedEvents(state, events, Date.now(), dedup);
      if (next !== state) {
        state = next;
        notify();
      }
    },
    seedPersistedTrace: (laneKey, entries) => {
      if (entries.length === 0) return;
      const next = seedPersistedTrace(state, laneKey, entries, Date.now(), dedup);
      if (next !== state) {
        state = next;
        notify();
      }
    },
    ensureLaneTraceHydrated: (runId, laneKey, opts) =>
      fetchAndSeedLane(runId, laneKey, { ...(opts?.force ? { force: true } : {}) }),
    loadEarlierLaneTrace: (runId, laneKey) => {
      const lane = laneKey.trim();
      const cursor = traceHydration[lane]?.nextCursor;
      if (!cursor) return Promise.resolve();
      return fetchAndSeedLane(runId, lane, { cursor });
    },
    applyLiveSnapshot: (snapshot) => {
      const next = applySnapshot(state, snapshot, Date.now(), dedup);
      if (next !== state) {
        state = next;
        notify();
      }
    },
    enqueueLive: (msg) => {
      if (isControlBlocked(msg.data)) {
        callbacks?.onControlBlocked?.()?.(msg);
      }
      pendingQueue.push(msg);
      scheduleFlush();
    },
    appendLocal: (msg) => {
      const next = reduceLiveMessage(state, msg, Date.now(), dedup);
      if (next !== state) {
        state = next;
        notify();
      }
    },
    setSseStatus: (status) => {
      const wasOpenedOnce = state.hasOpenedOnce;
      const next = handleSseStatusChange(state, status, Date.now());
      if (next !== state) {
        state = next;
        notify();
      }
      if (wasOpenedOnce && status === "open") {
        callbacks?.onReconnect?.()?.();
      }
    },
  };
}

export interface UseRunLiveStoreOptions {
  runId: string;
  enabled: boolean;
  client?: ThermiteClient;
  persistedEvents?: readonly Api.EventListItem[];
  /** Matches `runId` once `persistedEvents` belong to the current run, preventing cross-run bleed. */
  persistedRunId?: string;
  onControlBlocked?: (msg: Api.LiveMessage) => void;
  onReconnect?: () => void;
}

/**
 * Owns the SSE subscription and `rAF`-batched live stream store for a run without triggering
 * React re-renders in the parent view on high-frequency token deltas.
 */
export function useRunLiveStore({
  runId,
  enabled,
  client,
  persistedEvents,
  persistedRunId,
  onControlBlocked,
  onReconnect,
}: UseRunLiveStoreOptions): RunLiveStore {
  const onBlockedRef = useRef(onControlBlocked);
  onBlockedRef.current = onControlBlocked;
  const onReconnectRef = useRef(onReconnect);
  onReconnectRef.current = onReconnect;
  const clientRef = useRef(client);
  clientRef.current = client;

  const [store] = useState(() =>
    createRunLiveStore({
      initialRunId: runId,
      onControlBlocked: () => onBlockedRef.current,
      onReconnect: () => onReconnectRef.current,
      fetchTracePage: () => (input) => Api.queryLogs(input, clientRef.current),
    }),
  );

  const prevRunIdRef = useRef(runId);
  useEffect(() => {
    if (prevRunIdRef.current !== runId) {
      prevRunIdRef.current = runId;
      store.reset(runId);
    }
  }, [runId, store]);

  useEffect(() => {
    if (!persistedEvents || persistedEvents.length === 0) return;
    if (persistedRunId && persistedRunId !== runId) return;
    store.seedPersisted(persistedEvents);
  }, [runId, persistedRunId, persistedEvents, store]);

  useEffect(() => {
    if (!enabled || !runId) return;
    const unsubscribe = Api.subscribeRunLive(
      runId,
      (msg) => store.enqueueLive(msg),
      (status) => store.setSseStatus(status),
      (snapshot) => store.applyLiveSnapshot(snapshot),
    );
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        store.flushPending();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      unsubscribe();
      store.cancelPendingFlush();
    };
  }, [runId, enabled, store]);

  return store;
}

export function useRunLiveStreamState(store: RunLiveStore): AgentThreadState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Selector-scoped subscription over `RunLiveStore`: only triggers a re-render when the selected
 * slice changes according to `isEqual` (default `Object.is`).
 */
export function useRunLiveSelector<T>(
  store: RunLiveStore,
  selector: (state: AgentThreadState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const cacheRef = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as T });

  const getSelected = useCallback((): T => {
    const next = selectorRef.current(store.getSnapshot());
    if (cacheRef.current.has && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { has: true, value: next };
    return next;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSelected, getSelected);
}

export function useLaneTraceHydration(
  store: RunLiveStore,
  laneKey: string,
): LaneTraceHydrationState {
  const all = useSyncExternalStore(
    store.subscribe,
    store.getTraceHydrationSnapshot,
    store.getTraceHydrationSnapshot,
  );
  return all[laneKey.trim()] ?? IDLE_LANE_TRACE_HYDRATION;
}

/** Convenience standalone hook returning the `rAF`-batched thread state and store directly. */
export function useRunLiveStream(options: UseRunLiveStoreOptions): {
  state: AgentThreadState;
  store: RunLiveStore;
} {
  const store = useRunLiveStore(options);
  const state = useRunLiveStreamState(store);
  return { state, store };
}
