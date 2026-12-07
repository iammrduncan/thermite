import type { KbCompiledQuery } from "../plugin/kb.ts";

type Q = { enQuery: string; enFallbackQuery: string; codeQuery: string };
export type CompiledPgTsQueries = Readonly<
  Q & { trgmPatterns: readonly string[]; hasCodeTokens: boolean }
>;

const STOP = new Set(
  "a an and are as at be by for from in into is it of on or per that the this to vs was were with".split(
    " ",
  ),
);
const LEX = /[\p{L}\p{Nd}]+/gu;
const FLT = /^(kind|outcome|slot|path|scope|collection):(.+)$/i;
const NUM = /^\d+(?:\.\d+)?(?:e-\d+)?$/i;
const escLike = (s: string) =>
  `%${s.replaceAll("\0", "").replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
const lex = (s: string) => s.toLowerCase().match(LEX) ?? [];
const put = (a: string[], v: string) => {
  if (v && !a.includes(v)) a.push(v);
};
const phr = (p: readonly string[]) => (p.length > 1 ? `(${p.join(" <-> ")})` : (p[0] ?? ""));
const isCode = (t: string) =>
  /^--[A-Za-z0-9]|^-[A-Za-z][A-Za-z0-9_-]*=|^0x[0-9a-f]{4,}$/i.test(t) ||
  /[A-Za-z0-9]_[A-Za-z0-9]|[A-Za-z]\.[A-Za-z]|[a-z][A-Z]/.test(t) ||
  (/[\\/:=]/.test(t) && t.length >= 3) ||
  /^(?:fp|bf|int|sm|q)\d+[a-z0-9]*$/i.test(t);

export function parseKbQuery(rawInput: string): KbCompiledQuery {
  const raw = rawInput.replaceAll("\0", "");
  const [terms, phrases, excluded]: [string[], string[], string[]] = [[], [], []];
  const flt: Record<string, string[]> = {
    kind: [],
    outcome: [],
    slot: [],
    path: [],
    scope: [],
    collection: [],
  };
  for (let i = 0; i < raw.length; ) {
    while (i < raw.length && /\s/.test(raw[i] ?? "")) i++;
    if (i >= raw.length) break;
    if (raw[i] === '"' || (raw[i] === "-" && raw[i + 1] === '"')) {
      const neg = raw[i] === "-";
      i += neg ? 2 : 1;
      const s = i;
      while (i < raw.length && raw[i] !== '"') i++;
      const v = raw.slice(s, i).trim();
      if (i < raw.length) i++;
      if (v) (neg ? excluded : phrases).push(v);
      continue;
    }
    const s = i;
    while (i < raw.length && !/\s/.test(raw[i] ?? "")) {
      if (raw[i] === ":" && raw[i + 1] === '"') {
        i += 2;
        while (i < raw.length && raw[i] !== '"') i++;
        if (i < raw.length) i++;
        break;
      }
      i++;
    }
    const tok = raw.slice(s, i);
    const fm = FLT.exec(tok);
    if (fm) {
      const key = (fm[1] ?? "").toLowerCase();
      const dst = flt[key];
      const val = (fm[2] ?? "").replace(/^"|"$/g, "").trim();
      if (dst) put(dst, key === "scope" ? val.toLowerCase() : val);
    } else if (/^-[A-Za-z0-9]/.test(tok) && !tok.includes("=")) {
      const v = tok.slice(1).trim();
      if (v) excluded.push(v);
    } else if (/[\p{L}\p{Nd}]/u.test(tok)) terms.push(tok);
  }
  const filters = {
    ...(flt.kind?.length ? { kinds: flt.kind } : {}),
    ...(flt.outcome?.length ? { outcomes: flt.outcome } : {}),
    ...(flt.slot?.length ? { slots: flt.slot } : {}),
    ...(flt.path?.length ? { pathPrefixes: flt.path } : {}),
    ...(flt.scope?.length ? { scopes: flt.scope } : {}),
    ...(flt.collection?.length ? { collections: flt.collection } : {}),
  };
  return { raw, terms, phrases, excluded, filters };
}

export function compilePgTsQueries(q: KbCompiledQuery): CompiledPgTsQueries {
  const [enPos, codePos, negs, words, codeToks]: [
    string[],
    string[],
    string[],
    string[],
    string[],
  ] = [[], [], [], [], []];

  for (const term of q.terms) {
    if (isCode(term)) put(codeToks, term);
    const parts = lex(term);
    for (const p of NUM.test(term) ? [term.toLowerCase()] : parts) {
      put(enPos, p);
      put(words, p);
    }
    if (parts.length === 1) {
      const lone = parts[0] ?? "";
      put(codePos, /^0x[0-9a-f]{4,}$/.test(lone) ? `${lone}:*` : lone);
    } else if (parts.length > 1) put(codePos, phr(parts));
  }
  for (const ph of q.phrases) {
    const c = phr(lex(ph));
    put(enPos, c);
    put(codePos, c);
  }
  for (const ex of q.excluded) {
    const c = phr(lex(ex));
    if (c) put(negs, `!${c}`);
  }

  let enFallbackQuery = "";
  if (q.terms.length >= 3) {
    const sig = words.filter((w) => w.length >= 2 && !STOP.has(w));
    const pool = (sig.length >= 2 ? sig : words).slice(0, 8);
    let core = "";
    if (pool.length >= 3) {
      const pairs: string[] = [];
      for (let i = 0; i < pool.length - 1 && pairs.length < 6; i++)
        put(pairs, `(${pool[i]} & ${pool[i + 1]})`);
      put(pairs, `(${pool[0]} & ${pool[2]})`);
      put(pairs, `(${pool[0]} & ${pool[pool.length - 1]})`);
      core = pairs.join(" | ");
    } else if (pool.length === 2) core = `${pool[0]} | ${pool[1]}`;
    if (core) enFallbackQuery = negs.length ? `(${core}) & ${negs.join(" & ")}` : core;
  }

  const hasCodeTokens = codeToks.length > 0;
  const src = hasCodeTokens ? codeToks : q.terms.length <= 2 ? q.phrases : [];
  const trgmPatterns = [...new Set(src.filter((t) => t.length >= 3))].slice(0, 2).map(escLike);
  return {
    enQuery: [...enPos, ...negs].join(" & "),
    enFallbackQuery,
    codeQuery: [...codePos, ...negs].join(" & "),
    trgmPatterns,
    hasCodeTokens,
  };
}
