#!/usr/bin/env node
// @ts-check
// Verifies that every static Tailwind utility class used in browser plugin ESM UI bundles
// (`plugins/*/ui/*.mjs` and `packages/control/src/plugins/*/ui/*.mjs`) exists in compiled
// `packages/ui/dist/assets/theme-*.css`. Tailwind v4 scans `packages/ui` and `packages/design-system`,
// never `plugins/*`, so uncompiled classes silently fail in production unless caught here.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const CONTAINER_AT_RE = /^@(?:media|supports|layer|container|starting-style|scope|document)\b/i;
const KIT_HELPER_DEF_RE = /\bconst\s+(div|span|row|col|mono)\s*=\s*\(/g;

/**
 * Extracts all unescaped CSS class names defined in selector headers of compiled CSS.
 * @param {string} cssText
 * @returns {Set<string>}
 */
export function extractCompiledCssClasses(cssText) {
  /** @type {Set<string>} */
  const classes = new Set();
  const stripped = cssText
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
  /** @type {Array<"at" | "decl">} */
  const stack = [];
  let buf = "";

  /** @param {string} sel */
  const scanSelector = (sel) => {
    const re = /(?:^|[\s,>+~(:&\]}])\.((?:\\(?:[0-9a-fA-F]{1,6}\s?|[\s\S])|[a-zA-Z0-9_-])+)/g;
    for (const m of sel.matchAll(re)) {
      const raw = m[1] ?? "";
      const unescaped = raw
        .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex) =>
          String.fromCodePoint(Number.parseInt(hex, 16)),
        )
        .replace(/\\([\s\S])/g, "$1");
      if (unescaped) classes.add(unescaped);
    }
  };

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === "{") {
      const header = buf.trim();
      const inDecl = stack.length > 0 && stack[stack.length - 1] === "decl";
      if (!inDecl && header.startsWith("@")) {
        stack.push(CONTAINER_AT_RE.test(header) ? "at" : "decl");
      } else if (inDecl && header.startsWith("@")) {
        stack.push("at");
      } else {
        scanSelector(header);
        stack.push("decl");
      }
      buf = "";
    } else if (ch === "}") {
      stack.pop();
      buf = "";
    } else if (ch === ";") {
      buf = "";
    } else {
      buf += ch;
    }
  }
  return classes;
}

/** @param {string} src @param {number} index */
function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Reads a balanced JS expression starting at `start` until one of `stopChars` at depth 0.
 * @param {string} src
 * @param {number} start
 * @param {string} stopChars
 * @returns {{ text: string; end: number }}
 */
function readBalancedExpr(src, start, stopChars) {
  let i = start;
  const n = src.length;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") i += 2;
        else i += 1;
      }
      if (i < n) i += 1;
      continue;
    }
    if (ch === "`") {
      i += 1;
      let tplDepth = 0;
      while (i < n) {
        if (tplDepth === 0) {
          if (src[i] === "\\") {
            i += 2;
            continue;
          }
          if (src[i] === "`") {
            i += 1;
            break;
          }
          if (src[i] === "$" && src[i + 1] === "{") {
            tplDepth = 1;
            i += 2;
            continue;
          }
          i += 1;
        } else {
          if (src[i] === "{") tplDepth += 1;
          else if (src[i] === "}") tplDepth -= 1;
          i += 1;
        }
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      continue;
    }
    if (paren === 0 && brace === 0 && bracket === 0 && ch && stopChars.includes(ch)) break;
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    i += 1;
  }
  return { text: src.slice(start, i), end: i };
}

/**
 * Finds the index of a top-level operator token outside quotes/templates/brackets.
 * @param {string} expr
 * @param {string} op
 * @param {number} [from]
 */
function findTopLevel(expr, op, from = 0) {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = from; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < expr.length && expr[i] !== q) i += expr[i] === "\\" ? 2 : 1;
      continue;
    }
    if (ch === "`") {
      i += 1;
      let d = 0;
      while (i < expr.length) {
        if (d === 0) {
          if (expr[i] === "\\") i += 2;
          else if (expr[i] === "`") break;
          else if (expr[i] === "$" && expr[i + 1] === "{") {
            d = 1;
            i += 2;
          } else i += 1;
        } else {
          if (expr[i] === "{") d += 1;
          else if (expr[i] === "}") d -= 1;
          i += 1;
        }
      }
      continue;
    }
    if (paren === 0 && brace === 0 && bracket === 0) {
      if (expr.startsWith(op, i)) {
        // Avoid matching `?.` or `??` when searching for ternary `?`
        if (op === "?" && (expr[i + 1] === "." || expr[i + 1] === "?")) continue;
        return i;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
  }
  return -1;
}

/**
 * Recursively extracts static CSS class strings from a JS expression (ignoring ternary/&& conditions).
 * @param {string} rawExpr
 * @param {Map<string, string>} constMap
 * @param {string[]} out
 */
function evalClassExpr(rawExpr, constMap, out) {
  let expr = rawExpr.trim();
  while (
    expr.startsWith("(") &&
    expr.endsWith(")") &&
    readBalancedExpr(expr, 1, ")").end === expr.length - 1
  ) {
    expr = expr.slice(1, -1).trim();
  }
  if (!expr) return;

  // Ternary: ignore condition before `?`, evaluate both branches.
  const qIdx = findTopLevel(expr, "?");
  if (qIdx >= 0) {
    let nested = 0;
    let colonIdx = -1;
    for (let i = qIdx + 1; i < expr.length; i += 1) {
      const nextQ = findTopLevel(expr, "?", i);
      const nextC = findTopLevel(expr, ":", i);
      if (nextC < 0) break;
      if (nextQ >= 0 && nextQ < nextC) {
        nested += 1;
        i = nextQ;
        continue;
      }
      if (nested === 0) {
        colonIdx = nextC;
        break;
      }
      nested -= 1;
      i = nextC;
    }
    if (colonIdx > qIdx) {
      evalClassExpr(expr.slice(qIdx + 1, colonIdx), constMap, out);
      evalClassExpr(expr.slice(colonIdx + 1), constMap, out);
      return;
    }
  }

  // Logical AND: `cond && "cls"` -> evaluate RHS only.
  const andIdx = findTopLevel(expr, "&&");
  if (andIdx >= 0) {
    evalClassExpr(expr.slice(andIdx + 2), constMap, out);
    return;
  }

  // String concatenation: `a + b`
  const plusIdx = findTopLevel(expr, "+");
  if (plusIdx >= 0) {
    evalClassExpr(expr.slice(0, plusIdx), constMap, out);
    evalClassExpr(expr.slice(plusIdx + 1), constMap, out);
    return;
  }

  // Quoted string literal
  if (
    (expr.startsWith('"') && expr.endsWith('"')) ||
    (expr.startsWith("'") && expr.endsWith("'"))
  ) {
    const end = readBalancedExpr(expr, 0, "").end;
    if (end === expr.length) {
      out.push(expr.slice(1, -1));
      return;
    }
  }

  // Template literal
  if (expr.startsWith("`") && expr.endsWith("`")) {
    const inner = expr.slice(1, -1);
    let i = 0;
    let cur = "";
    while (i < inner.length) {
      if (inner[i] === "\\" && i + 1 < inner.length) {
        cur += inner[i + 1];
        i += 2;
      } else if (inner[i] === "$" && inner[i + 1] === "{") {
        if (cur.trim()) out.push(cur);
        cur = "";
        const sub = readBalancedExpr(inner, i + 2, "}");
        evalClassExpr(sub.text, constMap, out);
        i = sub.end + 1;
      } else {
        cur += inner[i];
        i += 1;
      }
    }
    if (cur.trim()) out.push(cur);
    return;
  }

  // Identifier referencing a string `const` in the same file
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expr) && constMap.has(expr)) {
    out.push(constMap.get(expr) ?? "");
  }
}

/**
 * Extracts static CSS class tokens and 1-based line numbers from a plugin `.mjs` UI file.
 * @param {string} sourceText
 * @returns {Array<{ token: string; line: number }>}
 */
export function extractStaticClassTokens(sourceText) {
  /** @type {Map<string, string>} */
  const constMap = new Map();
  for (const m of sourceText.matchAll(
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/g,
  )) {
    const name = m[1];
    const val = m[2] ?? m[3] ?? "";
    if (name && val) constMap.set(name, val);
  }

  /** @type {Set<string>} */
  const kitHelpers = new Set();
  for (const m of sourceText.matchAll(KIT_HELPER_DEF_RE)) {
    if (m[1]) kitHelpers.add(m[1]);
  }

  /** @type {Array<{ token: string; line: number }>} */
  const results = [];
  /** @param {string} expr @param {number} offset */
  const collect = (expr, offset) => {
    /** @type {string[]} */
    const strs = [];
    evalClassExpr(expr, constMap, strs);
    const line = lineOf(sourceText, offset);
    for (const s of strs) {
      for (const tok of s.trim().split(/\s+/)) {
        if (tok) results.push({ token: tok, line });
      }
    }
  };

  // 1. All `className: <expr>` object properties
  for (const m of sourceText.matchAll(/\bclassName\s*:\s*/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const { text } = readBalancedExpr(sourceText, start, ",}");
    collect(text, start);
  }

  // 2. Kit element helpers defined in this file (e.g. `div("cls", ...)`, `row("cls", ...)`)
  if (kitHelpers.size > 0) {
    const helperRe = new RegExp(`(?<![.\\w$])(?:${[...kitHelpers].join("|")})\\s*\\(`, "g");
    for (const m of sourceText.matchAll(helperRe)) {
      const idx = m.index ?? 0;
      const before = sourceText.slice(Math.max(0, idx - 16), idx);
      if (/\bfunction\s+$|\bconst\s+$/.test(before)) continue;
      const start = idx + m[0].length;
      const { text } = readBalancedExpr(sourceText, start, ",)");
      // Skip helper definition parameter list like `(className, ...c)`
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text.trim()) && !constMap.has(text.trim())) continue;
      collect(text, start);
    }
  }

  return results;
}

/**
 * Finds all browser plugin UI `.mjs` bundles under `plugins/` and `packages/control/src/plugins/`.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function findPluginUiBundles(repoRoot) {
  /** @type {string[]} */
  const bundles = [];
  for (const base of [join(repoRoot, "plugins"), join(repoRoot, "packages/control/src/plugins")]) {
    if (!existsSync(base)) continue;
    for (const dir of readdirSync(base, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const uiDir = join(base, dir.name, "ui");
      if (!existsSync(uiDir)) continue;
      for (const f of readdirSync(uiDir)) {
        if (f.endsWith(".mjs")) bundles.push(join(uiDir, f));
      }
    }
  }
  return bundles.sort();
}

/**
 * Locates compiled `packages/ui/dist/assets/theme-*.css`.
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function findCompiledThemeCss(repoRoot) {
  const assetsDir = join(repoRoot, "packages/ui/dist/assets");
  if (!existsSync(assetsDir)) return null;
  const hit = readdirSync(assetsDir)
    .filter((f) => /^theme-.*\.css$/.test(f))
    .sort()
    .at(-1);
  return hit ? join(assetsDir, hit) : null;
}

/**
 * Validates that every static Tailwind class in every plugin UI `.mjs` bundle exists in `theme-*.css`.
 * @param {string} repoRoot
 */
export function checkPluginUiCss(repoRoot) {
  const cssPath = findCompiledThemeCss(repoRoot);
  if (!cssPath) {
    return {
      ok: false,
      error:
        "Compiled packages/ui/dist/assets/theme-*.css not found — run `npm run build:ui` first.",
      cssFile: null,
      filesChecked: 0,
      checkedTokenCount: 0,
      missing: [],
    };
  }
  const compiled = extractCompiledCssClasses(readFileSync(cssPath, "utf8"));
  const bundles = findPluginUiBundles(repoRoot);
  /** @type {Array<{ file: string; line: number; token: string }>} */
  const missing = [];
  let checkedTokenCount = 0;

  for (const abs of bundles) {
    const rel = relative(repoRoot, abs).split("\\").join("/");
    const tokens = extractStaticClassTokens(readFileSync(abs, "utf8"));
    checkedTokenCount += tokens.length;
    for (const { token, line } of tokens) {
      if (!compiled.has(token)) missing.push({ file: rel, line, token });
    }
  }

  return {
    ok: missing.length === 0,
    error: null,
    cssFile: relative(repoRoot, cssPath).split("\\").join("/"),
    filesChecked: bundles.length,
    checkedTokenCount,
    missing,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = checkPluginUiCss(process.cwd());
  if (res.error) {
    console.error(`plugin-ui-css: FAIL — ${res.error}`);
    process.exit(1);
  }
  if (!res.ok) {
    console.error(
      `plugin-ui-css: FAIL — ${res.missing.length} uncompiled CSS class reference(s) missing from ${res.cssFile}:`,
    );
    for (const m of res.missing) {
      console.error(`  ${m.file}:${m.line}  "${m.token}"`);
    }
    process.exit(1);
  }
  console.log(
    `plugin-ui-css: ok (${res.filesChecked} bundle(s), ${res.checkedTokenCount} class refs checked against ${res.cssFile})`,
  );
}
