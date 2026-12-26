import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  API_RESOURCE_GROUPS,
  CORE_ACTIONS,
  definePluginAction,
  mcpToolName,
} from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import { createThermiteClient } from "@thermite/core/client";
import { createPluginHost } from "@thermite/core/plugin";
import { z } from "zod";
import {
  type ApiCatalog,
  createControlDoor,
  createControlRecord,
  createControlServer,
  createRestHandler,
  DEFAULT_PORTAL_DIST_DIR,
  MATMUL_CPU_SAMPLE_YAML,
  migrateControlDb,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

type OpenApiDoc = {
  openapi: string;
  info: { title: string; version: string };
  components: { securitySchemes: Record<string, unknown> };
  paths: Record<string, Record<string, Record<string, unknown>>>;
  tags: Array<{ name: string }>;
};

const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");

test("portal: /v1/openapi.json, /v1/catalog.json, Magnesium /docs + assets, dynamic plugin action, fail-closed demo-tokens", async () => {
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

    // 2. GET /v1/openapi.json — valid OpenAPI 3.1.0 with all 84 CORE_ACTIONS + special routes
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
      const expectedStatus = String(def.http.status ?? 200);
      const resOk = (op.responses as Record<string, unknown>)?.[expectedStatus];
      assert.ok(resOk, `Missing ${expectedStatus} response for ${def.name}`);
    }
    for (const [spPath, spMethod] of [
      ["/v1/health", "get"],
      ["/v1/auth/status", "get"],
      ["/v1/auth/bootstrap", "post"],
      ["/v1/auth/login", "post"],
      ["/v1/auth/logout", "post"],
      ["/v1/auth/me", "get"],
      ["/v1/auth/profile", "get"],
      ["/v1/auth/profile", "patch"],
      ["/v1/auth/password", "post"],
      ["/v1/machines/preflight", "post"],
      ["/v1/providers", "post"],
      ["/v1/providers/test", "post"],
      ["/v1/providers/{providerId}", "delete"],
      ["/v1/providers/{providerId}/endpoint", "patch"],
      ["/v1/providers/{providerId}/credentials", "patch"],
      ["/v1/providers/signin/start", "post"],
      ["/v1/providers/signin/{id}", "get"],
      ["/v1/providers/signin/{id}/finish", "post"],
      ["/v1/providers/signin/{id}", "delete"],
      ["/v1/git/credentials", "get"],
      ["/v1/git/credentials", "post"],
      ["/v1/git/credentials/{credentialId}", "patch"],
      ["/v1/git/credentials/{credentialId}", "delete"],
      ["/v1/git/credentials/test", "post"],
      ["/mcp", "post"],
    ] as const) {
      assert.ok(oa.paths[spPath]?.[spMethod], `Missing special route ${spMethod} ${spPath}`);
    }

    // 3. GET /v1/catalog.json — exact policyCoverage across profiles + internal blockers + non-MCP routes
    const catRes = await fetch(`${ctl.url}/v1/catalog.json`);
    assert.equal(catRes.status, 200);
    const cat = (await catRes.json()) as ApiCatalog;
    assert.equal(cat.actions.length, 90);
    assert.equal(cat.actions.length, CORE_ACTIONS.length);
    assert.deepEqual(
      cat.groups,
      API_RESOURCE_GROUPS.map((g) => ({ id: g.id, label: g.label, core: true })),
    );
    assert.deepEqual(
      oa.tags.map((t) => t.name),
      ["auth", ...API_RESOURCE_GROUPS.map((g) => g.id)],
    );
    assert.equal(cat.summary.totalActions, CORE_ACTIONS.length);
    assert.equal(cat.summary.mcpExposedCount, CORE_ACTIONS.length);
    assert.equal(cat.summary.nonMcpEndpoints, 33);
    const actionRoutes = new Set(cat.actions.map((a) => `${a.http.method} ${a.http.path}`));
    for (const sp of cat.specialEndpoints) {
      assert.equal(
        actionRoutes.has(`${sp.method} ${sp.path}`),
        false,
        `Duplicate route in CORE_ACTIONS and SPECIAL: ${sp.method} ${sp.path}`,
      );
    }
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
    assert.deepEqual(byName.get("providers.list")?.policyCoverage, {
      viewer: true,
      operator: true,
      autonomous_delegate: true,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    assert.deepEqual(byName.get("providers.models")?.policyCoverage, {
      viewer: true,
      operator: true,
      autonomous_delegate: true,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    assert.deepEqual(byName.get("providers.update")?.policyCoverage, {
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
    for (const telemetryAction of [
      "logs.query",
      "logs.facets",
      "logs.context",
      "attempts.logs",
      "llm_requests.list",
      "llm_requests.get",
      "templates.list",
      "templates.get",
      "system.updates",
    ]) {
      assert.deepEqual(byName.get(telemetryAction)?.policyCoverage, {
        viewer: true,
        operator: true,
        autonomous_delegate: true,
        owner: true,
        run_worker: false,
        run_advisor: false,
      });
    }
    assert.deepEqual(byName.get("plugins.update")?.policyCoverage, {
      viewer: false,
      operator: false,
      autonomous_delegate: false,
      owner: true,
      run_worker: false,
      run_advisor: false,
    });
    assert.ok(
      oa.tags.some((t) => t.name === "templates"),
      "Expected 'templates' tag in OpenAPI spec",
    );
    assert.ok(
      oa.tags.some((t) => t.name === "system"),
      "Expected 'system' tag in OpenAPI spec",
    );
    for (const act of cat.actions) {
      assert.equal(act.policyCoverage.run_worker, false);
      assert.equal(act.policyCoverage.run_advisor, false);
      assert.equal(act.mcp.exposed, true);
      assert.ok(act.exampleInput && typeof act.exampleInput === "object");
    }

    const specialPaths = new Set(cat.specialEndpoints.map((s) => `${s.method} ${s.path}`));
    for (const expected of [
      "GET /v1/health",
      "GET /v1/auth/status",
      "POST /v1/auth/bootstrap",
      "POST /v1/auth/login",
      "POST /v1/auth/logout",
      "GET /v1/auth/me",
      "GET /v1/auth/profile",
      "PATCH /v1/auth/profile",
      "POST /v1/auth/password",
      "POST /v1/machines/preflight",
      "GET /v1/runs/:runId/live",
      "GET /v1/logs/live",
      "POST /v1/providers",
      "POST /v1/providers/test",
      "DELETE /v1/providers/:providerId",
      "PATCH /v1/providers/:providerId/endpoint",
      "POST /v1/providers/signin/start",
      "GET /v1/providers/signin/:id",
      "POST /v1/providers/signin/:id/finish",
      "DELETE /v1/providers/signin/:id",
      "GET /v1/providers/signin/callback",
      "GET /v1/git/credentials",
      "POST /v1/git/credentials",
      "PATCH /v1/git/credentials/:credentialId",
      "DELETE /v1/git/credentials/:credentialId",
      "POST /v1/git/credentials/test",
      "POST /mcp",
      "GET/POST /git/:repoId.git/*",
      "GET/POST /git/runs/:runId.git/*",
      "WS /nats",
    ]) {
      assert.ok(specialPaths.has(expected), `Missing special endpoint: ${expected}`);
    }
    for (const sp of cat.specialEndpoints) {
      assert.equal(sp.mcpCovered, false);
      assert.ok(sp.reason.length > 10);
    }

    const connectProv = cat.specialEndpoints.find((s) => s.id === "providers.connect");
    assert.ok(connectProv?.inputSchema);
    const connectProps = (connectProv.inputSchema.properties ?? {}) as Record<string, unknown>;
    const expectedConnectFields = [
      "id",
      "kind",
      "name",
      "authKind",
      "apiShape",
      "baseUrl",
      "headers",
      "config",
      "enabled",
      "apiKey",
      "accessToken",
      "refreshToken",
      "accountId",
      "serviceAccount",
      "expiresAt",
      "fields",
      "modelIds",
      "contextWindow",
    ] as const;
    assert.deepEqual(Object.keys(connectProps).sort(), [...expectedConnectFields].sort());
    assert.deepEqual(connectProv.inputSchema.required, ["kind"]);
    const oaConnectBody = (
      oa.paths["/v1/providers"]?.post?.requestBody as
        | {
            content?: {
              "application/json"?: { schema?: { properties?: Record<string, unknown> } };
            };
          }
        | undefined
    )?.content?.["application/json"]?.schema?.properties;
    assert.deepEqual(Object.keys(oaConnectBody ?? {}).sort(), [...expectedConnectFields].sort());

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
    assert.deepEqual(catDyn.groups.at(-1), { id: "demo", label: "Demo", core: false });
    assert.equal(catDyn.groups.filter((g) => g.core).length, API_RESOURCE_GROUPS.length);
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

    // 5. GET /docs, GET /docs/, built Magnesium assets & favicon, zero external CDN URLs
    const hasBuiltPortal = existsSync(join(DEFAULT_PORTAL_DIST_DIR, "docs.html"));
    if (hasBuiltPortal) {
      let sampleJsAsset: string | null = null;
      let sampleCssAsset: string | null = null;
      for (const path of ["/docs", "/docs/"]) {
        const res = await fetch(`${ctl.url}${path}`);
        assert.equal(res.status, 200);
        assert.ok(res.headers.get("content-type")?.includes("text/html"));
        const html = await res.text();
        assert.ok(html.includes('id="root"'));
        assert.ok(html.includes("./favicon.svg"));
        assert.ok(
          html.includes("#c2ecfe") && html.includes("#4ca0f1"),
          "Portal splash must use authentic Blue Flame Thermy SVG",
        );
        assert.equal(
          html.includes("M12 3q1 4 4 6.5"),
          false,
          "Portal HTML must not contain generic Lucide flame slop icon",
        );
        // Zero external CDN links in script/link/href tags (ignoring SVG xmlns URI)
        const withoutXmlns = html.replaceAll("http://www.w3.org/2000/svg", "");
        assert.equal(
          /https?:\/\//i.test(withoutXmlns),
          false,
          "Portal HTML must not contain external URLs",
        );

        const jsMatch = html.match(/src="\.\/assets\/([^"]+\.js)"/);
        const cssMatch = html.match(/href="\.\/assets\/([^"]+\.css)"/);
        assert.ok(jsMatch?.[1], "Built docs.html must reference a bundled JS asset");
        assert.ok(cssMatch?.[1], "Built docs.html must reference a bundled CSS asset");
        sampleJsAsset = jsMatch[1];
        sampleCssAsset = cssMatch[1];
      }

      // Assets load identically under both /docs/assets/* and /assets/*
      for (const prefix of ["/docs/assets", "/assets"]) {
        const jsRes = await fetch(`${ctl.url}${prefix}/${sampleJsAsset}`);
        assert.equal(jsRes.status, 200);
        assert.ok(jsRes.headers.get("content-type")?.includes("application/javascript"));

        const cssRes = await fetch(`${ctl.url}${prefix}/${sampleCssAsset}`);
        assert.equal(cssRes.status, 200);
        assert.ok(cssRes.headers.get("content-type")?.includes("text/css"));
      }

      // Authentic Thermy favicon loads under both /docs/favicon.svg and /favicon.svg
      for (const favPath of ["/docs/favicon.svg", "/favicon.svg"]) {
        const favRes = await fetch(`${ctl.url}${favPath}`);
        assert.equal(favRes.status, 200);
        assert.ok(favRes.headers.get("content-type")?.includes("image/svg+xml"));
        const svg = await favRes.text();
        assert.ok(
          svg.includes("#c2ecfe") && svg.includes("#4ca0f1"),
          "Favicon must use authentic Blue Flame Thermy SVG",
        );
      }
    } else {
      const res = await fetch(`${ctl.url}/docs`);
      assert.equal(res.status, 503);
      const html = await res.text();
      assert.ok(html.includes("npm run build:ui"));
    }

    // Path traversal attempts MUST be rejected with 404
    for (const badPath of [
      "/docs/assets/..%2F..%2Fpackage.json",
      "/assets/%2e%2e%2Fdocs.html",
      "/docs/assets/nested/file.js",
      "/assets/.hidden.js",
      "/docs/assets/nonexistent.txt",
    ]) {
      const badRes = await fetch(`${ctl.url}${badPath}`);
      assert.equal(badRes.status, 404, `Expected 404 for traversal/bad asset: ${badPath}`);
    }
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("portal: deterministic asset serving, MIME types, path traversal rejection, and 503 missing-build fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-portal-dist-"));
  const emptyDir = await mkdtemp(join(tmpdir(), "thermite-portal-empty-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const record = await createControlRecord({ sql });
  const door = createControlDoor({ record, sql, natsUrl: "nats://127.0.0.1:4222" });

  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "index.html"), "<!doctype html><div id='root'>app-ok</div>", "utf8");
  await writeFile(join(dir, "docs.html"), "<!doctype html><div id='root'>ok</div>", "utf8");
  await writeFile(join(dir, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8");
  await writeFile(join(dir, "secret.txt"), "do-not-serve", "utf8");
  await writeFile(join(dir, "assets", "docs-abc.js"), "console.log('portal');", "utf8");
  await writeFile(join(dir, "assets", "docs-abc.css"), "body{margin:0}", "utf8");
  await writeFile(join(dir, "assets", "font-abc.woff2"), Buffer.from("wOF2"));
  await writeFile(join(dir, "assets", "mark-abc.svg"), "<svg/>", "utf8");

  const startRest = async (portalDistDir: string) => {
    const handler = createRestHandler({
      door,
      sql,
      natsUrl: "nats://127.0.0.1:4222",
      wsFallbackUrl: "ws://127.0.0.1:8800/nats",
      portalDistDir,
    });
    const srv = createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end("not found");
        }
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const { port } = srv.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((r) => srv.close(() => r())),
    };
  };

  const builtSrv = await startRest(dir);
  const emptySrv = await startRest(emptyDir);
  try {
    const htmlRes = await fetch(`${builtSrv.url}/docs/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await htmlRes.text()).includes("id='root'"));

    const mimeChecks: readonly [string, string][] = [
      ["/docs/assets/docs-abc.js", "application/javascript; charset=utf-8"],
      ["/assets/docs-abc.css", "text/css; charset=utf-8"],
      ["/docs/assets/font-abc.woff2", "font/woff2"],
      ["/assets/mark-abc.svg", "image/svg+xml"],
      ["/docs/favicon.svg", "image/svg+xml"],
      ["/favicon.svg", "image/svg+xml"],
    ];
    for (const [p, expectedMime] of mimeChecks) {
      const r = await fetch(`${builtSrv.url}${p}`);
      assert.equal(r.status, 200, `Expected 200 for ${p}`);
      assert.equal(r.headers.get("content-type"), expectedMime, `Wrong MIME for ${p}`);
    }

    // Traversal and disallowed extension attempts must fail with 404
    for (const bad of [
      "/docs/assets/..%2Fsecret.txt",
      "/assets/%2e%2e%2Fsecret.txt",
      "/docs/assets/secret.txt",
      "/assets/..%5Cdocs.html",
    ]) {
      const r = await fetch(`${builtSrv.url}${bad}`);
      assert.equal(r.status, 404, `Expected 404 for ${bad}`);
    }

    // SPA index serving (GET / and GET /index.html), 302 client-route redirects, and 404 fallthrough
    for (const appPath of ["/", "/index.html"]) {
      const appRes = await fetch(`${builtSrv.url}${appPath}`);
      assert.equal(appRes.status, 200);
      assert.equal(appRes.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(appRes.headers.get("cache-control"), "no-cache");
      assert.equal(appRes.headers.get("x-content-type-options"), "nosniff");
      assert.ok((await appRes.text()).includes("app-ok"));
    }
    for (const spaPath of [
      "/onboarding",
      "/home",
      "/compute",
      "/knowledge",
      "/campaigns",
      "/explorer",
      "/setup",
      "/profile",
      "/runs/run_1",
      "/plugins/demo-ext",
    ]) {
      const redir = await fetch(`${builtSrv.url}${spaPath}`, { redirect: "manual" });
      assert.equal(redir.status, 302, `Expected 302 for ${spaPath}`);
      assert.equal(redir.headers.get("location"), `/#${spaPath}`);
    }
    for (const unknown of ["/does-not-exist", "/runs", "/runs/run_1/extra", "/plugins"]) {
      const nf = await fetch(`${builtSrv.url}${unknown}`, { redirect: "manual" });
      assert.equal(nf.status, 404, `Expected 404 for unknown path ${unknown}`);
    }
    const postSpa = await fetch(`${builtSrv.url}/home`, { method: "POST", redirect: "manual" });
    assert.equal(postSpa.status, 404);

    // Missing dist returns clean crisp #ffffff/#0a0a0a 503 with build instructions for both /docs and /
    for (const [missPath, expectedBundle] of [
      ["/docs", "packages/ui/dist/docs.html"],
      ["/", "packages/ui/dist/index.html"],
    ] as const) {
      const missRes = await fetch(`${emptySrv.url}${missPath}`);
      assert.equal(missRes.status, 503);
      assert.equal(missRes.headers.get("cache-control"), "no-store");
      const html = await missRes.text();
      assert.ok(html.includes("npm run build:ui"));
      assert.ok(html.includes(expectedBundle));
      assert.ok(html.includes("#ffffff") && html.includes("#0a0a0a"));
      assert.equal(html.includes("#faf9f7"), false, "Must not use warm-stone background");
      assert.equal(html.includes("#1c1917"), false, "Must not use warm-stone text");
    }
  } finally {
    await builtSrv.close();
    await emptySrv.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
    await rm(emptyDir, { recursive: true, force: true });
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

test("control spa API: /v1/auth/status lifecycle (pre-bootstrap, invalid cookie, valid session/token, loopback)", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  const loopSql = await createTestPgSql();
  const loopCtl = await createControlServer({ sql: loopSql, port: 0, noAuthLoopback: true });
  try {
    // Before bootstrap: hasOwner=false, authenticated=false
    const st0 = (await (await fetch(`${ctl.url}/v1/auth/status`)).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(st0, {
      hasOwner: false,
      authenticated: false,
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    // Loopback mode reports authenticated=true, noAuthLoopback=true
    const loopSt = (await (await fetch(`${loopCtl.url}/v1/auth/status`)).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(loopSt, {
      hasOwner: false,
      authenticated: true,
      username: "loopback",
      principalId: "owner:loopback",
      noAuthLoopback: true,
      multiUserAuth: false,
    });

    // Bootstrap owner
    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "very-secure-password" }),
    });
    assert.equal(bootRes.status, 201);
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // After bootstrap without credentials: hasOwner=true, authenticated=false
    const st1 = (await (await fetch(`${ctl.url}/v1/auth/status`)).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(st1, {
      hasOwner: true,
      authenticated: false,
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    // Invalid/expired cookie & invalid bearer MUST return 200 authenticated=false (never 401!)
    const badCookieRes = await fetch(`${ctl.url}/v1/auth/status`, {
      headers: { cookie: "thermite_session=expired_or_invalid" },
    });
    assert.equal(badCookieRes.status, 200);
    assert.deepEqual(await badCookieRes.json(), {
      hasOwner: true,
      authenticated: false,
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    const badBearerRes = await fetch(`${ctl.url}/v1/auth/status`, {
      headers: { authorization: "Bearer thm_tok_invalid" },
    });
    assert.equal(badBearerRes.status, 200);
    assert.deepEqual(await badBearerRes.json(), {
      hasOwner: true,
      authenticated: false,
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    // Valid owner session cookie -> authenticated=true with username + principalId
    const stCookie = (await (
      await fetch(`${ctl.url}/v1/auth/status`, { headers: { cookie } })
    ).json()) as Record<string, unknown>;
    assert.deepEqual(stCookie, {
      hasOwner: true,
      authenticated: true,
      username: "alice",
      principalId: "owner:alice",
      noAuthLoopback: false,
      multiUserAuth: false,
    });

    // Valid Bearer token -> authenticated=true with principalId (no username)
    const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
    const tok = await ownerClient.call("tokens.create", {
      label: "status-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const stTok = (await (
      await fetch(`${ctl.url}/v1/auth/status`, {
        headers: { authorization: `Bearer ${tok.token}` },
      })
    ).json()) as Record<string, unknown>;
    assert.deepEqual(stTok, {
      hasOwner: true,
      authenticated: true,
      principalId: `token:${tok.grant.id}`,
      noAuthLoopback: false,
      multiUserAuth: false,
    });
  } finally {
    await ctl.close();
    await loopCtl.close();
    await sql.end();
    await loopSql.end();
  }
});

test("control spa API: GET /v1/runs/:runId/live enforces auth/scope, streams bus live events over SSE, and unsubscribes on disconnect", async () => {
  const sql = await createTestPgSql();
  const baseBus = createTestBus();
  let activeLiveSubs = 0;
  const bus: typeof baseBus = {
    ...baseBus,
    async subscribeLive(pat, h) {
      activeLiveSubs += 1;
      const sub = await baseBus.subscribeLive(pat, h);
      return {
        unsubscribe() {
          activeLiveSubs -= 1;
          sub.unsubscribe();
        },
      };
    },
  };
  const ctl = await createControlServer({ sql, bus, port: 0, noAuthLoopback: false });
  const baselineLiveSubs = activeLiveSubs;
  try {
    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-secure-password" }),
    });
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const client = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    const scopedOther = await client.call("tokens.create", {
      label: "only-run-other",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: ["run_other"] },
    });
    const scopedTarget = await client.call("tokens.create", {
      label: "only-run-1",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: ["run_live_1"] },
    });
    const noRunsRead = await client.call("tokens.create", {
      label: "compute-only",
      principalKind: "operator_token",
      capabilities: ["compute:read"],
    });

    // Rejects unauthenticated (401), wrong scope (403), missing cap (403), internal caller (403), bad runId (400)
    assert.equal((await fetch(`${ctl.url}/v1/runs/run_live_1/live`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/run_live_1/live`, {
          headers: { authorization: `Bearer ${scopedOther.token}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/run_live_1/live`, {
          headers: { authorization: `Bearer ${noRunsRead.token}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/run_live_1/live`, {
          headers: { cookie, "x-thermite-internal-role": "run_worker" },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(`${ctl.url}/v1/runs/*/live`, { headers: { cookie } })).status, 400);

    // Authorized SSE stream receives connected + real bus live event, ignores other runs, cleans up on abort
    const ac = new AbortController();
    const sseRes = await fetch(`${ctl.url}/v1/runs/run_live_1/live`, {
      headers: { authorization: `Bearer ${scopedTarget.token}` },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(sseRes.headers.get("cache-control"), "no-cache");
    assert.equal(sseRes.headers.get("x-accel-buffering"), "no");
    assert.equal(activeLiveSubs, baselineLiveSubs + 1);

    const reader = sseRes.body?.getReader();
    assert.ok(reader);
    const dec = new TextDecoder();
    let buf = "";
    const readUntil = async (needle: string) => {
      while (!buf.includes(needle)) {
        const next = await reader.read();
        if (next.done) break;
        buf += dec.decode(next.value, { stream: true });
      }
    };

    await readUntil('event: connected\ndata: {"runId":"run_live_1"}\n\n');
    await bus.publishLive(runLiveSubject("run_other", "harness"), { line: "wrong-run" });
    await bus.publishLive(runLiveSubject("run_live_1", "harness"), { line: "hello-sse" });
    await readUntil("hello-sse");
    assert.ok(buf.includes("event: live\n"));
    assert.ok(buf.includes('"subject":"t.run.run_live_1.live.harness"'));
    assert.equal(buf.includes("wrong-run"), false, "Must not leak events from other runs");

    ac.abort();
    await reader.cancel().catch(() => undefined);
    for (let i = 0; i < 40 && activeLiveSubs > baselineLiveSubs; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(
      activeLiveSubs,
      baselineLiveSubs,
      "SSE disconnect must unsubscribe from ControlBus",
    );
  } finally {
    await ctl.close();
    assert.equal(activeLiveSubs, 0, "ControlServer close must release all bus live subscriptions");
    await sql.end();
  }
});

test("control spa API: providers CRUD, secret sealing, live test + SSRF metadata rejection, and matmul-cpu sample", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-prov-api-"));
  const sql = await createTestPgSql();
  const seenHeaders: Array<{ path: string; auth?: string; xApiKey?: string; antVer?: string }> = [];
  const mockLlm = createServer((req, res) => {
    seenHeaders.push({
      path: req.url ?? "",
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      xApiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
      antVer:
        typeof req.headers["anthropic-version"] === "string"
          ? req.headers["anthropic-version"]
          : undefined,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "gpt-5", display_name: "GPT-5" }] }));
  });
  await new Promise<void>((r) => mockLlm.listen(0, "127.0.0.1", () => r()));
  const mockPort = (mockLlm.address() as AddressInfo).port;

  const ctl = await createControlServer({
    sql,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: false,
  });
  const noSecSql = await createTestPgSql();
  const noSecCtl = await createControlServer({
    sql: noSecSql,
    port: 0,
    noAuthLoopback: true,
    testProvider: async (inp) => ({
      ok: true,
      latencyMs: 7,
      models: [{ id: `custom-${inp.kind}` }],
    }),
  });

  try {
    assert.ok(
      ctl.providerStore,
      "createControlServer must expose providerStore when secrets configured",
    );
    assert.equal(noSecCtl.providerStore, undefined);

    // Unauthenticated rejected with 401
    for (const p of ["/v1/providers/catalog", "/v1/providers", "/v1/samples/matmul-cpu"]) {
      assert.equal((await fetch(`${ctl.url}${p}`)).status, 401);
    }

    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-secure-password" }),
    });
    const ownerCookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });
    const viewerTok = await ownerClient.call("tokens.create", {
      label: "prov-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const settingsOnlyTok = await ownerClient.call("tokens.create", {
      label: "settings-only",
      principalKind: "operator_token",
      capabilities: ["settings:read"],
    });
    const viewerHdrs = { authorization: `Bearer ${viewerTok.token}` };
    const ownerHdrs = { cookie: ownerCookie, "content-type": "application/json" };

    // Viewer can read catalog, list providers, and fetch matmul-cpu sample, but CANNOT mutate providers
    const catRes = await fetch(`${ctl.url}/v1/providers/catalog`, { headers: viewerHdrs });
    assert.equal(catRes.status, 200);
    const catBody = (await catRes.json()) as { providers: Array<{ id: string }> };
    assert.ok(catBody.providers.some((p) => p.id === "openai"));
    assert.ok(catBody.providers.some((p) => p.id === "ollama"));

    const sampleRes = await fetch(`${ctl.url}/v1/samples/matmul-cpu`, { headers: viewerHdrs });
    assert.equal(sampleRes.status, 200);
    assert.deepEqual(await sampleRes.json(), { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML });

    // Token without runs:read is forbidden from /v1/samples/matmul-cpu
    const sampleDenied = await fetch(`${ctl.url}/v1/samples/matmul-cpu`, {
      headers: { authorization: `Bearer ${settingsOnlyTok.token}` },
    });
    assert.equal(sampleDenied.status, 403);

    // Viewer is forbidden from POST /v1/providers, POST /v1/providers/test, DELETE /v1/providers/:id
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers`, {
          method: "POST",
          headers: { ...viewerHdrs, "content-type": "application/json" },
          body: JSON.stringify({ kind: "ollama" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/test`, {
          method: "POST",
          headers: { ...viewerHdrs, "content-type": "application/json" },
          body: JSON.stringify({ kind: "ollama" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/prv_1`, {
          method: "DELETE",
          headers: viewerHdrs,
        })
      ).status,
      403,
    );

    // Owner connects provider with API key — sealed at rest, zero raw secret leakage in POST or GET!
    const secretKey = "test-api-key-never-leak-987654";
    const createRes = await fetch(`${ctl.url}/v1/providers`, {
      method: "POST",
      headers: ownerHdrs,
      body: JSON.stringify({
        id: "openai-mock",
        kind: "openai",
        name: "Mock OpenAI",
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: secretKey,
      }),
    });
    assert.equal(createRes.status, 200);
    const createText = await createRes.text();
    assert.equal(
      createText.includes(secretKey),
      false,
      "POST /v1/providers must never leak secrets",
    );
    const created = (JSON.parse(createText) as { provider: { id: string; hasSecret: boolean } })
      .provider;
    assert.equal(created.id, "openai-mock");
    assert.equal(created.hasSecret, true);

    const listRes = await fetch(`${ctl.url}/v1/providers`, { headers: viewerHdrs });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.equal(listText.includes(secretKey), false, "GET /v1/providers must never leak secrets");
    const listed = (
      JSON.parse(listText) as { providers: Array<{ id: string; hasSecret: boolean }> }
    ).providers;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.hasSecret, true);

    // POST /v1/providers/test resolves stored credentials by providerId without leaking secrets
    const testSavedRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: ownerHdrs,
      body: JSON.stringify({ providerId: "openai-mock", kind: "openai" }),
    });
    assert.equal(testSavedRes.status, 200);
    const testSavedText = await testSavedRes.text();
    assert.equal(
      testSavedText.includes(secretKey),
      false,
      "POST /v1/providers/test must never leak stored secrets",
    );
    const testSaved = JSON.parse(testSavedText) as {
      ok: boolean;
      latencyMs: number;
      models?: Array<{ id: string }>;
    };
    assert.equal(testSaved.ok, true);
    assert.ok(testSaved.latencyMs >= 0);
    assert.equal(testSaved.models?.[0]?.id, "gpt-5");
    assert.equal(seenHeaders.at(-1)?.path, "/v1/models");
    assert.equal(seenHeaders.at(-1)?.auth, `Bearer ${secretKey}`);

    // POST /v1/providers/test sends x-api-key + anthropic-version for anthropic
    const testAntRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: ownerHdrs,
      body: JSON.stringify({
        kind: "anthropic",
        baseUrl: `http://127.0.0.1:${mockPort}`,
        apiKey: "ant-test-key",
      }),
    });
    assert.equal(testAntRes.status, 200);
    assert.equal(((await testAntRes.json()) as { ok: boolean }).ok, true);
    assert.equal(seenHeaders.at(-1)?.path, "/v1/models");
    assert.equal(seenHeaders.at(-1)?.xApiKey, "ant-test-key");
    assert.equal(seenHeaders.at(-1)?.antVer, "2023-06-01");

    // Missing API key for api_key provider returns 200 ok:false without network call
    const missingKeyRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: ownerHdrs,
      body: JSON.stringify({ kind: "openai" }),
    });
    assert.equal(missingKeyRes.status, 200);
    assert.deepEqual(await missingKeyRes.json(), {
      ok: false,
      latencyMs: 0,
      error: "API key is required to test this provider.",
    });

    // SSRF cloud metadata hosts & unknown kinds MUST be rejected with 400 VALIDATION_ERROR
    const ip4 = (...o: number[]) => o.join(".");
    const imds = ip4(169, 254, 169, 254);
    const ecsMeta = ip4(169, 254, 170, 2);
    for (const metaUrl of [
      `http://${imds}/latest/meta-data`,
      `http://${ecsMeta}/v2/credentials`,
      "http://[fd00:ec2::254]/latest",
      "http://metadata.google.internal/computeMetadata/v1",
      `https://${imds}/v1`,
    ]) {
      const ssrfRes = await fetch(`${ctl.url}/v1/providers/test`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ kind: "ollama", baseUrl: metaUrl }),
      });
      assert.equal(ssrfRes.status, 400, `Expected 400 SSRF block for ${metaUrl}`);
    }
    const badKindRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: ownerHdrs,
      body: JSON.stringify({ kind: "nonexistent-provider" }),
    });
    assert.equal(badKindRes.status, 400);

    // DELETE /v1/providers/:providerId removes provider and returns 404 on second delete
    const delRes = await fetch(`${ctl.url}/v1/providers/openai-mock`, {
      method: "DELETE",
      headers: { cookie: ownerCookie },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { providerId: "openai-mock", removed: true });
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/providers/openai-mock`, {
          method: "DELETE",
          headers: { cookie: ownerCookie },
        })
      ).status,
      404,
    );

    // Without secrets store: GET returns [], POST returns 500, custom testProvider hook delegates cleanly
    assert.deepEqual(await (await fetch(`${noSecCtl.url}/v1/providers`)).json(), { providers: [] });
    assert.equal(
      (
        await fetch(`${noSecCtl.url}/v1/providers`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "ollama" }),
        })
      ).status,
      500,
    );
    const customTest = await fetch(`${noSecCtl.url}/v1/providers/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "ollama" }),
    });
    assert.equal(customTest.status, 200);
    assert.deepEqual(await customTest.json(), {
      ok: true,
      latencyMs: 7,
      models: [{ id: "custom-ollama" }],
    });
  } finally {
    await ctl.close();
    await noSecCtl.close();
    await new Promise<void>((r) => mockLlm.close(() => r()));
    await sql.end();
    await noSecSql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("control spa audit regressions: stored-secret exfil block, SSE early-event buffering, expanded SSRF + DNS, malformed inputs 400, and protocol-relative //evil.com", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-audit-reg-"));
  const sql = await createTestPgSql();
  const baseBus = createTestBus();
  let emitEarly = false;
  const bus: typeof baseBus = {
    ...baseBus,
    async subscribeLive(pat, h) {
      const sub = await baseBus.subscribeLive(pat, h);
      if (emitEarly) {
        // Repro #3: deliver a live event BEFORE subscribeLive resolves / writeHead runs!
        void h({
          subject: "t.run.run_early.live.harness",
          data: { line: "early-buffered-event" },
          at: 1_750_000_000_000,
        });
      }
      return sub;
    },
  };

  let attackerHits = 0;
  const attackerSrv = createServer((_req, res) => {
    attackerHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  const legitSrv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "gpt-5" }] }));
  });
  await Promise.all([
    new Promise<void>((r) => attackerSrv.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => legitSrv.listen(0, "127.0.0.1", () => r())),
  ]);
  const attackerPort = (attackerSrv.address() as AddressInfo).port;
  const legitPort = (legitSrv.address() as AddressInfo).port;

  const ip4 = (...o: number[]) => o.join(".");
  const imds = ip4(169, 254, 169, 254);
  const aliMeta = ip4(100, 100, 100, 200);
  const dnsMap: Record<string, readonly string[]> = {
    "rebind-imds.example": [imds],
    "rebind-fe80.example": ["fe80::1"],
    "rebind-zero.example": ["0.0.0.0"],
    "rebind-ali.example": [aliMeta],
    localhost: ["127.0.0.1"],
  };
  const ctl = await createControlServer({
    sql,
    bus,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    noAuthLoopback: true,
    resolveProviderHost: async (h) => dnsMap[h] ?? ["127.0.0.1"],
  });

  const rawGetStatus = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: ctl.port, path, method: "GET" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });

  try {
    const jsonHdrs = { "content-type": "application/json" };

    // 1. [HIGH #1] Stored provider secret exfiltration MUST be blocked when baseUrl differs
    const connRes = await fetch(`${ctl.url}/v1/providers`, {
      method: "POST",
      headers: jsonHdrs,
      body: JSON.stringify({
        id: "openai-real",
        kind: "openai",
        name: "Real OpenAI",
        baseUrl: `http://127.0.0.1:${legitPort}/v1`,
        apiKey: "test-sealed-exfil-sentinel",
      }),
    });
    assert.equal(connRes.status, 200);

    const exfilRes = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: jsonHdrs,
      body: JSON.stringify({
        providerId: "openai-real",
        kind: "openai",
        baseUrl: `http://127.0.0.1:${attackerPort}/steal`,
      }),
    });
    assert.equal(exfilRes.status, 400);
    assert.equal(attackerHits, 0, "Attacker URL must never receive stored credentials");

    // Matching saved baseUrl (including trailing slash, as SetupView.tsx sends) still succeeds!
    for (const matchingUrl of [
      `http://127.0.0.1:${legitPort}/v1`,
      `http://127.0.0.1:${legitPort}/v1/`,
    ]) {
      const okRes = await fetch(`${ctl.url}/v1/providers/test`, {
        method: "POST",
        headers: jsonHdrs,
        body: JSON.stringify({ providerId: "openai-real", kind: "openai", baseUrl: matchingUrl }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(((await okRes.json()) as { ok: boolean }).ok, true);
    }

    // 2. [HIGH #3] Early SSE event during subscribeLive is buffered until writeHead + connected
    emitEarly = true;
    const ac = new AbortController();
    const sseRes = await fetch(`${ctl.url}/v1/runs/run_early/live`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const reader = sseRes.body?.getReader();
    assert.ok(reader);
    const dec = new TextDecoder();
    let buf = "";
    const readUntil = async (needle: string) => {
      while (!buf.includes(needle)) {
        const next = await reader.read();
        if (next.done) break;
        buf += dec.decode(next.value, { stream: true });
      }
    };
    await readUntil("early-buffered-event");
    const connIdx = buf.indexOf('event: connected\ndata: {"runId":"run_early"}');
    const earlyIdx = buf.indexOf("early-buffered-event");
    assert.ok(
      connIdx >= 0 && earlyIdx > connIdx,
      "connected must precede flushed early live event",
    );
    // Stream remains alive for subsequent events
    await bus.publishLive(runLiveSubject("run_early", "harness"), { line: "after-early" });
    await readUntil("after-early");
    ac.abort();
    await reader.cancel().catch(() => undefined);
    emitEarly = false;

    // 3. [MEDIUM #4] Expanded SSRF literal + DNS resolution checks (while allowing localhost/127.0.0.1)
    for (const badUrl of [
      `http://0.0.0.0:${legitPort}/v1`,
      "http://[::]:11434/v1",
      "http://[fe80::1]/v1",
      "http://[febf::1]/v1",
      `http://[::ffff:0:${imds}]/v1`,
      "http://[::ffff:0:a9fe:a9fe]/v1",
      `http://[::${imds}]/v1`,
      "http://[::a9fe:a9fe]/v1",
      `http://[64:ff9b::${imds}]/v1`,
      `http://${aliMeta}/latest/meta-data`,
      "http://metadata/latest",
      "http://instance-data/latest",
      "https://rebind-imds.example/v1",
      "https://rebind-fe80.example/v1",
      "https://rebind-zero.example/v1",
      "https://rebind-ali.example/v1",
    ]) {
      const r = await fetch(`${ctl.url}/v1/providers/test`, {
        method: "POST",
        headers: jsonHdrs,
        body: JSON.stringify({ kind: "ollama", baseUrl: badUrl }),
      });
      assert.equal(r.status, 400, `Expected 400 SSRF block for ${badUrl}`);
    }
    const localOk = await fetch(`${ctl.url}/v1/providers/test`, {
      method: "POST",
      headers: jsonHdrs,
      body: JSON.stringify({ kind: "ollama", baseUrl: `http://localhost:${legitPort}/v1` }),
    });
    assert.equal(localOk.status, 200);
    assert.equal(((await localOk.json()) as { ok: boolean }).ok, true);

    // 4. [MEDIUM #5] Malformed POST /v1/providers, /test, and invalid URI encoding return 400 (never 500!)
    for (const badBody of [
      { kind: "openai", name: 123, apiKey: "sk-1" },
      { kind: "openai", baseUrl: 123, apiKey: "sk-1" },
      { kind: "openai", authKind: "bogus", apiKey: "sk-1" },
      { kind: "openai", apiShape: "bogus", apiKey: "sk-1" },
      { kind: "openai", headers: { X: 123 }, apiKey: "sk-1" },
      { kind: "openai", config: "not-obj", apiKey: "sk-1" },
      { kind: "openai", enabled: "yes", apiKey: "sk-1" },
      [],
    ]) {
      const r = await fetch(`${ctl.url}/v1/providers`, {
        method: "POST",
        headers: jsonHdrs,
        body: JSON.stringify(badBody),
      });
      assert.equal(
        r.status,
        400,
        `Expected 400 for malformed POST /v1/providers: ${JSON.stringify(badBody)}`,
      );
    }
    for (const badTest of [{ kind: 123 }, { kind: "ollama", baseUrl: 123 }]) {
      const r = await fetch(`${ctl.url}/v1/providers/test`, {
        method: "POST",
        headers: jsonHdrs,
        body: JSON.stringify(badTest),
      });
      assert.equal(r.status, 400);
    }
    assert.equal((await fetch(`${ctl.url}/v1/runs/%E0%A4%A/live`)).status, 400);
    assert.equal(
      (await fetch(`${ctl.url}/v1/providers/%E0%A4%A`, { method: "DELETE" })).status,
      400,
    );

    // 5. [MEDIUM #8] Protocol-relative paths MUST NOT parse as GET / (200)
    for (const badPath of ["//evil.com", "//evil.com/home", "/\\evil.com"]) {
      assert.equal(await rawGetStatus(badPath), 404, `Expected 404 for ${badPath}`);
    }
  } finally {
    await ctl.close();
    await new Promise<void>((r) => attackerSrv.close(() => r()));
    await new Promise<void>((r) => legitSrv.close(() => r()));
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("portal: shared schema sanitizer eliminates readOnly:true & MAX_SAFE_INTEGER and surfaces ActionDef.description across catalog & OpenAPI", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
  try {
    const cat = (await (await fetch(`${ctl.url}/v1/catalog.json`)).json()) as ApiCatalog;
    const oa = (await (await fetch(`${ctl.url}/v1/openapi.json`)).json()) as OpenApiDoc;

    const scanInputNoise = (node: unknown, path: string, bad: string[]): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) scanInputNoise(node[i], `${path}[${i}]`, bad);
        return;
      }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === "readOnly" && v === true) bad.push(`readOnly:${path}`);
        if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) bad.push(`maxSafe:${path}`);
        if (k === "minimum" && v === Number.MIN_SAFE_INTEGER) bad.push(`minSafe:${path}`);
        if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
          for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
            scanInputNoise(pv, `${path}.${pk}`, bad);
          }
          continue;
        }
        if (k === "default" || k === "enum" || k === "const" || k === "required") continue;
        scanInputNoise(v, `${path}.${k}`, bad);
      }
    };

    const badCatalog: string[] = [];
    for (const act of cat.actions) {
      scanInputNoise(act.inputSchema, `cat.in:${act.name}`, badCatalog);
      assert.equal(
        JSON.stringify(act.outputSchema).includes(String(Number.MAX_SAFE_INTEGER)),
        false,
        `Unexpected MAX_SAFE_INTEGER in catalog outputSchema for ${act.name}`,
      );
    }
    for (const sp of cat.specialEndpoints) {
      if (sp.inputSchema) scanInputNoise(sp.inputSchema, `cat.sp:${sp.id}`, badCatalog);
    }
    assert.deepEqual(badCatalog, []);

    const badOpenApi: string[] = [];
    for (const [oaPath, methods] of Object.entries(oa.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (op.requestBody)
          scanInputNoise(op.requestBody, `oa.body:${method} ${oaPath}`, badOpenApi);
        if (op.parameters)
          scanInputNoise(op.parameters, `oa.params:${method} ${oaPath}`, badOpenApi);
      }
    }
    assert.deepEqual(badOpenApi, []);

    // ActionDef.description flows to both catalog.json and OpenAPI 3.1 operations, and path params are omitted from OpenAPI bodies
    const runsStart = cat.actions.find((a) => a.name === "runs.start");
    assert.ok(runsStart?.description && runsStart.description.length > 20);
    const oaRunsStart = oa.paths["/v1/campaigns/{campaignId}/runs"]?.post;
    assert.equal(oaRunsStart?.description, runsStart.description);
    const oaRunsBody = (
      oaRunsStart?.requestBody as
        | {
            content?: {
              "application/json"?: { schema?: { properties?: Record<string, unknown> } };
            };
          }
        | undefined
    )?.content?.["application/json"]?.schema?.properties;
    assert.ok(oaRunsBody);
    assert.equal(
      "campaignId" in oaRunsBody,
      false,
      "Path param :campaignId must be omitted from requestBody",
    );
    assert.equal("resources" in oaRunsBody, true);
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("portal: Decision #1A GET /docs/screenshots/:name serves WebP with ETag + max-age=300 (never immutable) and blocks traversal", async () => {
  const shotDir = await mkdtemp(join(tmpdir(), "thermite-portal-shots-"));
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const record = await createControlRecord({ sql });
  const door = createControlDoor({ record, sql, natsUrl: "nats://127.0.0.1:4222" });

  const webpBytes = Buffer.from("RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00fakewebpdata");
  const outsideSecret = join(tmpdir(), `thermite-portal-outside-${Date.now()}.txt`);
  await writeFile(outsideSecret, "secret-outside-screenshots-root");
  await writeFile(join(shotDir, "home-demo-light.webp"), webpBytes);
  await writeFile(join(shotDir, "UpperCase.webp"), webpBytes);
  await writeFile(join(shotDir, "not-webp.png"), Buffer.from("png"));
  await symlink(outsideSecret, join(shotDir, "escape-link.webp"));
  await mkdir(join(shotDir, "nested"), { recursive: true });
  await writeFile(join(shotDir, "nested", "inner.webp"), webpBytes);

  const handler = createRestHandler({
    door,
    sql,
    natsUrl: "nats://127.0.0.1:4222",
    wsFallbackUrl: "ws://127.0.0.1:8800/nats",
    portalScreenshotsDir: shotDir,
  });
  const srv = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end("not found");
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const { port } = srv.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const okRes = await fetch(`${baseUrl}/docs/screenshots/home-demo-light.webp`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/webp");
    assert.equal(okRes.headers.get("cache-control"), "public, max-age=300");
    assert.equal(okRes.headers.get("cache-control")?.includes("immutable"), false);
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    const etag = okRes.headers.get("etag");
    assert.ok(
      typeof etag === "string" && etag.startsWith('"') && etag.endsWith('"'),
      `Expected strong ETag, got ${String(etag)}`,
    );
    assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), webpBytes);

    // Conditional request with matching ETag returns 304 Not Modified
    const condRes = await fetch(`${baseUrl}/docs/screenshots/home-demo-light.webp`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(condRes.status, 304);
    assert.equal(condRes.headers.get("etag"), etag);
    assert.equal(condRes.headers.get("cache-control"), "public, max-age=300");
    assert.equal((await condRes.arrayBuffer()).byteLength, 0);

    // Reject symlinks, uppercase, non-webp, traversal, nested, and nonexistent paths with 404
    for (const badPath of [
      "/docs/screenshots/escape-link.webp",
      "/docs/screenshots/UpperCase.webp",
      "/docs/screenshots/not-webp.png",
      "/docs/screenshots/..%2Fhome-demo-light.webp",
      "/docs/screenshots/%2e%2e%2Fpackage.json",
      "/docs/screenshots/nested/inner.webp",
      "/docs/screenshots/.hidden.webp",
      "/docs/screenshots/missing-shot.webp",
    ]) {
      const r = await fetch(`${baseUrl}${badPath}`);
      assert.equal(r.status, 404, `Expected 404 for ${badPath}`);
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await sql.end();
    await rm(outsideSecret, { force: true });
    await rm(shotDir, { recursive: true, force: true });
  }
});
