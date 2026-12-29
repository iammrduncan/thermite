import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { definePluginAction } from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import { createPluginHost } from "@thermite/core/plugin";
import { z } from "zod";
import { createLivePublishCoalescer } from "../src/bus/control-bus.ts";
import {
  getCachedApiCatalogArtifact,
  getCachedOpenApiArtifact,
  invalidateActiveThemeCache,
  invalidatePortalAssetCache,
  invalidatePortalMetadataCache,
  readPortalAsset,
  renderAppPage,
  resolveActiveTheme,
} from "../src/door/portal.ts";
import {
  createRestHandler,
  createRunLiveHub,
  negotiateEncoding,
  SSE_BACKPRESSURE_CLOSE_BYTES,
  SSE_BACKPRESSURE_DROP_BYTES,
} from "../src/door/rest.ts";
import { RunLiveBuffer } from "../src/engine/live-buffer.ts";
import { createControlServer, type RunLiveSnapshot } from "../src/index.ts";
import {
  getLoadedPluginUiEntry,
  getPluginUiAssetHash,
  mountPluginUiAssetRoute,
} from "../src/plugins/loader.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

type RawHttpResponse = Readonly<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}>;

function rawHttpRequest(
  port: number,
  path: string,
  opts?: Readonly<{ method?: string; headers?: Record<string, string> }>,
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts?.method ?? "GET",
        headers: opts?.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("M2 transport: br/gzip Accept-Encoding negotiation, Vary header, and skipping SSE, < 1 KiB, media, HEAD, 204, 304", async () => {
  assert.equal(negotiateEncoding("gzip, deflate, br"), "br");
  assert.equal(negotiateEncoding("gzip, deflate"), "gzip");
  assert.equal(negotiateEncoding("br;q=0, gzip;q=0.8"), "gzip");
  assert.equal(negotiateEncoding("br;q=0.5, gzip;q=0.9"), "gzip");
  assert.equal(negotiateEncoding("br;q=0, gzip;q=0"), null);
  assert.equal(negotiateEncoding(undefined), null);

  const tmpDir = await mkdtemp(join(tmpdir(), "thermite-m2-comp-"));
  const distDir = join(tmpDir, "dist");
  const shotsDir = join(tmpDir, "shots");
  await mkdir(join(distDir, "assets"), { recursive: true });
  await mkdir(shotsDir, { recursive: true });

  const largeJs = `// thermite bundle\n${"export const x = 'compressible-payload-data';\n".repeat(120)}`;
  const fakeWoff2 = Buffer.alloc(4096, 0x41);
  const fakePng = Buffer.alloc(4096, 0x42);
  const fakeWebp = Buffer.concat([
    Buffer.from("RIFF\x18\x00\x00\x00WEBPVP8 "),
    Buffer.alloc(4096, 0x43),
  ]);
  await writeFile(
    join(distDir, "index.html"),
    "<!doctype html><html><head><title>T</title></head><body>ok</body></html>",
    "utf8",
  );
  await writeFile(join(distDir, "assets", "app-m2.js"), largeJs, "utf8");
  await writeFile(join(distDir, "assets", "font-m2.woff2"), fakeWoff2);
  await writeFile(join(distDir, "assets", "icon-m2.png"), fakePng);
  await writeFile(join(shotsDir, "shot-m2.webp"), fakeWebp);

  const sql = await createTestPgSql();
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  await pluginHost.load({
    manifest: {
      name: "comp-probe",
      version: "1.0.0",
      description: "Compression probe plugin",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.route(
        "GET",
        "/large-text",
        () => ({
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
          body: "hello-thermite-compression\n".repeat(200),
        }),
        { auth: "public" },
      );
      t.route("GET", "/tiny-json", () => ({ status: 200, body: { ok: true } }), { auth: "public" });
      t.route("GET", "/no-content", () => ({ status: 204, body: "" }), { auth: "public" });
      t.route(
        "HEAD",
        "/large-text",
        () => ({
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
          body: "hello-thermite-compression\n".repeat(200),
        }),
        { auth: "public" },
      );
    },
  });

  const ctl = await createControlServer({
    sql,
    pluginHost,
    port: 0,
    noAuthLoopback: true,
    portalDistDir: distDir,
  });
  const shotHandler = createRestHandler({
    door: ctl.door,
    sql,
    natsUrl: "nats://127.0.0.1:4222",
    wsFallbackUrl: "ws://127.0.0.1:8800/nats",
    portalScreenshotsDir: shotsDir,
  });
  const shotSrv = createServer((req, res) => {
    void shotHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => shotSrv.listen(0, "127.0.0.1", () => r()));
  const shotPort = (shotSrv.address() as AddressInfo).port;

  try {
    // 1. Large JSON response negotiates br and gzip with matching Content-Length + Vary
    const brCat = await rawHttpRequest(ctl.port, "/v1/catalog.json", {
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    assert.equal(brCat.status, 200);
    assert.equal(brCat.headers["content-encoding"], "br");
    assert.match(String(brCat.headers.vary ?? ""), /Accept-Encoding/i);
    assert.equal(Number(brCat.headers["content-length"]), brCat.body.byteLength);
    const brDecoded = brotliDecompressSync(brCat.body).toString("utf8");
    assert.ok(brCat.body.byteLength < Buffer.byteLength(brDecoded) * 0.25);
    assert.ok(JSON.parse(brDecoded).actions.length > 0);

    const gzCat = await rawHttpRequest(ctl.port, "/v1/catalog.json", {
      headers: { "accept-encoding": "br;q=0, gzip" },
    });
    assert.equal(gzCat.status, 200);
    assert.equal(gzCat.headers["content-encoding"], "gzip");
    assert.match(String(gzCat.headers.vary ?? ""), /Accept-Encoding/i);
    assert.equal(Number(gzCat.headers["content-length"]), gzCat.body.byteLength);
    assert.equal(gunzipSync(gzCat.body).toString("utf8"), brDecoded);

    const rawCat = await rawHttpRequest(ctl.port, "/v1/catalog.json");
    assert.equal(rawCat.status, 200);
    assert.equal(rawCat.headers["content-encoding"], undefined);
    assert.match(String(rawCat.headers.vary ?? ""), /Accept-Encoding/i);
    assert.equal(rawCat.body.toString("utf8"), brDecoded);

    // 2. Non-streaming plugin text >= 1 KiB compresses; < 1 KiB, 204, HEAD never compress
    const plugBr = await rawHttpRequest(ctl.port, "/v1/plugins/comp-probe/large-text", {
      headers: { "accept-encoding": "br" },
    });
    assert.equal(plugBr.status, 200);
    assert.equal(plugBr.headers["content-encoding"], "br");
    assert.match(String(plugBr.headers.vary ?? ""), /Accept-Encoding/i);
    assert.equal(
      brotliDecompressSync(plugBr.body).toString("utf8"),
      "hello-thermite-compression\n".repeat(200),
    );

    const tinyRes = await rawHttpRequest(ctl.port, "/v1/plugins/comp-probe/tiny-json", {
      headers: { "accept-encoding": "br, gzip" },
    });
    assert.equal(tinyRes.status, 200);
    assert.equal(tinyRes.headers["content-encoding"], undefined);
    assert.match(String(tinyRes.headers.vary ?? ""), /Accept-Encoding/i);

    const healthRes = await rawHttpRequest(ctl.port, "/v1/health", {
      headers: { "accept-encoding": "br, gzip" },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers["content-encoding"], undefined);

    const noContent = await rawHttpRequest(ctl.port, "/v1/plugins/comp-probe/no-content", {
      headers: { "accept-encoding": "br, gzip" },
    });
    assert.equal(noContent.status, 204);
    assert.equal(noContent.headers["content-encoding"], undefined);
    assert.equal(noContent.body.byteLength, 0);

    const headRes = await rawHttpRequest(ctl.port, "/v1/plugins/comp-probe/large-text", {
      method: "HEAD",
      headers: { "accept-encoding": "br, gzip" },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers["content-encoding"], undefined);
    assert.equal(headRes.body.byteLength, 0);

    // 3. Static JS compresses (pre-compressed), while .woff2 / .png / .webp NEVER compress
    const jsRes = await rawHttpRequest(ctl.port, "/assets/app-m2.js", {
      headers: { "accept-encoding": "br, gzip" },
    });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers["content-encoding"], "br");
    assert.equal(jsRes.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.ok(jsRes.headers.etag);
    assert.equal(brotliDecompressSync(jsRes.body).toString("utf8"), largeJs);

    // 304 Not Modified on static asset ETag match
    const js304 = await rawHttpRequest(ctl.port, "/assets/app-m2.js", {
      headers: { "accept-encoding": "br, gzip", "if-none-match": String(jsRes.headers.etag) },
    });
    assert.equal(js304.status, 304);
    assert.equal(js304.headers["content-encoding"], undefined);
    assert.equal(js304.body.byteLength, 0);

    for (const [targetPort, mediaPath, expectedBytes] of [
      [ctl.port, "/assets/font-m2.woff2", fakeWoff2],
      [ctl.port, "/assets/icon-m2.png", fakePng],
      [shotPort, "/docs/screenshots/shot-m2.webp", fakeWebp],
    ] as const) {
      const mRes = await rawHttpRequest(targetPort, mediaPath, {
        headers: { "accept-encoding": "br, gzip" },
      });
      assert.equal(mRes.status, 200, `Expected 200 for ${mediaPath}`);
      assert.equal(mRes.headers["content-encoding"], undefined, `Must never compress ${mediaPath}`);
      assert.deepEqual(mRes.body, expectedBytes);
    }

    // 4. SSE endpoints NEVER compress even when Accept-Encoding: br, gzip is sent
    const sseHeaders = await new Promise<Record<string, string | string[] | undefined>>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: ctl.port,
            path: "/v1/runs/run_sse_nocomp/live",
            headers: { "accept-encoding": "br, gzip" },
          },
          (res) => {
            const hdrs = res.headers;
            req.destroy();
            res.destroy();
            resolve(hdrs);
          },
        );
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
        });
        req.end();
      },
    );
    assert.equal(sseHeaders["content-type"], "text/event-stream; charset=utf-8");
    assert.equal(sseHeaders["content-encoding"], undefined);
  } finally {
    await new Promise<void>((r) => shotSrv.close(() => r()));
    await ctl.close();
    await sql.end();
    await rm(tmpDir, { recursive: true, force: true });
    invalidatePortalAssetCache();
  }
});

test("M2 metadata memoization: /v1/catalog.json, /v1/openapi.json, and providers.catalog ETag/304 + plugin invalidation", async () => {
  invalidatePortalMetadataCache();
  const sql = await createTestPgSql();
  let doorRef: Awaited<ReturnType<typeof createControlServer>>["door"] | null = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
    registerPluginActions: (p, bindings) => doorRef?.registerPluginActions(p, bindings),
    unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
  });
  const ctl = await createControlServer({ sql, pluginHost, port: 0, noAuthLoopback: true });
  doorRef = ctl.door;

  try {
    // 1. Direct artifact cache returns identical object reference for unchanged action list
    const acts1 = ctl.door.listActions();
    const catA1 = getCachedApiCatalogArtifact(acts1);
    const catA2 = getCachedApiCatalogArtifact(ctl.door.listActions());
    assert.equal(catA1, catA2, "catalog.json artifact must memoize on unchanged action registry");
    const oaA1 = getCachedOpenApiArtifact(acts1);
    const oaA2 = getCachedOpenApiArtifact(ctl.door.listActions());
    assert.equal(oaA1, oaA2, "openapi.json artifact must memoize on unchanged action registry");

    // 2. HTTP 200 -> 304 Not Modified on /v1/catalog.json and /v1/openapi.json
    for (const ep of ["/v1/catalog.json", "/v1/openapi.json"] as const) {
      const r1 = await rawHttpRequest(ctl.port, ep, { headers: { "accept-encoding": "gzip" } });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers["content-encoding"], "gzip");
      const etag = String(r1.headers.etag ?? "");
      assert.match(etag, /^"[0-9a-f]{16}"$/);

      const t0 = performance.now();
      const r304 = await rawHttpRequest(ctl.port, ep, {
        headers: { "accept-encoding": "gzip", "if-none-match": etag },
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(r304.status, 304);
      assert.equal(r304.headers.etag, etag);
      assert.equal(r304.body.byteLength, 0);
      assert.ok(elapsedMs < 100, `Warm 304 for ${ep} took ${elapsedMs.toFixed(1)}ms`);
    }

    // 3. Loading a plugin action automatically invalidates memoized catalog/openapi ETags
    const beforeCatEtag = getCachedApiCatalogArtifact(ctl.door.listActions()).etag;
    const beforeOaEtag = getCachedOpenApiArtifact(ctl.door.listActions()).etag;
    await pluginHost.load({
      manifest: {
        name: "meta-dyn",
        version: "1.0.0",
        description: "Dynamic action invalidation test",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(t) {
        t.registerActions([
          definePluginAction(
            {
              name: "metadyn.ping",
              summary: "Ping test action.",
              capability: "meta-dyn:read",
              http: { method: "GET", path: "/v1/metadyn/ping" },
              input: z.object({}),
              output: z.object({ ok: z.boolean() }),
            },
            () => ({ ok: true }),
          ),
        ]);
      },
    });
    const afterCatRes = await rawHttpRequest(ctl.port, "/v1/catalog.json", {
      headers: { "if-none-match": beforeCatEtag, "accept-encoding": "gzip" },
    });
    assert.equal(afterCatRes.status, 200, "Stale ETag must miss after plugin action registers");
    assert.notEqual(afterCatRes.headers.etag, beforeCatEtag);
    assert.ok(gunzipSync(afterCatRes.body).toString("utf8").includes("metadyn.ping"));

    const afterOaRes = await rawHttpRequest(ctl.port, "/v1/openapi.json", {
      headers: { "if-none-match": beforeOaEtag, "accept-encoding": "gzip" },
    });
    assert.equal(afterOaRes.status, 200);
    assert.notEqual(afterOaRes.headers.etag, beforeOaEtag);
    assert.ok(gunzipSync(afterOaRes.body).toString("utf8").includes("/v1/metadyn/ping"));

    // 4. GET /v1/providers/catalog sends private max-age=300 + ETag + 304 + compression
    const prov1 = await rawHttpRequest(ctl.port, "/v1/providers/catalog", {
      headers: { "accept-encoding": "br, gzip" },
    });
    assert.equal(prov1.status, 200);
    assert.equal(prov1.headers["cache-control"], "private, max-age=300");
    assert.equal(prov1.headers["content-encoding"], "br");
    assert.match(String(prov1.headers.vary ?? ""), /Accept-Encoding/i);
    const provEtag = String(prov1.headers.etag ?? "");
    assert.match(provEtag, /^"[0-9a-f]{16}"$/);
    const provJson = JSON.parse(brotliDecompressSync(prov1.body).toString("utf8")) as {
      providers: Array<{ id: string }>;
    };
    assert.ok(provJson.providers.some((p) => p.id === "openai"));

    const prov304 = await rawHttpRequest(ctl.port, "/v1/providers/catalog", {
      headers: { "accept-encoding": "br, gzip", "if-none-match": provEtag },
    });
    assert.equal(prov304.status, 304);
    assert.equal(prov304.headers["cache-control"], "private, max-age=300");
    assert.equal(prov304.headers.etag, provEtag);
    assert.equal(prov304.body.byteLength, 0);
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("M2 portal: in-memory asset cache + zero-FOUC theme/surface/avatar injection, TTL cache, invalidation & XSS escaping", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "thermite-m2-portal-"));
  const distDir = join(tmpDir, "dist");
  await mkdir(join(distDir, "assets"), { recursive: true });
  await writeFile(
    join(distDir, "index.html"),
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Thermite</title></head><body><div id="root"></div></body></html>',
    "utf8",
  );
  await writeFile(
    join(distDir, "assets", "cached-123.js"),
    `export const v = ${JSON.stringify("a".repeat(2048))};\n`,
    "utf8",
  );

  // Asset cache returns identical response object on steady-state read (0 readFileSync / 0 re-compression)
  invalidatePortalAssetCache();
  const a1 = readPortalAsset("cached-123.js", distDir);
  const a2 = readPortalAsset("cached-123.js", distDir);
  assert.ok(a1 && a2);
  assert.equal(
    a1,
    a2,
    "Steady-state readPortalAsset must return cached response without re-reading",
  );
  assert.ok(a1.precompressed?.br && a1.precompressed?.gzip);

  const sql = await createTestPgSql();
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  await pluginHost.load({
    manifest: {
      name: "theme-m2",
      version: "1.0.0",
      description: "Test theme",
      license: "Apache-2.0",
      extensions: { "com.usethermite": { minThermite: "1.0.0" } },
    },
    setup(t) {
      t.route("GET", "/theme.css", () => ({ status: 200, body: ":root{}" }), { auth: "public" });
    },
  });

  const ctl = await createControlServer({
    sql,
    pluginHost,
    port: 0,
    noAuthLoopback: true,
    portalDistDir: distDir,
  });

  try {
    // 1. Surface + avatar only (no plugin) -> injects __THERMITE_BOOT_THEME__ & dataset.uiStyle, no theme <link>
    await sql`
      INSERT INTO thermite_settings (section, value, updated_at)
      VALUES ('theme', ${JSON.stringify({ surface: "glass", avatar: { shape: "flame", color: "ember", badKey: "drop", mood: "INVALID!" } })}::jsonb, NOW())
      ON CONFLICT (section) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `;
    invalidateActiveThemeCache(sql);

    const resolved1 = await resolveActiveTheme(sql, pluginHost);
    assert.deepEqual(resolved1, {
      surface: "glass",
      avatar: { shape: "flame", color: "ember" },
    });

    const html1 = await (await fetch(`${ctl.url}/`)).text();
    assert.equal(html1.includes("thermite-theme-css"), false);
    assert.ok(html1.includes('id="thermite-boot-theme"'));
    assert.ok(html1.includes("window.__THERMITE_BOOT_THEME__="));
    assert.ok(html1.includes('"surface":"glass"'));
    assert.ok(html1.includes('"color":"ember"'));
    assert.equal(html1.includes("badKey"), false);
    assert.equal(html1.includes("INVALID!"), false);
    assert.ok(html1.indexOf('id="thermite-boot-theme"') < html1.indexOf("</head>"));

    // 2. Cache hit returns cached value without re-querying DB until invalidated
    await sql`
      UPDATE thermite_settings
      SET value = ${JSON.stringify({ plugin: "theme-m2", surface: "crisp", avatar: { shape: "orb", color: "cobalt" } })}::jsonb
      WHERE section = 'theme'
    `;
    const cachedHit = await resolveActiveTheme(sql, pluginHost);
    assert.deepEqual(
      cachedHit,
      resolved1,
      "Within TTL, resolveActiveTheme must serve cached value",
    );

    // 3. invalidateActiveThemeCache() refreshes immediately -> injects both <link> and boot script
    invalidateActiveThemeCache(sql);
    const resolved2 = await resolveActiveTheme(sql, pluginHost);
    assert.deepEqual(resolved2, {
      name: "theme-m2",
      cssEntry: "/v1/plugins/theme-m2/theme.css",
      surface: "crisp",
      avatar: { shape: "orb", color: "cobalt" },
    });

    const appRes = await fetch(`${ctl.url}/`);
    assert.equal(appRes.headers.get("cache-control"), "no-cache");
    const html2 = await appRes.text();
    assert.ok(
      html2.includes(
        '<link id="thermite-theme-css" rel="stylesheet" href="/v1/plugins/theme-m2/theme.css" data-theme-plugin="theme-m2" />',
      ),
    );
    assert.ok(html2.includes('"surface":"crisp"'));
    assert.ok(html2.includes('"plugin":"theme-m2"'));
    assert.ok(html2.includes("r.dataset.uiStyle=b.surface"));
    assert.ok(html2.includes("r.dataset.theme=b.plugin"));

    // 4. XSS safety: hostile </script> strings are JSON-escaped with \u003c
    const xssPage = renderAppPage(distDir, {
      name: '</script><script>alert("xss")</script>',
      cssEntry: "/v1/plugins/x/theme.css",
      surface: "cozy",
    });
    const xssHtml = String(xssPage.body);
    assert.equal(
      xssHtml.includes('</script><script>alert("xss")'),
      false,
      "Inline boot theme JSON must escape < against </script> breakout",
    );
    assert.ok(xssHtml.includes("\\u003c/script\\u003e"));
  } finally {
    await ctl.close();
    await sql.end();
    await rm(tmpDir, { recursive: true, force: true });
    invalidatePortalAssetCache();
  }
});

test("M2 RunLiveBuffer: 10,000 deltas <= 50 ms (target <= 15 ms), exact byte accounting, headroom trim & getSnapshotSince", () => {
  const buf = new RunLiveBuffer();
  const runId = "run_perf_10k";
  const subj = runLiveSubject(runId, "harness");
  const tokens = ["kernel_tile_1 ", 'quote="ok"\n', "unicode_✓_🚀 ", "loop\\unroll "];

  // Warm JIT briefly on a separate run
  for (let i = 0; i < 200; i += 1) {
    buf.append("run_warmup", {
      subject: runLiveSubject("run_warmup", "harness"),
      data: { type: "text_delta", delta: "warmup token! ", sessionId: "s-warm", liveSeq: i + 1 },
      at: 1000 + i,
    });
  }
  buf.clear("run_warmup");

  const t0 = performance.now();
  for (let i = 0; i < 10_000; i += 1) {
    buf.append(runId, {
      subject: subj,
      data: {
        type: "text_delta",
        delta: tokens[i % tokens.length] as string,
        sessionId: "s-10k",
        role: "worker",
        laneId: "lane-1",
        liveSeq: i + 1,
      },
      at: 10_000 + i,
    });
  }
  const elapsedMs = performance.now() - t0;
  const snap = buf.getSnapshot(runId);

  assert.equal(snap.entries.length, 1);
  assert.equal(snap.truncated, false);
  const exactBytes = Buffer.byteLength(JSON.stringify(snap.entries[0]), "utf8");
  assert.equal(
    snap.bytes,
    exactBytes,
    `Tracked bytes (${snap.bytes}) must match exact JSON UTF-8 bytes (${exactBytes}) even across liveSeq digit growth & escapes`,
  );
  assert.ok(
    elapsedMs <= 50,
    `RunLiveBuffer.append() 10,000 deltas took ${elapsedMs.toFixed(2)}ms (must be <= 50ms, target <= 15ms)`,
  );

  // Split UTF-16 surrogate pair boundary stays exact
  const surBuf = new RunLiveBuffer();
  const rocket = "🚀";
  surBuf.append("run_sur", {
    subject: runLiveSubject("run_sur", "harness"),
    data: { type: "text_delta", delta: rocket[0], sessionId: "s-sur" },
    at: 1,
  });
  surBuf.append("run_sur", {
    subject: runLiveSubject("run_sur", "harness"),
    data: { type: "text_delta", delta: rocket[1], sessionId: "s-sur" },
    at: 2,
  });
  const surSnap = surBuf.getSnapshot("run_sur");
  assert.equal(surSnap.bytes, Buffer.byteLength(JSON.stringify(surSnap.entries[0]), "utf8"));

  // Headroom trim past 256 KiB stays fast and keeps exact byte accounting
  const bigBuf = new RunLiveBuffer({ maxBytesPerRun: 32 * 1024 });
  const bigSubj = runLiveSubject("run_over", "harness");
  const tBig0 = performance.now();
  for (let i = 0; i < 6_000; i += 1) {
    bigBuf.append("run_over", {
      subject: bigSubj,
      data: { type: "text_delta", delta: `tok_${i}_abcdefgh `, sessionId: "s-over", liveSeq: i },
      at: 20_000 + i,
    });
  }
  const bigElapsed = performance.now() - tBig0;
  const bigSnap = bigBuf.getSnapshot("run_over");
  assert.equal(bigSnap.truncated, true);
  assert.ok(bigSnap.bytes <= 32 * 1024);
  assert.equal(bigSnap.bytes, Buffer.byteLength(JSON.stringify(bigSnap.entries[0]), "utf8"));
  assert.ok(bigElapsed <= 50, `Headroom-trimmed 6k burst took ${bigElapsed.toFixed(2)}ms`);

  // getSnapshotSince incremental slice + eviction truncation flag
  const incBuf = new RunLiveBuffer({ maxTurnsPerRun: 3, maxBytesPerRun: 64 * 1024 });
  const incSubj = runLiveSubject("run_inc", "harness");
  const seqs: number[] = [];
  for (let t = 1; t <= 3; t += 1) {
    const e = incBuf.append("run_inc", {
      subject: incSubj,
      data: { type: "text_delta", delta: `turn-${t}`, sessionId: `s-${t}`, laneId: "lane-1" },
      at: t * 10,
    });
    seqs.push(e.seq);
    incBuf.append("run_inc", {
      subject: incSubj,
      data: { type: "turn_end", stopReason: "end_turn", sessionId: `s-${t}`, laneId: "lane-1" },
      at: t * 10 + 1,
    });
  }
  const since1 = incBuf.getSnapshotSince("run_inc", seqs[0] as number);
  assert.equal(since1.truncated, false);
  assert.ok(since1.entries.every((e) => e.seq > (seqs[0] as number)));
  assert.equal(
    since1.bytes,
    since1.entries.reduce((acc, e) => acc + Buffer.byteLength(JSON.stringify(e), "utf8"), 0),
  );

  // Evict turn 1 by adding turn 4 -> sinceSeq before evicted turn_end reports truncated=true
  incBuf.append("run_inc", {
    subject: incSubj,
    data: { type: "text_delta", delta: "turn-4", sessionId: "s-4", laneId: "lane-1" },
    at: 40,
  });
  const afterEvictOld = incBuf.getSnapshotSince("run_inc", seqs[0] as number);
  assert.equal(
    afterEvictOld.truncated,
    true,
    "Must flag truncated when entries > sinceSeq were evicted",
  );
  const afterEvictRecent = incBuf.getSnapshotSince("run_inc", seqs[2] as number);
  assert.equal(
    afterEvictRecent.truncated,
    false,
    "Must stay untruncated when sinceSeq is past evicted entries",
  );
});

test("M2 RunLiveHub: 1 NATS sub across 5 concurrent SSE clients, id/Last-Event-ID/?sinceSeq= replay, and backpressure caps", async () => {
  const sql = await createTestPgSql();
  const baseBus = createTestBus();
  let activeLiveSubs = 0;
  let totalSubscribeCalls = 0;
  const bus: typeof baseBus = {
    ...baseBus,
    async subscribeLive(pat, h) {
      activeLiveSubs += 1;
      totalSubscribeCalls += 1;
      const sub = await baseBus.subscribeLive(pat, h);
      return {
        unsubscribe() {
          activeLiveSubs -= 1;
          sub.unsubscribe();
        },
      };
    },
  };
  const liveBuffer = new RunLiveBuffer();
  const ctl = await createControlServer({
    sql,
    bus,
    liveBuffer,
    port: 0,
    noAuthLoopback: true,
  });
  const baselineSubs = activeLiveSubs;
  const baselineCalls = totalSubscribeCalls;

  try {
    const runId = "run_hub_5";
    const subj = runLiveSubject(runId, "harness");

    // Seed 3 entries in liveBuffer before connecting
    const s1 = liveBuffer.recordSubject(subj, { type: "control.started", mode: "hill_climb" }, 100);
    const s2 = liveBuffer.recordSubject(
      subj,
      { type: "text_delta", delta: "alpha", sessionId: "sess-1" },
      101,
    );
    const s3 = liveBuffer.recordSubject(
      subj,
      { type: "turn_end", stopReason: "end_turn", sessionId: "sess-1" },
      102,
    );
    assert.ok(s1 !== undefined && s2 !== undefined && s3 !== undefined && s1 < s2 && s2 < s3);

    // 1. Connect 5 concurrent SSE clients to the same run -> strictly 1 NATS subscribeLive call!
    const clients = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const ac = new AbortController();
        const res = await fetch(`${ctl.url}/v1/runs/${runId}/live`, { signal: ac.signal });
        assert.equal(res.status, 200);
        const reader = res.body?.getReader();
        assert.ok(reader);
        return { ac, reader, buf: "", dec: new TextDecoder() };
      }),
    );
    const readUntil = async (c: (typeof clients)[number], needle: string) => {
      while (!c.buf.includes(needle)) {
        const next = await c.reader.read();
        if (next.done) break;
        c.buf += c.dec.decode(next.value, { stream: true });
      }
    };
    await Promise.all(clients.map((c) => readUntil(c, "event: snapshot\n")));
    assert.equal(activeLiveSubs, baselineSubs + 1, "5 clients must share 1 NATS subscription");
    assert.equal(totalSubscribeCalls, baselineCalls + 1, "subscribeLive must be invoked once");

    // Broadcast 1 live event with liveSeq -> all 5 clients receive id: <seq> + event: live
    const s4 = liveBuffer.recordSubject(
      subj,
      { type: "text_delta", delta: "broadcast-5x", sessionId: "sess-2" },
      103,
    );
    assert.ok(s4 !== undefined);
    await bus.publishLive(subj, {
      type: "text_delta",
      delta: "broadcast-5x",
      sessionId: "sess-2",
      liveSeq: s4,
    });
    await Promise.all(clients.map((c) => readUntil(c, "broadcast-5x")));
    for (const c of clients) {
      assert.ok(c.buf.includes(`id: ${s4}\nevent: live\n`), "Live frame must carry SSE id: <seq>");
    }

    // Disconnect 4 clients -> NATS sub stays active; disconnect 5th -> tears down cleanly!
    for (let i = 0; i < 4; i += 1) {
      clients[i]?.ac.abort();
      await clients[i]?.reader.cancel().catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeLiveSubs, baselineSubs + 1, "Sub must stay alive while 1 client remains");

    clients[4]?.ac.abort();
    await clients[4]?.reader.cancel().catch(() => undefined);
    for (let i = 0; i < 40 && activeLiveSubs > baselineSubs; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(activeLiveSubs, baselineSubs, "Sub must tear down when subscriber count hits 0");

    // 2. Last-Event-ID header and ?sinceSeq= query param return incremental snapshot only
    const incSpecs: readonly { path: string; headers: Record<string, string> }[] = [
      { path: `/v1/runs/${runId}/live`, headers: { "last-event-id": String(s2) } },
      { path: `/v1/runs/${runId}/live?sinceSeq=${s2}`, headers: {} },
    ];
    for (const reqSpec of incSpecs) {
      const ac = new AbortController();
      const res = await fetch(`${ctl.url}${reqSpec.path}`, {
        headers: reqSpec.headers,
        signal: ac.signal,
      });
      const reader = res.body?.getReader();
      assert.ok(reader);
      const dec = new TextDecoder();
      let buf = "";
      while (
        !buf.includes("event: snapshot\n") ||
        !buf.includes("\n\n", buf.indexOf("event: snapshot\n"))
      ) {
        const next = await reader.read();
        if (next.done) break;
        buf += dec.decode(next.value, { stream: true });
      }
      ac.abort();
      await reader.cancel().catch(() => undefined);
      const snapBlock = buf.split("\n\n").find((b) => b.includes("event: snapshot"));
      assert.ok(snapBlock);
      const dataLine = snapBlock.split("\n").find((l) => l.startsWith("data:"));
      assert.ok(dataLine);
      const snap = JSON.parse(dataLine.slice(5).trim()) as RunLiveSnapshot;
      assert.ok(snap.entries.length >= 2);
      assert.ok(
        snap.entries.every((e) => e.seq > s2),
        `Expected all incremental entries > ${s2}, got ${snap.entries.map((e) => e.seq).join(",")}`,
      );
      assert.equal(
        snap.entries.some((e) => e.seq <= s2),
        false,
      );
    }

    // 3. Backpressure unit verification on createRestHandler:
    //    > 256 KiB drops noisy delta frames & emits 1 resync on drain; > 1 MiB closes cleanly.
    const bpBus = createTestBus();
    const bpHandler = createRestHandler({
      door: ctl.door,
      sql,
      bus: bpBus,
      liveBuffer,
      natsUrl: "nats://127.0.0.1:4222",
      wsFallbackUrl: "ws://127.0.0.1:8800/nats",
      noAuthLoopback: true,
    });
    const fakeReq = Object.assign(new EventEmitter(), {
      method: "GET",
      url: `/v1/runs/${runId}/live`,
      headers: {},
      socket: { remoteAddress: "127.0.0.1" },
    }) as unknown as IncomingMessage;
    const written: string[] = [];
    let mockWritableLength = 0;
    let mockDestroyed = false;
    const fakeResEe = new EventEmitter();
    Object.assign(fakeResEe, {
      headersSent: false,
      writableEnded: false,
      writeHead() {
        (this as { headersSent: boolean }).headersSent = true;
        return this;
      },
      flushHeaders() {},
      write(chunk: string | Buffer) {
        written.push(String(chunk));
        return mockWritableLength <= SSE_BACKPRESSURE_DROP_BYTES;
      },
      end() {
        (this as { writableEnded: boolean }).writableEnded = true;
      },
      destroy() {
        mockDestroyed = true;
        fakeResEe.emit("close");
      },
    });
    Object.defineProperties(fakeResEe, {
      destroyed: { get: () => mockDestroyed },
      writableLength: { get: () => mockWritableLength },
    });
    const fakeRes = fakeResEe as unknown as ServerResponse;

    await bpHandler(fakeReq, fakeRes);
    const baselineWritten = written.length;

    // Exceed 256 KiB -> noisy text_delta frames dropped (0 writes), 1 single resync emitted on drain
    mockWritableLength = SSE_BACKPRESSURE_DROP_BYTES + 1024;
    await bpBus.publishLive(subj, {
      type: "text_delta",
      delta: "drop-1",
      sessionId: "bp-1",
      liveSeq: 9001,
    });
    await bpBus.publishLive(subj, {
      type: "text_delta",
      delta: "drop-2",
      sessionId: "bp-1",
      liveSeq: 9002,
    });
    assert.equal(written.length, baselineWritten, "Noisy deltas above 256 KiB must be dropped");

    mockWritableLength = 0;
    fakeRes.emit("drain");
    const resyncFrames = written.filter((w) => w.includes("event: resync\n"));
    assert.equal(resyncFrames.length, 1, "Exactly one resync event must fire upon drain");
    assert.ok(resyncFrames[0]?.includes('"dropped":2'));

    // Exceed 1 MiB -> closes cleanly
    mockWritableLength = SSE_BACKPRESSURE_CLOSE_BYTES + 1024;
    await bpBus.publishLive(subj, { type: "turn_end", sessionId: "bp-1", liveSeq: 9003 });
    assert.equal(mockDestroyed, true, "Stream exceeding 1 MiB backpressure must close cleanly");

    // 4. Real paused TCP client gets closed cleanly when > 1 MiB builds up (no hang / sub leak)
    const hub = createRunLiveHub(baseBus);
    assert.equal(hub.activeRunCount(), 0);
    const sock = netConnect(ctl.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", resolve);
      sock.once("error", reject);
    });
    sock.pause();
    sock.write(`GET /v1/runs/run_slow_tcp/live HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    for (let i = 0; i < 40 && activeLiveSubs === baselineSubs; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(activeLiveSubs, baselineSubs + 1);
    const bigPayload = "Z".repeat(64 * 1024);
    for (let i = 0; i < 80 && activeLiveSubs > baselineSubs; i += 1) {
      await bus.publishLive(runLiveSubject("run_slow_tcp", "harness"), {
        type: "turn_end",
        summary: bigPayload,
        liveSeq: i + 1,
      });
      await new Promise((r) => setTimeout(r, 5));
    }
    sock.destroy();
    for (let i = 0; i < 40 && activeLiveSubs > baselineSubs; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(activeLiveSubs, baselineSubs, "Slow/closed TCP client must release hub sub");
    // 5. streamLogsLive backpressure (> 256 KiB drops log frames + emits resync on drain; > 1 MiB closes & unsubscribes)
    let logSubActive = 0;
    const domainLogHold: { push: ((entry: Record<string, unknown>) => void) | null } = {
      push: null,
    };
    const logBpHandler = createRestHandler({
      door: ctl.door,
      sql,
      natsUrl: "nats://127.0.0.1:4222",
      wsFallbackUrl: "ws://127.0.0.1:8800/nats",
      noAuthLoopback: true,
      subscribeLiveDomainEvents: (listener) => {
        logSubActive += 1;
        domainLogHold.push = listener as unknown as (entry: Record<string, unknown>) => void;
        return () => {
          logSubActive -= 1;
          domainLogHold.push = null;
        };
      },
    });
    const logReq = Object.assign(new EventEmitter(), {
      method: "GET",
      url: "/v1/logs/live",
      headers: {},
      socket: { remoteAddress: "127.0.0.1" },
    }) as unknown as IncomingMessage;
    const logWritten: string[] = [];
    let logBufLen = 0;
    let logDestroyed = false;
    const logResEe = new EventEmitter();
    Object.assign(logResEe, {
      headersSent: false,
      writableEnded: false,
      writeHead() {
        (this as { headersSent: boolean }).headersSent = true;
        return this;
      },
      flushHeaders() {},
      write(chunk: string | Buffer) {
        logWritten.push(String(chunk));
        return logBufLen <= SSE_BACKPRESSURE_DROP_BYTES;
      },
      end() {
        (this as { writableEnded: boolean }).writableEnded = true;
      },
      destroy() {
        logDestroyed = true;
        logResEe.emit("close");
      },
    });
    Object.defineProperties(logResEe, {
      destroyed: { get: () => logDestroyed },
      writableLength: { get: () => logBufLen },
    });
    const logRes = logResEe as unknown as ServerResponse;

    await logBpHandler(logReq, logRes);
    assert.equal(logSubActive, 1);
    const logBaseline = logWritten.length;
    const sampleLog = {
      id: "ev:1",
      at: "2026-12-29T00:00:00.000Z",
      atMs: 1_767_000_000_000,
      source: "domain_event",
      stream: "domain",
      level: "info",
      runId,
      campaignId: null,
      attemptId: null,
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: null,
      modelId: null,
      providerId: null,
      outcome: null,
      message: "backpressure test log",
    };

    logBufLen = SSE_BACKPRESSURE_DROP_BYTES + 512;
    domainLogHold.push?.(sampleLog);
    domainLogHold.push?.({ ...sampleLog, id: "ev:2" });
    assert.equal(logWritten.length, logBaseline, "Log SSE must drop frames above 256 KiB");

    logBufLen = 0;
    logRes.emit("drain");
    const logResyncs = logWritten.filter((w) => w.includes("event: resync\n"));
    assert.equal(logResyncs.length, 1);
    assert.ok(logResyncs[0]?.includes('"dropped":2'));
    assert.ok(logResyncs[0]?.includes('"stream":"logs"'));

    logBufLen = SSE_BACKPRESSURE_CLOSE_BYTES + 512;
    domainLogHold.push?.({ ...sampleLog, id: "ev:3" });
    assert.equal(logDestroyed, true, "Log SSE exceeding 1 MiB must close cleanly");
    assert.equal(logSubActive, 0, "Log SSE close must release subscriptions");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("M2 loader: mountPluginUiAssetRoute serves SHA-256 hashed immutable cached br/gzip + 304 with 0 per-request disk I/O", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "thermite-m2-uiasset-"));
  const jsFile = join(tmpDir, "client.mjs");
  const jsSource = `export function register(ctx) {\n${"  ctx.noop('cached-plugin-ui-asset');\n".repeat(120)}}\n`;
  await writeFile(jsFile, jsSource, "utf8");

  const sql = await createTestPgSql();
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });

  let mountedHash = "";
  await pluginHost.load({
    manifest: {
      name: "demo-ui-asset",
      version: "1.0.0",
      description: "UI asset cache test plugin",
      license: "Apache-2.0",
      extensions: {
        "com.usethermite": { minThermite: "1.0.0", uiEntry: "/v1/plugins/demo-ui-asset/ui.js" },
      },
    },
    async setup(t) {
      const meta = await mountPluginUiAssetRoute(t, {
        pluginName: "demo-ui-asset",
        filePath: jsFile,
      });
      mountedHash = meta.hash;
    },
  });

  // Delete source file from disk to prove 0 per-request readFileSync/disk I/O
  await unlink(jsFile);

  const ctl = await createControlServer({ sql, pluginHost, port: 0, noAuthLoopback: true });
  try {
    assert.match(mountedHash, /^[0-9a-f]{12}$/);
    assert.equal(getPluginUiAssetHash("demo-ui-asset"), mountedHash);
    assert.equal(getPluginUiAssetHash("demo-ui-asset", pluginHost), mountedHash);
    assert.equal(
      getLoadedPluginUiEntry(pluginHost, "demo-ui-asset"),
      `/v1/plugins/demo-ui-asset/ui.js?v=${mountedHash}`,
    );

    // 1. Versioned (?v=<hash>) -> immutable + pre-compressed br + Vary + ETag
    const verBr = await rawHttpRequest(
      ctl.port,
      `/v1/plugins/demo-ui-asset/ui.js?v=${mountedHash}`,
      {
        headers: { "accept-encoding": "gzip, br" },
      },
    );
    assert.equal(verBr.status, 200);
    assert.equal(verBr.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(verBr.headers["content-encoding"], "br");
    assert.equal(verBr.headers.etag, `"${mountedHash}"`);
    assert.match(String(verBr.headers.vary ?? ""), /Accept-Encoding/i);
    assert.equal(Number(verBr.headers["content-length"]), verBr.body.byteLength);
    assert.equal(brotliDecompressSync(verBr.body).toString("utf8"), jsSource);

    // 2. Versioned with gzip -> pre-compressed gzip
    const verGz = await rawHttpRequest(
      ctl.port,
      `/v1/plugins/demo-ui-asset/ui.js?v=${mountedHash}`,
      {
        headers: { "accept-encoding": "gzip" },
      },
    );
    assert.equal(verGz.status, 200);
    assert.equal(verGz.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(verGz.body).toString("utf8"), jsSource);

    // 3. Unversioned or stale ?v -> no-cache + ETag + 304 on If-None-Match
    const unVer = await rawHttpRequest(ctl.port, "/v1/plugins/demo-ui-asset/ui.js");
    assert.equal(unVer.status, 200);
    assert.equal(unVer.headers["cache-control"], "no-cache");
    assert.equal(unVer.headers["content-encoding"], undefined);
    assert.equal(unVer.body.toString("utf8"), jsSource);

    const res304 = await rawHttpRequest(ctl.port, "/v1/plugins/demo-ui-asset/ui.js", {
      headers: { "if-none-match": `"${mountedHash}"`, "accept-encoding": "br" },
    });
    assert.equal(res304.status, 304);
    assert.equal(res304.headers["cache-control"], "no-cache");
    assert.equal(res304.headers.etag, `"${mountedHash}"`);
    assert.equal(res304.headers["content-encoding"], undefined);
    assert.equal(res304.body.byteLength, 0);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("M2 ControlBus coalescer: coalesces deltas & job stdout per key, flushes on boundaries/close with strict ordering", async () => {
  const published: Array<{ subject: string; payload: unknown }> = [];
  const coalescer = createLivePublishCoalescer(
    async (subject, payload) => {
      published.push({ subject, payload });
    },
    { coalesceMs: 35 },
  );

  const hSubj = runLiveSubject("run_coal", "harness");
  const jSubj = runLiveSubject("run_coal", "job");

  // 1. Burst 20 deltas across 2 parallel sessions -> coalesces to 2 messages!
  for (let i = 0; i < 20; i += 1) {
    await coalescer.publish(hSubj, {
      type: "text_delta",
      delta: `A${i} `,
      sessionId: "s1",
      liveSeq: i * 2 + 1,
    });
    await coalescer.publish(hSubj, {
      type: "text_delta",
      delta: `B${i} `,
      sessionId: "s2",
      liveSeq: i * 2 + 2,
    });
  }
  assert.equal(published.length, 0, "Deltas should buffer within 35 ms window");
  assert.equal(coalescer.pendingCount(), 2);

  // 2. Non-delta turn_end on s1 flushes s1 immediately BEFORE turn_end (leaving s2 buffered!)
  await coalescer.publish(hSubj, {
    type: "turn_end",
    stopReason: "end_turn",
    sessionId: "s1",
    liveSeq: 100,
  });
  assert.equal(published.length, 2);
  assert.equal((published[0]?.payload as { type?: string } | undefined)?.type, "text_delta");
  assert.equal((published[0]?.payload as { sessionId?: string } | undefined)?.sessionId, "s1");
  assert.equal(
    (published[0]?.payload as { delta?: string } | undefined)?.delta,
    Array.from({ length: 20 }, (_, i) => `A${i} `).join(""),
  );
  assert.equal((published[1]?.payload as { type?: string } | undefined)?.type, "turn_end");
  assert.equal(coalescer.pendingCount(), 1, "s2 must stay coalesced independently of s1");

  // 3. Noisy .live.job stdout chunks coalesce per (jobId, stream)
  for (let i = 0; i < 10; i += 1) {
    await coalescer.publish(jSubj, {
      jobId: "j-1",
      stream: "stdout",
      data: `line-${i}\n`,
    });
  }
  assert.equal(coalescer.pendingCount(), 2);

  // 4. Timer expiry flushes remaining pending deltas automatically within ~80 ms
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(coalescer.pendingCount(), 0);
  assert.equal(
    published.length,
    4,
    "40 deltas + 10 job chunks + 1 turn_end -> 4 JetStream publishes",
  );
  const s2Msg = published.find(
    (p) => p.subject === hSubj && (p.payload as { sessionId?: string }).sessionId === "s2",
  );
  assert.equal(
    (s2Msg?.payload as { delta?: string } | undefined)?.delta,
    Array.from({ length: 20 }, (_, i) => `B${i} `).join(""),
  );
  const jobMsg = published.find((p) => p.subject === jSubj);
  assert.equal(
    (jobMsg?.payload as { data?: string } | undefined)?.data,
    Array.from({ length: 10 }, (_, i) => `line-${i}\n`).join(""),
  );

  // 5. close() flushes remaining buffered deltas cleanly and leaves 0 pending timers
  await coalescer.publish(hSubj, {
    type: "reasoning_delta",
    delta: "final-thought",
    sessionId: "s3",
  });
  assert.equal(coalescer.pendingCount(), 1);
  await coalescer.close();
  assert.equal(coalescer.pendingCount(), 0);
  assert.equal(published.length, 5);
  assert.equal((published[4]?.payload as { delta?: string } | undefined)?.delta, "final-thought");
});

test("M2 portal favicon: cached pre-compressed SVG + ETag/304", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "thermite-m2-fav-"));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">${"<rect width='10' height='10'/>".repeat(80)}</svg>`;
  await writeFile(join(tmpDir, "favicon.svg"), svg, "utf8");
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: true,
    portalDistDir: tmpDir,
  });
  try {
    const r1 = await rawHttpRequest(ctl.port, "/favicon.svg", {
      headers: { "accept-encoding": "br" },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers["content-encoding"], "br");
    assert.equal(r1.headers["content-type"], "image/svg+xml");
    assert.ok(r1.headers.etag);
    assert.equal(brotliDecompressSync(r1.body).toString("utf8"), svg);

    const r304 = await rawHttpRequest(ctl.port, "/favicon.svg", {
      headers: { "if-none-match": String(r1.headers.etag) },
    });
    assert.equal(r304.status, 304);
    assert.equal(r304.body.byteLength, 0);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(tmpDir, { recursive: true, force: true });
    invalidatePortalAssetCache();
  }
});
