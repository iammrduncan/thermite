import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createGrantFromProfile } from "@thermite/core/policy";
import { DEFAULT_SYSTEM_REGISTRIES, type TemplatesRegistryV1 } from "@thermite/core/registries";
import {
  assertSafePublicHttpsUrl,
  createControlServer,
  fetchSafePublicHttps,
  MATMUL_CPU_SAMPLE_YAML,
  parseCampaignYaml,
} from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const ip4 = (a: number, b: number, c: number, d: number) => `${a}.${b}.${c}.${d}`;
const PUBLIC_IP = ip4(93, 184, 216, 34);
const RFC1918_10 = ip4(10, 0, 0, 5);
const RFC1918_172 = ip4(172, 16, 4, 2);
const RFC1918_192 = ip4(192, 168, 1, 20);
const CGNAT_IP = ip4(100, 64, 1, 10);
const IMDS_IP = ip4(169, 254, 169, 254);
const BENCH_IP = ip4(198, 18, 0, 1);
const DOC_IP = ip4(203, 0, 113, 10);
const MULTICAST_IP = ip4(224, 0, 0, 1);

const sha256Hex = (text: string) =>
  createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function mcpRpc(
  url: string,
  method: string,
  params: unknown,
  headers: Record<string, string>,
) {
  return postJson(`${url}/mcp`, { jsonrpc: "2.0", id: 1, method, params }, headers);
}

async function bootstrapOwner(baseUrl: string) {
  const boot = await postJson(`${baseUrl}/v1/auth/bootstrap`, {
    username: "owner",
    password: "super-strong-templates-password",
  });
  assert.equal(boot.status, 201);
  const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const client = createThermiteClient({ baseUrl, headers: { cookie } });
  return { cookie, client };
}

test("templates.{list,get}: REST/MCP/ThermiteClient parity, offlineMode & disabled 0-fetch bundled fallback, filtering, strict YAML, and samples.matmul_cpu preserved", async () => {
  const sql = await createTestPgSql();
  let fetchCalls = 0;
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    registryFetch: async () => {
      fetchCalls += 1;
      throw new Error("Outbound fetch must not execute when offline or disabled");
    },
  });

  try {
    const { cookie, client: ownerClient } = await bootstrapOwner(ctl.url);

    // Enable offlineMode first -> 0 outbound fetches
    await ownerClient.call("settings.update", {
      patch: { registries: { offlineMode: true } },
    });

    const viewerTok = await ownerClient.call("tokens.create", {
      label: "scoped-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: ["run_only_one"] },
    });
    const opTok = await ownerClient.call("tokens.create", {
      label: "op-templates",
      principalKind: "operator_token",
      profile: "operator",
    });

    // 1. Unauthenticated -> 401; internal run_worker/run_advisor -> 403
    assert.equal((await fetch(`${ctl.url}/v1/templates`)).status, 401);
    assert.equal((await fetch(`${ctl.url}/v1/templates/matmul-cpu`)).status, 401);
    for (const internalRole of ["run_worker", "run_advisor"] as const) {
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/templates`, {
            headers: { cookie, "x-thermite-internal-role": internalRole },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/templates/matmul-cpu`, {
            headers: { cookie, "x-thermite-internal-role": internalRole },
          })
        ).status,
        403,
      );
    }

    // 2. REST GET /v1/templates with scoped viewer token returns all 7 bundled templates + no-store
    const restListRes = await fetch(`${ctl.url}/v1/templates`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(restListRes.status, 200);
    assert.equal(restListRes.headers.get("cache-control"), "no-store");
    const restList = (await restListRes.json()) as {
      templates: Array<{ id: string; mode: string; categories: string[]; device?: string }>;
      categories: string[];
      source: string;
      offlineMode: boolean;
      stale?: boolean;
    };
    assert.equal(restList.source, "bundled");
    assert.equal(restList.offlineMode, true);
    assert.equal(restList.stale, undefined);
    assert.equal(restList.templates.length, 8);
    assert.deepEqual(restList.categories, [
      "compilers",
      "cpu-systems",
      "gpu-kernels",
      "ml-research",
    ]);

    const byId = new Map(restList.templates.map((t) => [t.id, t]));
    assert.equal(byId.get("matmul-cpu")?.device, "cpu");
    assert.equal(byId.get("postgres-query-opt")?.device, "cpu");
    assert.equal(byId.get("cuda-fp8-gemm")?.device, "cuda");
    assert.equal(byId.get("triton-flash-attn")?.device, "cuda");
    assert.equal(byId.get("llvm-pass-goal")?.device, "cpu");
    assert.equal(byId.get("rust-json-parser")?.device, "cpu");
    assert.equal(byId.get("kv-cache-survey")?.device, undefined);
    assert.equal(byId.get("rag-eval-synthesis")?.device, undefined);

    // 3. Filters: category, mode, q (while preserving full categories list)
    const gpuOnly = await ownerClient.call("templates.list", { category: "gpu-kernels" });
    assert.deepEqual(
      gpuOnly.templates.map((t) => t.id),
      ["cuda-fp8-gemm", "triton-flash-attn"],
    );
    assert.equal(gpuOnly.categories.length, 4);

    const researchOnly = await ownerClient.call("templates.list", { mode: "research" });
    assert.deepEqual(
      researchOnly.templates.map((t) => t.id),
      ["kv-cache-survey", "rag-eval-synthesis"],
    );

    const searchRes = await ownerClient.call("templates.list", { q: "cuda fp8" });
    assert.deepEqual(
      searchRes.templates.map((t) => t.id),
      ["cuda-fp8-gemm"],
    );

    // 4. Fetch every single one of the 8 bundled templates via templates.get & verify SHA-256 + strict YAML
    for (const tpl of restList.templates) {
      const detail = await ownerClient.call("templates.get", { templateId: tpl.id });
      assert.equal(detail.id, tpl.id);
      assert.equal(detail.source, "bundled");
      assert.equal(detail.offlineMode, true);
      assert.equal(detail.stale, undefined);
      assert.equal(detail.sha256, sha256Hex(detail.yaml));
      const parsed = parseCampaignYaml(detail.yaml, { strict: true });
      assert.equal(parsed.valid, true, `${tpl.id}: ${parsed.errors.join("; ")}`);
      assert.deepEqual(parsed.errors, []);
      assert.equal(parsed.mode, tpl.mode);
    }

    // 5. MCP parity: tools/list includes templates_list & templates_get; tools/call returns verified YAML
    const mcpListTools = await mcpRpc(
      ctl.url,
      "tools/list",
      {},
      { authorization: `Bearer ${viewerTok.token}` },
    );
    assert.equal(mcpListTools.status, 200);
    const toolNames = new Set(
      ((mcpListTools.body.result as { tools: Array<{ name: string }> }).tools ?? []).map(
        (t) => t.name,
      ),
    );
    assert.ok(toolNames.has("templates_list"));
    assert.ok(toolNames.has("templates_get"));

    const mcpGet = await mcpRpc(
      ctl.url,
      "tools/call",
      { name: "templates_get", arguments: { templateId: "matmul-cpu" } },
      { authorization: `Bearer ${opTok.token}` },
    );
    assert.equal(mcpGet.status, 200);
    const mcpResult = mcpGet.body.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(mcpResult.isError, undefined);
    const mcpPayload = JSON.parse(mcpResult.content[0]?.text ?? "{}") as {
      id: string;
      yaml: string;
      source: string;
      offlineMode: boolean;
    };
    assert.equal(mcpPayload.id, "matmul-cpu");
    assert.equal(mcpPayload.source, "bundled");
    assert.equal(mcpPayload.offlineMode, true);
    assert.match(mcpPayload.yaml, /mode:\s*hill_climb/);

    // 6. Invalid templateId & unknown templateId
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "../etc/passwd" }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "UPPER_CASE" }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "does-not-exist" }),
      (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
    );

    // 7. templates.enabled === false (with offlineMode: false) also makes 0 outbound fetches
    await ownerClient.call("settings.update", {
      patch: { registries: { offlineMode: false, templates: { enabled: false } } },
    });
    const disabledList = await ownerClient.call("templates.list", {});
    assert.equal(disabledList.source, "bundled");
    assert.equal(disabledList.offlineMode, true);
    assert.equal(disabledList.templates.length, 8);
    const disabledGet = await ownerClient.call("templates.get", { templateId: "llvm-pass-goal" });
    assert.equal(disabledGet.source, "bundled");
    assert.equal(disabledGet.offlineMode, true);
    assert.equal(disabledGet.device, "cpu");

    // 8. samples.matmul_cpu remains preserved
    const sample = await ownerClient.call("samples.matmul_cpu", {});
    assert.equal(sample.name, "matmul-cpu");
    assert.equal(sample.yaml, MATMUL_CPU_SAMPLE_YAML);

    assert.equal(fetchCalls, 0, "Offline or disabled templates registry must make 0 fetches");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("templates.{list,get}: online remote fetch, TTL cache, refresh revalidation, settings.update clearCache(), and allowLoopbackGit decoupling", async () => {
  const yamlV1 = [
    "name: remote-v1",
    "mode: hill_climb",
    "device: cuda",
    "editable_paths: [kernel.cu]",
    "run: ./bench --json",
    "score:",
    "  metric: latency_ms",
    "  direction: min",
    "",
  ].join("\n");
  const yamlV2 = [
    "name: remote-v2",
    "mode: goal",
    "device: cpu",
    "editable_paths: [src/**]",
    "goals:",
    "  - id: g_test",
    "    run: cargo test",
    "",
  ].join("\n");

  const hits = { s1Reg: 0, s1Yaml: 0, s2Reg: 0, s2Yaml: 0 };
  let s1Base = "";
  let s2Base = "";

  const srv1 = createServer((req, res) => {
    if (req.url === "/examples/registry.json") {
      hits.s1Reg += 1;
      const etag = '"tpl-s1-v1"';
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      const manifest: TemplatesRegistryV1 = {
        schemaVersion: 1,
        generatedAt: "2026-12-08T00:00:00Z",
        templates: [
          {
            id: "remote-v1",
            name: "Remote V1 Kernel",
            mode: "hill_climb",
            categories: ["gpu-kernels"],
            tags: ["cuda", "fp16"],
            summary: "Served from remote server 1.",
            yamlUrl: `${s1Base}/examples/gpu-kernels/remote-v1/thermite.yaml`,
            sha256: sha256Hex(yamlV1),
          },
        ],
      };
      res.writeHead(200, { "content-type": "application/json", etag });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === "/examples/gpu-kernels/remote-v1/thermite.yaml") {
      hits.s1Yaml += 1;
      res.writeHead(200, { "content-type": "text/yaml; charset=utf-8" });
      res.end(yamlV1);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const srv2 = createServer((req, res) => {
    if (req.url === "/examples/registry.json") {
      hits.s2Reg += 1;
      const manifest: TemplatesRegistryV1 = {
        schemaVersion: 1,
        generatedAt: "2026-12-08T01:00:00Z",
        templates: [
          {
            id: "remote-v2",
            name: "Remote V2 Goal",
            mode: "goal",
            categories: ["cpu-systems"],
            tags: ["rust", "cpu"],
            summary: "Served from remote server 2.",
            yamlUrl: `${s2Base}/examples/cpu-systems/remote-v2/thermite.yaml`,
            sha256: sha256Hex(yamlV2),
          },
        ],
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === "/examples/cpu-systems/remote-v2/thermite.yaml") {
      hits.s2Yaml += 1;
      res.writeHead(200, { "content-type": "text/yaml; charset=utf-8" });
      res.end(yamlV2);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((r) => srv1.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => srv2.listen(0, "127.0.0.1", r));
  s1Base = `http://127.0.0.1:${(srv1.address() as AddressInfo).port}`;
  s2Base = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;

  const sqlDecoupled = await createTestPgSql();
  const ctlDecoupled = await createControlServer({
    sql: sqlDecoupled,
    port: 0,
    noAuthLoopback: false,
    allowLoopbackGit: true,
    // allowLoopbackRegistryForTests deliberately omitted!
  });

  const sql = await createTestPgSql();
  let clockMs = 1_770_500_000_000;
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    allowLoopbackRegistryForTests: true,
    now: () => clockMs,
  });

  try {
    // 1. allowLoopbackGit: true MUST NOT permit loopback registry URLs
    const { client: decoupledOwner } = await bootstrapOwner(ctlDecoupled.url);
    await assert.rejects(
      () =>
        decoupledOwner.call("settings.update", {
          patch: { registries: { templates: { url: `${s1Base}/examples/registry.json` } } },
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      "allowLoopbackGit must remain strictly decoupled from registry loopback testing",
    );

    // 2. Online remote fetch + caching + refresh + settings.update clearCache()
    const { client: ownerClient } = await bootstrapOwner(ctl.url);
    await ownerClient.call("settings.update", {
      patch: { registries: { templates: { url: `${s1Base}/examples/registry.json` } } },
    });

    const list1 = await ownerClient.call("templates.list", {});
    assert.equal(list1.source, "remote");
    assert.equal(list1.offlineMode, false);
    assert.ok(list1.cachedAt);
    assert.deepEqual(
      list1.templates.map((t) => t.id),
      ["remote-v1"],
    );
    assert.equal(hits.s1Reg, 1);

    // Cached inside TTL -> 0 new hits
    const list2 = await ownerClient.call("templates.list", {});
    assert.equal(list2.source, "cache");
    assert.equal(hits.s1Reg, 1);

    // templates.get fetches YAML once, verifies SHA-256, then caches
    const get1 = await ownerClient.call("templates.get", { templateId: "remote-v1" });
    assert.equal(get1.source, "remote");
    assert.equal(get1.offlineMode, false);
    assert.equal(get1.yaml, yamlV1);
    assert.equal(get1.device, "cuda");
    assert.equal(hits.s1Yaml, 1);

    const get2 = await ownerClient.call("templates.get", { templateId: "remote-v1" });
    assert.equal(get2.source, "cache");
    assert.equal(get2.yaml, yamlV1);
    assert.equal(hits.s1Yaml, 1);

    // refresh: true revalidates via ETag 304
    clockMs += 5_000;
    const listRefresh = await ownerClient.call("templates.list", { refresh: true });
    assert.equal(listRefresh.source, "remote");
    assert.equal(hits.s1Reg, 2);

    // settings.update switches URL -> clearCache() takes effect immediately
    await ownerClient.call("settings.update", {
      patch: { registries: { templates: { url: `${s2Base}/examples/registry.json` } } },
    });
    const listS2 = await ownerClient.call("templates.list", {});
    assert.equal(listS2.source, "remote");
    assert.deepEqual(
      listS2.templates.map((t) => t.id),
      ["remote-v2"],
    );
    assert.equal(hits.s2Reg, 1);

    const getS2 = await ownerClient.call("templates.get", { templateId: "remote-v2" });
    assert.equal(getS2.source, "remote");
    assert.equal(getS2.yaml, yamlV2);
    assert.equal(getS2.device, "cpu");
    assert.equal(hits.s2Yaml, 1);

    // settings.update toggles offlineMode: true -> clearCache() immediately returns bundled with 0 remote hits
    await ownerClient.call("settings.update", {
      patch: { registries: { offlineMode: true } },
    });
    const offlineList = await ownerClient.call("templates.list", {});
    assert.equal(offlineList.source, "bundled");
    assert.equal(offlineList.offlineMode, true);
    assert.equal(offlineList.templates.length, 8);
    assert.equal(hits.s2Reg, 1);
  } finally {
    await ctl.close();
    await ctlDecoupled.close();
    await sql.end();
    await sqlDecoupled.end();
    await new Promise<void>((r) => srv1.close(() => r()));
    await new Promise<void>((r) => srv2.close(() => r()));
  }
});

test("templates.get: SHA-256 mismatch and oversized YAML fail closed; transient HTTP 500 falls back cleanly to bundled with stale: true / warning", async () => {
  const validYaml = "name: ok-tpl\nmode: research\nobjective: verify sha\n";
  let mode: "normal" | "index500" = "normal";
  let baseUrl = "";

  const srv = createServer((req, res) => {
    if (req.url === "/examples/registry.json") {
      if (mode === "index500") {
        res.writeHead(500);
        res.end("upstream error");
        return;
      }
      const manifest: TemplatesRegistryV1 = {
        schemaVersion: 1,
        generatedAt: "2026-12-08T00:00:00Z",
        templates: [
          {
            id: "tampered-tpl",
            name: "Tampered Template",
            mode: "research",
            categories: ["ml-research"],
            tags: ["eval"],
            summary: "SHA-256 mismatch test.",
            yamlUrl: `${baseUrl}/tampered.yaml`,
            sha256: sha256Hex(validYaml),
          },
          {
            id: "matmul-cpu",
            name: "Matrix Multiply (CPU)",
            mode: "hill_climb",
            categories: ["cpu-systems"],
            tags: ["cpu", "c", "simd"],
            summary: "Remote matmul-cpu entry.",
            yamlUrl: `${baseUrl}/matmul-500.yaml`,
            sha256: sha256Hex(validYaml),
          },
          {
            id: "remote-only-500",
            name: "Remote Only Broken",
            mode: "research",
            categories: ["ml-research"],
            tags: ["eval"],
            summary: "No bundled fallback exists.",
            yamlUrl: `${baseUrl}/missing-500.yaml`,
            sha256: sha256Hex(validYaml),
          },
          {
            id: "oversized-tpl",
            name: "Oversized Template",
            mode: "research",
            categories: ["ml-research"],
            tags: ["eval"],
            summary: "Exceeds 64 KiB cap.",
            yamlUrl: `${baseUrl}/oversized.yaml`,
            sha256: sha256Hex(validYaml),
          },
        ],
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === "/tampered.yaml") {
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(`${validYaml}# tampered byte\n`);
      return;
    }
    if (req.url === "/matmul-500.yaml" || req.url === "/missing-500.yaml") {
      res.writeHead(500);
      res.end("yaml upstream error");
      return;
    }
    if (req.url === "/oversized.yaml") {
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end("a".repeat(70 * 1024));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    allowLoopbackRegistryForTests: true,
  });

  try {
    const { client: ownerClient } = await bootstrapOwner(ctl.url);
    await ownerClient.call("settings.update", {
      patch: { registries: { templates: { url: `${baseUrl}/examples/registry.json` } } },
    });

    // 1. Tampered YAML -> fail closed with VALIDATION_ERROR
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "tampered-tpl" }),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /SHA-256 verification/i.test(err.message),
    );

    // 2. Oversized YAML (>64 KiB) -> fail closed with VALIDATION_ERROR
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "oversized-tpl" }),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /exceeds maximum size/i.test(err.message),
    );

    // 3. Transient HTTP 500 on yamlUrl for bundled template -> clean bundled fallback with stale: true + verified bundled SHA-256
    const matmulFb = await ownerClient.call("templates.get", { templateId: "matmul-cpu" });
    assert.equal(matmulFb.source, "bundled");
    assert.equal(matmulFb.offlineMode, false);
    assert.equal(matmulFb.stale, true);
    assert.match(matmulFb.warning ?? "", /HTTP 500/);
    assert.equal(matmulFb.sha256, sha256Hex(matmulFb.yaml));
    assert.equal(parseCampaignYaml(matmulFb.yaml, { strict: true }).valid, true);

    // 4. Transient HTTP 500 on yamlUrl with no bundled fallback -> 503 SERVICE_UNAVAILABLE
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "remote-only-500" }),
      (err: unknown) => isThermiteError(err) && err.code === "SERVICE_UNAVAILABLE",
    );

    // 5. Remote index HTTP 500 -> both templates.list & templates.get fall back cleanly with stale: true + warning
    mode = "index500";
    const listFb = await ownerClient.call("templates.list", { refresh: true });
    assert.equal(listFb.source, "bundled");
    assert.equal(listFb.offlineMode, false);
    assert.equal(listFb.stale, true);
    assert.match(listFb.warning ?? "", /HTTP 500/);
    assert.equal(listFb.templates.length, 8);

    const getFb = await ownerClient.call("templates.get", {
      templateId: "cuda-fp8-gemm",
      refresh: true,
    });
    assert.equal(getFb.source, "bundled");
    assert.equal(getFb.offlineMode, false);
    assert.equal(getFb.stale, true);
    assert.match(getFb.warning ?? "", /HTTP 500/);
    assert.equal(getFb.device, "cuda");
  } finally {
    await ctl.close();
    await sql.end();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("SSRF guard: blocks private/RFC 1918/6598/loopback/link-local/ULA/doc/reserved IPs on initial request and every redirect hop, strips sensitive headers, and enforces <= 3 hops", async () => {
  // 1. Direct static & DNS IP classification via assertSafePublicHttpsUrl
  const blockedUrls = [
    `https://${RFC1918_10}/registry.json`,
    `https://${RFC1918_172}/registry.json`,
    `https://${RFC1918_192}/registry.json`,
    `https://${CGNAT_IP}/registry.json`,
    `https://${IMDS_IP}/latest/meta-data/`,
    `https://${BENCH_IP}/registry.json`,
    `https://${DOC_IP}/registry.json`,
    `https://${MULTICAST_IP}/registry.json`,
    "https://0.0.0.0/registry.json",
    "https://127.0.0.1/registry.json",
    "https://localhost/registry.json",
    "https://[::1]/registry.json",
    "https://[::ffff:127.0.0.1]/registry.json",
    `https://[::ffff:${RFC1918_10}]/registry.json`,
    "https://[fc00::1]/registry.json",
    "https://[fd12:3456:789a::1]/registry.json",
    "https://[fe80::1]/registry.json",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://postgres/registry.json",
    "https://mirror.local/registry.json",
    "http://mirror.example.com/registry.json",
    "https://user:pass@mirror.example.com/registry.json",
  ];
  for (const url of blockedUrls) {
    await assert.rejects(
      () => assertSafePublicHttpsUrl(url, { resolveHost: async () => [PUBLIC_IP] }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      `Expected strict SSRF rejection for ${url}`,
    );
  }

  // DNS rebinding to any non-public IP (including mixed public + private) is blocked
  for (const badAddrs of [
    [RFC1918_10],
    [RFC1918_172],
    [RFC1918_192],
    [CGNAT_IP],
    [IMDS_IP],
    [DOC_IP],
    ["127.0.0.1"],
    ["::1"],
    ["fd00::1"],
    ["fe80::1"],
    [PUBLIC_IP, RFC1918_10],
  ]) {
    await assert.rejects(
      () =>
        assertSafePublicHttpsUrl("https://rebind.example.com/registry.json", {
          resolveHost: async () => badAddrs,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      `Expected DNS SSRF rejection for ${badAddrs.join(",")}`,
    );
  }

  // Globally routable IPv4 & IPv6 succeed
  assert.equal(
    await assertSafePublicHttpsUrl("https://mirror.example.com/registry.json", {
      resolveHost: async () => [PUBLIC_IP],
    }),
    "https://mirror.example.com/registry.json",
  );
  assert.equal(
    await assertSafePublicHttpsUrl("https://ipv6.example.com/registry.json", {
      resolveHost: async () => ["2606:2800:220:1:248:1893:25c8:1946"],
    }),
    "https://ipv6.example.com/registry.json",
  );

  // 2. Bounded manual redirect loop: <= 3 hops allowed & strips sensitive headers on cross-origin redirect
  const seenHops: Array<{ url: string; headers: Record<string, string> }> = [];
  const resOk = await fetchSafePublicHttps("https://origin-a.example.com/start", {
    headers: {
      accept: "application/json",
      authorization: "Bearer top-secret",
      cookie: "session=secret",
      "x-api-key": "key-secret",
    },
    resolveHost: async () => [PUBLIC_IP],
    fetch: async (input, init) => {
      const url = String(input);
      seenHops.push({
        url,
        headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      });
      if (url.endsWith("/start")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn-b.example.com/hop1" },
        });
      }
      if (url.endsWith("/hop1")) {
        return new Response(null, {
          status: 301,
          headers: { location: "/hop2" },
        });
      }
      if (url.endsWith("/hop2")) {
        return new Response(null, {
          status: 308,
          headers: { location: "https://cdn-c.example.com/final" },
        });
      }
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  assert.equal(resOk.redirects, 3);
  assert.equal(resOk.finalUrl, "https://cdn-c.example.com/final");
  assert.equal(seenHops.length, 4);
  assert.equal(seenHops[0]?.headers.authorization, "Bearer top-secret");
  assert.equal(seenHops[0]?.headers.cookie, "session=secret");
  for (const hop of seenHops.slice(1)) {
    assert.equal(
      hop.headers.authorization,
      undefined,
      "Authorization must be stripped on redirect",
    );
    assert.equal(hop.headers.cookie, undefined, "Cookie must be stripped on redirect");
    assert.equal(hop.headers["x-api-key"], undefined, "X-Api-Key must be stripped on redirect");
    assert.equal(hop.headers.accept, "application/json");
  }

  // 3. Exceeding 3 redirects fails closed
  await assert.rejects(
    () =>
      fetchSafePublicHttps("https://loop.example.com/0", {
        resolveHost: async () => [PUBLIC_IP],
        fetch: async (input) => {
          const n = Number(String(input).split("/").pop() ?? "0");
          return new Response(null, {
            status: 302,
            headers: { location: `https://loop.example.com/${n + 1}` },
          });
        },
      }),
    (err: unknown) =>
      isThermiteError(err) &&
      err.code === "VALIDATION_ERROR" &&
      /exceeded maximum of 3 redirects/i.test(err.message),
  );

  // 4. Redirect hop targeting private IP, HTTP downgrade, or DNS-rebound host is blocked with 0 fetches to target
  const blockedTargets = [
    `https://${RFC1918_10}/secret`,
    `https://${IMDS_IP}/latest/meta-data`,
    "https://127.0.0.1:8800/internal",
    "http://downgrade.example.com/plain",
    "https://rebind-hop.example.com/secret",
  ];
  for (const target of blockedTargets) {
    const called: string[] = [];
    await assert.rejects(
      () =>
        fetchSafePublicHttps("https://safe.example.com/entry", {
          resolveHost: async (host) =>
            host === "rebind-hop.example.com" ? [RFC1918_192] : [PUBLIC_IP],
          fetch: async (input) => {
            const url = String(input);
            called.push(url);
            return new Response(null, { status: 302, headers: { location: target } });
          },
        }),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /Blocked redirect/i.test(err.message),
      `Expected blocked redirect to ${target}`,
    );
    assert.deepEqual(called, ["https://safe.example.com/entry"]);
  }

  // 5. End-to-end templates.get blocks SSRF yamlUrl & redirect-to-private-IP fail-closed with 0 fetch to private target
  const sql = await createTestPgSql();
  const touchedUrls: string[] = [];
  const validSha = sha256Hex("name: x\nmode: research\nobjective: x\n");
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    resolveRegistryHost: async (host) =>
      host === "private-hop.example.com" ? [RFC1918_10] : [PUBLIC_IP],
    registryFetch: async (input) => {
      const url = String(input);
      touchedUrls.push(url);
      if (url === DEFAULT_SYSTEM_REGISTRIES.templates) {
        const manifest: TemplatesRegistryV1 = {
          schemaVersion: 1,
          generatedAt: "2026-12-08T00:00:00Z",
          templates: [
            {
              id: "ssrf-direct",
              name: "SSRF Direct",
              mode: "research",
              categories: ["ml-research"],
              tags: ["eval"],
              summary: "Direct private IP yamlUrl.",
              yamlUrl: `https://${RFC1918_10}/secret.yaml`,
              sha256: validSha,
            },
            {
              id: "ssrf-redirect",
              name: "SSRF Redirect",
              mode: "research",
              categories: ["ml-research"],
              tags: ["eval"],
              summary: "Redirecting to private IP.",
              yamlUrl: "https://usethermite.com/examples/ml-research/ssrf-redirect/thermite.yaml",
              sha256: validSha,
            },
          ],
        };
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("ssrf-redirect")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://private-hop.example.com/secret.yaml" },
        });
      }
      throw new Error(`Unexpected fetch to blocked target: ${url}`);
    },
  });

  try {
    const { client: ownerClient } = await bootstrapOwner(ctl.url);
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "ssrf-direct" }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => ownerClient.call("templates.get", { templateId: "ssrf-redirect" }),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /Blocked redirect/i.test(err.message),
    );
    assert.equal(
      touchedUrls.some((u) => u.includes(RFC1918_10) || u.includes("private-hop.example.com")),
      false,
      "SSRF-blocked yamlUrl targets must never be fetched",
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("settings.update non-default registries.*.url requires isOwnerSessionAuth && !viaWebPairing, enforces isValidSafeHttpsUrl, and audits changes", async () => {
  const sql = await createTestPgSql();
  const baseNow = 1_770_600_000_000;
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    now: () => baseNow,
  });

  try {
    const { client: ownerClient } = await bootstrapOwner(ctl.url);

    // Mint autonomous_delegate (holds settings:*) and owner-profile Bearer tokens
    const delTok = await ownerClient.call("tokens.create", {
      label: "delegate-reg-test",
      principalKind: "delegated_agent",
      profile: "autonomous_delegate",
    });
    const ownerBearerTok = await ownerClient.call("tokens.create", {
      label: "owner-bearer-reg-test",
      principalKind: "operator_token",
      profile: "owner",
    });
    const delClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { authorization: `Bearer ${delTok.token}` },
    });
    const ownerBearerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { authorization: `Bearer ${ownerBearerTok.token}` },
    });

    // 1. Both autonomous_delegate and owner-profile Bearer tokens are BLOCKED (403) from non-default registry URLs
    for (const [label, client] of [
      ["autonomous_delegate", delClient],
      ["owner bearer token", ownerBearerClient],
    ] as const) {
      for (const key of ["templates", "plugins", "updates"] as const) {
        await assert.rejects(
          () =>
            client.call("settings.update", {
              patch: {
                registries: {
                  [key]: { url: `https://attacker.example.com/${key}.json` },
                },
              },
            }),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
          `${label} must be blocked from overriding registries.${key}.url`,
        );
      }
    }

    // autonomous_delegate CAN still toggle offlineMode and enabled without overriding URLs
    const delToggle = await delClient.call("settings.update", {
      patch: { registries: { offlineMode: true, plugins: { enabled: false } } },
    });
    assert.equal((delToggle.settings.registries as { offlineMode: boolean }).offlineMode, true);

    // 2. owner_session with viaWebPairing: true is BLOCKED (403) from non-default URLs
    const ownerGrant = createGrantFromProfile({
      id: "session:webpair-test",
      label: "owner",
      profile: "owner",
      principalKind: "owner_session",
      grantedBy: "owner",
    });
    await assert.rejects(
      () =>
        ctl.door.execute(
          "settings.update",
          {
            patch: {
              registries: {
                templates: { url: "https://mirror.example.com/examples/registry.json" },
              },
            },
          },
          {
            principalId: "owner:paired",
            grant: ownerGrant,
            nowMs: baseNow,
            viaWebPairing: true,
          },
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // 3. Interactive owner session rejects non-HTTPS, loopback, private, IMDS, ULA, internal URLs (400)
    const unsafeUrls = [
      "http://mirror.example.com/examples/registry.json",
      "https://127.0.0.1/examples/registry.json",
      "https://localhost/examples/registry.json",
      `https://${RFC1918_10}/examples/registry.json`,
      `https://${RFC1918_172}/examples/registry.json`,
      `https://${RFC1918_192}/examples/registry.json`,
      `https://${CGNAT_IP}/examples/registry.json`,
      `https://${IMDS_IP}/examples/registry.json`,
      "https://[fd00::1]/examples/registry.json",
      "https://postgres/examples/registry.json",
      "https://mirror.local/examples/registry.json",
    ];
    for (const badUrl of unsafeUrls) {
      await assert.rejects(
        () =>
          ownerClient.call("settings.update", {
            patch: { registries: { templates: { url: badUrl } } },
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        `Expected VALIDATION_ERROR for unsafe registry URL: ${badUrl}`,
      );
    }

    // 4. Interactive owner session succeeds with safe public HTTPS URL and emits thermite_audit
    const customUrl = "https://mirror.example.com/examples/registry.json";
    const ok = await ownerClient.call("settings.update", {
      patch: { registries: { offlineMode: false, templates: { url: customUrl } } },
    });
    assert.equal(
      (ok.settings.registries as { templates: { url: string } }).templates.url,
      customUrl,
    );

    const audits = await sql<{ action: string; ok: boolean }>`
      SELECT action, ok FROM thermite_audit WHERE action = 'settings.registries_updated'
    `;
    assert.ok(audits.length >= 2);
    assert.ok(audits.every((a) => a.ok === true));
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("templates.get: bundled path confinement blocks symlink escapes outside examples/", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "thermite-tpl-confinement-"));
  const sql = await createTestPgSql();
  try {
    const outsideSecret = join(tempDir, "outside-secret.yaml");
    const secretContent = "name: secret-leak\nmode: research\nobjective: should not read\n";
    await writeFile(outsideSecret, secretContent, "utf8");

    const examplesDir = join(tempDir, "examples");
    const tplDir = join(examplesDir, "cpu-systems", "escape-tpl");
    await mkdir(tplDir, { recursive: true });
    await symlink(outsideSecret, join(tplDir, "thermite.yaml"));

    const registryPath = join(examplesDir, "registry.json");
    const reg: TemplatesRegistryV1 = {
      schemaVersion: 1,
      generatedAt: "2026-12-08T00:00:00Z",
      templates: [
        {
          id: "escape-tpl",
          name: "Escape Template",
          mode: "research",
          categories: ["cpu-systems"],
          tags: ["cpu"],
          summary: "Symlink escape attempt.",
          yamlUrl: "https://usethermite.com/examples/cpu-systems/escape-tpl/thermite.yaml",
          sha256: sha256Hex(secretContent),
        },
      ],
    };
    await writeFile(registryPath, JSON.stringify(reg, null, 2), "utf8");

    const ctl = await createControlServer({
      sql,
      port: 0,
      noAuthLoopback: false,
      bundledRegistryPaths: { templates: registryPath },
    });
    try {
      const { client: ownerClient } = await bootstrapOwner(ctl.url);
      await ownerClient.call("settings.update", {
        patch: { registries: { offlineMode: true } },
      });
      await assert.rejects(
        () => ownerClient.call("templates.get", { templateId: "escape-tpl" }),
        (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
        "Symlink escaping examples/ root must be rejected",
      );
    } finally {
      await ctl.close();
    }
  } finally {
    await sql.end();
    await rm(tempDir, { recursive: true, force: true });
  }
});
