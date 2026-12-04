#!/usr/bin/env node
// @ts-check
// Verifies design-system package boundaries, left-border rule, and light/dark CSS token parity:
// 1. packages/design-system/src/ imports nothing from other Thermite packages or outside itself,
//    and uses zero colored left-border classes (left borders are reserved for selected items).
// 2. Every var(--*) mapped in base.css @theme inline has both light and dark definitions in
//    base.css, and each preset defines matching light + dark pairs for its overridden custom vars.
// 3. Every light/dark token in thermite.css exists with the same value in
//    :root:where(.light) and :root:where(.dark) of packages/ui/src/portal/theme.css.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const DS_ROOT = resolve("packages/design-system");
const DS_SRC = join(DS_ROOT, "src");
const FORBIDDEN_SPEC =
  /^(?:@thermite\/|(?:.*\/)?packages\/(?:core|control|runner|cli|ui|harness-libfx)(?:\/|$))/;
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|css)$/;
const IMPORT_RE =
  /(?:(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?|import\s*\(\s*|@import\s+(?:url\(\s*)?)["']([^"']+)["']/g;
const COLORED_LEFT_BORDER_RE =
  /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent|idle|input|edge)(?:-[a-z]+)?(?:\/\d+)?\b/g;

/** @type {string[]} */
const errors = [];

/**
 * Strips CSS block comments and returns every balanced `{ ... }` body whose header matches `re`.
 * @param {string} css
 * @param {RegExp} headerRe
 * @returns {string[]}
 */
function extractBlocks(css, headerRe) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  /** @type {string[]} */
  const bodies = [];
  for (const match of clean.matchAll(headerRe)) {
    const start = (match.index ?? 0) + match[0].length;
    let depth = 1;
    let i = start;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "{") depth += 1;
      else if (clean[i] === "}") depth -= 1;
      i += 1;
    }
    if (depth === 0) bodies.push(clean.slice(start, i - 1));
  }
  return bodies;
}

/** @param {string} block */
function customProps(block) {
  return new Set([...block.matchAll(/(?:^|[;{\s])(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1] ?? ""));
}

/**
 * Extracts `--token: value` declarations from one or more CSS block bodies.
 * @param {string[]} blocks
 * @returns {Map<string, string>}
 */
function customPropValues(blocks) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const block of blocks) {
    for (const match of block.matchAll(/(?:^|[;{\s])(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      const name = match[1];
      const value = match[2]?.trim().replace(/\s+/g, " ");
      if (name && value !== undefined) map.set(name, value);
    }
  }
  return map;
}

/** @param {string} css */
function splitLightDarkRoots(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const darkBlocks = extractBlocks(
    clean,
    /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{/g,
  );
  let withoutDark = clean;
  for (const body of darkBlocks) withoutDark = withoutDark.replace(body, "");
  const lightRoots = extractBlocks(withoutDark, /:root\s*\{/g);
  const darkRoots = darkBlocks.flatMap((block) => extractBlocks(block, /:root\s*\{/g));
  const light = new Set(lightRoots.flatMap((b) => [...customProps(b)]));
  const dark = new Set(darkRoots.flatMap((b) => [...customProps(b)]));
  return {
    light,
    dark,
    lightValues: customPropValues(lightRoots),
    darkValues: customPropValues(darkRoots),
  };
}

// 1. Boundary check: packages/design-system/src/ imports nothing outside packages/design-system.
if (!existsSync(DS_SRC)) {
  errors.push("packages/design-system/src/ does not exist");
} else {
  for (const entry of readdirSync(DS_SRC, { recursive: true })) {
    const rel = String(entry).split("\\").join("/");
    if (!SOURCE_EXT.test(rel)) continue;
    const file = join(DS_SRC, rel);
    const raw = readFileSync(file, "utf8");
    const text = raw
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/^[ \t]*\/\/[^\n]*/gm, (m) => " ".repeat(m.length));
    for (const match of text.matchAll(IMPORT_RE)) {
      const spec = match[1] ?? "";
      if (FORBIDDEN_SPEC.test(spec)) {
        errors.push(`${relative(process.cwd(), file)}: forbidden import "${spec}"`);
      } else if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        if (target !== DS_ROOT && !target.startsWith(`${DS_ROOT}${sep}`)) {
          errors.push(`${relative(process.cwd(), file)}: import escapes design-system "${spec}"`);
        }
      }
    }
    for (const match of text.matchAll(COLORED_LEFT_BORDER_RE)) {
      const line = raw.slice(0, match.index ?? 0).split("\n").length;
      errors.push(
        `${relative(process.cwd(), file)}:${line}: colored left-border class "${match[0]}" is forbidden (left borders are reserved for selected items)`,
      );
    }
  }
}

// 2. Token parity: base.css @theme inline var(--*) must exist in both light and dark :root.
const basePath = join(DS_SRC, "theme/base.css");
if (!existsSync(basePath)) {
  errors.push("packages/design-system/src/theme/base.css is missing");
} else {
  const baseCss = readFileSync(basePath, "utf8");
  const themeBlocks = extractBlocks(baseCss, /@theme\s+inline\s*\{/g);
  if (themeBlocks.length === 0) {
    errors.push("theme/base.css: missing @theme inline block");
  } else {
    const themeBody = themeBlocks.join("\n");
    const themeOwn = customProps(themeBody);
    const { light, dark } = splitLightDarkRoots(baseCss);
    const referenced = new Set(
      [...themeBody.matchAll(/var\(\s*(--[a-z0-9-]+)\s*[,)]/gi)].map((m) => m[1] ?? ""),
    );
    for (const token of [...referenced].sort()) {
      if (themeOwn.has(token)) continue;
      if (!light.has(token))
        errors.push(`theme/base.css: ${token} mapped in @theme inline is missing from light :root`);
      if (!dark.has(token))
        errors.push(`theme/base.css: ${token} mapped in @theme inline is missing from dark :root`);
    }
  }
}

// 3. Preset parity: every overridden :root custom property in a preset exists in both light and dark.
for (const preset of ["thermite.css", "fxbot.css"]) {
  const presetPath = join(DS_SRC, "theme/presets", preset);
  if (!existsSync(presetPath)) {
    errors.push(`packages/design-system/src/theme/presets/${preset} is missing`);
    continue;
  }
  const { light, dark } = splitLightDarkRoots(readFileSync(presetPath, "utf8"));
  for (const token of [...light].sort()) {
    if (!dark.has(token))
      errors.push(`theme/presets/${preset}: ${token} defined in light :root but missing in dark`);
  }
  for (const token of [...dark].sort()) {
    if (!light.has(token))
      errors.push(`theme/presets/${preset}: ${token} defined in dark :root but missing in light`);
  }
}

// 4. Portal theme parity: every token in thermite.css (light & dark) exists with matching value
//    in :root:where(.light) and :root:where(.dark) of packages/ui/src/portal/theme.css.
const thermitePath = join(DS_SRC, "theme/presets/thermite.css");
const portalThemePath = resolve("packages/ui/src/portal/theme.css");
if (existsSync(thermitePath)) {
  if (!existsSync(portalThemePath)) {
    errors.push("packages/ui/src/portal/theme.css is missing");
  } else {
    const thermite = splitLightDarkRoots(readFileSync(thermitePath, "utf8"));
    const portalCss = readFileSync(portalThemePath, "utf8");
    const portalLightBlocks = extractBlocks(portalCss, /:root:where\(\s*\.light\s*\)\s*\{/g);
    const portalDarkBlocks = extractBlocks(portalCss, /:root:where\(\s*\.dark\s*\)\s*\{/g);
    if (portalLightBlocks.length === 0) {
      errors.push("packages/ui/src/portal/theme.css: missing :root:where(.light) block");
    }
    if (portalDarkBlocks.length === 0) {
      errors.push("packages/ui/src/portal/theme.css: missing :root:where(.dark) block");
    }
    const portalLight = customPropValues(portalLightBlocks);
    const portalDark = customPropValues(portalDarkBlocks);
    for (const [token, expected] of [...thermite.lightValues.entries()].sort()) {
      const actual = portalLight.get(token);
      if (actual === undefined) {
        errors.push(
          `packages/ui/src/portal/theme.css: ${token} from thermite.css (light) is missing in :root:where(.light)`,
        );
      } else if (actual !== expected) {
        errors.push(
          `packages/ui/src/portal/theme.css: ${token} (light) drifted ("${actual}" !== "${expected}")`,
        );
      }
    }
    for (const [token, expected] of [...thermite.darkValues.entries()].sort()) {
      const actual = portalDark.get(token);
      if (actual === undefined) {
        errors.push(
          `packages/ui/src/portal/theme.css: ${token} from thermite.css (dark) is missing in :root:where(.dark)`,
        );
      } else if (actual !== expected) {
        errors.push(
          `packages/ui/src/portal/theme.css: ${token} (dark) drifted ("${actual}" !== "${expected}")`,
        );
      }
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) console.error(`check-design: ${err}`);
  process.exit(1);
}
console.log("check-design: ok (boundaries + light/dark token parity + portal theme sync)");
