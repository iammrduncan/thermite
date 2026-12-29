import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import { createInitialThreadState, seedPersistedEvents } from "../src/app/agentThreadReducer.ts";
import { getNeedResolutionActions } from "../src/app/api.ts";
import type * as RunViewMod from "../src/app/RunView.tsx";
import type * as ResearchWrapUpMod from "../src/app/research-wrapup.tsx";
import { evaluateNoiseBreakers } from "../src/app/run-breakers.ts";
import { createMockControlHandler } from "../src/mockup/mock-control.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("REQ-173..176: Research wrap-up & oscillation Need UI contracts", () => {
  let vite: ViteDevServer;
  let runViewMod: typeof RunViewMod;
  let wrapUpMod: typeof ResearchWrapUpMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
    });
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    wrapUpMod = (await vite.ssrLoadModule(
      "/src/app/research-wrapup.tsx",
    )) as typeof ResearchWrapUpMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("provides explicit Keep researching and Accept grade & settle actions for research_oscillation", () => {
    const actions = getNeedResolutionActions("research_oscillation");
    assert.deepEqual(
      actions.map((a) => ({ resolution: a.resolution, label: a.label })),
      [
        { resolution: "dismiss", label: "Accept grade & settle" },
        { resolution: "resume", label: "Keep researching" },
      ],
    );
    assert.ok(actions.every((a) => Boolean(a.description)));
  });

  it("classifies a running Research run with wrapUpRequestedAt as Wrapping up (working tone)", () => {
    const wrapping = runViewMod.classifyRunNeedStatus(
      "running",
      [{ kind: "research_oscillation" }],
      1_700_000_000_000,
    );
    assert.equal(wrapping.label, "Wrapping up");
    assert.equal(wrapping.tone, "working");
    assert.equal(wrapping.isBlocked, false);

    const normalReview = runViewMod.classifyRunNeedStatus("running", [
      { kind: "research_oscillation" },
    ]);
    assert.equal(normalReview.label, "Running · Needs review");
    assert.equal(normalReview.tone, "needs");
  });

  it("distinguishes non-blocking advisory research_oscillation from stalled oscillation in run-breakers", () => {
    const baseInput = {
      run: {
        runId: "r-1",
        campaignId: "c-1",
        mode: "research" as const,
        status: "running" as const,
        live: false,
        infraCrashStreak: 0,
      },
      attempts: [],
      persistedEvents: [],
      liveMessages: [],
      nowMs: 1_700_000_000_000,
    };

    const advisory = evaluateNoiseBreakers({
      ...baseInput,
      openNeeds: [
        {
          needId: "n-adv",
          runId: "r-1",
          kind: "research_oscillation",
          summary: "Plateaued across 3 Teacher cycles (non-blocking).",
          status: "open",
          advisory: true,
        },
      ],
    });
    assert.equal(advisory.value, "Advisory");
    assert.equal(advisory.tripped, false);
    assert.match(advisory.sub, /active/i);

    const stalled = evaluateNoiseBreakers({
      ...baseInput,
      openNeeds: [
        {
          needId: "n-stalled",
          runId: "r-1",
          kind: "research_oscillation",
          summary: "Stalled after explicit oscillationRounds=4.",
          status: "open",
        },
      ],
    });
    assert.equal(stalled.value, "Tripped");
    assert.equal(stalled.tripped, true);
    assert.match(stalled.sub, /stalled/i);
  });

  it("formats operator_requested wrap-up labels in WrapUp helpers and agentThreadReducer", () => {
    assert.equal(wrapUpMod.formatWrapUpReasonLabel("operator_requested"), "Requested by operator");
    assert.equal(wrapUpMod.formatWrapUpReasonLabel("no_progress_cooldown"), "No-progress cooldown");
    assert.equal(wrapUpMod.formatWrapUpReasonLabel("target_grades_met"), "Target grades met");

    const seeded = seedPersistedEvents(createInitialThreadState(), [
      {
        seq: 1,
        at: new Date(1_700_000_000_000).toISOString(),
        type: "research.wrap_up_requested",
        payload: {
          runId: "r-1",
          reason: "operator_requested",
          activeElapsedMs: 60_000,
        },
      },
    ]);
    assert.ok(
      seeded.events.some((ev) => ev.summary.includes("requested by operator")),
      "agentThreadReducer must format operator_requested cleanly",
    );
  });

  it("mock-control handles runs.wrap_up for running/paused Research runs and rejects non-Research with 409", async () => {
    const mock = createMockControlHandler({ scenario: "active-lab" });

    // Non-Research run rejected with 409
    const badRes = await mock.handleRequest("http://localhost/v1/runs/run_goal_cuda/wrap-up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "drain" }),
    });
    assert.equal(badRes?.status, 409);

    // Running Research run drain -> immediate upgrade
    const drainRes = await mock.handleRequest(
      "http://localhost/v1/runs/run_res_attention/wrap-up",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "drain", reason: "enough evidence" }),
      },
    );
    assert.equal(drainRes?.status ?? 200, 200);
    const drainBody = drainRes?.body as {
      mode: string;
      wrapUpReason: string;
      alreadyRequested: boolean;
      resumedFromPause: boolean;
    };
    assert.equal(drainBody.mode, "drain");
    assert.equal(drainBody.wrapUpReason, "operator_requested");
    assert.equal(drainBody.alreadyRequested, false);
    assert.equal(drainBody.resumedFromPause, false);

    const immRes = await mock.handleRequest("http://localhost/v1/runs/run_res_attention/wrap-up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "immediate" }),
    });
    assert.equal(immRes?.status ?? 200, 200);
    const immBody = immRes?.body as { mode: string; alreadyRequested: boolean };
    assert.equal(immBody.mode, "immediate");
    assert.equal(immBody.alreadyRequested, true);
  });
});
