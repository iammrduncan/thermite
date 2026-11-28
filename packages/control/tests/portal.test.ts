import assert from "node:assert/strict";
import test from "node:test";
import { CORE_ACTIONS, definePluginAction, mcpToolName } from "@thermite/core/api";
import { createPluginHost } from "@thermite/core/plugin";
import { z } from "zod";
import { type ApiCatalog, createControlServer } from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

type OpenApiDoc = {
  openapi: string;
  info: { title: string; version: string };
  components: { securitySchemes: Record<string, unknown> };
  paths: Record<string, Record<string, Record<string, unknown>>>;
  tags: Array<{ name: string }>;
};

const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");

test("portal: /v1/openapi.json, /v1/catalog.json, /docs, dynamic plugin action, fail-closed demo-tokens", async () => {
  const sql = await createTestPgSql();
  let doorRef: Awaited<ReturnType<typeof createControlServer>>["door"] | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) => {
      if (!doorRef) throw new Error("door not ready");
      return doorRef.execute(name, input, { principalId: "plugin:demo", grant, nowMs: Date.now() });
    },
    registerPluginActions: (p, bindings) => doorRef?.registerPluginActions(p, bindings),
    unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
  });

  const ctl = await createControlServer({ sql, pluginHost, port: 0, noAuthLoopback: false });
  doorRef = ctl.door;

  try {
    // 1. GET /v1/dev/demo-tokens MUST fail closed (404) when not explicitly configured
    const noDemo = await fetch(`${ctl.url}/v1/dev/demo-tokens`);
    assert.equal(noDemo.status, 404);

    // 2. GET /v1/openapi.json — valid OpenAPI 3.1.0 with all 35 CORE_ACTIONS + special routes
    const oaRes = await fetch(`${ctl.url}/v1/openapi.json`);
    assert.equal(oaRes.status, 200);
    const oa = (await oaRes.json()) as OpenApiDoc;
    assert.equal(oa.openapi, "3.1.0");
    assert.ok(oa.components.securitySchemes.bearerAuth);
    assert.ok(oa.components.securitySchemes.sessionCookie);

    for (const def of CORE_ACTIONS) {
      const oaPath = toOpenApiPath(def.http.path);
      const method = def.http.method.toLowerCase();
      const op = oa.paths[oaPath]?.[method];
      assert.ok(op, `Missing OpenAPI operation for ${def.name} (${def.http.method} ${oaPath})`);
      assert.equal(op.operationId, def.name);
      assert.equal(op["x-thermite-capability"], def.capability);
      assert.equal(op["x-thermite-mcp-tool"], mcpToolName(def));
      if (def.http.method === "POST" || def.http.method === "PATCH") {
        assert.ok(op.requestBody, `Missing requestBody for ${def.name}`);
      }
      const res200 = (op.responses as Record<string, unknown>)?.["200"];
      assert.ok(res200, `Missing 200 response for ${def.name}`);
    }
    for (const [spPath, spMethod] of [
      ["/v1/health", "get"],
      ["/v1/auth/bootstrap", "post"],
      ["/v1/auth/login", "post"],
      ["/v1/auth/logout", "post"],
      ["/v1/auth/me", "get"],
      ["/v1/machines/preflight", "post"],
      ["/mcp", "post"],
    ] as const) {
      assert.ok(oa.paths[spPath]?.[spMethod], `Missing special route ${spMethod} ${spPath}`);
    }

    // 3. GET /v1/catalog.json — exact policyCoverage across profiles + internal blockers + non-MCP routes
    const catRes = await fetch(`${ctl.url}/v1/catalog.json`);
    assert.equal(catRes.status, 200);
    const cat = (await catRes.json()) as ApiCatalog;
    assert.equal(cat.actions.length, CORE_ACTIONS.length);
    assert.equal(cat.summary.totalActions, CORE_ACTIONS.length);
    assert.equal(cat.summary.mcpExposedCount, CORE_ACTIONS.length);
    assert.equal(cat.summary.nonMcpEndpoints, 9);
    assert.equal(cat.summary.byProfile.owner, CORE_ACTIONS.length);
    assert.equal(cat.summary.byProfile.run_worker, 0);
    assert.equal(cat.summary.byProfile.run_advisor, 0);
    assert.ok(
      cat.summary.byProfile.viewer > 0 &&
        cat.summary.byProfile.viewer < cat.summary.byProfile.operator,
    );
    assert.ok(cat.summary.byProfile.operator < cat.summary.byProfile.autonomous_delegate);
    assert.ok(cat.summary.byProfile.autonomous_delegate < cat.summary.byProfile.owner);

    const byName = new Map(cat.actions.map((a) => [a.name, a]));
    assert.deepEqual(byName.get("runs.list")?.policyCoverage, {
      viewer: true,
      operator: true,
      autonomous_delegate: true,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    assert.deepEqual(byName.get("runs.start")?.policyCoverage, {
      viewer: false,
      operator: true,
      autonomous_delegate: true,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    assert.deepEqual(byName.get("promotions.approve")?.policyCoverage, {
      viewer: false,
      operator: false,
      autonomous_delegate: true,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    assert.deepEqual(byName.get("tokens.create")?.policyCoverage, {
      viewer: false,
      operator: false,
      autonomous_delegate: false,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    for (const act of cat.actions) {
      assert.equal(act.policyCoverage.run_worker, false);
      assert.equal(act.policyCoverage.run_advisor, false);
      assert.equal(act.mcp.exposed, true);
      assert.ok(act.exampleInput && typeof act.exampleInput === "object");
    }

    const specialPaths = new Set(cat.specialEndpoints.map((s) => `${s.method} ${s.path}`));
    for (const expected of [
      "GET /v1/health",
      "POST /v1/auth/bootstrap",
      "POST /v1/auth/login",
      "POST /v1/auth/logout",
      "GET /v1/auth/me",
      "POST /v1/machines/preflight",
      "POST /mcp",
      "GET/POST /git/:repoId.git/*",
      "WS /nats",
    ]) {
      assert.ok(specialPaths.has(expected), `Missing special endpoint: ${expected}`);
    }
    for (const sp of cat.specialEndpoints) {
      assert.equal(sp.mcpCovered, false);
      assert.ok(sp.reason.length > 10);
    }

    // 4. Dynamically registered plugin action appears in BOTH /v1/openapi.json and /v1/catalog.json!
    await pluginHost.load({
      manifest: {
        name: "demo-ext",
        version: "0.1.0",
        description: "Demo extension",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(t) {
        t.registerActions([
          definePluginAction(
            {
              name: "demo.echo",
              summary: "Echo input text.",
              capability: "demo-ext:echo",
              http: { method: "POST", path: "/v1/demo/echo" },
              input: z.object({ text: z.string().min(1) }),
              output: z.object({ echoed: z.string() }),
            },
            (i) => ({ echoed: i.text }),
          ),
        ]);
      },
    });

    const oaDyn = (await (await fetch(`${ctl.url}/v1/openapi.json`)).json()) as OpenApiDoc;
    assert.equal(oaDyn.paths["/v1/demo/echo"]?.post?.operationId, "demo.echo");

    const catDyn = (await (await fetch(`${ctl.url}/v1/catalog.json`)).json()) as ApiCatalog;
    assert.equal(catDyn.actions.length, CORE_ACTIONS.length + 1);
    const echoEntry = catDyn.actions.find((a) => a.name === "demo.echo");
    assert.ok(echoEntry);
    assert.equal(echoEntry.mcp.tool, "demo_echo");
    assert.deepEqual(echoEntry.policyCoverage, {
      viewer: false,
      operator: false,
      autonomous_delegate: true,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });

    // 5. GET /docs and GET /docs/ — HTML, zero external CDN links, Try-It & MCP Matrix present
    for (const path of ["/docs", "/docs/"]) {
      const res = await fetch(`${ctl.url}${path}`);
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("content-type")?.includes("text/html"));
      const html = await res.text();
      assert.ok(html.includes("Thermite v1"));
      assert.ok(html.includes("Live Try-It Console") || html.includes("Send Live Request"));
      assert.ok(html.includes("MCP Tools &amp; Coverage"));
      assert.ok(html.includes("Run live tools/list"));
      assert.ok(html.includes("Run live tools/call"));
      assert.ok(html.includes("./v1/openapi.json"));
      assert.ok(html.includes("./v1/catalog.json"));
      // Zero external CDN URLs or remote scripts/stylesheets
      assert.equal(/https?:\/\//i.test(html), false, "Portal HTML must not contain external URLs");
    }
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("portal: /v1/dev/demo-tokens returns configured tokens with no-store when explicitly provided", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    devDemoTokens: () => ({
      tokens: { viewer: "thm_tok_demo_viewer", owner: "thm_tok_demo_owner" },
      seedIds: { runId: "run_seed" },
    }),
  });
  try {
    const res = await fetch(`${ctl.url}/v1/dev/demo-tokens`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as {
      tokens: Record<string, string>;
      seedIds: Record<string, string>;
    };
    assert.equal(body.tokens.owner, "thm_tok_demo_owner");
    assert.equal(body.seedIds.runId, "run_seed");
  } finally {
    await ctl.close();
    await sql.end();
  }
});
