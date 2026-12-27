// @ts-check
// Generates crisp, page-specific 1200x630 Open Graph PNG social cards for every HTML page
// built into `out/`. Runs during `npm run build:website` using `sharp` (zero Chromium/network).

import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "parse5";
import sharp from "sharp";
import {
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  ogImageRelPathForHtmlFile,
} from "../packages/website/src/og.mjs";

const FLAME_PATH =
  "M51.8 6.7C50.87 6.83 49.87 7.8 49.1 8.5C48.33 9.2 47.82 10.08 47.2 10.9C46.58 11.72 46 12.55 45.4 13.4C44.8 14.25 44.2 15.15 43.6 16C43 16.85 42.4 17.65 41.8 18.5C41.2 19.35 40.57 20.25 40 21.1C39.43 21.95 38.97 22.77 38.4 23.6C37.83 24.43 37.22 25.25 36.6 26.1C35.98 26.95 35.37 27.9 34.7 28.7C34.03 29.5 33.42 30.28 32.6 30.9C31.78 31.52 30.8 32.23 29.8 32.4C28.8 32.57 27.65 32.13 26.6 31.9C25.55 31.67 24.57 31.07 23.5 31C22.43 30.93 21.22 31.18 20.2 31.5C19.18 31.82 18.3 32.35 17.4 32.9C16.5 33.45 15.5 34.07 14.8 34.8C14.1 35.53 13.55 36.38 13.2 37.3C12.85 38.22 12.77 39.3 12.7 40.3C12.63 41.3 12.77 42.28 12.8 43.3C12.83 44.32 12.88 45.38 12.9 46.4C12.92 47.42 12.93 48.4 12.9 49.4C12.87 50.4 12.77 51.4 12.7 52.4C12.63 53.4 12.57 54.4 12.5 55.4C12.43 56.4 12.38 57.4 12.3 58.4C12.22 59.4 12 60.4 12 61.4C12 62.4 12.15 63.4 12.3 64.4C12.45 65.4 12.62 66.43 12.9 67.4C13.18 68.37 13.6 69.27 14 70.2C14.4 71.13 14.85 72.07 15.3 73C15.75 73.93 16.2 74.92 16.7 75.8C17.2 76.68 17.72 77.47 18.3 78.3C18.88 79.13 19.53 80 20.2 80.8C20.87 81.6 21.53 82.38 22.3 83.1C23.07 83.82 23.95 84.45 24.8 85.1C25.65 85.75 26.5 86.43 27.4 87C28.3 87.57 29.25 88.02 30.2 88.5C31.15 88.98 32.12 89.48 33.1 89.9C34.08 90.32 35.08 90.67 36.1 91C37.12 91.33 38.13 91.65 39.2 91.9C40.27 92.15 41.42 92.3 42.5 92.5C43.58 92.7 44.62 92.97 45.7 93.1C46.78 93.23 47.92 93.27 49 93.3C50.08 93.33 51.12 93.35 52.2 93.3C53.28 93.25 54.42 93.13 55.5 93C56.58 92.87 57.62 92.7 58.7 92.5C59.78 92.3 60.95 92.07 62 91.8C63.05 91.53 64 91.23 65 90.9C66 90.57 67.02 90.23 68 89.8C68.98 89.37 69.95 88.82 70.9 88.3C71.85 87.78 72.8 87.28 73.7 86.7C74.6 86.12 75.47 85.45 76.3 84.8C77.13 84.15 77.95 83.52 78.7 82.8C79.45 82.08 80.13 81.3 80.8 80.5C81.47 79.7 82.13 78.87 82.7 78C83.27 77.13 83.75 76.2 84.2 75.3C84.65 74.4 85.03 73.53 85.4 72.6C85.77 71.67 86.08 70.68 86.4 69.7C86.72 68.72 87.08 67.68 87.3 66.7C87.52 65.72 87.58 64.8 87.7 63.8C87.82 62.8 88 61.72 88 60.7C88 59.68 87.78 58.7 87.7 57.7C87.62 56.7 87.57 55.68 87.5 54.7C87.43 53.72 87.35 52.8 87.3 51.8C87.25 50.8 87.22 49.72 87.2 48.7C87.18 47.68 87.17 46.7 87.2 45.7C87.23 44.7 87.33 43.7 87.4 42.7C87.47 41.7 87.57 40.7 87.6 39.7C87.63 38.7 87.7 37.7 87.6 36.7C87.5 35.7 87.32 34.67 87 33.7C86.68 32.73 86.15 31.8 85.7 30.9C85.25 30 84.82 29.17 84.3 28.3C83.78 27.43 83.32 26.45 82.6 25.7C81.88 24.95 80.9 23.88 80 23.8C79.1 23.72 78 24.58 77.2 25.2C76.4 25.82 75.85 26.72 75.2 27.5C74.55 28.28 74.05 29.17 73.3 29.9C72.55 30.63 71.63 31.58 70.7 31.9C69.77 32.22 68.53 32.2 67.7 31.8C66.87 31.4 66.22 30.37 65.7 29.5C65.18 28.63 64.95 27.57 64.6 26.6C64.25 25.63 63.97 24.63 63.6 23.7C63.23 22.77 62.82 21.92 62.4 21C61.98 20.08 61.57 19.12 61.1 18.2C60.63 17.28 60.08 16.4 59.6 15.5C59.12 14.6 58.7 13.7 58.2 12.8C57.7 11.9 57.18 10.95 56.6 10.1C56.02 9.25 55.5 8.27 54.7 7.7C53.9 7.13 52.73 6.57 51.8 6.7Z";

/**
 * @param {string} s
 * @returns {string}
 */
function escXml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Wraps text across up to `maxLines` lines of roughly `maxChars` characters,
 * splitting cleanly on whitespace or path/dot boundaries.
 * @param {string} raw
 * @param {number} maxChars
 * @param {number} maxLines
 * @returns {string[]}
 */
function wrapLines(raw, maxChars, maxLines) {
  const text = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return [];
  /** @type {Array<{ text: string; joinPrev: boolean }>} */
  const tokens = [];
  for (const word of text.split(" ")) {
    if (word.length <= maxChars) {
      tokens.push({ text: word, joinPrev: false });
      continue;
    }
    // Split long API paths or identifiers at "/" or "." or "_" boundaries.
    const parts = word.split(/(?<=[/._-])/).filter(Boolean);
    /** @type {string[]} */
    const chunks = [];
    let buf = "";
    for (const part of parts) {
      if (buf && buf.length + part.length > maxChars) {
        chunks.push(buf);
        buf = part;
      } else if (part.length > maxChars) {
        if (buf) {
          chunks.push(buf);
          buf = "";
        }
        for (let i = 0; i < part.length; i += maxChars) {
          chunks.push(part.slice(i, i + maxChars));
        }
      } else {
        buf += part;
      }
    }
    if (buf) chunks.push(buf);
    for (let j = 0; j < chunks.length; j += 1) {
      tokens.push({ text: chunks[j] ?? "", joinPrev: j > 0 });
    }
  }

  /** @type {string[]} */
  const lines = [];
  let current = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    const sep = current && !tok.joinPrev ? " " : "";
    if (!current) {
      current = tok.text;
    } else if (current.length + sep.length + tok.text.length <= maxChars) {
      current = `${current}${sep}${tok.text}`;
    } else {
      lines.push(current);
      current = tok.text;
      if (lines.length === maxLines - 1) {
        let rest = tok.text;
        for (let k = i + 1; k < tokens.length; k += 1) {
          const next = tokens[k];
          if (!next) continue;
          rest += `${next.joinPrev ? "" : " "}${next.text}`;
        }
        if (rest.length <= maxChars) {
          lines.push(rest);
        } else {
          const clipped = rest.slice(0, Math.max(1, maxChars - 1)).trimEnd();
          lines.push(`${clipped}…`);
        }
        return lines;
      }
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

/**
 * Extracts `<title>` and key `<meta>` fields from a parsed HTML document.
 * @param {string} html
 * @returns {{ title: string; description: string; ogTitle: string }}
 */
function extractHtmlMeta(html) {
  const doc = parse(html);
  let title = "";
  let description = "";
  let ogTitle = "";

  /** @param {unknown} node */
  function walk(node) {
    if (!node || typeof node !== "object") return;
    const rec = /** @type {{
      nodeName?: string;
      attrs?: Array<{ name: string; value: string }>;
      childNodes?: Array<{ nodeName?: string; value?: string }>;
    }} */ (node);

    if (rec.nodeName === "title" && !title) {
      title = (rec.childNodes ?? [])
        .map((c) => (c.nodeName === "#text" ? (c.value ?? "") : ""))
        .join("")
        .trim();
    } else if (rec.nodeName === "meta") {
      const attrs = new Map((rec.attrs ?? []).map((a) => [a.name.toLowerCase(), a.value]));
      const name = (attrs.get("name") ?? "").toLowerCase();
      const prop = (attrs.get("property") ?? "").toLowerCase();
      const content = (attrs.get("content") ?? "").trim();
      if (name === "description" && content && !description) description = content;
      if (prop === "og:description" && content && !description) description = content;
      if (prop === "og:title" && content && !ogTitle) ogTitle = content;
    }

    for (const child of rec.childNodes ?? []) walk(child);
  }

  walk(doc);
  const rawTitle = title || ogTitle || "Thermite";
  const cleanTitle = rawTitle
    .replace(/\s*[·|]\s*Thermite$/i, "")
    .replace(/^Thermite\s*[·|]\s*/i, "")
    .trim();

  return {
    title: cleanTitle || "Thermite",
    description:
      description ||
      "Autonomous research on any hardware. Run experiments, verify results, and keep the evidence.",
    ogTitle: rawTitle,
  };
}

/**
 * Renders the Thermite flame mark positioned at `(x, y)` scaled to `size` px.
 * @param {number} x
 * @param {number} y
 * @param {number} size
 * @param {string} idPrefix
 * @returns {string}
 */
function renderFlameMark(x, y, size, idPrefix) {
  const scale = size / 100;
  return `
    <g transform="translate(${x}, ${y}) scale(${scale.toFixed(4)})">
      <defs>
        <linearGradient id="${idPrefix}g" gradientUnits="userSpaceOnUse" x1="1" y1="-20" x2="99" y2="120">
          <stop offset="0" stop-color="#c2ecfe" />
          <stop offset="0.58" stop-color="#79c8fa" />
          <stop offset="1" stop-color="#4ca0f1" />
        </linearGradient>
      </defs>
      <path d="${FLAME_PATH}" fill="url(#${idPrefix}g)" />
      <circle cx="88" cy="13" r="3.6" fill="url(#${idPrefix}g)" opacity="0.92" />
      <ellipse cx="39.5" cy="64" rx="5.1" ry="12" fill="#171717" />
      <circle cx="38.1" cy="58.2" r="2.3" fill="#ffffff" />
      <ellipse cx="60.5" cy="64" rx="5.1" ry="12" fill="#171717" />
      <circle cx="59.1" cy="58.2" r="2.3" fill="#ffffff" />
    </g>
  `;
}

/**
 * @typedef {{
 *   route: string;
 *   title: string;
 *   description: string;
 *   badge: string;
 *   accent: string;
 *   accentWash: string;
 *   family: "home" | "thermy" | "pricing" | "api" | "plugin" | "example" | "study" | "docs";
 *   versionLabel: string;
 *   footerRight: string;
 *   apiMeta?: { method: string; path: string; actionName: string; scope?: string };
 *   pluginMeta?: { tierLabel: string; license: string; kind: string };
 *   pricingMeta?: { ossPluginCount: number };
 *   docSection?: string;
 * }} OgCardSpec
 */

/**
 * @param {string} method
 * @returns {{ bg: string; fg: string }}
 */
function methodColors(method) {
  switch (method.toUpperCase()) {
    case "GET":
      return { bg: "#0c5db9", fg: "#ffffff" };
    case "POST":
      return { bg: "#0f766e", fg: "#ffffff" };
    case "PATCH":
    case "PUT":
      return { bg: "#b45309", fg: "#ffffff" };
    case "DELETE":
      return { bg: "#c8440e", fg: "#ffffff" };
    default:
      return { bg: "#334155", fg: "#ffffff" };
  }
}

/**
 * Builds the bespoke right-hand visual panel for each website page family.
 * @param {OgCardSpec} spec
 * @returns {string}
 */
function renderRightVisual(spec) {
  const x = 824;
  const y = 148;
  const w = 312;
  const h = 336;

  if (spec.family === "home") {
    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#f7f9fc" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 22}" y="${y + 34}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13" font-weight="700" letter-spacing="1.2">HILL-CLIMB FRONTIER</text>
        <line x1="${x + 22}" y1="${y + 52}" x2="${x + w - 22}" y2="${y + 52}" stroke="#dce4ef" stroke-width="1" />
        <!-- Subtle elevation contour lines -->
        <path d="M ${x + 20} ${y + 258} Q ${x + 95} ${y + 236}, ${x + 158} ${y + 196} T ${x + 292} ${y + 116}" fill="none" stroke="#dce4ef" stroke-width="1.5" />
        <path d="M ${x + 20} ${y + 286} Q ${x + 108} ${y + 266}, ${x + 178} ${y + 224} T ${x + 292} ${y + 156}" fill="none" stroke="#e6edf6" stroke-width="1.5" />
        <path d="M ${x + 20} ${y + 256} L ${x + 74} ${y + 230} L ${x + 126} ${y + 210} L ${x + 186} ${y + 162} L ${x + 234} ${y + 132} L ${x + 270} ${y + 98} L ${x + 270} ${y + 296} L ${x + 20} ${y + 296} Z" fill="#0c5db9" opacity="0.08" />
        <!-- Rejected candidate probes -->
        <line x1="${x + 74}" y1="${y + 230}" x2="${x + 102}" y2="${y + 250}" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="4 4" />
        <circle cx="${x + 102}" cy="${y + 250}" r="4.5" fill="#ffffff" stroke="#94a3b8" stroke-width="1.8" />
        <line x1="${x + 186}" y1="${y + 162}" x2="${x + 216}" y2="${y + 188}" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="4 4" />
        <circle cx="${x + 216}" cy="${y + 188}" r="4.5" fill="#ffffff" stroke="#94a3b8" stroke-width="1.8" />
        <!-- Promoted ascent path -->
        <polyline points="${x + 24},${y + 256} ${x + 74},${y + 230} ${x + 126},${y + 210} ${x + 186},${y + 162} ${x + 234},${y + 132} ${x + 270},${y + 98}" fill="none" stroke="#0c5db9" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="${x + 74}" cy="${y + 230}" r="4.5" fill="#0c5db9" />
        <circle cx="${x + 126}" cy="${y + 210}" r="4.5" fill="#0c5db9" />
        <circle cx="${x + 186}" cy="${y + 162}" r="4.5" fill="#0c5db9" />
        <circle cx="${x + 234}" cy="${y + 132}" r="4.5" fill="#0c5db9" />
        <circle cx="${x + 270}" cy="${y + 98}" r="11" fill="#c8440e" opacity="0.18" />
        <circle cx="${x + 270}" cy="${y + 98}" r="6" fill="#c8440e" />
        <text x="${x + 22}" y="${y + 314}" fill="#0b1220" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="13" font-weight="700">Judge isolated · Evidence kept</text>
      </g>
    `;
  }

  if (spec.family === "thermy") {
    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#f7f9fc" stroke="#dce4ef" stroke-width="1.5" />
        <circle cx="${x + w / 2}" cy="${y + 138}" r="88" fill="#e8f3ff" />
        ${renderFlameMark(x + w / 2 - 64, y + 66, 128, "thermyCard")}
        <rect x="${x + 24}" y="${y + 244}" width="${w - 48}" height="32" rx="6" fill="#ffffff" stroke="#dce4ef" stroke-width="1.2" />
        <text x="${x + 38}" y="${y + 265}" fill="#0b1220" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="13">⌘J  Ask Thermy about this run</text>
        <text x="${x + 24}" y="${y + 306}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="14" font-weight="600">Morning Desk · Inbox · Pages</text>
      </g>
    `;
  }

  if (spec.family === "api") {
    const method = spec.apiMeta?.method ?? "REST";
    const apiPath = spec.apiMeta?.path ?? "/v1/*";
    const actionName = spec.apiMeta?.actionName ?? "CORE_ACTIONS";
    const mc = methodColors(method);
    const pathLines = wrapLines(apiPath, 24, 3);
    const pathSvg = pathLines
      .map(
        (line, idx) =>
          `<text x="${x + 22}" y="${y + 114 + idx * 24}" fill="#f8fafc" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="16" font-weight="700">${escXml(line)}</text>`,
      )
      .join("");
    const badgeW = Math.max(66, method.length * 12 + 24);
    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#0f172a" stroke="#1e293b" stroke-width="1.5" />
        <circle cx="${x + 26}" cy="${y + 26}" r="5" fill="#475569" />
        <circle cx="${x + 44}" cy="${y + 26}" r="5" fill="#475569" />
        <circle cx="${x + 62}" cy="${y + 26}" r="5" fill="#475569" />
        <line x1="${x}" y1="${y + 46}" x2="${x + w}" y2="${y + 46}" stroke="#1e293b" stroke-width="1" />
        <rect x="${x + 22}" y="${y + 62}" width="${badgeW}" height="28" rx="6" fill="${mc.bg}" />
        <text x="${x + 22 + badgeW / 2}" y="${y + 81}" text-anchor="middle" fill="${mc.fg}" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="14" font-weight="700">${escXml(method)}</text>
        ${pathSvg}
        <line x1="${x + 22}" y1="${y + 210}" x2="${x + w - 22}" y2="${y + 210}" stroke="#1e293b" stroke-width="1" />
        <text x="${x + 22}" y="${y + 236}" fill="#94a3b8" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="12" font-weight="700" letter-spacing="1.1">ACTION</text>
        <text x="${x + 22}" y="${y + 262}" fill="#79c8fa" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="16" font-weight="700">${escXml(actionName.slice(0, 26))}</text>
        <text x="${x + 22}" y="${y + 308}" fill="#cbd5e1" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="13">REST · MCP · CLI · OpenAPI</text>
      </g>
    `;
  }

  if (spec.family === "plugin") {
    const tier = spec.pluginMeta?.tierLabel ?? "Modular Plugins";
    const license = spec.pluginMeta?.license ?? "Zero idle cost";
    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#f7f9fc" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 22}" y="${y + 34}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13" font-weight="700" letter-spacing="1.2">PLUGIN ARCHITECTURE</text>
        <line x1="${x + 22}" y1="${y + 52}" x2="${x + w - 22}" y2="${y + 52}" stroke="#dce4ef" stroke-width="1" />
        <rect x="${x + 24}" y="${y + 74}" width="124" height="84" rx="8" fill="#0c5db9" />
        <text x="${x + 40}" y="${y + 112}" fill="#ffffff" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="15" font-weight="700">Isolated</text>
        <text x="${x + 40}" y="${y + 134}" fill="#dbeafe" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12">plugin_schema</text>
        <rect x="${x + 164}" y="${y + 74}" width="124" height="84" rx="8" fill="#ffffff" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 180}" y="${y + 112}" fill="#0b1220" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="15" font-weight="700">0 idle cost</text>
        <text x="${x + 180}" y="${y + 134}" fill="#4b5a72" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12">when disabled</text>
        <rect x="${x + 24}" y="${y + 174}" width="264" height="82" rx="8" fill="#ffffff" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 40}" y="${y + 208}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="12" font-weight="700" letter-spacing="1">TIER &amp; LICENSE</text>
        <text x="${x + 40}" y="${y + 236}" fill="#0b1220" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="17" font-weight="700">${escXml(tier.slice(0, 24))}</text>
        <text x="${x + 24}" y="${y + 306}" fill="#0c5db9" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="14" font-weight="700">${escXml(license.slice(0, 28))}</text>
      </g>
    `;
  }

  if (spec.family === "example" || spec.family === "study") {
    const label = spec.family === "study" ? "VERIFIED BENCHMARK" : "CAMPAIGN BRIEF";
    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#f7f9fc" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 22}" y="${y + 34}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13" font-weight="700" letter-spacing="1.2">${label}</text>
        <line x1="${x + 22}" y1="${y + 52}" x2="${x + w - 22}" y2="${y + 52}" stroke="#dce4ef" stroke-width="1" />
        <!-- Baseline dashed line -->
        <line x1="${x + 24}" y1="${y + 244}" x2="${x + w - 24}" y2="${y + 244}" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="5 5" />
        <text x="${x + 24}" y="${y + 266}" fill="#64748b" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12">baseline</text>
        <!-- Step-wise champion improvement curve -->
        <polyline points="${x + 24},${y + 244} ${x + 84},${y + 244} ${x + 84},${y + 206} ${x + 148},${y + 206} ${x + 148},${y + 158} ${x + 216},${y + 158} ${x + 216},${y + 104} ${x + 280},${y + 104}" fill="none" stroke="#0f766e" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="${x + 84}" cy="${y + 206}" r="4.5" fill="#0f766e" />
        <circle cx="${x + 148}" cy="${y + 158}" r="4.5" fill="#0f766e" />
        <circle cx="${x + 216}" cy="${y + 104}" r="5.5" fill="#c8440e" />
        <circle cx="${x + 280}" cy="${y + 104}" r="6" fill="#0f766e" />
        <text x="${x + 188}" y="${y + 88}" fill="#0f766e" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12" font-weight="700">champion</text>
        <text x="${x + 22}" y="${y + 312}" fill="#0b1220" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="13" font-weight="700">A/A calibrated · A/B + B/A</text>
      </g>
    `;
  }

  if (spec.family === "pricing") {
    const ossPluginsLine = spec.pricingMeta?.ossPluginCount
      ? `Apache-2.0 · Core + ${spec.pricingMeta.ossPluginCount} plugins`
      : "Apache-2.0 · Core + OSS plugins";
    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#f7f9fc" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 22}" y="${y + 34}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13" font-weight="700" letter-spacing="1.2">100% SELF-HOSTED</text>
        <line x1="${x + 22}" y1="${y + 52}" x2="${x + w - 22}" y2="${y + 52}" stroke="#dce4ef" stroke-width="1" />
        <rect x="${x + 22}" y="${y + 72}" width="268" height="62" rx="8" fill="#ffffff" stroke="#0c5db9" stroke-width="1.8" />
        <text x="${x + 38}" y="${y + 98}" fill="#0c5db9" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="15" font-weight="700">Open Source · Free</text>
        <text x="${x + 38}" y="${y + 120}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13">${escXml(ossPluginsLine)}</text>
        <rect x="${x + 22}" y="${y + 148}" width="268" height="62" rx="8" fill="#ffffff" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 38}" y="${y + 174}" fill="#0b1220" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="15" font-weight="700">Pro · Self-hosted plugins</text>
        <text x="${x + 38}" y="${y + 196}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13">Teams under $10M revenue</text>
        <rect x="${x + 22}" y="${y + 224}" width="268" height="62" rx="8" fill="#ffffff" stroke="#dce4ef" stroke-width="1.5" />
        <text x="${x + 38}" y="${y + 250}" fill="#0b1220" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="15" font-weight="700">Enterprise · SSO &amp; K8s</text>
        <text x="${x + 38}" y="${y + 272}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13">Air-gapped · SIEM · SLA</text>
        <text x="${x + 22}" y="${y + 316}" fill="#4b5a72" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12">Your hardware · Your data</text>
      </g>
    `;
  }

  // Docs / Changelog / 404 clean document outline card
  const docLabel = (spec.docSection || "DOCUMENTATION").toUpperCase();
  return `
    <g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="#f7f9fc" stroke="#dce4ef" stroke-width="1.5" />
      <text x="${x + 22}" y="${y + 34}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13" font-weight="700" letter-spacing="1.2">${escXml(docLabel.slice(0, 26))}</text>
      <line x1="${x + 22}" y1="${y + 52}" x2="${x + w - 22}" y2="${y + 52}" stroke="#dce4ef" stroke-width="1" />
      <rect x="${x + 22}" y="${y + 72}" width="176" height="14" rx="4" fill="#0b1220" opacity="0.82" />
      <rect x="${x + 22}" y="${y + 98}" width="252" height="10" rx="4" fill="#cbd5e1" />
      <rect x="${x + 22}" y="${y + 116}" width="218" height="10" rx="4" fill="#cbd5e1" />
      <rect x="${x + 22}" y="${y + 144}" width="268" height="92" rx="8" fill="#0f172a" />
      <text x="${x + 38}" y="${y + 174}" fill="#79c8fa" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="13">$ thermite --help</text>
      <text x="${x + 38}" y="${y + 198}" fill="#cbd5e1" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12">campaigns · runs · join</text>
      <text x="${x + 38}" y="${y + 218}" fill="#94a3b8" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="12">verified from live code</text>
      <rect x="${x + 22}" y="${y + 254}" width="234" height="10" rx="4" fill="#cbd5e1" />
      <rect x="${x + 22}" y="${y + 272}" width="186" height="10" rx="4" fill="#dce4ef" />
      <text x="${x + 22}" y="${y + 314}" fill="#0c5db9" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="13" font-weight="700">usethermite.com/docs/</text>
    </g>
  `;
}

/**
 * Renders a complete 1200x630 Open Graph SVG card for a single page spec.
 * @param {OgCardSpec} spec
 * @returns {string}
 */
export function renderOgSvg(spec) {
  const titleLen = spec.title.length;
  const titleFontSize = titleLen <= 22 ? 54 : titleLen <= 44 ? 44 : 36;
  const titleMaxChars = titleLen <= 22 ? 20 : titleLen <= 44 ? 23 : 28;
  const titleLines = wrapLines(spec.title, titleMaxChars, 3);
  const titleLineHeight = Math.round(titleFontSize * 1.18);

  const titleStartY = 204;
  const descStartY = titleStartY + titleLines.length * titleLineHeight + 22;
  const descMaxLines = titleLines.length >= 3 ? 2 : 3;
  const descLines = wrapLines(spec.description, 46, descMaxLines);

  const badgeText = spec.badge.toUpperCase();
  const badgeW = Math.min(400, Math.max(132, badgeText.length * 9.6 + 34));
  const badgeX = 1136 - badgeW;

  const displayRoute =
    spec.route === "/"
      ? "usethermite.com"
      : `usethermite.com${spec.route.length > 44 ? `${spec.route.slice(0, 43)}…` : spec.route}`;

  const titleTspans = titleLines
    .map(
      (line, idx) =>
        `<text x="64" y="${titleStartY + idx * titleLineHeight}" fill="#0b1220" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="${titleFontSize}" font-weight="700" letter-spacing="-0.8">${escXml(line)}</text>`,
    )
    .join("\n");

  const descTspans = descLines
    .map(
      (line, idx) =>
        `<text x="64" y="${descStartY + idx * 34}" fill="#4b5a72" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="22" font-weight="400">${escXml(line)}</text>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" viewBox="0 0 ${OG_IMAGE_WIDTH} ${OG_IMAGE_HEIGHT}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff" />
      <stop offset="1" stop-color="#f7f9fc" />
    </linearGradient>
  </defs>
  <rect width="${OG_IMAGE_WIDTH}" height="${OG_IMAGE_HEIGHT}" fill="url(#bgGrad)" />
  <!-- Top brand accent stripe -->
  <rect x="0" y="0" width="${OG_IMAGE_WIDTH}" height="6" fill="${spec.accent}" />
  <!-- Crisp outer hairline frame -->
  <rect x="24" y="24" width="${OG_IMAGE_WIDTH - 48}" height="${OG_IMAGE_HEIGHT - 48}" rx="14" fill="#ffffff" stroke="#dce4ef" stroke-width="1.5" />

  <!-- Top header row: Thermite brand mark + page family badge -->
  ${renderFlameMark(60, 52, 46, "hdr")}
  <text x="116" y="84" fill="#0b1220" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="28" font-weight="700" letter-spacing="-0.8">Thermite</text>

  <rect x="${badgeX}" y="58" width="${badgeW}" height="34" rx="8" fill="${spec.accentWash}" stroke="${spec.accent}" stroke-opacity="0.35" stroke-width="1.2" />
  <text x="${badgeX + badgeW / 2}" y="80" text-anchor="middle" fill="${spec.accent}" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="13" font-weight="700" letter-spacing="1.1">${escXml(badgeText)}</text>

  <line x1="64" y1="118" x2="1136" y2="118" stroke="#dce4ef" stroke-width="1" />

  <!-- Left editorial column -->
  ${titleTspans}
  ${descTspans}

  <!-- Right visual motif -->
  ${renderRightVisual(spec)}

  <!-- Footer strip -->
  <line x1="64" y1="522" x2="1136" y2="522" stroke="#dce4ef" stroke-width="1" />
  <text x="64" y="562" fill="#0c5db9" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="19" font-weight="700">${escXml(displayRoute)}</text>
  <text x="1136" y="562" text-anchor="end" fill="#4b5a72" font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="17">${escXml(spec.footerRight)}</text>
</svg>`;
}

/**
 * Resolves the tailored `OgCardSpec` for any built HTML file inside `out/`.
 * @param {string} htmlRelPath
 * @param {{
 *   versionLabel: string;
 *   apiByRoute: ReadonlyMap<string, { name: string; method: string; path: string; group: string; summary: string }>;
 *   pluginsBySlug: ReadonlyMap<string, { name: string; bundled?: boolean; tier?: string; license?: string; kind?: string }>;
 *   docSectionByRoute: ReadonlyMap<string, string>;
 * }} ctx
 * @param {{ title: string; description: string }} meta
 * @returns {OgCardSpec}
 */
function buildCardSpec(htmlRelPath, ctx, meta) {
  const norm = htmlRelPath.replaceAll("\\", "/");
  const route =
    norm === "index.html"
      ? "/"
      : norm === "404.html"
        ? "/404/"
        : `/${norm.replace(/\/index\.html$/, "/")}`;

  if (route === "/") {
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: "Open-source autoresearch",
      accent: "#0c5db9",
      accentWash: "#e8f3ff",
      family: "home",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · Apache-2.0`,
    };
  }

  if (route === "/thermy/") {
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: "Built-in assistant",
      accent: "#c8440e",
      accentWash: "#fff1eb",
      family: "thermy",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · Bundled Core`,
    };
  }

  if (route === "/pricing/") {
    const ossPluginCount = [...ctx.pluginsBySlug.values()].filter(
      (p) => p.tier !== "pro" && p.tier !== "enterprise",
    ).length;
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: "Pricing · Self-hosted",
      accent: "#0c5db9",
      accentWash: "#e8f3ff",
      family: "pricing",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · Apache-2.0 Core`,
      pricingMeta: { ossPluginCount },
    };
  }

  if (route.startsWith("/studies/")) {
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: "GPU case study",
      accent: "#0f766e",
      accentWash: "#e6f7f5",
      family: "study",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · Verified run`,
    };
  }

  if (route === "/examples/" || route.startsWith("/examples/")) {
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: route === "/examples/" ? "Worked examples" : "Example campaign",
      accent: "#0f766e",
      accentWash: "#e6f7f5",
      family: "example",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · Ready-to-run YAML`,
    };
  }

  if (route === "/plugins/" || route.startsWith("/plugins/")) {
    const slug = route.replace(/^\/plugins\/|\/$/g, "");
    const plugin = slug ? ctx.pluginsBySlug.get(slug) : undefined;
    const tierLabel = !plugin
      ? `${ctx.pluginsBySlug.size} Plugins`
      : plugin.bundled
        ? "Bundled Core"
        : plugin.tier === "pro"
          ? "Pro · Self-hosted"
          : plugin.tier === "enterprise"
            ? "Enterprise · Self-hosted"
            : "Community · OSS";
    const license = !plugin
      ? "Apache-2.0 + Self-hosted"
      : plugin.tier === "pro" || plugin.tier === "enterprise"
        ? "Self-hosted license"
        : plugin.license || "Apache-2.0";
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: plugin ? `Plugin · ${tierLabel}` : "Plugin catalog",
      accent: "#5b21b6",
      accentWash: "#f3efff",
      family: "plugin",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · ${license}`,
      pluginMeta: { tierLabel, license, kind: plugin?.kind ?? "plugin" },
    };
  }

  if (route === "/api/" || route.startsWith("/api/")) {
    const action = ctx.apiByRoute.get(route);
    if (action) {
      const mc = methodColors(action.method);
      return {
        route,
        title: action.name,
        description: action.summary || meta.description,
        badge: `API · ${action.method}`,
        accent: mc.bg,
        accentWash: "#f1f5f9",
        family: "api",
        versionLabel: ctx.versionLabel,
        footerRight: `${ctx.versionLabel} · REST · MCP · CLI`,
        apiMeta: {
          method: action.method,
          path: action.path,
          actionName: action.name,
        },
      };
    }
    const isCli = route === "/api/cli/";
    const isAuth = route === "/api/authentication-and-protocols/";
    return {
      route,
      title: meta.title,
      description: meta.description,
      badge: isCli ? "CLI & host commands" : isAuth ? "API · Auth & protocols" : "API reference",
      accent: "#0c5db9",
      accentWash: "#e8f3ff",
      family: "api",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · Single Action Surface`,
      apiMeta: {
        method: isCli ? "CLI" : isAuth ? "AUTH" : "API",
        path: isCli ? "thermite <command>" : isAuth ? "/v1/* · /mcp · SSE" : "/v1/openapi.json",
        actionName: isCli
          ? "thermite join / run"
          : isAuth
            ? "PolicyGrant"
            : `${ctx.apiByRoute.size} live actions`,
      },
    };
  }

  if (route === "/404/") {
    return {
      route,
      title: "Page not found",
      description: "Explore Thermite documentation, API reference, examples, and plugins.",
      badge: "404 · Not found",
      accent: "#475569",
      accentWash: "#f1f5f9",
      family: "docs",
      versionLabel: ctx.versionLabel,
      footerRight: `${ctx.versionLabel} · usethermite.com`,
      docSection: "Documentation",
    };
  }

  const section =
    ctx.docSectionByRoute.get(route) ??
    (route.startsWith("/docs/tutorials/")
      ? "Tutorial"
      : route.startsWith("/docs/how-to/")
        ? "How-to guide"
        : route.startsWith("/docs/reference/")
          ? "Reference"
          : route.startsWith("/docs/explanation/")
            ? "Explanation"
            : route === "/docs/changelog/"
              ? "Changelog"
              : "Documentation");

  return {
    route,
    title: meta.title,
    description: meta.description,
    badge: section === "Documentation" ? "Documentation" : `Docs · ${section}`,
    accent: "#0c5db9",
    accentWash: "#e8f3ff",
    family: "docs",
    versionLabel: ctx.versionLabel,
    footerRight: `${ctx.versionLabel} · Docs`,
    docSection: section,
  };
}

/**
 * Generates per-page 1200x630 PNG OG images under `out/og/` for every HTML page in `outDir`.
 * @param {string} repoDir
 * @param {string} outDir
 * @param {{ actions?: ReadonlyArray<{ name: string; method?: string; path?: string; http?: { method: string; path: string }; group?: string; summary?: string }> }} catalog
 * @returns {Promise<{ count: number; totalBytes: number }>}
 */
export async function generateWebsiteOgImages(repoDir, outDir, catalog) {
  const startedAt = Date.now();
  const releases = JSON.parse(readFileSync(resolve(repoDir, "releases.json"), "utf8"));
  const rawVer = String(releases.latest || "1.0.0");
  const versionLabel = rawVer.startsWith("v") ? rawVer : `v${rawVer}`;

  const pluginsReg = JSON.parse(readFileSync(resolve(repoDir, "plugins/registry.json"), "utf8"));
  /** @type {Map<string, { name: string; bundled?: boolean; tier?: string; license?: string; kind?: string }>} */
  const pluginsBySlug = new Map(
    (pluginsReg.plugins ?? []).map(
      (
        /** @type {{ name: string; bundled?: boolean; tier?: string; license?: string; kind?: string }} */ p,
      ) => [p.name, p],
    ),
  );

  const manifest = JSON.parse(readFileSync(resolve(repoDir, "docs/manifest.json"), "utf8"));
  /** @type {Map<string, string>} */
  const docSectionByRoute = new Map();
  for (const entry of manifest.entries ?? []) {
    if (!Array.isArray(entry.surfaces) || !entry.surfaces.includes("website")) continue;
    const rawSlug = entry.websiteSlug ?? entry.slug;
    const route =
      rawSlug === "" || rawSlug === "index" || entry.repoPath === "docs/index.md"
        ? "/docs/"
        : `/docs/${String(rawSlug).replace(/^\/+|\/+$/g, "")}/`;
    if (entry.section) docSectionByRoute.set(route, String(entry.section));
  }

  /** @type {Map<string, { name: string; method: string; path: string; group: string; summary: string }>} */
  const apiByRoute = new Map();
  for (const action of catalog.actions ?? []) {
    const slug = action.name.replaceAll(".", "/").replaceAll("_", "-");
    const method = action.method ?? action.http?.method ?? "POST";
    const httpPath = action.path ?? action.http?.path ?? "/v1";
    apiByRoute.set(`/api/${slug}/`, {
      name: action.name,
      method,
      path: httpPath,
      group: action.group ?? "",
      summary: action.summary ?? "",
    });
  }

  const ctx = { versionLabel, apiByRoute, pluginsBySlug, docSectionByRoute };

  const htmlFiles = readdirSync(outDir, { recursive: true })
    .map((entry) => String(entry).replaceAll("\\", "/"))
    .filter((rel) => rel.endsWith(".html") && statSync(resolve(outDir, rel)).isFile())
    .sort();

  let totalBytes = 0;
  const BATCH_SIZE = 12;

  for (let i = 0; i < htmlFiles.length; i += BATCH_SIZE) {
    const batch = htmlFiles.slice(i, i + BATCH_SIZE);
    const sizes = await Promise.all(
      batch.map(async (htmlRel) => {
        const html = readFileSync(resolve(outDir, htmlRel), "utf8");
        const meta = extractHtmlMeta(html);
        const spec = buildCardSpec(htmlRel, ctx, meta);
        const svg = renderOgSvg(spec);
        const ogRel = ogImageRelPathForHtmlFile(htmlRel);
        const dest = resolve(outDir, ogRel);
        mkdirSync(dirname(dest), { recursive: true });
        const info = await sharp(Buffer.from(svg))
          .png({ compressionLevel: 9, palette: true, effort: 6 })
          .toFile(dest);
        return info.size;
      }),
    );
    for (const sz of sizes) totalBytes += sz;
  }

  const elapsedMs = Date.now() - startedAt;
  console.log(
    `Generated ${htmlFiles.length} per-page OG images (${OG_IMAGE_WIDTH}x${OG_IMAGE_HEIGHT} PNG, ${(totalBytes / 1024).toFixed(1)} KiB total) in ${(elapsedMs / 1000).toFixed(2)}s`,
  );
  return { count: htmlFiles.length, totalBytes };
}
