import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { afterEach, describe, it } from "node:test";
import type { TooltipItem } from "chart.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChartType } from "../src/charts/index.ts";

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

const {
  buildChartConfig,
  Chart,
  DEFAULT_LIGHT_CHART_THEME,
  defaultFormatChartValue,
  ensureChartRegistered,
  normalizeChartColor,
  observeChartTheme,
  resolveChartTheme,
  resolveSeriesColor,
  themesEqual,
} = await import("../src/charts/index.ts");

function makeStyle(vars: Record<string, string>) {
  return {
    getPropertyValue(prop: string): string {
      return vars[prop] ?? "";
    },
  };
}

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalMutationObserver = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
const originalRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
const originalCancelRaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");

function restoreGlobal(name: PropertyKey, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete (globalThis as Record<PropertyKey, unknown>)[name];
  }
}

afterEach(() => {
  restoreGlobal("document", originalDocument);
  restoreGlobal("window", originalWindow);
  restoreGlobal("MutationObserver", originalMutationObserver);
  restoreGlobal("requestAnimationFrame", originalRaf);
  restoreGlobal("cancelAnimationFrame", originalCancelRaf);
});

describe("resolveChartTheme & color normalization", () => {
  it("resolves Thermite Light OKLCH and semantic tokens to Canvas-safe rgb strings", () => {
    const style = makeStyle({
      "--foreground": "oklch(0.145 0 0)",
      "--muted-foreground": "oklch(0.5 0 0)",
      "--border": "oklch(0.885 0 0)",
      "--grid": "#e5e5e5",
      "--card": "oklch(1 0 0)",
      "--surface-header": "oklch(0.96 0 0)",
      "--brand-accent": "#b83c0a",
      "--good": "#147538",
      "--working": "#1d4ed8",
      "--needs": "#a64b08",
      "--wrong": "#b91c1c",
      "--idle": "#525252",
      "--mono-font": '"Geist Mono Variable", monospace',
      "--sans-font": '"Geist Variable", sans-serif',
    });

    const theme = resolveChartTheme(style);
    assert.equal(theme.foreground, "rgb(10, 10, 10)");
    assert.equal(theme.surface, "rgb(255, 255, 255)");
    assert.equal(theme.brandAccent, "rgb(184, 60, 10)");
    assert.equal(theme.ok, "rgb(20, 117, 56)");
    assert.equal(theme.working, "rgb(29, 78, 216)");
    assert.equal(theme.wrong, "rgb(185, 28, 28)");
    assert.equal(theme.needs, "rgb(166, 75, 8)");
    assert.equal(theme.grid, "rgb(229, 229, 229)");
    assert.equal(theme.monoFont, '"Geist Mono Variable", monospace');
    assert.equal(theme.sansFont, '"Geist Variable", sans-serif');
    assert.ok(theme.palette.length >= 6);
    assert.equal(theme.palette[0], theme.brandAccent);
  });

  it("resolves Thermite Dark OKLCH alpha borders and Dracula theme overrides cleanly", () => {
    const thermiteDark = resolveChartTheme(
      makeStyle({
        "--foreground": "oklch(0.985 0 0)",
        "--muted-foreground": "oklch(0.73 0 0)",
        "--border": "oklch(1 0 0 / 14%)",
        "--card": "oklch(0.205 0 0)",
        "--surface-header": "oklch(0.245 0 0)",
        "--brand-accent": "#fb923c",
        "--good": "#4ade80",
        "--wrong": "#f87171",
        "--needs": "#fbbf24",
      }),
    );

    assert.equal(thermiteDark.foreground, "rgb(250, 250, 250)");
    assert.equal(thermiteDark.border, "rgba(255, 255, 255, 0.14)");
    assert.equal(thermiteDark.grid, "rgba(255, 255, 255, 0.14)");
    assert.equal(thermiteDark.brandAccent, "rgb(251, 146, 60)");

    const draculaDark = resolveChartTheme(
      makeStyle({
        "--foreground": "#f8f8f2",
        "--muted-foreground": "#9aa7d8",
        "--border": "#44475a",
        "--grid": "#3c3f52",
        "--popover": "#2f3241",
        "--surface-header": "#373a4c",
        "--brand-accent": "#ff79c6",
        "--brand-mark": "#bd93f9",
        "--good": "#50fa7b",
        "--working": "#8be9fd",
        "--needs": "#ffb86c",
        "--wrong": "#ff5555",
      }),
    );

    assert.equal(draculaDark.foreground, "rgb(248, 248, 242)");
    assert.equal(draculaDark.surface, "rgb(47, 50, 65)");
    assert.equal(draculaDark.brandAccent, "rgb(255, 121, 198)");
    assert.equal(draculaDark.ok, "rgb(80, 250, 123)");
    assert.equal(draculaDark.working, "rgb(139, 233, 253)");
    assert.equal(draculaDark.wrong, "rgb(255, 85, 85)");
    assert.equal(draculaDark.needs, "rgb(255, 184, 108)");
    assert.equal(themesEqual(thermiteDark, draculaDark), false);
  });

  it("prefers explicit --surface/--ok aliases and follows nested var() references", () => {
    const style = makeStyle({
      "--foreground": "#111111",
      "--surface": "#f9f9f9",
      "--card": "#ffffff",
      "--ok": "#008844",
      "--good": "#147538",
      "--brand-accent": "var(--foreground)",
    });

    const theme = resolveChartTheme(style);
    assert.equal(theme.surface, "rgb(249, 249, 249)");
    assert.equal(theme.ok, "rgb(0, 136, 68)");
    assert.equal(theme.brandAccent, "rgb(17, 17, 17)");

    assert.equal(resolveSeriesColor({ color: "var(--ok)" }, 0, theme, style), "rgb(0, 136, 68)");
    assert.equal(resolveSeriesColor({ tone: "wrong" }, 0, theme, style), theme.wrong);
    assert.equal(resolveSeriesColor({}, 1, theme, style), theme.palette[1]);
    assert.equal(normalizeChartColor("#b83c0a", "#000000", 0.2), "rgba(184, 60, 10, 0.2)");
  });

  it("falls back safely in SSR when document and window are unavailable", () => {
    restoreGlobal("document", undefined);
    restoreGlobal("window", undefined);
    const theme = resolveChartTheme();
    assert.equal(themesEqual(theme, DEFAULT_LIGHT_CHART_THEME), true);
  });
});

describe("observeChartTheme", () => {
  it("observes documentElement mutations, head stylesheet loads, and prefers-color-scheme changes", () => {
    type ObserverRecord = {
      target: unknown;
      options: MutationObserverInit;
      callback: MutationCallback;
      disconnected: boolean;
    };
    const observers: ObserverRecord[] = [];
    const mediaListeners = new Set<() => void>();
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;

    class MockMutationObserver {
      #record: ObserverRecord;
      constructor(callback: MutationCallback) {
        this.#record = { target: null, options: {}, callback, disconnected: false };
        observers.push(this.#record);
      }
      observe(target: Node, options: MutationObserverInit) {
        this.#record.target = target;
        this.#record.options = options;
      }
      disconnect() {
        this.#record.disconnected = true;
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    const fakeRoot = { nodeType: 1 };
    const fakeHead = { nodeType: 1 };

    Object.defineProperty(globalThis, "MutationObserver", {
      value: MockMutationObserver,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: { documentElement: fakeRoot, head: fakeHead },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        matchMedia: () => ({
          matches: false,
          addEventListener: (_type: string, fn: () => void) => mediaListeners.add(fn),
          removeEventListener: (_type: string, fn: () => void) => mediaListeners.delete(fn),
        }),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      value: (cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      value: (id: number) => {
        rafQueue.delete(id);
      },
      configurable: true,
      writable: true,
    });

    const flushRaf = () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(0);
    };

    let changes = 0;
    const stop = observeChartTheme(() => {
      changes += 1;
    });

    assert.equal(observers.length, 2);
    const rootObs = observers[0];
    const headObs = observers[1];
    assert.ok(rootObs && headObs);
    assert.equal(rootObs.target, fakeRoot);
    assert.deepEqual(rootObs.options.attributeFilter, [
      "class",
      "style",
      "data-theme",
      "data-preset",
    ]);

    // Multiple mutations in one frame coalesce into one callback.
    rootObs.callback([] as MutationRecord[], rootObs as unknown as MutationObserver);
    rootObs.callback([] as MutationRecord[], rootObs as unknown as MutationObserver);
    assert.equal(changes, 0);
    flushRaf();
    assert.equal(changes, 1);

    // Stylesheet <link> insertion fires immediately on frame and again when stylesheet finishes loading.
    const loadHandlers: Array<() => void> = [];
    const fakeLink = {
      tagName: "LINK",
      getAttribute: (name: string) => (name === "rel" ? "stylesheet" : null),
      addEventListener: (_ev: string, fn: () => void) => loadHandlers.push(fn),
      removeEventListener: () => {},
    };
    headObs.callback(
      [{ addedNodes: [fakeLink], removedNodes: [] } as unknown as MutationRecord],
      headObs as unknown as MutationObserver,
    );
    flushRaf();
    assert.equal(changes, 2);
    assert.equal(loadHandlers.length, 1);
    loadHandlers[0]?.();
    flushRaf();
    assert.equal(changes, 3);

    // OS prefers-color-scheme change triggers refresh.
    for (const fn of mediaListeners) fn();
    flushRaf();
    assert.equal(changes, 4);

    stop();
    assert.equal(rootObs.disconnected, true);
    assert.equal(headObs.disconnected, true);
    assert.equal(mediaListeners.size, 0);
  });
});

describe("buildChartConfig & defaultFormatChartValue", () => {
  it("formats compact numeric ticks cleanly", () => {
    assert.equal(defaultFormatChartValue(0), "0");
    assert.equal(defaultFormatChartValue(42), "42");
    assert.equal(defaultFormatChartValue(12.345), "12.3");
    assert.equal(defaultFormatChartValue(1.25), "1.25");
    assert.equal(defaultFormatChartValue(15_400), "15.4k");
    assert.equal(defaultFormatChartValue(2_000_000), "2M");
    assert.equal(defaultFormatChartValue(Number.NaN), "—");
  });

  it("builds stacked bar config with theme tokens, formatValue, and zero animation", () => {
    const config = buildChartConfig({
      type: "bar",
      stacked: true,
      labels: ["10:00", "10:05"],
      datasets: [
        { label: "Input", data: [1200, 1800], tone: "accent" },
        { label: "Output", data: [400, 900], tone: "working" },
      ],
      theme: DEFAULT_LIGHT_CHART_THEME,
      formatValue: (v) => `${v} tok`,
      interactive: true,
      onClick: () => {},
      onHover: () => {},
    });

    assert.equal(config.type, "bar");
    assert.equal(config.options?.animation, false);
    assert.equal(config.options?.maintainAspectRatio, false);
    assert.equal(config.options?.responsive, true);
    assert.equal(config.options?.plugins?.legend?.display, true);
    assert.equal(
      config.options?.plugins?.tooltip?.backgroundColor,
      DEFAULT_LIGHT_CHART_THEME.surface,
    );
    assert.equal(config.options?.plugins?.tooltip?.borderColor, DEFAULT_LIGHT_CHART_THEME.border);
    assert.equal(config.options?.scales?.x?.stacked, true);
    assert.equal(config.options?.scales?.y?.stacked, true);
    assert.equal(typeof config.options?.onClick, "function");

    const yTickCb = config.options?.scales?.y?.ticks?.callback;
    assert.equal(typeof yTickCb, "function");
    assert.equal(yTickCb?.call({} as never, 1500, 0, []), "1500 tok");

    const tooltipLabel = config.options?.plugins?.tooltip?.callbacks?.label;
    assert.equal(
      tooltipLabel?.call(
        {} as never,
        {
          dataset: { label: "Input" },
          parsed: { x: 0, y: 1200 },
        } as unknown as TooltipItem<ChartType>,
      ),
      "Input: 1200 tok",
    );
  });

  it("builds stacked filled line config and collapses point radii on dense series", () => {
    const denseLabels = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const config = buildChartConfig({
      type: "line",
      stacked: true,
      labels: denseLabels,
      datasets: [
        { label: "GPU 0", data: denseLabels.map((_, i) => (i === 5 ? null : i * 2)), fill: true },
        { label: "GPU 1", data: denseLabels.map((_, i) => i + 10), fill: true, borderDash: [4, 4] },
      ],
      theme: DEFAULT_LIGHT_CHART_THEME,
      interactive: false,
    });

    const ds0 = config.data.datasets[0] as unknown as Record<string, unknown>;
    const ds1 = config.data.datasets[1] as unknown as Record<string, unknown>;
    assert.equal(ds0?.fill, "origin");
    assert.equal(ds1?.fill, "-1");
    assert.equal(ds0?.pointRadius, 0);
    assert.deepEqual(ds1?.borderDash, [4, 4]);
    assert.equal(config.options?.onClick, undefined);
    assert.equal(config.options?.interaction?.intersect, false);
  });

  it("supports horizontal bar charts and hides single-series legend by default", () => {
    const config = buildChartConfig({
      type: "bar",
      indexAxis: "y",
      labels: ["claude", "gpt"],
      datasets: [{ label: "Cost", data: [3.26, 2.31] }],
      theme: DEFAULT_LIGHT_CHART_THEME,
    });

    assert.equal(config.options?.indexAxis, "y");
    assert.equal(config.options?.plugins?.legend?.display, false);
    assert.equal(config.options?.scales?.x?.grid?.color, DEFAULT_LIGHT_CHART_THEME.grid);
    assert.equal(config.options?.scales?.y?.grid?.display, false);
  });
});

describe("<Chart /> markup, registration & bundle isolation", () => {
  it("renders accessible canvas and empty states without throwing in SSR", () => {
    ensureChartRegistered();

    const emptyHtml = renderToStaticMarkup(
      createElement(Chart, {
        type: "bar",
        labels: [],
        datasets: [],
        height: 40,
        emptyText: "No telemetry yet.",
      }),
    );
    assert.match(emptyHtml, /role="img"/);
    assert.match(emptyHtml, /style="height:80px"/);
    assert.match(emptyHtml, /No telemetry yet\./);

    const chartHtml = renderToStaticMarkup(
      createElement(Chart, {
        type: "line",
        labels: ["10:00", "10:05"],
        datasets: [{ label: "GPU util", data: [64, 78] }],
        height: 196,
        ariaLabel: "GPU utilization trend",
      }),
    );
    assert.match(chartHtml, /style="height:196px"/);
    assert.match(chartHtml, /<canvas[^>]*role="img"[^>]*aria-label="GPU utilization trend"/);
  });

  it("keeps chart.js strictly out of the root @iammrduncan/magnesium entry point", () => {
    const rootIndex = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const partsIndex = readFileSync(new URL("../src/parts/index.ts", import.meta.url), "utf8");
    assert.doesNotMatch(rootIndex, /charts|chart\.js/i);
    assert.doesNotMatch(partsIndex, /chart\.js/i);
  });
});
