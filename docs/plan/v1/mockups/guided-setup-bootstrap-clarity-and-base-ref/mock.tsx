import { getSlots, loadModule, unregisterPlugin } from "../app/plugin-bridge.ts";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

type AssistantToggle = "available" | "disabled";
type DraftToggle = "incomplete" | "direct";
type BootstrapToggle = "failed" | "proposed" | "running";
type SurfaceStyleToggle = "cozy" | "glass" | "crisp";

const BOOT_RUN_ID = "run_boot_failed";
const BOOT_CMP_ID = "cmp_boot_failed";
const DRAFT_BOOT_ID = "draft_compiler_goal";
const DRAFT_READY_ID = "draft_compiler_ready";
const GUIDED_SESSION_ID = "ses_guided_compiler";
const GUIDED_SCOPE_ID = "campaign_setup:compiler-baseline";
const GUIDED_READY_SESSION_ID = "ses_guided_compiler_ready";
const GUIDED_READY_SCOPE_ID = "campaign_setup:compiler-baseline-ready";

let lastAssistantState: AssistantToggle = "available";
let thermyReloadSeq = 0;

const INCOMPLETE_GOAL_YAML = `name: compiler-017-baseline-goal
mode: goal
device: cpu
repo: https://example.org/acme/compiler.git
base_ref: 89abcdef0123456789abcdef0123456789abcdef
objective: |
  Establish a reproducible, offline baseline at the pinned base_ref commit.
  Compile the hello fixture in both ReleaseSafe and ReleaseFast with two clean repeats
  per mode and verify identical stdout, empty stderr, and byte-exact same-mode cmp.
editable_paths:
  - baseline/**
runtime:
  bootstrap: true
  guidance: Use an immutable offline OCI image with the pinned toolchain archive pre-staged.
  build_cache:
    enabled: false
limits:
  max_turns: 30
  max_duration_ms: 7200000
  max_spend_usd: 10
git:
  onChampion: none
require_remote_push: false
live: false
`;

const DIRECT_GOAL_YAML = `name: compiler-017-baseline-goal
mode: goal
device: cpu
repo: https://example.org/acme/compiler.git
base_ref: 89abcdef0123456789abcdef0123456789abcdef
objective: |
  Establish a reproducible, offline baseline at the pinned base_ref commit.
editable_paths:
  - baseline/**
runtime:
  image: ghcr.io/example/compiler-toolchain@sha256:1111111111111111111111111111111111111111111111111111111111111111
  build_cache:
    enabled: false
goals:
  - id: verify-toolchain
    run: baseline/verify_toolchain.sh
  - id: smoke-release-safe
    run: baseline/run_smoke.sh ReleaseSafe
    dependsOn: [verify-toolchain]
  - id: smoke-release-fast
    run: baseline/run_smoke.sh ReleaseFast
    dependsOn: [verify-toolchain]
limits:
  max_turns: 30
  max_duration_ms: 7200000
  max_spend_usd: 10
git:
  onChampion: none
require_remote_push: false
live: false
`;

function parseAssistantToggle(val: string | undefined): AssistantToggle {
  return val === "disabled" ? "disabled" : "available";
}

function parseDraftToggle(val: string | undefined): DraftToggle {
  return val === "direct" ? "direct" : "incomplete";
}

function parseBootstrapToggle(val: string | undefined): BootstrapToggle {
  if (val === "proposed" || val === "running") return val;
  return "failed";
}

function parseSurfaceStyle(val: string | undefined): SurfaceStyleToggle {
  if (val === "glass" || val === "crisp") return val;
  return "cozy";
}

function makeBootstrapLogEntries(mode: BootstrapToggle) {
  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now - offsetMs).toISOString();
  const base = [
    {
      id: 1,
      subject: `t.run.${BOOT_RUN_ID}.live.bootstrap`,
      data: { type: "bootstrap.stage", stage: "mirroring", message: "Mirroring repository..." },
      at: iso(115_000),
    },
    {
      id: 2,
      subject: `t.run.${BOOT_RUN_ID}.live.bootstrap`,
      data: {
        type: "bootstrap.stage",
        stage: "inspecting",
        message: "Inspecting repository at base_ref...",
      },
      at: iso(72_000),
    },
    {
      id: 3,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "tool_start",
        callId: "call_ls_root",
        name: "list_files",
        inputPreview: "{}",
      },
      at: iso(69_000),
    },
    {
      id: 4,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "tool_end",
        callId: "call_ls_root",
        name: "list_files",
        isError: false,
        outputPreview: '["CMakeLists.txt","build.zig","doc/langref/hello.zig","src/main.zig"]',
      },
      at: iso(68_200),
    },
    {
      id: 5,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "tool_start",
        callId: "call_meta",
        name: "list_files",
        inputPreview: '{"path":".thermite"}',
      },
      at: iso(64_000),
    },
    {
      id: 6,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "tool_end",
        callId: "call_meta",
        name: "list_files",
        isError: true,
        outputPreview: "Forbidden metadata path: .thermite",
      },
      at: iso(63_900),
    },
    {
      id: 7,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "tool_start",
        callId: "call_read_build",
        name: "read_file",
        inputPreview: '{"path":"build.zig","limit":30}',
      },
      at: iso(62_500),
    },
    {
      id: 8,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "tool_end",
        callId: "call_read_build",
        name: "read_file",
        isError: false,
        outputPreview:
          mode === "failed"
            ? 'const std = @import("std");\nconst compiler_version = "0.18.0-dev";'
            : 'const std = @import("std");\nconst compiler_version = "0.17.1";',
      },
      at: iso(62_100),
    },
  ];

  if (mode === "running") {
    return [
      ...base,
      {
        id: 9,
        subject: `t.run.${BOOT_RUN_ID}.live.harness`,
        data: {
          type: "reasoning_delta",
          delta:
            "Verified base_ref 89abcdef matches build.zig 0.17.1. Checking doc/langref/hello.zig fixture and preparing ReleaseSafe / ReleaseFast smoke goals...",
        },
        at: iso(12_000),
      },
    ];
  }

  if (mode === "proposed") {
    return [
      ...base,
      {
        id: 9,
        subject: `t.run.${BOOT_RUN_ID}.live.bootstrap`,
        data: {
          type: "bootstrap.stage",
          stage: "proposing",
          message: "Proposed 3 deterministic smoke goals",
        },
        at: iso(25_000),
      },
      {
        id: 10,
        subject: `t.run.${BOOT_RUN_ID}.live.bootstrap`,
        data: { type: "bootstrap.ready" },
        at: iso(18_000),
      },
    ];
  }

  return [
    ...base,
    {
      id: 9,
      subject: `t.run.${BOOT_RUN_ID}.live.harness`,
      data: {
        type: "text_delta",
        delta:
          "HOLD — runtime and source pin are unresolved. I did not submit a campaign configuration because the checked-out build.zig declares 0.18.0-dev instead of the pinned 0.17.1 base_ref commit, and no digest-pinned offline OCI image was supplied.\n\nNext options:\n1. Pin the immutable OCI image digest and concrete goals directly in the YAML below or push back to Thermy to finish setup.\n2. When running without Thermy, provide revision instructions and retry.",
      },
      at: iso(25_000),
    },
    {
      id: 10,
      subject: `t.run.${BOOT_RUN_ID}.live.bootstrap`,
      data: {
        type: "bootstrap.error",
        error:
          "Setup finished without proposing concrete goals or runtime. Fix the draft with concrete goals or retry with more specific guidance.",
      },
      at: iso(24_000),
    },
  ];
}

function applyMockupState(ctx: MockupPhaseRuntimeContext) {
  const assistantMode = parseAssistantToggle(ctx.toggles.assistantState);
  const draftMode = parseDraftToggle(ctx.toggles.draftState);
  const bootMode = parseBootstrapToggle(ctx.toggles.bootstrapState);
  const surfaceStyle = parseSurfaceStyle(ctx.toggles.surfaceStyle);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.uiStyle = surfaceStyle;
  }

  const state = ctx.controller.getState();

  if (assistantMode === "disabled") {
    lastAssistantState = "disabled";
    unregisterPlugin("thermy");
    state.plugins = state.plugins.map((p) => {
      if (p.name !== "thermy") return p;
      const { uiEntry: _dropUi, ...rest } = p;
      return { ...rest, enabled: false };
    });
  } else {
    const needsReload =
      lastAssistantState === "disabled" || getSlots("campaign.guided").length === 0;
    lastAssistantState = "available";
    if (needsReload) thermyReloadSeq += 1;
    const nextEntry =
      thermyReloadSeq > 0
        ? `/v1/plugins/thermy/ui.js?toggle=${thermyReloadSeq}`
        : "/v1/plugins/thermy/ui.js";
    state.plugins = state.plugins.map((p) =>
      p.name === "thermy" ? { ...p, enabled: true, uiEntry: nextEntry } : p,
    );
    if (needsReload && getSlots("campaign.guided").length === 0 && typeof window !== "undefined") {
      void loadModule(nextEntry);
    }
  }

  const nowIso = new Date(Date.now() - 90_000).toISOString();
  const nowMs = Date.now();

  const activeDraftYaml = draftMode === "direct" ? DIRECT_GOAL_YAML : INCOMPLETE_GOAL_YAML;

  const makeDraft = (
    draftId: string,
    yaml: string,
    isIncomplete: boolean,
    sessionId: string,
    scopeId: string,
  ) => ({
    draftId,
    name: "compiler-017-baseline-goal",
    mode: "goal" as const,
    device: "cpu",
    repoUrl: "https://example.org/acme/compiler.git",
    entry: "guided" as const,
    status: "draft" as const,
    yaml,
    guidedSessionId: sessionId,
    guidedScopeId: scopeId,
    dryRunValid: true,
    lastDryRun: {
      valid: true,
      mode: "goal",
      matchedMachines: ["m_mac_01"],
      planSummary: isIncomplete
        ? "goal on cpu — setup incomplete (1 machine)"
        : "goal on cpu (1 machine)",
      warnings: [],
      errors: [],
      modeRequirements: {
        devicePolicy: "required",
        wallPolicy: "required",
        supportsRuntimeConfig: true,
        supportsBootstrapRuntime: true,
      },
      modelCheck: {
        ok: true,
        source: "workspace_default",
        providerId: "prov_anthropic",
        providerKind: "anthropic",
        providerName: "Anthropic",
        modelId: "claude-sonnet-4-6",
        summary: "Anthropic · claude-sonnet-4-6 ready",
      },
      gitCheck: {
        ok: true,
        repoUrl: "https://example.org/acme/compiler.git",
        scheme: "https",
        readable: true,
        pushable: false,
        resolvedGitMode: "internal_mirror",
        clonePath: "/git/runs/<runId>.git",
        summary: "Upstream is readable without push access — Control will mirror internally.",
        warnings: [],
      },
    },
    structuredState: {
      rawYamlMode: true,
      device: "cpu",
      allocation: {
        machines: [{ machineId: "m_mac_01", cpuCores: 12, memoryMb: 65536 }],
      },
      gitAuthChoice: "auto",
      step: "guided",
    },
    summaryNote: isIncomplete
      ? "Drafted objective + base_ref + CPU pools (0 goals yet — still iterating)"
      : "Added 3 concrete deterministic smoke goals + digest-pinned runtime",
    createdAt: new Date(nowMs - 8 * 60_000).toISOString(),
    updatedAt: nowIso,
  });

  state.campaignDrafts = [
    makeDraft(
      DRAFT_BOOT_ID,
      activeDraftYaml,
      draftMode === "incomplete",
      GUIDED_SESSION_ID,
      GUIDED_SCOPE_ID,
    ),
    makeDraft(
      DRAFT_READY_ID,
      DIRECT_GOAL_YAML,
      false,
      GUIDED_READY_SESSION_ID,
      GUIDED_READY_SCOPE_ID,
    ),
    ...state.campaignDrafts.filter(
      (d) => d.draftId !== DRAFT_BOOT_ID && d.draftId !== DRAFT_READY_ID,
    ),
  ];

  // Seed failed / proposed / running setup run
  const existingCamp = state.campaigns.find((c) => c.campaignId === BOOT_CMP_ID);
  if (!existingCamp) {
    state.campaigns.unshift({
      campaignId: BOOT_CMP_ID,
      name: "compiler-017-baseline-goal",
      mode: "goal",
      yaml: INCOMPLETE_GOAL_YAML,
      repoUrl: "https://example.org/acme/compiler.git",
      createdAt: new Date(nowMs - 4 * 60_000).toISOString(),
    });
  }
  state.runYaml[BOOT_RUN_ID] = INCOMPLETE_GOAL_YAML;

  const bootstrapPayload =
    bootMode === "running"
      ? {
          status: "running" as const,
          objective:
            "Establish a reproducible, offline baseline at the pinned base_ref commit with clean-repeat ReleaseSafe and ReleaseFast checks.",
          repoUrl: "https://example.org/acme/compiler.git",
          stage: "inspecting",
          attempt: 1,
          startedAt: nowMs - 75_000,
          updatedAt: nowMs - 3_000,
          model: {
            providerId: "p_openai",
            providerKind: "openai",
            providerName: "OpenAI",
            modelId: "gpt-5.4",
            effort: "low",
          },
        }
      : bootMode === "proposed"
        ? {
            status: "proposed" as const,
            objective:
              "Establish a reproducible, offline baseline at the pinned base_ref commit with clean-repeat ReleaseSafe and ReleaseFast checks.",
            repoUrl: "https://example.org/acme/compiler.git",
            stage: "ready",
            attempt: 1,
            startedAt: nowMs - 115_000,
            updatedAt: nowMs - 18_000,
            model: {
              providerId: "p_openai",
              providerKind: "openai",
              providerName: "OpenAI",
              modelId: "gpt-5.4",
              effort: "medium",
            },
            proposal: {
              yaml: DIRECT_GOAL_YAML,
              summary: "Pinned offline OCI runtime with 3 deterministic smoke goals at base_ref.",
              rationale:
                "Verified base_ref commit and doc/langref/hello.zig; separated toolchain identity check from ReleaseSafe and ReleaseFast clean-repeat smoke goals.",
              inspectedFiles: ["build.zig", "doc/langref/hello.zig"],
              editablePaths: ["baseline/**"],
              device: "cpu",
              goals: [
                { id: "verify-toolchain", run: "baseline/verify_toolchain.sh" },
                { id: "smoke-release-safe", run: "baseline/run_smoke.sh ReleaseSafe" },
                { id: "smoke-release-fast", run: "baseline/run_smoke.sh ReleaseFast" },
              ],
            },
          }
        : {
            status: "failed" as const,
            objective:
              "Establish a reproducible, offline baseline at the pinned base_ref commit with clean-repeat ReleaseSafe and ReleaseFast checks.",
            repoUrl: "https://example.org/acme/compiler.git",
            stage: "failed",
            attempt: 1,
            startedAt: nowMs - 115_000,
            updatedAt: nowMs - 24_000,
            error:
              "Setup finished without proposing concrete goals or runtime. Fix the draft with concrete goals or retry with more specific guidance.",
            model: {
              providerId: "p_openai",
              providerKind: "openai",
              providerName: "OpenAI",
              modelId: "gpt-5.4",
              effort: "low",
            },
          };

  const templateRun = state.runs.run_goal_cuda ?? Object.values(state.runs)[0];
  state.runs[BOOT_RUN_ID] = {
    ...(templateRun ?? {}),
    runId: BOOT_RUN_ID,
    campaignId: BOOT_CMP_ID,
    campaignName: "compiler-017-baseline-goal",
    mode: "goal",
    status: bootMode === "running" ? "bootstrapping" : "awaiting_confirmation",
    live: false,
    createdAt: new Date(nowMs - 4 * 60_000).toISOString(),
    lanes: [],
    attemptsCount: 0,
    promotedCount: 0,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 0,
    usage: {
      inputTokens: 58_012,
      outputTokens: 770,
      cacheReadTokens: 31_923,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.063,
      calls: 3,
    },
    bootstrap: bootstrapPayload,
    hasRepository: true,
    progressSummary: "No goals configured",
  } as (typeof state.runs)[string];
}

function createPhaseRouteOverrides(
  toggles: Readonly<Record<string, string>>,
): readonly MockRouteOverride[] {
  const assistantMode = parseAssistantToggle(toggles.assistantState);
  const pluginsOverride: MockRouteOverride = (ctx) => {
    if (ctx.method !== "GET" || ctx.pathname !== "/v1/plugins") return null;
    if (assistantMode === "available" && thermyReloadSeq === 0) return null;
    const plugins = ctx.state.plugins.map((p) => {
      if (p.name !== "thermy") return p;
      if (assistantMode === "disabled") {
        const { uiEntry: _dropUi, ...rest } = p;
        return { ...rest, enabled: false };
      }
      const base = (p.uiEntry ?? "/v1/plugins/thermy/ui.js").split("?")[0];
      return { ...p, enabled: true, uiEntry: `${base}?toggle=${thermyReloadSeq}` };
    });
    return {
      body: {
        plugins,
        available: ctx.state.availablePlugins,
      },
    };
  };

  const bootMode = parseBootstrapToggle(toggles.bootstrapState);
  const bootstrapLogOverride: MockRouteOverride = (ctx) => {
    const match = /^\/v1\/runs\/([^/]+)\/bootstrap\/log$/.exec(ctx.pathname);
    if (ctx.method !== "GET" || !match) return null;
    const runId = decodeURIComponent(match[1] ?? "");
    if (runId !== BOOT_RUN_ID) return null;
    return { body: { runId, entries: makeBootstrapLogEntries(bootMode) } };
  };

  const guidedTurnsBySession = new Map<
    string,
    Array<{ id: string; userText: string; done: boolean; reply: string }>
  >([
    [
      GUIDED_SESSION_ID,
      [
        {
          id: "turn_g1",
          userText:
            "Collaborate with me on a Goal baseline campaign pinned to base_ref 89abcdef from our completed Research run.",
          done: true,
          reply:
            "I drafted the objective, pinned `base_ref: 89abcdef...`, and scoped `editable_paths: [baseline/**]` on the right. Launch stays blocked until we define concrete `goals[]` and an explicit runtime — tell me your OCI image digest or smoke scripts (or click **Ask Thermy to finish setup**) and I'll fill them in so we can launch directly.",
        },
      ],
    ],
    [
      GUIDED_READY_SESSION_ID,
      [
        {
          id: "turn_r1",
          userText:
            "Add the pinned offline OCI image digest and 3 deterministic smoke goals (toolchain identity, ReleaseSafe, ReleaseFast) at base_ref 89abcdef.",
          done: true,
          reply:
            "Done — I added `verify-toolchain`, `smoke-release-safe`, and `smoke-release-fast` with your digest-pinned offline OCI image and removed `runtime.bootstrap`. Preflight is **Verified** and ready to launch directly at `base_ref`.",
        },
      ],
    ],
  ]);

  const dryRunOverride: MockRouteOverride = (ctx) => {
    if (ctx.method !== "POST" || ctx.pathname !== "/v1/campaigns/dry-run") return null;
    const body =
      ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
    const yaml = typeof body.yaml === "string" ? body.yaml : "";
    const repoUrl = typeof body.repoUrl === "string" ? body.repoUrl.trim() : "";
    const modeMatch = /^\s*mode\s*:\s*(\S+)/m.exec(yaml);
    const rawMode = modeMatch?.[1]?.trim() ?? "goal";
    const mode =
      rawMode === "hill_climb" || rawMode === "goal" || rawMode === "research" ? rawMode : "goal";
    return {
      body: {
        valid: true,
        mode,
        planSummary:
          mode === "research"
            ? "Research run executes directly on Control."
            : `${mode} on cpu (1 matched machine)`,
        matchedMachines: mode === "research" ? [] : ["m_mac_01"],
        warnings: [],
        errors: [],
        modeRequirements:
          mode === "research"
            ? {
                devicePolicy: "none",
                wallPolicy: "none",
                supportsRuntimeConfig: false,
                supportsBootstrapRuntime: false,
              }
            : {
                devicePolicy: "required",
                wallPolicy: "required",
                supportsRuntimeConfig: true,
                supportsBootstrapRuntime: true,
              },
        readiness: { ready: true, issues: [] },
        modelCheck: {
          ok: true,
          source: "workspace_default",
          providerId: "prov_anthropic",
          providerKind: "anthropic",
          providerName: "Anthropic",
          modelId: "claude-sonnet-4-6",
          summary: "Anthropic · claude-sonnet-4-6 ready",
        },
        gitCheck: repoUrl
          ? {
              ok: true,
              repoUrl,
              scheme: "https",
              readable: true,
              pushable: false,
              resolvedGitMode: "internal_mirror",
              clonePath: "/git/runs/<runId>.git",
              summary: "Upstream is readable without push access — Control will mirror internally.",
              warnings: [],
            }
          : {
              ok: true,
              readable: true,
              pushable: true,
              resolvedGitMode: "internal_managed",
              clonePath: "/git/runs/<runId>.git",
              summary: "Control auto-provisions an internal Git repository.",
              warnings: [],
            },
      },
    };
  };

  const thermySendOverride: MockRouteOverride = (ctx) => {
    if (ctx.method !== "POST" || ctx.pathname !== "/v1/plugins/thermy/send") return null;
    const body =
      ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const sid =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : GUIDED_SESSION_ID;
    const existing = guidedTurnsBySession.get(sid) ?? [];
    const reply = text.includes("failed before launch")
      ? "I see the setup failure and loaded your starting YAML (with `runtime.bootstrap` removed). I'll verify the pinned `base_ref: 89abcdef...` commit, add concrete `goals[]` (`verify-toolchain`, `smoke-release-safe`, `smoke-release-fast`), and configure an explicit offline OCI image so you can launch directly."
      : "Got it — I'll remove `runtime.bootstrap: true`, pin an explicit offline OCI image, and add concrete deterministic `goals[]` (`verify-toolchain`, `smoke-release-safe`, `smoke-release-fast`) to `thermite.yaml` so **Launch campaign** unlocks directly.";
    guidedTurnsBySession.set(sid, [
      ...existing,
      {
        id: `turn_g_${existing.length + 1}`,
        userText: text,
        done: true,
        reply,
      },
    ]);
    return {
      body: {
        ok: true,
        handled: true,
        sessionId: sid,
        turnId: `turn_g_${existing.length + 1}`,
      },
    };
  };

  const guidedSessionOverride: MockRouteOverride = (ctx) => {
    const match = /^\/v1\/plugins\/thermy\/sessions\/([^/]+)$/.exec(ctx.pathname);
    if (ctx.method !== "GET" || !match) return null;
    const sid = decodeURIComponent(match[1] ?? "");
    const turns = guidedTurnsBySession.get(sid);
    if (!turns) return null;
    return {
      body: {
        session: {
          id: sid,
          title: "Campaign Setup · compiler-017-baseline-goal",
          updatedAt: new Date().toISOString(),
          current: true,
          scopeKind: "page",
          scopeId: sid === GUIDED_READY_SESSION_ID ? GUIDED_READY_SCOPE_ID : GUIDED_SCOPE_ID,
          turns,
        },
      },
    };
  };

  return [
    pluginsOverride,
    bootstrapLogOverride,
    dryRunOverride,
    thermySendOverride,
    guidedSessionOverride,
  ];
}

const guidedSetupClarityMockModule: MockupPhaseMockModule = {
  createRouteOverrides(toggles) {
    return createPhaseRouteOverrides(toggles);
  },
  installRuntime(ctx) {
    applyMockupState(ctx);
  },
  resetRuntime(ctx) {
    applyMockupState(ctx);
  },
};

export default guidedSetupClarityMockModule;
