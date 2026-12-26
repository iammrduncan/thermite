import { API_RESOURCE_GROUP_MAP, API_RESOURCE_GROUPS } from "@thermite/core/api";
import {
  DOCS_MANIFEST_SECTIONS,
  type DocsManifestSection,
  THERMY_EXTERNAL_DOCS_LINKS,
} from "@thermite/core/registries";

export type DocSectionId = DocsManifestSection;

export const DOC_SECTION_ORDER: readonly DocSectionId[] = DOCS_MANIFEST_SECTIONS;

export const DEFAULT_DOC_SLUG = "docs-index";

export interface DocPage {
  readonly slug: string;
  readonly aliases?: readonly string[];
  readonly title: string;
  readonly description?: string;
  readonly section: DocSectionId;
  readonly repoPath: string;
  readonly format: "markdown" | "text";
  readonly content: string;
  readonly frontmatterTitle?: string;
  readonly websiteSlug?: string;
  readonly websitePath?: string;
}

export interface ParsedFrontmatter {
  readonly title?: string;
  readonly description?: string;
  readonly data: Readonly<Record<string, string>>;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

export type ResolvedDocLink =
  | { readonly kind: "doc"; readonly slug: string; readonly hash?: string }
  | { readonly kind: "anchor"; readonly hash: string }
  | { readonly kind: "portal"; readonly view: "api" | "mcp"; readonly target?: string }
  | { readonly kind: "external"; readonly href: string }
  | { readonly kind: "repo-file"; readonly repoPath: string };

export interface CatalogGroupEntry {
  readonly id: string;
  readonly label: string;
  readonly core: boolean;
}

export interface PortalGroupMeta {
  readonly id: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly core: boolean;
}

export interface DocHeading {
  readonly level: 1 | 2 | 3 | 4;
  readonly id: string;
  readonly text: string;
}

export type TableAlign = "left" | "center" | "right";

export interface MdListItem {
  readonly uid: string;
  readonly raw: string;
  readonly children: readonly MdBlock[];
}

export interface MdTableCell {
  readonly uid: string;
  readonly raw: string;
  readonly align: TableAlign;
}

export interface MdTableRow {
  readonly uid: string;
  readonly cells: readonly MdTableCell[];
}

export type MdBlock =
  | {
      readonly kind: "heading";
      readonly uid: string;
      readonly level: 1 | 2 | 3 | 4;
      readonly id: string;
      readonly raw: string;
      readonly text: string;
    }
  | { readonly kind: "paragraph"; readonly uid: string; readonly raw: string }
  | {
      readonly kind: "code";
      readonly uid: string;
      readonly lang: string;
      readonly label?: string;
      readonly code: string;
    }
  | { readonly kind: "blockquote"; readonly uid: string; readonly blocks: readonly MdBlock[] }
  | { readonly kind: "hr"; readonly uid: string }
  | {
      readonly kind: "picture";
      readonly uid: string;
      readonly alt: string;
      readonly src?: string;
      readonly darkSrc?: string;
      readonly mobileSrc?: string;
      readonly mobileDarkSrc?: string;
    }
  | {
      readonly kind: "list";
      readonly uid: string;
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly MdListItem[];
    }
  | {
      readonly kind: "table";
      readonly uid: string;
      readonly headers: readonly MdTableCell[];
      readonly rows: readonly MdTableRow[];
    }
  | {
      readonly kind: "details";
      readonly uid: string;
      readonly summary: string;
      readonly blocks: readonly MdBlock[];
    };

export interface PictureBadge {
  readonly alt: string;
  readonly src?: string;
  readonly darkSrc?: string;
  readonly mobileSrc?: string;
  readonly mobileDarkSrc?: string;
}

const FM_OPEN_RE = /^---[ \t]*\n/;
const FM_CLOSE_RE = /^[ \t]*(?:---|\.\.\.)[ \t]*$/;
const FM_KEY_RE = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/;
const FM_INDENT_RE = /^[ \t]+\S/;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Parses leading YAML frontmatter (`--- ... ---`) into `{ title, description, data, body }`.
 * Rejects false positives such as two Markdown horizontal rules (`---`) separated by plain prose.
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const openMatch = normalized.match(FM_OPEN_RE);
  if (!openMatch) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }

  const rest = normalized.slice(openMatch[0].length);
  const lines = rest.split("\n");
  let closeIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (FM_CLOSE_RE.test(lines[i] ?? "")) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }

  const fmLines = lines.slice(0, closeIdx);
  let keyCount = 0;
  for (const line of fmLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (FM_KEY_RE.test(line)) {
      keyCount += 1;
      continue;
    }
    if (FM_INDENT_RE.test(line)) continue;
    // Plain unindented prose line without a YAML key indicates a Markdown <hr>, not frontmatter.
    return { data: {}, body: normalized, hasFrontmatter: false };
  }
  if (keyCount === 0) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }

  const data: Record<string, string> = {};
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i] ?? "";
    const match = line.match(FM_KEY_RE);
    if (!match) continue;
    const key = match[1] ?? "";
    const rawVal = (match[2] ?? "").trim();

    if (rawVal === ">" || rawVal === ">-" || rawVal === "|" || rawVal === "|-") {
      const folded = rawVal.startsWith(">");
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < fmLines.length) {
        const nextLine = fmLines[j] ?? "";
        if (!nextLine.trim()) {
          blockLines.push("");
          j += 1;
          continue;
        }
        if (!FM_INDENT_RE.test(nextLine)) break;
        blockLines.push(nextLine.trim());
        j += 1;
      }
      i = j - 1;
      const joined = folded
        ? blockLines.filter(Boolean).join(" ").trim()
        : blockLines.join("\n").trim();
      if (joined) data[key] = joined;
      continue;
    }

    if (!rawVal) continue;
    const unquoted = unquoteYamlScalar(rawVal);
    if (unquoted) data[key] = unquoted;
  }

  const body = lines
    .slice(closeIdx + 1)
    .join("\n")
    .replace(/^\n+/, "");

  const title = data.title;
  const description = data.description;
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    data,
    body,
    hasFrontmatter: true,
  };
}

export function stripInlineMarkdown(raw: string): string {
  // Preserve inline code verbatim (including literal `*` such as `packages/*`).
  const codeSpans: string[] = [];
  const withPlaceholders = raw.replace(/`([^`]+)`/g, (_m, inner: string) => {
    const idx = codeSpans.length;
    codeSpans.push(inner);
    return `<<<CODE:${idx}>>>`;
  });

  const stripped = withPlaceholders
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(^|[^A-Za-z0-9_])__([^_\n]+)__(?=[^A-Za-z0-9_]|$)/g, "$1$2")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?=[^A-Za-z0-9_]|$)/g, "$1$2")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1")
    .trim();

  return stripped.replace(/<<<CODE:(\d+)>>>/g, (_m, idx: string) => {
    return codeSpans[Number.parseInt(idx, 10)] ?? "";
  });
}

export function slugifyHeading(raw: string): string {
  const plain = stripInlineMarkdown(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
  return plain || "section";
}

function nextUniqueSlug(base: string, seen: Map<string, number>): string {
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function extractHtmlAttribute(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?<![-\\w])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
  const match = attrs.match(re);
  if (!match) return undefined;
  const val = match[1] ?? match[2] ?? match[3] ?? "";
  return decodeHtmlEntities(val).trim();
}

function firstSrcsetUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const firstCandidate = raw.split(",")[0]?.trim() ?? "";
  const url = firstCandidate.split(/\s+/)[0]?.trim() ?? "";
  return url || undefined;
}

/**
 * Extracts image metadata (`alt`, light/dark & mobile sources) from a raw HTML
 * `<picture>...</picture>` block so Portal `/docs` renders local theme-aware screenshots
 * without leaking raw HTML or firing external image requests.
 */
export function extractPictureBadge(html: string): PictureBadge | null {
  if (!/<picture\b/i.test(html)) return null;
  const imgMatch = html.match(/<img\b([\s\S]*?)\/?>/i);
  const attrs = imgMatch?.[1] ?? "";
  const alt = extractHtmlAttribute(attrs, "alt") || "Image";
  let src = extractHtmlAttribute(attrs, "src");
  let darkSrc: string | undefined;
  let mobileSrc: string | undefined;
  let mobileDarkSrc: string | undefined;

  for (const sourceMatch of html.matchAll(/<source\b([\s\S]*?)\/?>/gi)) {
    const sAttrs = sourceMatch[1] ?? "";
    const media = (extractHtmlAttribute(sAttrs, "media") ?? "").toLowerCase();
    const candidate = firstSrcsetUrl(extractHtmlAttribute(sAttrs, "srcset"));
    if (!candidate) continue;
    const isMobile = /max-width\s*:/.test(media);
    const isDark = /prefers-color-scheme\s*:\s*dark/.test(media);
    const isLight = /prefers-color-scheme\s*:\s*light/.test(media);
    if (isMobile && isDark) {
      mobileDarkSrc ??= candidate;
    } else if (isMobile) {
      mobileSrc ??= candidate;
    } else if (isDark) {
      darkSrc ??= candidate;
    } else if (isLight && !src) {
      src = candidate;
    }
  }

  return {
    alt,
    ...(src ? { src } : {}),
    ...(darkSrc ? { darkSrc } : {}),
    ...(mobileSrc ? { mobileSrc } : {}),
    ...(mobileDarkSrc ? { mobileDarkSrc } : {}),
  };
}

const SAFE_PORTAL_SCREENSHOT_RE = /^[a-z0-9][a-z0-9-]*\.webp$/;

/**
 * Resolves a local `<picture>` screenshot path into Control's allowlisted
 * `/docs/screenshots/<name>.webp` route, rejecting external URLs and non-screenshot paths.
 */
export function resolvePortalScreenshotPath(
  currentRepoPath: string,
  rawSrc: string | undefined,
): string | null {
  if (!rawSrc) return null;
  const clean = rawSrc.trim().split(/[?#]/, 1)[0] ?? "";
  if (!clean || clean.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;

  let filename: string | null = null;
  if (clean.startsWith("/docs/screenshots/")) {
    filename = clean.slice("/docs/screenshots/".length);
  } else {
    const normalized = normalizeRepoPath(currentRepoPath, clean);
    if (normalized.startsWith("docs/assets/screenshots/")) {
      filename = normalized.slice("docs/assets/screenshots/".length);
    } else if (normalized.startsWith("docs/screenshots/")) {
      filename = normalized.slice("docs/screenshots/".length);
    }
  }

  if (!filename || filename.includes("/") || !SAFE_PORTAL_SCREENSHOT_RE.test(filename)) {
    return null;
  }
  return `/docs/screenshots/${filename}`;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*(.*)$/;

function parseFenceMeta(rawInfo: string): { readonly lang: string; readonly label?: string } {
  let remaining = rawInfo.trim();
  let label: string | undefined;
  const titleMatch = remaining.match(/(?:^|\s)title=(?:"([^"]+)"|'([^']+)')/i);
  if (titleMatch) {
    const rawTitle = (titleMatch[1] ?? titleMatch[2] ?? "").trim();
    if (rawTitle) label = rawTitle;
    remaining = remaining.replace(titleMatch[0], " ");
  }
  remaining = remaining.replace(/(?:^|\s)thermite-validate(?=\s|$)/gi, " ").trim();
  const lang = (remaining.split(/\s+/)[0] ?? "").trim();
  return label ? { lang, label } : { lang };
}
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const DETAILS_OPEN_RE = /^\s*<details\b[^>]*>\s*$/i;
const DETAILS_CLOSE_RE = /^\s*<\/details>\s*$/i;
const PICTURE_OPEN_RE = /^\s*<picture\b[^>]*>/i;
const PICTURE_CLOSE_RE = /<\/picture\s*>/i;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    const next = trimmed[i + 1] ?? "";
    if (ch === "\\" && next === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlign[] {
  return splitTableRow(line).map((cell) => {
    const c = cell.trim();
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index];
  const delim = lines[index + 1];
  if (!header || !delim) return false;
  if (!header.includes("|")) return false;
  return TABLE_DELIM_RE.test(delim);
}

function isBlockBoundary(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (!line.trim()) return true;
  if (HEADING_RE.test(line)) return true;
  if (FENCE_RE.test(line)) return true;
  if (DETAILS_OPEN_RE.test(line)) return true;
  if (PICTURE_OPEN_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (isTableStart(lines, index)) return true;
  if (HR_RE.test(line)) return true;
  if (UL_RE.test(line) || OL_RE.test(line)) return true;
  return false;
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n += 1;
  return n;
}

function stripIndent(line: string, count: number): string {
  let removed = 0;
  while (removed < count && removed < line.length && line[removed] === " ") {
    removed += 1;
  }
  return line.slice(removed);
}

function parseBlocks(
  lines: readonly string[],
  seenHeadings: Map<string, number>,
  scope = "root",
): MdBlock[] {
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const blockStart = i;
    const blockUid = `${scope}:b${blockStart}`;

    // Fenced code block
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const fence = fenceMatch[2] ?? "```";
      const fenceChar = fence[0] ?? "`";
      const meta = parseFenceMeta(fenceMatch[3] ?? "");
      const closeRe = new RegExp(`^\\s*${fenceChar === "~" ? "~" : "`"}{${fence.length},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i] ?? "")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push({
        kind: "code",
        uid: blockUid,
        lang: meta.lang,
        ...(meta.label ? { label: meta.label } : {}),
        code: codeLines.join("\n"),
      });
      continue;
    }

    // Raw HTML <picture>...</picture> block -> zero-network caption badge
    if (PICTURE_OPEN_RE.test(line)) {
      const picLines: string[] = [line];
      let closed = PICTURE_CLOSE_RE.test(line);
      i += 1;
      while (i < lines.length && !closed) {
        const cur = lines[i] ?? "";
        picLines.push(cur);
        if (PICTURE_CLOSE_RE.test(cur)) {
          closed = true;
        }
        i += 1;
      }
      const badge = extractPictureBadge(picLines.join("\n"));
      if (badge) {
        blocks.push({
          kind: "picture",
          uid: blockUid,
          alt: badge.alt,
          ...(badge.src ? { src: badge.src } : {}),
          ...(badge.darkSrc ? { darkSrc: badge.darkSrc } : {}),
          ...(badge.mobileSrc ? { mobileSrc: badge.mobileSrc } : {}),
          ...(badge.mobileDarkSrc ? { mobileDarkSrc: badge.mobileDarkSrc } : {}),
        });
      }
      continue;
    }

    // <details> collapsible block
    if (DETAILS_OPEN_RE.test(line)) {
      const innerLines: string[] = [];
      let depth = 1;
      i += 1;
      while (i < lines.length && depth > 0) {
        const cur = lines[i] ?? "";
        if (DETAILS_OPEN_RE.test(cur)) {
          depth += 1;
          innerLines.push(cur);
        } else if (DETAILS_CLOSE_RE.test(cur)) {
          depth -= 1;
          if (depth > 0) innerLines.push(cur);
        } else {
          innerLines.push(cur);
        }
        i += 1;
      }

      let summary = "Details";
      const bodyLines: string[] = [];
      let foundSummary = false;
      let inSummary = false;
      const summaryParts: string[] = [];
      for (const cur of innerLines) {
        if (!foundSummary && !inSummary) {
          const single = cur.match(/^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>\s*$/i);
          if (single) {
            summary = (single[1] ?? "Details").trim();
            foundSummary = true;
            continue;
          }
          const openOnly = cur.match(/^\s*<summary\b[^>]*>([\s\S]*)$/i);
          if (openOnly) {
            inSummary = true;
            if (openOnly[1]?.trim()) summaryParts.push(openOnly[1].trim());
            continue;
          }
        } else if (inSummary) {
          const closeOnly = cur.match(/^([\s\S]*?)<\/summary>\s*$/i);
          if (closeOnly) {
            if (closeOnly[1]?.trim()) summaryParts.push(closeOnly[1].trim());
            summary = summaryParts.join(" ").trim() || "Details";
            inSummary = false;
            foundSummary = true;
            continue;
          }
          if (cur.trim()) summaryParts.push(cur.trim());
          continue;
        }
        bodyLines.push(cur);
      }

      blocks.push({
        kind: "details",
        uid: blockUid,
        summary,
        blocks: parseBlocks(bodyLines, seenHeadings, `${blockUid}:det`),
      });
      continue;
    }

    // Heading
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const rawHashes = headingMatch[1] ?? "#";
      const rawText = (headingMatch[2] ?? "").trim();
      const clampedLevel = Math.min(4, Math.max(1, rawHashes.length)) as 1 | 2 | 3 | 4;
      const id = nextUniqueSlug(slugifyHeading(rawText), seenHeadings);
      blocks.push({
        kind: "heading",
        uid: blockUid,
        level: clampedLevel,
        id,
        raw: rawText,
        text: stripInlineMarkdown(rawText),
      });
      i += 1;
      continue;
    }

    // GFM pipe table
    if (isTableStart(lines, i)) {
      const rawHeaders = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1] ?? "");
      const headers: MdTableCell[] = rawHeaders.map((raw, colIdx) => ({
        uid: `${blockUid}:h${colIdx}`,
        raw,
        align: alignments[colIdx] ?? "left",
      }));
      i += 2;
      const rows: MdTableRow[] = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        if (
          HEADING_RE.test(rowLine) ||
          FENCE_RE.test(rowLine) ||
          DETAILS_OPEN_RE.test(rowLine) ||
          DETAILS_CLOSE_RE.test(rowLine) ||
          PICTURE_OPEN_RE.test(rowLine)
        ) {
          break;
        }
        const rowUid = `${blockUid}:r${i}`;
        const rawCells = splitTableRow(rowLine);
        const cells: MdTableCell[] = headers.map((header, colIdx) => ({
          uid: `${rowUid}:c${colIdx}`,
          raw: rawCells[colIdx] ?? "",
          align: header.align,
        }));
        rows.push({ uid: rowUid, cells });
        i += 1;
      }
      blocks.push({ kind: "table", uid: blockUid, headers, rows });
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ kind: "hr", uid: blockUid });
      i += 1;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qLine = lines[i] ?? "";
        const m = qLine.match(BLOCKQUOTE_RE);
        if (!m) break;
        quoteLines.push(m[1] ?? "");
        i += 1;
      }
      blocks.push({
        kind: "blockquote",
        uid: blockUid,
        blocks: parseBlocks(quoteLines, seenHeadings, `${blockUid}:bq`),
      });
      continue;
    }

    // Ordered or unordered list
    const ulMatch = line.match(UL_RE);
    const olMatch = ulMatch ? null : line.match(OL_RE);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const baseIndent = (olMatch ? olMatch[1] : ulMatch?.[1])?.length ?? 0;
      const start = olMatch ? Number.parseInt(olMatch[2] ?? "1", 10) : 1;
      const items: MdListItem[] = [];

      while (i < lines.length) {
        const cur = lines[i] ?? "";
        const itemMatch = ordered ? cur.match(OL_RE) : cur.match(UL_RE);
        if (!itemMatch || (itemMatch[1]?.length ?? 0) !== baseIndent) break;

        const itemUid = `${blockUid}:li${i}`;
        const markerLen = ordered
          ? (itemMatch[2]?.length ?? 1) + 2
          : (itemMatch[2]?.length ?? 1) + 1;
        const contentIndent = baseIndent + markerLen;
        const textParts: string[] = [itemMatch[3] ?? ""];
        const childLines: string[] = [];
        i += 1;

        while (i < lines.length) {
          const next = lines[i] ?? "";
          if (!next.trim()) {
            let look = i + 1;
            while (look < lines.length && !(lines[look] ?? "").trim()) look += 1;
            const afterBlank = lines[look];
            if (afterBlank !== undefined && leadingSpaces(afterBlank) > baseIndent) {
              childLines.push("");
              i += 1;
              continue;
            }
            if (afterBlank !== undefined) {
              const sibMatch = ordered ? afterBlank.match(OL_RE) : afterBlank.match(UL_RE);
              if (sibMatch && (sibMatch[1]?.length ?? 0) === baseIndent) {
                i = look;
              }
            }
            break;
          }

          const nextIndent = leadingSpaces(next);
          if (nextIndent > baseIndent) {
            const dedented = stripIndent(next, Math.min(nextIndent, contentIndent));
            if (
              childLines.length > 0 ||
              UL_RE.test(dedented) ||
              OL_RE.test(dedented) ||
              FENCE_RE.test(dedented) ||
              BLOCKQUOTE_RE.test(dedented) ||
              HR_RE.test(dedented) ||
              DETAILS_OPEN_RE.test(dedented) ||
              PICTURE_OPEN_RE.test(dedented)
            ) {
              childLines.push(dedented);
            } else {
              textParts.push(dedented.trim());
            }
            i += 1;
            continue;
          }

          break;
        }

        items.push({
          uid: itemUid,
          raw: textParts.join(" ").trim(),
          children:
            childLines.length > 0 ? parseBlocks(childLines, seenHeadings, `${itemUid}:c`) : [],
        });
      }

      blocks.push({ kind: "list", uid: blockUid, ordered, start, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      if (paraLines.length > 0 && isBlockBoundary(lines, i)) break;
      paraLines.push(cur.trim());
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", uid: blockUid, raw: paraLines.join(" ") });
    }
  }

  return blocks;
}

/**
 * Strips leading YAML frontmatter, parses Markdown into renderable blocks (including zero-network
 * `<picture>` badges), and synthesizes an `<h1>` from frontmatter `title` (or `fallbackTitle`)
 * whenever the body does not already begin with a top-level `# H1`.
 */
export function parseMarkdownBlocks(
  markdown: string,
  options?: { readonly fallbackTitle?: string },
): MdBlock[] {
  const fm = parseFrontmatter(markdown);
  const lines = fm.body.split("\n");
  const seenHeadings = new Map<string, number>();
  const blocks = parseBlocks(lines, seenHeadings);

  const syntheticTitle = fm.title ?? options?.fallbackTitle;
  const hasTopH1 = blocks.some((block) => block.kind === "heading" && block.level === 1);
  if (syntheticTitle && !hasTopH1) {
    const id = nextUniqueSlug(slugifyHeading(syntheticTitle), seenHeadings);
    blocks.unshift({
      kind: "heading",
      uid: "root:fm-h1",
      level: 1,
      id,
      raw: syntheticTitle,
      text: stripInlineMarkdown(syntheticTitle),
    });
  }

  return blocks;
}

function collectHeadings(blocks: readonly MdBlock[], out: DocHeading[]): void {
  for (const block of blocks) {
    if (block.kind === "heading") {
      out.push({ level: block.level, id: block.id, text: block.text });
    } else if (block.kind === "blockquote" || block.kind === "details") {
      collectHeadings(block.blocks, out);
    }
  }
}

export function extractHeadings(
  markdown: string,
  options?: { readonly fallbackTitle?: string },
): DocHeading[] {
  const blocks = parseMarkdownBlocks(markdown, options);
  const headings: DocHeading[] = [];
  collectHeadings(blocks, headings);
  return headings;
}

export function buildDocHash(slug: string, anchor?: string): string {
  const base = slug === DEFAULT_DOC_SLUG && !anchor ? "#/docs" : `#/docs/${slug}`;
  return anchor ? `${base}#${anchor}` : base;
}

function normalizeRepoPath(currentRepoPath: string, relativePath: string): string {
  const baseParts = currentRepoPath.split("/").filter(Boolean);
  baseParts.pop(); // drop current file name

  const stack = relativePath.startsWith("/") ? [] : [...baseParts];
  for (const segment of relativePath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack.join("/");
}

const DIATAXIS_QUADRANTS = new Set(["tutorials", "how-to", "reference", "explanation"]);
const API_REDIRECT_SLUGS = new Set(["api-mcp-cli", "reference/api-mcp-cli", "pkg-cli"]);

const LEGACY_DOC_SLUG_REDIRECTS: Readonly<Record<string, string>> = {
  overview: "docs-index",
  "pkg-ui": "docs-index",
  "pkg-runner": "add-a-runner",
  decisions: "architecture",
  "v1-direction": "architecture",
  "design-plan": "architecture",
  packages: "architecture",
  "pkg-control": "architecture",
  "pkg-core": "architecture",
  "pkg-harness": "configure-models-and-providers",
  "pkg-design-system": "manage-plugins-and-themes",
  security: "security-and-isolation",
};

const LEGACY_PATH_TO_SLUG: Readonly<Record<string, string>> = {
  "readme.md": "docs-index",
  "packages/ui/readme.md": "docs-index",
  "packages/runner/readme.md": "add-a-runner",
  "docs/plan/v1/decisions.md": "architecture",
  "docs/plan/v1/readme.md": "architecture",
  "docs/plan/v1/design-plan.md": "architecture",
  "packages/readme.md": "architecture",
  "packages/control/readme.md": "architecture",
  "packages/core/readme.md": "architecture",
  "packages/harness-libfx/readme.md": "configure-models-and-providers",
  "packages/design-system/readme.md": "manage-plugins-and-themes",
};

const PUBLISHED_WEBSITE_FILES = new Set([
  "agent-setup.txt",
  "releases.json",
  "plugins/commercial.json",
  "examples/registry.json",
  "plugins/registry.json",
  "setup.sh",
  "join.sh",
]);

const REPO_DOC_FILES = new Set([
  "security.md",
  "contributing.md",
  "agents.md",
  "conventions.md",
  "changelog.md",
  "docs/writing-docs.md",
  "docs/plan/v1/process.md",
  "deploy/signal/readme.md",
]);

export interface DocPageIndex {
  readonly bySlug: ReadonlyMap<string, DocPage>;
  readonly byPath: ReadonlyMap<string, DocPage>;
  readonly byWebsiteSlug: ReadonlyMap<string, DocPage>;
  readonly byWebsitePath: ReadonlyMap<string, DocPage>;
  readonly sections: readonly DocSectionId[];
}

function normalizeWebsitePath(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/\/+$/, "");
  return clean || "/";
}

function derivePluginWebsitePath(repoPath: string): string | null {
  const lower = repoPath.toLowerCase();
  if (lower === "plugins/readme.md") return "/plugins";
  const extMatch = /^plugins\/([a-z0-9][a-z0-9-]*)\/readme\.md$/.exec(lower);
  if (extMatch?.[1]) return `/plugins/${extMatch[1]}`;
  const bundledMatch = /^packages\/control\/src\/plugins\/([a-z0-9][a-z0-9-]*)\/readme\.md$/.exec(
    lower,
  );
  if (bundledMatch?.[1]) return `/plugins/${bundledMatch[1]}`;
  return null;
}

export function indexDocPages(pages: readonly DocPage[]): DocPageIndex {
  const bySlug = new Map<string, DocPage>();
  const byPath = new Map<string, DocPage>();
  const byWebsiteSlug = new Map<string, DocPage>();
  const byWebsitePath = new Map<string, DocPage>();

  for (const page of pages) {
    bySlug.set(page.slug, page);
    for (const alias of page.aliases ?? []) {
      if (alias && !bySlug.has(alias)) {
        bySlug.set(alias, page);
      }
    }
    byPath.set(page.repoPath.toLowerCase(), page);

    if (page.websiteSlug !== undefined) {
      const normalized = page.websiteSlug.replace(/^\/+|\/+$/g, "").toLowerCase();
      if (normalized && !byWebsiteSlug.has(normalized)) {
        byWebsiteSlug.set(normalized, page);
      }
    }
    if (page.websitePath) {
      const normPath = normalizeWebsitePath(page.websitePath);
      if (!byWebsitePath.has(normPath)) {
        byWebsitePath.set(normPath, page);
      }
    }
    const derivedPluginPath = derivePluginWebsitePath(page.repoPath);
    if (derivedPluginPath && !byWebsitePath.has(derivedPluginPath)) {
      byWebsitePath.set(derivedPluginPath, page);
    }
    const lowerRepo = page.repoPath.toLowerCase();
    if (lowerRepo.startsWith("docs/") && lowerRepo.endsWith(".md")) {
      const derived = lowerRepo.slice(5, -3);
      if (derived && !byWebsiteSlug.has(derived)) {
        byWebsiteSlug.set(derived, page);
      }
    }
  }

  const sections = DOC_SECTION_ORDER.filter((section) =>
    pages.some((page) => page.section === section),
  );

  return { bySlug, byPath, byWebsiteSlug, byWebsitePath, sections };
}

function parseApiTarget(rawTail: string, hashPart?: string): string | undefined {
  const clean = rawTail.replace(/^\/+|\/+$/g, "");
  if (!clean) {
    const hash = hashPart?.trim();
    return hash ? hash.replaceAll("-", "_") : undefined;
  }
  if (clean.startsWith("action:") || clean.startsWith("special:")) {
    return clean;
  }
  const segments = clean.split("/").filter(Boolean);
  if (segments.length === 0) return undefined;

  if (segments.length === 1) {
    const group = segments[0] ?? "";
    const underscored = group.replaceAll("-", "_");
    return API_RESOURCE_GROUP_MAP.has(underscored) ? underscored : group;
  }

  const [first = "", ...rest] = segments;
  if (rest.length === 1 && rest[0]?.includes(".")) {
    return rest[0];
  }
  const underscoredFirst = first.replaceAll("-", "_");
  const normFirst = API_RESOURCE_GROUP_MAP.has(underscoredFirst) ? underscoredFirst : first;
  const normRest = rest.map((seg) => seg.replaceAll("-", "_"));
  return [normFirst, ...normRest].join(".");
}

function resolveDocSlugCandidate(index: DocPageIndex, rawSlugPath: string): DocPage | undefined {
  const clean = rawSlugPath.replace(/^\/+|\/+$/g, "").replace(/\.md$/i, "");
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  const direct =
    index.bySlug.get(clean) ?? index.bySlug.get(lower) ?? index.byWebsiteSlug.get(lower);
  if (direct) return direct;

  const redirected = LEGACY_DOC_SLUG_REDIRECTS[lower];
  if (redirected) {
    const target = index.bySlug.get(redirected);
    if (target) return target;
  }

  const parts = lower.split("/").filter(Boolean);
  if (parts.length === 2 && DIATAXIS_QUADRANTS.has(parts[0] ?? "")) {
    const leaf = parts[1] ?? "";
    const leafDirect = index.bySlug.get(leaf);
    if (leafDirect) return leafDirect;
    const leafRedirect = LEGACY_DOC_SLUG_REDIRECTS[leaf];
    if (leafRedirect) return index.bySlug.get(leafRedirect);
  }
  return undefined;
}

function isApiRedirectSlug(rawSlugPath: string): boolean {
  const clean = rawSlugPath
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.md$/i, "")
    .toLowerCase();
  return API_REDIRECT_SLUGS.has(clean);
}

/**
 * Builds a Vite-free link resolver for Portal `/docs` pages.
 * Resolves:
 * - Relative `.md` repository paths (preserving `#anchor`)
 * - `/docs/<slug>` and `#/docs/<slug>` (including manifest `aliases` and `websiteSlug` paths)
 * - `/api`, `/api/<group>`, `/api/<group>/<action>`, and `#/api/...` (jumping to the API tester)
 * - `#/mcp`, same-page `#anchor`, and external `http(s):` / `mailto:` links
 */
export function createDocLinkResolver(
  pages: readonly DocPage[],
): (currentRepoPath: string, rawHref: string) => ResolvedDocLink {
  const index = indexDocPages(pages);
  const defaultSlug =
    index.bySlug.get(DEFAULT_DOC_SLUG)?.slug ?? pages[0]?.slug ?? DEFAULT_DOC_SLUG;

  return function resolveDocLink(currentRepoPath: string, rawHref: string): ResolvedDocLink {
    const href = rawHref.trim();
    if (!href) return { kind: "repo-file", repoPath: currentRepoPath };

    if (href.startsWith("#")) {
      const clean = href.slice(1);
      if (clean === "/api" || clean === "/api/") return { kind: "portal", view: "api" };
      if (clean.startsWith("/api/")) {
        const target = parseApiTarget(clean.slice(5));
        return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
      }
      if (clean === "/mcp" || clean === "/mcp/") return { kind: "portal", view: "mcp" };
      if (clean === "/docs" || clean === "/docs/") return { kind: "doc", slug: defaultSlug };
      if (clean.startsWith("/docs/")) {
        const rest = clean.slice(6);
        const hashIdx = rest.indexOf("#");
        const slugPart = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
        const hashPart = hashIdx >= 0 ? rest.slice(hashIdx + 1) : undefined;
        if (isApiRedirectSlug(slugPart)) {
          const target = parseApiTarget("", hashPart);
          return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
        }
        const matched = resolveDocSlugCandidate(index, slugPart);
        if (matched) {
          return hashPart
            ? { kind: "doc", slug: matched.slug, hash: hashPart }
            : { kind: "doc", slug: matched.slug };
        }
      }
      return { kind: "anchor", hash: clean };
    }

    if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
      return { kind: "external", href };
    }

    // Block javascript:, data:, or other non-HTTP URI schemes from ever becoming active links.
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      return { kind: "repo-file", repoPath: href };
    }

    const hashIdx = href.indexOf("#");
    const withoutHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const hashPart = hashIdx >= 0 ? href.slice(hashIdx + 1) : undefined;
    const cleanPath = withoutHash.split("?", 1)[0] ?? "";

    if (!cleanPath && hashPart) {
      return { kind: "anchor", hash: hashPart };
    }

    // Absolute Portal/Website routes: /docs/... and /api/...
    if (cleanPath === "/docs" || cleanPath === "/docs/") {
      return hashPart
        ? { kind: "doc", slug: defaultSlug, hash: hashPart }
        : { kind: "doc", slug: defaultSlug };
    }
    if (cleanPath.startsWith("/docs/")) {
      const slugTail = cleanPath.slice(6);
      if (isApiRedirectSlug(slugTail)) {
        const target = parseApiTarget("", hashPart);
        return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
      }
      const matched = resolveDocSlugCandidate(index, slugTail);
      if (matched) {
        return hashPart
          ? { kind: "doc", slug: matched.slug, hash: hashPart }
          : { kind: "doc", slug: matched.slug };
      }
    }

    if (cleanPath === "/plugins" || cleanPath.startsWith("/plugins/")) {
      const matched = index.byWebsitePath.get(normalizeWebsitePath(cleanPath));
      if (matched) {
        return hashPart
          ? { kind: "doc", slug: matched.slug, hash: hashPart }
          : { kind: "doc", slug: matched.slug };
      }
    }

    if (cleanPath === "/examples" || cleanPath.startsWith("/examples/")) {
      const normalizedExamplesPath = cleanPath === "/examples" ? "/examples/" : cleanPath;
      const href = `${THERMY_EXTERNAL_DOCS_LINKS.website}${normalizedExamplesPath}${hashPart ? `#${hashPart}` : ""}`;
      return { kind: "external", href };
    }

    if (cleanPath === "/api" || cleanPath === "/api/") {
      const target = parseApiTarget("", hashPart);
      return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
    }
    if (cleanPath.startsWith("/api/")) {
      const apiTail = cleanPath.slice(5).replace(/\/+$/, "");
      if (apiTail === "cli") {
        const target = parseApiTarget("", hashPart);
        return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
      }
      if (!/\.(?:json|txt|yaml|yml)$/i.test(apiTail)) {
        const target = parseApiTarget(apiTail, hashPart);
        return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
      }
    }

    const normalized = normalizeRepoPath(currentRepoPath, cleanPath);
    const lower = normalized.toLowerCase();

    if (lower === "docs/reference/api-mcp-cli.md" || lower === "packages/cli/readme.md") {
      const target = parseApiTarget("", hashPart);
      return target ? { kind: "portal", view: "api", target } : { kind: "portal", view: "api" };
    }

    const matched =
      index.byPath.get(lower) ??
      index.byPath.get(lower ? `${lower}/readme.md` : "readme.md") ??
      index.byPath.get(`${lower}.md`);

    if (matched) {
      return hashPart
        ? { kind: "doc", slug: matched.slug, hash: hashPart }
        : { kind: "doc", slug: matched.slug };
    }

    const legacySlug =
      LEGACY_PATH_TO_SLUG[lower] ?? LEGACY_PATH_TO_SLUG[lower ? `${lower}/readme.md` : "readme.md"];
    if (legacySlug) {
      const legacyTarget = index.bySlug.get(legacySlug);
      if (legacyTarget) {
        return hashPart
          ? { kind: "doc", slug: legacyTarget.slug, hash: hashPart }
          : { kind: "doc", slug: legacyTarget.slug };
      }
    }

    if (PUBLISHED_WEBSITE_FILES.has(lower)) {
      const hashSuffix = hashPart ? `#${hashPart}` : "";
      return {
        kind: "external",
        href: `${THERMY_EXTERNAL_DOCS_LINKS.website}/${normalized}${hashSuffix}`,
      };
    }

    if (REPO_DOC_FILES.has(lower)) {
      const hashSuffix = hashPart ? `#${hashPart}` : "";
      return {
        kind: "external",
        href: `${THERMY_EXTERNAL_DOCS_LINKS.repo}/blob/main/${normalized}${hashSuffix}`,
      };
    }

    return { kind: "repo-file", repoPath: normalized || cleanPath };
  };
}

export function formatPluginGroupLabel(group: string): string {
  return (
    group
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
      .join(" ") || group
  );
}

/**
 * Resolves ordered API Reference sidebar group metadata from `/v1/catalog.json`'s `groups` array,
 * falling back to the canonical 21-entry `API_RESOURCE_GROUPS` table from `@thermite/core/api`.
 * Guarantees core namespaces never display a `(Plugin)` suffix while true plugin namespaces do.
 */
export function resolvePortalGroupMeta(
  catalogGroups?: readonly CatalogGroupEntry[],
  extraActionGroups?: readonly string[],
): readonly PortalGroupMeta[] {
  const out: PortalGroupMeta[] = [];
  const seen = new Set<string>();

  const source: readonly CatalogGroupEntry[] =
    catalogGroups && catalogGroups.length > 0
      ? catalogGroups
      : API_RESOURCE_GROUPS.map((g) => ({ id: g.id, label: g.label, core: true }));

  for (const entry of source) {
    if (!entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const coreDef = API_RESOURCE_GROUP_MAP.get(entry.id);
    const core = coreDef ? true : entry.core;
    const label = entry.label || coreDef?.label || formatPluginGroupLabel(entry.id);
    const displayLabel = core ? label : label.endsWith(" (Plugin)") ? label : `${label} (Plugin)`;
    out.push({ id: entry.id, label, displayLabel, core });
  }

  for (const group of extraActionGroups ?? []) {
    if (!group || seen.has(group)) continue;
    seen.add(group);
    const coreDef = API_RESOURCE_GROUP_MAP.get(group);
    if (coreDef) {
      out.push({
        id: coreDef.id,
        label: coreDef.label,
        displayLabel: coreDef.label,
        core: true,
      });
    } else {
      const label = formatPluginGroupLabel(group);
      out.push({
        id: group,
        label,
        displayLabel: `${label} (Plugin)`,
        core: false,
      });
    }
  }

  return out;
}

function normalizeApiSlug(raw: string): string {
  return raw.trim().toLowerCase().replaceAll(".", "/").replaceAll("_", "-");
}

/**
 * Resolves a Portal API target (`"action:runs.list"`, `"runs.list"`, `"runs/update-campaign"`,
 * `"llm_requests.list"`, or a group name like `"runs"`) to a matching `PortalItem.key`.
 */
export function resolvePortalApiItemKey(
  items: readonly {
    readonly key: string;
    readonly kind: "action" | "special";
    readonly group: string;
    readonly label: string;
  }[],
  rawTarget: string | undefined,
): string | undefined {
  if (!rawTarget) return undefined;
  const target = rawTarget.trim().replace(/^\/+|\/+$/g, "");
  if (!target) return undefined;

  const exactKey = items.find((item) => item.key === target);
  if (exactKey) return exactKey.key;

  const exactAction = items.find(
    (item) => item.kind === "action" && (item.label === target || item.key === `action:${target}`),
  );
  if (exactAction) return exactAction.key;

  const exactSpecial = items.find(
    (item) => item.kind === "special" && item.key === `special:${target}`,
  );
  if (exactSpecial) return exactSpecial.key;

  const normTarget = normalizeApiSlug(target.replace(/^action:/, ""));
  const slugAction = items.find(
    (item) => item.kind === "action" && normalizeApiSlug(item.label) === normTarget,
  );
  if (slugAction) return slugAction.key;

  const groupMatch = items.find(
    (item) =>
      item.kind === "action" &&
      (item.group === target || normalizeApiSlug(item.group) === normTarget),
  );
  if (groupMatch) return groupMatch.key;

  return undefined;
}

export interface PortalApiSearchCandidate {
  readonly key: string;
  readonly kind: "action" | "special";
  readonly method: string;
  readonly path: string;
  readonly label: string;
  readonly summary: string;
  readonly description?: string;
  readonly group: string;
  readonly mcpTool: string | null;
  readonly capability: string;
  readonly cliCommand?: string;
}

/**
 * Cross-searches live REST API endpoints from the Portal Docs search bar so queries such as
 * `"runs.start"` or `"tokens.create"` surface matching endpoints directly.
 */
export function searchPortalApiItems<T extends PortalApiSearchCandidate>(
  items: readonly T[],
  rawQuery: string,
  limit = 8,
): { readonly items: readonly T[]; readonly total: number } {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed || items.length === 0) return { items: [], total: 0 };

  const terms = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ readonly item: T; readonly rank: number }> = [];

  for (const item of items) {
    const labelLower = item.label.toLowerCase();
    const pathLower = item.path.toLowerCase();
    const mcpLower = (item.mcpTool ?? "").toLowerCase();
    const cliLower = (item.cliCommand ?? "").toLowerCase();
    const hay = `${labelLower} ${pathLower} ${mcpLower} ${cliLower} ${item.capability.toLowerCase()} ${item.summary.toLowerCase()} ${(item.description ?? "").toLowerCase()}`;
    const hayNorm = hay.replaceAll("_", ".").replaceAll("-", ".");

    const matchesAll = terms.every((t) => {
      if (hay.includes(t)) return true;
      const tNorm = t.replaceAll("_", ".").replaceAll("-", ".");
      return hayNorm.includes(tNorm);
    });
    if (!matchesAll) continue;

    let rank = 4;
    if (labelLower === trimmed || mcpLower === trimmed) rank = 0;
    else if (labelLower.startsWith(trimmed) || mcpLower.startsWith(trimmed)) rank = 1;
    else if (labelLower.includes(trimmed) || pathLower.includes(trimmed)) rank = 2;
    else if (item.kind === "action") rank = 3;

    scored.push({ item, rank });
  }

  scored.sort((a, b) => a.rank - b.rank || a.item.label.localeCompare(b.item.label));
  return {
    items: scored.slice(0, limit).map((s) => s.item),
    total: scored.length,
  };
}

export interface FlattenedSchemaField {
  readonly path: string;
  readonly depth: number;
  readonly location: "path" | "query" | "body";
  readonly typeLabel: string;
  readonly required: boolean;
  readonly description: string;
  readonly constraints: readonly string[];
}

function isSchemaObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function formatSchemaType(prop: Record<string, unknown>): string {
  if (prop.const !== undefined) return JSON.stringify(prop.const);
  const rawType = prop.type;
  if (Array.isArray(rawType)) {
    const types = rawType.filter((t): t is string => typeof t === "string");
    if (types.length > 0) return types.join(" | ");
  }
  if (typeof rawType === "string") {
    if (rawType === "array") {
      const items = isSchemaObj(prop.items) ? prop.items : null;
      if (items) {
        const inner = formatSchemaType(items);
        if (inner && inner !== "any") {
          return inner.includes(" | ") ? `(${inner})[]` : `${inner}[]`;
        }
      }
      return "array";
    }
    return rawType;
  }
  const branches = Array.isArray(prop.anyOf)
    ? prop.anyOf
    : Array.isArray(prop.oneOf)
      ? prop.oneOf
      : null;
  if (branches) {
    const labels: string[] = [];
    for (const branch of branches) {
      if (!isSchemaObj(branch)) continue;
      const lbl = formatSchemaType(branch);
      if (lbl && !labels.includes(lbl)) labels.push(lbl);
    }
    if (labels.length > 0) return labels.join(" | ");
  }
  return "any";
}

function extractSchemaConstraints(prop: Record<string, unknown>): string[] {
  const notes: string[] = [];
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    notes.push(`enum: ${prop.enum.map(String).join(", ")}`);
  }
  if (prop.default !== undefined) {
    notes.push(`default: ${JSON.stringify(prop.default)}`);
  }
  const minVal =
    typeof prop.minimum === "number" && prop.minimum !== Number.MIN_SAFE_INTEGER
      ? prop.minimum
      : undefined;
  const maxVal =
    typeof prop.maximum === "number" && prop.maximum !== Number.MAX_SAFE_INTEGER
      ? prop.maximum
      : undefined;
  if (minVal !== undefined || maxVal !== undefined) {
    notes.push(`range: ${minVal ?? ""}..${maxVal ?? ""}`);
  }
  if (typeof prop.minLength === "number" || typeof prop.maxLength === "number") {
    notes.push(`length: ${prop.minLength ?? 0}..${prop.maxLength ?? ""}`);
  }
  if (typeof prop.minItems === "number" || typeof prop.maxItems === "number") {
    notes.push(`items: ${prop.minItems ?? 0}..${prop.maxItems ?? ""}`);
  }
  if (typeof prop.pattern === "string" && prop.pattern) {
    notes.push(`pattern: ${prop.pattern}`);
  }
  return notes;
}

function collectNestedObjectContainers(
  prop: Record<string, unknown>,
  basePath: string,
): Array<{ readonly obj: Record<string, unknown>; readonly prefix: string }> {
  const out: Array<{ readonly obj: Record<string, unknown>; readonly prefix: string }> = [];
  if (isSchemaObj(prop.properties)) {
    out.push({ obj: prop, prefix: basePath });
  }
  if (isSchemaObj(prop.items)) {
    if (isSchemaObj(prop.items.properties)) {
      out.push({ obj: prop.items, prefix: `${basePath}[]` });
    } else {
      const itemBranches = Array.isArray(prop.items.anyOf)
        ? prop.items.anyOf
        : Array.isArray(prop.items.oneOf)
          ? prop.items.oneOf
          : null;
      if (itemBranches) {
        for (const b of itemBranches) {
          if (isSchemaObj(b) && isSchemaObj(b.properties)) {
            out.push({ obj: b, prefix: `${basePath}[]` });
          }
        }
      }
    }
  }
  for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = prop[branchKey];
    if (!Array.isArray(branches)) continue;
    for (const b of branches) {
      if (!isSchemaObj(b)) continue;
      if (isSchemaObj(b.properties)) {
        out.push({ obj: b, prefix: basePath });
      } else if (isSchemaObj(b.items) && isSchemaObj(b.items.properties)) {
        out.push({ obj: b.items, prefix: `${basePath}[]` });
      }
    }
  }
  return out;
}

/**
 * Flattens a JSON Schema into scannable field rows up to `maxDepth` (default 3), expanding nested
 * object properties (`resources.machines`, `parallelism.lanes`, `querySpec.q`) and object arrays
 * (`resources.machines[].machineId`) while preserving field descriptions and constraints.
 */
export function flattenSchemaFields(
  schema: Record<string, unknown>,
  options?: {
    readonly pathParams?: readonly string[];
    readonly method?: string;
    readonly maxDepth?: number;
  },
): FlattenedSchemaField[] {
  const maxDepth = options?.maxDepth ?? 3;
  const pathSet = new Set(options?.pathParams ?? []);
  const isQuery = options?.method === "GET" || options?.method === "DELETE";
  const rows: FlattenedSchemaField[] = [];
  const seenPaths = new Set<string>();

  const visitObject = (
    obj: Record<string, unknown>,
    prefix: string,
    depth: number,
    inheritedLocation?: "path" | "query" | "body",
  ) => {
    if (depth > maxDepth || !isSchemaObj(obj.properties)) return;
    const reqSet = new Set(Array.isArray(obj.required) ? obj.required.map(String) : []);
    for (const [key, rawProp] of Object.entries(obj.properties)) {
      if (!isSchemaObj(rawProp)) continue;
      const fullPath = prefix ? `${prefix}.${key}` : key;
      if (seenPaths.has(fullPath)) continue;
      seenPaths.add(fullPath);

      const location: "path" | "query" | "body" =
        inheritedLocation ?? (pathSet.has(key) ? "path" : isQuery ? "query" : "body");
      const description = typeof rawProp.description === "string" ? rawProp.description.trim() : "";
      rows.push({
        path: fullPath,
        depth,
        location,
        typeLabel: formatSchemaType(rawProp),
        required: reqSet.has(key),
        description,
        constraints: extractSchemaConstraints(rawProp),
      });

      if (depth < maxDepth) {
        const containers = collectNestedObjectContainers(rawProp, fullPath);
        for (const container of containers) {
          visitObject(container.obj, container.prefix, depth + 1, location);
        }
      }
    }
  };

  visitObject(schema, "", 1);
  return rows;
}
