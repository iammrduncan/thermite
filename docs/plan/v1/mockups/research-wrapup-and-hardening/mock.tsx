import {
  type ResearchWrapUpMeta,
  setAdvisoryNeedIdsOverlay,
  setResearchWrapUpOverlay,
} from "../app/research-wrapup.tsx";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

type ResearchStateToggle =
  | "oscillating"
  | "running"
  | "wrapping_drain"
  | "paused"
  | "stalled_explicit";
type SurfaceStyleToggle = "cozy" | "glass" | "crisp";

const TARGET_RUN_ID = "run_res_attention";
const OSC_NEED_ID = "need_res_osc_01";

function parseResearchState(val: string | undefined): ResearchStateToggle {
  if (
    val === "running" ||
    val === "wrapping_drain" ||
    val === "paused" ||
    val === "stalled_explicit"
  ) {
    return val;
  }
  return "oscillating";
}

function parseSurfaceStyle(val: string | undefined): SurfaceStyleToggle {
  if (val === "glass" || val === "crisp") return val;
  return "cozy";
}

function applyResearchScenarioState(ctx: MockupPhaseRuntimeContext) {
  const mode = parseResearchState(ctx.toggles.researchState);
  const surfaceStyle = parseSurfaceStyle(ctx.toggles.surfaceStyle);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.uiStyle = surfaceStyle;
  }

  const state = ctx.controller.getState();
  const run = state.runs[TARGET_RUN_ID];
  if (!run) return;

  const now = Date.now();
  const fourHoursAgo = now - 4 * 3_600_000 - 12 * 60_000;
  const isStalledExplicit = mode === "stalled_explicit";
  const isOscillating = mode === "oscillating" || isStalledExplicit;
  const isPaused = mode === "paused";
  const isWrappingDrain = mode === "wrapping_drain";

  run.status = isPaused ? "paused" : "running";
  const wrapOverlay = new Map<string, ResearchWrapUpMeta>();
  if (isWrappingDrain) {
    wrapOverlay.set(TARGET_RUN_ID, {
      wrapUpRequestedAt: now - 45_000,
      wrapUpReason: "operator_requested",
      wrapUpMode: "drain",
    });
  }
  setResearchWrapUpOverlay(wrapOverlay);
  setAdvisoryNeedIdsOverlay(isOscillating && !isStalledExplicit ? new Set([OSC_NEED_ID]) : new Set());

  run.researchProgressClock = {
    activeElapsedMs: 5 * 3_600_000 + 18 * 60_000,
    ...(isPaused ? {} : { lastResumedAt: now - 42 * 60_000 }),
    lastProgressAt: mode === "running" ? now - 11 * 60_000 : fourHoursAgo,
    minDurationMs: 3_600_000,
    noProgressCooldownMs: 1_800_000,
    ...(isWrappingDrain
      ? {
          wrapUpRequestedAt: now - 45_000,
          wrapUpReason: "operator_requested",
          wrapUpMode: "drain",
        }
      : {}),
  } as typeof run.researchProgressClock;

  if (run.research) {
    run.research = {
      ...run.research,
      evidence: {
        sourcesArchived: 14,
        seedsBlocked: 0,
        verifiedQuotes: 21,
        rejectedQuotes: 1,
      },
      hypotheses: [
        {
          hypothesisId: "q_sink_tokens",
          status: "settled",
          roundsCount: 4,
          latestDecision: "support",
          latestCertainty: "thorough",
          latestSummary:
            "4-8 FP8 sink tokens hold PPL drift <= 0.12 across 128k long-context evals (target met).",
        },
        {
          hypothesisId: "q_kernel_overhead",
          status: isStalledExplicit ? "stalled" : "active",
          roundsCount: isOscillating ? 19 : 3,
          latestDecision: isOscillating ? "inconclusive" : "support",
          latestCertainty: "solid",
          ...(isOscillating ? { oscillating: true } : {}),
          latestSummary: isOscillating
            ? "Plateaued at solid grade across 3 oscillation Teacher cycles; remaining Hopper register-spill microbenchmark evidence is unavailable in archived seeds."
            : "Fused register dequant wins for batch <= 8; collecting Hopper memory-bandwidth measurements.",
        },
      ],
    };
  }

  run.lanes = isPaused
    ? [{ laneId: "hyp-0", status: "paused" }]
    : [{ laneId: "hyp-0", status: isWrappingDrain ? "draining" : "running" }];

  // Remove any prior preview oscillation need before injecting the toggle-matched one
  state.needs = state.needs.filter((n) => n.needId !== OSC_NEED_ID);
  if (isOscillating) {
    const oscNeed = {
      needId: OSC_NEED_ID,
      runId: TARGET_RUN_ID,
      kind: "research_oscillation",
      status: "open" as const,
      advisory: !isStalledExplicit,
      scope: { hypothesisId: "q_kernel_overhead" },
      summary: isStalledExplicit
        ? "Hypothesis q_kernel_overhead stalled after reaching explicit oscillationRounds=6 (support -> refute -> support without Judge grade gain above solid)."
        : "Hypothesis q_kernel_overhead has plateaued at solid (target: verified) after 3 oscillation Teacher cycles with no Judge grade gain for 4h 12m. Non-blocking: worker continues unless you settle or wrap up.",
      openedAt: new Date(now - 9 * 60_000).toISOString(),
    };
    state.needs.unshift(oscNeed as (typeof state.needs)[number]);
  }
}

function createPhaseRouteOverrides(): readonly MockRouteOverride[] {
  const wrapUpOverride: MockRouteOverride = (ctx) => {
    const match = /^\/v1\/runs\/([^/]+)\/wrap-up$/.exec(ctx.pathname);
    if (ctx.method !== "POST" || !match) return null;
    const runId = decodeURIComponent(match[1] ?? "");
    const run = ctx.state.runs[runId];
    if (!run) {
      return {
        status: 404,
        body: { error: { code: "NOT_FOUND", message: `Run "${runId}" not found.` } },
      };
    }
    if (run.mode !== "research") {
      return {
        status: 409,
        body: {
          error: {
            code: "CONFLICT",
            message: "runs.wrap_up is only supported for Research runs.",
          },
        },
      };
    }
    if (run.status === "completed" || run.status === "closed") {
      return {
        status: 409,
        body: {
          error: { code: "CONFLICT", message: `Run "${runId}" is already ${run.status}.` },
        },
      };
    }

    const body =
      ctx.body && typeof ctx.body === "object"
        ? (ctx.body as { mode?: string; reason?: string })
        : {};
    const requestedMode = body.mode === "immediate" ? "immediate" : "drain";
    const now = Date.now();
    const prevClock = (run.researchProgressClock ?? {
      activeElapsedMs: 3_600_000,
      lastProgressAt: now,
    }) as NonNullable<typeof run.researchProgressClock> & {
      wrapUpReason?: "target_grades_met" | "no_progress_cooldown" | "operator_requested";
      wrapUpMode?: "drain" | "immediate";
    };
    const alreadyRequested = prevClock.wrapUpRequestedAt !== undefined;
    const resumedFromPause = run.status === "paused";
    const effectiveMode: "drain" | "immediate" =
      resumedFromPause || requestedMode === "immediate" ? "immediate" : "drain";
    const wrapUpRequestedAt = prevClock.wrapUpRequestedAt ?? now;
    const wrapUpReason = prevClock.wrapUpReason ?? "operator_requested";

    run.status = "running";
    const nextOverlay = new Map<string, ResearchWrapUpMeta>([
      [
        runId,
        {
          wrapUpRequestedAt,
          wrapUpReason,
          wrapUpMode: effectiveMode,
        },
      ],
    ]);
    setResearchWrapUpOverlay(nextOverlay);
    run.researchProgressClock = {
      ...prevClock,
      lastResumedAt: prevClock.lastResumedAt ?? now,
      wrapUpRequestedAt,
      wrapUpReason,
      wrapUpMode: effectiveMode,
    } as typeof run.researchProgressClock;
    run.lanes = [{ laneId: "hyp-0", status: "draining" }];

    return {
      body: {
        runId,
        status: run.status,
        wrapUpRequestedAt,
        wrapUpReason,
        mode: effectiveMode,
        alreadyRequested,
        resumedFromPause,
      },
    };
  };

  const resolveOscillationOverride: MockRouteOverride = (ctx) => {
    const match = /^\/v1\/needs\/([^/]+)\/resolve$/.exec(ctx.pathname);
    if (ctx.method !== "POST" || !match) return null;
    const needId = decodeURIComponent(match[1] ?? "");
    if (needId !== OSC_NEED_ID) return null;
    const need = ctx.state.needs.find((n) => n.needId === needId);
    if (!need) return null;
    const body =
      ctx.body && typeof ctx.body === "object"
        ? (ctx.body as { resolution?: string; note?: string })
        : {};
    const resolution = body.resolution === "dismiss" ? "dismiss" : "resume";
    need.status = "resolved";
    need.resolution = resolution;
    need.resolvedAt = new Date().toISOString();

    const run = ctx.state.runs[need.runId];
    if (run?.research?.hypotheses) {
      run.research = {
        ...run.research,
        hypotheses: run.research.hypotheses.map((h) =>
          h.hypothesisId === "q_kernel_overhead"
            ? {
                ...h,
                status: resolution === "dismiss" ? "settled" : "active",
                oscillating: false,
              }
            : h,
        ),
      };
    }
    return { body: { needId, status: "resolved", resolution } };
  };

  const thermyInboxOverride: MockRouteOverride = (ctx) => {
    if (ctx.method !== "GET" || ctx.pathname !== "/v1/plugins/thermy/inbox") return null;
    const openNeeds = ctx.state.needs.filter((n) => n.status === "open");
    const nowMs = Date.now();
    const items = openNeeds.map((n, idx) => {
      const run = ctx.state.runs[n.runId];
      const campName = run?.campaignName ?? n.runId;
      const summary = n.summary || `${campName}: ${n.kind.replace(/_/g, " ")}`;
      const isOsc = n.kind === "research_oscillation";
      const isAudit = n.kind === "audit_hold";
      const isAdvisory = Boolean((n as { advisory?: boolean }).advisory);
      return {
        id: `inbox_${n.needId}`,
        needId: n.needId,
        runId: n.runId,
        campaignName: campName,
        kindLabel: isOsc ? "Oscillation" : isAudit ? "Audit hold" : n.kind.replace(/_/g, " "),
        subject: isOsc
          ? `${campName}: q_kernel_overhead plateaued (${isAdvisory ? "non-blocking" : "stalled"})`
          : summary,
        preview: summary.slice(0, 140),
        body: summary,
        footnote: isOsc
          ? `${campName} · research_oscillation · ${isAdvisory ? "non-blocking advisory" : "explicit stall"}`
          : `${campName} · ${n.kind}`,
        createdAt: new Date(nowMs - (idx + 1) * 12 * 60_000).toISOString(),
        unread: true,
        starred: idx === 0,
        archived: false,
        status: "open",
        actions: isOsc
          ? [
              { resolution: "resume", label: "Keep researching", primary: true },
              { resolution: "dismiss", label: "Accept grade & settle" },
            ]
          : isAudit
            ? [
                { resolution: "approve", label: "Override hold & allow attempt", primary: true },
                { resolution: "decline", label: "Decline attempt & continue" },
              ]
            : [{ resolution: "resume", label: "Resume run", primary: true }],
      };
    });
    return { body: { items, unreadCount: items.length } };
  };

  return [wrapUpOverride, resolveOscillationOverride, thermyInboxOverride];
}

const researchWrapUpMockModule: MockupPhaseMockModule = {
  createRouteOverrides() {
    return createPhaseRouteOverrides();
  },
  installRuntime(ctx) {
    applyResearchScenarioState(ctx);
    return () => {
      setResearchWrapUpOverlay(null);
      setAdvisoryNeedIdsOverlay(null);
    };
  },
  resetRuntime(ctx) {
    applyResearchScenarioState(ctx);
  },
};

export default researchWrapUpMockModule;
