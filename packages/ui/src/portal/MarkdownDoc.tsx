import { copyText } from "@iammrduncan/magnesium/parts";
import { Button } from "@iammrduncan/magnesium/primitives";
import { CheckIcon, ChevronRightIcon, CopyIcon, ExternalLinkIcon, HashIcon } from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { buildDocHash, resolveDocLink } from "./docs-catalog.ts";

export interface DocHeading {
  readonly level: 1 | 2 | 3 | 4;
  readonly id: string;
  readonly text: string;
}

export interface MarkdownDocProps {
  readonly content: string;
  readonly format: "markdown" | "text";
  readonly repoPath: string;
  readonly afterTitle?: ReactNode;
  readonly onNavigateDoc: (slug: string, anchor?: string) => void;
  readonly onNavigatePortal: (view: "api" | "mcp") => void;
  readonly onScrollAnchor: (anchor: string) => void;
}

type TableAlign = "left" | "center" | "right";

interface MdListItem {
  readonly uid: string;
  readonly raw: string;
  readonly children: readonly MdBlock[];
}

interface MdTableCell {
  readonly uid: string;
  readonly raw: string;
  readonly align: TableAlign;
}

interface MdTableRow {
  readonly uid: string;
  readonly cells: readonly MdTableCell[];
}

type MdBlock =
  | {
      readonly kind: "heading";
      readonly uid: string;
      readonly level: 1 | 2 | 3 | 4;
      readonly id: string;
      readonly raw: string;
      readonly text: string;
    }
  | { readonly kind: "paragraph"; readonly uid: string; readonly raw: string }
  | { readonly kind: "code"; readonly uid: string; readonly lang: string; readonly code: string }
  | { readonly kind: "blockquote"; readonly uid: string; readonly blocks: readonly MdBlock[] }
  | { readonly kind: "hr"; readonly uid: string }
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

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*).*$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const DETAILS_OPEN_RE = /^\s*<details\b[^>]*>\s*$/i;
const DETAILS_CLOSE_RE = /^\s*<\/details>\s*$/i;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;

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
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
  return plain || "section";
}

function nextUniqueSlug(base: string, seen: Map<string, number>): string {
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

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
      const lang = (fenceMatch[3] ?? "").trim();
      const closeRe = new RegExp(`^\\s*${fenceChar === "~" ? "~" : "`"}{${fence.length},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i] ?? "")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push({ kind: "code", uid: blockUid, lang, code: codeLines.join("\n") });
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
          DETAILS_CLOSE_RE.test(rowLine)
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
            // Peek ahead past consecutive blank lines to see if a nested block continues this item.
            let look = i + 1;
            while (look < lines.length && !(lines[look] ?? "").trim()) look += 1;
            const afterBlank = lines[look];
            if (afterBlank !== undefined && leadingSpaces(afterBlank) > baseIndent) {
              childLines.push("");
              i += 1;
              continue;
            }
            // If next non-blank line is another sibling item, advance past blanks so outer loop continues.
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
              DETAILS_OPEN_RE.test(dedented)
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

function collectHeadings(blocks: readonly MdBlock[], out: DocHeading[]): void {
  for (const block of blocks) {
    if (block.kind === "heading") {
      out.push({ level: block.level, id: block.id, text: block.text });
    } else if (block.kind === "blockquote" || block.kind === "details") {
      collectHeadings(block.blocks, out);
    }
  }
}

export function extractHeadings(markdown: string): DocHeading[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks = parseBlocks(lines, new Map());
  const headings: DocHeading[] = [];
  collectHeadings(blocks, headings);
  return headings;
}

interface InlineContext {
  readonly repoPath: string;
  readonly onNavigateDoc: (slug: string, anchor?: string) => void;
  readonly onNavigatePortal: (view: "api" | "mcp") => void;
  readonly onScrollAnchor: (anchor: string) => void;
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

/** Finds the matching closing `]` starting after an opening `[`, respecting nested brackets & backticks. */
function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  let inCode = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\\" && !inCode) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Finds the matching closing `)` for a Markdown link destination starting at `openIdx`. */
function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseLinkOrImageAt(
  text: string,
  index: number,
): { readonly label: string; readonly href: string; readonly end: number } | null {
  const closeBracket = findMatchingBracket(text, index);
  if (closeBracket < 0 || text[closeBracket + 1] !== "(") return null;
  const closeParen = findMatchingParen(text, closeBracket + 1);
  if (closeParen < 0) return null;
  const label = text.slice(index + 1, closeBracket);
  const rawDest = text.slice(closeBracket + 2, closeParen).trim();
  // Strip optional Markdown link title (`url "title"`)
  const href = rawDest.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
  return { label, href, end: closeParen + 1 };
}

function renderResolvedAnchor(
  labelNode: ReactNode,
  href: string,
  key: string,
  ctx: InlineContext,
  asBadge: boolean,
): ReactNode {
  const resolved = resolveDocLink(ctx.repoPath, href);
  const badgeClass =
    "inline-flex items-center gap-1 rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft no-underline transition-colors hover:border-brand-accent/50 hover:text-foreground";
  const linkClass =
    "font-medium text-brand-accent underline decoration-brand-accent/35 underline-offset-2 transition-colors hover:decoration-brand-accent";

  if (resolved.kind === "doc") {
    return (
      <a
        key={key}
        href={buildDocHash(resolved.slug, resolved.hash)}
        onClick={(e) => {
          e.preventDefault();
          ctx.onNavigateDoc(resolved.slug, resolved.hash);
        }}
        className={asBadge ? badgeClass : linkClass}
      >
        {labelNode}
      </a>
    );
  }

  if (resolved.kind === "anchor") {
    return (
      <a
        key={key}
        href={`#${resolved.hash}`}
        onClick={(e) => {
          e.preventDefault();
          ctx.onScrollAnchor(resolved.hash);
        }}
        className={asBadge ? badgeClass : linkClass}
      >
        {labelNode}
      </a>
    );
  }

  if (resolved.kind === "portal") {
    return (
      <a
        key={key}
        href={`#/${resolved.view}`}
        onClick={(e) => {
          e.preventDefault();
          ctx.onNavigatePortal(resolved.view);
        }}
        className={asBadge ? badgeClass : linkClass}
      >
        {labelNode}
      </a>
    );
  }

  if (resolved.kind === "external") {
    return (
      <a
        key={key}
        href={resolved.href}
        target="_blank"
        rel="noopener noreferrer"
        className={asBadge ? badgeClass : `inline-flex items-baseline gap-0.5 ${linkClass}`}
      >
        <span>{labelNode}</span>
        <ExternalLinkIcon
          className="inline size-3 shrink-0 self-center text-quiet"
          aria-hidden="true"
        />
      </a>
    );
  }

  if (asBadge) {
    return (
      <span
        key={key}
        title={`Repository path: ${resolved.repoPath}`}
        className="inline-flex items-center rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft"
      >
        {labelNode}
      </span>
    );
  }

  return (
    <span
      key={key}
      title={`Repository path: ${resolved.repoPath}`}
      className="text-foreground underline decoration-dotted decoration-border underline-offset-2"
    >
      {labelNode}
    </span>
  );
}

function renderInline(text: string, ctx: InlineContext, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let plain = "";
  let i = 0;

  const flushPlain = () => {
    if (!plain) return;
    nodes.push(plain);
    plain = "";
  };

  while (i < text.length) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";

    // Backslash escape
    if (ch === "\\" && next && /[\\`*_{}[\]()#+\-.!|<>]/.test(next)) {
      plain += next;
      i += 2;
      continue;
    }

    // Inline <br> / <br/> / <br />
    if (ch === "<") {
      const brMatch = text.slice(i).match(/^<br\s*\/?>/i);
      if (brMatch) {
        flushPlain();
        nodes.push(<br key={`${keyPrefix}:br:${i}`} />);
        i += brMatch[0].length;
        continue;
      }
    }

    // Inline code (`...` or ``...``)
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      const closeIdx = text.indexOf(delim, i + ticks);
      if (closeIdx > i + ticks) {
        flushPlain();
        const code = text.slice(i + ticks, closeIdx).trim();
        nodes.push(
          <code
            key={`${keyPrefix}:code:${i}`}
            className="rounded-sm border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-[0.84em] text-foreground"
          >
            {code}
          </code>,
        );
        i = closeIdx + ticks;
        continue;
      }
    }

    // Standalone image ![alt](url) -> render safe zero-request badge (never fire external <img>)
    if (ch === "!" && next === "[") {
      const parsed = parseLinkOrImageAt(text, i + 1);
      if (parsed) {
        flushPlain();
        const alt = parsed.label.trim() || "Badge";
        nodes.push(
          <span
            key={`${keyPrefix}:img:${i}`}
            className="inline-flex items-center rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft"
          >
            {alt}
          </span>,
        );
        i = parsed.end;
        continue;
      }
    }

    // Link [label](href) — also catches linked badge images [![alt](img)](href)
    if (ch === "[") {
      const parsed = parseLinkOrImageAt(text, i);
      if (parsed) {
        flushPlain();
        const innerImg = parsed.label.trim().startsWith("![")
          ? parseLinkOrImageAt(parsed.label.trim(), 1)
          : null;
        if (innerImg && innerImg.end === parsed.label.trim().length) {
          const badgeLabel = innerImg.label.trim() || "Link";
          nodes.push(
            renderResolvedAnchor(badgeLabel, parsed.href, `${keyPrefix}:bl:${i}`, ctx, true),
          );
        } else {
          const children = renderInline(parsed.label, ctx, `${keyPrefix}:l:${i}`);
          nodes.push(
            renderResolvedAnchor(children, parsed.href, `${keyPrefix}:a:${i}`, ctx, false),
          );
        }
        i = parsed.end;
        continue;
      }
    }

    // Bold **...**
    if (ch === "*" && next === "*") {
      const closeIdx = text.indexOf("**", i + 2);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim() === inner) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}:b:${i}`} className="font-semibold text-foreground">
              {renderInline(inner, ctx, `${keyPrefix}:bi:${i}`)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Bold __...__ (strict word boundary so __THERMITE_PLUGIN_RUNTIME__ stays intact)
    if (ch === "_" && next === "_" && !isWordChar(text[i - 1])) {
      const closeIdx = text.indexOf("__", i + 2);
      if (closeIdx > i + 2 && !isWordChar(text[closeIdx + 2])) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim() === inner) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}:ub:${i}`} className="font-semibold text-foreground">
              {renderInline(inner, ctx, `${keyPrefix}:ubi:${i}`)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && next === "~") {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim() === inner) {
          flushPlain();
          nodes.push(
            <del key={`${keyPrefix}:del:${i}`} className="text-quiet line-through">
              {renderInline(inner, ctx, `${keyPrefix}:deli:${i}`)}
            </del>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Italic *...*
    if (ch === "*" && next !== "*" && next !== " ") {
      let closeIdx = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 1;
          continue;
        }
        if (text[j] === "*" && text[j + 1] !== "*" && text[j - 1] !== "*") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
        flushPlain();
        const inner = text.slice(i + 1, closeIdx);
        nodes.push(
          <em key={`${keyPrefix}:em:${i}`} className="italic">
            {renderInline(inner, ctx, `${keyPrefix}:emi:${i}`)}
          </em>,
        );
        i = closeIdx + 1;
        continue;
      }
    }

    // Italic _..._ (strict word boundary so snake_case identifiers never break)
    if (ch === "_" && next !== "_" && next !== " " && !isWordChar(text[i - 1])) {
      let closeIdx = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 1;
          continue;
        }
        if (
          text[j] === "_" &&
          text[j + 1] !== "_" &&
          text[j - 1] !== "_" &&
          !isWordChar(text[j + 1])
        ) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
        flushPlain();
        const inner = text.slice(i + 1, closeIdx);
        nodes.push(
          <em key={`${keyPrefix}:uem:${i}`} className="italic">
            {renderInline(inner, ctx, `${keyPrefix}:uemi:${i}`)}
          </em>,
        );
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

function isBadgeOnlyParagraph(raw: string): boolean {
  const withoutBadges = raw
    .replace(/\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .trim();
  return withoutBadges.length === 0 && raw.includes("![");
}

function CodeBlock({
  code,
  lang,
  label,
}: {
  readonly code: string;
  readonly lang?: string;
  readonly label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const headerLabel = label || (lang ? lang : "code");

  return (
    <div className="my-4 overflow-hidden rounded-md border border-border bg-sidebar">
      <div className="flex items-center justify-between border-b border-border bg-surface-header px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-quiet">{headerLabel}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-quiet hover:text-foreground"
          onClick={() => {
            void copyText(code).then((ok) => {
              if (!ok) return;
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1800);
            });
          }}
        >
          {copied ? (
            <>
              <CheckIcon className="size-3 text-good" aria-hidden="true" />
              <span className="text-good">Copied</span>
            </>
          ) : (
            <>
              <CopyIcon className="size-3" aria-hidden="true" />
              <span>Copy</span>
            </>
          )}
        </Button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderBlocks(
  blocks: readonly MdBlock[],
  ctx: InlineContext,
  keyPrefix: string,
  afterTitle?: ReactNode,
): ReactNode[] {
  const rendered: ReactNode[] = [];
  let titleSlotInserted = false;

  blocks.forEach((block) => {
    const key = `${keyPrefix}:${block.uid}`;

    switch (block.kind) {
      case "heading": {
        const inline = renderInline(block.raw, ctx, `${key}:h`);
        const anchorBtn =
          block.level > 1 ? (
            <a
              href={`#${block.id}`}
              aria-label={`Link to ${block.text}`}
              onClick={(e) => {
                e.preventDefault();
                ctx.onScrollAnchor(block.id);
              }}
              className="ml-1.5 inline-flex align-middle text-quiet opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            >
              <HashIcon className="size-3.5" aria-hidden="true" />
            </a>
          ) : null;

        if (block.level === 1) {
          rendered.push(
            <h1
              key={key}
              id={block.id}
              className="portal-doc-heading mt-1 mb-4 text-2xl font-semibold tracking-tight text-foreground sm:text-[1.75rem]"
            >
              {inline}
            </h1>,
          );
          if (afterTitle && !titleSlotInserted) {
            titleSlotInserted = true;
            rendered.push(<Fragment key={`${key}:after-title`}>{afterTitle}</Fragment>);
          }
        } else if (block.level === 2) {
          rendered.push(
            <h2
              key={key}
              id={block.id}
              className="portal-doc-heading group mt-9 mb-3 border-b border-border pb-2 text-lg font-semibold tracking-tight text-foreground"
            >
              {inline}
              {anchorBtn}
            </h2>,
          );
        } else if (block.level === 3) {
          rendered.push(
            <h3
              key={key}
              id={block.id}
              className="portal-doc-heading group mt-6 mb-2 text-[15px] font-semibold text-foreground"
            >
              {inline}
              {anchorBtn}
            </h3>,
          );
        } else {
          rendered.push(
            <h4
              key={key}
              id={block.id}
              className="portal-doc-heading group mt-4 mb-1.5 text-sm font-semibold text-foreground"
            >
              {inline}
              {anchorBtn}
            </h4>,
          );
        }
        break;
      }

      case "paragraph": {
        if (isBadgeOnlyParagraph(block.raw)) {
          rendered.push(
            <div key={key} className="my-3.5 flex flex-wrap items-center gap-1.5">
              {renderInline(block.raw, ctx, `${key}:bp`)}
            </div>,
          );
        } else {
          rendered.push(
            <p key={key} className="my-3.5 text-[14.5px] leading-7 text-soft">
              {renderInline(block.raw, ctx, `${key}:p`)}
            </p>,
          );
        }
        break;
      }

      case "code": {
        rendered.push(<CodeBlock key={key} code={block.code} lang={block.lang} />);
        break;
      }

      case "hr": {
        rendered.push(<hr key={key} className="my-7 border-border" />);
        break;
      }

      case "blockquote": {
        rendered.push(
          <blockquote
            key={key}
            className="my-4 rounded-r-md border-l-2 border-brand-accent/60 bg-sidebar/60 px-4 py-2.5 text-sm text-soft [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
          >
            {renderBlocks(block.blocks, ctx, `${key}:bq`)}
          </blockquote>,
        );
        break;
      }

      case "list": {
        const listItems = block.items.map((item) => (
          <li
            key={item.uid}
            className="text-[14.5px] leading-7 text-soft [&>ol]:my-1.5 [&>ul]:my-1.5"
          >
            <span>{renderInline(item.raw, ctx, `${item.uid}:t`)}</span>
            {item.children.length > 0 && renderBlocks(item.children, ctx, `${item.uid}:c`)}
          </li>
        ));

        if (block.ordered) {
          rendered.push(
            <ol
              key={key}
              start={block.start !== 1 ? block.start : undefined}
              className="my-3.5 list-decimal space-y-1.5 pl-6 marker:font-mono marker:text-xs marker:text-quiet"
            >
              {listItems}
            </ol>,
          );
        } else {
          rendered.push(
            <ul key={key} className="my-3.5 list-disc space-y-1.5 pl-5 marker:text-quiet">
              {listItems}
            </ul>,
          );
        }
        break;
      }

      case "table": {
        const alignClass = (align: TableAlign) => {
          if (align === "center") return "text-center";
          if (align === "right") return "text-right";
          return "text-left";
        };
        rendered.push(
          <div key={key} className="my-4 overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-xs">
              <thead className="bg-surface-header">
                <tr className="border-b border-border text-foreground">
                  {block.headers.map((header) => (
                    <th
                      key={header.uid}
                      className={`px-3 py-2 font-semibold whitespace-nowrap ${alignClass(header.align)}`}
                    >
                      {renderInline(header.raw, ctx, header.uid)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border bg-card">
                {block.rows.map((row) => (
                  <tr key={row.uid} className="align-top">
                    {row.cells.map((cell) => (
                      <td
                        key={cell.uid}
                        className={`px-3 py-2 leading-relaxed text-soft ${alignClass(cell.align)}`}
                      >
                        {renderInline(cell.raw, ctx, cell.uid)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      }

      case "details": {
        rendered.push(
          <details
            key={key}
            className="group my-4 overflow-hidden rounded-md border border-border bg-card"
          >
            <summary className="flex cursor-pointer list-none items-center gap-2 bg-surface-header px-3.5 py-2.5 text-xs font-semibold text-foreground select-none hover:bg-chosen">
              <ChevronRightIcon
                className="portal-details-chevron size-3.5 shrink-0 text-quiet transition-transform"
                aria-hidden="true"
              />
              <span>{renderInline(block.summary, ctx, `${key}:sum`)}</span>
            </summary>
            <div className="border-t border-border px-3.5 py-3 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
              {renderBlocks(block.blocks, ctx, `${key}:det`)}
            </div>
          </details>,
        );
        break;
      }
    }
  });

  if (afterTitle && !titleSlotInserted) {
    rendered.unshift(<Fragment key={`${keyPrefix}:after-title-top`}>{afterTitle}</Fragment>);
  }

  return rendered;
}

export function MarkdownDoc({
  content,
  format,
  repoPath,
  afterTitle,
  onNavigateDoc,
  onNavigatePortal,
  onScrollAnchor,
}: MarkdownDocProps) {
  const blocks = useMemo(() => {
    if (format !== "markdown") return [];
    const lines = content.replace(/\r\n?/g, "\n").split("\n");
    return parseBlocks(lines, new Map());
  }, [content, format]);

  if (format === "text") {
    return (
      <div className="min-w-0">
        {afterTitle}
        <CodeBlock code={content.trimEnd()} label={`${repoPath} · plain text`} />
      </div>
    );
  }

  const ctx: InlineContext = {
    repoPath,
    onNavigateDoc,
    onNavigatePortal,
    onScrollAnchor,
  };

  return <div className="min-w-0">{renderBlocks(blocks, ctx, repoPath, afterTitle)}</div>;
}
