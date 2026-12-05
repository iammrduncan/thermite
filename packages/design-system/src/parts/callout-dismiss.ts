/** Prefix for persisted dismissed-callout keys in `localStorage`. */
export const CALLOUT_DISMISSED_STORAGE_PREFIX = "thermite:callout:dismissed:";

const listeners = new Set<() => void>();
const memoryDismissed = new Set<string>();
let storeVersion = 0;
let windowStorageAttached = false;

function emitChange(): void {
  storeVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

function handleWindowStorage(event: StorageEvent): void {
  if (event.key === null || event.key.startsWith(CALLOUT_DISMISSED_STORAGE_PREFIX)) {
    emitChange();
  }
}

function getStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) {
      return null;
    }
    return globalThis.localStorage ?? null;
  } catch {
    // Accessing localStorage can throw in restricted or private-browsing contexts.
    return null;
  }
}

/** Returns true when the callout identified by `key` is currently dismissed. */
export function isCalloutDismissed(key: string): boolean {
  if (!key) return false;
  if (memoryDismissed.has(key)) return true;
  const storage = getStorage();
  if (!storage) return false;
  try {
    return storage.getItem(`${CALLOUT_DISMISSED_STORAGE_PREFIX}${key}`) === "1";
  } catch {
    // Storage reads can fail in restricted contexts; fall back to in-memory state above.
    return false;
  }
}

/** Persists a dismissed state for `key` (with in-memory fallback when `localStorage` is unavailable). */
export function dismissCallout(key: string): void {
  if (!key) return;
  const storage = getStorage();
  let persisted = false;
  if (storage) {
    try {
      storage.setItem(`${CALLOUT_DISMISSED_STORAGE_PREFIX}${key}`, "1");
      persisted = true;
    } catch {
      // Keep in-memory dismissal when quota or privacy restrictions block writes.
    }
  }
  if (persisted) {
    memoryDismissed.delete(key);
  } else {
    memoryDismissed.add(key);
  }
  emitChange();
}

/** Restores a single previously dismissed callout by `key`. */
export function clearDismissedCallout(key: string): void {
  if (!key) return;
  memoryDismissed.delete(key);
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(`${CALLOUT_DISMISSED_STORAGE_PREFIX}${key}`);
    } catch {
      // In-memory state is already cleared; ignore storage removal errors.
    }
  }
  emitChange();
}

/**
 * Restores dismissed callouts. When `keys` is provided, clears only those keys; when omitted,
 * clears every persisted `thermite:callout:dismissed:*` entry.
 */
export function resetDismissedCallouts(keys?: readonly string[]): void {
  const storage = getStorage();
  if (keys !== undefined) {
    for (const key of keys) {
      if (!key) continue;
      memoryDismissed.delete(key);
      if (storage) {
        try {
          storage.removeItem(`${CALLOUT_DISMISSED_STORAGE_PREFIX}${key}`);
        } catch {
          // Ignore storage removal errors; in-memory state is already cleared.
        }
      }
    }
    emitChange();
    return;
  }

  memoryDismissed.clear();
  if (storage) {
    try {
      const matching: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k?.startsWith(CALLOUT_DISMISSED_STORAGE_PREFIX)) {
          matching.push(k);
        }
      }
      for (const k of matching) {
        storage.removeItem(k);
      }
    } catch {
      // Ignore storage enumeration/removal errors; in-memory state is already cleared.
    }
  }
  emitChange();
}

/** Subscribes to callout dismissal changes (same-tab mutations and cross-tab `storage` events). */
export function subscribeDismissedCallouts(listener: () => void): () => void {
  listeners.add(listener);
  const hasWindow = typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (hasWindow && !windowStorageAttached) {
    window.addEventListener("storage", handleWindowStorage);
    windowStorageAttached = true;
  }
  return () => {
    listeners.delete(listener);
    if (hasWindow && windowStorageAttached && listeners.size === 0) {
      window.removeEventListener("storage", handleWindowStorage);
      windowStorageAttached = false;
    }
  };
}

/** Monotonic snapshot counter for React `useSyncExternalStore` subscribers. */
export function getDismissedCalloutsVersion(): number {
  return storeVersion;
}
