import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ThermiteError } from "@thermite/core";
import { createThermiteClient } from "@thermite/core/client";
import * as Api from "../src/app/api.ts";
import { buildCodeSnippet } from "../src/portal/snippets.ts";
import type { PortalItem, RequestSpec } from "../src/portal/types.ts";

type CapturedCall = {
  url: string;
  method: string;
  credentials?: RequestCredentials;
  body?: unknown;
};

async function withMockFetch<T>(
  handler: (call: CapturedCall) => { status?: number; body: unknown },
  fn: (calls: CapturedCall[]) => Promise<T>,
): Promise<T> {
  const calls: CapturedCall[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    const call: CapturedCall = {
      url,
      method,
      ...(init?.credentials !== undefined ? { credentials: init.credentials } : {}),
      ...(body !== undefined ? { body } : {}),
    };
    calls.push(call);
    const reply = handler(call);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = origFetch;
  }
}

describe("UI app api.ts CORE_ACTIONS routing through ThermiteClient", () => {
  it("routes all 10 previously bypassed CORE_ACTIONS through ThermiteClient with same-origin cookies", async () => {
    const sampleProvider = {
      id: "prov_1",
      kind: "openai",
      name: "OpenAI",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: null,
      enabled: true,
      hasSecret: true,
      isDefault: true,
      createdAt: "2026-12-04T00:00:00Z",
      updatedAt: "2026-12-04T00:00:00Z",
    };
    const sampleGrant = {
      granteeCollection: "col_a",
      targetCollection: "col_b",
      grantedBy: "owner",
      grantedAt: "2026-12-04T00:00:00Z",
    };

    await withMockFetch(
      ({ method, url }) => {
        if (method === "GET" && url === "/v1/providers")
          return { body: { providers: [sampleProvider] } };
        if (method === "GET" && url.startsWith("/v1/providers/prov_1/models")) {
          return {
            body: {
              providerId: "prov_1",
              models: [{ id: "gpt-5" }],
              source: "live",
            },
          };
        }
        if (method === "PATCH" && url === "/v1/providers/prov_1") {
          return { body: { provider: { ...sampleProvider, name: "Renamed" } } };
        }
        if (method === "POST" && url === "/v1/runs/run_1/bootstrap/confirm") {
          return { body: { runId: "run_1", status: "running" } };
        }
        if (method === "POST" && url === "/v1/runs/run_1/bootstrap/retry") {
          return { body: { runId: "run_1", status: "bootstrapping", attempt: 2 } };
        }
        if (method === "GET" && url === "/v1/kb/items/42") {
          return {
            body: {
              item: {
                itemId: "42",
                collectionId: "col_a",
                slot: "finding",
                kind: "note",
                version: 1,
                title: "Tile size",
                content: "32x32 works best",
                authority: 1,
                updatedAt: "2026-12-04T00:00:00Z",
              },
            },
          };
        }
        if (method === "GET" && url.startsWith("/v1/kb/grants")) {
          return { body: { grants: [sampleGrant] } };
        }
        if (method === "POST" && url === "/v1/kb/grants") {
          return { body: { grant: sampleGrant } };
        }
        if (method === "DELETE" && url.startsWith("/v1/kb/grants")) {
          return { body: { granteeCollection: "col_a", targetCollection: "col_b", revoked: true } };
        }
        if (method === "PATCH" && url === "/v1/plugins/net-wireguard") {
          return { body: { name: "net-wireguard", enabled: false } };
        }
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Unhandled ${method} ${url}` } },
        };
      },
      async (calls) => {
        const listed = await Api.listProviders();
        assert.equal(listed.providers.length, 1);

        const models = await Api.listProviderModels("prov_1", true);
        assert.equal(models.providerId, "prov_1");
        assert.equal(calls.at(-1)?.url, "/v1/providers/prov_1/models?refresh=true");

        const updated = await Api.updateProvider("prov_1", { name: "Renamed" });
        assert.equal(updated.provider.name, "Renamed");

        const confirmed = await Api.confirmBootstrap("run_1", { yaml: "mode: hill_climb" });
        assert.equal(confirmed.status, "running");

        const retried = await Api.retryBootstrap("run_1", { feedback: "Try smaller step" });
        assert.equal(retried.attempt, 2);

        const kbItem = await Api.getKbItem(42);
        assert.equal(kbItem.item.itemId, "42");

        const grants = await Api.listKbGrants({ granteeCollection: "col_a" });
        assert.equal(grants.grants.length, 1);
        assert.equal(calls.at(-1)?.url, "/v1/kb/grants?granteeCollection=col_a");

        const created = await Api.grantKbCollection("col_a", "col_b");
        assert.equal(created.grant.targetCollection, "col_b");

        const revoked = await Api.revokeKbGrant("col_a", "col_b");
        assert.equal(revoked.revoked, true);
        assert.equal(
          calls.at(-1)?.url,
          "/v1/kb/grants?granteeCollection=col_a&targetCollection=col_b",
        );

        const toggled = await Api.setPluginEnabled("net-wireguard", false);
        assert.equal(toggled.enabled, false);

        for (const c of calls) {
          assert.equal(c.credentials, "same-origin", `missing credentials on ${c.method} ${c.url}`);
        }
      },
    );
  });

  it("routes all 10 Workstream A newly promoted CORE_ACTIONS through ThermiteClient", async () => {
    await withMockFetch(
      ({ method, url }) => {
        if (method === "GET" && url === "/v1/campaigns") {
          return {
            body: {
              campaigns: [
                {
                  campaignId: "camp_1",
                  name: "matmul",
                  mode: "hill_climb",
                  repoUrl: null,
                  yaml: "mode: hill_climb",
                  createdAt: "2026-12-04T00:00:00Z",
                },
              ],
            },
          };
        }
        if (method === "GET" && url.startsWith("/v1/events")) {
          return {
            body: {
              events: [
                {
                  seq: 10,
                  at: 1700000000000,
                  type: "run.started",
                  runId: "run_1",
                  machineId: null,
                  payload: {},
                },
              ],
            },
          };
        }
        if (
          method === "GET" &&
          (url === "/v1/runs/run_1/attempts/att_1/diff" ||
            url === "/v1/runs/run_1/attempts/att_1/diff?compareTo=epoch_base")
        ) {
          const isEpochBase = url.includes("compareTo=epoch_base");
          return {
            body: {
              attemptId: "att_1",
              runId: "run_1",
              commitRef: "abc123",
              parentRef: isEpochBase ? null : "def456",
              parentCommitRef: isEpochBase ? "0000epochbase" : "def456parent",
              files: ["kernel.c"],
              diffText: isEpochBase ? "+int epoch_cumulative = 1;" : "+int x = 1;",
            },
          };
        }
        if (method === "POST" && url === "/v1/runs/run_1/directives") {
          return {
            body: {
              runId: "run_1",
              directives: [{ id: "dir_1", kind: "focus", instruction: "Unroll inner loop" }],
            },
          };
        }
        if (method === "GET" && url === "/v1/runs/run_1/bootstrap/log") {
          return {
            body: {
              runId: "run_1",
              entries: [
                { id: 1, subject: "bootstrap.step", data: { msg: "ok" }, at: 1700000000000 },
              ],
            },
          };
        }
        if (method === "POST" && url === "/v1/machines/m_1/reverify") {
          return { status: 202, body: { queued: true, machineId: "m_1" } };
        }
        if (method === "GET" && url === "/v1/providers/catalog") {
          return {
            body: {
              providers: [
                {
                  id: "openai",
                  name: "OpenAI",
                  about: "OpenAI API",
                  group: "key",
                  connect: "key",
                  authKind: "api_key",
                  apiShape: "openai_chat",
                  models: "list",
                },
              ],
            },
          };
        }
        if (method === "GET" && url === "/v1/machines/local-host") {
          return {
            body: {
              available: true,
              canConfigure: true,
              host: {
                hostname: "local-box",
                platform: "linux",
                arch: "x64",
                wallMode: "container",
                devices: [{ id: "cpu0", kind: "cpu", name: "CPU (8 cores)" }],
              },
              machine: null,
              allowedDevices: ["cpu0"],
            },
          };
        }
        if (method === "POST" && url === "/v1/machines/local-host/configure") {
          return { status: 202, body: { queued: true, requestId: "req_1", devices: ["cpu0"] } };
        }
        if (method === "GET" && url === "/v1/samples/matmul-cpu") {
          return { body: { name: "matmul-cpu", yaml: "mode: hill_climb\n" } };
        }
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Unhandled ${method} ${url}` } },
        };
      },
      async (calls) => {
        const camps = await Api.listCampaigns();
        assert.equal(camps.campaigns[0]?.campaignId, "camp_1");

        const evs = await Api.listEvents({ runId: "run_1", type: "", sinceSeq: 5, limit: 20 });
        assert.equal(evs.events[0]?.seq, 10);
        assert.equal(calls.at(-1)?.url, "/v1/events?runId=run_1&sinceSeq=5&limit=20");

        const diff = await Api.getAttemptDiff("run_1", "att_1");
        assert.deepEqual(diff.files, ["kernel.c"]);
        assert.equal(diff.parentCommitRef, "def456parent");

        const cumDiff = await Api.getAttemptDiff("run_1", "att_1", "epoch_base");
        assert.equal(calls.at(-1)?.url, "/v1/runs/run_1/attempts/att_1/diff?compareTo=epoch_base");
        assert.equal(cumDiff.parentCommitRef, "0000epochbase");
        assert.equal(cumDiff.diffText, "+int epoch_cumulative = 1;");

        const added = await Api.addRunDirective("run_1", {
          kind: "focus",
          instruction: "Unroll inner loop",
        });
        assert.equal(added.directives.length, 1);
        assert.deepEqual(calls.at(-1)?.body, {
          action: "add",
          kind: "focus",
          instruction: "Unroll inner loop",
        });

        const removed = await Api.removeRunDirective("run_1", "dir_1");
        assert.equal(removed.runId, "run_1");
        assert.deepEqual(calls.at(-1)?.body, { action: "remove", directiveId: "dir_1" });

        const log = await Api.getBootstrapLog("run_1");
        assert.equal(log.entries[0]?.id, 1);
        assert.equal(log.entries[0]?.at, new Date(1700000000000).toISOString());

        const rev = await Api.reverifyMachine("m_1");
        assert.equal(rev.queued, true);

        const cat = await Api.getProviderCatalog();
        assert.equal(cat.providers[0]?.id, "openai");

        const lh = await Api.getLocalHost();
        assert.equal(lh.available, true);
        assert.equal(lh.host?.hostname, "local-box");

        const cfg = await Api.configureLocalHost({ devices: ["cpu0"] });
        assert.equal(cfg.requestId, "req_1");

        const sample = await Api.getMatmulSample();
        assert.equal(sample.name, "matmul-cpu");

        for (const c of calls) {
          assert.equal(c.credentials, "same-origin", `missing credentials on ${c.method} ${c.url}`);
        }
      },
    );
  });

  it("enforces ThermiteClient Zod input validation and structured ThermiteError mapping", async () => {
    await withMockFetch(
      () => ({ status: 403, body: { error: { code: "FORBIDDEN", message: "Denied." } } }),
      async (calls) => {
        await assert.rejects(
          () => Api.reverifyMachine(""),
          (err: unknown) => err instanceof ThermiteError && err.code === "VALIDATION_ERROR",
        );
        assert.equal(calls.length, 0, "validation must reject before issuing HTTP fetch");

        await assert.rejects(
          () => Api.listCampaigns(),
          (err: unknown) => err instanceof ThermiteError && err.code === "FORBIDDEN",
        );
        assert.equal(calls.length, 1);
      },
    );
  });
});

describe("Portal SDK snippet generation (snippets.ts)", () => {
  const actionItem: PortalItem = {
    key: "action:runs.list",
    kind: "action",
    method: "GET",
    path: "/v1/runs",
    label: "runs.list",
    summary: "List campaign runs.",
    group: "runs",
    mcpTool: "runs_list",
    capability: "runs:read",
    data: {
      name: "runs.list",
      group: "runs",
      summary: "List campaign runs.",
      capability: "runs:read",
      idempotent: true,
      http: { method: "GET", path: "/v1/runs", pathParams: [] },
      mcp: { exposed: true, tool: "runs_list", readOnly: true, destructive: false },
      cli: { command: "thermite runs list" },
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object", properties: {} },
      exampleInput: {},
      policyCoverage: {
        viewer: true,
        operator: true,
        autonomous_delegate: true,
        owner: true,
        run_worker: false,
        run_advisor: false,
      },
    },
  };

  const spec: RequestSpec = {
    method: "GET",
    path: "/v1/runs",
    fullRelPath: "/v1/runs",
    isQuery: true,
    parsedBody: {},
    jsonError: null,
  };

  it("emits a valid fetch wrapper instead of nonexistent credentials option for cookie auth", async () => {
    const code = buildCodeSnippet({
      item: actionItem,
      tab: "sdk",
      spec,
      paramVals: {},
      queryVals: {},
      authMode: "cookie",
      activeToken: "",
      internalRole: "",
    });
    assert.ok(code.includes('import { createThermiteClient } from "@thermite/core/client";'));
    assert.ok(
      !code.includes('\n  credentials: "same-origin",'),
      `unexpected invalid top-level credentials option:\n${code}`,
    );
    assert.ok(
      code.includes('fetch: (url, init) => fetch(url, { ...init, credentials: "same-origin" }),'),
      `expected valid fetch wrapper in snippet:\n${code}`,
    );

    // Compile-time & runtime verification of the exact emitted cookie client config:
    await withMockFetch(
      () => ({ body: { runs: [] } }),
      async (calls) => {
        const client = createThermiteClient({
          baseUrl: "http://127.0.0.1:8800",
          fetch: (url, init) => fetch(url, { ...init, credentials: "same-origin" }),
        });
        const out = await client.call("runs.list", {});
        assert.deepEqual(out.runs, []);
        assert.equal(calls[0]?.credentials, "same-origin");
      },
    );
  });

  it("masks bearer tokens by default and only emits raw token when includeRawToken is true", () => {
    const demoBearer = "demo-bearer-123";
    const masked = buildCodeSnippet({
      item: actionItem,
      tab: "sdk",
      spec,
      paramVals: {},
      queryVals: {},
      authMode: "owner",
      activeToken: demoBearer,
      internalRole: "",
    });
    assert.ok(!masked.includes(demoBearer));
    assert.ok(masked.includes('token: process.env.THERMITE_TOKEN ?? "",'));

    const runnable = buildCodeSnippet({
      item: actionItem,
      tab: "sdk",
      spec,
      paramVals: {},
      queryVals: {},
      authMode: "owner",
      activeToken: demoBearer,
      internalRole: "",
      includeRawToken: true,
    });
    assert.ok(runnable.includes(`token: "${demoBearer}",`));
  });
});
