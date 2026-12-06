import { createHash } from "node:crypto";
import type { Certainty, ResearchDecision, RunConfig } from "@thermite/core/machine";
import { createSsrfSafeFetch, type ResolveHost } from "../walls/index.ts";

type R<T> = Readonly<T>;
type Src1 = { sourceId: string; url: string; title: string; text: string };
export type ArchivedSource = R<Src1 & { sha256: string; fetchedAt: number; bytes: number }>;
export type BlockedSeed = R<{ url: string; reason: string }>;
type F1 = { fetch?: typeof fetch; resolveHost?: ResolveHost; allowHosts?: readonly string[] };
type F2 = { maxBytes?: number; maxRedirects?: number; timeoutMs?: number; signal?: AbortSignal };
export type FetchSeedsOptions = R<F1 & F2 & { now?: () => number }>;
export type ResearchCitation = R<{ sourceId: string; quote: string; claim?: string }>;
export type VerifiedCitation = ResearchCitation & R<{ url: string; title: string }>;
export type RejectedCitation = ResearchCitation & R<{ reason: string }>;
type Rnd1 = { hypothesisId: string; status: string; decision: ResearchDecision };
export type ResearchReportRound = R<Rnd1 & { certainty: Certainty; summary: string }>;
type Rep1 = { topic: string; questions: readonly string[]; sources: readonly ArchivedSource[] };
type Rep2 = { verifiedQuotes: readonly VerifiedCitation[]; rounds: readonly ResearchReportRound[] };
export type ResearchReportInput = R<Rep1 & Rep2>;
export type ResearchLanePlan = R<{
  laneId: string;
  hypothesisId: string;
  question: string;
  stance?: string;
  modelKey?: string;
}>;

const ADVERSARIAL_STANCES = [
  "Primary investigation (advocate): build the strongest evidence-backed case using verbatim primary quotes.",
  "Skeptical counter-evidence & edge cases (skeptic): actively search archived sources for contradictions, caveats, and failure modes.",
  "Alternative framing & synthesis check: test competing explanations and boundary conditions from the archived evidence.",
] as const;

export function planResearchLanes(
  manifest: R<{ topic?: string; name?: string; questions?: readonly string[] }>,
  runConfig?: RunConfig,
): readonly ResearchLanePlan[] {
  const topic = manifest.topic?.trim() || manifest.name?.trim() || "Research topic";
  const questions = (manifest.questions ?? []).map((q) => q.trim()).filter(Boolean);
  const configuredLaneKeys = Object.keys(runConfig?.models?.lanes ?? {}).filter(
    (k) => k !== "synthesis",
  );
  if (questions.length >= 2) {
    return questions.map((question, i) => {
      const hypothesisId = `hyp-${i + 1}`;
      const modelKey = configuredLaneKeys.includes(hypothesisId)
        ? hypothesisId
        : configuredLaneKeys[i];
      return {
        laneId: hypothesisId,
        hypothesisId,
        question,
        ...(modelKey ? { modelKey } : {}),
      };
    });
  }
  const singleQuestion = questions[0] ?? topic;
  if (configuredLaneKeys.length >= 2) {
    return configuredLaneKeys.map((key, i) => ({
      laneId: key,
      hypothesisId: key,
      question: singleQuestion,
      stance: ADVERSARIAL_STANCES[i % ADVERSARIAL_STANCES.length],
      modelKey: key,
    }));
  }
  return [
    {
      laneId: "hyp-1",
      hypothesisId: "hyp-1",
      question: singleQuestion,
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
const dec = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENT[m] ?? m);
const normWs = (s: string) => s.replace(/\s+/g, " ").trim();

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
export async function fetchAndArchiveSeeds(seeds: readonly string[], opts?: FetchSeedsOptions) {
  const { fetch: baseFetch, resolveHost, allowHosts, maxRedirects } = opts ?? {};
  const safeFetch = createSsrfSafeFetch({ baseFetch, resolveHost, allowHosts, maxRedirects });
  const [maxBytes, now] = [opts?.maxBytes ?? 512 * 1024, opts?.now ?? (() => Date.now())];
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const [archived, blocked]: [ArchivedSource[], BlockedSeed[]] = [[], []];
  const htmlRe = /^\s*<(?:!doctype|html|head|body|article|div|p)\b/i;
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
      const isHtml = (res.headers.get("content-type") ?? "").toLowerCase().includes("html");
      const parsed =
        isHtml || htmlRe.test(raw) ? stripHtmlToText(raw, url) : { title: url, text: normWs(raw) };
      const sha256 = createHash("sha256").update(parsed.text, "utf8").digest("hex");
      const meta = { sourceId: `src_${sha256.slice(0, 12)}`, url, ...parsed };
      archived.push({ ...meta, sha256, fetchedAt: now(), bytes });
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
  const lines = [`# Research Report: ${input.topic}`, "", "## Questions"];
  for (const q of input.questions) lines.push(`- ${q}`);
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
