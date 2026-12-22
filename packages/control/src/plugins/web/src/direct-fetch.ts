import { createHash } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import { REDACTED_MARKER, scrubLogText } from "@thermite/core/telemetry";
import { assertPublicUrl, createSsrfSafeFetch, type ResolveHost } from "../../../walls/ssrf.ts";
import {
  DEFAULT_FETCH_MAX_CHARS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_ALLOWED_BODY_BYTES,
  MAX_FETCH_MAX_CHARS,
} from "./catalog.ts";

export type DirectFetchOptions = Readonly<{
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxChars?: number;
  format?: "markdown" | "text";
  onlyMainContent?: boolean;
  allowDomains?: readonly string[];
  allowDomainTiers?: readonly (readonly string[] | undefined)[];
  blockDomains?: readonly string[];
  signal?: AbortSignal;
}>;

export type DirectFetchResult = Readonly<{
  url: string;
  finalUrl: string;
  title: string;
  contentType: string;
  truncated: boolean;
  sha256: string;
  markdown: string;
  bytesRead: number;
}>;

const QUERY_SECRET_RE =
  /([?&](?:api_key|apikey|access_token|token|key|subscription_key|auth)=)[^&\s"'#<>]+/gi;
const AUTH_SCHEME_RE = /(\b(?:Bot|Bearer)\s+)(?!\[REDACTED\])[^\s"',;}{]+/gi;
const HEADER_SECRET_RE =
  /(\b(?:x-subscription-token|x-api-key|api-key)\s*[:=]\s*)(?!\[REDACTED\])["']?[^\s"',;}{]+["']?/gi;

export function redactWebSecrets(
  text: string,
  knownSecrets?: readonly (string | null | undefined)[],
): string {
  if (!text) return text;
  let out = scrubLogText(text)
    .replace(QUERY_SECRET_RE, `$1${REDACTED_MARKER}`)
    .replace(AUTH_SCHEME_RE, `$1${REDACTED_MARKER}`)
    .replace(HEADER_SECRET_RE, `$1${REDACTED_MARKER}`);
  if (knownSecrets) {
    for (const raw of knownSecrets) {
      const secret = raw?.trim();
      if (!secret || secret.length < 4) continue;
      if (out.includes(secret)) {
        out = out.replaceAll(secret, REDACTED_MARKER);
      }
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && out.includes(encoded)) {
        out = out.replaceAll(encoded, REDACTED_MARKER);
      }
    }
  }
  return out;
}

function normHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

export function domainMatchesPattern(hostname: string, pattern: string): boolean {
  const host = normHost(hostname);
  const pat = normHost(pattern).replace(/^\*\./, "");
  if (!host || !pat) return false;
  return host === pat || host.endsWith(`.${pat}`);
}

export function normalizeDomainPatterns(raw?: readonly string[]): readonly string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = normHost(item)
      .replace(/^\*\./, "")
      .replace(/^\.+|\.+$/g, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Computes the exact logical intersection (AND) across hierarchical domain allowlist tiers
 * (workspace -> campaign -> caller), filtering out patterns completely shadowed by `blockDomains`.
 * Because DNS suffix subtrees are nested or disjoint, every pair `(a, b)` intersects to `a`
 * (if `a` is inside `b`), `b` (if `b` is inside `a`), or empty.
 */
export function intersectAllowDomainTiers(
  tiers: readonly (readonly string[] | undefined)[],
  blockDomains?: readonly string[],
): Readonly<{ constrained: boolean; domains: readonly string[] }> {
  const nonEmpty = tiers
    .map((tier) => normalizeDomainPatterns(tier))
    .filter((tier) => tier.length > 0);
  if (nonEmpty.length === 0) {
    return Object.freeze({ constrained: false, domains: Object.freeze([]) });
  }
  let current: readonly string[] = nonEmpty[0] ?? [];
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const nextTier = nonEmpty[i] ?? [];
    const intersected: string[] = [];
    const seen = new Set<string>();
    for (const a of current) {
      for (const b of nextTier) {
        let narrowed: string | null = null;
        if (domainMatchesPattern(a, b)) narrowed = a;
        else if (domainMatchesPattern(b, a)) narrowed = b;
        if (narrowed && !seen.has(narrowed)) {
          seen.add(narrowed);
          intersected.push(narrowed);
        }
      }
    }
    current = intersected;
    if (current.length === 0) break;
  }
  const blocked = normalizeDomainPatterns(blockDomains);
  if (blocked.length > 0 && current.length > 0) {
    current = current.filter((d) => !blocked.some((b) => domainMatchesPattern(d, b)));
  }
  return Object.freeze({ constrained: true, domains: Object.freeze(current) });
}

export function assertDomainPolicy(
  hostname: string,
  allowDomains?: readonly string[],
  blockDomains?: readonly string[],
  allowDomainTiers?: readonly (readonly string[] | undefined)[],
): void {
  const host = normHost(hostname);
  const blocked = normalizeDomainPatterns(blockDomains);
  if (blocked.length > 0) {
    for (const item of blocked) {
      if (domainMatchesPattern(host, item)) {
        throw new ThermiteError("FORBIDDEN", `Domain "${host}" is blocked by web domain policy.`);
      }
    }
  }
  const tiers = [
    ...(allowDomains && allowDomains.length > 0 ? [allowDomains] : []),
    ...(allowDomainTiers ?? []),
  ]
    .map((t) => normalizeDomainPatterns(t))
    .filter((t) => t.length > 0);

  for (const tier of tiers) {
    const allowed = tier.some((pat) => domainMatchesPattern(host, pat));
    if (!allowed) {
      throw new ThermiteError("FORBIDDEN", `Domain "${host}" is not in the web domain allowlist.`);
    }
  }
}

/**
 * Defense-in-depth target URL validation run BEFORE every fetch — including before forwarding
 * any agent-supplied target URL to `firecrawl-local` or cloud extractors.
 */
export async function assertSafeTargetUrl(
  rawUrl: string,
  opts?: Readonly<{
    resolveHost?: ResolveHost;
    allowDomains?: readonly string[];
    allowDomainTiers?: readonly (readonly string[] | undefined)[];
    blockDomains?: readonly string[];
  }>,
): Promise<Readonly<{ url: URL; addresses: readonly string[] }>> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Target URL must be a non-empty string (<= 4096 chars).",
    );
  }
  const parsed = URL.parse(trimmed);
  if (!parsed) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid target URL: "${trimmed.slice(0, 120)}".`);
  }
  if (parsed.username || parsed.password) {
    throw new ThermiteError("FORBIDDEN", "Target URL must not contain embedded credentials.");
  }
  const checked = await assertPublicUrl(parsed, opts?.resolveHost);
  assertDomainPolicy(
    checked.url.hostname,
    opts?.allowDomains,
    opts?.blockDomains,
    opts?.allowDomainTiers,
  );
  return checked;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&ndash;": "–",
  "&mdash;": "—",
  "&hellip;": "…",
  "&copy;": "©",
  "&trade;": "™",
});

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp|ndash|mdash|hellip|copy|trade);/gi, (m) => {
      return NAMED_ENTITIES[m.toLowerCase()] ?? m;
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function resolveLinkHref(rawHref: string, baseUrl: string): string | null {
  const clean = decodeHtmlEntities(rawHref).trim();
  if (!clean || clean.startsWith("#")) return null;
  if (/^(?:javascript|data|vbscript):/i.test(clean)) return null;
  try {
    const resolved = new URL(clean, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

function convertHtmlTableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  for (const rm of tableHtml.matchAll(rowRe)) {
    const cells: string[] = [];
    const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
    for (const cm of (rm[1] ?? "").matchAll(cellRe)) {
      const text = stripTags(cm[1] ?? "").replace(/\|/g, "\\|");
      cells.push(text);
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? "").join(" | ");
  const header = rows[0] ?? [];
  const sep = Array.from({ length: colCount }, () => "---").join(" | ");
  const body = rows.slice(1);
  return [`| ${pad(header)} |`, `| ${sep} |`, ...body.map((r) => `| ${pad(r)} |`)].join("\n");
}

/**
 * Lightweight, zero-dependency semantic HTML-to-Markdown converter preserving headings, fenced
 * code blocks, inline code, links, lists, blockquotes, and tables while stripping chrome.
 */
export function htmlToMarkdown(
  rawHtml: string,
  baseUrl: string,
  opts?: Readonly<{ onlyMainContent?: boolean }>,
): Readonly<{ title: string; markdown: string }> {
  const onlyMain = opts?.onlyMainContent !== false;
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
  const title = (titleMatch?.[1] ? stripTags(titleMatch[1]) : "") || baseUrl;

  let body = rawHtml;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(rawHtml);
  if (bodyMatch?.[1]) body = bodyMatch[1];

  // Remove non-content elements & comments first
  body = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      /<(script|style|noscript|template|svg|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi,
      " ",
    );

  if (onlyMain) {
    const mainMatch =
      /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body) ??
      /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(body);
    if (mainMatch?.[1] && stripTags(mainMatch[1]).length >= 80) {
      body = mainMatch[1];
    }
    body = body.replace(/<(nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  }

  // Extract <pre> blocks first so code formatting and indentation stay intact
  const placeholders: string[] = [];
  const stash = (value: string): string => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `\n\n__THERMITE_BLOCK_${idx}__\n\n`;
  };

  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const langMatch =
      /<code\b[^>]*class=["'][^"']*(?:language|lang)-([a-z0-9_+-]+)[^"']*["']/i.exec(inner);
    const lang = langMatch?.[1] ?? "";
    const codeText = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
    return stash(`\`\`\`${lang}\n${codeText}\n\`\`\``);
  });

  // Extract <table> blocks into Markdown tables
  body = body.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (m) => {
    const mdTable = convertHtmlTableToMarkdown(m);
    return mdTable ? stash(mdTable) : "";
  });

  // Headings h1..h6
  body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
    const text = stripTags(inner);
    return text ? `\n\n${"#".repeat(Number(lvl))} ${text}\n\n` : "";
  });

  // Links <a href="...">text</a>
  body = body.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => {
      const label = stripTags(inner);
      const resolved = resolveLinkHref(href, baseUrl);
      if (!label) return resolved ? `<${resolved}>` : "";
      return resolved ? `[${label}](${resolved})` : label;
    },
  );

  // Inline formatting
  body = body
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
      if (!text) return "";
      const fence = text.includes("`") ? "``" : "`";
      return `${fence}${text}${fence}`;
    })
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
      const text = stripTags(inner);
      return text ? `**${text}**` : "";
    })
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
      const text = stripTags(inner);
      return text ? `*${text}*` : "";
    });

  // Blockquotes, list items, breaks, rules, paragraphs
  body = body
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const lines = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " "))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return lines.length > 0 ? `\n\n${lines.map((l) => `> ${l}`).join("\n")}\n\n` : "";
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
      return text ? `\n- ${text}` : "";
    })
    .replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|ul|ol|dl|dt|dd|figure|figcaption)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");

  body = decodeHtmlEntities(body)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  for (let i = 0; i < placeholders.length; i += 1) {
    body = body.replace(`__THERMITE_BLOCK_${i}__`, placeholders[i] ?? "");
  }

  return Object.freeze({
    title,
    markdown: body.replace(/\n{3,}/g, "\n\n").trim(),
  });
}

function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("image/") ||
    lower.startsWith("video/") ||
    lower.startsWith("audio/") ||
    lower.startsWith("font/") ||
    lower.includes("application/octet-stream") ||
    lower.includes("application/zip") ||
    lower.includes("application/gzip") ||
    lower.includes("application/x-tar")
  );
}

export async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Readonly<{ text: string; bytesRead: number; byteTruncated: boolean }>> {
  const limit = Math.min(MAX_ALLOWED_BODY_BYTES, Math.max(1024, Math.floor(maxBytes)));
  if (signal?.aborted) {
    await res.body?.cancel().catch(() => undefined);
    throw signal.reason ?? new ThermiteError("CONFLICT", "Web fetch aborted.");
  }
  if (!res.body) {
    const raw = Buffer.from(await res.arrayBuffer());
    const byteTruncated = raw.byteLength > limit;
    const slice = byteTruncated ? raw.subarray(0, limit) : raw;
    return {
      text: slice.toString("utf8"),
      bytesRead: slice.byteLength,
      byteTruncated,
    };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let byteTruncated = false;
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, rej) => {
        onAbort = () => {
          rej(signal.reason ?? new ThermiteError("CONFLICT", "Web fetch timed out or aborted."));
          void reader.cancel().catch(() => undefined);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;
  abortPromise?.catch(() => undefined);

  try {
    while (total < limit) {
      const readP = reader.read();
      if (abortPromise) readP.catch(() => undefined);
      const step = await (abortPromise ? Promise.race([readP, abortPromise]) : readP);
      if (signal?.aborted) {
        throw signal.reason ?? new ThermiteError("CONFLICT", "Web fetch timed out or aborted.");
      }
      if (step.done || !step.value) break;
      const remaining = limit - total;
      if (step.value.byteLength > remaining) {
        chunks.push(step.value.subarray(0, remaining));
        total += remaining;
        byteTruncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(step.value);
      total += step.value.byteLength;
      if (total >= limit) {
        const peekP = reader.read();
        if (abortPromise) peekP.catch(() => undefined);
        const peek = await (abortPromise ? Promise.race([peekP, abortPromise]) : peekP);
        if (!peek.done) {
          byteTruncated = true;
          await reader.cancel().catch(() => undefined);
        }
        break;
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  return {
    text: Buffer.concat(chunks, total).toString("utf8"),
    bytesRead: total,
    byteTruncated,
  };
}

/**
 * Always-on built-in SSRF-safe Direct Fetch: validates target URL & every redirect hop with
 * `assertPublicUrl`, enforces domain allow/blocklists, streams at most `<= 2 MiB`, and converts
 * HTML to clean LLM-ready Markdown.
 */
export async function directFetchMarkdown(
  rawUrl: string,
  opts?: DirectFetchOptions,
): Promise<DirectFetchResult> {
  const checked = await assertSafeTargetUrl(rawUrl, {
    resolveHost: opts?.resolveHost,
    allowDomains: opts?.allowDomains,
    allowDomainTiers: opts?.allowDomainTiers,
    blockDomains: opts?.blockDomains,
  });

  const timeoutMs = Math.min(
    60_000,
    Math.max(1_000, Math.floor(opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)),
  );
  const maxBodyBytes = Math.min(
    MAX_ALLOWED_BODY_BYTES,
    Math.max(16 * 1024, Math.floor(opts?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES)),
  );
  const maxChars = Math.min(
    MAX_FETCH_MAX_CHARS,
    Math.max(500, Math.floor(opts?.maxChars ?? DEFAULT_FETCH_MAX_CHARS)),
  );

  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const combinedSig = opts?.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig;

  const safeFetch = createSsrfSafeFetch({
    baseFetch: opts?.baseFetch,
    resolveHost: opts?.resolveHost,
    maxRedirects: 5,
  });

  const res = await safeFetch(checked.url.toString(), {
    method: "GET",
    headers: {
      accept: "text/markdown, text/html;q=0.9, application/json;q=0.8, text/plain;q=0.7",
      "user-agent": "Thermite-Web/1.0 (+https://usethermite.com)",
    },
    signal: combinedSig,
  });

  const finalUrl = res.url && URL.parse(res.url) ? res.url : checked.url.toString();
  const finalParsed = URL.parse(finalUrl);
  if (finalParsed) {
    assertDomainPolicy(
      finalParsed.hostname,
      opts?.allowDomains,
      opts?.blockDomains,
      opts?.allowDomainTiers,
    );
  }

  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError("INTERNAL", `Direct fetch failed with HTTP ${res.status}.`, {
      status: res.status,
      providerId: "direct",
    });
  }

  const contentType =
    (res.headers.get("content-type") ?? "text/plain").split(";")[0]?.trim() || "text/plain";
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("application/pdf")) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "PDF documents require Firecrawl Local or a cloud extractor provider (Direct Fetch supports HTML, Markdown, JSON, and plain text).",
    );
  }
  if (isBinaryContentType(lowerCt)) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Unsupported binary content type "${contentType}" for Direct Fetch.`,
    );
  }

  const {
    text: rawBody,
    bytesRead,
    byteTruncated,
  } = await readBoundedResponseText(res, maxBodyBytes, combinedSig);

  let title = finalUrl;
  let fullContent: string;
  const looksHtml =
    lowerCt.includes("html") ||
    /^\s*<(?:!doctype|html|head|body|article|main|div|p)\b/i.test(rawBody);

  if (looksHtml) {
    const converted = htmlToMarkdown(rawBody, finalUrl, {
      onlyMainContent: opts?.onlyMainContent,
    });
    title = converted.title;
    fullContent =
      opts?.format === "text"
        ? converted.markdown
            .replace(/[#*`[\]()>_-]{1,}/g, " ")
            .replace(/\s+/g, " ")
            .trim()
        : converted.markdown;
  } else if (lowerCt.includes("json")) {
    try {
      const pretty = JSON.stringify(JSON.parse(rawBody), null, 2);
      fullContent = opts?.format === "text" ? pretty : `\`\`\`json\n${pretty}\n\`\`\``;
    } catch {
      fullContent = rawBody.trim();
    }
  } else {
    fullContent = rawBody.trim();
  }

  const scrubbed = redactWebSecrets(fullContent);
  const sha256 = createHash("sha256").update(scrubbed, "utf8").digest("hex");
  const charTruncated = scrubbed.length > maxChars;
  const markdown = charTruncated
    ? `${scrubbed.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars]...`
    : scrubbed;

  return Object.freeze({
    url: checked.url.toString(),
    finalUrl,
    title: redactWebSecrets(title).slice(0, 300),
    contentType,
    truncated: byteTruncated || charTruncated,
    sha256,
    markdown,
    bytesRead,
  });
}
