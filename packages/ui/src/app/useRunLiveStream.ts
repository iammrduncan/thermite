import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  type AgentThreadState,
  applySnapshot,
  createInitialThreadState,
  handleSseStatusChange,
  type LiveMessage as ReducerLiveMessage,
  reduceLiveBatch,
  reduceLiveMessage,
  seedPersistedEvents,
} from "./agentThreadReducer.ts";
import * as Api from "./api.ts";

export interface RunLiveStore {
  getSnapshot: () => AgentThreadState;
  subscribe: (listener: () => void) => () => void;
  reset: () => void;
  seedPersisted: (events: readonly Api.EventListItem[]) => void;
  applyLiveSnapshot: (snapshot: Api.RunLiveSnapshot) => void;
  enqueueLive: (msg: Api.LiveMessage) => void;
  appendLocal: (msg: ReducerLiveMessage) => void;
  setSseStatus: (status: Api.LiveStatus) => void;
  cancelPendingFlush: () => void;
}

function isControlBlocked(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  return (data as Record<string, unknown>).type === "control.blocked";
}

export function createRunLiveStore(callbacks?: {
  onControlBlocked?: () => ((msg: Api.LiveMessage) => void) | undefined;
  onReconnect?: () => (() => void) | undefined;
}): RunLiveStore {
  let state: AgentThreadState = createInitialThreadState();
  const listeners = new Set<() => void>();
  const pendingQueue: ReducerLiveMessage[] = [];
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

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
    const batch = pendingQueue.splice(0);
    const next = reduceLiveBatch(state, batch, Date.now());
    if (next !== state) {
      state = next;
      notify();
    }
  };

  const scheduleFlush = () => {
    if (rafId !== null || timerId !== null) return;
    const isHidden = typeof document !== "undefined" && document.hidden;
    if (!isHidden && typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(flush);
    } else {
      timerId = setTimeout(flush, 50);
    }
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    cancelPendingFlush,
    reset: () => {
      cancelPendingFlush();
      pendingQueue.length = 0;
      state = createInitialThreadState();
      notify();
    },
    seedPersisted: (events) => {
      if (events.length === 0) return;
      const next = seedPersistedEvents(state, events, Date.now());
      if (next !== state) {
        state = next;
        notify();
      }
    },
    applyLiveSnapshot: (snapshot) => {
      const next = applySnapshot(state, snapshot, Date.now());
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
      const next = reduceLiveMessage(state, msg, Date.now());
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
  persistedEvents,
  persistedRunId,
  onControlBlocked,
  onReconnect,
}: UseRunLiveStoreOptions): RunLiveStore {
  const onBlockedRef = useRef(onControlBlocked);
  onBlockedRef.current = onControlBlocked;
  const onReconnectRef = useRef(onReconnect);
  onReconnectRef.current = onReconnect;

  const [store] = useState(() =>
    createRunLiveStore({
      onControlBlocked: () => onBlockedRef.current,
      onReconnect: () => onReconnectRef.current,
    }),
  );

  const prevRunIdRef = useRef(runId);
  useEffect(() => {
    if (prevRunIdRef.current !== runId) {
      prevRunIdRef.current = runId;
      store.reset();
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
    return () => {
      unsubscribe();
      store.cancelPendingFlush();
    };
  }, [runId, enabled, store]);

  return store;
}

export function useRunLiveStreamState(store: RunLiveStore): AgentThreadState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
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
