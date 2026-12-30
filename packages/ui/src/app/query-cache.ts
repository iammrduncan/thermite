import type { ThermiteClient } from "@thermite/core/client";

export interface QueryFetchOptions {
  readonly staleTimeMs?: number;
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
  readonly force?: boolean;
  readonly retries?: number;
}

interface CacheEntry<T = unknown> {
  value: T;
  hasValue: boolean;
  fetchedAt: number;
  epoch: number;
  tags: Set<string>;
  inFlight: {
    promise: Promise<T>;
    controller: AbortController;
    subscribers: number;
    epoch: number;
  } | null;
}

export interface QueryCache {
  fetch<T>(
    key: string,
    fetcher: (signal: AbortSignal) => Promise<T>,
    opts?: QueryFetchOptions,
  ): Promise<T>;
  peek<T>(key: string): T | undefined;
  set<T>(key: string, value: T, tags?: readonly string[]): void;
  invalidateTag(tag: string): void;
  invalidateTags(tags: readonly string[]): void;
  invalidatePrefix(prefix: string): void;
  clear(): void;
  readonly size: number;
}

const MAX_CACHE_ENTRIES = 200;
const TRANSIENT_HTTP_RE = /\bHTTP\s+(?:502|503|504)\b/;
const RETRY_DELAYS_MS = [200, 500] as const;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

/** Builds a deterministic cache key for an action + normalized params object. */
export function stableQueryKey(scope: string, input?: unknown): string {
  if (input === undefined) return scope;
  const norm = canonicalize(input);
  if (norm && typeof norm === "object" && !Array.isArray(norm) && Object.keys(norm).length === 0) {
    return scope;
  }
  return `${scope}:${JSON.stringify(norm)}`;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError";
}

function isRetryableTransientError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof TypeError) return true;
  if (err && typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (status === 502 || status === 503 || status === 504) return true;
  }
  if (err instanceof Error && TRANSIENT_HTTP_RE.test(err.message)) return true;
  return false;
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithSignal<T>(
  promise: Promise<T>,
  callerSignal: AbortSignal | undefined,
  onCallerAbort: () => void,
): Promise<T> {
  if (!callerSignal) return promise;
  if (callerSignal.aborted) {
    onCallerAbort();
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      onCallerAbort();
      reject(abortError());
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        callerSignal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        callerSignal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Lightweight UI-on-Top SWR + in-flight-dedup + AbortController cache with tag invalidation
 * and transient 502/503/504 GET retry backoff.
 */
export function createQueryCache(nowFn: () => number = () => Date.now()): QueryCache {
  const entries = new Map<string, CacheEntry>();

  const evictIfNeeded = () => {
    while (entries.size > MAX_CACHE_ENTRIES) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const entry = entries.get(oldestKey);
      if (entry?.inFlight) {
        // Move active entry to end and break if all entries are in-flight.
        entries.delete(oldestKey);
        entries.set(oldestKey, entry);
        break;
      }
      entries.delete(oldestKey);
    }
  };

  const runWithRetry = async <T>(
    fetcher: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
    retries: number,
  ): Promise<T> => {
    let attempt = 0;
    while (true) {
      try {
        return await fetcher(signal);
      } catch (err) {
        if (attempt >= retries || signal.aborted || !isRetryableTransientError(err)) {
          throw err;
        }
        const delayMs = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 200;
        attempt += 1;
        await sleepAbortable(delayMs, signal);
      }
    }
  };

  return {
    get size() {
      return entries.size;
    },

    peek<T>(key: string): T | undefined {
      const entry = entries.get(key);
      return entry?.hasValue ? (entry.value as T) : undefined;
    },

    set<T>(key: string, value: T, tags: readonly string[] = []): void {
      const existing = entries.get(key);
      const tagSet = new Set(existing?.tags ?? []);
      for (const t of tags) tagSet.add(t);
      const nextEpoch = (existing?.epoch ?? 0) + 1;
      if (existing) {
        existing.epoch = nextEpoch;
        existing.inFlight = null;
      }
      entries.delete(key);
      entries.set(key, {
        value,
        hasValue: true,
        fetchedAt: nowFn(),
        epoch: nextEpoch,
        tags: tagSet,
        inFlight: null,
      });
      evictIfNeeded();
    },

    fetch<T>(
      key: string,
      fetcher: (signal: AbortSignal) => Promise<T>,
      opts?: QueryFetchOptions,
    ): Promise<T> {
      const staleTimeMs = opts?.staleTimeMs ?? 0;
      const force = opts?.force === true;
      const retries = opts?.retries ?? 0;
      const callerSignal = opts?.signal;

      if (callerSignal?.aborted) {
        return Promise.reject(abortError());
      }

      let entry = entries.get(key) as CacheEntry<T> | undefined;
      if (entry) {
        // Refresh LRU order on access.
        entries.delete(key);
        entries.set(key, entry);
      }

      if (!force && entry?.hasValue && staleTimeMs > 0) {
        if (nowFn() - entry.fetchedAt <= staleTimeMs) {
          return Promise.resolve(entry.value);
        }
      }

      if (!force && entry?.inFlight && entry.inFlight.epoch === entry.epoch) {
        const flight = entry.inFlight;
        flight.subscribers += 1;
        if (opts?.tags) {
          for (const t of opts.tags) entry.tags.add(t);
        }
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          flight.subscribers = Math.max(0, flight.subscribers - 1);
          if (flight.subscribers === 0 && entry?.inFlight === flight) {
            flight.controller.abort();
            entry.inFlight = null;
          }
        };
        return raceWithSignal(
          flight.promise.finally(() => {
            released = true;
          }),
          callerSignal,
          release,
        );
      }

      const tagSet = new Set(entry?.tags ?? []);
      if (opts?.tags) {
        for (const t of opts.tags) tagSet.add(t);
      }
      if (!entry) {
        entry = {
          value: undefined as T,
          hasValue: false,
          fetchedAt: 0,
          epoch: 1,
          tags: tagSet,
          inFlight: null,
        };
        entries.set(key, entry);
        evictIfNeeded();
      } else {
        entry.tags = tagSet;
        if (force) {
          entry.epoch += 1;
          entry.inFlight = null;
        }
      }

      const controller = new AbortController();
      const targetEntry = entry;
      const flightEpoch = targetEntry.epoch;
      const flight = {
        promise: null as unknown as Promise<T>,
        controller,
        subscribers: 1,
        epoch: flightEpoch,
      };
      flight.promise = runWithRetry(fetcher, controller.signal, retries).then(
        (data) => {
          if (entries.get(key) === targetEntry && targetEntry.epoch === flight.epoch) {
            if (targetEntry.inFlight === flight) {
              targetEntry.inFlight = null;
            }
            targetEntry.value = data;
            targetEntry.hasValue = true;
            targetEntry.fetchedAt = nowFn();
          }
          return data;
        },
        (err) => {
          if (entries.get(key) === targetEntry && targetEntry.inFlight === flight) {
            targetEntry.inFlight = null;
          }
          throw err;
        },
      );
      targetEntry.inFlight = flight;

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        flight.subscribers = Math.max(0, flight.subscribers - 1);
        if (flight.subscribers === 0 && targetEntry.inFlight === flight) {
          flight.controller.abort();
          targetEntry.inFlight = null;
        }
      };

      return raceWithSignal(
        flight.promise.finally(() => {
          released = true;
        }),
        callerSignal,
        release,
      );
    },

    invalidateTag(tag: string): void {
      for (const [k, entry] of entries) {
        if (entry.tags.has(tag)) {
          entry.epoch += 1;
          entry.fetchedAt = 0;
          entry.hasValue = false;
          entry.inFlight = null;
          entries.delete(k);
        }
      }
    },

    invalidateTags(tags: readonly string[]): void {
      for (const t of tags) this.invalidateTag(t);
    },

    invalidatePrefix(prefix: string): void {
      for (const [k, entry] of entries) {
        if (k === prefix || k.startsWith(`${prefix}:`)) {
          entry.epoch += 1;
          entry.fetchedAt = 0;
          entry.hasValue = false;
          entry.inFlight = null;
          entries.delete(k);
        }
      }
    },

    clear(): void {
      for (const entry of entries.values()) {
        entry.inFlight?.controller.abort();
      }
      entries.clear();
    },
  };
}

const clientCaches = new WeakMap<ThermiteClient, QueryCache>();
const activeCaches = new Set<QueryCache>();

/**
 * Returns the per-`ThermiteClient` `QueryCache` (singleton in the browser where `createAppClient()`
 * returns a singleton, and naturally isolated per mock `client` in unit tests).
 */
export function getClientQueryCache(client: ThermiteClient): QueryCache {
  let cache = clientCaches.get(client);
  if (!cache) {
    cache = createQueryCache();
    clientCaches.set(client, cache);
    if (typeof window !== "undefined") {
      activeCaches.add(cache);
    }
  }
  return cache;
}

export function invalidateClientQueries(client: ThermiteClient, tags: readonly string[]): void {
  const cache = clientCaches.get(client);
  if (cache) cache.invalidateTags(tags);
}

export function invalidateActiveQueryTags(tags: readonly string[]): void {
  for (const cache of activeCaches) {
    cache.invalidateTags(tags);
  }
}
