import { color as parseChartColor } from "chart.js/helpers";

/** Minimal CSSStyleDeclaration-compatible reader accepted by `resolveChartTheme`. */
export interface StyleReader {
  getPropertyValue(property: string): string;
}

/** Semantic Magnesium tone names usable on chart datasets. */
export type ChartTone = "accent" | "ok" | "good" | "working" | "needs" | "wrong" | "idle";

/** Live resolved Magnesium tokens for Canvas-rendered `<Chart />` surfaces. */
export interface ChartTheme {
  readonly foreground: string;
  readonly mutedForeground: string;
  readonly border: string;
  readonly grid: string;
  readonly surface: string;
  readonly surfaceHeader: string;
  readonly brandAccent: string;
  readonly ok: string;
  readonly working: string;
  readonly needs: string;
  readonly wrong: string;
  readonly idle: string;
  readonly brandMark: string;
  readonly monoFont: string;
  readonly sansFont: string;
  readonly palette: readonly string[];
}

const DEFAULT_SANS_FONT = '"Geist Variable", ui-sans-serif, system-ui, sans-serif';
const DEFAULT_MONO_FONT = '"Geist Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace';

const EXTRA_LIGHT_PALETTE = [
  "#b83c0a",
  "#1d4ed8",
  "#147538",
  "#7c3aed",
  "#a64b08",
  "#b91c1c",
  "#525252",
] as const;

const EXTRA_DARK_PALETTE = [
  "#fb923c",
  "#60a5fa",
  "#4ade80",
  "#c084fc",
  "#fbbf24",
  "#f87171",
  "#a3a3a3",
] as const;

/** Accessible light fallback theme used during SSR or when CSS custom properties are absent. */
export const DEFAULT_LIGHT_CHART_THEME: ChartTheme = Object.freeze({
  foreground: "rgb(10, 10, 10)",
  mutedForeground: "rgb(98, 98, 98)",
  border: "rgb(217, 217, 217)",
  grid: "rgb(229, 229, 229)",
  surface: "rgb(255, 255, 255)",
  surfaceHeader: "rgb(242, 242, 242)",
  brandAccent: "rgb(184, 60, 10)",
  ok: "rgb(20, 117, 56)",
  working: "rgb(29, 78, 216)",
  needs: "rgb(166, 75, 8)",
  wrong: "rgb(185, 28, 28)",
  idle: "rgb(82, 82, 82)",
  brandMark: "rgb(240, 113, 42)",
  monoFont: DEFAULT_MONO_FONT,
  sansFont: DEFAULT_SANS_FONT,
  palette: Object.freeze([
    "rgb(184, 60, 10)",
    "rgb(29, 78, 216)",
    "rgb(20, 117, 56)",
    "rgb(166, 75, 8)",
    "rgb(185, 28, 28)",
    "rgb(240, 113, 42)",
    "rgb(82, 82, 82)",
  ]),
});

/** Accessible dark fallback theme used when `.dark` is active and CSS variables are absent. */
export const DEFAULT_DARK_CHART_THEME: ChartTheme = Object.freeze({
  foreground: "rgb(250, 250, 250)",
  mutedForeground: "rgb(166, 166, 166)",
  border: "rgba(255, 255, 255, 0.14)",
  grid: "rgb(46, 46, 46)",
  surface: "rgb(23, 23, 23)",
  surfaceHeader: "rgb(33, 33, 33)",
  brandAccent: "rgb(251, 146, 60)",
  ok: "rgb(74, 222, 128)",
  working: "rgb(96, 165, 250)",
  needs: "rgb(251, 191, 36)",
  wrong: "rgb(248, 113, 113)",
  idle: "rgb(163, 163, 163)",
  brandMark: "rgb(240, 113, 42)",
  monoFont: DEFAULT_MONO_FONT,
  sansFont: DEFAULT_SANS_FONT,
  palette: Object.freeze([
    "rgb(251, 146, 60)",
    "rgb(96, 165, 250)",
    "rgb(74, 222, 128)",
    "rgb(251, 191, 36)",
    "rgb(248, 113, 113)",
    "rgb(240, 113, 42)",
    "rgb(163, 163, 163)",
  ]),
});

const VAR_EXPR_RE = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i;

function isStyleReader(value: unknown): value is StyleReader {
  return (
    typeof value === "object" &&
    value !== null &&
    "getPropertyValue" in value &&
    typeof (value as StyleReader).getPropertyValue === "function"
  );
}

function isElementLike(value: unknown): value is Element {
  return typeof value === "object" && value !== null && "nodeType" in value;
}

function detectDarkFallback(target?: Element | StyleReader | null): boolean {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root?.classList?.contains("dark")) return true;
    if (root?.classList?.contains("light")) return false;
  }
  if (
    isElementLike(target) &&
    "classList" in target &&
    typeof target.classList?.contains === "function"
  ) {
    if (target.classList.contains("dark")) return true;
    if (target.classList.contains("light")) return false;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

function resolveCssValue(style: StyleReader | null, raw: string, depth = 0): string {
  const trimmed = raw.trim();
  if (!trimmed || depth >= 4) return trimmed;
  const match = VAR_EXPR_RE.exec(trimmed);
  if (!match) return trimmed;
  const refName = match[1];
  const fallback = match[2]?.trim() ?? "";
  if (style && refName) {
    const resolved = style.getPropertyValue(refName).trim();
    if (resolved) return resolveCssValue(style, resolved, depth + 1);
  }
  return fallback ? resolveCssValue(style, fallback, depth + 1) : "";
}

function readToken(style: StyleReader | null, names: readonly string[], fallback: string): string {
  if (!style) return fallback;
  for (const name of names) {
    const raw = style.getPropertyValue(name);
    if (!raw) continue;
    const resolved = resolveCssValue(style, raw);
    if (resolved) return resolved;
  }
  return fallback;
}

/**
 * Normalizes any CSS color (`oklch(...)`, `#hex`, `rgb(...)`, `hsl(...)`) into a Canvas-safe
 * `rgb(...)` / `rgba(...)` string using Chart.js's color engine, optionally overriding alpha.
 */
export function normalizeChartColor(raw: string, fallback: string, alpha?: number): string {
  const candidate = raw.trim() || fallback.trim();
  const parsed = parseChartColor(candidate);
  if (parsed.valid) {
    const out =
      alpha !== undefined
        ? parsed.alpha(Math.max(0, Math.min(1, alpha))).rgbString()
        : parsed.rgbString();
    if (out) return out;
  }
  const fbRaw = fallback.trim();
  if (candidate !== fbRaw) {
    const fb = parseChartColor(fbRaw);
    if (fb.valid) {
      const out =
        alpha !== undefined
          ? fb.alpha(Math.max(0, Math.min(1, alpha))).rgbString()
          : fb.rgbString();
      if (out) return out;
    }
  }
  return candidate;
}

function buildPalette(candidates: readonly string[], extras: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of candidates) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  for (const fallback of extras) {
    if (out.length >= 6) break;
    const normalized = normalizeChartColor(fallback, fallback);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return Object.freeze(out);
}

/**
 * Resolves live Magnesium CSS custom properties from an `Element` (via `getComputedStyle`) or a
 * `StyleReader` into Canvas-safe colors and font stacks across Light, Dark, and plugin themes
 * (such as `theme-dracula`, `theme-slate`, and `theme-high-contrast`).
 */
export function resolveChartTheme(target?: Element | StyleReader | null): ChartTheme {
  const isDark = detectDarkFallback(target);
  const defaults = isDark ? DEFAULT_DARK_CHART_THEME : DEFAULT_LIGHT_CHART_THEME;

  let style: StyleReader | null = null;
  if (isStyleReader(target)) {
    style = target;
  } else if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const el = isElementLike(target)
      ? target
      : typeof document !== "undefined"
        ? document.documentElement
        : null;
    if (el) style = window.getComputedStyle(el);
  }

  const readColor = (names: readonly string[], fallback: string): string =>
    normalizeChartColor(readToken(style, names, fallback), fallback);

  const foreground = readColor(["--foreground"], defaults.foreground);
  const mutedForeground = readColor(["--muted-foreground"], defaults.mutedForeground);
  const border = readColor(["--border"], defaults.border);
  const grid = readColor(["--grid", "--border"], defaults.grid);
  const surface = readColor(["--surface", "--popover", "--card", "--background"], defaults.surface);
  const surfaceHeader = readColor(["--surface-header", "--muted"], defaults.surfaceHeader);
  const brandAccent = readColor(["--brand-accent", "--primary"], defaults.brandAccent);
  const ok = readColor(["--ok", "--good"], defaults.ok);
  const working = readColor(["--working"], defaults.working);
  const needs = readColor(["--needs"], defaults.needs);
  const wrong = readColor(["--wrong", "--destructive"], defaults.wrong);
  const idle = readColor(["--idle", "--idle-bar", "--muted-foreground"], defaults.idle);
  const brandMark = readColor(["--brand-mark", "--primary"], defaults.brandMark);
  const monoFont = readToken(style, ["--mono-font"], defaults.monoFont);
  const sansFont = readToken(style, ["--sans-font"], defaults.sansFont);

  const palette = buildPalette(
    [brandAccent, working, ok, needs, wrong, brandMark, idle],
    isDark ? EXTRA_DARK_PALETTE : EXTRA_LIGHT_PALETTE,
  );

  return Object.freeze({
    foreground,
    mutedForeground,
    border,
    grid,
    surface,
    surfaceHeader,
    brandAccent,
    ok,
    working,
    needs,
    wrong,
    idle,
    brandMark,
    monoFont,
    sansFont,
    palette,
  });
}

/** Resolves a dataset's semantic tone, explicit CSS color (or `var(--...)`), or palette fallback. */
export function resolveSeriesColor(
  options: { readonly color?: string; readonly tone?: ChartTone },
  index: number,
  theme: ChartTheme,
  style?: StyleReader | null,
): string {
  const paletteFallback =
    theme.palette[index % Math.max(1, theme.palette.length)] ?? theme.brandAccent;

  if (options.color) {
    const resolved = resolveCssValue(style ?? null, options.color);
    if (resolved) return normalizeChartColor(resolved, paletteFallback);
  }

  switch (options.tone) {
    case "accent":
      return theme.brandAccent;
    case "ok":
    case "good":
      return theme.ok;
    case "working":
      return theme.working;
    case "needs":
      return theme.needs;
    case "wrong":
      return theme.wrong;
    case "idle":
      return theme.idle;
    default:
      return paletteFallback;
  }
}

/** Shallow equality check for `ChartTheme` snapshots to prevent redundant Chart.js redraws. */
export function themesEqual(a: ChartTheme, b: ChartTheme): boolean {
  if (a === b) return true;
  if (
    a.foreground !== b.foreground ||
    a.mutedForeground !== b.mutedForeground ||
    a.border !== b.border ||
    a.grid !== b.grid ||
    a.surface !== b.surface ||
    a.surfaceHeader !== b.surfaceHeader ||
    a.brandAccent !== b.brandAccent ||
    a.ok !== b.ok ||
    a.working !== b.working ||
    a.needs !== b.needs ||
    a.wrong !== b.wrong ||
    a.idle !== b.idle ||
    a.brandMark !== b.brandMark ||
    a.monoFont !== b.monoFont ||
    a.sansFont !== b.sansFont ||
    a.palette.length !== b.palette.length
  ) {
    return false;
  }
  for (let i = 0; i < a.palette.length; i += 1) {
    if (a.palette[i] !== b.palette[i]) return false;
  }
  return true;
}

/**
 * Subscribes to live theme updates driven by `document.documentElement` class/style/data-theme
 * mutations, `<link>`/`<style>` theme swaps in `<head>`, and OS `prefers-color-scheme` changes.
 */
export function observeChartTheme(onChange: () => void, root?: Element | null): () => void {
  if (typeof document === "undefined") return () => {};

  const target = root ?? document.documentElement;
  let rafId: number | null = null;
  let disposed = false;

  const schedule = () => {
    if (disposed) return;
    if (typeof requestAnimationFrame === "function") {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!disposed) onChange();
      });
    } else {
      onChange();
    }
  };

  const observers: MutationObserver[] = [];
  const loadCleanups: Array<() => void> = [];

  if (typeof MutationObserver === "function") {
    if (target) {
      const rootObserver = new MutationObserver(() => schedule());
      rootObserver.observe(target, {
        attributes: true,
        attributeFilter: ["class", "style", "data-theme", "data-preset"],
      });
      observers.push(rootObserver);
    }

    if (document.head) {
      const headObserver = new MutationObserver((records) => {
        let relevant = false;
        for (const rec of records) {
          for (const node of [...rec.addedNodes, ...rec.removedNodes]) {
            if (typeof node !== "object" || node === null || !("tagName" in node)) continue;
            const el = node as Element;
            const tag = String(el.tagName).toUpperCase();
            if (tag === "STYLE" || (tag === "LINK" && el.getAttribute?.("rel") === "stylesheet")) {
              relevant = true;
              if (
                tag === "LINK" &&
                rec.addedNodes.length > 0 &&
                typeof el.addEventListener === "function"
              ) {
                const onLoad = () => schedule();
                el.addEventListener("load", onLoad, { once: true });
                loadCleanups.push(() => el.removeEventListener("load", onLoad));
              }
            }
          }
        }
        if (relevant) schedule();
      });
      headObserver.observe(document.head, { childList: true });
      observers.push(headObserver);
    }
  }

  let mq: MediaQueryList | null = null;
  const onMediaChange = () => schedule();
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener?.("change", onMediaChange);
  }

  return () => {
    disposed = true;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    for (const observer of observers) observer.disconnect();
    for (const cleanup of loadCleanups) cleanup();
    mq?.removeEventListener?.("change", onMediaChange);
  };
}
