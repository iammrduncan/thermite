import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CORE_ACTIONS, type CoreActionName, getCoreAction } from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as ComputeMod from "../src/app/ComputeView.tsx";
import type * as MachineDetailMod from "../src/app/MachineDetailView.tsx";
import type * as TemplateModalMod from "../src/app/NewCampaignTemplateModal.tsx";
import type * as SetupMod from "../src/app/SetupView.tsx";
import { createMockControlHandler } from "../src/mockup/mock-control.ts";
import {
  BASELINE_TABS,
  defaultToggleValues,
  type MockupPhaseManifest,
  parseToggleValues,
  resolveBaselineTabId,
  resolveManifestNote,
  resolvePhaseTabId,
  serializeToggleValues,
} from "../src/mockup/phase-types.ts";
import { MOCK_MATMUL_YAML, MOCKUP_SCENARIOS } from "../src/mockup/scenarios.ts";

async function callMock(
  ctrl: ReturnType<typeof createMockControlHandler>,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await ctrl.handleRequest(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  assert.ok(res, `Expected mock handler response for ${method} ${path}`);
  return res;
}

function assertMatchesActionOutput(name: CoreActionName, body: unknown) {
  const def = getCoreAction(name);
  assert.ok(def, `Missing CORE_ACTIONS entry for ${name}`);
  const parsed = def.output.safeParse(body);
  assert.equal(
    parsed.success,
    true,
    `${name} output failed Zod schema: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`,
  );
}

test("real-app mockup harness validates read endpoints against live CORE_ACTIONS Zod schemas across all 3 scenarios", async () => {
  for (const scenario of MOCKUP_SCENARIOS) {
    const ctrl = createMockControlHandler({ scenario: scenario.id });

    const health = await callMock(ctrl, "GET", "/v1/health");
    assert.equal(health.status ?? 200, 200);
    assert.equal((health.body as { ok?: boolean }).ok, true);

    const fileOriginHealth = await callMock(ctrl, "GET", "null/v1/health");
    assert.equal(fileOriginHealth.status ?? 200, 200);

    const authStatus = await callMock(ctrl, "GET", "/v1/auth/status");
    assert.equal((authStatus.body as { authenticated?: boolean }).authenticated, true);

    const readChecks: readonly [CoreActionName, string, string, unknown?][] = [
      ["campaigns.list", "GET", "/v1/campaigns"],
      ["campaigns.drafts_list", "GET", "/v1/campaigns/drafts"],
      ["runs.list", "GET", "/v1/runs"],
      ["needs.list", "GET", "/v1/needs?status=open"],
      ["machines.list", "GET", "/v1/machines"],
      ["machines.local_host_get", "GET", "/v1/machines/local-host"],
      ["kb.collections_list", "GET", "/v1/kb/collections"],
      ["kb.grants_list", "GET", "/v1/kb/grants"],
      ["kb.search", "POST", "/v1/kb/search", { query: "" }],
      ["events.list", "GET", "/v1/events"],
      ["logs.query", "GET", "/v1/logs?limit=50"],
      ["logs.facets", "GET", "/v1/logs/facets"],
      ["llm_requests.list", "GET", "/v1/llm-requests"],
      ["explorer.views_list", "GET", "/v1/explorer/views"],
      [
        "analytics.query",
        "POST",
        "/v1/analytics/query",
        {
          dataset: "llm_requests",
          measures: [{ agg: "count", alias: "requests" }],
          groupBy: ["model"],
          timeRange: "24h",
        },
      ],
      ["settings.get", "GET", "/v1/settings"],
      ["providers.list", "GET", "/v1/providers"],
      ["providers.catalog", "GET", "/v1/providers/catalog"],
      ["tokens.list", "GET", "/v1/tokens"],
      ["plugins.list", "GET", "/v1/plugins"],
      ["plugins.list", "GET", "/v1/plugins?refresh=true"],
      ["system.updates", "GET", "/v1/system/updates"],
      ["system.updates", "GET", "/v1/system/updates?refresh=true"],
      ["samples.matmul_cpu", "GET", "/v1/samples/matmul-cpu"],
      ["templates.list", "GET", "/v1/templates"],
      ["templates.get", "GET", "/v1/templates/matmul-cpu"],
      ["templates.get", "GET", "/v1/templates/cuda-fp8-gemm"],
      ["templates.get", "GET", "/v1/templates/kv-cache-survey"],
    ];

    for (const [name, method, path, body] of readChecks) {
      const res = await callMock(ctrl, method, path, body);
      assert.equal(res.status ?? 200, 200, `${scenario.id} ${name} status`);
      assertMatchesActionOutput(name, res.body);
    }

    if (scenario.id !== "fresh-install") {
      const runDetailChecks: readonly [CoreActionName, string, string][] = [
        ["runs.get", "GET", "/v1/runs/run_goal_cuda"],
        ["runs.get", "GET", "/v1/runs/run_hc_matmul"],
        ["runs.get", "GET", "/v1/runs/run_res_attention"],
        ["runs.get_campaign", "GET", "/v1/runs/run_goal_cuda/campaign"],
        ["attempts.list", "GET", "/v1/runs/run_goal_cuda/attempts"],
        ["attempts.diff", "GET", "/v1/runs/run_goal_cuda/attempts/att_cuda_06/diff"],
        ["attempts.logs", "GET", "/v1/runs/run_goal_cuda/attempts/att_cuda_06/logs"],
        ["ideas.list", "GET", "/v1/runs/run_goal_cuda/ideas"],
        ["machines.get", "GET", "/v1/machines/m_gpu_a"],
        ["campaigns.drafts_get", "GET", "/v1/campaigns/drafts/draft_matmul_cpu_pin"],
        ["kb.tree", "GET", "/v1/kb/tree?collectionId=col_cuda_port"],
        ["kb.tree", "GET", "/v1/kb/tree?collectionId=col_cuda_port&prefix=attempt-log"],
        ["kb.item_get", "GET", "/v1/kb/items/101"],
        ["kb.item_get", "GET", "/v1/kb/items/attempt-log%3Aatt_cuda_05"],
        ["logs.context", "GET", "/v1/logs/log_01/context"],
        ["llm_requests.get", "GET", "/v1/llm-requests/llm_req_01"],
        ["llm_requests.get", "GET", "/v1/llm-requests/llm_req_02"],
        ["llm_requests.get", "GET", "/v1/llm-requests/llm_req_03"],
        ["llm_requests.get", "GET", "/v1/llm-requests/llm_req_04"],
        ["llm_requests.get", "GET", "/v1/llm-requests/llm_req_05"],
        ["providers.models", "GET", "/v1/providers/prov_anthropic/models"],
      ];
      for (const [name, method, path] of runDetailChecks) {
        const res = await callMock(ctrl, method, path);
        assert.equal(res.status ?? 200, 200, `${scenario.id} ${name} ${path}`);
        assertMatchesActionOutput(name, res.body);
      }
    }
  }
  assert.ok(CORE_ACTIONS.length >= 84);
});

test("real-app mockup harness supports interactive in-memory mutations, resets, and custom routeOverrides", async () => {
  const ctrl = createMockControlHandler({
    scenario: "active-lab",
    routeOverrides: [
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/templates") {
          return { body: { templates: [{ id: "stub-starter", mode: "goal" }] } };
        }
        return null;
      },
    ],
  });

  // Custom Gate 4 routeOverride intercepts cleanly before built-in routes.
  const stub = await callMock(ctrl, "GET", "/v1/templates");
  assert.equal(stub.status ?? 200, 200);
  assert.deepEqual(stub.body, { templates: [{ id: "stub-starter", mode: "goal" }] });

  // Pause & resume run.
  const paused = await callMock(ctrl, "POST", "/v1/runs/run_goal_cuda/pause", {});
  assertMatchesActionOutput("runs.pause", paused.body);
  assert.equal((paused.body as { status: string }).status, "paused");

  // Enqueue & dismiss idea.
  const enq = await callMock(ctrl, "POST", "/v1/runs/run_goal_cuda/ideas", {
    title: "Test warp shuffle reduction",
    priority: "urgent",
  });
  assertMatchesActionOutput("ideas.enqueue", enq.body);
  const ideaId = (enq.body as { idea: { ideaId: string } }).idea.ideaId;
  const dis = await callMock(
    ctrl,
    "POST",
    `/v1/runs/run_goal_cuda/ideas/${encodeURIComponent(ideaId)}/dismiss`,
    { reason: "superseded" },
  );
  assertMatchesActionOutput("ideas.dismiss", dis.body);

  // Set frontier.
  const frontier = await callMock(ctrl, "POST", "/v1/runs/run_goal_cuda/frontier", {
    attemptId: "att_cuda_06",
  });
  assertMatchesActionOutput("runs.set_frontier", frontier.body);

  // Offline mode toggle via settings.update + section-scoped settings.get round-trip.
  const updatedSettings = await callMock(ctrl, "PATCH", "/v1/settings", {
    patch: { registries: { offlineMode: true } },
  });
  assertMatchesActionOutput("settings.update", updatedSettings.body);
  assert.equal(ctrl.getState().settings.registries.offlineMode, true);
  const regSectionOn = await callMock(ctrl, "GET", "/v1/settings?section=registries");
  assertMatchesActionOutput("settings.get", regSectionOn.body);
  assert.equal(
    (regSectionOn.body as { settings: { registries: { offlineMode: boolean } } }).settings
      .registries.offlineMode,
    true,
  );
  const updatedOff = await callMock(ctrl, "PATCH", "/v1/settings", {
    patch: { registries: { offlineMode: false, templates: { enabled: false } } },
  });
  assertMatchesActionOutput("settings.update", updatedOff.body);
  const regSectionOff = await callMock(ctrl, "GET", "/v1/settings?section=registries");
  assert.equal(
    (regSectionOff.body as { settings: { registries: { offlineMode: boolean } } }).settings
      .registries.offlineMode,
    false,
  );
  assert.equal(
    (
      regSectionOff.body as {
        settings: { registries: { templates: { enabled: boolean } } };
      }
    ).settings.registries.templates.enabled,
    false,
  );

  // Explorer logs.query honors key:value chips, comma-separated levels, streams, models, machines, sort, and relative histogram.
  const errWarnLogs = await callMock(ctrl, "GET", "/v1/logs?q=level%3Aerror%2Cwarn");
  assertMatchesActionOutput("logs.query", errWarnLogs.body);
  const errWarnEntries = (
    errWarnLogs.body as { entries: { level: string }[]; histogram: { total: number }[] }
  ).entries;
  assert.ok(errWarnEntries.length >= 2);
  assert.ok(errWarnEntries.every((e) => e.level === "error" || e.level === "warn"));
  assert.ok(
    (errWarnLogs.body as { histogram: { total: number }[] }).histogram.some((b) => b.total > 0),
  );

  const slowestLlm = await callMock(
    ctrl,
    "GET",
    "/v1/logs?q=source%3Allm_request&sort=duration&limit=5",
  );
  assertMatchesActionOutput("logs.query", slowestLlm.body);
  const slowestEntries = (slowestLlm.body as { entries: { requestId: string | null }[] }).entries;
  assert.equal(slowestEntries.length, 5);
  assert.equal(slowestEntries[0]?.requestId, "llm_req_02");

  const gpuMachineLogs = await callMock(
    ctrl,
    "GET",
    "/v1/logs?machineId=m_gpu_a&streams=stderr&attemptId=att_cuda_06",
  );
  assertMatchesActionOutput("logs.query", gpuMachineLogs.body);
  assert.ok((gpuMachineLogs.body as { entries: unknown[] }).entries.length >= 1);

  const strictMatmul = parseCampaignYaml(MOCK_MATMUL_YAML, { strict: true });
  assert.equal(strictMatmul.valid, true, strictMatmul.errors.join("; "));
  assert.deepEqual(strictMatmul.errors, []);

  // KB write + update + delete.
  const written = await callMock(ctrl, "POST", "/v1/kb/collections/col_shared_general/items", {
    title: "Mockup note",
    content: "Hello real app",
    path: "notes/mockup.md",
  });
  assertMatchesActionOutput("kb.item_write", written.body);
  const itemId = (written.body as { itemId: string }).itemId;
  const patched = await callMock(ctrl, "PATCH", `/v1/kb/items/${itemId}`, {
    title: "Mockup note v2",
  });
  assertMatchesActionOutput("kb.item_update", patched.body);
  const deleted = await callMock(ctrl, "DELETE", `/v1/kb/items/${itemId}`);
  assertMatchesActionOutput("kb.item_delete", deleted.body);

  // Token create & revoke.
  const tok = await callMock(ctrl, "POST", "/v1/tokens", {
    label: "agent-test",
    principalKind: "delegated_agent",
    capabilities: ["runs:read"],
  });
  assertMatchesActionOutput("tokens.create", tok.body);
  const grantId = (tok.body as { grant: { id: string } }).grant.id;
  const rev = await callMock(ctrl, "DELETE", `/v1/tokens/${grantId}`);
  assertMatchesActionOutput("tokens.revoke", rev.body);

  // Reset restores clean initial scenario state, and setRouteOverrides swaps overrides live.
  // runs.reset_lane and needs.list({ needId }) URL normalization match CORE_ACTIONS schemas.
  const firstRunId = Object.keys(ctrl.getState().runs)[0] ?? "run_matmul_01";
  const resetLaneRes = await callMock(ctrl, "POST", `/v1/runs/${firstRunId}/lanes/lane-1/reset`, {
    mode: "fresh_session",
    note: "Try tiled kernel",
  });
  assert.equal(resetLaneRes.status ?? 200, 200);
  assertMatchesActionOutput("runs.reset_lane", resetLaneRes.body);
  const firstNeed = ctrl.getState().needs[0];
  if (firstNeed) {
    const needByUrl = await callMock(
      ctrl,
      "GET",
      `/v1/needs?needId=${encodeURIComponent(`#/plugins/inbox?item=${firstNeed.needId}`)}`,
    );
    assert.equal(needByUrl.status ?? 200, 200);
    assertMatchesActionOutput("needs.list", needByUrl.body);
    assert.deepEqual(
      (needByUrl.body as { needs: Array<{ needId: string }> }).needs.map((n) => n.needId),
      [firstNeed.needId],
    );
    const needEmpty = await callMock(
      ctrl,
      "GET",
      `/v1/needs?needId=${encodeURIComponent("#/plugins/inbox?item=")}`,
    );
    assertMatchesActionOutput("needs.list", needEmpty.body);
    assert.deepEqual((needEmpty.body as { needs: unknown[] }).needs, []);
  }

  // Campaign drafts CRUD + launched draft transition (2A) validate against CORE_ACTIONS Zod schemas.
  const savedDraft = await callMock(ctrl, "POST", "/v1/campaigns/drafts", {
    name: "cpu-bench-draft",
    mode: "hill_climb",
    entry: "guided",
    device: "cpu",
    yaml: MOCK_MATMUL_YAML,
    guidedSessionId: "sess_draft_test_1",
    guidedScopeId: "campaign_setup:cpu-bench-draft",
  });
  assert.equal(savedDraft.status ?? 200, 200);
  assertMatchesActionOutput("campaigns.drafts_save", savedDraft.body);
  const newDraftId = (savedDraft.body as { draft: { draftId: string } }).draft.draftId;
  const loadedDraft = await callMock(
    ctrl,
    "GET",
    `/v1/campaigns/drafts/${encodeURIComponent(newDraftId)}`,
  );
  assertMatchesActionOutput("campaigns.drafts_get", loadedDraft.body);
  const createdCmp = await callMock(ctrl, "POST", "/v1/campaigns", {
    name: "cpu-bench-draft",
    yaml: MOCK_MATMUL_YAML,
    draftId: newDraftId,
  });
  const cmpId = (createdCmp.body as { campaignId: string }).campaignId;
  const startedRun = await callMock(
    ctrl,
    "POST",
    `/v1/campaigns/${encodeURIComponent(cmpId)}/runs`,
    {
      draftId: newDraftId,
    },
  );
  assertMatchesActionOutput("runs.start", startedRun.body);
  const launchedRunId = (startedRun.body as { runId: string }).runId;
  const afterLaunchList = await callMock(ctrl, "GET", "/v1/campaigns/drafts");
  assertMatchesActionOutput("campaigns.drafts_list", afterLaunchList.body);
  assert.equal(
    (afterLaunchList.body as { drafts: { draftId: string }[] }).drafts.some(
      (d) => d.draftId === newDraftId,
    ),
    false,
    "Launched draft must be hidden from default campaigns.drafts_list",
  );
  const afterLaunchDetail = await callMock(
    ctrl,
    "GET",
    `/v1/campaigns/drafts/${encodeURIComponent(newDraftId)}`,
  );
  assertMatchesActionOutput("campaigns.drafts_get", afterLaunchDetail.body);
  assert.equal(
    (afterLaunchDetail.body as { draft: { status: string; launchedRunId: string | null } }).draft
      .status,
    "launched",
  );
  assert.equal(
    (afterLaunchDetail.body as { draft: { status: string; launchedRunId: string | null } }).draft
      .launchedRunId,
    launchedRunId,
  );
  const delDraft = await callMock(ctrl, "DELETE", "/v1/campaigns/drafts/draft_llvm_goal");
  assertMatchesActionOutput("campaigns.drafts_delete", delDraft.body);

  ctrl.reset("active-lab");
  assert.equal(ctrl.getState().settings.registries.offlineMode, false);
  ctrl.setRouteOverrides([
    (ctx) => (ctx.pathname === "/v1/custom-phase-check" ? { body: { phase: "active" } } : null),
  ]);
  const liveOverride = await callMock(ctrl, "GET", "/v1/custom-phase-check");
  assert.deepEqual(liveOverride.body, { phase: "active" });
});

test("commit-pinned phase manifests resolve state-specific notes and apply cleanly to baseCommit", () => {
  const sample: MockupPhaseManifest = {
    id: "sample-phase",
    title: "Sample Phase",
    summary: "Sample",
    phaseDoc: "docs/plan/v1/phases/sample.md",
    baseCommit: "HEAD",
    tabs: [
      { id: "plugins", label: "1. Plugins", hash: "#/setup/plugins" },
      { id: "skills", label: "2. Skills", hash: "#/setup/skills-mcp" },
    ],
    toggles: [
      {
        id: "offline",
        label: "Offline",
        defaultValue: "off",
        options: [
          { value: "off", label: "OFF" },
          { value: "on", label: "ON" },
        ],
      },
    ],
    notes: [
      {
        paths: ["#/setup/plugins"],
        when: { offline: "on" },
        title: "Plugins Offline",
        surface: "SetupView.tsx",
        slots: ["Core IA: Setup › Plugins"],
        whatChanges: "0 outbound fetches",
        why: "Air-gapped support",
        checks: ["Check offline notice"],
      },
      {
        paths: ["#/setup/plugins"],
        title: "Plugins Online",
        surface: "SetupView.tsx",
        slots: ["Core IA: Setup › Plugins"],
        whatChanges: "Inline Update buttons",
        why: "In-place upgrades",
        checks: ["Click Update"],
      },
    ],
  };

  assert.equal(resolvePhaseTabId(sample, "#/setup/plugins"), "plugins");
  assert.equal(resolvePhaseTabId(sample, "#/unknown"), null);
  assert.deepEqual(defaultToggleValues(sample), { offline: "off" });

  const parsed = parseToggleValues(sample, "offline=on,bogus=1");
  assert.deepEqual(parsed, { offline: "on" });
  assert.equal(serializeToggleValues(parsed), "offline=on");

  const onlineNote = resolveManifestNote(sample, {
    routeHash: "#/setup/plugins",
    activeTabId: "plugins",
    scenario: "active-lab",
    toggles: { offline: "off" },
  });
  const offlineNote = resolveManifestNote(sample, {
    routeHash: "#/setup/plugins",
    activeTabId: "plugins",
    scenario: "active-lab",
    toggles: { offline: "on" },
  });
  const unchangedNote = resolveManifestNote(sample, {
    routeHash: "#/profile",
    activeTabId: null,
    scenario: "active-lab",
    toggles: { offline: "off" },
  });
  assert.equal(onlineNote.title, "Plugins Online");
  assert.equal(offlineNote.title, "Plugins Offline");
  assert.equal(unchangedNote.unchanged, true);

  for (const tab of BASELINE_TABS) {
    assert.equal(resolveBaselineTabId(tab.hash), tab.id);
  }

  // Validate every active & archived commit-pinned phase mockup in docs/plan/v1/mockups/.
  const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const out = execFileSync(process.execPath, ["scripts/mockup-patch.mjs", "check"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.match(out, /mockup-patch check: ok/);
});

test("the web-plugin preview builds against its pre-pricing Core revision", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "mockup-export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = resolve(dir, "web-plugin.html");
  // A clean git apply alone cannot detect an overlay importing newer Core exports.
  execFileSync(process.execPath, ["scripts/export-mockup.mjs", "--phase", "web-plugin", output], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
  });
  assert.match(readFileSync(output, "utf8"), /run_web_teacher_demo/);
});

test("Wave A templates.{list,get} mock-control parity, ThermiteClient calls, and NewCampaignTemplateModal helpers", async () => {
  const ctrl = createMockControlHandler({ scenario: "active-lab" });
  const client = createThermiteClient({
    baseUrl: "http://mockup.local",
    fetch: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const handled = await ctrl.handleRequest(url, init);
      assert.ok(handled, `Expected mock handler response for ${url}`);
      return new Response(JSON.stringify(handled.body), {
        status: handled.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const listed = await client.call("templates.list", {});
  assertMatchesActionOutput("templates.list", listed);
  assert.equal(listed.templates.length, 7);
  assert.deepEqual(listed.categories, ["compilers", "cpu-systems", "gpu-kernels", "ml-research"]);
  assert.equal(listed.source, "remote");
  assert.equal(listed.offlineMode, false);

  const canonicalIds = [
    "cuda-fp8-gemm",
    "kv-cache-survey",
    "llvm-pass-goal",
    "matmul-cpu",
    "rag-eval-synthesis",
    "rust-json-parser",
    "triton-flash-attn",
  ];
  assert.deepEqual(listed.templates.map((t) => t.id).sort(), canonicalIds);

  // Every canonical starter resolves via templates.get, validates strictly, and has zero fake repo URLs.
  for (const templateId of canonicalIds) {
    const detail = await client.call("templates.get", { templateId });
    assertMatchesActionOutput("templates.get", detail);
    assert.equal(detail.id, templateId);
    assert.doesNotMatch(detail.yaml, /^\s*repo\s*:\s*https?:\/\//im);
    const strict = parseCampaignYaml(detail.yaml, { strict: true });
    assert.equal(strict.valid, true, `${templateId}: ${strict.errors.join("; ")}`);
    assert.deepEqual(strict.errors, []);
  }

  // Server-side query filters on templates.list.
  const gpuOnly = await client.call("templates.list", { category: "gpu-kernels" });
  assert.deepEqual(gpuOnly.templates.map((t) => t.id).sort(), [
    "cuda-fp8-gemm",
    "triton-flash-attn",
  ]);
  const researchOnly = await client.call("templates.list", { mode: "research" });
  assert.deepEqual(researchOnly.templates.map((t) => t.id).sort(), [
    "kv-cache-survey",
    "rag-eval-synthesis",
  ]);
  const searchLlvm = await client.call("templates.list", { q: "llvm" });
  assert.deepEqual(
    searchLlvm.templates.map((t) => t.id),
    ["llvm-pass-goal"],
  );

  // Unknown slug returns 404; malformed slug returns 400.
  const notFound = await callMock(ctrl, "GET", "/v1/templates/nonexistent-starter");
  assert.equal(notFound.status, 404);
  const badSlug = await callMock(ctrl, "GET", "/v1/templates/Bad_Slug!");
  assert.equal(badSlug.status, 400);

  // Toggling offlineMode flips source -> "bundled" and offlineMode -> true.
  await client.call("settings.update", { patch: { registries: { offlineMode: true } } });
  const offlineList = await client.call("templates.list", {});
  assertMatchesActionOutput("templates.list", offlineList);
  assert.equal(offlineList.source, "bundled");
  assert.equal(offlineList.offlineMode, true);
  const offlineDetail = await client.call("templates.get", { templateId: "matmul-cpu" });
  assertMatchesActionOutput("templates.get", offlineDetail);
  assert.equal(offlineDetail.source, "bundled");
  assert.equal(offlineDetail.offlineMode, true);

  // Verify NewCampaignTemplateModal helpers & Tenet #2 (zero raw fetch("/v1/...") calls).
  const uiRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const modalSrc = readFileSync(resolve(uiRoot, "src/app/NewCampaignTemplateModal.tsx"), "utf8");
  const campaignsSrc = readFileSync(resolve(uiRoot, "src/app/CampaignsView.tsx"), "utf8");
  assert.doesNotMatch(modalSrc, /\bfetch\s*\(/, "NewCampaignTemplateModal must use ThermiteClient");
  assert.doesNotMatch(campaignsSrc, /\bfetch\s*\(/, "CampaignsView must use ThermiteClient");
  assert.match(modalSrc, /client\.call\(\s*"templates\.list"/);
  assert.match(modalSrc, /client\.call\(\s*"templates\.get"/);
  assert.doesNotMatch(modalSrc, /examples\/registry\.json/);
  assert.doesNotMatch(campaignsSrc, /examples\/registry\.json/);
  assert.doesNotMatch(campaignsSrc, /Load matmul-cpu sample/);
  assert.doesNotMatch(campaignsSrc, /Campaign mode/);
  assert.match(campaignsSrc, /data-testid="campaigns-change-template-btn"/);

  const vite = await createServer({
    root: uiRoot,
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const modalMod = (await vite.ssrLoadModule(
      "/src/app/NewCampaignTemplateModal.tsx",
    )) as typeof TemplateModalMod;
    assert.equal(modalMod.formatTemplateSourceStatus("remote", false).pill, "Remote");
    assert.equal(modalMod.formatTemplateSourceStatus("cache", false).pill, "Cache");
    assert.equal(modalMod.formatTemplateSourceStatus("bundled", false).pill, "Bundled");
    assert.equal(modalMod.formatTemplateSourceStatus("bundled", true).pill, "Offline");
    assert.equal(modalMod.formatTemplateSourceStatus("remote", true).pill, "Offline");
    assert.equal(
      modalMod.filterCuratedTemplates(listed.templates, {
        category: "gpu-kernels",
        mode: "goal",
        query: "fp8",
      }).length,
      1,
    );
    assert.equal(modalMod.filterBlankStarters({ mode: "research", query: "" }).length, 1);
  } finally {
    await vite.close();
  }
});

test("Wave B plugins.{list,update}, system.updates, runnerVersion mock-control parity, and single-home calm Update UI", async () => {
  const ctrl = createMockControlHandler({ scenario: "active-lab" });
  const client = createThermiteClient({
    baseUrl: "http://mockup.local",
    fetch: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const handled = await ctrl.handleRequest(url, init);
      assert.ok(handled, `Expected mock handler response for ${url}`);
      return new Response(JSON.stringify(handled.body), {
        status: handled.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  // 1. machines.* include runnerVersion matching live Zod schemas.
  const machinesRes = await client.call("machines.list", {});
  assertMatchesActionOutput("machines.list", machinesRes);
  const gpuB = machinesRes.machines.find((m) => m.machineId === "m_gpu_b");
  assert.equal(gpuB?.runnerVersion, "0.9.9");
  const gpuA = machinesRes.machines.find((m) => m.machineId === "m_gpu_a");
  assert.equal(gpuA?.runnerVersion, "1.0.0-alpha.0");
  const gpuBDetail = await client.call("machines.get", { machineId: "m_gpu_b" });
  assertMatchesActionOutput("machines.get", gpuBDetail);
  assert.equal(gpuBDetail.runnerVersion, "0.9.9");

  // 2. plugins.list ({ refresh }) returns enriched update metadata.
  const listed = await client.call("plugins.list", { refresh: true });
  assertMatchesActionOutput("plugins.list", listed);
  assert.equal(listed.offlineMode, false);
  assert.equal(listed.registrySource, "remote");
  const webrtc = listed.plugins.find((p) => p.name === "p2p-webrtc");
  assert.equal(webrtc?.updateAvailable, true);
  assert.equal(webrtc?.latestVersion, "1.1.0");
  assert.ok(webrtc?.updateSummary);
  assert.ok(webrtc?.changelogUrl);

  // 3. system.updates returns Control release, runner drift, and plugin update map.
  const updates = await client.call("system.updates", { refresh: true });
  assertMatchesActionOutput("system.updates", updates);
  assert.equal(updates.offlineMode, false);
  assert.equal(updates.control.current, "1.0.0-alpha.0");
  assert.equal(updates.control.latest, "1.0.0-alpha.1");
  assert.equal(updates.control.updateAvailable, true);
  assert.equal(updates.controlUpgradeCommand, "thermite update");
  assert.match(updates.upgradeCommand, /join\.sh.*--upgrade/);
  const runnerDriftB = updates.runners.find((r) => r.machineId === "m_gpu_b");
  assert.equal(runnerDriftB?.runnerVersion, "0.9.9");
  assert.equal(runnerDriftB?.status, "outdated");
  const runnerDriftA = updates.runners.find((r) => r.machineId === "m_gpu_a");
  assert.equal(runnerDriftA?.status, "current");

  // 4. plugins.update upgrades in place, reports honest restartRecommended, and handles errors.
  const upWebrtc = await client.call("plugins.update", { name: "p2p-webrtc" });
  assertMatchesActionOutput("plugins.update", upWebrtc);
  assert.equal(upWebrtc.updated, true);
  assert.equal(upWebrtc.previousVersion, "1.0.0");
  assert.equal(upWebrtc.version, "1.1.0");
  assert.equal(upWebrtc.restartRecommended, true);
  assert.equal(upWebrtc.reloadedLive, false);

  const upSemantic = await client.call("plugins.update", { name: "knowledge-semantic" });
  assertMatchesActionOutput("plugins.update", upSemantic);
  assert.equal(upSemantic.updated, true);
  assert.equal(upSemantic.version, "1.0.2");
  assert.equal(upSemantic.reloadedLive, true);
  assert.equal(upSemantic.restartRecommended, false);

  const afterList = await client.call("plugins.list", {});
  assertMatchesActionOutput("plugins.list", afterList);
  assert.equal(afterList.plugins.find((p) => p.name === "p2p-webrtc")?.version, "1.1.0");
  assert.equal(afterList.plugins.find((p) => p.name === "p2p-webrtc")?.updateAvailable, false);
  assert.equal(afterList.plugins.find((p) => p.name === "p2p-webrtc")?.restartRecommended, true);

  const unknownUp = await callMock(ctrl, "POST", "/v1/plugins/nonexistent-plugin/update", {});
  assert.equal(unknownUp.status, 404);
  const badSlugUp = await callMock(ctrl, "POST", "/v1/plugins/Bad_Slug!/update", {});
  assert.equal(badSlugUp.status, 400);

  // Core dashboards plugin is present by default and refuses update (409) and disable/uninstall (403).
  const dashboardsPlug = afterList.plugins.find((p) => p.name === "dashboards");
  assert.equal(dashboardsPlug?.core, true);
  assert.equal(dashboardsPlug?.bundled, true);
  const coreUpdate = await callMock(ctrl, "POST", "/v1/plugins/dashboards/update", {});
  assert.equal(coreUpdate.status, 409);
  const coreDisable = await callMock(ctrl, "PATCH", "/v1/plugins/dashboards", { enabled: false });
  assert.equal(coreDisable.status, 403);
  const coreUninstall = await callMock(ctrl, "DELETE", "/v1/plugins/dashboards");
  assert.equal(coreUninstall.status, 403);

  // 5. Offline mode pauses remote plugin & Control checks (409 on remote update) while keeping local runner drift.
  await client.call("settings.update", { patch: { registries: { offlineMode: true } } });
  const offlinePlugins = await client.call("plugins.list", {});
  assertMatchesActionOutput("plugins.list", offlinePlugins);
  assert.equal(offlinePlugins.offlineMode, true);
  assert.equal(offlinePlugins.registrySource, "offline");
  assert.equal(
    offlinePlugins.plugins.every((p) => !p.updateAvailable),
    true,
  );
  const offlineUpdate = await callMock(
    ctrl,
    "POST",
    "/v1/plugins/machinelearning-models/update",
    {},
  );
  assert.equal(offlineUpdate.status, 409);

  const offlineSys = await client.call("system.updates", {});
  assertMatchesActionOutput("system.updates", offlineSys);
  assert.equal(offlineSys.offlineMode, true);
  assert.equal(offlineSys.control.updateAvailable, false);
  assert.equal(offlineSys.control.latest, null);
  assert.equal(
    offlineSys.runners.find((r) => r.machineId === "m_gpu_b")?.status,
    "outdated",
    "Local runner drift must continue computing in offline mode",
  );

  // 6. Source-level Tenet #2 (zero raw fetch) and zero internal dev jargon checks.
  const uiRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const setupSrc = readFileSync(resolve(uiRoot, "src/app/SetupView.tsx"), "utf8");
  const computeSrc = readFileSync(resolve(uiRoot, "src/app/ComputeView.tsx"), "utf8");
  const detailSrc = readFileSync(resolve(uiRoot, "src/app/MachineDetailView.tsx"), "utf8");
  for (const [label, src] of [
    ["SetupView.tsx", setupSrc],
    ["ComputeView.tsx", computeSrc],
    ["MachineDetailView.tsx", detailSrc],
  ] as const) {
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${label} must use typed ThermiteClient wrappers`);
    assert.doesNotMatch(
      src,
      /\$THERMITE_DATA_DIR\/plugins\//,
      `${label}: no internal data dir jargon`,
    );
    assert.doesNotMatch(src, /releases\.json/, `${label}: no internal releases.json jargon`);
    assert.doesNotMatch(src, /multi-file ESM/i, `${label}: no internal multi-file ESM jargon`);
  }
  assert.match(setupSrc, /Api\.listPlugins\(/);
  assert.match(setupSrc, /Api\.updatePlugin\(/);
  assert.match(setupSrc, /Api\.getSystemUpdates\(/);
  assert.match(computeSrc, /Api\.getSystemUpdates\(/);
  assert.match(detailSrc, /Api\.getSystemUpdates\(/);

  // 7. SSR render checks for Wave B UI components & GAP-X07 pool filter.
  const vite = await createServer({
    root: uiRoot,
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    const setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
    const computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    const detailMod = (await vite.ssrLoadModule(
      "/src/app/MachineDetailView.tsx",
    )) as typeof MachineDetailMod;

    // Typed api.ts wrappers work directly with client.call.
    await client.call("settings.update", { patch: { registries: { offlineMode: false } } });
    const apiListed = await apiMod.listPlugins(client, { refresh: true });
    assertMatchesActionOutput("plugins.list", apiListed);
    const apiSys = await apiMod.getSystemUpdates(client, { refresh: true });
    assertMatchesActionOutput("system.updates", apiSys);
    const apiUpdated = await apiMod.updatePlugin(client, { name: "machinelearning-models" });
    assertMatchesActionOutput("plugins.update", apiUpdated);
    assert.equal(apiUpdated.version, "1.2.0");

    // URL safety helper blocks javascript: URLs and allows https:.
    assert.equal(setupMod.isSafeExternalUrl("javascript:alert(1)"), null);
    assert.equal(
      setupMod.isSafeExternalUrl("https://github.com/iammrduncan/thermite/releases/tag/v1.0.0"),
      "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0",
    );

    // Setup › Plugins: Core badge (zero Disable/Uninstall), version delta, updateSummary, changelogUrl, Restart recommended, secondary Update all, responsive layout.
    const pluginsOnlineHtml = renderToStaticMarkup(
      createElement(setupMod.InstalledPluginsSection, {
        plugins: [
          {
            name: "dashboards",
            version: "1.0.0",
            description: "Built-in telemetry dashboards.",
            enabled: true,
            core: true,
            bundled: true,
          },
          {
            name: "p2p-webrtc",
            version: "1.0.0",
            latestVersion: "1.1.0",
            updateAvailable: true,
            updateSource: "remote",
            updateSummary: "Faster ICE restart recovery.",
            changelogUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.1",
            description: "NAT-traversing WebRTC transport.",
            enabled: true,
            seededByDefault: true,
          },
          {
            name: "machinelearning-models",
            version: "1.2.0",
            description: "Model artifact prewarming.",
            enabled: true,
            restartRecommended: true,
          },
        ],
        offlineMode: false,
        activeTheme: null,
        loading: false,
        error: "",
        onReload: () => {},
        togglingName: "",
        uninstallingName: "",
        applyingThemeName: "",
        updatingName: "",
        updatingAll: false,
        restartNotes: {
          "machinelearning-models": "Restart Control to finish applying this plugin update.",
        },
        onUpdatePlugin: () => () => {},
        onUpdateAll: () => {},
        onApplyTheme: () => () => {},
        onToggleEnabled: () => () => {},
        onUninstall: () => () => {},
      }),
    );
    assert.match(pluginsOnlineHtml, /data-testid="plugins-updates-banner"/);
    assert.match(pluginsOnlineHtml, /data-testid="plugins-update-all-btn"/);
    assert.doesNotMatch(
      pluginsOnlineHtml,
      /\bbg-primary\b/,
      "Update all must be secondary outline",
    );
    assert.match(pluginsOnlineHtml, /flex-col gap-2\.5 px-4 py-3 sm:flex-row/);
    assert.match(pluginsOnlineHtml, /v1\.0\.0 → v1\.1\.0/);
    assert.match(pluginsOnlineHtml, /Faster ICE restart recovery\./);
    assert.match(pluginsOnlineHtml, /data-testid="plugin-changelog-link-p2p-webrtc"/);
    assert.match(pluginsOnlineHtml, /Update to v1\.1\.0/);
    assert.match(pluginsOnlineHtml, /data-testid="plugin-core-badge-dashboards"[^>]*>Core</);
    assert.match(pluginsOnlineHtml, /Restart recommended/);
    const coreRowEnd = pluginsOnlineHtml.indexOf('data-testid="plugin-row-p2p-webrtc"');
    const coreRowSlice = pluginsOnlineHtml.slice(
      pluginsOnlineHtml.indexOf('data-testid="plugin-row-dashboards"'),
      coreRowEnd,
    );
    assert.doesNotMatch(coreRowSlice, />Disable</, "Core plugin must not show Disable");
    assert.doesNotMatch(coreRowSlice, />Uninstall</, "Core plugin must not show Uninstall");

    // Setup › Plugins offline state suppresses remote updates and renders inline offline notice.
    const pluginsOfflineHtml = renderToStaticMarkup(
      createElement(setupMod.InstalledPluginsSection, {
        plugins: [
          {
            name: "p2p-webrtc",
            version: "1.0.0",
            latestVersion: "1.1.0",
            updateAvailable: true,
            updateSource: "remote",
            description: "NAT-traversing WebRTC transport.",
            enabled: true,
          },
        ],
        offlineMode: true,
        activeTheme: null,
        loading: false,
        error: "",
        onReload: () => {},
        togglingName: "",
        uninstallingName: "",
        applyingThemeName: "",
        updatingName: "",
        updatingAll: false,
        restartNotes: {},
        onUpdatePlugin: () => () => {},
        onUpdateAll: () => {},
        onApplyTheme: () => () => {},
        onToggleEnabled: () => () => {},
        onUninstall: () => () => {},
      }),
    );
    assert.match(pluginsOfflineHtml, /data-testid="plugins-offline-notice"/);
    assert.doesNotMatch(pluginsOfflineHtml, /data-testid="plugins-updates-banner"/);
    assert.doesNotMatch(pluginsOfflineHtml, /data-testid="plugin-update-btn-p2p-webrtc"/);

    // Setup › System ControlUpdatesSection: Control-only, ZERO runner rows, ZERO join.sh.
    const sysAvailHtml = renderToStaticMarkup(
      createElement(setupMod.ControlUpdatesSection, {
        updates: {
          offlineMode: false,
          control: {
            current: "1.0.0-alpha.0",
            latest: "1.0.0-alpha.1",
            updateAvailable: true,
            upgradeCommand: "thermite update",
            notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.1",
          },
          controlUpgradeCommand: "thermite update",
        },
      }),
    );
    assert.match(sysAvailHtml, /Control v1\.0\.0-alpha\.0 → v1\.0\.0-alpha\.1 available/);
    assert.match(sysAvailHtml, /thermite update/);
    assert.match(sysAvailHtml, /Release notes/);
    assert.doesNotMatch(sysAvailHtml, /join\.sh/, "Setup › System must never show join.sh");
    assert.doesNotMatch(sysAvailHtml, /gpu-node-/, "Setup › System must never show runner rows");

    const sysOfflineHtml = renderToStaticMarkup(
      createElement(setupMod.ControlUpdatesSection, {
        updates: {
          offlineMode: true,
          control: { current: "1.0.0-alpha.0", latest: null, updateAvailable: false },
        },
      }),
    );
    assert.match(sysOfflineHtml, /data-testid="system-updates-offline"/);
    assert.match(sysOfflineHtml, /0 outbound requests/);
    assert.doesNotMatch(sysOfflineHtml, /join\.sh/);

    // Compute pool filter GAP-X07: CUDA MPS never misclassified as Apple Metal/MLX.
    const mpsMachine = ctrl.getState().machines.find((m) => m.machineId === "m_gpu_b");
    const macMachine = ctrl.getState().machines.find((m) => m.machineId === "m_mac_01");
    assert.ok(mpsMachine && macMachine);
    assert.equal(computeMod.matchesPoolFilter(mpsMachine, "cuda"), true);
    assert.equal(computeMod.matchesPoolFilter(mpsMachine, "mlx"), false);
    assert.equal(computeMod.matchesPoolFilter(macMachine, "mlx"), true);
    assert.equal(computeMod.matchesPoolFilter(macMachine, "cuda"), false);

    // Compute RunnerUpdatesBanner + MachineDetail MachineRunnerUpdateCallout.
    const computeBannerHtml = renderToStaticMarkup(
      createElement(computeMod.RunnerUpdatesBanner, {
        runners: [
          {
            machineId: "m_gpu_a",
            name: "gpu-node-a",
            runnerVersion: "1.0.0-alpha.0",
            status: "current",
          },
          {
            machineId: "m_gpu_b",
            name: "gpu-node-b",
            runnerVersion: "0.9.9",
            status: "outdated",
          },
        ],
        controlVersion: "1.0.0-alpha.0",
        upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
      }),
    );
    assert.match(computeBannerHtml, /data-testid="compute-runner-updates-banner"/);
    assert.match(computeBannerHtml, /1 runner outdated/);
    assert.match(computeBannerHtml, /gpu-node-b v0\.9\.9/);
    assert.match(computeBannerHtml, /Control v1\.0\.0-alpha\.0/);
    assert.match(computeBannerHtml, /join\.sh.*--upgrade/);

    const detailCalloutHtml = renderToStaticMarkup(
      createElement(detailMod.MachineRunnerUpdateCallout, {
        runnerVersion: "0.9.9",
        status: "outdated",
        controlVersion: "1.0.0-alpha.0",
        upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
      }),
    );
    assert.match(detailCalloutHtml, /data-testid="machine-detail-runner-update"/);
    assert.match(detailCalloutHtml, /Runner v0\.9\.9 is behind Control v1\.0\.0-alpha\.0/);
    assert.match(detailCalloutHtml, /join\.sh.*--upgrade/);

    const detailIncompatHtml = renderToStaticMarkup(
      createElement(detailMod.MachineRunnerUpdateCallout, {
        runnerVersion: "0.8.0",
        status: "incompatible",
        controlVersion: "1.0.0-alpha.0",
        upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
      }),
    );
    assert.match(detailIncompatHtml, /data-tone="wrong"/);
    assert.match(detailIncompatHtml, /is incompatible with/);
  } finally {
    await vite.close();
  }
});

test("Wave D explorer.views_*, analytics.query, POST /v1/explorer/export, and Core dashboards mock-control parity", async () => {
  const ctrl = createMockControlHandler({ scenario: "active-lab" });
  const client = createThermiteClient({
    baseUrl: "http://mockup.local",
    fetch: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const handled = await ctrl.handleRequest(url, init);
      assert.ok(handled, `Expected mock handler response for ${url}`);
      const contentType = handled.headers?.["content-type"] ?? "application/json";
      const payload =
        typeof handled.body === "string" && !contentType.includes("application/json")
          ? handled.body
          : JSON.stringify(handled.body);
      return new Response(payload, {
        status: handled.status ?? 200,
        headers: { "content-type": contentType, ...handled.headers },
      });
    },
  });

  // 1. explorer.views_list / save / delete validate against CORE_ACTIONS Zod schemas.
  const listed = await client.call("explorer.views_list", {});
  assertMatchesActionOutput("explorer.views_list", listed);
  assert.ok(listed.views.some((v) => v.name === "Errors & warnings"));
  const errView = listed.views.find((v) => v.name === "Errors & warnings");
  assert.equal(errView?.querySpec.q, "level:error,warn");
  assert.doesNotMatch(errView?.querySpec.q ?? "", /\bOR\b/);

  const saved = await client.call("explorer.views_save", {
    name: "Slowest LLM calls",
    description: "Top slow requests",
    querySpec: { sources: ["llm_request"], sort: "duration", order: "desc" },
  });
  assertMatchesActionOutput("explorer.views_save", saved);
  assert.equal(saved.view.name, "Slowest LLM calls");

  const deleted = await client.call("explorer.views_delete", { viewId: saved.view.id });
  assertMatchesActionOutput("explorer.views_delete", deleted);
  assert.equal(deleted.deleted, true);

  // Builtin views reject delete & overwrite (403).
  const delBuiltin = await callMock(ctrl, "DELETE", "/v1/explorer/views/builtin-errors-warnings");
  assert.equal(delBuiltin.status, 403);

  // 2. analytics.query validates across all 5 datasets.
  for (const spec of [
    {
      dataset: "llm_requests" as const,
      measures: [
        { agg: "sum" as const, field: "total_tokens", alias: "tokens" },
        { agg: "p95" as const, field: "duration_ms", alias: "p95_ms" },
      ],
      groupBy: ["model" as const],
      timeBucketSec: 300,
      timeRange: "24h" as const,
    },
    {
      dataset: "logs" as const,
      measures: [{ agg: "count" as const, alias: "lines" }],
      groupBy: ["level" as const],
      timeRange: "24h" as const,
    },
    {
      dataset: "attempts" as const,
      measures: [{ agg: "count" as const, alias: "attempts" }],
      groupBy: ["outcome" as const],
      timeRange: "24h" as const,
    },
    {
      dataset: "events" as const,
      measures: [{ agg: "count" as const, alias: "events" }],
      groupBy: ["source" as const],
      timeRange: "24h" as const,
    },
    {
      dataset: "machines" as const,
      measures: [{ agg: "avg" as const, field: "val_avg", alias: "gpu_avg" }],
      groupBy: ["machine_id" as const],
      timeRange: "24h" as const,
    },
  ]) {
    const res = await client.call("analytics.query", spec);
    assertMatchesActionOutput("analytics.query", res);
    assert.equal(res.dataset, spec.dataset);
    assert.ok(res.rows.length >= 1, `Expected rows for dataset ${spec.dataset}`);
  }

  // 3. logs.query supports includeContentPreview & durationMs.
  const previewRes = await client.call("logs.query", {
    sources: ["llm_request"],
    sort: "duration",
    includeContentPreview: true,
    limit: 5,
  });
  assertMatchesActionOutput("logs.query", previewRes);
  assert.ok(previewRes.entries.length >= 1);
  assert.equal(typeof previewRes.entries[0]?.durationMs, "number");

  // 4. POST /v1/explorer/export streams JSONL and CSV with Plane 1 gitClonePath.
  const jsonlRes = await callMock(ctrl, "POST", "/v1/explorer/export", {
    format: "jsonl",
    includePayloads: true,
  });
  assert.equal(jsonlRes.status, 200);
  assert.match(String(jsonlRes.headers?.["content-type"]), /application\/x-ndjson/);
  assert.equal(jsonlRes.headers?.["x-thermite-export-max-rows"], "50000");
  assert.match(String(jsonlRes.body), /\/git\/runs\/run_/);

  const csvRes = await callMock(ctrl, "POST", "/v1/explorer/export", {
    format: "csv",
    includePayloads: false,
  });
  assert.equal(csvRes.status, 200);
  assert.match(String(csvRes.headers?.["content-type"]), /text\/csv/);
  assert.match(String(csvRes.body), /^id,atMs,seq,source,/);

  // 5. plugins.list includes core:true dashboards plugin.
  const plugs = await client.call("plugins.list", {});
  assertMatchesActionOutput("plugins.list", plugs);
  const dash = plugs.plugins.find((p) => p.name === "dashboards");
  assert.equal(dash?.core, true);
  assert.equal(dash?.enabled, true);
});

test("bundled Control plugins stay in sync with mockup harness (scenarios, server, mock-control)", async () => {
  const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const bundledRoot = resolve(repoRoot, "packages/control/src/plugins");
  const bundledPlugins: Array<{ name: string; slug: string; hasUi: boolean }> = [];
  for (const entry of readdirSync(bundledRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = resolve(bundledRoot, entry.name, "plugin.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string };
    const name = manifest.name?.trim() || entry.name;
    const hasUi = existsSync(resolve(bundledRoot, entry.name, "ui/client.mjs"));
    bundledPlugins.push({ name, slug: entry.name, hasUi });
  }
  assert.ok(bundledPlugins.length >= 6, "Expected bundled Control plugins to be discovered");

  const ctrl = createMockControlHandler({ scenario: "active-lab" });
  const client = createThermiteClient({
    baseUrl: "http://mockup.local",
    fetch: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const handled = await ctrl.handleRequest(url, init);
      assert.ok(handled, `Expected mock handler response for ${url}`);
      return new Response(JSON.stringify(handled.body), {
        status: handled.status ?? 200,
        headers: { "content-type": "application/json", ...handled.headers },
      });
    },
  });
  const listed = await client.call("plugins.list", {});
  assertMatchesActionOutput("plugins.list", listed);

  for (const bp of bundledPlugins) {
    const found = listed.plugins.find((p) => p.name === bp.name);
    assert.ok(
      found,
      `Bundled Control plugin "${bp.name}" is missing from packages/ui/src/mockup/scenarios.ts defaultPlugins()`,
    );
    assert.equal(found.bundled, true, `Bundled plugin "${bp.name}" must set bundled: true`);
    assert.equal(found.enabled, true, `Bundled plugin "${bp.name}" must default enabled: true`);
    if (bp.hasUi) {
      assert.equal(
        found.uiEntry,
        `/v1/plugins/${bp.name}/ui.js`,
        `Bundled UI plugin "${bp.name}" must expose uiEntry "/v1/plugins/${bp.name}/ui.js" in scenarios.ts`,
      );
    } else {
      assert.equal(
        found.uiEntry,
        undefined,
        `Headless bundled plugin "${bp.name}" must not advertise a non-existent uiEntry`,
      );
    }
  }

  // Verify scripts/mockup-server.mjs resolves bundled plugin UI bundles and Thermy SSE stream.
  const serverSrc = readFileSync(resolve(repoRoot, "scripts/mockup-server.mjs"), "utf8");
  assert.match(serverSrc, /packages\/control\/src\/plugins/);
  assert.match(serverSrc, /\/v1\/plugins\/thermy\/stream/);

  // Verify primary read endpoints for bundled UI plugins return 200 in mock-control.ts.
  const requiredMockRoutes: readonly string[] = [
    "/v1/plugins/thermy/status",
    "/v1/plugins/thermy/briefing",
    "/v1/plugins/thermy/sessions",
    "/v1/plugins/thermy/inbox",
    "/v1/plugins/thermy/permissions",
    "/v1/plugins/thermy/config",
    "/v1/plugins/dashboards/items",
    "/v1/plugins/notebooks/items",
    "/v1/plugins/notebooks/sessions",
    "/v1/plugins/nats/overview",
    "/v1/plugins/nats/streams",
    "/v1/plugins/web/providers",
  ];
  for (const path of requiredMockRoutes) {
    const res = await callMock(ctrl, "GET", path);
    assert.equal(
      res.status ?? 200,
      200,
      `Expected mock-control GET ${path} to return 200 (got ${res.status})`,
    );
  }

  // Verify M3 Thermy Morning Desk & Inbox Briefing routes and config fields stay synced.
  const briefingRes = await callMock(ctrl, "GET", "/v1/plugins/thermy/briefing");
  const briefingBody = briefingRes.body as {
    source?: string;
    status?: string;
    narrative?: string;
  };
  assert.equal(briefingBody.source, "thermy");
  assert.equal(briefingBody.status, "ready");
  assert.ok(typeof briefingBody.narrative === "string" && briefingBody.narrative.length > 0);

  const briefRefreshRes = await callMock(ctrl, "POST", "/v1/plugins/thermy/briefing/refresh", {
    force: true,
  });
  assert.equal(briefRefreshRes.status ?? 200, 200);
  assert.equal((briefRefreshRes.body as { status?: string }).status, "ready");

  const inboxListRes = await callMock(ctrl, "GET", "/v1/plugins/thermy/inbox");
  const inboxItems = (
    inboxListRes.body as {
      items?: Array<{
        id: string;
        rawSummary?: string;
        needKind?: string;
        briefing?: { status?: string; headline?: string; bodyMarkdown?: string };
      }>;
    }
  ).items;
  assert.ok(Array.isArray(inboxItems) && inboxItems.length > 0);
  const firstItem = inboxItems[0];
  assert.ok(firstItem);
  assert.ok(firstItem.rawSummary);
  assert.ok(firstItem.needKind);
  assert.equal(firstItem.briefing?.status, "ready");

  const inboxGetRes = await callMock(
    ctrl,
    "GET",
    `/v1/plugins/thermy/inbox/${encodeURIComponent(firstItem.id)}`,
  );
  assert.equal(inboxGetRes.status ?? 200, 200);
  const inboxGetBody = inboxGetRes.body as {
    item?: { id?: string };
    investigationSteps?: Array<{ tool: string; ok: boolean }>;
    replies?: unknown[];
  };
  assert.equal(inboxGetBody.item?.id, firstItem.id);
  assert.ok(Array.isArray(inboxGetBody.investigationSteps));
  assert.ok(Array.isArray(inboxGetBody.replies));

  const inboxRefreshRes = await callMock(
    ctrl,
    "POST",
    `/v1/plugins/thermy/inbox/${encodeURIComponent(firstItem.id)}/briefing/refresh`,
    { force: true },
  );
  assert.equal(inboxRefreshRes.status ?? 200, 200);
  assert.equal((inboxRefreshRes.body as { itemId?: string }).itemId, firstItem.id);

  const cfgRes = await callMock(ctrl, "GET", "/v1/plugins/thermy/config");
  const cfgBody = cfgRes.body as {
    autoBriefInbox?: boolean;
    autoBriefHome?: boolean;
    autoBriefEffort?: string;
    autoBriefKinds?: string[];
  };
  assert.equal(cfgBody.autoBriefInbox, true);
  assert.equal(cfgBody.autoBriefHome, true);
  assert.equal(cfgBody.autoBriefEffort, "low");
  assert.deepEqual(cfgBody.autoBriefKinds, []);

  await callMock(ctrl, "PATCH", "/v1/plugins/thermy/config", {
    autoBriefHome: false,
    autoBriefEffort: "high",
  });
  const cfgAfter = (await callMock(ctrl, "GET", "/v1/plugins/thermy/config")).body as {
    autoBriefHome?: boolean;
    autoBriefEffort?: string;
  };
  assert.equal(cfgAfter.autoBriefHome, false);
  assert.equal(cfgAfter.autoBriefEffort, "high");
  const fallbackBriefing = (await callMock(ctrl, "GET", "/v1/plugins/thermy/briefing")).body as {
    source?: string;
    status?: string;
  };
  assert.equal(fallbackBriefing.source, "deterministic");
  assert.equal(fallbackBriefing.status, "fallback");
});

test("mock-control campaigns.dry_run passes ThermiteClient Zod output validation with and without repoUrl", async () => {
  const makeClient = (scenario: (typeof MOCKUP_SCENARIOS)[number]["id"]) => {
    const ctrl = createMockControlHandler({ scenario });
    return createThermiteClient({
      baseUrl: "http://mockup.local",
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const handled = await ctrl.handleRequest(url, init);
        assert.ok(handled, `Expected mock handler response for ${url}`);
        return new Response(JSON.stringify(handled.body), {
          status: handled.status ?? 200,
          headers: { "content-type": "application/json", ...handled.headers },
        });
      },
    });
  };

  const activeClient = makeClient("active-lab");

  // 1. With explicit repoUrl -> internal_mirror gitCheck + modelCheck + modeRequirements + readiness
  const withRepo = await activeClient.call("campaigns.dry_run", {
    yaml: MOCK_MATMUL_YAML,
    repoUrl: "https://github.com/thermite-examples/matmul-cpu",
  });
  assertMatchesActionOutput("campaigns.dry_run", withRepo);
  assert.equal(withRepo.valid, true);
  assert.equal(withRepo.mode, "hill_climb");
  assert.equal(withRepo.willBootstrap, false);
  assert.equal(withRepo.bootstrapReasons, undefined);
  assert.equal(withRepo.modeRequirements?.devicePolicy, "optional");
  assert.equal(withRepo.modeRequirements?.wallPolicy, "required");
  assert.equal(withRepo.modeRequirements?.supportsRuntimeConfig, true);
  assert.equal(withRepo.modeRequirements?.supportsBootstrapRuntime, true);
  assert.equal(withRepo.modelCheck?.ok, true);
  assert.equal(withRepo.modelCheck?.source, "workspace_default");
  assert.ok(withRepo.modelCheck?.summary.length);
  assert.equal(withRepo.gitCheck?.ok, true);
  assert.equal(withRepo.gitCheck?.resolvedGitMode, "internal_mirror");
  assert.equal(withRepo.gitCheck?.scheme, "https");
  assert.ok(withRepo.gitCheck?.summary.length);
  assert.ok((withRepo.gitCheck?.warnings?.length ?? 0) >= 1);
  assert.equal(withRepo.readiness?.ready, true);
  assert.ok(withRepo.matchedMachines.length >= 1);

  // 2. Without repoUrl (and YAML without repo:) -> internal_managed gitCheck
  const noRepoYaml = [
    "name: local-goal",
    "mode: goal",
    "device: cpu",
    "goals:",
    '  - { id: unit, run: "ctest" }',
  ].join("\n");
  const withoutRepo = await activeClient.call("campaigns.dry_run", {
    yaml: noRepoYaml,
  });
  assertMatchesActionOutput("campaigns.dry_run", withoutRepo);
  assert.equal(withoutRepo.valid, true);
  assert.equal(withoutRepo.mode, "goal");
  assert.equal(withoutRepo.willBootstrap, false);
  assert.equal(withoutRepo.bootstrapReasons, undefined);
  assert.equal(withoutRepo.gitCheck?.ok, true);
  assert.equal(withoutRepo.gitCheck?.resolvedGitMode, "internal_managed");
  assert.ok(withoutRepo.gitCheck?.summary.includes("internal managed repository"));
  assert.deepEqual(withoutRepo.gitCheck?.warnings, []);
  assert.deepEqual(withoutRepo.errors, []);

  // 3. Invalid repoUrl with embedded credentials -> fails cleanly while conforming to Zod schema
  const badRepo = await activeClient.call("campaigns.dry_run", {
    yaml: noRepoYaml,
    repoUrl: "https://user:secret@github.com/example/repo.git",
  });
  assertMatchesActionOutput("campaigns.dry_run", badRepo);
  assert.equal(badRepo.valid, false);
  assert.equal(badRepo.gitCheck?.ok, false);
  assert.ok(badRepo.gitCheck?.summary.length);
  assert.ok((badRepo.errors?.length ?? 0) >= 1);

  // 4. Fresh install (0 providers) + research mode -> modelCheck.source="none", devicePolicy="none"
  const freshClient = makeClient("fresh-install");
  const researchRes = await freshClient.call("campaigns.dry_run", {
    yaml: "name: lit-survey\nmode: research\nobjective: Survey quantization papers.\n",
  });
  assertMatchesActionOutput("campaigns.dry_run", researchRes);
  assert.equal(researchRes.mode, "research");
  assert.equal(researchRes.modeRequirements?.devicePolicy, "none");
  assert.deepEqual(researchRes.matchedMachines, []);
  assert.equal(researchRes.readiness?.ready, true);
  assert.equal(researchRes.modelCheck?.ok, false);
  assert.equal(researchRes.modelCheck?.source, "none");
  assert.ok(researchRes.modelCheck?.summary.length);
  assert.equal(researchRes.willBootstrap, false);
  assert.equal(researchRes.bootstrapReasons, undefined);

  // 5. Objective-only Goal draft with runtime.bootstrap -> willBootstrap: true + bootstrapReasons
  const bootRes = await activeClient.call("campaigns.dry_run", {
    yaml: [
      "name: boot-goal",
      "mode: goal",
      "device: cpu",
      "objective: Build a fast tokenizer with unit tests.",
      "runtime:",
      "  bootstrap: true",
    ].join("\n"),
  });
  assertMatchesActionOutput("campaigns.dry_run", bootRes);
  assert.equal(bootRes.valid, true);
  assert.equal(bootRes.willBootstrap, true);
  assert.deepEqual(bootRes.bootstrapReasons, [
    "runtime.bootstrap: true is set",
    'Goal campaign has an objective but no "goals" milestones defined',
  ]);
});

test("mock-control PATCH /v1/machines/:machineId/artifact-plugins validates slugs, guards, and updates capabilities", async () => {
  const ctrl = createMockControlHandler({ scenario: "active-lab" });

  // Machines with runtimeCapabilities expose availableArtifactProviders cleanly
  const macRes = await callMock(ctrl, "GET", "/v1/machines/m_mac_01");
  assert.equal(macRes.status ?? 200, 200);
  const macCaps = (
    macRes.body as {
      runtimeCapabilities?: {
        artifactProviders?: string[];
        availableArtifactProviders?: string[];
        artifactPluginsLocked?: boolean;
      };
    }
  ).runtimeCapabilities;
  assert.deepEqual(macCaps?.artifactProviders, []);
  assert.deepEqual(macCaps?.availableArtifactProviders, ["machinelearning-models"]);
  assert.equal(macCaps?.artifactPluginsLocked, false);

  // Valid toggle ON and OFF
  const enableRes = await callMock(ctrl, "PATCH", "/v1/machines/m_mac_01/artifact-plugins", {
    artifactPlugins: ["machinelearning-models", "machinelearning-models"],
  });
  assert.equal(enableRes.status ?? 200, 200);
  assert.deepEqual(
    (
      enableRes.body as {
        artifactPlugins: string[];
        previousArtifactPlugins: string[];
        availableArtifactProviders: string[];
      }
    ).artifactPlugins,
    ["machinelearning-models"],
  );
  assert.deepEqual(
    (enableRes.body as { previousArtifactPlugins: string[] }).previousArtifactPlugins,
    [],
  );

  // Active jobs on m_gpu_a -> 409 CONFLICT
  const busyRes = await callMock(ctrl, "PATCH", "/v1/machines/m_gpu_a/artifact-plugins", {
    artifactPlugins: [],
  });
  assert.equal(busyRes.status, 409);

  // Locked machine -> 403 FORBIDDEN
  const gpuB = ctrl.getState().machines.find((m) => m.machineId === "m_gpu_b");
  assert.ok(gpuB?.runtimeCapabilities);
  (gpuB.runtimeCapabilities as { artifactPluginsLocked?: boolean }).artifactPluginsLocked = true;
  const lockedRes = await callMock(ctrl, "PATCH", "/v1/machines/m_gpu_b/artifact-plugins", {
    artifactPlugins: [],
  });
  assert.equal(lockedRes.status, 403);

  // Invalid slug -> 400 VALIDATION_ERROR; uninstalled plugin -> 404 NOT_FOUND
  const badSlug = await callMock(ctrl, "PATCH", "/v1/machines/m_mac_01/artifact-plugins", {
    artifactPlugins: ["Bad_Slug!"],
  });
  assert.equal(badSlug.status, 400);
  const notInstalled = await callMock(ctrl, "PATCH", "/v1/machines/m_mac_01/artifact-plugins", {
    artifactPlugins: ["artifact-s3"],
  });
  assert.equal(notInstalled.status, 404);

  // Offline / retired machine -> 409 CONFLICT
  const degradedCtrl = createMockControlHandler({ scenario: "attention-needed" });
  const offlineRes = await callMock(
    degradedCtrl,
    "PATCH",
    "/v1/machines/m_gpu_a/artifact-plugins",
    {
      artifactPlugins: [],
    },
  );
  assert.equal(offlineRes.status, 409);
  const macTarget = degradedCtrl.getState().machines.find((m) => m.machineId === "m_mac_01");
  assert.ok(macTarget);
  (macTarget as { status: string }).status = "retired";
  const retiredRes = await callMock(
    degradedCtrl,
    "PATCH",
    "/v1/machines/m_mac_01/artifact-plugins",
    { artifactPlugins: [] },
  );
  assert.equal(retiredRes.status, 409);
});

test("mock-control aligns POST /v1/machines/:id/retire, enforces DELETE /v1/machines/:id retired-only guard, and re-enrolls local-host cleanly", async () => {
  const ctrl = createMockControlHandler({ scenario: "active-lab" });

  // 1. Local host returns container wallMode, docker containerEngine, and matches by machineId
  const lhInitial = await callMock(ctrl, "GET", "/v1/machines/local-host");
  assert.equal(lhInitial.status ?? 200, 200);
  assertMatchesActionOutput("machines.local_host_get", lhInitial.body);
  const lhBody = lhInitial.body as {
    available: boolean;
    host: {
      hostname: string;
      wallMode: string;
      containerEngine?: string | null;
      machineId?: string;
    };
    machine: {
      machineId: string;
      name: string;
      wallPlugin: string;
      wallBoundary?: string;
      status: string;
    } | null;
    allowedDevices: string[] | null;
  };
  assert.equal(lhBody.available, true);
  assert.equal(lhBody.host.wallMode, "container");
  assert.equal(lhBody.host.containerEngine, "docker");
  assert.equal(lhBody.host.machineId, "m_gpu_a");
  assert.equal(lhBody.machine?.machineId, "m_gpu_a");
  assert.equal(lhBody.machine?.name, "gpu-node-a");

  // 2. Active jobs on matched local machine block reconfigure with 409 CONFLICT (matching Control)
  const busyCfg = await callMock(ctrl, "POST", "/v1/machines/local-host/configure", {
    devices: ["cpu-0"],
  });
  assert.equal(busyCfg.status, 409);
  assert.equal((busyCfg.body as { error?: { code?: string } }).error?.code, "CONFLICT");
  // Clear active jobs on m_gpu_a so reconfigure can proceed
  const gpuA = ctrl.getState().machines.find((m) => m.machineId === "m_gpu_a");
  assert.ok(gpuA);
  (gpuA as { activeJobs: string[] }).activeJobs = [];

  // 3. Device-limit edit without wall retires prior local machine, enrolls fresh machineId, and preserves wall-container
  const cfgDevices = await callMock(ctrl, "POST", "/v1/machines/local-host/configure", {
    devices: ["cpu-0"],
  });
  assert.equal(cfgDevices.status, 202);
  assertMatchesActionOutput("machines.local_host_configure", cfgDevices.body);
  const lhAfterDevicesRes = await callMock(ctrl, "GET", "/v1/machines/local-host");
  assertMatchesActionOutput("machines.local_host_get", lhAfterDevicesRes.body);
  const lhAfterDevices = lhAfterDevicesRes.body as typeof lhBody;
  assert.deepEqual(lhAfterDevices.allowedDevices, ["cpu-0"]);
  assert.equal(lhAfterDevices.host.wallMode, "container");
  assert.equal(lhAfterDevices.machine?.wallPlugin, "wall-container");
  assert.equal(lhAfterDevices.machine?.wallBoundary, "container");
  assert.equal(lhAfterDevices.machine?.name, "gpu-node-a");
  assert.ok(lhAfterDevices.machine?.machineId && lhAfterDevices.machine.machineId !== "m_gpu_a");
  assert.equal(lhAfterDevices.host.machineId, lhAfterDevices.machine.machineId);
  const retiredGpuA = await callMock(ctrl, "GET", "/v1/machines/m_gpu_a");
  assert.equal(retiredGpuA.status ?? 200, 200);
  assert.equal((retiredGpuA.body as { status: string }).status, "retired");

  // 4. Explicit wall switch retires prior machine, enrolls fresh machineId with wall-host/app, and subsequent edits preserve it
  const prevId1 = lhAfterDevices.machine.machineId;
  const cfgHostWall = await callMock(ctrl, "POST", "/v1/machines/local-host/configure", {
    devices: null,
    wall: "host",
  });
  assert.equal(cfgHostWall.status, 202);
  const lhHostWallRes = await callMock(ctrl, "GET", "/v1/machines/local-host");
  assertMatchesActionOutput("machines.local_host_get", lhHostWallRes.body);
  const lhHostWall = lhHostWallRes.body as typeof lhBody;
  assert.equal(lhHostWall.host.wallMode, "host");
  assert.equal(lhHostWall.machine?.wallPlugin, "wall-host");
  assert.equal(lhHostWall.machine?.wallBoundary, "app");
  assert.equal(lhHostWall.allowedDevices, null);
  assert.ok(lhHostWall.machine?.machineId && lhHostWall.machine.machineId !== prevId1);
  assert.equal(lhHostWall.host.machineId, lhHostWall.machine.machineId);
  assert.equal(
    ((await callMock(ctrl, "GET", `/v1/machines/${prevId1}`)).body as { status: string }).status,
    "retired",
  );

  const prevId2 = lhHostWall.machine.machineId;
  await callMock(ctrl, "POST", "/v1/machines/local-host/configure", { devices: ["cpu-0"] });
  const lhPreservedHost = (await callMock(ctrl, "GET", "/v1/machines/local-host"))
    .body as typeof lhBody;
  assert.equal(lhPreservedHost.host.wallMode, "host");
  assert.equal(lhPreservedHost.machine?.wallPlugin, "wall-host");
  assert.equal(lhPreservedHost.machine?.wallBoundary, "app");
  assert.ok(lhPreservedHost.machine?.machineId && lhPreservedHost.machine.machineId !== prevId2);
  assert.equal(lhPreservedHost.host.machineId, lhPreservedHost.machine.machineId);
  assert.equal(
    ((await callMock(ctrl, "GET", `/v1/machines/${prevId2}`)).body as { status: string }).status,
    "retired",
  );
  const activeLocalId = lhPreservedHost.machine.machineId;

  // 5. DELETE /v1/machines/:id refuses active machines with 409 and unknown machines with 404
  const delActive = await callMock(ctrl, "DELETE", "/v1/machines/m_gpu_b");
  assert.equal(delActive.status, 409);
  const delMissing = await callMock(ctrl, "DELETE", "/v1/machines/m_does_not_exist");
  assert.equal(delMissing.status, 404);
  const retireMissing = await callMock(ctrl, "POST", "/v1/machines/m_does_not_exist/retire", {});
  assert.equal(retireMissing.status, 404);

  // 6. POST /v1/machines/:id/retire transitions machine to retired without deleting it
  const retired = await callMock(ctrl, "POST", "/v1/machines/m_gpu_b/retire", {});
  assert.equal(retired.status ?? 200, 200);
  assert.deepEqual(retired.body, { machineId: "m_gpu_b", status: "retired" });
  const afterRetire = await callMock(ctrl, "GET", "/v1/machines/m_gpu_b");
  assert.equal(afterRetire.status ?? 200, 200);
  assert.equal((afterRetire.body as { status: string }).status, "retired");

  // 7. DELETE /v1/machines/:id removes retired machine and returns 404 on repeat
  const deleted = await callMock(ctrl, "DELETE", "/v1/machines/m_gpu_b");
  assert.equal(deleted.status ?? 200, 200);
  const delBody = deleted.body as { machineId: string; deleted: boolean; deletedAt: string };
  assert.equal(delBody.machineId, "m_gpu_b");
  assert.equal(delBody.deleted, true);
  assert.equal(typeof delBody.deletedAt, "string");
  assert.equal((await callMock(ctrl, "GET", "/v1/machines/m_gpu_b")).status, 404);
  assert.equal((await callMock(ctrl, "DELETE", "/v1/machines/m_gpu_b")).status, 404);

  // 8. Retiring & deleting the matched local machine detaches local-host, and configure re-attaches on container wall
  await callMock(ctrl, "POST", `/v1/machines/${activeLocalId}/retire`, {});
  const lhDetached = (await callMock(ctrl, "GET", "/v1/machines/local-host")).body as typeof lhBody;
  assert.equal(lhDetached.machine, null);
  const delLocal = await callMock(ctrl, "DELETE", `/v1/machines/${activeLocalId}`);
  assert.equal(delLocal.status ?? 200, 200);
  const reattach = await callMock(ctrl, "POST", "/v1/machines/local-host/configure", {
    devices: null,
    wall: "container",
  });
  assert.equal(reattach.status, 202);
  const lhReattached = (await callMock(ctrl, "GET", "/v1/machines/local-host"))
    .body as typeof lhBody;
  assert.ok(lhReattached.machine);
  assert.equal(lhReattached.machine.wallPlugin, "wall-container");
  assert.equal(lhReattached.machine.wallBoundary, "container");
  assert.equal(lhReattached.host.machineId, lhReattached.machine.machineId);
});
