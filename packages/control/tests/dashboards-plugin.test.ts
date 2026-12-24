import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDoorExecutor, type DoorAuth } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, parsePluginManifest } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import {
  type Dashboard,
  DashboardSchema,
  isExplorerQueryTableWidget,
  parseLogQuery,
} from "@thermite/core/telemetry";
import {
  BUILTIN_STARTER_DASHBOARDS,
  createDashboardsPlugin,
  DASHBOARDS_PLUGIN_ACTIONS,
  DASHBOARDS_PLUGIN_MANIFEST,
} from "../src/plugins/dashboards/src/index.ts";
import { loadPluginFromDisk } from "../src/plugins/loader.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createSecretsStore } from "../src/secrets.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const PLUGINS_DIR = fileURLToPath(new URL("../src/plugins", import.meta.url));
const UI_CLIENT_URL = new URL("../src/plugins/dashboards/ui/client.mjs", import.meta.url);

function makeAuth(
  profile: "owner" | "autonomous_delegate" | "operator" | "viewer",
  extra?: Partial<PolicyGrant>,
  opts?: { callerKind?: "run_worker" | "run_advisor"; viaWebPairing?: boolean },
): DoorAuth {
  const base = createGrantFromProfile({
    id: `grant-${profile}-${Math.random().toString(36).slice(2, 6)}`,
    label: `test-${profile}`,
    profile,
    grantedBy: "test",
  });
  const grant: PolicyGrant = { ...base, ...extra };
  return {
    principalId: `${profile}:test`,
    grant,
    nowMs: Date.now(),
    ...(opts?.callerKind ? { callerKind: opts.callerKind } : {}),
    ...(opts?.viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

async function createDashboardsHarness(opts?: { editable?: boolean }) {
  const baseSql = await createTestPgSql();
  const pluginSql = await createPluginSql(baseSql, "dashboards");
  const door = createDoorExecutor({
    handlers: {},
    installedPluginPrefixes: ["dashboards"],
  });
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: (name, input, grant) =>
      door.execute(name, input, { principalId: "plugin:dashboards", grant, nowMs: Date.now() }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const def = createDashboardsPlugin();
  await host.load({
    manifest: def.manifest,
    setup: def.setup,
    sql: pluginSql,
  });
  if (opts?.editable) {
    await host.load({
      manifest: parsePluginManifest({
        name: "test-dashboards-editable",
        version: "1.0.0",
        description: "Test plugin providing dashboards.editable.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            needs: { dashboards: ">=1.0.0" },
            provides: ["dashboards.editable"],
          },
        },
      }),
      setup: (t) => {
        t.provide({ capabilities: ["dashboards.editable"], editable: true });
      },
    });
  }
  return { baseSql, pluginSql, door, host };
}

describe("Core bundled dashboards plugin", () => {
  test("manifest metadata declares core: true, observability category, nav.item slot, and capabilities", () => {
    const ext = DASHBOARDS_PLUGIN_MANIFEST.extensions["com.usethermite"];
    assert.equal(DASHBOARDS_PLUGIN_MANIFEST.name, "dashboards");
    assert.equal(DASHBOARDS_PLUGIN_MANIFEST.version, "1.0.0");
    assert.equal(ext.core, true);
    assert.equal(ext.defaultEnabled, true);
    assert.equal(ext.category, "observability");
    assert.equal(ext.control, "./src/index.ts");
    assert.equal(ext.uiEntry, "/v1/plugins/dashboards/ui.js");
    assert.deepEqual(ext.uiSlots, ["nav.item"]);
    assert.deepEqual(ext.provides, ["dashboards:read", "dashboards:write"]);
    assert.ok(parsePluginManifest(DASHBOARDS_PLUGIN_MANIFEST));
  });

  test("idempotent migration creates plugin_dashboards.dashboards and seeds 3 protected builtin starters", async () => {
    const { baseSql, pluginSql, door, host } = await createDashboardsHarness();
    try {
      // Table lives strictly inside plugin_dashboards schema (never public).
      const schemaRows = await baseSql<{ table_schema: string; table_name: string }>`
        SELECT table_schema, table_name
          FROM information_schema.tables
         WHERE table_name = 'dashboards'
         ORDER BY table_schema
      `;
      assert.deepEqual(schemaRows, [
        { table_schema: "plugin_dashboards", table_name: "dashboards" },
      ]);

      // Re-loading / re-running migration is strictly idempotent and upgrades older builtin versions.
      await baseSql`
        UPDATE plugin_dashboards.dashboards
           SET version = 2,
               widgets_json = '[]'::jsonb
         WHERE id = 'builtin-token-llm-analytics' AND builtin = TRUE
      `;
      await host.unload("dashboards");
      const def2 = createDashboardsPlugin();
      await host.load({ manifest: def2.manifest, setup: def2.setup, sql: pluginSql });

      const listed = (await door.execute("dashboards.list", {}, makeAuth("owner"))) as {
        dashboards: Dashboard[];
      };
      assert.equal(listed.dashboards.length, 3);
      assert.equal(BUILTIN_STARTER_DASHBOARDS.length, 3);

      const byId = new Map(listed.dashboards.map((d) => [d.id, d]));
      const llm = byId.get("builtin-token-llm-analytics");
      const rel = byId.get("builtin-run-reliability");
      const comp = byId.get("builtin-compute-utilization");
      assert.ok(llm && rel && comp, "All 3 builtin starters must be present");
      assert.equal(llm.version, 4, "Upgraded builtin starter must advance version to 4");

      for (const starter of [llm, rel, comp]) {
        assert.equal(starter.builtin, true);
        assert.equal(starter.scope, "workspace");
        assert.ok(DashboardSchema.parse(starter));
      }

      // Starter 1: includes Token Usage Over Time line chart (replacing stacked bar by model),
      // per-run spend rollup, and Last 20 LLM Requests live Explorer query table.
      const tokensOverTime = llm.widgets.find((w) => w.id === "w-llm-tokens-over-time");
      assert.ok(tokensOverTime && tokensOverTime.type === "line");
      assert.deepEqual(tokensOverTime.groupBy, ["model"]);
      assert.equal(tokensOverTime.timeBucketSec, 3600);
      assert.equal(tokensOverTime.unit, "tokens");
      assert.equal(
        llm.widgets.find((w) => w.id === "w-llm-tokens-by-model"),
        undefined,
        "stacked_bar tokens-by-model widget must be replaced by Token Usage Over Time line chart",
      );

      const byRun = llm.widgets.find((w) => w.id === "w-llm-by-run");
      assert.ok(byRun && byRun.type === "table" && byRun.tableMode === "rollup");
      assert.deepEqual(byRun.groupBy, ["run_id", "model"]);

      const last20 = llm.widgets.find((w) => w.id === "w-llm-last-20");
      assert.ok(last20 && isExplorerQueryTableWidget(last20));
      assert.equal(last20.explorerQuery, "source:llm_request");
      assert.equal(last20.rowLimit, 20);
      assert.equal(last20.rowSort, "newest");
      assert.equal(last20.includeContentPreview, true);
      assert.deepEqual(last20.columns, ["time", "source", "run", "metrics", "content"]);

      // Starter 2: tracks failed/invalid attempts, error spikes over time, and comma-separated level:error,warn.
      const failedAttempts = rel.widgets.find((w) => w.id === "w-rel-failed-attempts");
      assert.ok(failedAttempts && failedAttempts.type === "stat");
      const errorTrend = rel.widgets.find((w) => w.id === "w-rel-error-trend");
      assert.ok(errorTrend && errorTrend.type === "line");

      const recentErrors = rel.widgets.find((w) => w.id === "w-rel-recent-errors");
      assert.ok(recentErrors && isExplorerQueryTableWidget(recentErrors));
      assert.equal(recentErrors.explorerQuery, "level:error,warn");
      assert.ok(!/\bOR\b/.test(recentErrors.explorerQuery ?? ""));
      const parsedQ = parseLogQuery(recentErrors.explorerQuery ?? "");
      assert.deepEqual(
        parsedQ.include.filter((c) => c.key === "level").map((c) => c.value),
        ["error", "warn"],
      );
      assert.deepEqual(parsedQ.terms, []);

      // Starter 3: every Compute widget must explicitly filter `source` (never mixing bytes, %, °C, and tokens).
      for (const w of comp.widgets) {
        assert.ok(!isExplorerQueryTableWidget(w));
        const sourceFilter = w.filters.find((f) => f.field === "source");
        assert.ok(sourceFilter, `Compute widget ${w.id} must filter metric source`);
      }
      const avgUtil = comp.widgets.find((w) => w.id === "w-comp-avg-util");
      assert.ok(avgUtil && !isExplorerQueryTableWidget(avgUtil) && avgUtil.unit === "%");
      const peakMem = comp.widgets.find((w) => w.id === "w-comp-peak-mem");
      assert.ok(peakMem && !isExplorerQueryTableWidget(peakMem) && peakMem.unit === "bytes");
      const peakTemp = comp.widgets.find((w) => w.id === "w-comp-peak-temp");
      assert.ok(peakTemp && !isExplorerQueryTableWidget(peakTemp) && peakTemp.unit === "°C");

      const machineTable = comp.widgets.find((w) => w.id === "w-comp-machine-table");
      assert.ok(machineTable && machineTable.type === "table");
      assert.equal(machineTable.tableMode, "rollup");
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("PolicyGrant enforcement: viewer read-only, operator CRUD, autonomous_delegate allowed, run_worker/run_advisor 403", async () => {
    const { baseSql, door, host } = await createDashboardsHarness({ editable: true });
    try {
      // Viewer can list dashboards (dashboards:read is in POLICY_PROFILES.viewer).
      const viewerList = (await door.execute("dashboards.list", {}, makeAuth("viewer"))) as {
        dashboards: Dashboard[];
      };
      assert.equal(viewerList.dashboards.length, 3);

      // Viewer cannot save or delete (lacks dashboards:write -> 403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              name: "Viewer Custom",
              scope: "workspace",
              defaultWindow: "24h",
              widgets: [],
            },
            makeAuth("viewer"),
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Internal run_worker and run_advisor are unconditionally denied 403 across all actions.
      for (const callerKind of ["run_worker", "run_advisor"] as const) {
        const internalAuth = makeAuth("owner", undefined, { callerKind });
        await assert.rejects(
          () => door.execute("dashboards.list", {}, internalAuth),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            door.execute(
              "dashboards.save",
              { name: "Blocked", scope: "workspace", defaultWindow: "24h", widgets: [] },
              internalAuth,
            ),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () => door.execute("dashboards.delete", { dashboardId: "dash_missing" }, internalAuth),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      // Operator can create, update, and delete custom dashboards.
      const opAuth = makeAuth("operator");
      const created = (await door.execute(
        "dashboards.save",
        {
          name: "Operator Kernel Watchlist",
          description: "Tracks FP8 latency and recent errors",
          scope: "workspace",
          defaultWindow: "6h",
          widgets: [
            {
              id: "w-op-stat",
              title: "LLM Spend",
              type: "stat",
              colSpan: 4,
              dataset: "llm_requests",
              measures: [{ agg: "sum", field: "cost_usd", alias: "cost_usd" }],
              groupBy: [],
              filters: [],
              orderBy: [],
              limit: 1,
              unit: "usd",
            },
          ],
        },
        opAuth,
      )) as { dashboard: Dashboard };

      assert.equal(created.dashboard.builtin, false);
      assert.equal(created.dashboard.version, 1);
      assert.equal(created.dashboard.name, "Operator Kernel Watchlist");
      assert.equal(created.dashboard.defaultWindow, "6h");

      // Update increments version cleanly.
      const updated = (await door.execute(
        "dashboards.save",
        {
          id: created.dashboard.id,
          name: "Operator Kernel Watchlist v2",
          description: "Updated layout",
          scope: "workspace",
          defaultWindow: "24h",
          widgets: created.dashboard.widgets,
        },
        opAuth,
      )) as { dashboard: Dashboard };
      assert.equal(updated.dashboard.id, created.dashboard.id);
      assert.equal(updated.dashboard.version, 2);
      assert.equal(updated.dashboard.name, "Operator Kernel Watchlist v2");

      // Viewer cannot delete operator's dashboard (403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.delete",
            { dashboardId: created.dashboard.id },
            makeAuth("viewer"),
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Autonomous delegate (plugin:*) can read and delete.
      const delAuth = makeAuth("autonomous_delegate");
      const delList = (await door.execute("dashboards.list", {}, delAuth)) as {
        dashboards: Dashboard[];
      };
      assert.equal(delList.dashboards.length, 4);

      const deleted = (await door.execute(
        "dashboards.delete",
        { dashboardId: created.dashboard.id },
        opAuth,
      )) as { deleted: true; dashboardId: string };
      assert.deepEqual(deleted, { deleted: true, dashboardId: created.dashboard.id });
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("transactional builtin = TRUE overwrite/delete protection returns 403 even for owner", async () => {
    const { baseSql, door, host } = await createDashboardsHarness({ editable: true });
    try {
      const owner = makeAuth("owner");

      for (const starter of BUILTIN_STARTER_DASHBOARDS) {
        await assert.rejects(
          () =>
            door.execute(
              "dashboards.save",
              {
                id: starter.id,
                name: "Hijacked Starter",
                description: "Should fail",
                scope: "workspace",
                defaultWindow: "24h",
                widgets: [],
              },
              owner,
            ),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );

        await assert.rejects(
          () => door.execute("dashboards.delete", { dashboardId: starter.id }, owner),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      // Also verify an arbitrary DB-inserted builtin=TRUE row cannot be hijacked or deleted.
      await baseSql`
        INSERT INTO plugin_dashboards.dashboards
          (id, name, description, scope, scope_id, time_range, version, builtin, widgets_json)
        VALUES ('custom-locked-builtin', 'Locked', '', 'workspace', NULL, '24h', 1, TRUE, '[]'::jsonb)
      `;

      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              id: "custom-locked-builtin",
              name: "Attempted Overwrite",
              scope: "workspace",
              defaultWindow: "24h",
              widgets: [],
            },
            owner,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      await assert.rejects(
        () => door.execute("dashboards.delete", { dashboardId: "custom-locked-builtin" }, owner),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("scope containment and cross-scope mutation guards enforce 403 FORBIDDEN", async () => {
    const { baseSql, door, host } = await createDashboardsHarness({ editable: true });
    try {
      const owner = makeAuth("owner");
      const runAOp = makeAuth("operator", { scope: { runIds: ["run_a"] } });
      const runBOp = makeAuth("operator", { scope: { runIds: ["run_b"] } });

      // Owner creates a workspace-wide dashboard.
      const ws = (await door.execute(
        "dashboards.save",
        { name: "Workspace Board", scope: "workspace", defaultWindow: "24h", widgets: [] },
        owner,
      )) as { dashboard: Dashboard };

      // Run-scoped operator cannot create a workspace-wide dashboard (403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            { name: "Escaped Workspace", scope: "workspace", defaultWindow: "24h", widgets: [] },
            runAOp,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Run-scoped operator cannot overwrite workspace-wide dashboard (403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              id: ws.dashboard.id,
              name: "Hijacked WS",
              scope: "run",
              scopeId: "run_a",
              defaultWindow: "24h",
              widgets: [],
            },
            runAOp,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Run A operator can create & update a dashboard scoped to run_a.
      const runABoard = (await door.execute(
        "dashboards.save",
        {
          name: "Run A Diagnostics",
          scope: "run",
          scopeId: "run_a",
          defaultWindow: "1h",
          widgets: [],
        },
        runAOp,
      )) as { dashboard: Dashboard };
      assert.equal(runABoard.dashboard.scope, "run");
      assert.equal(runABoard.dashboard.scopeId, "run_a");

      // Run A operator cannot create a dashboard scoped to run_b (403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              name: "Forbidden Run B",
              scope: "run",
              scopeId: "run_b",
              defaultWindow: "1h",
              widgets: [],
            },
            runAOp,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Run B operator does not see Run A's custom board or workspace custom board in list (only builtins).
      const runBList = (await door.execute("dashboards.list", {}, runBOp)) as {
        dashboards: Dashboard[];
      };
      assert.deepEqual(
        runBList.dashboards.map((d) => d.id).sort(),
        BUILTIN_STARTER_DASHBOARDS.map((d) => d.id).sort(),
      );

      // Run B operator explicitly requesting run_a filter gets 403.
      await assert.rejects(
        () => door.execute("dashboards.list", { scope: "run", scopeId: "run_a" }, runBOp),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Run B operator cannot overwrite or delete Run A's board (403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              id: runABoard.dashboard.id,
              name: "Cross-run overwrite",
              scope: "run",
              scopeId: "run_b",
              defaultWindow: "1h",
              widgets: [],
            },
            runBOp,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => door.execute("dashboards.delete", { dashboardId: runABoard.dashboard.id }, runBOp),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Even an unscoped owner cannot mutate an existing dashboard across scopes (403).
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              id: runABoard.dashboard.id,
              name: "Moved Across Scope",
              scope: "workspace",
              defaultWindow: "1h",
              widgets: [],
            },
            owner,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("dual-mode Table widget validation accepts tableMode query and rollup and rejects malformed specs", async () => {
    const { baseSql, door, host } = await createDashboardsHarness({ editable: true });
    try {
      const owner = makeAuth("owner");

      const saved = (await door.execute(
        "dashboards.save",
        {
          name: "Dual-Mode Tables",
          scope: "workspace",
          defaultWindow: "24h",
          widgets: [
            {
              id: "w-query-table",
              title: "Slowest 50 LLM Calls",
              type: "table",
              tableMode: "query",
              colSpan: 12,
              explorerQuery: "source:llm_request",
              rowLimit: 50,
              rowSort: "slowest",
              columns: ["time", "source", "run", "metrics", "content"],
              includeContentPreview: true,
            },
            {
              id: "w-rollup-table",
              title: "Spend Rollup by Model",
              type: "table",
              tableMode: "rollup",
              colSpan: 12,
              dataset: "llm_requests",
              measures: [
                { agg: "count", alias: "requests" },
                { agg: "sum", field: "cost_usd", alias: "cost_usd" },
                { agg: "p95", field: "duration_ms", alias: "p95_ms" },
              ],
              groupBy: ["model"],
              filters: [],
              orderBy: [{ field: "cost_usd", dir: "desc" }],
              limit: 20,
              unit: "usd",
            },
          ],
        },
        owner,
      )) as { dashboard: Dashboard };

      assert.equal(saved.dashboard.widgets.length, 2);
      const [qWidget, rWidget] = saved.dashboard.widgets;
      assert.ok(qWidget && isExplorerQueryTableWidget(qWidget));
      assert.equal(qWidget.rowSort, "slowest");
      assert.equal(qWidget.rowLimit, 50);
      assert.ok(rWidget && rWidget.type === "table" && rWidget.tableMode === "rollup");

      // Table widget missing tableMode must fail validation.
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              name: "Bad Table",
              scope: "workspace",
              defaultWindow: "24h",
              widgets: [
                {
                  id: "w-bad",
                  title: "Missing tableMode",
                  type: "table",
                  colSpan: 12,
                  dataset: "llm_requests",
                  measures: [{ agg: "count", alias: "c" }],
                  groupBy: ["model"],
                },
              ],
            },
            owner,
          ),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Non-table widget with tableMode must fail validation.
      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              name: "Bad Bar",
              scope: "workspace",
              defaultWindow: "24h",
              widgets: [
                {
                  id: "w-bad-bar",
                  title: "Bar with tableMode",
                  type: "bar",
                  tableMode: "rollup",
                  colSpan: 6,
                  dataset: "llm_requests",
                  measures: [{ agg: "count", alias: "c" }],
                  groupBy: ["model"],
                },
              ],
            },
            owner,
          ),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("GET /v1/plugins/dashboards/ui.js serves zero-bare-import ESM that registers nav.item tab", async () => {
    const { baseSql, host } = await createDashboardsHarness();
    try {
      const route = [...host.routes.values()].find(
        (r) => r.pluginName === "dashboards" && r.method === "GET" && r.path === "/ui.js",
      );
      assert.ok(route, "GET /ui.js route must be registered");
      assert.equal(route.auth, "public");

      const res = await route.handler({
        method: "GET",
        path: "/ui.js",
        headers: {},
        query: {},
        signal: new AbortController().signal,
      });
      assert.equal(res.status, 200);
      assert.match(String(res.headers?.["content-type"] ?? ""), /text\/javascript/);
      const body = String(res.body ?? "");
      assert.ok(body.length > 500, "ui.js bundle must be non-empty");
      assert.ok(!/^\s*import\s+/m.test(body), "ui.js must contain zero bare static ES imports");
      assert.ok(body.includes("loadCharts"), "ui.js must consume lazy magnesium.loadCharts");
      assert.ok(body.includes("registerTab"), "ui.js must register nav.item tab via registerTab");
      assert.ok(body.includes("tableMode"), "ui.js must support dual-mode Table widgets");

      // Dynamically import ui/client.mjs in Node and verify registerDashboardsUi() registers nav.item cleanly.
      const uiMod = (await import(UI_CLIENT_URL.href)) as {
        registerDashboardsUi: (rt: unknown) => () => void;
        buildDashboardLabelMaps: (src: {
          machines?: Array<{ machineId?: string; name?: string }>;
          runs?: Array<{ runId?: string; campaignId?: string; campaignName?: string }>;
          campaigns?: Array<{ campaignId?: string; name?: string }>;
          providers?: Array<{ id?: string; name?: string }>;
        }) => {
          machineNameById: Record<string, string>;
          runNameById: Record<string, string>;
          campaignNameById: Record<string, string>;
          providerNameById: Record<string, string>;
        };
        formatDimensionValue: (dim: string, raw: unknown, maps: unknown) => string;
      };
      const labelMaps = uiMod.buildDashboardLabelMaps({
        machines: [{ machineId: "m_1", name: "gpu-node-a" }],
        runs: [
          { runId: "run_aaaa1111", campaignId: "cmp_1", campaignName: "matmul-cpu" },
          { runId: "run_bbbb2222", campaignId: "cmp_2", campaignName: "kernel-opt" },
          { runId: "run_cccc3333", campaignId: "cmp_2", campaignName: "kernel-opt" },
        ],
        providers: [{ id: "prv_1", name: "ChatGPT Plan" }],
      });
      assert.equal(
        uiMod.formatDimensionValue("run_id", "run_aaaa1111", labelMaps),
        "matmul-cpu",
        "Unique run must render campaignName instead of run_id or campaignId",
      );
      assert.equal(
        uiMod.formatDimensionValue("run_id", "run_bbbb2222", labelMaps),
        "kernel-opt (2222)",
        "Duplicate campaignName runs must disambiguate cleanly with short run tail",
      );
      assert.equal(
        uiMod.formatDimensionValue("run_id", "run_cccc3333", labelMaps),
        "kernel-opt (3333)",
      );
      assert.equal(uiMod.formatDimensionValue("campaign_id", "cmp_1", labelMaps), "matmul-cpu");
      assert.equal(uiMod.formatDimensionValue("provider", "prv_1", labelMaps), "ChatGPT Plan");
      assert.equal(uiMod.formatDimensionValue("machine_id", "m_1", labelMaps), "gpu-node-a");
      const registeredTabs: Array<Record<string, unknown>> = [];
      const dispose = uiMod.registerDashboardsUi({
        React: { createElement: () => null },
        magnesium: { primitives: {}, parts: {}, loadCharts: async () => ({}) },
        client: {},
        navigate: () => {},
        registerTab: (spec: Record<string, unknown>) => {
          registeredTabs.push(spec);
          return () => {};
        },
      });
      assert.equal(typeof dispose, "function");
      assert.equal(registeredTabs.length, 1);
      assert.equal(registeredTabs[0]?.id, "dashboards");
      assert.equal(registeredTabs[0]?.label, "Dashboards");
      assert.equal(registeredTabs[0]?.pluginName, "dashboards");
      assert.equal(registeredTabs[0]?.layout, "workbench");
      assert.equal(registeredTabs[0]?.showInNav, true);
      assert.equal(typeof registeredTabs[0]?.icon, "function");
      dispose();
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("loadPluginFromDisk loads packages/control/src/plugins/dashboards cleanly via default export", async () => {
    const baseSql = await createTestPgSql();
    const tmpDir = await mkdtemp(join(tmpdir(), "thermite-dashboards-test-"));
    const secrets = await createSecretsStore(baseSql, join(tmpDir, "secret.key"));
    const door = createDoorExecutor({
      handlers: {},
      installedPluginPrefixes: ["dashboards"],
    });
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:dashboards", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });
    try {
      const loaded = await loadPluginFromDisk({
        pluginsDir: PLUGINS_DIR,
        slug: "dashboards",
        sql: baseSql,
        secrets,
        pluginHost,
      });
      assert.equal(loaded.name, "dashboards");
      assert.equal(loaded.version, "1.0.0");
      assert.ok(door.getAction(DASHBOARDS_PLUGIN_ACTIONS.list.name));
      assert.ok(door.getAction(DASHBOARDS_PLUGIN_ACTIONS.save.name));
      assert.ok(door.getAction(DASHBOARDS_PLUGIN_ACTIONS.delete.name));

      const uiMod = await import("../src/plugins/dashboards/ui/client.mjs");
      assert.equal(uiMod.formatDimensionValue("run_id", "thermy", {}), "Thermy");
      assert.equal(uiMod.formatDimensionValue("role", "thermy", {}), "Thermy");
    } finally {
      await pluginHost.unload("dashboards");
      await baseSql.end();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
