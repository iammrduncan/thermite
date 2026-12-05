import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  CALLOUT_DISMISSED_STORAGE_PREFIX,
  clearDismissedCallout,
  dismissCallout,
  getDismissedCalloutsVersion,
  isCalloutDismissed,
  resetDismissedCallouts,
  subscribeDismissedCallouts,
} from "../src/parts/callout-dismiss.ts";

class MemoryStorage implements Storage {
  #map = new Map<string, string>();
  throwOnGet = false;
  throwOnSet = false;
  throwOnRemove = false;

  get length(): number {
    return this.#map.size;
  }

  clear(): void {
    this.#map.clear();
  }

  getItem(key: string): string | null {
    if (this.throwOnGet) throw new Error("SecurityError: getItem blocked");
    return this.#map.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.#map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    if (this.throwOnRemove) throw new Error("SecurityError: removeItem blocked");
    this.#map.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw new Error("QuotaExceededError: setItem blocked");
    this.#map.set(key, value);
  }
}

const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function installStorage(storage: Storage | undefined): void {
  if (storage === undefined) {
    Object.defineProperty(globalThis, "localStorage", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    return;
  }
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
}

function restoreStorage(): void {
  if (originalStorageDescriptor) {
    Object.defineProperty(globalThis, "localStorage", originalStorageDescriptor);
  } else {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  }
}

afterEach(() => {
  resetDismissedCallouts();
  restoreStorage();
});

describe("callout-dismiss storage helpers", () => {
  it("persists and clears dismissed keys under thermite:callout:dismissed:<key>", () => {
    const storage = new MemoryStorage();
    installStorage(storage);

    assert.equal(CALLOUT_DISMISSED_STORAGE_PREFIX, "thermite:callout:dismissed:");
    assert.equal(isCalloutDismissed("setup-hf-public"), false);

    dismissCallout("setup-hf-public");
    assert.equal(storage.getItem("thermite:callout:dismissed:setup-hf-public"), "1");
    assert.equal(isCalloutDismissed("setup-hf-public"), true);

    clearDismissedCallout("setup-hf-public");
    assert.equal(storage.getItem("thermite:callout:dismissed:setup-hf-public"), null);
    assert.equal(isCalloutDismissed("setup-hf-public"), false);
  });

  it("resets either a targeted subset of keys or all callout keys without touching unrelated storage", () => {
    const storage = new MemoryStorage();
    storage.setItem("other:app:key", "keep-me");
    installStorage(storage);

    dismissCallout("note-a");
    dismissCallout("note-b");
    dismissCallout("note-c");

    resetDismissedCallouts(["note-a", "note-b"]);
    assert.equal(isCalloutDismissed("note-a"), false);
    assert.equal(isCalloutDismissed("note-b"), false);
    assert.equal(isCalloutDismissed("note-c"), true);
    assert.equal(storage.getItem("other:app:key"), "keep-me");

    resetDismissedCallouts();
    assert.equal(isCalloutDismissed("note-c"), false);
    assert.equal(storage.getItem("other:app:key"), "keep-me");
  });

  it("falls back safely to in-memory state when localStorage is absent (SSR)", () => {
    installStorage(undefined);

    assert.equal(isCalloutDismissed("ssr-note"), false);
    dismissCallout("ssr-note");
    assert.equal(isCalloutDismissed("ssr-note"), true);

    clearDismissedCallout("ssr-note");
    assert.equal(isCalloutDismissed("ssr-note"), false);
  });

  it("falls back safely when localStorage throws QuotaExceededError or SecurityError", () => {
    const storage = new MemoryStorage();
    storage.throwOnSet = true;
    installStorage(storage);

    // setItem throws while getItem returns null: in-memory fallback must keep it dismissed.
    dismissCallout("private-note");
    assert.equal(isCalloutDismissed("private-note"), true);

    // Clearing restores visibility even if removeItem also throws.
    storage.throwOnRemove = true;
    clearDismissedCallout("private-note");
    assert.equal(isCalloutDismissed("private-note"), false);

    // Throwing getter on localStorage access itself must not throw.
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new Error("SecurityError: storage disabled");
      },
      configurable: true,
    });
    assert.equal(isCalloutDismissed("blocked-note"), false);
    dismissCallout("blocked-note");
    assert.equal(isCalloutDismissed("blocked-note"), true);
    resetDismissedCallouts(["blocked-note"]);
    assert.equal(isCalloutDismissed("blocked-note"), false);
  });

  it("ignores empty keys without writing bare prefix entries", () => {
    const storage = new MemoryStorage();
    installStorage(storage);

    dismissCallout("");
    assert.equal(storage.length, 0);
    assert.equal(isCalloutDismissed(""), false);
  });

  it("notifies subscribers and increments version on dismiss, clear, and reset", () => {
    const storage = new MemoryStorage();
    installStorage(storage);

    let notifications = 0;
    const initialVersion = getDismissedCalloutsVersion();
    const unsubscribe = subscribeDismissedCallouts(() => {
      notifications += 1;
    });

    dismissCallout("sub-note");
    assert.equal(notifications, 1);
    assert.equal(getDismissedCalloutsVersion(), initialVersion + 1);

    clearDismissedCallout("sub-note");
    assert.equal(notifications, 2);
    assert.equal(getDismissedCalloutsVersion(), initialVersion + 2);

    resetDismissedCallouts(["sub-note"]);
    assert.equal(notifications, 3);
    assert.equal(getDismissedCalloutsVersion(), initialVersion + 3);

    unsubscribe();
    dismissCallout("sub-note");
    assert.equal(notifications, 3);
  });
});
