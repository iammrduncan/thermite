import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CORE_ACTIONS, type CoreActionName, getCoreAction } from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import { createServer } from "vite";
import type * as TemplateModalMod from "../src/app/NewCampaignTemplateModal.tsx";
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
      ["settings.get", "GET", "/v1/settings"],
      ["providers.list", "GET", "/v1/providers"],
      ["providers.catalog", "GET", "/v1/providers/catalog"],
      ["tokens.list", "GET", "/v1/tokens"],
      ["plugins.list", "GET", "/v1/plugins"],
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
  assert.ok(CORE_ACTIONS.length >= 78);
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
  assert.match(campaignsSrc, /Change type \/ template…/);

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
