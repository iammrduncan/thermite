import type { KbCandidate } from "../plugin/kb.ts";

export const DEFAULT_KIND_AUTHORITY: Readonly<Record<string, number>> = {
  verdict: 100,
  finding: 100,
  decision: 95,
  lesson: 90,
  plan: 85,
  experiment: 85,
  attempt: 85,
  note: 70,
  doc: 70,
  source: 40,
  transcript: 15,
};
type L1 = { name: string; weight?: number; candidates: readonly KbCandidate[] };
export type RrfLaneInput = Readonly<L1>;
type H1 = { itemId: number; chunkId?: number; score: number; snippet?: string };
export type FusedKbHit = Readonly<H1 & { headingPath?: string; lanes: readonly string[] }>;

export type MixedKbKey = number | string;
export type MixedKbCandidate = Readonly<{
  key: MixedKbKey;
  chunkId?: number;
  score: number;
  snippet?: string;
  headingPath?: string;
}>;
export type MixedRrfLaneInput = Readonly<{
  name: string;
  weight?: number;
  candidates: readonly MixedKbCandidate[];
}>;
export type FusedMixedKbHit = Readonly<{
  key: MixedKbKey;
  chunkId?: number;
  score: number;
  snippet?: string;
  headingPath?: string;
  lanes: readonly string[];
}>;
type MixedAcc = {
  key: MixedKbKey;
  chunkId?: number;
  snippet?: string;
  headingPath?: string;
  rrf: number;
  best: number;
  lanes: string[];
};

export function authorityForKind(kind: string): number {
  const k = kind.trim().toLowerCase();
  return Object.hasOwn(DEFAULT_KIND_AUTHORITY, k) ? (DEFAULT_KIND_AUTHORITY[k] ?? 50) : 50;
}

const cmpMixedKey = (a: MixedKbKey, b: MixedKbKey): number => {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
};

export function fuseMixedRrf(
  lanes: readonly MixedRrfLaneInput[],
  opts?: { k?: number; authorityByKey?: ReadonlyMap<MixedKbKey, number>; limit?: number },
): FusedMixedKbHit[] {
  if (opts?.limit !== undefined && opts.limit <= 0) return [];
  const k = opts?.k !== undefined && Number.isFinite(opts.k) && opts.k > 0 ? opts.k : 60;
  const byKey = new Map<MixedKbKey, MixedAcc>();
  for (const lane of lanes) {
    const w = lane.weight ?? 1;
    if (!Number.isFinite(w) || w <= 0 || !lane.candidates.length) continue;
    const seen = new Set<MixedKbKey>();
    let rank = 0;
    for (const c of lane.candidates) {
      if (seen.has(c.key)) continue;
      seen.add(c.key);
      const contrib = w / (k + ++rank);
      const cur = byKey.get(c.key);
      if (!cur) {
        byKey.set(c.key, {
          key: c.key,
          chunkId: c.chunkId,
          snippet: c.snippet,
          headingPath: c.headingPath,
          rrf: contrib,
          best: contrib,
          lanes: [lane.name],
        });
        continue;
      }
      cur.rrf += contrib;
      if (!cur.lanes.includes(lane.name)) cur.lanes.push(lane.name);
      const win = contrib > cur.best;
      if (win) cur.best = contrib;
      if (c.chunkId !== undefined && (win || cur.chunkId === undefined)) cur.chunkId = c.chunkId;
      if (c.snippet !== undefined && (win || cur.snippet === undefined)) cur.snippet = c.snippet;
      if (c.headingPath !== undefined && (win || cur.headingPath === undefined))
        cur.headingPath = c.headingPath;
    }
  }
  const auth = opts?.authorityByKey;
  const hits: FusedMixedKbHit[] = [...byKey.values()].map((a) => {
    const v = auth?.get(a.key);
    const raw = auth
      ? Math.max(0, Math.min(100, v !== undefined && Number.isFinite(v) ? v : 50))
      : -1;
    const score = a.rrf * (raw < 0 ? 1 : 0.35 + (raw / 100) ** 2);
    return {
      key: a.key,
      ...(a.chunkId !== undefined ? { chunkId: a.chunkId } : {}),
      ...(a.snippet !== undefined ? { snippet: a.snippet } : {}),
      ...(a.headingPath !== undefined ? { headingPath: a.headingPath } : {}),
      score,
      lanes: a.lanes,
    };
  });
  hits.sort((a, b) => b.score - a.score || cmpMixedKey(a.key, b.key));
  return opts?.limit !== undefined ? hits.slice(0, Math.floor(opts.limit)) : hits;
}

export function fuseRrfCandidates(
  lanes: readonly RrfLaneInput[],
  opts?: { k?: number; authorityByItem?: ReadonlyMap<number, number>; limit?: number },
): FusedKbHit[] {
  const mixed = fuseMixedRrf(
    lanes.map((lane) => ({
      name: lane.name,
      weight: lane.weight,
      candidates: lane.candidates.map((c) => ({
        key: c.itemId,
        chunkId: c.chunkId,
        score: c.score,
        snippet: c.snippet,
        headingPath: c.headingPath,
      })),
    })),
    {
      k: opts?.k,
      authorityByKey: opts?.authorityByItem as ReadonlyMap<MixedKbKey, number> | undefined,
      limit: opts?.limit,
    },
  );
  return mixed.map((h) => ({
    itemId: h.key as number,
    ...(h.chunkId !== undefined ? { chunkId: h.chunkId } : {}),
    ...(h.snippet !== undefined ? { snippet: h.snippet } : {}),
    ...(h.headingPath !== undefined ? { headingPath: h.headingPath } : {}),
    score: h.score,
    lanes: h.lanes,
  }));
}
