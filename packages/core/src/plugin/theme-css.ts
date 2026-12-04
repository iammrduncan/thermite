import { ThermiteError } from "../errors.ts";
import { PLUGIN_NAME_RE } from "./manifest.ts";

// FIPS 180-4 SHA-256 (pure JS so packages/core/src/plugin keeps zero node:* imports).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(text: string): string {
  const bytes = utf8.encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export const MAX_THEME_CSS_BYTES = 64 * 1024;

export type SanitizedThemeCss = Readonly<{
  css: string;
  hash: string;
}>;

const CUSTOM_PROP_RE = /^--[a-zA-Z0-9_-]+$/;
const STROKE_WIDTH_RE = /^(?:\d+(?:\.\d+)?(?:px|rem|em)?|var\(\s*--[a-zA-Z0-9_-]+\s*\))$/i;
const MEDIA_SCHEME_RE = /^@media\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)$/i;
const ALLOWED_COLOR_SCHEMES = new Set(["light", "dark", "light dark"]);

const FORBIDDEN_VALUE_SUBSTRINGS = [
  "url(",
  "image-set(",
  "src(",
  "cross-fade(",
  "element(",
  "expression(",
  "@import",
  "javascript:",
  "vbscript:",
  "data:",
  "http://",
  "https://",
  "//",
  "behavior",
  "-moz-binding",
  "</style",
  "<!--",
] as const;

const FORBIDDEN_FUNC_RE = /\b(?:url|image-set|src|cross-fade|element|expression)\s*\(/i;

const utf8 = new TextEncoder();

function fail(message: string): never {
  throw new ThermiteError("VALIDATION_ERROR", message);
}

function assertNoControlChars(text: string, context: string): void {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      fail(
        `Theme CSS contains disallowed control character (0x${code.toString(16)}) in ${context}.`,
      );
    }
  }
}

function isHexDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

/**
 * Decodes CSS Syntax Level 3 backslash escapes (§4.3.7) so obfuscated tokens like `\75\72\6c(`
 * are resolved before allowlist/blocklist inspection.
 */
function decodeCssEscapes(input: string): string {
  if (!input.includes("\\")) return input;
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i] ?? "";
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= input.length) {
      fail("Theme CSS contains a trailing backslash escape.");
    }
    const next = input[i + 1] ?? "";
    if (next === "\n" || next === "\r" || next === "\f") {
      fail("Theme CSS contains an invalid escaped newline.");
    }
    if (isHexDigit(next)) {
      let end = i + 1;
      while (end < input.length && end < i + 7 && isHexDigit(input[end] ?? "")) {
        end += 1;
      }
      const cp = Number.parseInt(input.slice(i + 1, end), 16);
      if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        fail("Theme CSS contains an invalid Unicode escape.");
      }
      if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f) {
        fail(`Theme CSS contains disallowed escaped control character (0x${cp.toString(16)}).`);
      }
      out += String.fromCodePoint(cp);
      i = end;
      if (i < input.length) {
        const ws = input[i];
        if (ws === "\r" && input[i + 1] === "\n") i += 2;
        else if (ws === " " || ws === "\t" || ws === "\n" || ws === "\r" || ws === "\f") i += 1;
      }
      continue;
    }
    out += next;
    i += 2;
  }
  return out;
}

/**
 * Strips CSS block comments outside string literals, rejecting unclosed comments or strings.
 * Comments are collapsed to empty string so comment-split tokens reassemble before checking.
 */
function stripCssComments(raw: string): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (quote !== null) {
      if (ch === "\\") {
        if (i + 1 >= raw.length) fail("Theme CSS contains an unclosed string escape.");
        out += ch + (raw[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        fail("Theme CSS contains an unclosed string literal.");
      }
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const close = raw.indexOf("*/", i + 2);
      if (close === -1) fail("Theme CSS contains an unclosed comment.");
      i = close + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  if (quote !== null) fail("Theme CSS contains an unclosed string literal.");
  return out;
}

function assertSafeValue(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (!trimmed) fail("Theme CSS declaration has an empty value.");

  const decoded = decodeCssEscapes(trimmed);
  assertNoControlChars(decoded, "declaration value");

  const lower = decoded.toLowerCase();
  for (const forbidden of FORBIDDEN_VALUE_SUBSTRINGS) {
    if (lower.includes(forbidden)) {
      fail(`Theme CSS value contains disallowed token "${forbidden}".`);
    }
  }
  if (FORBIDDEN_FUNC_RE.test(decoded)) {
    fail("Theme CSS value contains a disallowed function call.");
  }

  // Verify balanced parentheses/quotes and forbid stray braces or backslashes.
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] ?? "";
    if (quote !== null) {
      if (ch === "\\") fail("Theme CSS values may not contain backslash escapes.");
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") fail("Theme CSS values may not contain backslash escapes.");
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) fail("Theme CSS value has an unmatched closing parenthesis.");
    } else if (ch === "{" || ch === "}") {
      fail("Theme CSS value contains disallowed brace characters.");
    }
  }
  if (quote !== null) fail("Theme CSS value contains an unclosed string.");
  if (parenDepth !== 0) fail("Theme CSS value has an unclosed parenthesis.");

  return trimmed.replace(/\s+/g, " ");
}

function allowedRootSelectors(pluginName: string): ReadonlySet<string> {
  const scoped = `:root[data-theme="${pluginName}"]`;
  return new Set([
    ":root",
    "html",
    ":root.light",
    ":root.dark",
    "html.light",
    "html.dark",
    scoped,
    `${scoped}.light`,
    `${scoped}.dark`,
  ]);
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
    } else if (ch === sep && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function canonicalizeSelector(raw: string, pluginName: string): string {
  const decoded = decodeCssEscapes(raw).trim();
  const singleQuoted = `:root[data-theme='${pluginName}']`;
  const doubleQuoted = `:root[data-theme="${pluginName}"]`;
  if (decoded === singleQuoted) return doubleQuoted;
  if (decoded === `${singleQuoted}.light`) return `${doubleQuoted}.light`;
  if (decoded === `${singleQuoted}.dark`) return `${doubleQuoted}.dark`;
  return decoded;
}

type ParsedRule = Readonly<{
  selectors: readonly string[];
  declarations: readonly string[];
}>;

function parseDeclarations(body: string, lucideOnly: boolean): string[] {
  const decls: string[] = [];
  for (const segment of splitTopLevel(body, ";")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    let colonIdx = -1;
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i] ?? "";
      if (quote !== null) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ":") {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx === -1) {
      fail(`Malformed CSS declaration "${trimmed.slice(0, 64)}".`);
    }

    const prop = decodeCssEscapes(trimmed.slice(0, colonIdx)).trim();
    const rawVal = trimmed.slice(colonIdx + 1);
    const val = assertSafeValue(rawVal);

    if (lucideOnly) {
      if (prop.toLowerCase() !== "stroke-width") {
        fail(`Only stroke-width is allowed inside .lucide (got "${prop}").`);
      }
      if (!STROKE_WIDTH_RE.test(val)) {
        fail(`Invalid stroke-width value "${val}" inside .lucide.`);
      }
      decls.push(`stroke-width: ${val};`);
      continue;
    }

    const propLower = prop.toLowerCase();
    if (propLower === "color-scheme") {
      const scheme = val.toLowerCase();
      if (!ALLOWED_COLOR_SCHEMES.has(scheme)) {
        fail(`Disallowed color-scheme value "${val}" in theme CSS.`);
      }
      decls.push(`color-scheme: ${scheme};`);
      continue;
    }

    if (!CUSTOM_PROP_RE.test(prop)) {
      fail(
        `Disallowed CSS property "${prop}" in theme CSS; only --* custom properties and color-scheme are permitted.`,
      );
    }
    decls.push(`${prop}: ${val};`);
  }
  return decls;
}

function findMatchingBrace(css: string, openIdx: number, allowNestedBraces: boolean): number {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  for (let i = openIdx + 1; i < css.length; i++) {
    const ch = css[i] ?? "";
    if (quote !== null) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{") {
      if (!allowNestedBraces) fail("Nested blocks are not allowed inside theme CSS rules.");
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  fail("Unclosed CSS block in theme CSS.");
}

function formatRule(rule: ParsedRule, indent: string): string {
  const header = `${indent}${rule.selectors.join(", ")} {`;
  const lines = rule.declarations.map((d) => `${indent}  ${d}`);
  return [header, ...lines, `${indent}}`].join("\n");
}

function parseBlockList(css: string, pluginName: string, allowMedia: boolean): string[] {
  const rootSet = allowedRootSelectors(pluginName);
  const blocks: string[] = [];
  let i = 0;

  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i] ?? "")) i += 1;
    if (i >= css.length) break;

    if (css[i] === "}") fail("Unexpected closing brace in theme CSS.");
    if (css[i] === ";") fail("Unexpected semicolon outside a rule in theme CSS.");

    // Scan prelude until '{' or ';' (outside quotes).
    const preludeStart = i;
    let quote: '"' | "'" | null = null;
    let openBrace = -1;
    while (i < css.length) {
      const ch = css[i] ?? "";
      if (quote !== null) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        openBrace = i;
        break;
      } else if (ch === ";") {
        const snippet = decodeCssEscapes(css.slice(preludeStart, i)).trim();
        fail(`Disallowed top-level statement "${snippet.slice(0, 64)}" in theme CSS.`);
      } else if (ch === "}") {
        fail("Unexpected closing brace in theme CSS selector.");
      }
      i += 1;
    }
    if (openBrace === -1) {
      fail("Malformed CSS rule: missing opening brace.");
    }

    const rawPrelude = css.slice(preludeStart, openBrace).trim();
    const decodedPrelude = decodeCssEscapes(rawPrelude).trim();
    if (!decodedPrelude) fail("Empty selector in theme CSS.");

    if (decodedPrelude.startsWith("@")) {
      if (!allowMedia) {
        fail(`Nested at-rule "${decodedPrelude}" is not allowed in theme CSS.`);
      }
      const mediaMatch = MEDIA_SCHEME_RE.exec(decodedPrelude);
      if (!mediaMatch?.[1]) {
        fail(
          `Disallowed at-rule "${decodedPrelude}"; only @media (prefers-color-scheme: light|dark) is permitted.`,
        );
      }
      const scheme = mediaMatch[1].toLowerCase();
      const closeBrace = findMatchingBrace(css, openBrace, true);
      const innerBody = css.slice(openBrace + 1, closeBrace);
      const innerBlocks = parseBlockList(innerBody, pluginName, false);
      if (innerBlocks.length > 0) {
        const indented = innerBlocks
          .map((block) =>
            block
              .split("\n")
              .map((line) => `  ${line}`)
              .join("\n"),
          )
          .join("\n\n");
        blocks.push(`@media (prefers-color-scheme: ${scheme}) {\n${indented}\n}`);
      }
      i = closeBrace + 1;
      continue;
    }

    const closeBrace = findMatchingBrace(css, openBrace, false);
    const body = css.slice(openBrace + 1, closeBrace);
    const rawSelectors = splitTopLevel(rawPrelude, ",");
    const selectors: string[] = [];
    let hasRoot = false;
    let hasLucide = false;

    for (const rawSel of rawSelectors) {
      const sel = canonicalizeSelector(rawSel, pluginName);
      if (!sel) fail("Empty selector in selector list.");
      if (sel === ".lucide") {
        hasLucide = true;
        selectors.push(sel);
      } else if (rootSet.has(sel)) {
        hasRoot = true;
        selectors.push(sel);
      } else {
        fail(`Disallowed selector "${sel}" in theme CSS.`);
      }
    }
    if (hasRoot && hasLucide) {
      fail("Cannot mix .lucide with root selectors in the same CSS rule.");
    }

    const declarations = parseDeclarations(body, hasLucide);
    if (declarations.length > 0) {
      blocks.push(formatRule({ selectors, declarations }, ""));
    }
    i = closeBrace + 1;
  }

  return blocks;
}

/**
 * Validates and canonicalizes a theme plugin's CSS stylesheet using a strict token-only allowlist.
 * Pure zero-I/O implementation with deterministic SHA-256 content hashing.
 */
export function validateAndSanitizeThemeCss(rawCss: string, pluginName: string): SanitizedThemeCss {
  if (!PLUGIN_NAME_RE.test(pluginName)) {
    fail(`Invalid plugin name "${pluginName}".`);
  }
  const byteLength = utf8.encode(rawCss).length;
  if (byteLength > MAX_THEME_CSS_BYTES) {
    fail(`Theme CSS exceeds ${MAX_THEME_CSS_BYTES} byte limit (${byteLength} bytes).`);
  }

  assertNoControlChars(rawCss, "input");

  const rawLower = rawCss.toLowerCase();
  if (rawLower.includes("</style")) fail('Theme CSS contains disallowed token "</style".');
  if (rawLower.includes("<!--")) fail('Theme CSS contains disallowed token "<!--".');

  const withoutComments = stripCssComments(rawCss);
  const blocks = parseBlockList(withoutComments, pluginName, true);
  const css = blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
  const hash = sha256Hex(css).slice(0, 12);
  return { css, hash };
}
