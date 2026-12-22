import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const { BesideHost, BesidePanel, resolveHomeWidth } = await import("../src/parts/beside.tsx");
const { Info, Segmented } = await import("../src/parts/field.tsx");
const { Frame } = await import("../src/parts/frame.tsx");
const { HairlineList } = await import("../src/parts/hairline.tsx");
const { KpiCell, KpiStrip } = await import("../src/parts/kpi-strip.tsx");
const { Lone } = await import("../src/parts/lone.tsx");
const { ResponsiveDialog } = await import("../src/parts/responsive-dialog.tsx");
const { createResizeGutterHandlers } = await import("../src/parts/resize.tsx");
const { SettingsShell } = await import("../src/parts/settings-shell.tsx");
const { StepFlow } = await import("../src/parts/step-flow.tsx");
const { Workbench, WorkbenchBar, WorkbenchSubbar } = await import("../src/parts/workbench.tsx");
const { Dialog, DialogContent, DialogOverlay } = await import("../src/primitives/dialog.tsx");
const { PopoverContent } = await import("../src/primitives/popover.tsx");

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

function el<P extends object>(
  comp: (props: P) => unknown,
  props: Omit<P, "children"> | null,
  ...children: Parameters<typeof createElement>[2][]
) {
  return createElement(
    comp as ComponentType<Omit<P, "children">>,
    (props ?? {}) as Omit<P, "children">,
    ...children,
  );
}

describe("Magnesium materiality surfaces, @container parts, and a11y contracts", () => {
  it("renders @container and data-mg-surface attributes across Beside, KpiStrip, StepFlow, Workbench, Hairline, Lone, Frame, and SettingsShell", () => {
    installDomEnv(1440);

    const besideHtml = renderToStaticMarkup(
      el(
        BesideHost,
        {
          panel: el(
            BesidePanel,
            { onClose: () => {}, defaultWidth: "390px" },
            createElement("div", null, "Inspector body"),
          ),
        },
        createElement("div", null, "Main body"),
      ),
    );
    assert.match(besideHtml, /data-chat="true" class="@container /);
    assert.match(besideHtml, /data-mg-surface="sidebar"/);
    assert.match(besideHtml, /max-w-\[calc\(100%-24rem\)\]/);

    const kpi4Html = renderToStaticMarkup(
      el(
        KpiStrip,
        { columns: 4, label: "Four metrics" },
        createElement(KpiCell, { label: "Runs", value: "3" }),
      ),
    );
    assert.match(kpi4Html, /data-mg-surface="kpi"/);
    assert.match(kpi4Html, /@container/);
    assert.match(kpi4Html, /@\[640px\]:grid-cols-4/);

    const kpi5Html = renderToStaticMarkup(
      el(
        KpiStrip,
        { columns: 5, label: "Five metrics" },
        createElement(KpiCell, { label: "Runs", value: "5" }),
      ),
    );
    assert.match(kpi5Html, /@\[540px\]:grid-cols-3 @\[860px\]:grid-cols-5/);

    const stepHtml = renderToStaticMarkup(
      createElement(StepFlow, {
        steps: [
          { id: "mirror", label: "Mirror repository", status: "done" },
          { id: "prep", label: "Prepare runtime", status: "active" },
        ],
      }),
    );
    assert.match(stepHtml, /@container flex w-full flex-col/);
    assert.match(stepHtml, /class="mg-step-flow /);

    const wbHtml = renderToStaticMarkup(
      el(
        Workbench,
        null,
        createElement(WorkbenchBar, { title: "Campaign" }),
        createElement(WorkbenchSubbar, { tabs: createElement("div", null, "Tabs") }),
        createElement(WorkbenchSubbar, {
          wrap: true,
          actions: createElement("button", { type: "button" }, "Filter"),
        }),
      ),
    );
    assert.match(wbHtml, /data-mg-surface="canvas"/);
    assert.match(wbHtml, /data-mg-surface="bar"/);
    assert.match(wbHtml, /no-scrollbar h-\[42px\] flex-nowrap overflow-x-auto overflow-y-hidden/);
    assert.match(wbHtml, /flex-wrap py-1/);

    const listHtml = renderToStaticMarkup(
      el(HairlineList, { label: "Items" }, createElement("div", null, "Row")),
    );
    assert.match(listHtml, /data-mg-surface="list"/);

    const loneHtml = renderToStaticMarkup(
      el(Lone, { name: "Thermite", sentence: "Sign in" }, createElement("div", null)),
    );
    assert.match(loneHtml, /data-mg-surface="canvas"/);
    assert.match(loneHtml, /data-mg-surface="card"/);

    const frameHtml = renderToStaticMarkup(
      el(
        Frame,
        {
          name: "Thermite",
          home: "#/home",
          brand: createElement("span", null, "Logo"),
          nav: createElement("div", null, "Nav"),
        },
        createElement("div", null, "Content"),
      ),
    );
    assert.match(frameHtml, /data-mg-surface="canvas"/);
    assert.match(frameHtml, /data-mg-surface="sidebar"/);
    assert.match(frameHtml, /data-mg-surface="bar"[^>]*h-13/);
    assert.match(
      frameHtml,
      /<a href="#\/home"[^>]*><span>Logo<\/span><span[^>]*>Thermite<\/span><\/a>/,
    );

    const settingsHtml = renderToStaticMarkup(
      el(
        SettingsShell,
        {
          items: [{ id: "appearance", label: "Appearance" }],
          activeId: "appearance",
          error: "Save failed",
        },
        createElement("div", null, "Body"),
      ),
    );
    assert.match(settingsHtml, /data-mg-surface="sidebar"/);
    assert.match(
      settingsHtml,
      /lg:border-r lg:border-b-0 lg:border-sidebar-border lg:bg-sidebar\/40/,
    );
    assert.match(settingsHtml, /role="alert"[^>]*border-wrong-edge bg-wrong-tint/);
    assert.match(settingsHtml, /Save failed/);

    const fieldHtml = renderToStaticMarkup(
      createElement(
        "div",
        null,
        el(Info, null, "Helpful context"),
        createElement(Segmented, {
          label: "Mode",
          options: [
            { value: "cozy", label: "Cozy" },
            { value: "glass", label: "Glass" },
          ],
          chosen: "cozy",
          onChoose: () => {},
        }),
      ),
    );
    assert.match(fieldHtml, /<button[^>]*size-6[^>]*>/);
    assert.match(fieldHtml, /class="no-scrollbar inline-flex/);
  });

  it("applies stronger DialogOverlay scrim, popover materiality, and safe-area insets on dialogs", () => {
    const overlayHtml = renderToStaticMarkup(
      createElement(Dialog, { open: true }, createElement(DialogOverlay, null)),
    );
    assert.match(overlayHtml, /bg-black\/35 dark:bg-black\/60/);

    const respTree = ResponsiveDialog({
      open: true,
      onOpenChange: () => {},
      title: "Config",
      children: createElement("div", null, "Fields"),
    }) as { props: { children: { props: { className: string } } } };
    assert.match(
      respTree.props.children.props.className,
      /max-sm:pt-\[max\(1rem,env\(safe-area-inset-top\)\)\]/,
    );
    assert.match(
      respTree.props.children.props.className,
      /max-sm:pb-\[max\(1rem,env\(safe-area-inset-bottom\)\)\]/,
    );

    const dialogTree = DialogContent({
      children: createElement("div", null, "Body"),
    }) as {
      props: {
        children: [
          unknown,
          {
            props: {
              "data-mg-surface": string;
              children: [unknown, { props: { children: { props: { className: string } } } }];
            };
          },
        ];
      };
    };
    const dialogContentEl = dialogTree.props.children[1];
    assert.equal(dialogContentEl.props["data-mg-surface"], "popover");
    assert.match(
      dialogContentEl.props.children[1].props.children.props.className,
      /max-sm:top-\[max\(0\.5rem,env\(safe-area-inset-top\)\)\]/,
    );

    const popTree = PopoverContent({
      children: "Tip",
    }) as { props: { children: { props: { "data-mg-surface": string } } } };
    assert.equal(popTree.props.children.props["data-mg-surface"], "popover");
  });

  it("enforces -webkit-backdrop-filter ordering and plugins/theme-* Light/Dark parity in scripts/checks/design-system.mjs", () => {
    const checkScript = resolve("scripts/checks/design-system.mjs");
    const tmp = mkdtempSync(join(tmpdir(), "mg-design-check-"));
    try {
      const dsThemeDir = join(tmp, "packages/design-system/src/theme");
      const dsPresetsDir = join(dsThemeDir, "presets");
      const portalDir = join(tmp, "packages/ui/src/portal");
      const pluginDir = join(tmp, "plugins/theme-demo");
      mkdirSync(dsPresetsDir, { recursive: true });
      mkdirSync(portalDir, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });

      const baseValid = `@theme inline { --color-bg: var(--background); }
:root { --background: #fff; --surface-blur: 28px; }
@media (prefers-color-scheme: dark) { :root { --background: #000; --surface-blur: 28px; } }
@supports not (backdrop-filter: blur(1px)) { :root { --surface-blur: 0px; } }
.glass { -webkit-backdrop-filter: blur(var(--surface-blur)); backdrop-filter: blur(var(--surface-blur)); }
`;
      const presetCss = `:root { --background: #fff; }
@media (prefers-color-scheme: dark) { :root { --background: #000; } }
`;
      const portalCss = `:root:where(.light) { --background: #fff; }
:root:where(.dark) { --background: #000; }
`;
      const pluginValid = `:root, :root.light { --background: #fff; --glass-blur: 28px; }
@media (prefers-color-scheme: dark) { :root { --background: #000; --glass-blur: 28px; } }
:root.dark { --background: #000; --glass-blur: 28px; }
`;

      writeFileSync(join(dsThemeDir, "base.css"), baseValid);
      writeFileSync(join(dsPresetsDir, "thermite.css"), presetCss);
      writeFileSync(join(dsPresetsDir, "fxbot.css"), presetCss);
      writeFileSync(join(portalDir, "theme.css"), portalCss);
      writeFileSync(join(pluginDir, "theme.css"), pluginValid);

      const okRun = spawnSync(process.execPath, [checkScript], { cwd: tmp, encoding: "utf8" });
      assert.equal(okRun.status, 0, okRun.stderr);

      // Reversed backdrop-filter order MUST fail.
      writeFileSync(
        join(dsThemeDir, "base.css"),
        baseValid.replace(
          "-webkit-backdrop-filter: blur(var(--surface-blur)); backdrop-filter: blur(var(--surface-blur));",
          "backdrop-filter: blur(var(--surface-blur)); -webkit-backdrop-filter: blur(var(--surface-blur));",
        ),
      );
      const badOrder = spawnSync(process.execPath, [checkScript], { cwd: tmp, encoding: "utf8" });
      assert.notEqual(badOrder.status, 0);
      assert.match(
        badOrder.stderr,
        /-webkit-backdrop-filter must appear BEFORE standard backdrop-filter/,
      );

      // Restore valid base.css, then introduce theme plugin Light/Dark drift -> MUST fail.
      writeFileSync(join(dsThemeDir, "base.css"), baseValid);
      writeFileSync(
        join(pluginDir, "theme.css"),
        `:root, :root.light { --background: #fff; --glass-blur: 28px; --cozy-card: #fff; }
@media (prefers-color-scheme: dark) { :root { --background: #000; --glass-blur: 28px; } }
:root.dark { --background: #111; --glass-blur: 28px; }
`,
      );
      const badPlugin = spawnSync(process.execPath, [checkScript], { cwd: tmp, encoding: "utf8" });
      assert.notEqual(badPlugin.status, 0);
      assert.match(badPlugin.stderr, /--cozy-card defined in light :root but missing in @media/);
      assert.match(badPlugin.stderr, /--background drifted between @media/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps Cozy free of backdrop-filter layers, resets Glass blur under prefers-reduced-transparency, and never assigns gradient --cozy-canvas-bg to --background", () => {
    const baseCss = readFileSync(resolve("packages/design-system/src/theme/base.css"), "utf8");

    // --background is used as background-color: var(--background); gradients are invalid there.
    assert.doesNotMatch(baseCss, /--background\s*:\s*var\(--cozy-canvas-bg/);

    // No selector targeting Cozy may declare backdrop-filter or -webkit-backdrop-filter.
    const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
    for (const match of baseCss.matchAll(ruleRe)) {
      const selector = match[1] ?? "";
      const body = match[2] ?? "";
      if (selector.includes('data-ui-style="cozy"')) {
        assert.doesNotMatch(
          body,
          /(?:-webkit-)?backdrop-filter\s*:/,
          `Cozy selector must not emit backdrop-filter: ${selector.trim()}`,
        );
      }
    }

    // Reduced transparency and High Contrast must explicitly reset backdrop-filter to none on Glass surfaces.
    assert.match(
      baseCss,
      /@media\s*\(\s*prefers-reduced-transparency\s*:\s*reduce\s*\)\s*\{[\s\S]*?-webkit-backdrop-filter:\s*none;\s*backdrop-filter:\s*none;/,
    );
    assert.match(
      baseCss,
      /:root\[data-ui-style="glass"\]\[data-theme="theme-high-contrast"\][\s\S]*?-webkit-backdrop-filter:\s*none;\s*backdrop-filter:\s*none;/,
    );
  });
});
