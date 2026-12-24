import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chunkKbDocument } from "@thermite/core/kb";
import {
  type DocsManifestFormat,
  DocsManifestSchema,
  resolveThermySection,
  THERMY_DOCS_SECTIONS,
  THERMY_EXTERNAL_DOCS_LINKS,
  type ThermyDocsSection,
} from "@thermite/core/registries";

export { THERMY_DOCS_SECTIONS, THERMY_EXTERNAL_DOCS_LINKS, type ThermyDocsSection };
export const THERMY_DOCS_EXTERNAL_LINKS = THERMY_EXTERNAL_DOCS_LINKS;

export const THERMY_DOCS_DEFAULT_LIMIT = 5;
export const THERMY_DOCS_MAX_LIMIT = 10;
export const THERMY_DOCS_MAX_SNIPPET_CHARS = 350;
export const THERMY_DOCS_DEFAULT_READ_CHARS = 6_000;
export const THERMY_DOCS_MAX_READ_CHARS = 12_000;
export const THERMY_DOCS_MIN_READ_CHARS = 200;

export type ThermyDocsManifestEntry = Readonly<{
  slug: string;
  aliases: readonly string[];
  title: string;
  description?: string;
  section: ThermyDocsSection;
  repoPath: string;
  format?: DocsManifestFormat;
}>;

const DOCS_MANIFEST_REL = "docs/manifest.json";

type CachedManifest = Readonly<{
  mtimeMs: number;
  size: number;
  entries: readonly ThermyDocsManifestEntry[];
}>;

const manifestCache = new Map<string, CachedManifest>();

function resolveDefaultRepoRoot(): string {
  const fromModule = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../..");
  if (existsSync(join(fromModule, "package.json")) && existsSync(join(fromModule, "packages"))) {
    return fromModule;
  }
  return process.cwd();
}

/**
 * Reads and Zod-validates `docs/manifest.json` (filtering to `surfaces.includes("thermy")`)
 * without reading any Markdown or template files. Results are cached per `repoRoot` by file
 * mtime/size so repeated lookups stay O(1) and reflect edits during tests.
 */
export function loadThermyDocsManifest(repoRoot?: string): readonly ThermyDocsManifestEntry[] {
  const root = repoRoot ? resolve(repoRoot) : resolveDefaultRepoRoot();
  const manifestPath = join(root, DOCS_MANIFEST_REL);
  if (!existsSync(manifestPath)) {
    manifestCache.delete(root);
    return [];
  }
  const st = statSync(manifestPath);
  const cached = manifestCache.get(root);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.entries;
  }
  const raw = readFileSync(manifestPath, "utf8");
  const parsed = DocsManifestSchema.parse(JSON.parse(raw));
  const entries: readonly ThermyDocsManifestEntry[] = Object.freeze(
    parsed.entries
      .filter((entry) => entry.surfaces.includes("thermy"))
      .map((entry) =>
        Object.freeze({
          slug: entry.slug,
          aliases: Object.freeze([...(entry.aliases ?? [])]),
          title: entry.title,
          ...(entry.description ? { description: entry.description } : {}),
          section: resolveThermySection(entry),
          repoPath: entry.repoPath,
          ...(entry.format ? { format: entry.format } : {}),
        }),
      ),
  );
  manifestCache.set(root, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

/**
 * Returns the count of `surfaces.includes("thermy")` entries in `docs/manifest.json`
 * synchronously without reading Markdown files.
 */
export function getThermyDocsManifestCount(repoRoot?: string): number {
  return loadThermyDocsManifest(repoRoot).length;
}

/**
 * Canonical Thermy documentation manifest derived from `docs/manifest.json`
 * (zero hardcoded file list, zero Markdown reads at load time).
 */
export const THERMY_DOCS_MANIFEST: readonly ThermyDocsManifestEntry[] = loadThermyDocsManifest();

export type ThermyDocsSearchInput = Readonly<{
  query: string;
  section?: string;
  limit?: number;
}>;

export type ThermyDocsSearchHit = Readonly<{
  slug: string;
  title: string;
  headingPath: string;
  section: ThermyDocsSection;
  repoPath: string;
  snippet: string;
  charStart: number;
  charEnd: number;
  score: number;
}>;

export type ThermyDocsSearchResult = Readonly<{
  query: string;
  hits: readonly ThermyDocsSearchHit[];
  totalDocs: number;
  totalChunks: number;
  version: string;
  externalDocs: typeof THERMY_DOCS_EXTERNAL_LINKS;
}>;

export type ThermyDocsReadInput = Readonly<{
  slug: string;
  heading?: string;
  offset?: number;
  maxChars?: number;
}>;

export type ThermyDocsReadResult =
  | Readonly<{
      found: true;
      slug: string;
      title: string;
      section: ThermyDocsSection;
      repoPath: string;
      matchedHeading?: string;
      headings: readonly string[];
      content: string;
      offset: number;
      totalChars: number;
      nextOffset: number | null;
      truncated: boolean;
      version: string;
      externalDocs: typeof THERMY_DOCS_EXTERNAL_LINKS;
    }>
  | Readonly<{
      found: false;
      slug: string;
      error: string;
      availableSlugs: readonly string[];
      version: string;
      externalDocs: typeof THERMY_DOCS_EXTERNAL_LINKS;
    }>;

export type ThermyDocsIndexOptions = Readonly<{
  repoRoot?: string;
  version?: string;
}>;

export type ThermyDocsIndex = Readonly<{
  readonly manifestCount: number;
  isBuilt(): boolean;
  stats(): Readonly<{
    manifestCount: number;
    loadedDocs: number;
    missingPaths: readonly string[];
    totalChunks: number;
    version: string;
  }>;
  listDocs(section?: string): readonly Readonly<{
    slug: string;
    title: string;
    section: ThermyDocsSection;
    repoPath: string;
    totalChars: number;
    headingsCount: number;
  }>[];
  search(input: ThermyDocsSearchInput): ThermyDocsSearchResult;
  read(input: ThermyDocsReadInput): ThermyDocsReadResult;
}>;

type HeadingRecord = Readonly<{
  level: number;
  text: string;
  headingPath: string;
  startOffset: number;
  endOffset: number;
}>;

type LoadedDoc = Readonly<{
  entry: ThermyDocsManifestEntry;
  content: string;
  headings: readonly HeadingRecord[];
}>;

type IndexedField = Readonly<{
  tf: ReadonlyMap<string, number>;
  len: number;
}>;

type IndexedChunk = Readonly<{
  doc: LoadedDoc;
  headingPath: string;
  charStart: number;
  charEnd: number;
  content: string;
  contentLower: string;
  titleField: IndexedField;
  slugField: IndexedField;
  headingField: IndexedField;
  codeField: IndexedField;
  bodyField: IndexedField;
}>;

type BuiltIndex = Readonly<{
  manifestCount: number;
  docsBySlug: ReadonlyMap<string, LoadedDoc>;
  docsByPath: ReadonlyMap<string, LoadedDoc>;
  docs: readonly LoadedDoc[];
  missingPaths: readonly string[];
  chunks: readonly IndexedChunk[];
  df: ReadonlyMap<string, number>;
  codeDf: ReadonlyMap<string, number>;
  avgLen: Readonly<{
    title: number;
    slug: number;
    heading: number;
    code: number;
    body: number;
  }>;
  version: string;
}>;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "do",
  "does",
  "for",
  "from",
  "how",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "per",
  "that",
  "the",
  "this",
  "to",
  "vs",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "with",
]);

const CODE_IDENTIFIER_RE =
  /`([^`\n]{2,80})`|\b([A-Za-z][A-Za-z0-9]*(?:[_./:-][A-Za-z0-9]+)+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)\b/g;

function stemWord(token: string): string {
  if (token.length < 4 || !/^[a-z]+$/.test(token)) return token;
  if (token.endsWith("ies") && token.length >= 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length >= 6) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length >= 5) return token.slice(0, -2);
  if (token.endsWith("es") && token.length >= 5 && /(?:s|x|z|ch|sh)es$/.test(token)) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s") && !token.endsWith("ss") && token.length >= 4) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeText(text: string): string[] {
  const out: string[] = [];
  // Split camelCase boundaries before lowercasing so `selfTest` yields `self`, `test`, and `selftest`.
  const splitCamel = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const rawTokens: readonly string[] = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const rawSet = new Set<string>(rawTokens);
  const camelTokens: readonly string[] = splitCamel.toLowerCase().match(/[a-z0-9]+/g) ?? [];

  for (const tok of rawTokens) {
    out.push(tok);
    const stemmed = stemWord(tok);
    if (stemmed !== tok) out.push(stemmed);
  }
  for (const tok of camelTokens) {
    if (!rawSet.has(tok)) {
      out.push(tok);
      const stemmed = stemWord(tok);
      if (stemmed !== tok) out.push(stemmed);
    }
  }
  return out;
}

function extractCodeTokens(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(CODE_IDENTIFIER_RE)) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    if (!raw || raw.length > 80) continue;
    const normalized = raw.toLowerCase().replace(/^["'`([{]+|["'`)\]},:;!?]+$/g, "");
    if (normalized.length < 2) continue;
    out.push(normalized);
    // For compound symbols like `wall.selfTest()` or `runs.update_campaign`, also index clean dot/underscore parts.
    const strippedParens = normalized.replace(/\(\)$/, "");
    if (strippedParens && strippedParens !== normalized) {
      out.push(strippedParens);
    }
    const parts = strippedParens.split(/[._/:-]+/).filter((p) => p.length >= 2);
    for (const part of parts) {
      if (part !== strippedParens) out.push(part);
    }
  }
  return out;
}

function buildField(tokens: readonly string[]): IndexedField {
  const tf = new Map<string, number>();
  for (const tok of tokens) {
    tf.set(tok, (tf.get(tok) ?? 0) + 1);
  }
  return { tf, len: tokens.length };
}

function extractMarkdownHeadings(content: string): HeadingRecord[] {
  const rawHeadings: Array<{
    level: number;
    text: string;
    headingPath: string;
    startOffset: number;
  }> = [];
  const stack: Array<{ level: number; text: string }> = [];
  let fence: { ch: string; len: number } | null = null;

  for (let pos = 0; pos < content.length; ) {
    const nl = content.indexOf("\n", pos);
    const nextPos = nl === -1 ? content.length : nl + 1;
    const rawEnd = nl === -1 ? content.length : nl;
    const lineEnd = rawEnd > pos && content.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = content.slice(pos, lineEnd);

    if (fence) {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close?.[1]?.[0] === fence.ch && close[1].length >= fence.len) {
        fence = null;
      }
      pos = nextPos;
      continue;
    }

    const open = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    const fch = open?.[1]?.[0];
    if (open?.[1] && fch && (fch !== "`" || !line.slice(open[0].length).includes("`"))) {
      fence = { ch: fch, len: open[1].length };
      pos = nextPos;
      continue;
    }

    const hm = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (hm?.[1] && hm[2]) {
      const level = hm[1].length;
      const text = hm[2].trim();
      if (text) {
        while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) {
          stack.pop();
        }
        stack.push({ level, text });
        rawHeadings.push({
          level,
          text,
          headingPath: stack.map((item) => item.text).join(" > "),
          startOffset: pos,
        });
      }
    }
    pos = nextPos;
  }

  return rawHeadings.map((h, idx) => {
    let endOffset = content.length;
    for (let j = idx + 1; j < rawHeadings.length; j += 1) {
      const next = rawHeadings[j];
      if (next && next.level <= h.level) {
        endOffset = next.startOffset;
        break;
      }
    }
    return { ...h, endOffset };
  });
}

function isMarkdownManifestEntry(entry: ThermyDocsManifestEntry): boolean {
  if (entry.format) return entry.format === "markdown";
  return /\.mdx?$/i.test(entry.repoPath);
}

/**
 * Strips a leading YAML frontmatter block (`--- ... ---`) from Markdown content
 * so frontmatter keys never pollute extracted headings or BM25 chunks.
 */
export function stripYamlFrontmatter(content: string): string {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized);
  if (!match) return content;
  const fmLines = (match[1] ?? "").split(/\r?\n/);
  let hasKey = false;
  for (const line of fmLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      hasKey = true;
      continue;
    }
    if (/^(?:\s+|- )/.test(line)) continue;
    return content;
  }
  if (!hasKey) return content;
  return normalized.slice(match[0].length).replace(/^(?:\r?\n)+/, "");
}

function resolveInstalledVersion(repoRoot: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  try {
    const pkgPath = join(repoRoot, "package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Fall back to default v1 alpha version string when package.json is unreadable.
  }
  return "1.0.0-alpha.0";
}

function bm25TermScore(
  tf: number,
  fieldLen: number,
  avgLen: number,
  idf: number,
  k1 = 1.2,
  b = 0.75,
): number {
  if (tf <= 0 || fieldLen <= 0 || avgLen <= 0) return 0;
  const denom = tf + k1 * (1 - b + b * (fieldLen / avgLen));
  return idf * ((tf * (k1 + 1)) / denom);
}

function parseSearchQuery(rawQuery: string): {
  queryTerms: readonly string[];
  codeTerms: readonly string[];
  phrases: readonly string[];
  rawLower: string;
} {
  const rawLower = rawQuery.trim().toLowerCase().replace(/\s+/g, " ");
  const allTokens = tokenizeText(rawQuery);
  const meaningful = allTokens.filter((t) => !STOP_WORDS.has(t));
  const queryTerms = [...new Set(meaningful.length > 0 ? meaningful : allTokens)];
  const codeTerms = [...new Set(extractCodeTokens(rawQuery))];

  const phrases: string[] = [];
  // Explicit quoted phrases
  for (const m of rawQuery.matchAll(/"([^"]+)"/g)) {
    const p = (m[1] ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    if (p.length >= 3 && !phrases.includes(p)) phrases.push(p);
  }
  // Contiguous 2-word meaningful pairs (e.g., "tier 2", "tier 3", "goal mode")
  const rawWords = rawLower.match(/[a-z0-9_.-]+/g) ?? [];
  for (let i = 0; i < rawWords.length - 1; i += 1) {
    const a = rawWords[i] ?? "";
    const b = rawWords[i + 1] ?? "";
    if (!a || !b) continue;
    if (STOP_WORDS.has(a) && STOP_WORDS.has(b)) continue;
    const bigram = `${a} ${b}`;
    if (bigram.length >= 4 && !phrases.includes(bigram)) {
      phrases.push(bigram);
    }
  }

  return { queryTerms, codeTerms, phrases, rawLower };
}

function buildSnippet(
  content: string,
  terms: readonly string[],
  codeTerms: readonly string[],
): string {
  const compact = content.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  if (compact.length <= THERMY_DOCS_MAX_SNIPPET_CHARS) {
    return compact;
  }

  const lower = compact.toLowerCase();
  const needles = [...codeTerms, ...terms].filter((t) => t.length >= 2);
  let bestPos = -1;
  for (const needle of needles) {
    const idx = lower.indexOf(needle);
    if (idx >= 0 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  const maxChars = THERMY_DOCS_MAX_SNIPPET_CHARS;
  const start = bestPos > 70 ? Math.max(0, bestPos - 60) : 0;
  const budget = maxChars - (start > 0 ? 1 : 0) - 1; // Reserve room for leading/trailing ellipsis
  let slice = compact.slice(start, start + budget).trim();
  if (start > 0) {
    const firstSpace = slice.indexOf(" ");
    if (firstSpace > 0 && firstSpace < 20) {
      slice = slice.slice(firstSpace + 1);
    }
    slice = `…${slice}`;
  }
  if (start + budget < compact.length) {
    const lastSpace = slice.lastIndexOf(" ");
    if (lastSpace > slice.length - 25 && lastSpace > 40) {
      slice = slice.slice(0, lastSpace);
    }
    slice = `${slice.trimEnd()}…`;
  }
  return slice.length <= maxChars ? slice : `${slice.slice(0, maxChars - 1)}…`;
}

function buildDocsIndex(repoRoot: string, explicitVersion?: string): BuiltIndex {
  const version = resolveInstalledVersion(repoRoot, explicitVersion);
  const manifestPath = join(repoRoot, DOCS_MANIFEST_REL);
  const manifest = loadThermyDocsManifest(repoRoot);
  const docs: LoadedDoc[] = [];
  const docsBySlug = new Map<string, LoadedDoc>();
  const docsByPath = new Map<string, LoadedDoc>();
  const missingPaths: string[] = [];
  const chunks: IndexedChunk[] = [];

  if (!existsSync(manifestPath)) {
    missingPaths.push(DOCS_MANIFEST_REL);
  }

  for (const entry of manifest) {
    const fullPath = join(repoRoot, entry.repoPath);
    if (!existsSync(fullPath)) {
      missingPaths.push(entry.repoPath);
      continue;
    }
    const rawContent = readFileSync(fullPath, "utf8");
    const content = isMarkdownManifestEntry(entry) ? stripYamlFrontmatter(rawContent) : rawContent;
    const headings = extractMarkdownHeadings(content);
    const doc: LoadedDoc = { entry, content, headings };
    docs.push(doc);
    docsBySlug.set(entry.slug.toLowerCase(), doc);
    for (const alias of entry.aliases) {
      const lowerAlias = alias.toLowerCase();
      if (!docsBySlug.has(lowerAlias)) {
        docsBySlug.set(lowerAlias, doc);
      }
    }
    docsByPath.set(entry.repoPath.toLowerCase(), doc);

    const rawChunks = chunkKbDocument(content, { maxChars: 2000, overlapChars: 150 });
    const titleField = buildField(tokenizeText(entry.title));
    const slugField = buildField(
      tokenizeText([entry.slug, ...entry.aliases, entry.repoPath].join(" ")),
    );

    for (const chunk of rawChunks) {
      const headingField = buildField(tokenizeText(chunk.headingPath));
      const codeField = buildField(
        extractCodeTokens(`${entry.title} ${entry.slug} ${chunk.headingPath} ${chunk.content}`),
      );
      const bodyField = buildField(tokenizeText(chunk.content));
      chunks.push({
        doc,
        headingPath: chunk.headingPath,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        content: chunk.content,
        contentLower: chunk.content.toLowerCase(),
        titleField,
        slugField,
        headingField,
        codeField,
        bodyField,
      });
    }
  }

  const df = new Map<string, number>();
  const codeDf = new Map<string, number>();
  let sumTitle = 0;
  let sumSlug = 0;
  let sumHeading = 0;
  let sumCode = 0;
  let sumBody = 0;

  for (const chunk of chunks) {
    sumTitle += chunk.titleField.len;
    sumSlug += chunk.slugField.len;
    sumHeading += chunk.headingField.len;
    sumCode += chunk.codeField.len;
    sumBody += chunk.bodyField.len;

    const seenTerms = new Set<string>();
    for (const field of [chunk.titleField, chunk.slugField, chunk.headingField, chunk.bodyField]) {
      for (const term of field.tf.keys()) {
        seenTerms.add(term);
      }
    }
    for (const term of seenTerms) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }

    for (const codeTok of chunk.codeField.tf.keys()) {
      codeDf.set(codeTok, (codeDf.get(codeTok) ?? 0) + 1);
    }
  }

  const count = Math.max(1, chunks.length);
  return {
    manifestCount: manifest.length,
    docsBySlug,
    docsByPath,
    docs,
    missingPaths,
    chunks,
    df,
    codeDf,
    avgLen: {
      title: Math.max(1, sumTitle / count),
      slug: Math.max(1, sumSlug / count),
      heading: Math.max(1, sumHeading / count),
      code: Math.max(1, sumCode / count),
      body: Math.max(1, sumBody / count),
    },
    version,
  };
}

function normalizeSectionFilter(section?: string): ThermyDocsSection | null {
  if (!section) return null;
  const clean = section.trim().toLowerCase();
  if ((THERMY_DOCS_SECTIONS as readonly string[]).includes(clean)) {
    return clean as ThermyDocsSection;
  }
  return null;
}

/**
 * Creates a lazy in-process documentation index over `docs/manifest.json` (`surfaces: ["thermy"]`).
 * Zero boot-time Markdown disk I/O, zero database tables, and zero network calls.
 */
export function createThermyDocsIndex(opts?: ThermyDocsIndexOptions): ThermyDocsIndex {
  const repoRoot = opts?.repoRoot ? resolve(opts.repoRoot) : resolveDefaultRepoRoot();
  let built: BuiltIndex | null = null;

  const ensureBuilt = (): BuiltIndex => {
    if (!built) {
      built = buildDocsIndex(repoRoot, opts?.version);
    }
    return built;
  };

  return {
    get manifestCount() {
      return built ? built.manifestCount : getThermyDocsManifestCount(repoRoot);
    },

    isBuilt() {
      return built !== null;
    },

    stats() {
      const idx = ensureBuilt();
      return {
        manifestCount: idx.manifestCount,
        loadedDocs: idx.docs.length,
        missingPaths: idx.missingPaths,
        totalChunks: idx.chunks.length,
        version: idx.version,
      };
    },

    listDocs(section?: string) {
      const idx = ensureBuilt();
      const filter = normalizeSectionFilter(section);
      return idx.docs
        .filter((d) => !filter || d.entry.section === filter)
        .map((d) => ({
          slug: d.entry.slug,
          title: d.entry.title,
          section: d.entry.section,
          repoPath: d.entry.repoPath,
          totalChars: d.content.length,
          headingsCount: d.headings.length,
        }));
    },

    search(input: ThermyDocsSearchInput): ThermyDocsSearchResult {
      const idx = ensureBuilt();
      const query = String(input.query ?? "").trim();
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.floor(input.limit)
          : THERMY_DOCS_DEFAULT_LIMIT;
      const limit = Math.max(1, Math.min(THERMY_DOCS_MAX_LIMIT, rawLimit));
      const sectionFilter = normalizeSectionFilter(input.section);

      if (!query) {
        const docs = idx.docs
          .filter((d) => !sectionFilter || d.entry.section === sectionFilter)
          .slice(0, limit);
        const hits: ThermyDocsSearchHit[] = docs.map((d) => ({
          slug: d.entry.slug,
          title: d.entry.title,
          headingPath: d.headings[0]?.headingPath ?? "",
          section: d.entry.section,
          repoPath: d.entry.repoPath,
          snippet: buildSnippet(d.content.slice(0, 800), [], []),
          charStart: 0,
          charEnd: Math.min(d.content.length, 2000),
          score: 1,
        }));
        return {
          query,
          hits,
          totalDocs: idx.docs.length,
          totalChunks: idx.chunks.length,
          version: idx.version,
          externalDocs: THERMY_DOCS_EXTERNAL_LINKS,
        };
      }

      const { queryTerms, codeTerms, phrases, rawLower } = parseSearchQuery(query);
      const totalN = Math.max(1, idx.chunks.length);
      const idfFor = (term: string, map: ReadonlyMap<string, number>) => {
        const docFreq = map.get(term) ?? 0;
        return Math.log(1 + (totalN - docFreq + 0.5) / (docFreq + 0.5));
      };

      const scored: Array<{ chunk: IndexedChunk; score: number }> = [];
      for (const chunk of idx.chunks) {
        if (sectionFilter && chunk.doc.entry.section !== sectionFilter) continue;

        let bm25 = 0;
        let matchedTerms = 0;
        for (const term of queryTerms) {
          const idf = idfFor(term, idx.df);
          const sTitle =
            4.0 *
            bm25TermScore(
              chunk.titleField.tf.get(term) ?? 0,
              chunk.titleField.len,
              idx.avgLen.title,
              idf,
            );
          const sSlug =
            3.5 *
            bm25TermScore(
              chunk.slugField.tf.get(term) ?? 0,
              chunk.slugField.len,
              idx.avgLen.slug,
              idf,
            );
          const sHeading =
            3.2 *
            bm25TermScore(
              chunk.headingField.tf.get(term) ?? 0,
              chunk.headingField.len,
              idx.avgLen.heading,
              idf,
            );
          const sBody =
            1.0 *
            bm25TermScore(
              chunk.bodyField.tf.get(term) ?? 0,
              chunk.bodyField.len,
              idx.avgLen.body,
              idf,
            );
          const termTotal = sTitle + sSlug + sHeading + sBody;
          if (termTotal > 0) {
            matchedTerms += 1;
            bm25 += termTotal;
          }
        }

        let codeBoost = 0;
        let matchedCode = 0;
        for (const cTok of codeTerms) {
          const tf = chunk.codeField.tf.get(cTok) ?? 0;
          if (tf > 0) {
            matchedCode += 1;
            const idf = idfFor(cTok, idx.codeDf);
            codeBoost += 2.6 * bm25TermScore(tf, chunk.codeField.len, idx.avgLen.code, idf) + 1.8;
          }
        }

        if (bm25 === 0 && codeBoost === 0) continue;

        const headingLower = chunk.headingPath.toLowerCase();
        const titleLower = chunk.doc.entry.title.toLowerCase();
        let phraseBoost = 0;
        if (rawLower.length >= 3) {
          if (titleLower.includes(rawLower)) phraseBoost += 5.0;
          else if (headingLower.includes(rawLower)) phraseBoost += 4.0;
          else if (chunk.contentLower.includes(rawLower)) phraseBoost += 2.5;
        }
        for (const phrase of phrases) {
          if (titleLower.includes(phrase) || headingLower.includes(phrase)) {
            phraseBoost += 2.2;
          } else if (chunk.contentLower.includes(phrase)) {
            phraseBoost += 1.4;
          }
        }

        const totalQueryUnits = Math.max(1, queryTerms.length);
        const coverage = Math.min(1, (matchedTerms + matchedCode * 0.5) / totalQueryUnits);
        const finalScore = (bm25 + codeBoost + phraseBoost) * (0.4 + 0.6 * coverage);
        if (finalScore > 0) {
          scored.push({ chunk, score: Math.round(finalScore * 1000) / 1000 });
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const slugCmp = a.chunk.doc.entry.slug.localeCompare(b.chunk.doc.entry.slug);
        if (slugCmp !== 0) return slugCmp;
        return a.chunk.charStart - b.chunk.charStart;
      });

      // Keep results diverse across docs (at most 2 chunks per slug unless fewer docs matched).
      const perSlug = new Map<string, number>();
      const primary: typeof scored = [];
      const overflow: typeof scored = [];
      for (const item of scored) {
        const slug = item.chunk.doc.entry.slug;
        const count = perSlug.get(slug) ?? 0;
        if (count < 2) {
          perSlug.set(slug, count + 1);
          primary.push(item);
        } else {
          overflow.push(item);
        }
      }
      const selected = [...primary, ...overflow].slice(0, limit);

      const hits: ThermyDocsSearchHit[] = selected.map(({ chunk, score }) => ({
        slug: chunk.doc.entry.slug,
        title: chunk.doc.entry.title,
        headingPath: chunk.headingPath,
        section: chunk.doc.entry.section,
        repoPath: chunk.doc.entry.repoPath,
        snippet: buildSnippet(chunk.content, queryTerms, codeTerms),
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        score,
      }));

      return {
        query,
        hits,
        totalDocs: idx.docs.length,
        totalChunks: idx.chunks.length,
        version: idx.version,
        externalDocs: THERMY_DOCS_EXTERNAL_LINKS,
      };
    },

    read(input: ThermyDocsReadInput): ThermyDocsReadResult {
      const idx = ensureBuilt();
      const rawSlug = String(input.slug ?? "").trim();
      const lower = rawSlug.toLowerCase();
      const doc = idx.docsBySlug.get(lower) ?? idx.docsByPath.get(lower);

      if (!doc) {
        return {
          found: false,
          slug: rawSlug,
          error: `Unknown documentation slug "${rawSlug}". Call thermite_docs_search first or pick one of availableSlugs.`,
          availableSlugs: idx.docs.map((d) => d.entry.slug),
          version: idx.version,
          externalDocs: THERMY_DOCS_EXTERNAL_LINKS,
        };
      }

      const rawMax =
        typeof input.maxChars === "number" && Number.isFinite(input.maxChars)
          ? Math.floor(input.maxChars)
          : THERMY_DOCS_DEFAULT_READ_CHARS;
      const maxChars = Math.max(
        THERMY_DOCS_MIN_READ_CHARS,
        Math.min(THERMY_DOCS_MAX_READ_CHARS, rawMax),
      );
      const requestedOffset =
        typeof input.offset === "number" && Number.isFinite(input.offset)
          ? Math.max(0, Math.floor(input.offset))
          : 0;

      let targetText = doc.content;
      let matchedHeading: string | undefined;
      const requestedHeading = input.heading?.trim();
      if (requestedHeading && doc.headings.length > 0) {
        const needle = requestedHeading.toLowerCase();
        const matched =
          doc.headings.find(
            (h) => h.headingPath.toLowerCase() === needle || h.text.toLowerCase() === needle,
          ) ??
          doc.headings.find(
            (h) =>
              h.headingPath.toLowerCase().includes(needle) || h.text.toLowerCase().includes(needle),
          );
        if (matched) {
          targetText = doc.content.slice(matched.startOffset, matched.endOffset).trimEnd();
          matchedHeading = matched.headingPath;
        }
      }

      const totalChars = targetText.length;
      const offset = Math.min(requestedOffset, totalChars);
      const content = targetText.slice(offset, offset + maxChars);
      const nextOffset = offset + content.length < totalChars ? offset + content.length : null;
      const truncated = nextOffset !== null;

      return {
        found: true,
        slug: doc.entry.slug,
        title: doc.entry.title,
        section: doc.entry.section,
        repoPath: doc.entry.repoPath,
        ...(matchedHeading ? { matchedHeading } : {}),
        headings: doc.headings.map((h) => h.headingPath),
        content,
        offset,
        totalChars,
        nextOffset,
        truncated,
        version: idx.version,
        externalDocs: THERMY_DOCS_EXTERNAL_LINKS,
      };
    },
  };
}
