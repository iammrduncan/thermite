import { createHash } from "node:crypto";
import { CAMPAIGN_HANDOFF_V1_PATH } from "@thermite/core/api";
import { normalizeManifestResearchQuestions } from "@thermite/core/campaign";
import type {
  AnswerGrade,
  CampaignHandoffV1,
  Certainty,
  IdeaState,
  ResearchDecision,
  ResearchQuestionSpec,
  RunConfig,
  RunState,
} from "@thermite/core/machine";
import { type HarnessTool, MAX_EXTENSION_TOOL_OUTPUT_BYTES } from "@thermite/core/plugin";
import { sliceUtf8HeadTail, utf8ByteLength } from "@thermite/core/telemetry";
import { createSsrfSafeFetch, type ResolveHost } from "../walls/index.ts";

type R<T> = Readonly<T>;
type Src1 = {
  sourceId: string;
  url: string;
  title: string;
  text: string;
  rawText?: string;
  contentType?: string;
  ext?: string;
};
export type ArchivedSource = R<Src1 & { sha256: string; fetchedAt: number; bytes: number }>;
export type BlockedSeed = R<{ url: string; reason: string }>;
export type ResearchArchiveOrigin = "seed" | "web_fetch" | "web_research";
export type ResearchArchiveSourceResult =
  | R<{ sourceId: string; added: boolean; capacityReached?: false }>
  | R<{ capacityReached: true; sourceId?: undefined; added?: false }>;
export type ResearchArchiveSourceFn = (
  source: ArchivedSource,
  origin: "web_fetch" | "web_research",
) => Promise<ResearchArchiveSourceResult> | ResearchArchiveSourceResult;
export const MAX_ARCHIVED_SOURCES_PER_RUN = 200;
type F1 = { fetch?: typeof fetch; resolveHost?: ResolveHost; allowHosts?: readonly string[] };
type F2 = { maxBytes?: number; maxRedirects?: number; timeoutMs?: number; signal?: AbortSignal };
export type FetchSeedsOptions = R<F1 & F2 & { now?: () => number }>;
export type ResearchCitation = R<{ sourceId: string; quote: string; claim?: string }>;
export type VerifiedCitation = ResearchCitation & R<{ url: string; title: string }>;
export type RejectedCitation = ResearchCitation & R<{ reason: string }>;
type Rnd1 = { hypothesisId: string; status: string; decision: ResearchDecision };
export type ResearchReportRound = R<Rnd1 & { certainty: Certainty; summary: string }>;
type Rep1 = {
  topic: string;
  thesis?: string;
  questions: readonly (string | ResearchQuestionSpec)[];
  sources: readonly ArchivedSource[];
};
type Rep2 = { verifiedQuotes: readonly VerifiedCitation[]; rounds: readonly ResearchReportRound[] };
export type ResearchReportInput = R<Rep1 & Rep2>;
export type ResearchLanePlan = R<{
  laneId: string;
  hypothesisId: string;
  questionId?: string;
  question: string;
  kind?: ResearchQuestionSpec["kind"];
  targetGrade?: AnswerGrade;
  stance?: string;
  modelKey?: string;
}>;
export type ResearchManifestLike = R<{
  objective?: string;
  topic?: string;
  thesis?: string;
  name?: string;
  questions?: readonly (string | ResearchQuestionSpec)[];
  research?: R<{
    questions?: readonly (string | ResearchQuestionSpec)[];
    targetGrade?: AnswerGrade;
  }>;
}>;
export type ResearchGitTreeInput = R<{
  run: RunState;
  topic: string;
  thesis?: string;
  questions: readonly ResearchQuestionSpec[];
  sources: readonly ArchivedSource[];
  blocked: readonly BlockedSeed[];
  verifiedQuotes: readonly VerifiedCitation[];
  rejectedQuotes: readonly RejectedCitation[];
  rounds: readonly ResearchReportRound[];
  ideas?: readonly IdeaState[];
  teacherNotes?: readonly R<{ id: string; title: string; content: string }>[];
  report?: string;
  handoff?: CampaignHandoffV1;
}>;

const ADVERSARIAL_STANCES = [
  "Primary investigation (advocate): build the strongest evidence-backed case using verbatim primary quotes.",
  "Skeptical counter-evidence & edge cases (skeptic): actively search archived sources for contradictions, caveats, and failure modes.",
  "Alternative framing & synthesis check: test competing explanations and boundary conditions from the archived evidence.",
] as const;

export function slugifyResearchSegment(raw: string, fallback = "question"): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || fallback;
}

export function planResearchLanes(
  manifest: ResearchManifestLike,
  runConfig?: RunConfig,
  stateQuestions?: readonly ResearchQuestionSpec[],
): readonly ResearchLanePlan[] {
  const topic =
    manifest.objective?.trim() ||
    manifest.topic?.trim() ||
    manifest.name?.trim() ||
    "Research topic";
  const rawQuestions = manifest.research?.questions ?? manifest.questions ?? [];
  const hasStructuredManifestQuestions = rawQuestions.some((q) => typeof q === "object");
  const normalized = stateQuestions?.length
    ? stateQuestions
    : normalizeManifestResearchQuestions({
        questions: manifest.questions as (string | ResearchQuestionSpec)[] | undefined,
        research: manifest.research
          ? {
              ...(manifest.research.questions
                ? {
                    questions: manifest.research.questions as (string | ResearchQuestionSpec)[],
                  }
                : {}),
              ...(manifest.research.targetGrade
                ? { targetGrade: manifest.research.targetGrade }
                : {}),
            }
          : undefined,
      });
  const configuredLaneKeys = Object.keys(runConfig?.models?.lanes ?? {}).filter(
    (k) => k !== "synthesis",
  );
  const useLegacyHypIds =
    !hasStructuredManifestQuestions &&
    (!stateQuestions?.length || stateQuestions.every((q) => /^q\d+$/.test(q.id)));

  if (normalized.length >= 2) {
    return normalized.map((q, i) => {
      const hypothesisId = useLegacyHypIds ? `hyp-${i + 1}` : q.id;
      const modelKey = configuredLaneKeys.includes(hypothesisId)
        ? hypothesisId
        : configuredLaneKeys.includes(q.id)
          ? q.id
          : configuredLaneKeys[i];
      return {
        laneId: hypothesisId,
        hypothesisId,
        questionId: q.id,
        question: q.text,
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.targetGrade ? { targetGrade: q.targetGrade } : {}),
        ...(modelKey ? { modelKey } : {}),
      };
    });
  }
  const singleSpec = normalized[0];
  const singleQuestion = singleSpec?.text ?? topic;
  const singleHypId = singleSpec && !useLegacyHypIds ? singleSpec.id : "hyp-1";
  if (configuredLaneKeys.length >= 2) {
    return configuredLaneKeys.map((key, i) => ({
      laneId: key,
      hypothesisId: key,
      ...(singleSpec ? { questionId: singleSpec.id } : {}),
      question: singleQuestion,
      ...(singleSpec?.kind ? { kind: singleSpec.kind } : {}),
      ...(singleSpec?.targetGrade ? { targetGrade: singleSpec.targetGrade } : {}),
      stance: ADVERSARIAL_STANCES[i % ADVERSARIAL_STANCES.length],
      modelKey: key,
    }));
  }
  return [
    {
      laneId: singleHypId,
      hypothesisId: singleHypId,
      ...(singleSpec ? { questionId: singleSpec.id } : {}),
      question: singleQuestion,
      ...(singleSpec?.kind ? { kind: singleSpec.kind } : {}),
      ...(singleSpec?.targetGrade ? { targetGrade: singleSpec.targetGrade } : {}),
      ...(configuredLaneKeys[0] ? { modelKey: configuredLaneKeys[0] } : {}),
    },
  ];
}

const E_PAIRS: readonly [string, string][] = [
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&apos;", "'"],
  ["&nbsp;", " "],
];
const ENT: R<Record<string, string>> = Object.fromEntries(E_PAIRS);
const decNumeric = (raw: string, radix: 10 | 16, fallback: string) => {
  const cp = Number.parseInt(raw, radix);
  if (!Number.isFinite(cp) || cp < 0x09 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return fallback;
  }
  return String.fromCodePoint(cp);
};
const dec = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (m, hex: string) => decNumeric(hex, 16, m))
    .replace(/&#(\d+);/g, (m, digits: string) => decNumeric(digits, 10, m))
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENT[m] ?? m);
const normWs = (s: string) => s.replace(/\s+/g, " ").trim();

function inferSourceExt(contentType: string, isHtml: boolean, url: string): string {
  const ct = contentType.toLowerCase();
  if (isHtml || ct.includes("text/html")) return "html";
  if (ct.includes("application/json")) return "json";
  if (ct.includes("text/markdown")) return "md";
  if (ct.includes("xml")) return "xml";
  if (/\.md(?:[?#]|$)/i.test(url)) return "md";
  if (/\.json(?:[?#]|$)/i.test(url)) return "json";
  return "txt";
}

export function stripHtmlToText(raw: string, fallbackTitle: string) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = (m?.[1] ? normWs(dec(m[1])) : "") || fallbackTitle;
  const cleaned = raw
    .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|blockquote)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return { title, text: normWs(dec(cleaned)) };
}
async function readBoundedText(res: Response, maxBytes: number, signal?: AbortSignal) {
  if (maxBytes <= 0 || signal?.aborted) {
    await res.body?.cancel().catch(() => undefined);
    if (signal?.aborted) throw signal.reason ?? new Error("Seed fetch aborted");
    return { text: "", bytes: 0 };
  }
  if (!res.body) {
    const b = Buffer.from(await res.arrayBuffer()).subarray(0, maxBytes);
    return { text: b.toString("utf8"), bytes: b.byteLength };
  }
  const [reader, chunks] = [res.body.getReader(), [] as Uint8Array[]];
  let [total, onAb] = [0, undefined as (() => void) | undefined];
  const abP = signal
    ? new Promise<never>((_, rej) => {
        onAb = () => {
          rej(signal.reason ?? new Error("Seed fetch timed out"));
          void reader.cancel().catch(() => undefined);
        };
        signal.addEventListener("abort", onAb, { once: true });
      })
    : null;
  abP?.catch(() => undefined);
  try {
    while (total < maxBytes) {
      const rd = reader.read();
      if (abP) rd.catch(() => undefined);
      const r = await (abP ? Promise.race([rd, abP]) : rd);
      if (signal?.aborted) throw signal.reason ?? new Error("Seed fetch timed out");
      if (r.done || !r.value) break;
      const take = Math.min(r.value.byteLength, maxBytes - total);
      chunks.push(take === r.value.byteLength ? r.value : r.value.subarray(0, take));
      total += take;
      if (total >= maxBytes) await reader.cancel().catch(() => undefined);
    }
  } finally {
    if (signal && onAb) signal.removeEventListener("abort", onAb);
    reader.releaseLock();
  }
  if (signal?.aborted) throw signal.reason ?? new Error("Seed fetch timed out");
  return { text: Buffer.concat(chunks).toString("utf8"), bytes: total };
}
const HTML_SNIFF_RE = /^\s*<(?:!doctype|html|head|body|article|div|p)\b/i;
const WEB_FETCH_TRUNC_TRAILER_RE = /\n\n\.\.\.\[truncated at \d+ chars\]\.\.\.$/;

export function createArchivedSourceFromContent(
  input: R<{
    url: string;
    title?: string;
    rawText: string;
    contentType?: string;
    fetchedAt: number;
    bytes?: number;
  }>,
): ArchivedSource {
  const url = input.url.trim();
  const contentType = input.contentType?.trim() ?? "";
  const raw = input.rawText;
  const isHtml = contentType.toLowerCase().includes("html") || HTML_SNIFF_RE.test(raw);
  const explicitTitle = input.title?.trim();
  const parsed = isHtml
    ? stripHtmlToText(raw, explicitTitle || url)
    : { title: explicitTitle || url, text: normWs(raw) };
  const title = (explicitTitle || parsed.title || url).slice(0, 300);
  const sha256 = createHash("sha256").update(parsed.text, "utf8").digest("hex");
  const ext = inferSourceExt(contentType, isHtml, url);
  const bytes = input.bytes ?? Buffer.byteLength(raw, "utf8");
  return {
    sourceId: `src_${sha256.slice(0, 12)}`,
    url,
    title,
    text: parsed.text,
    rawText: raw,
    ...(contentType ? { contentType } : {}),
    ext,
    sha256,
    fetchedAt: input.fetchedAt,
    bytes,
  };
}

export function serializeArchivedSourceForKb(source: ArchivedSource): string {
  return `URL: ${source.url}\nSHA-256: ${source.sha256}\n\n${source.text}`;
}

export function parseArchivedSourceFromKb(
  row: R<{
    ref?: unknown;
    title?: unknown;
    content?: unknown;
    meta?: unknown;
    updatedAt?: unknown;
  }>,
): ArchivedSource | null {
  const meta =
    typeof row.meta === "string"
      ? (() => {
          try {
            const p: unknown = JSON.parse(row.meta);
            return p && typeof p === "object" && !Array.isArray(p)
              ? (p as Record<string, unknown>)
              : {};
          } catch {
            return {};
          }
        })()
      : row.meta && typeof row.meta === "object" && !Array.isArray(row.meta)
        ? (row.meta as Record<string, unknown>)
        : {};
  const url = typeof meta.url === "string" ? meta.url.trim() : "";
  const expectedSha = typeof meta.sha256 === "string" ? meta.sha256.trim() : "";
  const rawContent = typeof row.content === "string" ? row.content : "";
  if (!url || !expectedSha || !rawContent) return null;
  const headerPrefix = `URL: ${url}\nSHA-256: ${expectedSha}\n\n`;
  let body = rawContent;
  if (rawContent.startsWith(headerPrefix)) {
    body = rawContent.slice(headerPrefix.length);
  } else {
    const sepIdx = rawContent.indexOf("\n\n");
    if (rawContent.startsWith("URL: ") && sepIdx >= 0) {
      body = rawContent.slice(sepIdx + 2);
    }
  }
  const actualSha = createHash("sha256").update(body, "utf8").digest("hex");
  if (actualSha !== expectedSha) return null;
  const refStr = typeof row.ref === "string" ? row.ref.trim() : "";
  const sourceId =
    (typeof meta.sourceId === "string" && meta.sourceId.trim()) ||
    (refStr.startsWith("source:") ? refStr.slice(7).trim() : "") ||
    `src_${expectedSha.slice(0, 12)}`;
  const title =
    (typeof row.title === "string" && row.title.trim()) ||
    (typeof meta.title === "string" && meta.title.trim()) ||
    url;
  const fetchedAt =
    typeof meta.fetchedAt === "number" && Number.isFinite(meta.fetchedAt)
      ? Math.trunc(meta.fetchedAt)
      : typeof row.updatedAt === "string" && Number.isFinite(Date.parse(row.updatedAt))
        ? Date.parse(row.updatedAt)
        : 0;
  const bytes =
    typeof meta.bytes === "number" && Number.isFinite(meta.bytes) && meta.bytes >= 0
      ? Math.trunc(meta.bytes)
      : Buffer.byteLength(body, "utf8");
  const contentType = typeof meta.contentType === "string" ? meta.contentType.trim() : "";
  const ext = typeof meta.ext === "string" && meta.ext.trim() ? meta.ext.trim() : "txt";
  return {
    sourceId,
    url,
    title: title.slice(0, 300),
    text: body,
    ...(contentType ? { contentType } : {}),
    ext,
    sha256: expectedSha,
    fetchedAt,
    bytes,
  };
}

function stringifyBoundedResearchToolPayload(
  obj: Record<string, unknown>,
  shrinkField: "markdown" | "dossier",
): string {
  let encoded = JSON.stringify(obj);
  if (utf8ByteLength(encoded) <= MAX_EXTENSION_TOOL_OUTPUT_BYTES) return encoded;
  const rawVal = obj[shrinkField];
  if (typeof rawVal !== "string" || rawVal.length === 0) {
    return sliceUtf8HeadTail(encoded, MAX_EXTENSION_TOOL_OUTPUT_BYTES);
  }
  const emptyObj: Record<string, unknown> = { ...obj, [shrinkField]: "", truncated: true };
  const overhead = utf8ByteLength(JSON.stringify(emptyObj));
  let budget = Math.max(0, MAX_EXTENSION_TOOL_OUTPUT_BYTES - overhead - 32);
  let candidate = rawVal;
  for (let i = 0; i < 6 && utf8ByteLength(encoded) > MAX_EXTENSION_TOOL_OUTPUT_BYTES; i += 1) {
    candidate = budget > 0 ? sliceUtf8HeadTail(candidate, budget) : "";
    encoded = JSON.stringify({ ...obj, [shrinkField]: candidate, truncated: true });
    const over = utf8ByteLength(encoded) - MAX_EXTENSION_TOOL_OUTPUT_BYTES;
    if (over <= 0) return encoded;
    budget = Math.max(0, Math.floor(utf8ByteLength(candidate) - over - 64));
  }
  return utf8ByteLength(encoded) <= MAX_EXTENSION_TOOL_OUTPUT_BYTES
    ? encoded
    : sliceUtf8HeadTail(encoded, MAX_EXTENSION_TOOL_OUTPUT_BYTES);
}

function isPublicHttpUrlString(raw: unknown): raw is string {
  return typeof raw === "string" && /^https?:\/\//i.test(raw.trim());
}

/**
 * Wraps `web_fetch` and `web_research` tools in Research mode so pages fetched over Control's
 * SSRF-safe web plugin are automatically admitted into Control's research source archive and
 * returned with `archivedSourceId` for `read_source` / `record_citation` and air-gapped Reviewer.
 */
export function wrapResearchWebTools(
  tools: readonly HarnessTool[],
  opts: R<{
    archiveSource?: ResearchArchiveSourceFn;
    now?: () => number;
  }>,
): readonly HarnessTool[] {
  const archiveSource = opts.archiveSource;
  if (!archiveSource) return tools;
  const now = opts.now ?? (() => Date.now());
  return tools.map((tool) => {
    if (tool.name !== "web_fetch" && tool.name !== "web_research") return tool;
    return {
      ...tool,
      async execute(input, ctx) {
        const rawOut = await tool.execute(input, ctx);
        if (typeof rawOut !== "string") return rawOut;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawOut);
        } catch {
          return rawOut;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return rawOut;
        const obj = { ...(parsed as Record<string, unknown>) };

        if (tool.name === "web_fetch") {
          const url = isPublicHttpUrlString(obj.finalUrl)
            ? obj.finalUrl.trim()
            : isPublicHttpUrlString(obj.url)
              ? obj.url.trim()
              : "";
          const rawMarkdown = typeof obj.markdown === "string" ? obj.markdown : "";
          const cleanMarkdown = rawMarkdown.replace(WEB_FETCH_TRUNC_TRAILER_RE, "").trim();
          if (!url || !cleanMarkdown) return rawOut;
          const src = createArchivedSourceFromContent({
            url,
            ...(typeof obj.title === "string" && obj.title.trim() ? { title: obj.title } : {}),
            rawText: cleanMarkdown,
            contentType:
              typeof obj.contentType === "string" && obj.contentType.trim()
                ? obj.contentType
                : "text/markdown",
            fetchedAt: now(),
          });
          const res = await archiveSource(src, "web_fetch");
          if (res.capacityReached) {
            obj.archiveNotice = `Research source archive capacity reached (${MAX_ARCHIVED_SOURCES_PER_RUN} sources); page not admitted to archive.`;
          } else {
            obj.archivedSourceId = res.sourceId;
            obj.archiveNotice =
              "Archived in Control research archive; you and Reviewer can inspect it via list_sources/read_source and cite verbatim quotes via record_citation.";
          }
          return stringifyBoundedResearchToolPayload(obj, "markdown");
        }

        // web_research: archive every fetched source in `sources[]`
        if (Array.isArray(obj.sources)) {
          let capacityHit = false;
          const nextSources: unknown[] = [];
          for (const entry of obj.sources) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              nextSources.push(entry);
              continue;
            }
            const item = { ...(entry as Record<string, unknown>) };
            const url = isPublicHttpUrlString(item.finalUrl)
              ? item.finalUrl.trim()
              : isPublicHttpUrlString(item.url)
                ? item.url.trim()
                : "";
            const rawExcerpt = typeof item.excerpt === "string" ? item.excerpt : "";
            const cleanExcerpt = rawExcerpt.replace(WEB_FETCH_TRUNC_TRAILER_RE, "").trim();
            if (url && cleanExcerpt) {
              const src = createArchivedSourceFromContent({
                url,
                ...(typeof item.title === "string" && item.title.trim()
                  ? { title: item.title }
                  : {}),
                rawText: cleanExcerpt,
                contentType: "text/markdown",
                fetchedAt: now(),
              });
              const res = await archiveSource(src, "web_research");
              if (res.capacityReached) {
                capacityHit = true;
              } else {
                item.archivedSourceId = res.sourceId;
              }
            }
            nextSources.push(item);
          }
          obj.sources = nextSources;
          obj.archiveNotice = capacityHit
            ? `Research source archive capacity reached (${MAX_ARCHIVED_SOURCES_PER_RUN} sources); some pages were not admitted.`
            : "Fetched sources archived in Control research archive; cite verbatim excerpts via record_citation using each source's archivedSourceId.";
          return stringifyBoundedResearchToolPayload(obj, "dossier");
        }
        return rawOut;
      },
    };
  });
}

export async function fetchAndArchiveSeeds(seeds: readonly string[], opts?: FetchSeedsOptions) {
  const { fetch: baseFetch, resolveHost, allowHosts, maxRedirects } = opts ?? {};
  const safeFetch = createSsrfSafeFetch({ baseFetch, resolveHost, allowHosts, maxRedirects });
  const [maxBytes, now] = [opts?.maxBytes ?? 512 * 1024, opts?.now ?? (() => Date.now())];
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const [archived, blocked]: [ArchivedSource[], BlockedSeed[]] = [[], []];
  for (const url of seeds) {
    const ac = new AbortController();
    const msg = `Seed fetch timed out (${timeoutMs}ms)`;
    const timer = setTimeout(() => ac.abort(new Error(msg)), timeoutMs);
    const sig = opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
    try {
      const res = await safeFetch(url, { signal: sig });
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        blocked.push({ url, reason: `HTTP ${res.status}` });
        continue;
      }
      const { text: raw, bytes } = await readBoundedText(res, maxBytes, sig);
      const contentType = res.headers.get("content-type") ?? "";
      archived.push(
        createArchivedSourceFromContent({
          url,
          rawText: raw,
          contentType,
          fetchedAt: now(),
          bytes,
        }),
      );
    } catch (e) {
      blocked.push({ url, reason: e instanceof Error ? e.message : String(e) });
    } finally {
      clearTimeout(timer);
    }
  }
  return { archived, blocked };
}
export function verifyQuote(sourceText: string, quote: string): boolean {
  const q = normWs(quote);
  return q.length >= 8 && normWs(sourceText).includes(q);
}
type Srcs = readonly ArchivedSource[];
export function verifyCitations(sources: Srcs, claims: readonly ResearchCitation[]) {
  const byId = new Map(sources.map((s) => [s.sourceId, s]));
  const [verified, rejected]: [VerifiedCitation[], RejectedCitation[]] = [[], []];
  for (const c of claims) {
    const src = byId.get(c.sourceId);
    const reason = !src
      ? `Unknown sourceId: ${c.sourceId}`
      : normWs(c.quote).length < 8
        ? "Quote shorter than 8 characters"
        : !verifyQuote(src.text, c.quote)
          ? "Quote not verbatim in source"
          : null;
    if (reason || !src) rejected.push({ ...c, reason: reason ?? "Invalid citation" });
    else verified.push({ ...c, url: src.url, title: src.title });
  }
  return { verified, rejected };
}
export function synthesizeResearchReport(input: ResearchReportInput): string {
  const lines = [`# Research Report: ${input.topic}`];
  if (input.thesis?.trim()) {
    lines.push("", "## Thesis", input.thesis.trim());
  }
  lines.push("", "## Questions");
  for (const q of input.questions) {
    if (typeof q === "string") {
      lines.push(`- ${q}`);
    } else {
      const gradeTag = q.grade ? ` [${q.grade}]` : "";
      lines.push(`- **${q.id}**${gradeTag}: ${q.text}`);
    }
  }
  lines.push("", "## Hypotheses");
  for (const r of input.rounds) {
    const flag = r.status === "stalled" ? " [STALLED: oscillation]" : "";
    const meta = `decision: \`${r.decision}\`, certainty: \`${r.certainty}\``;
    lines.push(`- **${r.hypothesisId}** (${r.status}${flag}) — ${meta}: ${r.summary}`);
  }
  lines.push("", "## Verified Evidence");
  if (!input.verifiedQuotes.length) lines.push("- No verified quotes recorded.");
  for (const q of input.verifiedQuotes)
    lines.push(`- [${q.sourceId}]${q.claim ? ` — ${q.claim}` : ""}`, `  > "${normWs(q.quote)}"`);
  lines.push("", "## Archived Sources");
  for (const s of input.sources)
    lines.push(`- \`${s.sourceId}\` — ${s.title} (${s.url}, sha256:${s.sha256.slice(0, 12)})`);
  return `${lines.join("\n")}\n`;
}

/**
 * Builds the atomic structured Git tree for a Research campaign synthesis commit (REQ-099):
 * - `paper/README.md`
 * - `paper/questions/<questionId>-<slug>.md`
 * - `notes/rounds/*.md`
 * - `notes/teacher/*.md`
 * - `sources/index.json`, `sources/raw/<sourceId>.<ext>`, `sources/extracted/<sourceId>.txt`
 * - `data/citations.jsonl`, `data/ideas.jsonl`
 * - `handoff/campaign-output.v1.json` (when provided)
 */
export function buildResearchGitTree(
  input: ResearchGitTreeInput,
): Readonly<Record<string, string>> {
  const files: Record<string, string> = {};
  const questions: readonly ResearchQuestionSpec[] = input.questions.length
    ? input.questions
    : [
        {
          id: "q1",
          text: input.topic,
          kind: "question",
          grade: "unanswered",
        },
      ];

  const mainReport =
    input.report ??
    synthesizeResearchReport({
      topic: input.topic,
      ...(input.thesis ? { thesis: input.thesis } : {}),
      questions,
      sources: input.sources,
      verifiedQuotes: input.verifiedQuotes,
      rounds: input.rounds,
    });
  files["paper/README.md"] = mainReport;

  // Per-question sub-papers: paper/questions/<questionId>-<slug>.md
  const hyps = input.run.hypotheses;
  questions.forEach((q, idx) => {
    const safeId = slugifyResearchSegment(q.id, `q${idx + 1}`);
    const slug = slugifyResearchSegment(q.text, "question");
    const hyp = hyps[q.id] ?? hyps[`hyp-${idx + 1}`];
    const qLines = [
      `# ${q.id}: ${q.text}`,
      "",
      `- **Kind:** \`${q.kind ?? "question"}\``,
      `- **Grade:** \`${q.grade ?? "unanswered"}\``,
      ...(q.targetGrade ? [`- **Target Grade:** \`${q.targetGrade}\``] : []),
      ...(q.proposedBy ? [`- **Proposed By:** ${q.proposedBy}`] : []),
      "",
      "## Investigation History",
    ];
    if (hyp?.history.length) {
      hyp.history.forEach((entry, rIdx) => {
        qLines.push(
          `### Round ${rIdx + 1} (${entry.decision}, certainty=${entry.certainty})`,
          "",
          entry.summary,
          "",
        );
      });
    } else {
      qLines.push("No investigation rounds recorded yet.", "");
    }
    qLines.push("## Verified Citations");
    if (input.verifiedQuotes.length === 0) {
      qLines.push("- No verified quotes recorded.");
    } else {
      for (const vq of input.verifiedQuotes) {
        qLines.push(`- [${vq.sourceId}]${vq.claim ? ` ${vq.claim}` : ""}: > "${normWs(vq.quote)}"`);
      }
    }
    files[`paper/questions/${safeId}-${slug}.md`] = `${qLines.join("\n")}\n`;
  });

  // Round notes: notes/rounds/*.md
  const hypEntries = Object.values(hyps);
  if (hypEntries.length === 0) {
    files["notes/rounds/summary.md"] = "# Research Rounds\n\nNo hypothesis rounds recorded.\n";
  } else {
    for (const hyp of hypEntries) {
      const safeHid = slugifyResearchSegment(hyp.hypothesisId, "hyp");
      const rLines = [`# Round Notes: ${hyp.hypothesisId} (${hyp.status})`, ""];
      if (!hyp.history.length) {
        rLines.push("No rounds recorded.");
      } else {
        hyp.history.forEach((entry, rIdx) => {
          rLines.push(
            `## Round ${rIdx + 1}`,
            `- Decision: \`${entry.decision}\``,
            `- Certainty: \`${entry.certainty}\``,
            `- Recorded At: ${new Date(entry.recordedAt).toISOString()}`,
            "",
            entry.summary,
            "",
          );
        });
      }
      files[`notes/rounds/${safeHid}.md`] = `${rLines.join("\n")}\n`;
    }
  }

  // Teacher notes: notes/teacher/*.md
  const teacherDirectives = input.run.activeDirectives.filter((d) => d.sourceRole === "teacher");
  if (input.teacherNotes?.length) {
    for (const note of input.teacherNotes) {
      const safeNid = slugifyResearchSegment(note.id, "note");
      files[`notes/teacher/${safeNid}.md`] = `# ${note.title}\n\n${note.content.trim()}\n`;
    }
  } else {
    const tLines = ["# Teacher Oversight Notes", ""];
    if (teacherDirectives.length === 0) {
      tLines.push("No teacher directives recorded for this run.");
    } else {
      for (const d of teacherDirectives) {
        tLines.push(`- **[${d.id}] (${d.kind}):** ${d.instruction}`);
      }
    }
    files["notes/teacher/directives.md"] = `${tLines.join("\n")}\n`;
  }

  // Sources index, raw archives, and extracted text
  const sourceIndex = {
    runId: input.run.runId,
    archived: input.sources.map((s) => ({
      sourceId: s.sourceId,
      url: s.url,
      title: s.title,
      sha256: s.sha256,
      fetchedAt: s.fetchedAt,
      bytes: s.bytes,
      ext: s.ext ?? "txt",
      ...(s.contentType ? { contentType: s.contentType } : {}),
    })),
    blocked: input.blocked.map((b) => ({ url: b.url, reason: b.reason })),
  };
  files["sources/index.json"] = `${JSON.stringify(sourceIndex, null, 2)}\n`;
  for (const s of input.sources) {
    const safeSid = slugifyResearchSegment(s.sourceId, "source");
    const ext = (s.ext ?? "txt").replace(/[^a-z0-9]/gi, "").toLowerCase() || "txt";
    files[`sources/raw/${safeSid}.${ext}`] = s.rawText ?? s.text;
    files[`sources/extracted/${safeSid}.txt`] = s.text;
  }

  // JSONL data files: data/citations.jsonl and data/ideas.jsonl
  const citationLines = [
    ...input.verifiedQuotes.map((c) => JSON.stringify({ status: "verified", ...c })),
    ...input.rejectedQuotes.map((c) => JSON.stringify({ status: "rejected", ...c })),
  ];
  files["data/citations.jsonl"] = citationLines.length ? `${citationLines.join("\n")}\n` : "";

  const ideaLines = (input.ideas ?? []).map((idea) => JSON.stringify(idea));
  files["data/ideas.jsonl"] = ideaLines.length ? `${ideaLines.join("\n")}\n` : "";

  if (input.handoff) {
    files[CAMPAIGN_HANDOFF_V1_PATH] = `${JSON.stringify(input.handoff, null, 2)}\n`;
  }

  return files;
}
