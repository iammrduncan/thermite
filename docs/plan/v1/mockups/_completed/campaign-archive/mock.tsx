import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

type RunWithArchive = Record<string, unknown> & {
  runId: string;
  campaignId: string;
  campaignName?: string;
  status: string;
  archivedAt?: string;
};

function makeSeedClosedRun(
  runId: string,
  campaignId: string,
  campaignName: string,
  archivedAt?: string,
): RunWithArchive {
  const nowIso = new Date().toISOString();
  return {
    runId,
    campaignId,
    campaignName,
    mode: "hill_climb",
    status: "closed",
    live: false,
    createdAt: nowIso,
    metricName: "time_ms",
    metricDirection: "min",
    gitOnChampion: "none",
    attemptsCount: 14,
    promotedCount: 3,
    heldCount: 0,
    invalidCount: 1,
    openNeedsCount: 0,
    assignedMachineName: "gpu-node-a",
    assignedDeviceLabel: "NVIDIA H100 80GB",
    campaignRevision: 1,
    judgeEpoch: 1,
    championMetric: 6.42,
    championDeltaPct: 18.4,
    progressSummary: "Closed · +18.4% (6.42 ms)",
    hasRepository: true,
    gitMode: "internal_mirror",
    config: {
      mode: "hill_climb",
      live: false,
      gitPolicy: { onChampion: "none" },
    },
    infraCrashStreak: 0,
    lanes: [],
    directives: [],
    usage: {
      calls: 42,
      inputTokens: 184_000,
      outputTokens: 21_500,
      cacheReadTokens: 112_000,
      cacheWriteTokens: 4_800,
      costUsd: 0.38,
    },
    ...(archivedAt ? { archivedAt } : {}),
  };
}

function seedRunsForContext(ctx: MockupPhaseRuntimeContext): void {
  if (ctx.scenario === "fresh-install") return;
  const state = ctx.controller.getState();
  const runs = state.runs as unknown as Record<string, RunWithArchive>;

  if (!runs.run_closed_matmul_v0) {
    runs.run_closed_matmul_v0 = makeSeedClosedRun(
      "run_closed_matmul_v0",
      "camp_closed_matmul_v0",
      "matmul-cpu-v0",
    );
  }
  const archivedAt =
    ctx.toggles.archivedSeed === "none" ? undefined : new Date(Date.now() - 3_600_000).toISOString();
  runs.run_archived_fft_port = makeSeedClosedRun(
    "run_archived_fft_port",
    "camp_archived_fft_port",
    "fft-sm80-port",
    archivedAt,
  );
  if (ctx.toggles.archivedSeed === "none") {
    for (const run of Object.values(runs)) {
      delete run.archivedAt;
    }
  }
  // Avoid spurious 404 console errors from unserved plugin UI bundles in isolated mockups.
  const plugins = (state as unknown as { plugins?: Array<{ uiEntry?: string }> }).plugins;
  if (Array.isArray(plugins)) {
    for (const p of plugins) {
      if (p.uiEntry) delete p.uiEntry;
    }
  }
}

const mock: MockupPhaseMockModule = {
  installRuntime(ctx) {
    seedRunsForContext(ctx);
    return undefined;
  },
  resetRuntime(ctx) {
    seedRunsForContext(ctx);
  },
  createRouteOverrides() {
    return [
      (ctx) => {
        if (ctx.method === "POST") {
          const m = /^\/v1\/runs\/([^/]+)\/(archive|unarchive)$/.exec(ctx.pathname);
          if (m) {
            const runId = decodeURIComponent(m[1] ?? "");
            const archive = m[2] === "archive";
            const runs = ctx.state.runs as unknown as Record<string, RunWithArchive>;
            const run = runs[runId];
            if (!run) {
              return {
                status: 404,
                body: { error: { code: "NOT_FOUND", message: `Run "${runId}" not found.` } },
              };
            }
            if (archive) {
              const at = run.archivedAt ?? new Date().toISOString();
              runs[runId] = { ...run, archivedAt: at };
              return { body: { runId, archived: true, archivedAt: at } };
            }
            const { archivedAt: _drop, ...rest } = run;
            runs[runId] = rest;
            return { body: { runId, archived: false, archivedAt: null } };
          }
        }
        if (ctx.method === "GET" && ctx.pathname === "/v1/runs") {
          const archivedParam = ctx.searchParams.get("archived");
          if (archivedParam === "true" || archivedParam === "false") {
            const wantArchived = archivedParam === "true";
            const campaignId = ctx.searchParams.get("campaignId") || "";
            const status = ctx.searchParams.get("status") || "";
            const runs = Object.values(
              ctx.state.runs as unknown as Record<string, RunWithArchive>,
            ).filter((r) => {
              if (campaignId && r.campaignId !== campaignId) return false;
              if (status && r.status !== status) return false;
              return Boolean(r.archivedAt) === wantArchived;
            });
            return { body: { runs } };
          }
        }
        return null;
      },
    ];
  },
};

export default mock;
