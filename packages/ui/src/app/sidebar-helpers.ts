import * as Api from "./shell-api.ts";

export function notifyRunsChanged(): void {
  Api.invalidateActiveQueryTags(["runs", "needs"]);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
  }
}

export function formatDeltaPct(delta: number | undefined): string {
  if (delta === undefined || !Number.isFinite(delta)) return "—";
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}%`;
}

export function formatRunSidebarWord(r: Api.RunSummary): string {
  if (r.openNeedsCount && r.status === "paused") return "blocked";
  if (r.championDeltaPct !== undefined && Number.isFinite(r.championDeltaPct)) {
    return formatDeltaPct(r.championDeltaPct);
  }
  if (r.goalSummary && r.goalSummary.total > 0) {
    return `${r.goalSummary.met}/${r.goalSummary.total}`;
  }
  if (r.progressSummary && r.mode !== "hill_climb") {
    const lead = (r.progressSummary.split("·")[0] ?? r.progressSummary).trim();
    const fracMatch = /^(\d+)\s*\/\s*(\d+)\b/.exec(lead);
    if (fracMatch) return `${fracMatch[1]}/${fracMatch[2]}`;
    const hypMatch = /^(\d+)\s+hypothes(?:is|es)\b/i.exec(lead);
    if (hypMatch) return `${hypMatch[1]} hyp`;
    const qMatch = /^(\d+)\s+questions?\b/i.exec(lead);
    if (qMatch) return `${qMatch[1]} q`;
    const srcMatch = /^(\d+)\s+sources?\b/i.exec(lead);
    if (srcMatch) return `${srcMatch[1]} src`;
    const rndMatch = /^(\d+)\s+rounds?\b/i.exec(lead);
    if (rndMatch) return `${rndMatch[1]} rnd`;
    const attMatch = /^(\d+)\s+attempts?\b/i.exec(lead);
    if (attMatch) return `${attMatch[1]} att`;
    return lead.length > 8 ? `${lead.slice(0, 7)}…` : lead;
  }
  if ((r.attemptsCount ?? 0) > 0) {
    return `${r.promotedCount ?? 0}/${r.attemptsCount}`;
  }
  if (r.openNeedsCount) return r.status === "running" ? "review" : "blocked";
  if (r.status === "awaiting_confirmation") return "confirm";
  if (r.status === "bootstrapping") return "setup";
  return r.status.replace(/_/g, " ");
}

const RUN_STATUS_RANK: Record<string, number> = {
  bootstrapping: 0,
  awaiting_confirmation: 0,
  running: 0,
  paused: 1,
  completed: 2,
  closed: 3,
};

export function sortRunsActiveFirst(runs: readonly Api.RunSummary[]): Api.RunSummary[] {
  return [...runs].sort((a, b) => {
    const rankDiff = (RUN_STATUS_RANK[a.status] ?? 9) - (RUN_STATUS_RANK[b.status] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    const ta = Date.parse(a.createdAt) || 0;
    const tb = Date.parse(b.createdAt) || 0;
    return tb - ta;
  });
}
