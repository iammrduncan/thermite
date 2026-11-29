import dns from "node:dns/promises";
import net from "node:net";
import { ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";

export const SEMANTIC_MODES = ["off", "local", "remote"] as const;
export type SemanticMode = (typeof SEMANTIC_MODES)[number];
type S = string;
type Vec = readonly number[];
export type EmbedTextsFn = (texts: readonly S[], signal: AbortSignal) => Promise<readonly Vec[]>;
export type ResolveHostFn = (hostname: S) => Promise<readonly S[]>;
type BaseCfg = { mode: SemanticMode; model: S; dims: number; baseUrl?: S; timeoutMs: number };
type NetCfg = { apiKey?: S; getApiKey?: () => Promise<S | null>; fetch?: typeof fetch };
export type EmbedderConfig = Readonly<
  BaseCfg &
    NetCfg & {
      resolveHost?: ResolveHostFn;
      embedTexts?: EmbedTextsFn;
      maxResponseBytes?: number;
    }
>;
export type SemanticEmbedder = ReturnType<typeof createEmbedder>;

export const MODEL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
export const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:8080";
const MAX_ERR_BYTES = 64 * 1024;
const DEFAULT_MAX_OK_BYTES = 16 * 1024 * 1024;
const META_HOSTS = new Set(
  "0.0.0.0 :: fd00:ec2::254 metadata.google.internal metadata.goog metadata instance-data instance-data.ec2.internal".split(
    " ",
  ),
);
const HTTP_CODES: Record<number, ThermiteErrorCode> = {
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  429: "RATE_LIMITED",
};
const err = (c: ThermiteErrorCode, m: S) => new ThermiteError(c, m);
const valE = (m: S) => err("VALIDATION_ERROR", m);
const normHost = (h: S) =>
  h
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^\[|\]$/g, "");
// Block unspecified, link-local IMDS range, and cloud metadata IPv4 numerically.
const blockedV4 = (a: number, b: number, c: number, d: number) =>
  a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200);
const defaultDns: ResolveHostFn = async (h) =>
  (await dns.lookup(h, { all: true, verbatim: true })).map((r) => r.address);

export function assertMode(raw: S): SemanticMode {
  const m = raw.trim().toLowerCase();
  if (m === "off" || m === "local" || m === "remote") return m;
  throw valE(`Invalid semantic mode "${raw}".`);
}
export function assertModel(raw: S): S {
  const m = raw.trim();
  if (!MODEL_RE.test(m)) throw valE(`Invalid embedding model "${raw}".`);
  return m;
}
export function assertDims(dims: number): number {
  if (!Number.isInteger(dims) || dims < 1 || dims > 4096) throw valE(`Invalid dims "${dims}".`);
  return dims;
}

export function isBlockedEmbedderIp(rawIp: S): boolean {
  const ip = normHost(rawIp).split("%")[0] ?? "";
  if (net.isIPv4(ip)) {
    const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
    return blockedV4(a, b, c, d);
  }
  if (!net.isIPv6(ip)) return false;
  const s = ip.replace(/:(\d+\.\d+\.\d+\.\d+)$/, (_, v: S) => {
    const [a = 0, b = 0, c = 0, d = 0] = v.split(".").map(Number);
    return `:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [l = "", r] = s.split("::");
  const [la, ra] = [l ? l.split(":") : [], r ? r.split(":") : []];
  const pad = r !== undefined ? Array<S>(Math.max(0, 8 - la.length - ra.length)).fill("0") : [];
  const gs = [...la, ...pad, ...ra].map((x) => Number.parseInt(x, 16));
  if (gs.length !== 8 || gs.some((n) => !Number.isFinite(n))) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = gs;
  const z4 = !g0 && !g1 && !g2 && !g3;
  if (z4 && !g4 && !g5 && !g6) return g7 === 0;
  const nat64 = g0 === 0x64 && g1 === 0xff9b && !g2 && !g3 && !g4 && !g5;
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  if ((z4 && ((!g4 && (g5 === 0xffff || !g5)) || (g4 === 0xffff && !g5))) || nat64)
    return blockedV4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  if (g0 === 0x2002 && blockedV4(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff)) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  return g0 === 0xfd00 && g1 === 0x0ec2 && !g2 && !g3 && !g4 && !g5 && !g6 && g7 === 0x0254;
}

export function normalizeEmbeddingsUrl(rawUrl: S, mode: "local" | "remote"): S {
  const s = rawUrl.trim();
  const badC = [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
  const u = !s || badC || /\s/.test(s) ? null : URL.parse(s);
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) throw valE(`Bad URL "${rawUrl}".`);
  if (u.username || u.password || u.search || u.hash) throw valE("Disallowed baseUrl components.");
  if (mode === "remote" && u.protocol !== "https:") throw valE("Remote baseUrl requires https://.");
  const host = normHost(u.hostname);
  const meta = !host || META_HOSTS.has(host) || /\.metadata\.(?:google\.internal|goog)$/.test(host);
  if (meta || isBlockedEmbedderIp(host)) throw valE(`Blocked embedder host "${host}".`);
  const [clean, path] = [u.toString().replace(/\/+$/, ""), u.pathname.replace(/\/+$/, "")];
  if (/\/embeddings$/i.test(path)) return clean;
  return `${clean}${mode === "local" && !/\/v1$/i.test(path) ? "/v1/embeddings" : "/embeddings"}`;
}

export function scrubSecrets(text: S, secrets: readonly S[]): S {
  let out = text
    .replace(/:\/\/[^/@\s]+@/g, "://***@")
    .replace(/(authorization\s*:\s*bearer\s+)\S+/gi, "$1[redacted]");
  for (const raw of secrets) {
    const s = raw.trim();
    if (!s) continue;
    out = out.replaceAll(s, "[redacted]");
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.replaceAll(enc, "[redacted]");
  }
  return out;
}

export function normalizeVector(raw: unknown, dims: number): number[] {
  if (!Array.isArray(raw) || raw.length !== dims) throw err("INTERNAL", `Expected ${dims} dims.`);
  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) throw err("INTERNAL", `Non-finite at ${i}.`);
    normSq += v * v;
  }
  if (!Number.isFinite(normSq) || normSq <= 0) throw err("INTERNAL", "Zero-norm embedding vector.");
  const inv = 1 / Math.sqrt(normSq);
  return (raw as number[]).map((v) => v * inv);
}

function extractVectors(parsed: { data?: unknown } | null, n: number, dims: number): number[][] {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.data))
    throw err("INTERNAL", "Embedder API returned invalid payload.");
  if (parsed.data.length !== n)
    throw err("INTERNAL", `Embedder returned ${parsed.data.length}/${n}.`);
  const rows = parsed.data as { index?: unknown; embedding?: unknown }[];
  const ok = (r: { index?: unknown }) =>
    Number.isInteger(r?.index) && (r.index as number) >= 0 && (r.index as number) < n;
  if (!rows.every(ok)) return rows.map((r) => normalizeVector(r?.embedding, dims));
  const out = new Array<number[] | undefined>(n);
  for (const r of rows) {
    const idx = r.index as number;
    if (out[idx] !== undefined) throw err("INTERNAL", `Duplicate index ${idx}.`);
    out[idx] = normalizeVector(r.embedding, dims);
  }
  return out as number[][];
}

function raceAbort<T>(p: Promise<T>, sig: AbortSignal, msg: S): Promise<T> {
  if (sig.aborted) {
    void p.catch(() => {});
    return Promise.reject(err("INTERNAL", msg));
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_res, rej) => {
    onAbort = () => rej(err("INTERNAL", msg));
    sig.addEventListener("abort", onAbort, { once: true });
  });
  void p.catch(() => {});
  return Promise.race([p, aborted]).finally(() => {
    if (onAbort) sig.removeEventListener("abort", onAbort);
  });
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
  truncate: boolean,
  sig: AbortSignal,
): Promise<S> {
  if (!truncate) {
    const cl = Number(res.headers.get("content-length"));
    if (Number.isFinite(cl) && cl > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw err("INTERNAL", `Embedder response exceeded ${maxBytes} bytes.`);
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let [total, out] = [0, ""];
  try {
    while (true) {
      const { done, value } = await raceAbort(
        reader.read(),
        sig,
        "Embedder response timed out or aborted.",
      );
      if (done) break;
      if (!value?.byteLength) continue;
      if (total + value.byteLength > maxBytes) {
        if (truncate) {
          out += dec.decode(value.subarray(0, maxBytes - total), { stream: true });
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw err("INTERNAL", `Embedder response exceeded ${maxBytes} bytes.`);
      }
      total += value.byteLength;
      out += dec.decode(value, { stream: true });
    }
    return out + dec.decode();
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}

export function createEmbedder(cfg: EmbedderConfig) {
  const [mode, model, dims] = [assertMode(cfg.mode), assertModel(cfg.model), assertDims(cfg.dims)];
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs < 1) throw valE("Invalid timeoutMs.");
  const maxOkBytes = cfg.maxResponseBytes ?? DEFAULT_MAX_OK_BYTES;
  if (!Number.isInteger(maxOkBytes) || maxOkBytes < 1) throw valE("Invalid maxResponseBytes.");
  let endpointUrl: S | null = null;
  if (mode !== "off" && !cfg.embedTexts) {
    const raw = cfg.baseUrl?.trim() || (mode === "local" ? DEFAULT_LOCAL_BASE_URL : "");
    if (!raw) throw valE("Remote semantic mode requires baseUrl.");
    endpointUrl = normalizeEmbeddingsUrl(raw, mode);
  }
  const fetchFn = cfg.fetch ?? globalThis.fetch;
  const resolveDns = cfg.resolveHost ?? (cfg.fetch ? undefined : defaultDns);

  async function embed(texts: readonly S[], signal?: AbortSignal): Promise<number[][]> {
    if (mode === "off" || !texts.length) return [];
    const tSig = AbortSignal.timeout(cfg.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, tSig]) : tSig;
    if (sig.aborted) throw err("INTERNAL", "Embedding request aborted.");
    if (cfg.embedTexts) {
      const raw = await cfg.embedTexts(texts, sig);
      if (!Array.isArray(raw) || raw.length !== texts.length)
        throw err("INTERNAL", `Custom embedder returned ${raw.length}/${texts.length}.`);
      return raw.map((v) => normalizeVector(v, dims));
    }
    const url = endpointUrl as S;
    const host = normHost(new URL(url).hostname);
    if (!net.isIP(host) && resolveDns) {
      if (sig.aborted) throw err("INTERNAL", "Embedding request aborted.");
      const addrs = await raceAbort(
        resolveDns(host),
        sig,
        `DNS lookup timed out or aborted for "${host}".`,
      );
      if (sig.aborted) throw err("INTERNAL", "Embedding request aborted.");
      if (!addrs.length) throw err("INTERNAL", `DNS returned no addresses for "${host}".`);
      for (const ip of addrs) if (isBlockedEmbedderIp(ip)) throw valE(`Blocked IP "${ip}".`);
    }
    const key = ((cfg.getApiKey ? await cfg.getApiKey() : undefined) ?? cfg.apiKey ?? "").trim();
    if (mode === "remote" && !key) throw err("UNAUTHORIZED", "Missing embedder_api_key secret.");
    const secrets = key ? [key] : [];
    const headers: Record<S, S> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (key) headers.Authorization = `Bearer ${key}`;
    let res: Response;
    try {
      const body = JSON.stringify({ model, input: [...texts] });
      res = await fetchFn(url, { method: "POST", redirect: "manual", headers, body, signal: sig });
    } catch (e) {
      const m = scrubSecrets(e instanceof Error ? e.message : String(e), secrets).slice(0, 240);
      throw err("INTERNAL", `Embedder request failed: ${m}`);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw err("INTERNAL", `Embedder rejected redirect (${res.status}).`);
    }
    if (!res.ok) {
      let rawErr = "";
      try {
        rawErr = await readBoundedText(res, MAX_ERR_BYTES, true, sig);
      } catch (e) {
        if (sig.aborted) throw err("INTERNAL", "Embedder error response timed out or aborted.");
        void e;
      }
      const d =
        scrubSecrets(rawErr, secrets).slice(0, 240) ||
        scrubSecrets(res.statusText, secrets).slice(0, 240) ||
        "HTTP error";
      throw err(HTTP_CODES[res.status] ?? "INTERNAL", `Embedder failed (${res.status}): ${d}`);
    }
    let rawBody: S;
    try {
      rawBody = await readBoundedText(res, maxOkBytes, false, sig);
    } catch (e) {
      if (e instanceof ThermiteError) throw e;
      const m = scrubSecrets(e instanceof Error ? e.message : String(e), secrets).slice(0, 240);
      throw err("INTERNAL", `Embedder response read failed: ${m}`);
    }
    let parsed: { data?: unknown } | null = null;
    try {
      parsed = rawBody ? (JSON.parse(rawBody) as { data?: unknown }) : null;
    } catch {
      throw err("INTERNAL", "Embedder API returned malformed JSON.");
    }
    return extractVectors(parsed, texts.length, dims);
  }
  return { mode, model, dims, endpointUrl, embed } as const;
}
