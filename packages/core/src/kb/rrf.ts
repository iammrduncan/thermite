import type { KbCandidate } from "../plugin/kb.ts";

export const DEFAULT_KIND_AUTHORITY: Readonly<Record<string, number>> = {
  verdict: 100,
  finding: 100,
  decision: 95,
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
type Acc = H1 & { headingPath?: string; rrf: number; best: number; lanes: string[] };

export function authorityForKind(kind: string): number {
  const k = kind.trim().toLowerCase();
  return Object.hasOwn(DEFAULT_KIND_AUTHORITY, k) ? (DEFAULT_KIND_AUTHORITY[k] ?? 50) : 50;
}

export function fuseRrfCandidates(
  lanes: readonly RrfLaneInput[],
  opts?: { k?: number; authorityByItem?: ReadonlyMap<number, number>; limit?: number },
): FusedKbHit[] {
  if (opts?.limit !== undefined && opts.limit <= 0) return [];
  const k = opts?.k !== undefined && Number.isFinite(opts.k) && opts.k > 0 ? opts.k : 60;
  const byItem = new Map<number, Acc>();
  for (const lane of lanes) {
    const w = lane.weight ?? 1;
    if (!Number.isFinite(w) || w <= 0 || !lane.candidates.length) continue;
    const seen = new Set<number>();
    let rank = 0;
    for (const c of lane.candidates) {
      if (seen.has(c.itemId)) continue;
      seen.add(c.itemId);
      const contrib = w / (k + ++rank);
      const cur = byItem.get(c.itemId);
      if (!cur) {
        const meta = { chunkId: c.chunkId, snippet: c.snippet, headingPath: c.headingPath };
        byItem.set(c.itemId, {
          itemId: c.itemId,
          ...meta,
          score: 0,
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
  const auth = opts?.authorityByItem;
  const hits: FusedKbHit[] = [...byItem.values()].map((a) => {
    const v = auth?.get(a.itemId);
    const raw = auth
      ? Math.max(0, Math.min(100, v !== undefined && Number.isFinite(v) ? v : 50))
      : -1;
    const score = a.rrf * (raw < 0 ? 1 : 0.35 + (raw / 100) ** 2);
    const opt = {
      ...(a.chunkId !== undefined ? { chunkId: a.chunkId } : {}),
      ...(a.snippet !== undefined ? { snippet: a.snippet } : {}),
      ...(a.headingPath !== undefined ? { headingPath: a.headingPath } : {}),
    };
    return { itemId: a.itemId, ...opt, score, lanes: a.lanes };
  });
  hits.sort((a, b) => b.score - a.score || a.itemId - b.itemId);
  return opts?.limit !== undefined ? hits.slice(0, Math.floor(opts.limit)) : hits;
}
