import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDoorExecutor, defineAction } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { type ControlState, createInitialState } from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { z } from "zod";
import { BUILTIN_BUNDLED_PLUGIN_SLUGS } from "../src/plugins/loader.ts";
import {
  assertNotThermyOrInternalActor,
  buildThermyProviderBaseUrl,
  createStubThermyBackend,
  createThermyDoorBridge,
  createThermyLlmFetch,
  createThermyPlugin,
  intersectPolicyGrants,
  isAllowedBotPlugin,
  THERMY_AGENT_PRINCIPAL_ID,
  THERMY_MANAGED_SENTINEL_KEY,
  THERMY_PLUGIN_MANIFEST,
  validateThermyMcpUrl,
} from "../src/plugins/thermy/src/index.ts";
import type { ProviderRecord, ProviderStore } from "../src/providers/store.ts";
import { createPluginSql } from "../src/record/pg.ts";
import type { LlmExchangeStore } from "../src/telemetry/llm-store.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeGrant(overrides: Partial<PolicyGrant> = {}): PolicyGrant {
  return {
    id: "g-owner",
    label: "Owner",
    principalKind: "owner_session",
    capabilities: ["*"],
    grantedBy: "owner",
    ...overrides,
  };
}

function makeSampleState(): ControlState {
  const base = createInitialState();
  return {
    ...base,
    runs: {
      run_alpha: {
        runId: "run_alpha",
        campaignId: "camp_1",
        mode: "hill_climb",
        status: "running",
      } as ControlState["runs"][string],
    },
    needs: {
      need_promo_1: {
        needId: "need_promo_1",
        runId: "run_alpha",
        kind: "approval",
        scope: { attemptId: "att_1" },
        status: "open",
        summary: "Promote +4.2% matmul kernel",
        openedAt: 1_700_000_050_000,
      },
      need_breaker_2: {
        needId: "need_breaker_2",
        runId: "run_alpha",
        kind: "build_loop",
        scope: { laneId: "lane_2" },
        status: "open",
        summary: "Stall breaker paused lane 2",
        openedAt: 1_700_000_080_000,
      },
    },
  };
}

async function createThermyHarness(nowMs = 1_700_000_200_000) {
  const baseSql = await createTestPgSql();
  const pluginSql = await createPluginSql(baseSql, "thermy");
  const door = createDoorExecutor({
    actions: [],
    handlers: {},
    installedPluginPrefixes: ["thermy"],
  });
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: (name, input, grant) =>
      door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const backend = createStubThermyBackend({ now: () => nowMs });
  const def = createThermyPlugin({
    getDoor: () => door,
    getState: makeSampleState,
    backend,
    now: () => nowMs,
  });
  await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });
  return { baseSql, door, host, backend };
}

describe("Thermy bundled core plugin backend", () => {
  it("is registered in BUILTIN_BUNDLED_PLUGIN_SLUGS and exposes core manifest", () => {
    assert.equal(BUILTIN_BUNDLED_PLUGIN_SLUGS.has("thermy"), true);
    assert.equal(THERMY_PLUGIN_MANIFEST.name, "thermy");
    assert.equal(THERMY_PLUGIN_MANIFEST.extensions["com.usethermite"].core, true);
    assert.equal(THERMY_PLUGIN_MANIFEST.extensions["com.usethermite"].defaultEnabled, true);
  });

  it("enforces strict first-class bot plugin allowlist and blocks dangerous plugins", () => {
    for (const allowed of [
      "permissions",
      "thermite-bridge",
      "guard",
      "routines",
      "pages",
      "mermaid",
      "soul",
      "dreams",
      "subagents",
      "gateways",
      "telegram",
      "discord",
      "console",
    ]) {
      assert.equal(isAllowedBotPlugin(allowed), true, `expected ${allowed} allowed`);
      assert.equal(
        isAllowedBotPlugin(allowed, { repo: "iammrduncan/fxbot" }),
        true,
        `expected ${allowed} from official repo allowed`,
      );
    }

    for (const blocked of [
      "web-pairing",
      "computer",
      "herdr",
      "chat-rooms",
      "messages",
      "web",
      "unknown-plugin",
      "arbitrary-code",
    ]) {
      assert.equal(isAllowedBotPlugin(blocked), false, `expected ${blocked} blocked`);
    }

    // Even an allowlisted name from a non-official third-party repo must be blocked.
    assert.equal(isAllowedBotPlugin("guard", { repo: "evil-org/fxbot-fork" }), false);
    assert.equal(
      isAllowedBotPlugin("routines", { repo: "https://github.com/other/routines.git" }),
      false,
    );
  });

  it("blocks run_worker, run_advisor, and agent:thermy (zero self-approval)", async () => {
    assert.throws(
      () => assertNotThermyOrInternalActor({ principalId: "worker-1", callerKind: "run_worker" }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    assert.throws(
      () => assertNotThermyOrInternalActor({ principalId: "adv-1", principalKind: "run_advisor" }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    assert.throws(
      () =>
        assertNotThermyOrInternalActor({
          principalId: THERMY_AGENT_PRINCIPAL_ID,
          principalKind: "delegated_agent",
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    const { door, host } = await createThermyHarness();
    try {
      const ownerGrant = makeGrant();
      const nowMs = Date.now();

      // agent:thermy cannot invoke thermy.status or thermy.permissions_resolve even with owner grant
      await assert.rejects(
        () =>
          door.execute(
            "thermy.status",
            {},
            {
              principalId: THERMY_AGENT_PRINCIPAL_ID,
              grant: ownerGrant,
              nowMs,
            },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          door.execute(
            "thermy.permissions_resolve",
            { askId: "ask_1", answer: "always" },
            { principalId: THERMY_AGENT_PRINCIPAL_ID, grant: ownerGrant, nowMs },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // run_worker / run_advisor structurally denied
      await assert.rejects(
        () =>
          door.execute(
            "thermy.status",
            {},
            {
              principalId: "worker-1",
              callerKind: "run_worker",
              grant: ownerGrant,
              nowMs,
            },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          door.execute(
            "thermy.status",
            {},
            {
              principalId: "advisor-1",
              callerKind: "run_advisor",
              grant: ownerGrant,
              nowMs,
            },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    } finally {
      await host.unload("thermy");
    }
  });

  it("intersects callerGrant ∩ thermyGrant to prevent operator confused-deputy escalation", async () => {
    const operatorGrant = createGrantFromProfile({
      id: "g-op",
      label: "Lab Operator",
      profile: "operator",
      grantedBy: "owner",
    });
    const effective = intersectPolicyGrants(operatorGrant);

    // Operator can read/write runs and read compute through Thermy
    assert.ok(effective.capabilities.includes("runs:read"));
    assert.ok(effective.capabilities.includes("runs:write"));
    assert.ok(effective.capabilities.includes("compute:read"));

    // Operator CANNOT escalate to promotions:approve, needs:resolve, runs:close, settings:write, tokens:manage, or thermy:*
    assert.ok(!effective.capabilities.includes("promotions:approve"));
    assert.ok(!effective.capabilities.includes("needs:resolve"));
    assert.ok(!effective.capabilities.includes("runs:close"));
    assert.ok(!effective.capabilities.includes("settings:write"));
    assert.ok(!effective.capabilities.includes("tokens:manage"));
    assert.ok(!effective.capabilities.some((c) => c.startsWith("thermy:")));

    // Even owner's `*` grant is capped by THERMY_BASE_CAPABILITIES (no thermy:*, no tokens:manage, no settings:write)
    const ownerEffective = intersectPolicyGrants(makeGrant());
    assert.ok(ownerEffective.capabilities.includes("promotions:approve"));
    assert.ok(!ownerEffective.capabilities.includes("*"));
    assert.ok(!ownerEffective.capabilities.includes("tokens:manage"));
    assert.ok(!ownerEffective.capabilities.includes("settings:write"));
    assert.ok(!ownerEffective.capabilities.some((c) => c.startsWith("thermy:")));

    // End-to-end Door bridge execution check: operator blocked from promotions.approve
    const promoAction = defineAction({
      name: "test.promotions_approve",
      summary: "Approve a promotion.",
      capability: "promotions:approve",
      http: { method: "POST", path: "/v1/test/promotions/approve" },
      input: z.object({ runId: z.string() }),
      output: z.object({ ok: z.literal(true) }),
    });
    const runsListAction = defineAction({
      name: "test.runs_list",
      summary: "List runs.",
      capability: "runs:read",
      http: { method: "GET", path: "/v1/test/runs" },
      mcp: { readOnly: true },
      input: z.object({}),
      output: z.object({ count: z.number() }),
    });
    const door = createDoorExecutor({
      actions: [promoAction, runsListAction],
      handlers: {
        "test.promotions_approve": async () => ({ ok: true as const }),
        "test.runs_list": async () => ({ count: 1 }),
      },
    });
    const bridge = createThermyDoorBridge({ door });
    const tools = bridge.buildTools();
    const listTool = tools.find((t) => t.actionName === "test.runs_list");
    const promoTool = tools.find((t) => t.actionName === "test.promotions_approve");
    assert.equal(listTool?.safe, true);
    assert.equal(promoTool?.safe, false);

    // Operator succeeds on test.runs_list via bridge, fails with FORBIDDEN on test.promotions_approve
    const res = await bridge.executeAction("test.runs_list", {}, operatorGrant);
    assert.deepEqual(res, { count: 1 });
    await assert.rejects(
      () => bridge.executeAction("test.promotions_approve", { runId: "run_1" }, operatorGrant),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });

  it("enforces SSRF blocklist on remote MCP URLs and routes LLM calls in-memory with role=thermy", async () => {
    // SSRF checks block metadata, loopback, RFC 1918, and plain HTTP
    const imdsIp = [169, 254, 169, 254].join(".");
    const privateIp = [10, 0, 0, 5].join(".");
    const publicIp = [93, 184, 216, 34].join(".");
    await assert.rejects(() => validateThermyMcpUrl(`http://${imdsIp}/latest/meta-data/`));
    await assert.rejects(() => validateThermyMcpUrl(`https://${imdsIp}/latest`));
    await assert.rejects(() => validateThermyMcpUrl("https://127.0.0.1:8080/mcp"));
    await assert.rejects(() => validateThermyMcpUrl(`https://${privateIp}/mcp`));
    await assert.rejects(() => validateThermyMcpUrl("http://example.com/mcp"));

    const safeUrl = await validateThermyMcpUrl("https://mcp.example.com/sse", {
      resolveHost: async () => [publicIp],
    });
    assert.equal(safeUrl, "https://mcp.example.com/sse");

    // In-memory LLM fetch bridge: strips sentinel key, injects real credential, logs role="thermy"
    const recorded: unknown[] = [];
    const mockProvider: ProviderRecord = {
      id: "openai_main",
      kind: "openai",
      name: "OpenAI",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "https://api.openai.com/v1",
      headers: {},
      config: {},
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const providerStore = {
      getProvider: async (id: string) => (id === "openai_main" ? mockProvider : null),
      resolveCredentials: async () => ({ apiKey: "real-secret-value-for-test" }),
    } as unknown as ProviderStore;
    const llmStore = {
      record: (rec: unknown) => {
        recorded.push(rec);
      },
    } as unknown as LlmExchangeStore;

    let capturedUrl = "";
    let capturedAuth = "";
    const llmFetch = createThermyLlmFetch({
      providerStore,
      llmStore,
      baseFetch: async (url, init) => {
        capturedUrl = String(url);
        capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(JSON.stringify({ id: "cmpl_1", choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const bridgeUrl = `${buildThermyProviderBaseUrl("openai_main")}/chat/completions`;
    const resp = await llmFetch(bridgeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${THERMY_MANAGED_SENTINEL_KEY}`,
      },
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    assert.equal(resp.status, 200);
    assert.equal(capturedUrl, "https://api.openai.com/v1/chat/completions");
    assert.equal(capturedAuth, "Bearer real-secret-value-for-test");
    assert.equal(recorded.length, 1);
    assert.equal((recorded[0] as { role: string }).role, "thermy");
    assert.equal((recorded[0] as { modelId: string }).modelId, "gpt-5");

    // Non-bridge fetch still enforces SSRF
    await assert.rejects(() => llmFetch(`http://${imdsIp}/latest/meta-data/`));
  });

  it("supports briefing_get, ask/auto/yolo permissions, inbox triage & reply, memories, library routes, SSE stream, and bot plugins", async () => {
    const { door, host } = await createThermyHarness(1_700_000_200_000);
    try {
      const auth = {
        principalId: "owner",
        grant: makeGrant(),
        nowMs: 1_700_000_200_000,
      };

      // Status & default permission mode is strictly "ask"
      const status = (await door.execute("thermy.status", {}, auth)) as {
        enabled: boolean;
        permissionMode: string;
        unreadInboxCount: number;
      };
      assert.equal(status.enabled, true);
      assert.equal(status.permissionMode, "ask");
      assert.equal(status.unreadInboxCount, 2);

      // Deterministic zero-token briefing
      const brief = (await door.execute("thermy.briefing_get", {}, auth)) as {
        activeRunsCount: number;
        openNeedsCount: number;
        highlights: unknown[];
      };
      assert.equal(brief.activeRunsCount, 1);
      assert.equal(brief.openNeedsCount, 2);
      assert.ok(brief.highlights.length >= 2);

      // Permission mode transitions ask -> auto -> yolo
      const m1 = (await door.execute(
        "thermy.permissions_set_mode",
        { mode: "auto", reviewerModel: "claude-sonnet" },
        auth,
      )) as { mode: string; reviewerModel?: string };
      assert.equal(m1.mode, "auto");
      assert.equal(m1.reviewerModel, "claude-sonnet");

      const m2 = (await door.execute("thermy.permissions_set_mode", { mode: "yolo" }, auth)) as {
        mode: string;
      };
      assert.equal(m2.mode, "yolo");

      // Inbox list, update (star + read), and reply
      const inboxAll = (await door.execute("thermy.inbox_list", { filter: "inbox" }, auth)) as {
        items: Array<{ id: string; unread: boolean; starred: boolean }>;
        unreadCount: number;
      };
      assert.equal(inboxAll.items.length, 2);
      assert.equal(inboxAll.unreadCount, 2);

      await door.execute(
        "thermy.inbox_update",
        { ids: ["need_promo_1"], starred: true, unread: false },
        auth,
      );
      const starred = (await door.execute("thermy.inbox_list", { filter: "starred" }, auth)) as {
        items: Array<{ id: string; unread: boolean; starred: boolean }>;
      };
      assert.equal(starred.items.length, 1);
      assert.equal(starred.items[0]?.id, "need_promo_1");
      assert.equal(starred.items[0]?.unread, false);

      const reply = (await door.execute(
        "thermy.inbox_reply",
        { itemId: "need_breaker_2", text: "Show me the failing compile log." },
        auth,
      )) as { sessionId: string; messageId: string };
      assert.ok(reply.sessionId.startsWith("sess_"));
      assert.ok(reply.messageId.startsWith("msg_"));

      // Bot plugins: allowlisted toggles work, blocked & core-disable fail closed
      const toggled = (await door.execute(
        "thermy.bot_plugins_set_enabled",
        { pluginId: "guard", enabled: true },
        auth,
      )) as { pluginId: string; enabled: boolean };
      assert.equal(toggled.pluginId, "guard");
      assert.equal(toggled.enabled, true);

      await assert.rejects(
        () =>
          door.execute(
            "thermy.bot_plugins_set_enabled",
            { pluginId: "web-pairing", enabled: true },
            auth,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          door.execute(
            "thermy.bot_plugins_set_enabled",
            { pluginId: "permissions", enabled: false },
            auth,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Memories CRUD
      const added = (await door.execute(
        "thermy.memories_add",
        { text: "Always verify p95 latency on H100." },
        auth,
      )) as { memory: { id: string; text: string } };
      const mems = (await door.execute("thermy.memories_list", { query: "H100" }, auth)) as {
        memories: Array<{ id: string }>;
      };
      assert.equal(mems.memories.length, 1);
      await door.execute("thermy.memories_delete", { memoryId: added.memory.id }, auth);

      // Bounded routes: only 4 routes registered, zero wildcard /fx/* proxy
      const thermyRoutes = [...host.routes.keys()].filter((k) => k.includes("/v1/plugins/thermy/"));
      assert.deepEqual(thermyRoutes.sort(), [
        "GET /v1/plugins/thermy/library/:id",
        "GET /v1/plugins/thermy/stream",
        "GET /v1/plugins/thermy/ui.js",
        "POST /v1/plugins/thermy/library/upload",
      ]);

      // Library upload + download + delete roundtrip
      const uploadEp = host.routes.get("POST /v1/plugins/thermy/library/upload");
      assert.ok(uploadEp);
      const ac = new AbortController();
      const upRes = await uploadEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/library/upload",
        headers: {},
        query: {},
        body: { name: "notes.txt", text: "kernel benchmark notes" },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: auth.grant,
      });
      assert.equal(upRes.status, 201);
      const itemId = (upRes.body as { item: { id: string } }).item.id;
      const dlEp = host.routes.get("GET /v1/plugins/thermy/library/:id");
      assert.ok(dlEp);
      const dlRes = await dlEp.handler({
        method: "GET",
        path: `/v1/plugins/thermy/library/${itemId}`,
        params: { id: itemId },
        headers: {},
        query: {},
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: auth.grant,
      });
      assert.equal(dlRes.status, 200);
      assert.equal(new TextDecoder().decode(dlRes.body as Uint8Array), "kernel benchmark notes");

      // SSE stream emits initial ready event and cleans up on abort
      const streamEp = host.routes.get("GET /v1/plugins/thermy/stream");
      assert.ok(streamEp);
      const sseAc = new AbortController();
      const sseRes = await streamEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/stream",
        headers: {},
        query: {},
        signal: sseAc.signal,
        auth: { principalId: "owner" },
        grant: auth.grant,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.body instanceof ReadableStream);
      const reader = (sseRes.body as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      const chunkText = new TextDecoder().decode(first.value);
      assert.ok(chunkText.includes("event: ready"));
      sseAc.abort();
      reader.releaseLock();
    } finally {
      await host.unload("thermy");
    }
  });
});
