#!/usr/bin/env node
// @ts-check
// Ratchet-free architectural boundary guardrails for Thermite v1.
// Enforces crisp, binary v1 invariants (zero line-count or --lower ratchets; Red Line #8):
// 1. Sans-I/O Core (`packages/core/src/**`): zod-only, zero node:*, zero clock/RNG/timers/env/fetch.
// 2. Package & Plugin Dependency Hygiene (`packages/*/src/**`, `plugins/*/src/**`):
//    - Every bare package import must be declared in that package's package.json.
//    - Zero cross-package relative path escapes (Portal docs load via `virtual:thermite-portal-docs` in `docs-catalog.ts`).
// 3. Single Action Surface / REST Allowlist (`packages/control/src/door/rest.ts`):
//    - Every non-Door route mounted in `handleRest` must be listed in `REST_NON_ACTION_ALLOWLIST`,
//      no allowlist entry may be stale, and none may shadow a `CORE_ACTIONS` route.
// 4. Plugin Endpoint Auth (`packages/*/src/**`, `plugins/*/src/**`):
//    - Every production `route(...)` and `socket(...)` registration must declare explicit `auth`.
// 5. Locked v1 Magnesium Design System Guardrails (`packages/ui/src/**`,
//    `packages/control/src/plugins/*/ui/*.mjs`, `plugins/*/ui/*.mjs`):
//    - Zero direct `radix-ui` / `@radix-ui/*` / `class-variance-authority` imports.
//    - Zero raw Tailwind palette colors (`bg-red-500`, etc.) or arbitrary color brackets (`bg-[#...]`).
//    - Zero raw `<input type="checkbox">` or `<select>` controls (use `@iammrduncan/magnesium`).
//    - Zero colored left-border classes (`border-l-*` / `border-s-*` semantic tones; left borders are reserved for selected items).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const REPO_ROOT = process.cwd();
const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const DOCS_CATALOG_REL = "packages/ui/src/portal/docs-catalog.ts";
const VIRTUAL_PORTAL_DOCS_SPEC = "virtual:thermite-portal-docs";
const JUPYTER_UI_DIST_REL = "packages/control/src/plugins/notebooks/jupyter-ui/dist";

/** @type {string[]} */
const errors = [];

/**
 * Recursively collects source files matching `CODE_EXT` under `dir`.
 * @param {string} dir
 * @returns {string[]}
 */
function walkCode(dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { recursive: true })) {
    const rel = String(entry).split("\\").join("/");
    if (!CODE_EXT.test(rel)) continue;
    const full = join(dir, rel);
    const repoRel = relative(REPO_ROOT, full).split("\\").join("/");
    if (repoRel === JUPYTER_UI_DIST_REL || repoRel.startsWith(`${JUPYTER_UI_DIST_REL}/`)) continue;
    out.push(full);
  }
  return out.sort();
}

/**
 * Converts a 0-based string offset into a 1-based line number.
 * @param {string} text
 * @param {number} index
 * @returns {number}
 */
function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Blanks comments (and optionally string/template literals) while preserving newlines so line
 * numbers and offsets stay exact.
 * @param {string} src
 * @param {{ blankStrings?: boolean }} [opts]
 * @returns {string}
 */
function maskSource(src, opts = {}) {
  const blankStrings = opts.blankStrings === true;
  /** @type {string[]} */
  const out = [];
  let i = 0;
  const n = src.length;
  /** @param {number} start @param {number} end */
  const pushBlank = (start, end) => {
    for (let k = start; k < end; k += 1) out.push(src[k] === "\n" ? "\n" : " ");
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    // Line comment
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      pushBlank(start, i);
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      pushBlank(start, i);
      continue;
    }
    // Single or double quoted string (JS/TS quoted strings never span unescaped newlines; stopping
    // at `\n` also prevents a single quote inside a regex literal like `/[^"]/` from leaking across lines).
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n && src[i] !== quote && src[i] !== "\n") {
        if (src[i] === "\\") i += 2;
        else i += 1;
      }
      if (i < n && src[i] === quote) i += 1;
      if (blankStrings) {
        out.push(quote);
        pushBlank(start + 1, Math.max(start + 1, i - 1));
        if (i - 1 > start && src[i - 1] === quote) out.push(quote);
      } else {
        out.push(src.slice(start, i));
      }
      continue;
    }
    // Template literal (preserve `${ ... }` expressions when blanking strings)
    if (ch === "`") {
      const start = i;
      out.push(blankStrings ? "`" : "`");
      i += 1;
      let braceDepth = 0;
      while (i < n) {
        if (braceDepth === 0) {
          if (src[i] === "\\") {
            out.push(blankStrings ? "  " : src.slice(i, i + 2));
            i += 2;
            continue;
          }
          if (src[i] === "`") {
            out.push("`");
            i += 1;
            break;
          }
          if (src[i] === "$" && src[i + 1] === "{") {
            out.push("${");
            braceDepth = 1;
            i += 2;
            continue;
          }
          out.push(blankStrings ? (src[i] === "\n" ? "\n" : " ") : (src[i] ?? ""));
          i += 1;
        } else {
          if (src[i] === "{") braceDepth += 1;
          else if (src[i] === "}") braceDepth -= 1;
          out.push(src[i] ?? "");
          i += 1;
        }
      }
      if (i === start) i += 1;
      continue;
    }
    out.push(ch ?? "");
    i += 1;
  }
  return out.join("");
}

/**
 * Extracts static `import`/`export ... from` and dynamic `import("...")` specifiers from a TS/JS
 * file. Comment-stripped first; ignores regex/string-embedded text.
 * @param {string} src
 * @returns {Array<{ spec: string; isTypeOnly: boolean; isDynamic: boolean; line: number }>}
 */
function extractImports(src) {
  const noComments = maskSource(src, { blankStrings: false });
  const blanked = maskSource(src, { blankStrings: true });
  /** @type {Array<{ spec: string; isTypeOnly: boolean; isDynamic: boolean; line: number }>} */
  const found = [];

  // 1. Static `import ... from "spec"`, `export ... from "spec"`, and side-effect `import "spec"`.
  //    Linear scan anchored to line-start keywords (zero regex backtracking).
  const headRe = /^[ \t]*(import|export)\b/gm;
  for (const m of noComments.matchAll(headRe)) {
    const idx = m.index ?? 0;
    const kw = m[1] ?? "";
    const kwStart = idx + (m[0]?.indexOf(kw) ?? 0);
    // Verify the keyword is real code (not inside a multi-line string/template literal).
    if (!blanked.slice(kwStart, kwStart + kw.length).startsWith(kw)) continue;

    // Slice to the end of the statement (`;`) or at most 2,000 chars.
    const semiIdx = noComments.indexOf(";", kwStart);
    const endIdx =
      semiIdx >= 0 && semiIdx - kwStart <= 2000
        ? semiIdx
        : Math.min(noComments.length, kwStart + 2000);
    const stmt = noComments.slice(kwStart, endIdx);

    if (kw === "import") {
      // Side-effect import: `import "spec"`
      const side = stmt.match(/^import\s+["']([^"'\n]+)["']/);
      if (side?.[1]) {
        found.push({
          spec: side[1],
          isTypeOnly: false,
          isDynamic: false,
          line: lineOf(src, kwStart),
        });
        continue;
      }
      // Standard import: `import [type] <clause> from "spec"`
      const std = stmt.match(/^import\s+(type\b\s*)?([\s\S]*?)\s+from\s+["']([^"'\n]+)["']/);
      if (!std?.[3]) continue;
      const isTypeKeyword = Boolean(std[1]);
      const clause = (std[2] ?? "").trim();
      let allNamedType = false;
      if (!isTypeKeyword && clause.startsWith("{") && clause.endsWith("}")) {
        const items = clause
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        allNamedType = items.length > 0 && items.every((item) => /^type\s+/.test(item));
      }
      found.push({
        spec: std[3],
        isTypeOnly: isTypeKeyword || allNamedType,
        isDynamic: false,
        line: lineOf(src, kwStart),
      });
    } else {
      // Re-export only: `export [type] { ... } from "spec"` or `export [type] * [as X] from "spec"`
      const afterKw = stmt.slice(6).trimStart();
      const isTypeKeyword = /^type\b/.test(afterKw);
      const rest = isTypeKeyword ? afterKw.slice(4).trimStart() : afterKw;
      if (!rest.startsWith("{") && !rest.startsWith("*")) continue;
      const reexp = rest.match(
        /^(\{[\s\S]*?\}|\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)\s+from\s+["']([^"'\n]+)["']/,
      );
      if (!reexp?.[2]) continue;
      const clause = (reexp[1] ?? "").trim();
      let allNamedType = false;
      if (!isTypeKeyword && clause.startsWith("{") && clause.endsWith("}")) {
        const items = clause
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        allNamedType = items.length > 0 && items.every((item) => /^type\s+/.test(item));
      }
      found.push({
        spec: reexp[2],
        isTypeOnly: isTypeKeyword || allNamedType,
        isDynamic: false,
        line: lineOf(src, kwStart),
      });
    }
  }

  // 2. Dynamic `import("spec")` outside comments and strings.
  const dynRe = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const m of noComments.matchAll(dynRe)) {
    const idx = m.index ?? 0;
    // Check that the `import` keyword itself is real code (not inside a blanked string).
    if (!blanked.slice(idx, idx + 6).startsWith("import")) continue;
    const spec = m[1] ?? "";
    if (!spec) continue;
    found.push({
      spec,
      isTypeOnly: false,
      isDynamic: true,
      line: lineOf(src, idx),
    });
  }

  return found;
}

/**
 * Extracts the bare npm package name from an import specifier (e.g. `@scope/pkg/sub` -> `@scope/pkg`).
 * @param {string} spec
 * @returns {string}
 */
function barePackageName(spec) {
  const clean = spec.split("?")[0] ?? spec;
  if (clean.startsWith("@")) {
    const parts = clean.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split("/")[0] ?? clean;
}

/**
 * Splits a parenthesized argument list starting at `openParenIdx` (pointing to `(`) into
 * top-level comma-separated argument slices.
 * @param {string} src
 * @param {number} openParenIdx
 * @returns {{ args: string[]; endIdx: number } | null}
 */
function parseCallArgs(src, openParenIdx) {
  if (src[openParenIdx] !== "(") return null;
  /** @type {string[]} */
  const args = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let argStart = openParenIdx + 1;
  const n = src.length;

  for (let i = openParenIdx; i < n; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    // Skip comments
    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    // Skip strings (bounded by newline to avoid regex-embedded quote drift)
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < n && src[i] !== q && src[i] !== "\n") {
        if (src[i] === "\\") i += 2;
        else i += 1;
      }
      continue;
    }
    if (ch === "`") {
      i += 1;
      let tmplDepth = 0;
      while (i < n) {
        if (tmplDepth === 0) {
          if (src[i] === "\\") {
            i += 2;
            continue;
          }
          if (src[i] === "`") break;
          if (src[i] === "$" && src[i + 1] === "{") {
            tmplDepth = 1;
            i += 2;
            continue;
          }
        } else if (src[i] === "{") {
          tmplDepth += 1;
        } else if (src[i] === "}") {
          tmplDepth -= 1;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "(") depthParen += 1;
    else if (ch === ")") {
      depthParen -= 1;
      if (depthParen === 0) {
        const tail = src.slice(argStart, i).trim();
        if (tail.length > 0 || args.length > 0) {
          if (tail.length > 0) args.push(tail);
        }
        return { args, endIdx: i };
      }
    } else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace -= 1;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket -= 1;
    else if (ch === "," && depthParen === 1 && depthBrace === 0 && depthBracket === 0) {
      args.push(src.slice(argStart, i).trim());
      argStart = i + 1;
    }
  }
  return null;
}

// =============================================================================
// 1. Sans-I/O Core (`packages/core/src/**`)
// =============================================================================
function checkSansIoCore() {
  const coreSrc = resolve(REPO_ROOT, "packages/core/src");
  if (!existsSync(coreSrc)) {
    errors.push("sans-io: packages/core/src/ does not exist");
    return;
  }

  /** @type {Array<{ label: string; re: RegExp; skipFiles?: Set<string> }>} */
  const forbiddenRuntime = [
    { label: "Date.now()", re: /\bDate\.now\b/g },
    { label: "new Date()", re: /\bnew\s+Date\b/g },
    { label: "performance.now()", re: /\bperformance\.now\b/g },
    { label: "Math.random()", re: /\bMath\.random\b/g },
    { label: "crypto.*", re: /\bcrypto\.(?:randomUUID|getRandomValues|subtle)\b/g },
    { label: "process.env", re: /\bprocess\.env\b/g },
    { label: "setTimeout", re: /\bsetTimeout\b/g },
    { label: "setInterval", re: /\bsetInterval\b/g },
    { label: "setImmediate", re: /\bsetImmediate\b/g },
    { label: "import()", re: /\bimport\s*\(/g },
    {
      label: "fetch",
      re: /\bfetch\b/g,
      // `client.ts` is the explicitly browser-safe injectable fetch adapter (`options.fetch ?? globalThis.fetch`).
      skipFiles: new Set(["packages/core/src/client.ts"]),
    },
  ];

  for (const file of walkCode(coreSrc)) {
    const rel = relative(REPO_ROOT, file).split("\\").join("/");
    const src = readFileSync(file, "utf8");
    const imports = extractImports(src);

    for (const imp of imports) {
      // Dynamic `import(...)` (both string-literal and expression forms) is rejected in `forbiddenRuntime`.
      if (imp.isDynamic) continue;
      if (imp.spec.startsWith("node:")) {
        errors.push(
          `sans-io: ${rel}:${imp.line}: Node built-in "${imp.spec}" is forbidden in core`,
        );
        continue;
      }
      if (!imp.spec.startsWith(".")) {
        const pkg = barePackageName(imp.spec);
        if (pkg !== "zod") {
          errors.push(
            `sans-io: ${rel}:${imp.line}: external import "${imp.spec}" is forbidden in core (only "zod" is allowed)`,
          );
        }
      }
    }

    const codeOnly = maskSource(src, { blankStrings: true });
    for (const rule of forbiddenRuntime) {
      if (rule.skipFiles?.has(rel)) continue;
      for (const m of codeOnly.matchAll(rule.re)) {
        const line = lineOf(src, m.index ?? 0);
        errors.push(
          `sans-io: ${rel}:${line}: impure runtime call "${rule.label}" is forbidden in core`,
        );
      }
    }
  }
}

// =============================================================================
// 2. Package & Plugin Dependency Hygiene + Cross-Package Relative Escapes
// =============================================================================
function checkDependencyHygiene() {
  for (const group of ["packages", "plugins"]) {
    const groupDir = resolve(REPO_ROOT, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const pkgDir = join(groupDir, entry.name);
      const srcDir = join(pkgDir, "src");
      const pkgJsonPath = join(pkgDir, "package.json");
      if (!existsSync(srcDir) || !existsSync(pkgJsonPath)) continue;

      /** @type {{ name?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; devDependencies?: Record<string, string> }} */
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const selfName = pkg.name ?? "";
      const runtimeDeps = new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}),
        ...Object.keys(pkg.optionalDependencies ?? {}),
      ]);
      const typeDeps = new Set([...runtimeDeps, ...Object.keys(pkg.devDependencies ?? {})]);

      for (const file of walkCode(srcDir)) {
        const rel = relative(REPO_ROOT, file).split("\\").join("/");
        const src = readFileSync(file, "utf8");
        for (const imp of extractImports(src)) {
          if (imp.spec.startsWith("node:") || imp.spec.startsWith("/")) continue;
          if (imp.spec.startsWith(".")) {
            const cleanSpec = imp.spec.split("?")[0] ?? imp.spec;
            const target = resolve(dirname(file), cleanSpec);
            const escapes = target !== pkgDir && !target.startsWith(`${pkgDir}${sep}`);
            if (escapes) {
              errors.push(
                `deps: ${rel}:${imp.line}: relative import "${imp.spec}" escapes ${group}/${entry.name}`,
              );
            }
            continue;
          }
          if (rel === DOCS_CATALOG_REL && imp.spec === VIRTUAL_PORTAL_DOCS_SPEC) continue;
          const depName = barePackageName(imp.spec);
          if (depName === selfName) continue;
          const allowed = imp.isTypeOnly ? typeDeps.has(depName) : runtimeDeps.has(depName);
          if (!allowed) {
            const kind = imp.isTypeOnly ? "type-only" : "runtime";
            errors.push(
              `deps: ${rel}:${imp.line}: undeclared ${kind} import "${depName}" (from "${imp.spec}") not in ${group}/${entry.name}/package.json`,
            );
          }
        }
      }
    }
  }
}

// =============================================================================
// 3. Single Action Surface / REST Allowlist (`packages/control/src/door/rest.ts`)
// =============================================================================
function checkRestAllowlist() {
  const restPath = resolve(REPO_ROOT, "packages/control/src/door/rest.ts");
  const actionsPath = resolve(REPO_ROOT, "packages/core/src/api/actions.ts");
  if (!existsSync(restPath)) {
    errors.push("rest-allowlist: packages/control/src/door/rest.ts is missing");
    return;
  }

  const restSrc = readFileSync(restPath, "utf8");
  const restClean = maskSource(restSrc, { blankStrings: false });

  // 3a. Parse REST_NON_ACTION_ALLOWLIST entries
  const listMatch = restClean.match(
    /export\s+const\s+REST_NON_ACTION_ALLOWLIST\b[^=]*=\s*\[([\s\S]*?)\]\s*as\s+const\s*;/,
  );
  if (!listMatch) {
    errors.push(
      "rest-allowlist: REST_NON_ACTION_ALLOWLIST export not found in packages/control/src/door/rest.ts",
    );
    return;
  }

  /** @type {Set<string>} */
  const allowlist = new Set();
  const entryRe = /\{\s*method:\s*"([^"]+)"\s*,\s*path:\s*"([^"]+)"\s*,\s*bucket:\s*"([^"]+)"/g;
  for (const m of (listMatch[1] ?? "").matchAll(entryRe)) {
    const key = `${m[1]} ${m[2]}`;
    if (allowlist.has(key)) {
      errors.push(`rest-allowlist: duplicate entry "${key}" in REST_NON_ACTION_ALLOWLIST`);
    }
    allowlist.add(key);
  }
  if (allowlist.size === 0) {
    errors.push("rest-allowlist: REST_NON_ACTION_ALLOWLIST parsed 0 entries");
    return;
  }

  // 3b. Extract all non-Door routes mounted inside `handleRest`
  const handlerIdx = restClean.indexOf("async function handleRest");
  if (handlerIdx === -1) {
    errors.push(
      "rest-allowlist: handleRest function not found in packages/control/src/door/rest.ts",
    );
    return;
  }
  const handlerSrc = restClean.slice(handlerIdx);
  /** @type {Map<string, number>} */
  const mounted = new Map();
  /** @param {string} routeKey @param {number} offset */
  const recordMounted = (routeKey, offset) => {
    if (!mounted.has(routeKey)) mounted.set(routeKey, lineOf(restSrc, handlerIdx + offset));
  };

  // Exact `key === "METHOD /path"` matches
  for (const m of handlerSrc.matchAll(
    /\bkey\s*===\s*"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^"]*)"/g,
  )) {
    recordMounted(`${m[1]} ${m[2]}`, m.index ?? 0);
  }

  // Parameterized `method === "METHOD" ? matchPath("/path", p)` or `method === "METHOD" && matchPath(...)`
  /** @type {Set<number>} */
  const matchedPathOffsets = new Set();
  for (const m of handlerSrc.matchAll(
    /\bmethod\s*===\s*"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)"\s*(?:\?|&&)\s*matchPath\(\s*"(\/[^"]+)"\s*,\s*p\s*\)/g,
  )) {
    recordMounted(`${m[1]} ${m[2]}`, m.index ?? 0);
    const mpIdx = (m.index ?? 0) + (m[0]?.indexOf("matchPath(") ?? 0);
    matchedPathOffsets.add(mpIdx);
  }
  // Catch any standalone `matchPath("/literal", p)` that did not specify `method ===`
  for (const m of handlerSrc.matchAll(/\bmatchPath\(\s*"(\/[^"]+)"\s*,\s*p\s*\)/g)) {
    if (matchedPathOffsets.has(m.index ?? 0)) continue;
    recordMounted(`* ${m[1]}`, m.index ?? 0);
  }

  // Catch direct `p === "/..."` checks
  for (const m of handlerSrc.matchAll(
    /(?:method\s*===\s*"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)"\s*&&\s*)?\bp\s*===\s*"(\/[^"]*)"/g,
  )) {
    recordMounted(`${m[1] ?? "*"} ${m[2]}`, m.index ?? 0);
  }

  // SPA deep-link route matcher `isSpaRoute(p)`
  const spaMatch = handlerSrc.match(/\bmethod\s*===\s*"GET"\s*&&\s*isSpaRoute\(\s*p\s*\)/);
  if (spaMatch) {
    recordMounted("GET /:spaRoute", spaMatch.index ?? 0);
  }

  // Prefix `p.startsWith("/...")` route branches (skip `.slice(p.startsWith(...) ? ...)` calls)
  for (const m of handlerSrc.matchAll(/\bp\.startsWith\(\s*"(\/[^"]+)"\s*\)/g)) {
    const idx = m.index ?? 0;
    const prefixBefore = handlerSrc.slice(Math.max(0, idx - 80), idx);
    if (/\.slice\(\s*$/.test(prefixBefore)) continue;
    const rawPrefix = m[1] ?? "";
    const wildcard = `${rawPrefix}*`;
    const methodHit = prefixBefore.match(
      /method\s*===\s*"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)"(?![^;]*\})/,
    );
    const method = methodHit ? methodHit[1] : "*";
    recordMounted(`${method} ${wildcard}`, idx);
  }

  for (const [routeKey, line] of mounted.entries()) {
    if (!allowlist.has(routeKey)) {
      errors.push(
        `rest-allowlist: packages/control/src/door/rest.ts:${line}: mounted route "${routeKey}" is outside CORE_ACTIONS and not in REST_NON_ACTION_ALLOWLIST`,
      );
    }
  }
  for (const allowedKey of allowlist) {
    if (!mounted.has(allowedKey)) {
      errors.push(
        `rest-allowlist: REST_NON_ACTION_ALLOWLIST entry "${allowedKey}" has no matching route branch in handleRest`,
      );
    }
  }

  // 3c. Verify REST_NON_ACTION_ALLOWLIST does not shadow any CORE_ACTIONS route
  if (existsSync(actionsPath)) {
    const actSrc = maskSource(readFileSync(actionsPath, "utf8"), { blankStrings: false });
    /** @type {Map<string, string>} */
    const pathConsts = new Map();
    for (const m of actSrc.matchAll(/const\s+([A-Z_]+)\s*=\s*"(\/[^"]+)"\s*as\s+const/g)) {
      pathConsts.set(m[1] ?? "", m[2] ?? "");
    }
    const arrayIdx = actSrc.indexOf("export const CORE_ACTIONS");
    const coreBlock = arrayIdx >= 0 ? actSrc.slice(arrayIdx) : actSrc;
    for (const m of coreBlock.matchAll(
      /["`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+([^|`"]+)\|/g,
    )) {
      const method = m[1] ?? "";
      const rawPath = (m[2] ?? "").replace(/\$\{([A-Z_]+)\}/g, (_, k) => pathConsts.get(k) ?? "");
      const routeKey = `${method} /v1${rawPath}`;
      if (allowlist.has(routeKey)) {
        errors.push(
          `rest-allowlist: "${routeKey}" in REST_NON_ACTION_ALLOWLIST shadows a CORE_ACTIONS route`,
        );
      }
    }
  }
}

// =============================================================================
// 4. Plugin Endpoint Auth Declarations (`packages/*/src/**`, `plugins/*/src/**`)
// =============================================================================
function checkPluginEndpointAuth() {
  const skipFiles = new Set([
    "packages/core/src/plugin/types.ts",
    "packages/core/src/plugin/host.ts",
  ]);
  const httpMethodLit = /^["'`](?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["'`]$/i;
  const pathLit = /^["'`]\/[^"'`]*["'`]$/;

  for (const group of ["packages", "plugins"]) {
    const groupDir = resolve(REPO_ROOT, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const srcDir = join(groupDir, entry.name, "src");
      for (const file of walkCode(srcDir)) {
        const rel = relative(REPO_ROOT, file).split("\\").join("/");
        if (skipFiles.has(rel)) continue;
        const src = readFileSync(file, "utf8");
        const clean = maskSource(src, { blankStrings: false });

        for (const m of clean.matchAll(/\b[A-Za-z_$][\w$]*\.(route|socket)\s*\(/g)) {
          const kind = m[1] ?? "route";
          const callStart = m.index ?? 0;
          const openParen = callStart + (m[0]?.length ?? 1) - 1;
          const parsed = parseCallArgs(clean, openParen);
          if (!parsed) continue;

          const firstArg = parsed.args[0]?.trim() ?? "";
          const secondArg = parsed.args[1]?.trim() ?? "";
          if (kind === "route" && !httpMethodLit.test(firstArg) && !pathLit.test(secondArg)) {
            continue;
          }
          if (kind === "socket" && !pathLit.test(firstArg)) continue;

          const line = lineOf(src, callStart);
          const optsIdx = kind === "route" ? 3 : 2;
          const optsArg = parsed.args[optsIdx]?.trim();
          if (!optsArg) {
            errors.push(
              `plugin-auth: ${rel}:${line}: ${kind}() must pass an explicit options object with \`auth\``,
            );
            continue;
          }
          // If an object literal is passed, verify it explicitly sets `auth` to a non-undefined value.
          if (optsArg.startsWith("{")) {
            const hasAuth = /(?:^|[{,\s])auth\s*(?::\s*(?!undefined\b)\S|[},])/.test(optsArg);
            if (!hasAuth) {
              errors.push(
                `plugin-auth: ${rel}:${line}: ${kind}() options must declare an explicit \`auth\` policy`,
              );
            }
          }
        }
      }
    }
  }
}

// =============================================================================
// 5. Locked v1 Magnesium Design System Guardrails
//    (`packages/ui/src/**`, `packages/control/src/plugins/*/ui/*.mjs`, `plugins/*/ui/*.mjs`)
// =============================================================================
/**
 * Collects plugin browser UI bundles (`packages/control/src/plugins/<name>/ui/*.mjs`
 * and `plugins/<name>/ui/*.mjs`), excluding vendored `jupyter-ui/dist`.
 * @returns {string[]}
 */
function collectPluginUiBundles() {
  /** @type {string[]} */
  const out = [];
  const roots = [resolve(REPO_ROOT, "packages/control/src/plugins"), resolve(REPO_ROOT, "plugins")];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const uiDir = join(root, entry.name, "ui");
      if (!existsSync(uiDir)) continue;
      for (const file of walkCode(uiDir)) {
        if (file.endsWith(".mjs")) out.push(file);
      }
    }
  }
  return out.sort();
}

function checkUiDesignSystemGuardrails() {
  const uiSrc = resolve(REPO_ROOT, "packages/ui/src");
  if (!existsSync(uiSrc)) {
    errors.push("ui-magnesium: packages/ui/src/ does not exist");
    return;
  }

  const forbiddenImports = new Set(["radix-ui", "class-variance-authority"]);
  const rawPaletteRe =
    /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|accent|caret|divide|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950)\b/g;
  const arbitraryColorRe =
    /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|accent|caret|divide|shadow)-\[(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab)\([^\]]+\))\]/gi;
  const rawCheckboxRe = /<input\b[^>]*\btype\s*=\s*["']checkbox["']/g;
  const rawSelectRe = /<select\b/g;
  const hyperscriptSelectRe = /\b(?:h|createElement)\s*\(\s*["']select["']/g;
  const coloredLeftBorderRe =
    /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent|idle|input|edge)(?:-[a-z]+)?(?:\/\d+)?\b/g;

  const files = [...walkCode(uiSrc), ...collectPluginUiBundles()];
  for (const file of files) {
    const rel = relative(REPO_ROOT, file).split("\\").join("/");
    const src = readFileSync(file, "utf8");
    const noComments = maskSource(src, { blankStrings: false });

    for (const imp of extractImports(src)) {
      if (imp.spec.startsWith(".") || imp.spec.startsWith("node:")) continue;
      const pkg = barePackageName(imp.spec);
      if (forbiddenImports.has(pkg) || pkg.startsWith("@radix-ui/")) {
        errors.push(
          `ui-magnesium: ${rel}:${imp.line}: direct import "${imp.spec}" is forbidden in UI bundles (import primitives/parts from "@iammrduncan/magnesium")`,
        );
      }
    }

    for (const m of noComments.matchAll(rawPaletteRe)) {
      errors.push(
        `ui-magnesium: ${rel}:${lineOf(src, m.index ?? 0)}: raw Tailwind palette color "${m[0]}" is forbidden (use semantic Magnesium tokens)`,
      );
    }
    for (const m of noComments.matchAll(arbitraryColorRe)) {
      errors.push(
        `ui-magnesium: ${rel}:${lineOf(src, m.index ?? 0)}: arbitrary color class "${m[0]}" is forbidden (use semantic Magnesium tokens)`,
      );
    }
    for (const m of noComments.matchAll(rawCheckboxRe)) {
      errors.push(
        `ui-magnesium: ${rel}:${lineOf(src, m.index ?? 0)}: raw <input type="checkbox"> is forbidden (use Magnesium Checkbox primitive)`,
      );
    }
    for (const m of noComments.matchAll(rawSelectRe)) {
      errors.push(
        `ui-magnesium: ${rel}:${lineOf(src, m.index ?? 0)}: raw <select> is forbidden (use Magnesium Select primitive)`,
      );
    }
    for (const m of noComments.matchAll(hyperscriptSelectRe)) {
      errors.push(
        `ui-magnesium: ${rel}:${lineOf(src, m.index ?? 0)}: raw select element (${m[0]}) is forbidden (use Magnesium Select primitive)`,
      );
    }
    for (const m of noComments.matchAll(coloredLeftBorderRe)) {
      errors.push(
        `ui-magnesium: ${rel}:${lineOf(src, m.index ?? 0)}: colored left-border class "${m[0]}" is forbidden (left borders are reserved for selected items)`,
      );
    }
  }
}

checkSansIoCore();
checkDependencyHygiene();
checkRestAllowlist();
checkPluginEndpointAuth();
checkUiDesignSystemGuardrails();

if (errors.length > 0) {
  for (const err of errors) console.error(`check-boundaries: ${err}`);
  console.error(
    `check-boundaries: failed (${errors.length} violation${errors.length === 1 ? "" : "s"})`,
  );
  process.exit(1);
}
console.log(
  "check-boundaries: ok (sans-io core + package/plugin deps + REST allowlist + plugin auth + ui magnesium)",
);
