import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, describe, it } from "node:test";
import type {
  ComponentType,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const viteUrl = import.meta.resolve("vite");
const tsxLoader = `
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { transformWithOxc } from ${JSON.stringify(viteUrl)};
export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".tsx")) {
    const file = fileURLToPath(url);
    const src = await readFile(file, "utf8");
    const { code } = await transformWithOxc(src, file, { jsx: { runtime: "automatic" } });
    return { format: "module", shortCircuit: true, source: code };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(tsxLoader)}`, import.meta.url);

const { BesidePanel, resolveHomeWidth } = await import("../src/parts/beside.tsx");
const { createResizeGutterHandlers } = await import("../src/parts/resize.tsx");

type StyleOp = { kind: "set"; prop: string; value: string } | { kind: "remove"; prop: string };

function createMockElement(initialStyle: Record<string, string> = {}) {
  const styles = new Map<string, string>(Object.entries(initialStyle));
  const styleOps: StyleOp[] = [];
  const dataset: Record<string, string | undefined> = {};
  const captured = new Set<number>();
  const released: number[] = [];
  let throwOnRelease = false;

  const style = {
    getPropertyValue(prop: string): string {
      return styles.get(prop) ?? "";
    },
    setProperty(prop: string, value: string): void {
      styles.set(prop, value);
      styleOps.push({ kind: "set", prop, value });
    },
    removeProperty(prop: string): string {
      const prev = styles.get(prop) ?? "";
      styles.delete(prop);
      styleOps.push({ kind: "remove", prop });
      return prev;
    },
  };

  return {
    style,
    styleOps,
    dataset,
    captured,
    released,
    setThrowOnRelease(next: boolean) {
      throwOnRelease = next;
    },
    setPointerCapture(pointerId: number) {
      captured.add(pointerId);
    },
    hasPointerCapture(pointerId: number) {
      return captured.has(pointerId);
    },
    releasePointerCapture(pointerId: number) {
      released.push(pointerId);
      if (throwOnRelease) throw new Error("NotFoundError: no active pointer capture");
      captured.delete(pointerId);
    },
  };
}

type ListenerEntry = {
  type: string;
  fn: (event: unknown) => void;
  capture: boolean;
};

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const originalAddListener = Object.getOwnPropertyDescriptor(globalThis, "addEventListener");
const originalRemoveListener = Object.getOwnPropertyDescriptor(globalThis, "removeEventListener");
const originalInnerWidth = Object.getOwnPropertyDescriptor(globalThis, "innerWidth");

function installDomEnv(innerWidth = 1440) {
  const root = createMockElement();
  const listeners: ListenerEntry[] = [];

  Object.defineProperty(globalThis, "innerWidth", {
    value: innerWidth,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: { documentElement: root },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (type: string, fn: (event: unknown) => void, capture = false) => {
      listeners.push({ type, fn, capture: Boolean(capture) });
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "removeEventListener", {
    value: (type: string, fn: (event: unknown) => void, capture = false) => {
      const idx = listeners.findIndex(
        (entry) => entry.type === type && entry.fn === fn && entry.capture === Boolean(capture),
      );
      if (idx >= 0) listeners.splice(idx, 1);
    },
    configurable: true,
    writable: true,
  });

  const dispatch = (type: string, event: unknown) => {
    for (const entry of [...listeners]) {
      if (entry.type === type) entry.fn(event);
    }
  };

  return { root, listeners, dispatch };
}

function restoreGlobal(name: PropertyKey, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete (globalThis as Record<PropertyKey, unknown>)[name];
  }
}

afterEach(() => {
  restoreGlobal("document", originalDocument);
  restoreGlobal("addEventListener", originalAddListener);
  restoreGlobal("removeEventListener", originalRemoveListener);
  restoreGlobal("innerWidth", originalInnerWidth);
});

describe("resolveHomeWidth", () => {
  it("parses explicit px literals directly without colliding with maxWidth", () => {
    assert.equal(resolveHomeWidth("390px", 1184, 560), 390);
    assert.equal(resolveHomeWidth("390px", 1184, 800), 390);
    assert.equal(resolveHomeWidth("400px", 1184, 560), 400);
    assert.equal(resolveHomeWidth(" 410.4px ", 1440, 800), 410);
    assert.equal(resolveHomeWidth("500PX", 1440, 800), 500);
  });

  it("parses explicit rem literals using 16px root scale", () => {
    assert.equal(resolveHomeWidth("24rem", 1184, 560), 384);
    assert.equal(resolveHomeWidth("22.5rem", 1184, 800), 360);
    assert.equal(resolveHomeWidth(" 25REM ", 1184, 800), 400);
  });

  it("falls back to clamped row/2 only for clamp(), percentages, invalid, or undefined defaults", () => {
    assert.equal(resolveHomeWidth("clamp(22rem, 50%, 50rem)", 1184, 800), 592);
    assert.equal(resolveHomeWidth("clamp(22rem, 50%, 50rem)", 1184, 560), 560);
    assert.equal(resolveHomeWidth("clamp(22rem, 50%, 50rem)", 600, 800), 352);
    assert.equal(resolveHomeWidth("50%", 2000, undefined), 800);
    assert.equal(resolveHomeWidth(undefined, 1000, undefined), 500);
    assert.equal(resolveHomeWidth("0px", 1000, 800), 500);
    assert.equal(resolveHomeWidth("-20px", 1000, 800), 500);
  });
});

describe("BesidePanel home width wiring", () => {
  it("sets PaneGutter aria-valuenow from literal defaultWidth instead of maxWidth", () => {
    installDomEnv(1440);
    const Panel = BesidePanel as ComponentType<Omit<Parameters<typeof BesidePanel>[0], "children">>;
    const html = renderToStaticMarkup(
      createElement(
        Panel,
        {
          storageKey: "test-run-inspector",
          defaultWidth: "390px",
          minWidth: 320,
          maxWidth: 560,
          onClose: () => {},
        },
        createElement("div", null, "Inspector"),
      ),
    );
    assert.match(html, /style="width:390px"/);
    assert.match(html, /aria-valuenow="390"/);
    assert.match(html, /aria-valuemin="0"/);
    assert.match(html, /aria-valuemax="560"/);

    const wideHtml = renderToStaticMarkup(
      createElement(
        Panel,
        {
          storageKey: "test-explorer-inspector",
          defaultWidth: "400px",
          minWidth: 320,
          maxWidth: 800,
          onClose: () => {},
        },
        createElement("div", null, "Explorer"),
      ),
    );
    assert.match(wideHtml, /style="width:400px"/);
    assert.match(wideHtml, /aria-valuenow="400"/);
    assert.match(wideHtml, /aria-valuemax="800"/);
  });
});

describe("createResizeGutterHandlers drag commit, flicker prevention, and reset", () => {
  function setup(opts?: {
    initialWidth?: number;
    homeWidth?: number;
    min?: number;
    max?: number;
    shut?: { shut: boolean; set: (shut: boolean) => void };
  }) {
    const env = installDomEnv(1440);
    const initial = opts?.initialWidth ?? 390;
    const pane = createMockElement({ width: `${initial}px` });
    const gutter = createMockElement();
    const kept: Array<number | null> = [];
    const draggingStates: boolean[] = [];
    const gone = { current: null as (() => void) | null };

    const handlers = createResizeGutterHandlers({
      edge: "left",
      target: () => pane as unknown as HTMLElement,
      property: "width",
      css: (px) => `${px}px`,
      measure: () => initial,
      bounds: () => ({ min: opts?.min ?? 320, max: opts?.max ?? 800 }),
      home: () => opts?.homeWidth ?? 390,
      keep: (px) => kept.push(px),
      shut: opts?.shut,
      setDragging: (v) => draggingStates.push(v),
      gone,
    });

    const pointerDown = (clientX: number, pointerId = 7) => {
      let prevented = false;
      handlers.down({
        button: 0,
        clientX,
        pointerId,
        currentTarget: gutter as unknown as HTMLDivElement,
        preventDefault: () => {
          prevented = true;
        },
      } as unknown as ReactPointerEvent<HTMLDivElement>);
      return prevented;
    };

    const keyDown = (key: string, shiftKey = false) => {
      let prevented = false;
      handlers.key({
        key,
        shiftKey,
        preventDefault: () => {
          prevented = true;
        },
      } as unknown as ReactKeyboardEvent<HTMLDivElement>);
      return prevented;
    };

    return { env, pane, gutter, kept, draggingStates, gone, handlers, pointerDown, keyDown };
  }

  it("persists exact integer px on pointerup without undraw flicker even when width === home === maxWidth", () => {
    // Reproduces the Issue #124 Item #8 collision: home() === maxWidth === 560.
    const { env, pane, gutter, kept, draggingStates, pointerDown } = setup({
      initialWidth: 390,
      homeWidth: 560,
      min: 320,
      max: 560,
    });

    assert.equal(pointerDown(1000, 11), true);
    assert.equal(env.root.dataset.resizing, "");
    assert.equal(gutter.captured.has(11), true);

    // Drag left by 200px (edge="left" grows leftward) -> clamps at 560px.
    env.dispatch("pointermove", { clientX: 800 });
    assert.equal(pane.style.getPropertyValue("width"), "560px");

    const opsBeforeUp = pane.styleOps.length;
    env.dispatch("pointerup", {});

    // Never collapses 560 === home() back to null; never calls undraw() on commit.
    assert.deepEqual(kept, [560]);
    assert.equal(pane.style.getPropertyValue("width"), "560px");
    assert.equal(pane.styleOps.length, opsBeforeUp);
    assert.deepEqual(draggingStates, [true, false]);
    assert.deepEqual(gutter.released, [11]);
    assert.equal("resizing" in env.root.dataset, false);
    assert.equal(env.listeners.length, 0);
  });

  it("persists exact dragged width across wider 800px maxWidth and when snapping onto home()", () => {
    const { env, pane, kept, pointerDown } = setup({
      initialWidth: 390,
      homeWidth: 390,
      min: 320,
      max: 800,
    });

    pointerDown(1000, 1);
    env.dispatch("pointermove", { clientX: 750 }); // 390 + 250 = 640
    env.dispatch("pointerup", {});
    assert.deepEqual(kept, [640]);
    assert.equal(pane.style.getPropertyValue("width"), "640px");

    // Dragging within the 8px snap zone of home (390) still saves 390, never null.
    const snapRun = setup({ initialWidth: 480, homeWidth: 390, min: 320, max: 800 });
    snapRun.pointerDown(1000, 2);
    snapRun.env.dispatch("pointermove", { clientX: 1086 }); // 480 - 86 = 394 -> snaps to 390
    snapRun.env.dispatch("pointerup", {});
    assert.deepEqual(snapRun.kept, [390]);
    assert.equal(snapRun.pane.style.getPropertyValue("width"), "390px");
  });

  it("calls undraw() on Escape cancel, pointercancel, and drag-to-close without persisting", () => {
    const shutCalls: boolean[] = [];
    const escRun = setup({
      initialWidth: 390,
      homeWidth: 390,
      shut: { shut: false, set: (v) => shutCalls.push(v) },
    });
    escRun.pointerDown(1000, 3);
    escRun.env.dispatch("pointermove", { clientX: 800 });
    assert.equal(escRun.pane.style.getPropertyValue("width"), "590px");
    escRun.env.dispatch("keydown", {
      key: "Escape",
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(escRun.pane.style.getPropertyValue("width"), "390px");
    assert.deepEqual(escRun.kept, []);
    assert.deepEqual(escRun.gutter.released, [3]);
    assert.equal(escRun.env.listeners.length, 0);

    const cancelRun = setup({
      initialWidth: 390,
      homeWidth: 390,
      shut: { shut: false, set: (v) => shutCalls.push(v) },
    });
    cancelRun.pointerDown(1000, 4);
    cancelRun.env.dispatch("pointermove", { clientX: 1250 }); // 390 - 250 = 140 < 320 * 0.6 -> closed
    assert.deepEqual(shutCalls, [true]);
    cancelRun.env.dispatch("pointercancel", {});
    assert.equal(cancelRun.pane.style.getPropertyValue("width"), "390px");
    assert.deepEqual(shutCalls, [true, false]);
    assert.deepEqual(cancelRun.kept, []);

    const closeCalls: boolean[] = [];
    const closeRun = setup({
      initialWidth: 390,
      homeWidth: 390,
      shut: { shut: false, set: (v) => closeCalls.push(v) },
    });
    closeRun.pointerDown(1000, 5);
    closeRun.env.dispatch("pointermove", { clientX: 920 }); // preview 470px first
    assert.equal(closeRun.pane.style.getPropertyValue("width"), "470px");
    closeRun.env.dispatch("pointermove", { clientX: 1260 }); // 390 - 260 = 130 < 192 -> closed
    closeRun.env.dispatch("pointerup", {});
    assert.deepEqual(closeCalls, [true]);
    assert.equal(closeRun.pane.style.getPropertyValue("width"), "390px");
    assert.deepEqual(closeRun.kept, []);
  });

  it("handles releasePointerCapture errors cleanly inside quit()", () => {
    const { env, gutter, kept, pointerDown } = setup({ initialWidth: 390, max: 800 });
    gutter.setThrowOnRelease(true);

    pointerDown(1000, 9);
    env.dispatch("pointermove", { clientX: 850 });
    env.dispatch("pointerup", {});

    assert.deepEqual(gutter.released, [9]);
    assert.deepEqual(kept, [540]);
    assert.equal("resizing" in env.root.dataset, false);
    assert.equal(env.listeners.length, 0);
  });

  it("persists integer px on keyboard Arrow/Home/End and reserves null strictly for reset (double-click / Enter)", () => {
    const { kept, handlers, keyDown } = setup({
      initialWidth: 390.4,
      homeWidth: 560,
      min: 320,
      max: 560,
    });

    // End lands on 560 === maxWidth === home() -> must persist 560, never null!
    assert.equal(keyDown("End"), true);
    assert.equal(keyDown("Home"), true);
    assert.equal(keyDown("ArrowLeft"), true); // 390.4 + 16 = 406.4 -> 406
    assert.equal(keyDown("ArrowRight", true), true); // 390.4 - 64 = 326.4 -> 326
    assert.equal(keyDown("Enter"), true); // explicit reset (no shut) -> null
    handlers.save(null); // explicit reset (onDoubleClick) -> null

    assert.deepEqual(kept, [560, 320, 406, 326, null, null]);

    // With shut configured, Enter toggles shut without emitting null reset.
    const shutToggles: boolean[] = [];
    const shutKeyRun = setup({
      initialWidth: 420,
      shut: { shut: false, set: (v) => shutToggles.push(v) },
    });
    assert.equal(shutKeyRun.keyDown("Enter"), true);
    assert.deepEqual(shutToggles, [true]);
    assert.deepEqual(shutKeyRun.kept, []);
  });
});
