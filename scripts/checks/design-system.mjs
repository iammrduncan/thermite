#!/usr/bin/env node
// @ts-check
// Verifies design-system package boundaries, left-border rule, backdrop-filter order, and light/dark CSS token parity:
// 1. packages/design-system/src/ imports nothing from other Thermite packages or outside itself,
//    and uses zero colored left-border classes (left borders are reserved for selected items).
// 2. Every var(--*) mapped in base.css @theme inline has both light and dark definitions in
//    base.css, and each preset defines matching light + dark pairs for its overridden custom vars.
// 3. Every light/dark token in thermite.css exists with the same value in
//    :root:where(.light) and :root:where(.dark) of packages/ui/src/portal/theme.css.
// 4. Every CSS rule declaring `backdrop-filter` places a matching `-webkit-backdrop-filter` BEFORE
//    standard `backdrop-filter` (LightningCSS drops unprefixed `backdrop-filter` otherwise).
// 5. Every CSS-only theme plugin (`plugins/theme-*/theme.css`) maintains matching Light and Dark
//    custom property sets (and synced `@media (prefers-color-scheme: dark)` vs `:root.dark` values).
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

/**
 * Checks every CSS rule block in `rawCss` so any standard `backdrop-filter:` declaration is
 * preceded by a matching `-webkit-backdrop-filter:` declaration in the same block.
 * @param {string} relPath
 * @param {string} rawCss
 */
function checkBackdropFilterOrdering(relPath, rawCss) {
  const clean = rawCss.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  /** @type {Array<{ start: number; end: number }>} */
  const stack = [];
  /** @type {Array<{ start: number; end: number }>} */
  const blocks = [];
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "{") {
      stack.push({ start: i + 1, end: -1 });
    } else if (ch === "}" && stack.length > 0) {
      const top = stack.pop();
      if (top) {
        top.end = i;
        blocks.push(top);
      }
    }
  }
  for (const block of blocks) {
    const slice = clean.slice(block.start, block.end);
    let depth = 0;
    let direct = "";
    for (let i = 0; i < slice.length; i += 1) {
      const ch = slice[i] ?? "";
      if (ch === "{") {
        depth += 1;
        direct += " ";
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
        direct += " ";
      } else if (depth === 0) {
        direct += ch;
      } else {
        direct += ch === "\n" ? "\n" : " ";
      }
    }
    /** @type {Array<{ prop: string; value: string; offset: number }>} */
    const decls = [];
    for (const m of direct.matchAll(
      /(?:^|[;\s])(-webkit-backdrop-filter|backdrop-filter)\s*:\s*([^;]+)/gi,
    )) {
      const prop = (m[1] ?? "").toLowerCase();
      const value = (m[2] ?? "").trim().replace(/\s+/g, " ");
      const propOffset = (m.index ?? 0) + (m[0]?.toLowerCase().indexOf(prop) ?? 0);
      decls.push({ prop, value, offset: block.start + propOffset });
    }
    if (decls.length === 0) continue;
    const standard = decls.filter((d) => d.prop === "backdrop-filter");
    const webkit = decls.filter((d) => d.prop === "-webkit-backdrop-filter");
    if (standard.length > 0 && webkit.length === 0) {
      const line = rawCss.slice(0, standard[0]?.offset ?? 0).split("\n").length;
      errors.push(
        `${relPath}:${line}: backdrop-filter must be paired with a preceding -webkit-backdrop-filter declaration`,
      );
      continue;
    }
    if (standard.length === 0 && webkit.length > 0) {
      const line = rawCss.slice(0, webkit[0]?.offset ?? 0).split("\n").length;
      errors.push(
        `${relPath}:${line}: -webkit-backdrop-filter must be followed by a matching standard backdrop-filter declaration`,
      );
      continue;
    }
    const firstStd = standard[0];
    const lastWebkit = webkit[webkit.length - 1];
    if (firstStd && lastWebkit) {
      if (lastWebkit.offset > firstStd.offset) {
        const line = rawCss.slice(0, lastWebkit.offset).split("\n").length;
        errors.push(
          `${relPath}:${line}: -webkit-backdrop-filter must appear BEFORE standard backdrop-filter (LightningCSS drops unprefixed backdrop-filter otherwise)`,
        );
      }
      if (lastWebkit.value !== firstStd.value) {
        const line = rawCss.slice(0, firstStd.offset).split("\n").length;
        errors.push(
          `${relPath}:${line}: -webkit-backdrop-filter ("${lastWebkit.value}") and backdrop-filter ("${firstStd.value}") values drifted`,
        );
      }
    }
  }
}

/**
 * Parses Light (`:root` / `:root.light`), Dark OS (`@media (prefers-color-scheme: dark)`),
 * and Dark manual (`:root.dark`) custom property blocks from a `plugins/theme-*` stylesheet.
 * @param {string} css
 */
function splitThemePluginLightDark(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const darkMediaBlocks = extractBlocks(
    clean,
    /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{/g,
  );
  let withoutDarkMedia = clean;
  for (const body of darkMediaBlocks) withoutDarkMedia = withoutDarkMedia.replace(body, "");
  const darkMediaRoots = darkMediaBlocks.flatMap((block) =>
    extractBlocks(block, /(?:^|[}\s])(?::root|html)(?:\[[^\]]+\])?\s*\{/g),
  );
  /** @type {string[]} */
  const lightRoots = [];
  /** @type {string[]} */
  const darkClassRoots = [];

  let pos = 0;
  while (pos < withoutDarkMedia.length) {
    const open = withoutDarkMedia.indexOf("{", pos);
    if (open === -1) break;
    const header = withoutDarkMedia.slice(pos, open).trim();
    let depth = 1;
    let i = open + 1;
    while (i < withoutDarkMedia.length && depth > 0) {
      if (withoutDarkMedia[i] === "{") depth += 1;
      else if (withoutDarkMedia[i] === "}") depth -= 1;
      i += 1;
    }
    const body = depth === 0 ? withoutDarkMedia.slice(open + 1, i - 1) : "";
    pos = i;
    if (!header || header.startsWith("@")) continue;
    const selectors = header
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const isDarkClass = selectors.some((s) => /^(?::root|html)(?:\[[^\]]+\])?\.dark$/.test(s));
    const isLightRoot = selectors.some((s) =>
      /^(?::root|html)(?:\[[^\]]+\])?(?:\.light)?$/.test(s),
    );
    if (isDarkClass) darkClassRoots.push(body);
    else if (isLightRoot) lightRoots.push(body);
  }

  return {
    hasLight: lightRoots.length > 0,
    hasDarkMedia: darkMediaRoots.length > 0,
    hasDarkClass: darkClassRoots.length > 0,
    lightValues: customPropValues(lightRoots),
    darkMediaValues: customPropValues(darkMediaRoots),
    darkClassValues: customPropValues(darkClassRoots),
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

// 5. Backdrop-filter ordering: `-webkit-backdrop-filter` MUST precede standard `backdrop-filter`.
for (const cssRoot of [DS_SRC, resolve("packages/ui/src")]) {
  if (!existsSync(cssRoot)) continue;
  for (const entry of readdirSync(cssRoot, { recursive: true })) {
    const rel = String(entry).split("\\").join("/");
    if (!rel.endsWith(".css")) continue;
    const file = join(cssRoot, rel);
    checkBackdropFilterOrdering(relative(process.cwd(), file), readFileSync(file, "utf8"));
  }
}

// 6. Theme plugin Light/Dark token parity across `plugins/theme-*/theme.css`.
const pluginsRoot = resolve("plugins");
if (existsSync(pluginsRoot)) {
  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || !entry.name.startsWith("theme-")) continue;
    const themePath = join(pluginsRoot, entry.name, "theme.css");
    if (!existsSync(themePath)) continue;
    const relPath = relative(process.cwd(), themePath);
    const parsed = splitThemePluginLightDark(readFileSync(themePath, "utf8"));
    if (!parsed.hasLight) errors.push(`${relPath}: missing light :root / :root.light block`);
    if (!parsed.hasDarkMedia) {
      errors.push(`${relPath}: missing @media (prefers-color-scheme: dark) :root block`);
    }
    if (!parsed.hasDarkClass) errors.push(`${relPath}: missing :root.dark block`);
    if (!parsed.hasLight || !parsed.hasDarkMedia || !parsed.hasDarkClass) continue;

    for (const token of [...parsed.lightValues.keys()].sort()) {
      if (!parsed.darkMediaValues.has(token)) {
        errors.push(
          `${relPath}: ${token} defined in light :root but missing in @media (prefers-color-scheme: dark)`,
        );
      }
      if (!parsed.darkClassValues.has(token)) {
        errors.push(`${relPath}: ${token} defined in light :root but missing in :root.dark`);
      }
    }
    for (const token of [...parsed.darkMediaValues.keys()].sort()) {
      if (!parsed.lightValues.has(token)) {
        errors.push(
          `${relPath}: ${token} defined in @media (prefers-color-scheme: dark) but missing in light :root`,
        );
      }
      const classVal = parsed.darkClassValues.get(token);
      const mediaVal = parsed.darkMediaValues.get(token);
      if (classVal === undefined) {
        errors.push(
          `${relPath}: ${token} defined in @media (prefers-color-scheme: dark) but missing in :root.dark`,
        );
      } else if (classVal !== mediaVal) {
        errors.push(
          `${relPath}: ${token} drifted between @media (prefers-color-scheme: dark) ("${mediaVal}") and :root.dark ("${classVal}")`,
        );
      }
    }
    for (const token of [...parsed.darkClassValues.keys()].sort()) {
      if (!parsed.lightValues.has(token)) {
        errors.push(`${relPath}: ${token} defined in :root.dark but missing in light :root`);
      }
      if (!parsed.darkMediaValues.has(token)) {
        errors.push(
          `${relPath}: ${token} defined in :root.dark but missing in @media (prefers-color-scheme: dark)`,
        );
      }
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) console.error(`check-design: ${err}`);
  process.exit(1);
}
console.log(
  "check-design: ok (boundaries + backdrop-filter order + light/dark token parity + portal theme sync + theme plugins)",
);
