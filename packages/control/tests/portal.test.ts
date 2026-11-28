import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CORE_ACTIONS, definePluginAction, mcpToolName } from "@thermite/core/api";
import { createPluginHost } from "@thermite/core/plugin";
import { z } from "zod";
import {
  type ApiCatalog,
  createControlDoor,
  createControlRecord,
  createControlServer,
  createRestHandler,
  DEFAULT_PORTAL_DIST_DIR,
  migrateControlDb,
} from "../src/index.ts";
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
        assert.ok(html.includes("#f0712a"), "Portal splash must use authentic Thermy SVG");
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
        assert.ok(svg.includes("#f0712a"));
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

    // Missing dist returns clean 503 with build instructions
    const missRes = await fetch(`${emptySrv.url}/docs`);
    assert.equal(missRes.status, 503);
    assert.equal(missRes.headers.get("cache-control"), "no-store");
    assert.ok((await missRes.text()).includes("npm run build:ui"));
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
