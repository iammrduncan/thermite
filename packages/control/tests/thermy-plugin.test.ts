import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { createDoorExecutor, defineAction } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import {
  type ControlState,
  createInitialState,
  type NeedResolution,
  type NeedState,
} from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { z } from "zod";
import { createRestHandler } from "../src/door/rest.ts";
import { migrateControlDb } from "../src/index.ts";
import { BUILTIN_BUNDLED_PLUGIN_SLUGS } from "../src/plugins/loader.ts";
import { applyThermyInputDefaults } from "../src/plugins/thermy/src/door-bridge.ts";
import {
  assertNotThermyOrInternalActor,
  buildThermyProviderBaseUrl,
  createFxbotInProcessBackend,
  createFxbotStreamLineTranslator,
  createStubThermyBackend,
  createThermyDoorBridge,
  createThermyLlmFetch,
  createThermyPlugin,
  defaultInboxActions,
  drainFxbotStreamToTurns,
  extractThermyProviderIdFromBaseUrl,
  formatThermyRouteContextPrefix,
  intersectPolicyGrants,
  isAllowedBotPlugin,
  isEnvTruthy,
  mapFxbotTurnToThermyTurn,
  mergeFxbotPluginCatalog,
  resolveBridgePluginDir,
  resolveFxbotSdkVersion,
  resolveProviderBaseUrl,
  resolveThermyOwnerPrincipal,
  seedDefaultBotPluginsForFx,
  stripThermyRouteContextPrefix,
  THERMY_AGENT_PRINCIPAL_ID,
  THERMY_DEFAULT_ENABLED_BOT_PLUGINS,
  THERMY_MANAGED_SENTINEL_KEY,
  THERMY_PLUGIN_MANIFEST,
  ThermyChatPartSchema,
  ThermyChatStepSchema,
  ThermyChatTurnSchema,
  validateBotPluginToggle,
  validateThermyMcpUrl,
} from "../src/plugins/thermy/src/index.ts";
import type { ProviderRecord, ProviderStore } from "../src/providers/store.ts";
import { createPluginSql } from "../src/record/pg.ts";
import type { SecretsStore } from "../src/secrets.ts";
import { runAnalyticsQuery } from "../src/telemetry/analytics.ts";
import type { LlmExchangeStore } from "../src/telemetry/llm-store.ts";
import { createLlmExchangeStore } from "../src/telemetry/llm-store.ts";
import { createTelemetryQueryStore } from "../src/telemetry/store.ts";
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
      "thermite-web",
      "routines",
      "pages",
      "mermaid",
      "soul",
      "vault",
      "dreams",
      "subagents",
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
      "guard",
      "gateways",
      "telegram",
      "discord",
      "console",
      "unknown-plugin",
      "arbitrary-code",
    ]) {
      assert.equal(isAllowedBotPlugin(blocked), false, `expected ${blocked} blocked`);
    }

    // Even an allowlisted name from a non-official third-party repo must be blocked.
    assert.equal(isAllowedBotPlugin("vault", { repo: "evil-org/fxbot-fork" }), false);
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
      resolveHost: async () => [publicIp],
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
        { pluginId: "vault", enabled: true },
        auth,
      )) as { pluginId: string; enabled: boolean };
      assert.equal(toggled.pluginId, "vault");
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

      // Bounded routes: only 15 explicit bounded routes registered, zero wildcard /fx/* proxy
      const thermyRoutes = [...host.routes.keys()].filter((k) => k.includes("/v1/plugins/thermy/"));
      assert.deepEqual(thermyRoutes.sort(), [
        "GET /v1/plugins/thermy/library/:id",
        "GET /v1/plugins/thermy/pages/:id",
        "GET /v1/plugins/thermy/pages/:id/data",
        "GET /v1/plugins/thermy/pages/:id/versions/:n/frame",
        "GET /v1/plugins/thermy/pages/:id/versions/:n/shell",
        "GET /v1/plugins/thermy/stream",
        "GET /v1/plugins/thermy/ui.js",
        "POST /v1/plugins/thermy/library/upload",
        "POST /v1/plugins/thermy/pages/:id/allow",
        "POST /v1/plugins/thermy/pages/:id/restore",
        "POST /v1/plugins/thermy/pages/:id/saved",
        "POST /v1/plugins/thermy/pages/:id/say",
        "POST /v1/plugins/thermy/pages/:id/tick",
        "POST /v1/plugins/thermy/ui/command-result",
        "POST /v1/plugins/thermy/ui/context",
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

  it("respects excludedCapabilities in intersectPolicyGrants and blocks unauthorized permission approvals", async () => {
    const restrictedOwner = makeGrant({
      id: "g-no-promo",
      capabilities: ["*"],
      excludedCapabilities: ["promotions:approve", "runs:*"],
    });
    const effective = intersectPolicyGrants(restrictedOwner);
    assert.ok(!effective.capabilities.includes("promotions:approve"));
    assert.ok(!effective.capabilities.includes("runs:read"));
    assert.ok(!effective.capabilities.includes("runs:write"));
    assert.ok(!effective.capabilities.includes("runs:close"));
    assert.ok(effective.capabilities.includes("compute:read"));
    assert.ok(effective.excludedCapabilities?.includes("promotions:approve"));
    assert.ok(effective.excludedCapabilities?.includes("runs:*"));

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

    // Restricted owner cannot execute or approve excluded capabilities.
    await assert.rejects(
      () => bridge.executeAction("test.promotions_approve", { runId: "r1" }, restrictedOwner),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    assert.throws(
      () => bridge.assertCanApproveTool("thermite_test_promotions_approve", restrictedOwner),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Operator cannot approve promotions:approve (prevents saving always rule for ungranted capability).
    const operatorGrant = createGrantFromProfile({
      id: "g-op-approve",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner",
    });
    assert.throws(
      () => bridge.assertCanApproveTool("thermite_test_promotions_approve", operatorGrant),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    assert.doesNotThrow(() =>
      bridge.assertCanApproveTool("thermite_test_runs_list", operatorGrant),
    );
    // Unknown thermite_* tools fail closed.
    assert.throws(
      () => bridge.assertCanApproveTool("thermite_nonexistent_tool", makeGrant()),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Pre-bound botId fallback works before sessionId is known and clears cleanly on turn end.
    bridge.bindTurnGrant({ messageId: "m1", botId: "bot_1" }, operatorGrant);
    const out = await bridge.executeAction("test.runs_list", {}, { botId: "bot_1", sessionId: "" });
    assert.deepEqual(out, { count: 1 });
    bridge.clearTurnGrant({ messageId: "m1", botId: "bot_1" });
    await assert.rejects(
      () => bridge.executeAction("test.runs_list", {}, { botId: "bot_1", sessionId: "" }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });

  it("loads fxbot-bridge plugin manifest and server.js, wiring Door tools, permissions cards, and cleanup", async () => {
    const bridgeDir = resolveBridgePluginDir();
    const manifest = JSON.parse(readFileSync(`${bridgeDir}/plugin.json`, "utf8")) as {
      name: string;
      extensions: { "sh.fxbot": { server: string; needs: { permissions: { optional: boolean } } } };
    };
    assert.equal(manifest.name, "thermite");
    assert.equal(manifest.extensions["sh.fxbot"].server, "server.js");
    assert.equal(manifest.extensions["sh.fxbot"].needs.permissions.optional, true);

    const serverSource = readFileSync(`${bridgeDir}/server.js`, "utf8");
    assert.equal(/\.\s*(?:route|socket)\s*\(/.test(serverSource), false);

    const promoAction = defineAction({
      name: "promotions.approve",
      summary: "Approve a promotion.",
      capability: "promotions:approve",
      http: { method: "POST", path: "/v1/promotions/approve" },
      input: z.object({ runId: z.string(), attemptId: z.string() }),
      output: z.object({ attemptId: z.string(), runId: z.string(), promoted: z.literal(true) }),
    });
    const runsListAction = defineAction({
      name: "runs.list",
      summary: "List runs.",
      capability: "runs:read",
      http: { method: "GET", path: "/v1/runs" },
      mcp: { readOnly: true },
      input: z.object({}),
      output: z.object({ runs: z.array(z.unknown()) }),
    });
    const door = createDoorExecutor({
      actions: [promoAction, runsListAction],
      handlers: {
        "promotions.approve": async () => ({
          attemptId: "a_1",
          runId: "r_1",
          promoted: true as const,
        }),
        "runs.list": async () => ({ runs: [] }),
      },
    });
    const doorBridge = createThermyDoorBridge({ door });
    const operatorGrant = createGrantFromProfile({
      id: "g-op-bridge",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner",
    });

    const registeredTools: Array<{
      name: string;
      safe?: boolean;
      idempotent: boolean;
      execute: (
        input: unknown,
        call: { bot: string; session: string; messageId: string },
      ) => Promise<unknown>;
    }> = [];
    const hooks = new Map<string, Array<(ev: unknown) => void>>();
    const cardListeners = new Set<(card: unknown) => void>();
    const receivedCards: unknown[] = [];
    let turnEndCalled = false;
    let attachedHandle: unknown = null;
    let detached = false;

    const sym = Symbol.for("thermite.thermy.bridge");
    const g = globalThis as Record<PropertyKey, unknown>;
    g[sym] = {
      doorBridge,
      onAttached: (h: unknown) => {
        attachedHandle = h;
      },
      onDetached: () => {
        detached = true;
      },
      onPermissionCard: (card: unknown) => {
        receivedCards.push(card);
      },
      onTurnEnd: () => {
        turnEndCalled = true;
      },
    };

    const ac = new AbortController();
    try {
      const mod = (await import(`${bridgeDir}/server.js`)) as {
        default: (fx: unknown) => Promise<() => void>;
      };
      const mockPerms = {
        asks: async () => [],
        answer: async () => null,
        on: (fn: (card: unknown) => void) => {
          cardListeners.add(fn);
          return () => cardListeners.delete(fn);
        },
      };
      await mod.default({
        tool: (t: (typeof registeredTools)[number]) => registeredTools.push(t),
        on: (ev: string, fn: (e: unknown) => void) => {
          hooks.set(ev, [...(hooks.get(ev) ?? []), fn]);
        },
        need: (name: string) => (name === "permissions" ? mockPerms : null),
        library: { save: async () => ({}) },
        chats: { newSession: async () => "sess_fx" },
        signal: ac.signal,
      });
    } finally {
      delete g[sym];
    }

    assert.ok(attachedHandle);
    const listTool = registeredTools.find((t) => t.name === "runs_list");
    const promoTool = registeredTools.find((t) => t.name === "promotions_approve");
    assert.ok(listTool);
    assert.ok(promoTool);
    assert.equal(`thermite_${listTool.name}`.length <= 64, true);
    assert.equal(listTool.safe, true);
    assert.equal(promoTool.safe, false);

    // Tool execution enforces callerGrant ∩ thermyGrant cleanly via call context.
    doorBridge.bindTurnGrant({ sessionId: "s_1", messageId: "m_1", botId: "b_1" }, operatorGrant);
    const listRes = await listTool.execute({}, { bot: "b_1", session: "s_1", messageId: "m_1" });
    assert.deepEqual(listRes, { runs: [] });
    await assert.rejects(
      () =>
        promoTool.execute(
          { runId: "r_1", attemptId: "a_1" },
          { bot: "b_1", session: "s_1", messageId: "m_1" },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Permissions card and turn.end events forward cleanly.
    for (const listener of cardListeners) {
      listener({
        id: 7,
        bot: "b_1",
        session: "s_1",
        tool: "thermite_promotions_approve",
        state: "open",
      });
    }
    assert.equal(receivedCards.length, 1);
    for (const fn of hooks.get("turn.end") ?? []) {
      fn({ bot: "b_1", session: "s_1", messageId: "m_1" });
    }
    assert.equal(turnEndCalled, true);

    // Signal abort cleans up permissions listener and marks handle detached.
    ac.abort();
    assert.equal(cardListeners.size, 0);
    assert.equal(detached, true);
  });

  it("hydrates fxbot NDJSON turns and live SSE events with Magnesium TraceStep schema", async () => {
    const ndjson = [
      JSON.stringify({
        cursor: 1,
        type: "turn_start",
        messageId: "msg_1",
        input: "Check run_alpha",
        files: [{ name: "log.txt", type: "text/plain" }],
      }),
      JSON.stringify({
        cursor: 2,
        type: "reasoning_delta",
        messageId: "msg_1",
        delta: "Checking ",
      }),
      JSON.stringify({
        cursor: 3,
        type: "reasoning_delta",
        messageId: "msg_1",
        delta: "run state.",
      }),
      JSON.stringify({
        cursor: 4,
        type: "tool_start",
        messageId: "msg_1",
        id: "call_1",
        name: "thermite_runs_get",
        input: { runId: "run_alpha" },
      }),
      JSON.stringify({
        cursor: 5,
        type: "tool_end",
        messageId: "msg_1",
        id: "call_1",
        name: "thermite_runs_get",
        content: '{"status":"running"}',
        isError: false,
      }),
      JSON.stringify({
        cursor: 6,
        type: "text_delta",
        messageId: "msg_1",
        delta: "Run is healthy.",
      }),
      JSON.stringify({ cursor: 7, type: "turn_end", messageId: "msg_1", stopReason: "end_turn" }),
    ].join("\n");

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${ndjson}\n`));
      },
    });
    const rawTurns = await drainFxbotStreamToTurns(stream, 7);
    assert.equal(rawTurns.length, 1);
    const firstTurn = rawTurns[0];
    assert.ok(firstTurn);
    const hydrated = mapFxbotTurnToThermyTurn(firstTurn);
    assert.equal(hydrated.id, "msg_1");
    assert.equal(hydrated.userText, "Check run_alpha");
    assert.deepEqual(hydrated.files, ["log.txt"]);
    assert.equal(hydrated.reply, "Run is healthy.");
    assert.equal(hydrated.done, true);
    assert.equal(hydrated.steps?.length, 2);
    for (const step of hydrated.steps ?? []) {
      assert.doesNotThrow(() => ThermyChatStepSchema.parse(step));
    }
    assert.equal(hydrated.steps?.[0]?.type, "reasoning");
    assert.equal(hydrated.steps?.[1]?.type, "tool");

    // Legacy incompatible step shape is rejected by ThermyChatStepSchema.
    assert.throws(() => ThermyChatStepSchema.parse({ id: "s1", kind: "tool", label: "Legacy" }));

    // Live SSE line translator emits UI-compatible turn/step/delta/done events with durationMs.
    let clockMs = 1000;
    const translate = createFxbotStreamLineTranslator(() => clockMs);
    const evStart = translate("sess_1", {
      type: "turn_start",
      messageId: "msg_2",
      input: "Hi",
    });
    assert.equal(evStart[0]?.event, "turn");
    assert.equal((evStart[0]?.data.turn as { id?: string } | undefined)?.id, "msg_2");

    const evToolStart = translate("sess_1", {
      type: "tool_start",
      messageId: "msg_2",
      id: "c1",
      name: "thermite_runs_list",
    });
    assert.equal(evToolStart[0]?.event, "step");
    clockMs = 1250;
    const evToolEnd = translate("sess_1", {
      type: "tool_end",
      messageId: "msg_2",
      id: "c1",
      name: "thermite_runs_list",
      content: "[]",
      isError: false,
    });
    const endedStep = evToolEnd[0]?.data.step as {
      type: string;
      done: boolean;
      durationMs: number;
    };
    assert.equal(endedStep.type, "tool");
    assert.equal(endedStep.done, true);
    assert.equal(endedStep.durationMs, 250);

    const evEnd = translate("sess_1", {
      type: "turn_end",
      messageId: "msg_2",
      stopReason: "end_turn",
    });
    assert.equal(
      evEnd.some((e) => e.event === "turn" && (e.data.turn as { done: boolean }).done),
      true,
    );
    assert.equal(
      evEnd.some((e) => e.event === "done"),
      true,
    );

    // Interleaved reasoning -> tool -> intermediate text -> reasoning -> tool -> final text preserves ordered parts & \n\n reply spacing
    const interleavedNdjson = [
      JSON.stringify({ cursor: 1, type: "turn_start", messageId: "msg_i", input: "Diagnose" }),
      JSON.stringify({
        cursor: 2,
        type: "reasoning_delta",
        messageId: "msg_i",
        delta: "Check run.",
      }),
      JSON.stringify({
        cursor: 3,
        type: "tool_start",
        messageId: "msg_i",
        id: "t1",
        name: "thermite_runs_get",
        input: { runId: "r1" },
      }),
      JSON.stringify({
        cursor: 4,
        type: "tool_end",
        messageId: "msg_i",
        id: "t1",
        name: "thermite_runs_get",
        content: "{}",
        isError: false,
      }),
      JSON.stringify({
        cursor: 5,
        type: "text_delta",
        messageId: "msg_i",
        delta: "Run is paused. ",
      }),
      JSON.stringify({
        cursor: 6,
        type: "text_delta",
        messageId: "msg_i",
        delta: "Checking logs next.",
      }),
      JSON.stringify({
        cursor: 7,
        type: "reasoning_delta",
        messageId: "msg_i",
        delta: "Inspect stderr.",
      }),
      JSON.stringify({
        cursor: 8,
        type: "tool_start",
        messageId: "msg_i",
        id: "t2",
        name: "thermite_logs_query",
        input: { runId: "r1" },
      }),
      JSON.stringify({
        cursor: 9,
        type: "tool_end",
        messageId: "msg_i",
        id: "t2",
        name: "thermite_logs_query",
        content: "[]",
        isError: false,
      }),
      JSON.stringify({
        cursor: 10,
        type: "text_delta",
        messageId: "msg_i",
        delta: "Found the regex bug.",
      }),
      JSON.stringify({
        cursor: 11,
        type: "turn_end",
        messageId: "msg_i",
        stopReason: "end_turn",
      }),
    ].join("\n");

    const interleavedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${interleavedNdjson}\n`));
      },
    });
    const rawInterleaved = await drainFxbotStreamToTurns(interleavedStream, 11);
    const hydratedInterleaved = mapFxbotTurnToThermyTurn(rawInterleaved[0]!);
    assert.doesNotThrow(() => ThermyChatTurnSchema.parse(hydratedInterleaved));
    assert.equal(hydratedInterleaved.steps?.length, 4);
    assert.deepEqual(
      hydratedInterleaved.parts?.map((p) => p.type),
      ["reasoning", "tool", "text", "reasoning", "tool", "text"],
    );
    for (const part of hydratedInterleaved.parts ?? []) {
      assert.doesNotThrow(() => ThermyChatPartSchema.parse(part));
    }
    assert.equal(
      hydratedInterleaved.reply,
      "Run is paused. Checking logs next.\n\nFound the regex bug.",
    );

    // Live translator matches hydrated interleaved parts & \n\n boundary spacing
    const liveTranslate = createFxbotStreamLineTranslator(() => 2000);
    let finalLiveTurn: Record<string, unknown> | undefined;
    for (const line of interleavedNdjson.split("\n")) {
      const evs = liveTranslate("sess_i", JSON.parse(line) as Record<string, unknown>);
      for (const ev of evs) {
        if (ev.event === "turn" && (ev.data.turn as { done?: boolean }).done) {
          finalLiveTurn = ev.data.turn as Record<string, unknown>;
        }
      }
    }
    assert.ok(finalLiveTurn);
    assert.doesNotThrow(() => ThermyChatTurnSchema.parse(finalLiveTurn));
    assert.deepEqual(
      (finalLiveTurn.parts as Array<{ type: string }>).map((p) => p.type),
      ["reasoning", "tool", "text", "reasoning", "tool", "text"],
    );
    assert.equal(finalLiveTurn.reply, "Run is paused. Checking logs next.\n\nFound the regex bug.");
  });

  it("handles /models locally, preserves Anthropic thinking signatures + OAuth Bearer, supports chatgpt_plan/grok_plan/vertex, blocks SSRF redirects, and enforces dailySpendCapUsd", async () => {
    const publicIp = [93, 184, 216, 34].join(".");
    const imdsIp = [169, 254, 169, 254].join(".");
    const recorded: Array<Record<string, unknown>> = [];
    let upstreamCalls = 0;

    const providers = new Map<string, ProviderRecord>([
      [
        "anth_oauth",
        {
          id: "anth_oauth",
          kind: "anthropic",
          name: "Anthropic OAuth",
          authKind: "claude_subscription",
          apiShape: "anthropic_messages",
          baseUrl: "https://api.anthropic.com",
          headers: {},
          config: { defaultModel: "claude-sonnet-4-5" },
          enabled: true,
          hasSecret: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      [
        "codex_plan",
        {
          id: "codex_plan",
          kind: "openai-chatgpt",
          name: "ChatGPT Plan",
          authKind: "chatgpt_plan",
          apiShape: "plan",
          baseUrl: null,
          headers: {},
          config: { defaultModel: "gpt-6.2-sol" },
          enabled: true,
          hasSecret: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      [
        "grok_sub",
        {
          id: "grok_sub",
          kind: "grok",
          name: "Grok Plan",
          authKind: "grok_plan",
          apiShape: "plan",
          baseUrl: null,
          headers: {},
          config: { defaultModel: "grok-3" },
          enabled: true,
          hasSecret: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      [
        "vertex_main",
        {
          id: "vertex_main",
          kind: "vertex",
          name: "Vertex AI",
          authKind: "service_account",
          apiShape: "openai_chat",
          baseUrl: null,
          headers: {},
          config: {
            projectId: "demo-proj",
            location: "us-central1",
            defaultModel: "google/gemini-2.5-pro",
          },
          enabled: true,
          hasSecret: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    ]);

    // Vertex baseUrl resolves cleanly without throwing VALIDATION_ERROR.
    const vertexProvider = providers.get("vertex_main");
    assert.ok(vertexProvider);
    assert.equal(
      resolveProviderBaseUrl(vertexProvider),
      "https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/endpoints/openapi",
    );

    const providerStore = {
      getProvider: async (id: string) => providers.get(id) ?? null,
      resolveCredentials: async (id: string) => {
        if (id === "anth_oauth") return { accessToken: "oauth-token-123" };
        if (id === "codex_plan") return { accessToken: "codex-tok", accountId: "acct_codex_9" };
        if (id === "grok_sub") return { accessToken: "grok-tok", accountId: "uid_grok_7" };
        return { accessToken: "vertex-tok" };
      },
    } as unknown as ProviderStore;

    const llmStore = {
      record: (rec: Record<string, unknown>) => {
        recorded.push(rec);
      },
      flush: async () => undefined,
    } as unknown as LlmExchangeStore;

    const capturedAnthReqs: Array<{
      url: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    const capturedPlanReqs: Array<{
      url: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    let currentCap: number | null = null;
    let spentToday = 0;

    let clockMs = 1_700_000_000_000;
    const llmFetch = createThermyLlmFetch({
      providerStore,
      llmStore,
      resolveHost: async () => [publicIp],
      getEffort: async () => "medium",
      getDailySpendCapUsd: async () => currentCap,
      getDailySpendUsd: async () => spentToday,
      now: () => clockMs,
      baseFetch: async (url, init) => {
        upstreamCalls += 1;
        const u = String(url);
        const h = new Headers(init?.headers);

        // Redirect test targets
        if (u === "https://redirect.example.com/mcp") {
          return new Response(null, {
            status: 302,
            headers: { location: `http://${imdsIp}/latest/meta-data/` },
          });
        }
        if (u === "https://api.anthropic.com/v1/messages") {
          const parsedBody = JSON.parse(
            typeof init?.body === "string"
              ? init.body
              : new TextDecoder().decode(init?.body as Uint8Array),
          ) as Record<string, unknown>;
          capturedAnthReqs.push({ url: u, headers: h, body: parsedBody });
          clockMs += 50;
          const sse = [
            `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_a1", model: "claude-sonnet-4-5", usage: { input_tokens: 120, cache_read_input_tokens: 40 } } })}`,
            `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })}`,
            `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } })}`,
            `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_preserved_xyz" } })}`,
            `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
            `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "thermite_runs_list" } })}`,
            `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
            `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } })}`,
            `data: ${JSON.stringify({ type: "message_stop" })}`,
          ].join("\n\n");
          return new Response(`${sse}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (
          u === "https://chatgpt.com/backend-api/codex/responses" ||
          u === "https://cli-chat-proxy.grok.com/v1/responses"
        ) {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          capturedPlanReqs.push({ url: u, headers: h, body: parsedBody });
          clockMs += 40;
          const sse = [
            `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", model: parsedBody.model } })}`,
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello from plan" })}`,
            `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 200, output_tokens: 50, input_tokens_details: { cached_tokens: 25 }, output_tokens_details: { reasoning_tokens: 10 } } } })}`,
          ].join("\n\n");
          return new Response(`${sse}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    // 1. GET .../models returns locally with 0 upstream calls and 0 telemetry rows.
    const modelsRes = await llmFetch(`${buildThermyProviderBaseUrl("anth_oauth")}/models`, {
      method: "GET",
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as { object: string; data: Array<{ id: string }> };
    assert.equal(modelsJson.object, "list");
    assert.equal(modelsJson.data[0]?.id, "claude-sonnet-4-5");
    assert.equal(upstreamCalls, 0);
    assert.equal(recorded.length, 0);

    // 2. Anthropic OAuth Bearer preserved + thinking signature survives into turn 2!
    const anthUrl = `${buildThermyProviderBaseUrl("anth_oauth")}/chat/completions`;
    const r1 = await llmFetch(anthUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${THERMY_MANAGED_SENTINEL_KEY}`,
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "List runs" }],
      }),
    });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.equal(capturedAnthReqs[0]?.headers.get("authorization"), "Bearer oauth-token-123");
    assert.equal(capturedAnthReqs[0]?.headers.get("x-api-key"), null);

    const r2 = await llmFetch(anthUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        messages: [
          { role: "user", content: "List runs" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "toolu_1",
                type: "function",
                function: { name: "thermite_runs_list", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "toolu_1", content: "[]" },
        ],
      }),
    });
    await r2.text();
    const secondMessages = capturedAnthReqs[1]?.body.messages as Array<{
      role: string;
      content: Array<{ type: string; signature?: string }>;
    }>;
    const assistantMsg = secondMessages.find((m) => m.role === "assistant");
    assert.ok(
      assistantMsg?.content.some(
        (b) => b.type === "thinking" && b.signature === "sig_preserved_xyz",
      ),
      "expected persisted Anthropic thinking signature across turns",
    );

    // 3. chatgpt_plan + grok_plan use Responses API + plan headers, pass explicit strict: false
    // on non-strict tools (preventing Responses API strict-mode dummy-string coercion), and capture SSE telemetry.
    const codexRes = await llmFetch(
      `${buildThermyProviderBaseUrl("codex_plan")}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6.2-sol",
          messages: [{ role: "user", content: "Hi" }],
          tools: [
            {
              type: "function",
              function: {
                name: "thermite_logs_query",
                description: "Query logs",
                parameters: {
                  type: "object",
                  properties: {
                    q: { type: "string" },
                    jobId: { type: "string", minLength: 1 },
                  },
                },
              },
            },
            {
              type: "function",
              function: {
                name: "strict_example",
                description: "Explicit strict tool",
                strict: true,
                parameters: { type: "object", properties: {} },
              },
            },
          ],
        }),
      },
    );
    const codexSse = await codexRes.text();
    assert.ok(codexSse.includes("Hello from plan"));
    assert.equal(capturedPlanReqs[0]?.url, "https://chatgpt.com/backend-api/codex/responses");
    assert.equal(capturedPlanReqs[0]?.headers.get("chatgpt-account-id"), "acct_codex_9");
    const codexTools = capturedPlanReqs[0]?.body.tools as
      | Array<{ name: string; strict?: boolean }>
      | undefined;
    assert.equal(codexTools?.[0]?.name, "thermite_logs_query");
    assert.equal(
      codexTools?.[0]?.strict,
      false,
      "Responses API tools must explicitly pass strict: false unless opted in",
    );
    assert.equal(codexTools?.[1]?.name, "strict_example");
    assert.equal(codexTools?.[1]?.strict, true);
    const codexTelemetry = recorded.at(-1);
    assert.equal(codexTelemetry?.modelId, "gpt-6.2-sol");
    assert.equal(codexTelemetry?.tokensIn, 200);
    assert.equal(codexTelemetry?.tokensOut, 50);
    assert.equal(codexTelemetry?.cacheReadTokens, 25);
    assert.equal(codexTelemetry?.reasoningTokens, 10);
    assert.equal(codexTelemetry?.stopReason, "stop");

    const grokRes = await llmFetch(`${buildThermyProviderBaseUrl("grok_sub")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "grok-3",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });
    await grokRes.text();
    assert.equal(capturedPlanReqs[1]?.url, "https://cli-chat-proxy.grok.com/v1/responses");
    assert.equal(capturedPlanReqs[1]?.headers.get("x-userid"), "uid_grok_7");
    assert.equal(capturedPlanReqs[1]?.headers.get("x-grok-user-id"), "uid_grok_7");

    // 4. SSRF redirect to IMDS is blocked on non-bridge GET & POST.
    await assert.rejects(
      () => llmFetch("https://redirect.example.com/mcp", { method: "GET" }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        llmFetch("https://redirect.example.com/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0" }),
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // 5. dailySpendCapUsd rejects with RATE_LIMITED (429) once reached.
    currentCap = 0.25;
    spentToday = 0.3;
    const callsBeforeCap = upstreamCalls;
    await assert.rejects(
      () =>
        llmFetch(`${buildThermyProviderBaseUrl("codex_plan")}/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model: "gpt-6.2-sol", messages: [] }),
        }),
      (err) => isThermiteError(err) && err.code === "RATE_LIMITED" && err.status === 429,
    );
    assert.equal(upstreamCalls, callsBeforeCap);
  });

  it("fails closed when SecretsStore.deriveSubkey is missing in FxbotInProcessBackend", async () => {
    const door = createDoorExecutor({ actions: [], handlers: {} });
    const badBackend = createFxbotInProcessBackend({
      databaseUrl: "postgres://invalid:invalid@127.0.0.1:1/unused",
      secrets: {
        get: async () => null,
        set: async () => undefined,
        forPlugin: () => ({ get: async () => null, set: async () => undefined }),
      } as unknown as SecretsStore,
      llmBridge: {
        providerStore: {
          getProvider: async () => null,
          resolveCredentials: async () => ({}),
        } as unknown as ProviderStore,
      },
      doorBridge: createThermyDoorBridge({ door }),
    });
    const status = await badBackend.status("owner");
    assert.equal(status.ready, false);
    assert.match(status.degradedReason ?? "", /deriveSubkey/);
    await assert.rejects(
      () => badBackend.listSessions("owner"),
      (err) => isThermiteError(err) && err.code === "INTERNAL",
    );

    // MCP enable checks URL SSRF BEFORE package allowlist, and Browse catalog merges uninstalled plugins.
    const publicIp = [93, 184, 216, 34].join(".");
    const imdsIp = [169, 254, 169, 254].join(".");
    const installedList = [
      {
        id: "p_perm",
        name: "permissions",
        kind: "package" as const,
        enabled: true,
        status: "running",
      },
      {
        id: "p_bridge",
        name: "thermite",
        kind: "package" as const,
        enabled: true,
        status: "running",
      },
      {
        id: "mcp_ok",
        name: "custom-mcp-docs",
        kind: "mcp" as const,
        enabled: false,
        status: "disabled",
        url: "https://mcp.example.com/sse",
      },
      {
        id: "mcp_bad",
        name: "evil-mcp",
        kind: "mcp" as const,
        enabled: false,
        status: "disabled",
        url: `https://${imdsIp}/latest/meta-data`,
      },
    ];
    const merged = mergeFxbotPluginCatalog(installedList);
    assert.equal(merged.find((p) => p.name === "Thermite Bridge")?.installed, true);
    assert.equal(merged.find((p) => p.id === "vault")?.installed, false);
    assert.equal(merged.find((p) => p.id === "vault")?.status, "available");
    assert.equal(
      merged.find((p) => p.id === "guard"),
      undefined,
    );
    assert.equal(
      merged.find((p) => p.id === "console"),
      undefined,
    );
    assert.equal(
      merged.find((p) => p.id === "discord"),
      undefined,
    );
    assert.equal(
      merged.find((p) => p.id === "telegram"),
      undefined,
    );
    assert.equal(
      merged.find((p) => p.id === "gateways"),
      undefined,
    );
    assert.equal(merged.find((p) => p.id === "mcp_ok")?.kind, "mcp");

    const allowedMcp = await validateBotPluginToggle("mcp_ok", true, installedList, {
      resolveHost: async () => [publicIp],
    });
    assert.equal(allowedMcp.id, "mcp_ok");
    await assert.rejects(
      () => validateBotPluginToggle("mcp_bad", true, installedList),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => validateBotPluginToggle("thermite-bridge", false, installedList),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });

  it("emits only valid NeedResolution inbox actions, filters resolved items from inbox, degrades on 0 providers, preserves installed plugins on disable, isolates session_owners, allows 5 MiB upload via REST, and parses isEnvTruthy", async () => {
    // 1. Valid NeedResolution actions across every NeedState kind (zero "reject" or "acknowledge")
    const validResolutions = new Set<NeedResolution>([
      "approve",
      "decline",
      "override",
      "resume",
      "dismiss",
    ]);
    const kinds: NeedState["kind"][] = [
      "approval",
      "audit_hold",
      "audit_timeout",
      "infra_paused",
      "build_loop",
      "goal_stalled",
      "worker_blocked",
      "planner_failed",
      "research_oscillation",
      "research_question_proposal",
    ];
    for (const kind of kinds) {
      const actions = defaultInboxActions({
        needId: `n_${kind}`,
        runId: "run_1",
        kind,
        scope: kind === "worker_blocked" ? { goalId: "g1" } : {},
        status: "open",
        summary: kind,
        openedAt: 1,
      });
      assert.ok(actions.length > 0);
      for (const act of actions) {
        assert.ok(
          validResolutions.has(act.resolution),
          `invalid resolution "${act.resolution}" for kind "${kind}"`,
        );
      }
    }

    // 2. isEnvTruthy accepts 1|true|yes (case-insensitive)
    assert.equal(isEnvTruthy("1"), true);
    assert.equal(isEnvTruthy("true"), true);
    assert.equal(isEnvTruthy("TRUE"), true);
    assert.equal(isEnvTruthy("yes"), true);
    assert.equal(isEnvTruthy(" YES "), true);
    assert.equal(isEnvTruthy("0"), false);
    assert.equal(isEnvTruthy("false"), false);
    assert.equal(isEnvTruthy("no"), false);
    assert.equal(isEnvTruthy(undefined), false);

    // 3. 0-provider degraded status + fallback to defaultModel when configured + inbox open filter + session isolation + installed tracking
    const nowMs = 1_700_000_200_000;
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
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

    let mockProviders: ProviderRecord[] = [];
    const providerStore = {
      listProviders: async () => mockProviders,
      getWorkspaceDefaultProviderId: async () => mockProviders[0]?.id ?? null,
    } as unknown as ProviderStore;

    const sample = makeSampleState();
    const stateWithResolved: ControlState = {
      ...sample,
      needs: {
        ...sample.needs,
        need_done_3: {
          needId: "need_done_3",
          runId: "run_alpha",
          kind: "approval",
          scope: {},
          status: "resolved",
          resolution: "approve",
          summary: "Already resolved promotion",
          openedAt: 1_700_000_060_000,
        },
      },
    };
    const backend = createStubThermyBackend({ now: () => nowMs });
    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => stateWithResolved,
      providerStore,
      backend,
      now: () => nowMs,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const ownerAuth = { principalId: "owner", grant: makeGrant(), nowMs };
      const bobAuth = { principalId: "user:bob", grant: makeGrant(), nowMs };

      // 0 providers -> ready: false with degradedReason
      const status0 = (await door.execute("thermy.status", {}, ownerAuth)) as {
        ready: boolean;
        degradedReason?: string;
        model?: string;
      };
      assert.equal(status0.ready, false);
      assert.equal(
        status0.degradedReason,
        "Connect a model provider in Setup › Providers to start chatting.",
      );

      // 1 enabled provider -> ready: true + fallback defaultModel
      mockProviders = [
        {
          id: "prov_1",
          kind: "openai",
          name: "OpenAI",
          authKind: "api_key",
          apiShape: "openai_chat",
          baseUrl: "https://api.openai.com/v1",
          headers: {},
          config: { defaultModel: "gpt-5" },
          enabled: true,
          hasSecret: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ];
      const status1 = (await door.execute("thermy.status", {}, ownerAuth)) as {
        ready: boolean;
        degradedReason?: string;
        model?: string;
        providerId?: string;
      };
      assert.equal(status1.ready, true);
      assert.equal(status1.degradedReason, undefined);
      assert.equal(status1.model, "gpt-5");
      assert.equal(status1.providerId, "prov_1");

      // inbox_list(filter: "inbox") excludes resolved needs even with archived=false overlay
      await door.execute(
        "thermy.inbox_update",
        { ids: ["need_done_3"], archived: false, unread: true },
        ownerAuth,
      );
      const inbox = (await door.execute("thermy.inbox_list", { filter: "inbox" }, ownerAuth)) as {
        items: Array<{ id: string; status: string }>;
      };
      assert.equal(
        inbox.items.some((i) => i.id === "need_done_3"),
        false,
      );

      // StubThermyBackend tracks installed separately from enabled (disabling keeps installed: true)
      await door.execute(
        "thermy.bot_plugins_set_enabled",
        { pluginId: "vault", enabled: true },
        ownerAuth,
      );
      await door.execute(
        "thermy.bot_plugins_set_enabled",
        { pluginId: "vault", enabled: false },
        ownerAuth,
      );
      const pluginsRes = (await door.execute("thermy.bot_plugins_list", {}, ownerAuth)) as {
        plugins: Array<{ id: string; installed: boolean; enabled: boolean; status: string }>;
      };
      const vault = pluginsRes.plugins.find((p) => p.id === "vault");
      assert.equal(vault?.installed, true);
      assert.equal(vault?.enabled, false);
      assert.equal(vault?.status, "disabled");

      // session_owners enforces principal isolation + attachment upload & send roundtrip
      const sent = (await door.execute(
        "thermy.send",
        {
          text: "Inspect attachment",
          files: [{ id: "lib_1", name: "report.md", type: "text/markdown" }],
        },
        ownerAuth,
      )) as { sessionId: string };
      await assert.rejects(
        () => door.execute("thermy.session_get", { sessionId: sent.sessionId }, bobAuth),
        (err) => isThermiteError(err) && err.code === "NOT_FOUND",
      );
      await assert.rejects(
        () => door.execute("thermy.send", { sessionId: sent.sessionId, text: "hijack" }, bobAuth),
        (err) => isThermiteError(err) && err.code === "NOT_FOUND",
      );

      // REST /v1/plugins/thermy/library/upload accepts payloads > 2 MiB (e.g. 2.5 MiB raw -> ~3.3 MiB JSON)
      const rest = createRestHandler({
        door,
        sql: baseSql,
        pluginHost: host,
        natsUrl: "nats://127.0.0.1:4222",
        wsFallbackUrl: "ws://127.0.0.1:8800/nats",
        noAuthLoopback: true,
        now: () => nowMs,
      });
      const bigRaw = Buffer.alloc(2_500_000, 0x61); // 2.5 MiB raw -> ~3.33 MiB base64 JSON (> 2 MiB MAX_BODY)
      const jsonPayload = JSON.stringify({
        name: "large.txt",
        contentType: "text/plain",
        contentBase64: bigRaw.toString("base64"),
      });
      const req = Object.assign(Readable.from([Buffer.from(jsonPayload, "utf8")]), {
        method: "POST",
        url: "/v1/plugins/thermy/library/upload",
        headers: { "content-type": "application/json", host: "127.0.0.1:8800" },
        socket: { remoteAddress: "127.0.0.1" },
      });
      let resStatus = 0;
      const chunks: Buffer[] = [];
      const res = {
        statusCode: 200,
        setHeader: () => undefined,
        writeHead: (code: number) => {
          resStatus = code;
        },
        write: (c: Buffer | string) => {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          return true;
        },
        end: (c?: Buffer | string) => {
          if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        },
        on: () => undefined,
      };
      await rest(req as never, res as never);
      assert.equal(resStatus, 201);
      const parsedUp = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        item: { sizeBytes: number };
      };
      assert.equal(parsedUp.item.sizeBytes, 2_500_000);
    } finally {
      await host.unload("thermy");
    }
  });

  it("auto-syncs default provider, canonicalizes owner principals, strips [Context:] prefix, maps reviewer providers, cleans stale placeholder sessions, and enforces DNS checks with baseFetch", async () => {
    // 1. Canonical single-owner principal unification + multi-user isolation (#119 H3)
    const ownerGrant = makeGrant({ principalKind: "owner_session", capabilities: ["*"] });
    const operatorGrant = createGrantFromProfile({
      id: "g-op",
      label: "Op",
      profile: "operator",
      grantedBy: "owner",
    });
    assert.equal(resolveThermyOwnerPrincipal(undefined, ownerGrant), "owner");
    assert.equal(resolveThermyOwnerPrincipal("owner", ownerGrant), "owner");
    assert.equal(resolveThermyOwnerPrincipal("owner:admin", ownerGrant), "owner");
    assert.equal(resolveThermyOwnerPrincipal("owner:loopback", ownerGrant), "owner");
    assert.equal(resolveThermyOwnerPrincipal("token:cli-owner-1", ownerGrant), "owner");
    assert.equal(resolveThermyOwnerPrincipal("token:op-1", operatorGrant), "token:op-1");
    assert.equal(resolveThermyOwnerPrincipal("user:bob", ownerGrant), "user:bob");
    assert.equal(resolveThermyOwnerPrincipal("operator:alice", operatorGrant), "operator:alice");

    // 2. Reviewer provider virtual bridge URL round-trip (#120 M2)
    const bridgeUrl = buildThermyProviderBaseUrl("prov/anthropic+1");
    assert.equal(extractThermyProviderIdFromBaseUrl(bridgeUrl), "prov/anthropic+1");
    assert.equal(extractThermyProviderIdFromBaseUrl("https://api.openai.com/v1"), undefined);

    // 3. [Context: ...] prefix stripping + real fxbot StreamLine translation (#119 H2, L6)
    const prefixedInput = "[Context: path=#/runs/run_1 runId=run_1]\nExplain this plateau";
    assert.equal(stripThermyRouteContextPrefix(prefixedInput), "Explain this plateau");
    let fakeNow = 1_700_000_500_000;
    const translate = createFxbotStreamLineTranslator(() => fakeNow);
    const evStart = translate("sess_real", {
      type: "turn_start",
      messageId: "msg_1",
      input: prefixedInput,
    });
    assert.equal(evStart.length, 1);
    assert.equal(evStart[0]?.event, "turn");
    const startTurn = (evStart[0]?.data as { turn?: { id: string; userText?: string } } | undefined)
      ?.turn;
    assert.equal(startTurn?.id, "msg_1");
    assert.equal(startTurn?.userText, "Explain this plateau");
    const evReason = translate("sess_real", {
      type: "reasoning_delta",
      messageId: "msg_1",
      delta: "Checking runs",
    });
    assert.equal(evReason[0]?.event, "step");
    const evToolStart = translate("sess_real", {
      type: "tool_start",
      messageId: "msg_1",
      id: "call_1",
      name: "thermite_runs_list",
      input: {},
    });
    assert.equal(evToolStart[0]?.event, "step");
    fakeNow += 42;
    const evToolEnd = translate("sess_real", {
      type: "tool_end",
      messageId: "msg_1",
      id: "call_1",
      name: "thermite_runs_list",
      content: '{"runs":[]}',
      isError: false,
    });
    assert.equal(evToolEnd[0]?.event, "step");
    const endStep = (evToolEnd[0]?.data as { step?: { durationMs?: number } } | undefined)?.step;
    assert.equal(endStep?.durationMs, 42);
    const evDelta = translate("sess_real", {
      type: "text_delta",
      messageId: "msg_1",
      delta: "All clear.",
    });
    assert.equal(evDelta[0]?.event, "delta");
    const evEnd = translate("sess_real", {
      type: "turn_end",
      messageId: "msg_1",
      stopReason: "end_turn",
    });
    assert.deepEqual(
      evEnd.map((e) => e.event),
      ["turn", "done"],
    );
    const mappedTurn = mapFxbotTurnToThermyTurn({
      messageId: "msg_1",
      text: prefixedInput,
      reply: "All clear.",
      done: true,
    });
    assert.equal(mappedTurn.userText, "Explain this plateau");

    // 4. ensureBackendConfigSynced auto-syncs default provider before send/new_session/config_update + cleans superseded placeholder session_owners (#119 C1, M5, #120 H1)
    const nowMs = 1_700_000_500_000;
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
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

    const syncedConfigs: Array<{
      owner: string;
      providerId?: string;
      model?: string;
      effort?: string;
    }> = [];
    const baseStub = createStubThermyBackend({ now: () => nowMs });
    const spyBackend = {
      ...baseStub,
      async syncConfig(
        owner: string,
        cfg: { providerId?: string; model?: string; effort?: string },
      ) {
        syncedConfigs.push({
          owner,
          ...(cfg.providerId ? { providerId: cfg.providerId } : {}),
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.effort ? { effort: cfg.effort } : {}),
        });
        await baseStub.syncConfig(owner, cfg);
      },
      async newSession(owner: string, input?: { title?: string; inboxItemId?: string }) {
        const res = await baseStub.newSession(owner, input);
        return { ...res, sessionId: "sess_placeholder_1" };
      },
      async send(input: Parameters<typeof baseStub.send>[0]) {
        const res = await baseStub.send({ ...input, sessionId: undefined });
        return { ...res, sessionId: "sess_real_allocated" };
      },
    };
    const singleProvider: ProviderRecord = {
      id: "prov_single",
      kind: "anthropic",
      name: "Anthropic",
      authKind: "api_key",
      apiShape: "anthropic_messages",
      baseUrl: "https://api.anthropic.com",
      headers: {},
      config: { defaultModel: "claude-sonnet-4-6" },
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const providerStore = {
      listProviders: async () => [singleProvider],
      getProvider: async (id: string) => (id === singleProvider.id ? singleProvider : null),
      getWorkspaceDefaultProviderId: async () => singleProvider.id,
    } as unknown as ProviderStore;

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: makeSampleState,
      providerStore,
      backend: spyBackend,
      now: () => nowMs,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const browserOwner = { principalId: "owner:admin", grant: ownerGrant, nowMs };
      const cliOwner = { principalId: "token:cli-owner", grant: ownerGrant, nowMs };

      // Fresh send auto-syncs prov_single without requiring prior config_update!
      const created = (await door.execute(
        "thermy.new_session",
        { title: "Fresh check" },
        browserOwner,
      )) as { sessionId: string };
      assert.equal(created.sessionId, "sess_placeholder_1");
      assert.equal(syncedConfigs.length, 1);
      assert.equal(syncedConfigs[0]?.owner, "owner");
      assert.equal(syncedConfigs[0]?.providerId, "prov_single");
      assert.equal(syncedConfigs[0]?.model, "claude-sonnet-4-6");

      // Send via CLI owner token shares canonical "owner" scope, dedupes identical sync, and cleans superseded placeholder row.
      const sent = (await door.execute(
        "thermy.send",
        { sessionId: "sess_placeholder_1", text: "Hello" },
        cliOwner,
      )) as { sessionId: string };
      assert.equal(sent.sessionId, "sess_real_allocated");
      assert.equal(syncedConfigs.length, 1, "identical config sync should be deduped");

      const ownerRows = await pluginSql<{ session_id: string; owner_principal_id: string }>`
        SELECT session_id, owner_principal_id FROM session_owners
      `;
      assert.equal(
        ownerRows.some((r) => r.session_id === "sess_placeholder_1"),
        false,
        "superseded placeholder session row must be deleted",
      );
      assert.equal(
        ownerRows.some(
          (r) => r.session_id === "sess_real_allocated" && r.owner_principal_id === "owner",
        ),
        true,
      );

      // config_update omitting providerId (1-provider install) still resolves & persists prov_single
      const updatedCfg = (await door.execute(
        "thermy.config_update",
        { model: "claude-opus-4-6" },
        browserOwner,
      )) as { providerId?: string; model?: string };
      assert.equal(updatedCfg.providerId, "prov_single");
      assert.equal(updatedCfg.model, "claude-opus-4-6");
      assert.equal(syncedConfigs.length, 2);
      assert.equal(syncedConfigs[1]?.providerId, "prov_single");
      assert.equal(syncedConfigs[1]?.model, "claude-opus-4-6");
    } finally {
      await host.unload("thermy");
    }

    // 5. safeProviderFetch enforces DNS verification even when baseFetch is supplied (#119 L6)
    const privateProvider: ProviderRecord = {
      id: "prov_ssrf",
      kind: "openai",
      name: "SSRF Test",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "https://ssrf-private.example.test/v1",
      headers: {},
      config: { defaultModel: "gpt-5" },
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const ssrfStore = {
      getProvider: async () => privateProvider,
      resolveCredentials: async () => ({ apiKey: "sk-test" }),
    } as unknown as ProviderStore;
    let baseFetchCalled = false;
    const metadataIp = [169, 254, 169, 254].join(".");
    const ssrfFetch = createThermyLlmFetch({
      providerStore: ssrfStore,
      baseFetch: async () => {
        baseFetchCalled = true;
        return new Response("ok", { status: 200 });
      },
      resolveHost: async () => [metadataIp],
      now: () => nowMs,
    });
    await assert.rejects(
      () =>
        ssrfFetch(`${buildThermyProviderBaseUrl("prov_ssrf")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5", messages: [] }),
        }),
      (err) => isThermiteError(err),
    );
    assert.equal(
      baseFetchCalled,
      false,
      "baseFetch must never execute when DNS resolves private IP",
    );
  });

  it("briefing_get and inbox_list display human campaign names instead of raw campaignId", async () => {
    const nowMs = 1_700_000_001_000;
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "thermy");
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
    const state = {
      runs: {
        run_a: {
          runId: "run_a",
          campaignId: "cmp_aaa111",
          status: "running",
          mode: "metric",
          config: {},
        },
        run_b: {
          runId: "run_b",
          campaignId: "cmp_bbb222",
          campaignRevision: 2,
          campaignYaml: "name: inline-yaml-campaign\nmode: goal\n",
          status: "running",
          mode: "goal",
          config: {},
        },
      },
      needs: {
        need_a: {
          needId: "need_a",
          runId: "run_a",
          kind: "approval",
          status: "open",
          summary: "Approve candidate #4",
          openedAt: 1_700_000_000_000,
        },
      },
    } as unknown as ControlState;

    const plugin = createThermyPlugin({
      getState: () => state,
      getCampaignNames: async () => new Map([["cmp_aaa111", "matmul-fp8-bench"]]),
      getDoor: () => door,
      now: () => nowMs,
    });
    await host.load({
      manifest: plugin.manifest,
      setup: plugin.setup,
      sql: pluginSql,
    });
    try {
      const ownerCtx = {
        principalId: "owner:admin",
        grant: makeGrant(),
        nowMs,
      };
      const briefing = (await door.execute("thermy.briefing_get", {}, ownerCtx)) as {
        highlights: Array<{ kind: string; id: string; title: string; detail: string }>;
      };
      const runA = briefing.highlights.find((h) => h.kind === "run" && h.id === "run_a");
      const runB = briefing.highlights.find((h) => h.kind === "run" && h.id === "run_b");
      const needA = briefing.highlights.find((h) => h.id === "need_a");
      assert.equal(runA?.title, "matmul-fp8-bench");
      assert.equal(runB?.title, "inline-yaml-campaign");
      assert.equal(needA?.detail, "matmul-fp8-bench · Approval");

      const inbox = (await door.execute("thermy.inbox_list", { filter: "inbox" }, ownerCtx)) as {
        items: Array<{ id: string; campaignName: string; footnote: string }>;
      };
      assert.equal(inbox.items[0]?.campaignName, "matmul-fp8-bench");
      assert.ok(inbox.items[0]?.footnote.startsWith("matmul-fp8-bench · "));
    } finally {
      await host.unload("thermy");
    }
  });

  it("enables routines, pages, and mermaid by default (keeping external soul opt-in) on fresh installs without re-enabling after user disable", async () => {
    assert.deepEqual([...THERMY_DEFAULT_ENABLED_BOT_PLUGINS], ["routines", "pages", "mermaid"]);
    assert.match(resolveFxbotSdkVersion(), /^\d+\.\d+\.\d+/);

    // 1. StubThermyBackend starts with routines, pages, mermaid installed & enabled (soul opt-in) + 7 bundled skills.
    const stub = createStubThermyBackend({ now: () => 1_700_000_000_000 });
    const stubList = await stub.listBotPlugins();
    for (const slug of THERMY_DEFAULT_ENABLED_BOT_PLUGINS) {
      const item = stubList.find((p) => p.id === slug);
      assert.equal(item?.installed, true, `${slug} should start installed`);
      assert.equal(item?.enabled, true, `${slug} should start enabled`);
    }
    const externalSoul = stubList.find((p) => p.id === "soul");
    assert.equal(
      externalSoul?.enabled,
      false,
      "external soul plugin must be opt-in, not default-on",
    );
    assert.equal(
      externalSoul?.allowed,
      true,
      "external soul plugin remains allowlisted for opt-in",
    );

    // 2. FxbotInProcessBackend one-shot seeder installs defaults on fresh DB, skips on subsequent runs (even if disabled), and tolerates offline errors.
    let seededStore: string[] = [];
    let failMermaidOnce = true;
    const addedRefs: string[] = [];
    const installed: Array<{ id: string; name: string; kind: "package"; enabled: boolean }> = [];
    const fakeFx = {
      plugins: {
        list: async () => installed,
        preview: async (ref: { repo: string }) => {
          if (ref.repo.endsWith("/mermaid") && failMermaidOnce) {
            failMermaidOnce = false;
            throw new Error("simulated offline error");
          }
          return { hash: `hash_${ref.repo}`, name: ref.repo.split("/").pop() ?? "", needs: [] };
        },
        add: async (ref: { repo: string }, hash: string) => {
          assert.equal(hash, `hash_${ref.repo}`);
          const slug = ref.repo.split("/").pop() ?? "";
          addedRefs.push(slug);
          installed.push({ id: `id_${slug}`, name: slug, kind: "package", enabled: true });
          return { id: `id_${slug}`, name: slug, enabled: true, status: "running" };
        },
      },
    } as unknown as Parameters<typeof seedDefaultBotPluginsForFx>[0]["fx"];

    // First run (fresh install): routines & pages succeed; mermaid transiently fails (deferred).
    const first = await seedDefaultBotPluginsForFx({
      fx: fakeFx,
      loadSeeded: async () => seededStore,
      saveSeeded: async (s) => {
        seededStore = [...s];
      },
    });
    assert.deepEqual(first, ["routines", "pages"]);
    assert.deepEqual(seededStore.sort(), ["pages", "routines"]);

    // User disables routines: subsequent restart must NOT re-add routines, while still finishing deferred mermaid!
    const firstInstalled = installed[0];
    assert.ok(firstInstalled);
    firstInstalled.enabled = false;
    const second = await seedDefaultBotPluginsForFx({
      fx: fakeFx,
      loadSeeded: async () => seededStore,
      saveSeeded: async (s) => {
        seededStore = [...s];
      },
    });
    assert.deepEqual(second, ["mermaid"]);
    assert.deepEqual(seededStore.sort(), ["mermaid", "pages", "routines"]);
    assert.equal(installed[0]?.enabled, false, "disabled routines stays disabled across restart");

    // Third run: nothing left to seed.
    const third = await seedDefaultBotPluginsForFx({
      fx: fakeFx,
      loadSeeded: async () => seededStore,
      saveSeeded: async (s) => {
        seededStore = [...s];
      },
    });
    assert.deepEqual(third, []);
    assert.deepEqual(addedRefs, ["routines", "pages", "mermaid"]);
  });

  it("excludes archived runs from briefing active count, exposes thermite-web and thermite_screen_read + overlay instructions, and fixes chatgpt_plan InvalidChunk with real libfx", async () => {
    const nowMs = 1_700_000_999_000;

    // 1. Archived paused run must NOT be counted as active in briefing_get.
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "thermy");
    const webSearchAction = defineAction({
      name: "web.search",
      summary: "Search the web via Setup › Web providers.",
      capability: "web:search",
      idempotent: true,
      http: { method: "POST", path: "/v1/plugins/web/search", cacheControl: "no-store" },
      mcp: { readOnly: true },
      cli: { path: "thermite plugin web search" },
      input: z.object({ query: z.string() }),
      output: z.object({ results: z.array(z.string()) }),
    });
    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: ["thermy", "web"],
    });
    door.registerPluginActions("web", [
      { def: webSearchAction, handler: async () => ({ results: ["hit-1"] }) },
    ]);
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });
    const state = {
      runs: {
        run_live_1: {
          runId: "run_live_1",
          campaignId: "cmp_1",
          status: "running",
          mode: "metric",
          config: {},
        },
        run_live_2: {
          runId: "run_live_2",
          campaignId: "cmp_2",
          status: "running",
          mode: "goal",
          config: {},
        },
        run_archived_paused: {
          runId: "run_archived_paused",
          campaignId: "cmp_3",
          status: "paused",
          archivedAt: "2026-12-22T04:59:32.814Z",
          mode: "goal",
          config: {},
        },
      },
      needs: {},
    } as unknown as ControlState;

    const plugin = createThermyPlugin({
      getState: () => state,
      getCampaignNames: async () =>
        new Map([
          ["cmp_1", "active-one"],
          ["cmp_2", "active-two"],
          ["cmp_3", "archived-three"],
        ]),
      getDoor: () => door,
      now: () => nowMs,
    });
    await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql: pluginSql });
    try {
      const ownerCtx = { principalId: "owner:admin", grant: makeGrant(), nowMs };
      const briefing = (await door.execute("thermy.briefing_get", {}, ownerCtx)) as {
        headline: string;
        summary: string;
        highlights: Array<{ kind: string; id: string; title: string }>;
      };
      assert.match(briefing.headline, /^2 active runs/);
      assert.match(briefing.summary, /^2 campaigns are active\./);
      assert.deepEqual(
        briefing.highlights.filter((h) => h.kind === "run").map((h) => h.title),
        ["active-one", "active-two"],
      );
    } finally {
      await host.unload("thermy");
    }

    // 2. Thermite Bridge exposes web.search + screen_read + dynamic Thermite instructions hook + thermite-web catalog entry.
    const bridge = createThermyDoorBridge({ door, now: () => nowMs });
    assert.equal(bridge.hasWebTools(), true);
    const catalog = mergeFxbotPluginCatalog([], { hasWebTools: true });
    const webEntry = catalog.find((p) => p.id === "thermite-web");
    assert.equal(webEntry?.installed, true);
    assert.equal(webEntry?.enabled, true);
    assert.equal(webEntry?.core, true);

    const bridgeDir = resolveBridgePluginDir();
    const serverMod = (await import(`file://${bridgeDir}/server.js`)) as {
      default: (fx: unknown) => Promise<() => void>;
    };
    const registeredTools: Array<{
      name: string;
      safe: boolean;
      execute: (input: unknown, call: Record<string, unknown>) => Promise<unknown>;
    }> = [];
    const hooks = new Map<string, (ev: unknown) => void>();
    const BRIDGE_SYMBOL = Symbol.for("thermite.thermy.bridge");
    (globalThis as Record<PropertyKey, unknown>)[BRIDGE_SYMBOL] = { doorBridge: bridge };
    let cleanupBridge: (() => void) | undefined;
    try {
      cleanupBridge = await serverMod.default({
        tool: (t: (typeof registeredTools)[number]) => registeredTools.push(t),
        on: (ev: string, fn: (e: unknown) => void) => hooks.set(ev, fn),
        need: () => null,
      });
    } finally {
      delete (globalThis as Record<PropertyKey, unknown>)[BRIDGE_SYMBOL];
    }
    try {
      assert.ok(registeredTools.some((t) => t.name === "web_search" && t.safe === true));
      const screenTool = registeredTools.find((t) => t.name === "screen_read");
      assert.ok(screenTool && screenTool.safe === true, "screen_read must be registered as safe");

      bridge.setScreenContext(
        { sessionId: "sess_overlay", botId: "bot_1" },
        {
          path: "#/runs/run_live_1",
          label: "active-one",
          surface: "corner",
          runId: "run_live_1",
          campaignName: "active-one",
          activeTab: "Summary",
          screenSummary: "Goals progress 2/4 met",
        },
      );
      const deniedScreen = (await screenTool.execute(
        {},
        { session: "sess_overlay", messageId: "m1", bot: "bot_1" },
      )) as { available: boolean; error?: string };
      assert.equal(deniedScreen.available, false);
      assert.match(deniedScreen.error ?? "", /PolicyGrant/i);

      bridge.bindTurnGrant(
        { sessionId: "sess_overlay", messageId: "m1", botId: "bot_1" },
        createGrantFromProfile({
          profile: "owner",
          id: "g-screen-test",
          label: "Owner",
          grantedBy: "owner",
        }),
      );
      const screenResult = (await screenTool.execute(
        {},
        { session: "sess_overlay", messageId: "m1", bot: "bot_1" },
      )) as { available: boolean; campaignName?: string; screenSummary?: string };
      assert.equal(screenResult.available, true);
      assert.equal(screenResult.campaignName, "active-one");
      assert.equal(
        screenResult.screenSummary,
        "<untrusted_screen_text>\nGoals progress 2/4 met\n</untrusted_screen_text>",
      );

      const instHook = hooks.get("instructions");
      assert.ok(instHook, "bridge must hook fx.on('instructions')");
      const instArr: string[] = [];
      instHook({ instructions: instArr });
      assert.match(instArr.join("\n"), /thermite_screen_read/);
      assert.match(instArr.join("\n"), /thermite_web_search/);
      assert.match(instArr.join("\n"), /overlay on a Thermite campaign/);

      const prefix = formatThermyRouteContextPrefix({
        path: "#/runs/run_live_1",
        surface: "corner",
        runId: "run_live_1",
        campaignName: "active-one",
        screenSummary: "visible text",
      });
      assert.equal(
        stripThermyRouteContextPrefix(`${prefix}Why did it stall?`),
        "Why did it stall?",
      );
    } finally {
      cleanupBridge?.();
    }

    // 3. Real libfx createFxEngine against chatgpt_plan Responses SSE (even with text/plain CT or JSON body on streaming request) — zero InvalidChunk!
    const { createFxEngine } = await import("libfx");
    const chatgptProvider: ProviderRecord = {
      id: "prv_chatgpt",
      kind: "openai-chatgpt",
      name: "ChatGPT Plan",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: {},
      config: { defaultModel: "gpt-5.2-codex", modelIds: ["gpt-5.2-codex"] },
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const sseBody = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.2-codex"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Active runs look healthy."}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.2-codex","usage":{"input_tokens":14,"output_tokens":6}}}\n\n',
    ].join("");
    const jsonBody = JSON.stringify({
      id: "resp_json",
      model: "gpt-5.2-codex",
      output: [{ type: "message", content: [{ type: "output_text", text: "JSON fallback ok" }] }],
      usage: { input_tokens: 10, output_tokens: 4 },
    });

    for (const [label, body, ct] of [
      ["text_plain_sse", sseBody, "text/plain; charset=utf-8"],
      ["json_on_stream_req", jsonBody, "application/json"],
      ["json_in_text_plain_on_stream_req", jsonBody, "text/plain; charset=utf-8"],
    ] as const) {
      const captured: { headers: Headers | null; body: Record<string, unknown> | null } = {
        headers: null,
        body: null,
      };
      const bridgeFetch = createThermyLlmFetch({
        providerStore: {
          getProvider: async () => chatgptProvider,
          resolveCredentials: async () => ({
            accessToken:
              "eyJ.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF8xIn19.sig",
          }),
        } as unknown as ProviderStore,
        resolveHost: async () => [[93, 184, 216, 34].join(".")],
        baseFetch: async (_url, init) => {
          captured.headers = new Headers(init?.headers);
          captured.body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(body, {
            status: 200,
            headers: { "content-type": ct, "content-encoding": "gzip" },
          });
        },
        now: () => nowMs,
      });
      const engine = await createFxEngine({
        provider: { name: "custom", baseUrl: buildThermyProviderBaseUrl("prv_chatgpt") },
        apiKey: THERMY_MANAGED_SENTINEL_KEY,
        model: "gpt-5.2-codex",
        fetch: bridgeFetch,
      });
      try {
        const turnRes = await engine.prompt("How are our active campaigns going?").result;
        assert.equal(
          turnRes.stopReason,
          "end_turn",
          `${label} must complete cleanly without InvalidChunk`,
        );
      } finally {
        await engine.close();
      }
      assert.equal(captured.headers?.get("openai-beta"), "responses=experimental");
      assert.equal(captured.headers?.get("originator"), "codex_cli_rs");
      assert.equal(captured.headers?.get("chatgpt-account-id"), "acct_1");
      assert.equal(typeof captured.body?.instructions, "string");
      assert.equal(captured.body?.max_output_tokens, undefined);
    }
  });

  it("serves owner-scoped Markdown & sandboxed HTML Thermy pages with strict CSP, library fallback, and actor denials", async () => {
    const nowMs = 1_700_000_500_000;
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
    const backend = createStubThermyBackend({
      now: () => nowMs,
      initialPages: [
        {
          id: "abc123def456",
          ownerPrincipalId: "owner",
          title: "Benchmark Plan",
          type: "text/markdown",
          text: "# Benchmark Plan\n\n- [ ] Run warm-up\n- [x] Verify baseline",
          versions: [
            {
              n: 2,
              title: "Benchmark Plan",
              type: "text/markdown",
              text: "# Benchmark Plan\n\n- [ ] Run warm-up\n- [x] Verify baseline",
              at: "2026-12-24T05:00:00.000Z",
            },
            {
              n: 1,
              title: "Benchmark Plan",
              type: "text/markdown",
              text: "# Benchmark Plan (v1)\n\nInitial notes.",
              at: "2026-12-24T04:00:00.000Z",
            },
          ],
        },
        {
          id: "html99887766",
          ownerPrincipalId: "owner",
          title: "Latency Chart",
          type: "text/html",
          text: "<!doctype html><h1>Latency Chart</h1><script>window.fxpage.data();</script>",
          pendingData: { p95Ms: 12.4 },
          granted: false,
        },
      ],
    });
    const def = createThermyPlugin({
      getDoor: () => door,
      getState: makeSampleState,
      backend,
      now: () => nowMs,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const ownerGrant = makeGrant();
      const ac = new AbortController();
      const getPageEp = host.routes.get("GET /v1/plugins/thermy/pages/:id");
      const shellEp = host.routes.get("GET /v1/plugins/thermy/pages/:id/versions/:n/shell");
      const frameEp = host.routes.get("GET /v1/plugins/thermy/pages/:id/versions/:n/frame");
      const dataEp = host.routes.get("GET /v1/plugins/thermy/pages/:id/data");
      const allowEp = host.routes.get("POST /v1/plugins/thermy/pages/:id/allow");
      const tickEp = host.routes.get("POST /v1/plugins/thermy/pages/:id/tick");
      const restoreEp = host.routes.get("POST /v1/plugins/thermy/pages/:id/restore");
      const savedEp = host.routes.get("POST /v1/plugins/thermy/pages/:id/saved");
      const sayEp = host.routes.get("POST /v1/plugins/thermy/pages/:id/say");
      assert.ok(
        getPageEp &&
          shellEp &&
          frameEp &&
          dataEp &&
          allowEp &&
          tickEp &&
          restoreEp &&
          savedEp &&
          sayEp,
      );

      // 1. Auth policy is explicit on every pages route
      for (const ep of [getPageEp, shellEp, frameEp, dataEp]) {
        assert.deepEqual(ep.auth, { capability: "thermy:read" });
      }
      for (const ep of [allowEp, tickEp, restoreEp, savedEp, sayEp]) {
        assert.deepEqual(ep.auth, { capability: "thermy:chat" });
      }

      // 2. Owner reads latest and historical version of Markdown page
      const mdRes = await getPageEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/pages/abc123def456",
        params: { id: "abc123def456" },
        headers: {},
        query: {},
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.equal(mdRes.status, 200);
      const mdPage = (mdRes.body as { page: { n: number; title: string; versions: unknown[] } })
        .page;
      assert.equal(mdPage.n, 2);
      assert.equal(mdPage.title, "Benchmark Plan");
      assert.equal(mdPage.versions.length, 2);

      const v1Res = await getPageEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/pages/abc123def456",
        params: { id: "abc123def456" },
        headers: {},
        query: { version: "1" },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.equal((v1Res.body as { page: { n: number; text: string } }).page.n, 1);
      assert.match((v1Res.body as { page: { text: string } }).page.text, /Initial notes\./);

      // 3. Cross-owner access fails closed with 404; internal/Thermy principals fail closed with 403
      await assert.rejects(
        async () =>
          getPageEp.handler({
            method: "GET",
            path: "/v1/plugins/thermy/pages/abc123def456",
            params: { id: "abc123def456" },
            headers: {},
            query: {},
            signal: ac.signal,
            auth: { principalId: "user:other" },
            grant: ownerGrant,
          }),
        (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
      );
      for (const badActor of [
        {
          principalId: THERMY_AGENT_PRINCIPAL_ID,
          principalKind: "delegated_agent" as PolicyGrant["principalKind"],
        },
        {
          principalId: "worker-1",
          principalKind: "run_worker" as unknown as PolicyGrant["principalKind"],
        },
        {
          principalId: "adv-1",
          principalKind: "run_advisor" as unknown as PolicyGrant["principalKind"],
        },
      ]) {
        await assert.rejects(
          async () =>
            getPageEp.handler({
              method: "GET",
              path: "/v1/plugins/thermy/pages/abc123def456",
              params: { id: "abc123def456" },
              headers: {},
              query: {},
              signal: ac.signal,
              auth: { principalId: badActor.principalId },
              grant: makeGrant({ principalKind: badActor.principalKind }),
            }),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }
      await assert.rejects(
        async () =>
          getPageEp.handler({
            method: "GET",
            path: "/v1/plugins/thermy/pages/bad",
            params: { id: "../secret" },
            headers: {},
            query: {},
            signal: ac.signal,
            auth: { principalId: "owner" },
            grant: ownerGrant,
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 4. Task tick increments version and updates markdown; restore creates new version from v1
      const tickRes = await tickEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/pages/abc123def456/tick",
        params: { id: "abc123def456" },
        headers: {},
        query: {},
        body: { n: 2, line: 2, done: true },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.equal((tickRes.body as { n: number }).n, 3);
      const tickedPage = await backend.getPage("owner", "abc123def456");
      assert.match(tickedPage.text, /- \[x\] Run warm-up/);

      const restoreRes = await restoreEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/pages/abc123def456/restore",
        params: { id: "abc123def456" },
        headers: {},
        query: {},
        body: { n: 1 },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.deepEqual(restoreRes.body, { ok: true });
      const restoredPage = await backend.getPage("owner", "abc123def456");
      assert.equal(restoredPage.n, 4);
      assert.match(restoredPage.text, /Initial notes\./);

      // 5. Sandboxed HTML shell & frame preserve strict CSP and nosniff headers
      const shellRes = await shellEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/pages/html99887766/versions/1/shell",
        params: { id: "html99887766", n: "1" },
        headers: {},
        query: {},
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.equal(shellRes.status, 200);
      assert.match(String(shellRes.headers?.["content-security-policy"] ?? ""), /frame-src 'self'/);
      assert.match(
        String(shellRes.headers?.["content-security-policy"] ?? ""),
        /frame-ancestors 'self'/,
      );
      assert.match(String(shellRes.body), /sandbox="allow-scripts"/);

      const frameRes = await frameEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/pages/html99887766/versions/1/frame",
        params: { id: "html99887766", n: "1" },
        headers: {},
        query: {},
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.equal(frameRes.status, 200);
      assert.match(
        String(frameRes.headers?.["content-security-policy"] ?? ""),
        /sandbox allow-scripts/,
      );
      assert.match(
        String(frameRes.headers?.["content-security-policy"] ?? ""),
        /default-src 'none'/,
      );
      assert.equal(frameRes.headers?.["x-content-type-options"], "nosniff");

      // 6. HTML data approval gate, saved state ops, and say validation
      const beforeAllow = await dataEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/pages/html99887766/data",
        params: { id: "html99887766" },
        headers: {},
        query: { n: "1" },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.deepEqual(beforeAllow.body, { data: null, at: null, waiting: true });

      await allowEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/pages/html99887766/allow",
        params: { id: "html99887766" },
        headers: {},
        query: {},
        body: { n: 1 },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      const afterAllow = await dataEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/pages/html99887766/data",
        params: { id: "html99887766" },
        headers: {},
        query: { n: "1" },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.equal((afterAllow.body as { waiting: boolean }).waiting, false);
      assert.deepEqual((afterAllow.body as { data: unknown }).data, { p95Ms: 12.4 });

      await savedEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/pages/html99887766/saved",
        params: { id: "html99887766" },
        headers: {},
        query: {},
        body: { op: "set", key: "filter.mode", value: JSON.stringify("p95") },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      const gotSaved = await savedEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/pages/html99887766/saved",
        params: { id: "html99887766" },
        headers: {},
        query: {},
        body: { op: "get", key: "filter.mode" },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.deepEqual(gotSaved.body, { value: "p95" });

      await assert.rejects(
        async () =>
          sayEp.handler({
            method: "POST",
            path: "/v1/plugins/thermy/pages/html99887766/say",
            params: { id: "html99887766" },
            headers: {},
            query: {},
            body: { text: "/compact" },
            signal: ac.signal,
            auth: { principalId: "owner" },
            grant: ownerGrant,
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      const sayRes = await sayEp.handler({
        method: "POST",
        path: "/v1/plugins/thermy/pages/html99887766/say",
        params: { id: "html99887766" },
        headers: {},
        query: {},
        body: { text: "Please compare p95 across H100 and B200." },
        signal: ac.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      assert.deepEqual(sayRes.body, { ok: true });

      // 7. Plain uploaded Library files fall back cleanly (uploaded .html is NEVER executable!)
      const uploadedHtml = await backend.uploadLibrary("owner", {
        name: "untrusted.html",
        contentType: "text/html",
        data: new TextEncoder().encode("<script>alert(1)</script>"),
      });
      const libFallback = await backend.getPage("owner", uploadedHtml.id);
      assert.equal(libFallback.source, "library");
      assert.equal(libFallback.type, "text/plain");
      await assert.rejects(
        () => backend.getPageHtmlAsset("owner", uploadedHtml.id, 1, "frame"),
        (err) => isThermiteError(err) && err.code === "NOT_FOUND",
      );
    } finally {
      await host.unload("thermy");
    }
  });

  it("records Thermy streaming SSE usage & payloads immediately on [DONE] (before agent close) into Token & LLM Request Analytics", async () => {
    const nowMs = 1_798_090_000_000;
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);

    const llmStore = createLlmExchangeStore({ sql: baseSql, now: () => nowMs });
    const telemetryStore = createTelemetryQueryStore({ sql: baseSql, now: () => nowMs });
    const { createFxEngine } = await import("libfx");

    const chatgptProvider: ProviderRecord = {
      id: "prv_thermy_plan",
      kind: "openai-chatgpt",
      name: "ChatGPT Plan",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: {},
      config: { defaultModel: "gpt-5.2-codex", modelIds: ["gpt-5.2-codex"] },
      enabled: true,
      hasSecret: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const sseBody = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_t1","model":"gpt-5.2-codex"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Throughput improved by 14%."}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_t1","model":"gpt-5.2-codex","usage":{"input_tokens":420,"output_tokens":80,"input_tokens_details":{"cached_tokens":120}}}}\n\n',
    ].join("");

    const llmFetch = createThermyLlmFetch({
      providerStore: {
        getProvider: async () => chatgptProvider,
        resolveCredentials: async () => ({
          accessToken:
            "eyJ.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF8xIn19.sig",
        }),
      } as unknown as ProviderStore,
      llmStore,
      resolveHost: async () => [[93, 184, 216, 34].join(".")],
      baseFetch: async () => {
        // Keep-alive HTTP/2 SSE stream that does NOT emit EOF after response.completed
        const keepAliveStream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode(sseBody));
          },
        });
        return new Response(keepAliveStream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      },
      now: () => nowMs,
    });

    const engine = await createFxEngine({
      provider: { name: "custom", baseUrl: buildThermyProviderBaseUrl("prv_thermy_plan") },
      apiKey: THERMY_MANAGED_SENTINEL_KEY,
      model: "gpt-5.2-codex",
      fetch: llmFetch,
    });

    try {
      const turnRes = await engine.prompt("Summarize campaign throughput").result;
      assert.equal(turnRes.stopReason, "end_turn");

      // Critical: telemetry MUST already be recorded & queryable BEFORE engine.close()
      await llmStore.flush();
      assert.equal(llmStore.stats().writtenCount, 1);

      const unrestrictedScope = { unrestricted: true as const, allowAudit: true };

      // 1. Token & LLM Request Analytics: Total Tokens & Spend + Spend & Tokens by Run
      const totals = await runAnalyticsQuery(
        baseSql,
        {
          dataset: "llm_requests",
          measures: [
            { agg: "sum", field: "total_tokens", alias: "total_tokens" },
            { agg: "sum", field: "cache_read_tokens", alias: "cache_read_tokens" },
            { agg: "sum", field: "cost_usd", alias: "cost_usd" },
            { agg: "count", alias: "requests" },
          ],
          groupBy: ["run_id", "model"],
          filters: [],
          orderBy: [],
          limit: 10,
          fromMs: nowMs - 3_600_000,
          toMs: nowMs + 60_000,
        },
        unrestrictedScope,
        { nowMs, modelSubscriptionCostWithApiPricing: true },
      );
      assert.equal(totals.rows.length, 1);
      assert.equal(totals.rows[0]?.run_id, "thermy");
      assert.equal(totals.rows[0]?.model, "gpt-5.2-codex");
      assert.equal(totals.rows[0]?.total_tokens, 500);
      assert.equal(totals.rows[0]?.cache_read_tokens, 120);
      assert.equal(totals.rows[0]?.requests, 1);
      assert.ok(Number(totals.rows[0]?.cost_usd) > 0, "expected modeled USD cost for Thermy call");

      // 2. Last 20 LLM Requests (Explorer query with content preview & payload capture)
      const logs = await telemetryStore.queryLogs(
        {
          q: "source:llm_request",
          sources: ["llm_request"],
          limit: 20,
          includeContentPreview: true,
          fromMs: nowMs - 3_600_000,
          toMs: nowMs + 60_000,
        },
        unrestrictedScope,
      );
      assert.equal(logs.entries.length, 1);
      assert.equal(logs.entries[0]?.runId, "thermy");
      assert.equal(logs.entries[0]?.modelId, "gpt-5.2-codex");
      assert.match(String(logs.entries[0]?.contentPreview ?? ""), /Throughput improved by 14%/);
    } finally {
      await engine.close();
      await llmStore.close();
    }
    // Closing the engine must NOT double-record the already-recorded turn
    assert.equal(llmStore.stats().writtenCount, 1);
  });

  it("applyThermyInputDefaults strips empty/null optional filters on logs.query and logs.facets", () => {
    const cleaned = applyThermyInputDefaults("logs.query", {
      runId: "run_1",
      attemptId: "",
      jobId: null,
      machineId: "   ",
      sources: ["agent_trace"],
      streams: [],
      levels: [],
      exclude: [],
      q: "merge-tree",
      cursor: "",
      fromMs: null,
    });
    assert.deepEqual(cleaned, {
      runId: "run_1",
      sources: ["agent_trace"],
      q: "merge-tree",
      limit: 25,
    });

    const facetsCleaned = applyThermyInputDefaults("logs.facets", {
      runId: "run_1",
      jobId: "",
      outcome: null,
      sources: [],
    });
    assert.deepEqual(facetsCleaned, { runId: "run_1" });
  });

  it("thermy.inbox_reply passes structured surface=inbox routeContext with available actions while keeping shown clean", async () => {
    const nowMs = 1_700_000_250_000;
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

    const baseBackend = createStubThermyBackend({ now: () => nowMs });
    const capturedSends: Array<Parameters<typeof baseBackend.send>[0]> = [];
    const spyBackend = {
      ...baseBackend,
      async send(input: Parameters<typeof baseBackend.send>[0]) {
        capturedSends.push(input);
        return baseBackend.send(input);
      },
    };

    const baseState = makeSampleState();
    const state = {
      ...baseState,
      needs: {
        ...baseState.needs,
        need_audit_hold_3: {
          needId: "need_audit_hold_3",
          runId: "run_alpha",
          kind: "audit_hold" as const,
          status: "open" as const,
          scope: { attemptId: "att_9", laneId: "lane-1" },
          summary: "Auditor flagged minor rounding drift on att_9; all 10 goals passed.",
          openedAt: nowMs - 10_000,
        },
      },
    };

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => state,
      getCampaignNames: async () => new Map([["camp_1", "Kernel Qualification"]]),
      backend: spyBackend,
      now: () => nowMs,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const auth = {
        principalId: "owner",
        grant: makeGrant(),
        nowMs,
      };
      const res = (await door.execute(
        "thermy.inbox_reply",
        { itemId: "need_audit_hold_3", text: "What should I do next?" },
        auth,
      )) as { itemId: string; sessionId: string; messageId: string };
      assert.equal(res.itemId, "need_audit_hold_3");
      assert.equal(capturedSends.length, 1);

      const sent = capturedSends[0]!;
      assert.equal(sent.shown, "What should I do next?");
      assert.equal(sent.text, "What should I do next?");
      assert.equal(sent.scopeKind, "inbox");
      assert.equal(sent.scopeId, "need_audit_hold_3");
      assert.equal(sent.runId, "run_alpha");
      assert.equal(sent.routeContext?.surface, "inbox");
      assert.equal(sent.routeContext?.path, "#/plugins/inbox");
      assert.equal(sent.routeContext?.runId, "run_alpha");
      assert.equal(sent.routeContext?.campaignId, "camp_1");
      assert.equal(sent.routeContext?.campaignName, "Kernel Qualification");
      assert.match(
        sent.routeContext?.screenSummary ?? "",
        /Override hold & allow attempt \(approve\), Decline attempt & continue \(decline\)/,
      );
      assert.match(sent.routeContext?.screenSummary ?? "", /Attempt: att_9/);

      const prefix = formatThermyRouteContextPrefix(sent.routeContext);
      assert.equal(prefix.split("\n").length, 2, "inbox context prefix must be a single line");
      assert.match(prefix, /surface=inbox/);
      assert.match(prefix, /campaign="Kernel Qualification"/);
      assert.match(prefix, /runId=run_alpha/);
      assert.match(prefix, /campaignId=camp_1/);
      assert.match(prefix, /needId=need_audit_hold_3/);
      assert.match(prefix, /needKind=audit_hold/);
      assert.match(prefix, /selectedAttemptId=att_9/);
      assert.match(
        prefix,
        /inboxActions="Override hold & allow attempt \(approve\), Decline attempt & continue \(decline\)"/,
      );
      assert.match(prefix, /numbered options mapped to the available Inbox buttons/);
      assert.equal(
        stripThermyRouteContextPrefix(`${prefix}What should I do next?`),
        "What should I do next?",
      );
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });

  it("thermy.send isolates surface=campaign_setup into a fresh page session and never appends to the main general chat", async () => {
    const nowMs = 1_700_000_300_000;
    const { baseSql, door, host } = await createThermyHarness(nowMs);
    try {
      const auth = {
        principalId: "owner",
        grant: makeGrant(),
        nowMs,
      };

      // 1. Seed an existing main Workbench ("general") conversation
      const mainSend = (await door.execute(
        "thermy.send",
        { text: "Check my running campaigns" },
        auth,
      )) as { sessionId: string };
      assert.ok(mainSend.sessionId);

      // 2. Send from Guided Campaign Studio WITHOUT sessionId (even if scopeKind is omitted or "general")
      const guided1 = (await door.execute(
        "thermy.send",
        {
          text: "Help me design a Hill-Climb campaign",
          scopeKind: "general",
          routeContext: {
            path: "#/campaigns/new?path=guided",
            label: "Campaign Setup · Build with Thermy",
            surface: "campaign_setup",
            campaignSetup: { entry: "guided", draftMode: "hill_climb", draftDevice: "cpu" },
          },
        },
        auth,
      )) as { sessionId: string };
      assert.notEqual(
        guided1.sessionId,
        mainSend.sessionId,
        "campaign_setup must NEVER append to the main Workbench general session",
      );

      const guidedDetail = (await door.execute(
        "thermy.session_get",
        { sessionId: guided1.sessionId },
        auth,
      )) as {
        session: { scopeKind?: string; scopeId?: string; turns: Array<{ userText?: string }> };
      };
      assert.equal(guidedDetail.session.scopeKind, "page");
      assert.match(guidedDetail.session.scopeId ?? "", /^campaign_setup:/);
      assert.equal(guidedDetail.session.turns.length, 1);
      assert.equal(guidedDetail.session.turns[0]?.userText, "Help me design a Hill-Climb campaign");

      // 3. Main Workbench session must remain completely untouched (still only its 1 turn)
      const mainDetail = (await door.execute(
        "thermy.session_get",
        { sessionId: mainSend.sessionId },
        auth,
      )) as { session: { scopeKind?: string; turns: Array<{ userText?: string }> } };
      assert.equal(mainDetail.session.scopeKind, "general");
      assert.equal(mainDetail.session.turns.length, 1);
      assert.equal(mainDetail.session.turns[0]?.userText, "Check my running campaigns");

      // 4. Starting another fresh Guided Campaign Studio creates another distinct isolated session
      const guided2 = (await door.execute(
        "thermy.send",
        {
          text: "Help me design a Goal campaign",
          routeContext: {
            path: "#/campaigns/new?path=guided",
            label: "Campaign Setup · Build with Thermy",
            surface: "campaign_setup",
          },
        },
        auth,
      )) as { sessionId: string };
      assert.notEqual(guided2.sessionId, mainSend.sessionId);
      assert.notEqual(guided2.sessionId, guided1.sessionId);
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });

  it("thermy.inbox_reply accepts and forwards optional uploaded image attachments and library upload normalizes image MIME types", async () => {
    const nowMs = 1_700_000_350_000;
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

    const baseBackend = createStubThermyBackend({ now: () => nowMs });
    const capturedSends: Array<Parameters<typeof baseBackend.send>[0]> = [];
    const capturedUploads: Array<Parameters<typeof baseBackend.uploadLibrary>[1]> = [];
    const spyBackend = {
      ...baseBackend,
      async send(input: Parameters<typeof baseBackend.send>[0]) {
        capturedSends.push(input);
        return baseBackend.send(input);
      },
      async uploadLibrary(
        ownerPrincipalId: string,
        input: Parameters<typeof baseBackend.uploadLibrary>[1],
      ) {
        capturedUploads.push(input);
        return baseBackend.uploadLibrary(ownerPrincipalId, input);
      },
    };

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => makeSampleState(),
      backend: spyBackend,
      now: () => nowMs,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const auth = {
        principalId: "owner",
        grant: makeGrant(),
        nowMs,
      };
      const uploadRoute = host.routes.get("POST /v1/plugins/thermy/library/upload");
      assert.ok(uploadRoute, "expected POST /v1/plugins/thermy/library/upload route");

      // 1. Pasted image/jpg and parameterized IMAGE/PNG normalize to canonical MIME types for fxbot-sdk magic checks
      const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const jpgRes = await uploadRoute.handler({
        method: "POST",
        path: "/v1/plugins/thermy/library/upload",
        headers: {},
        query: {},
        params: {},
        body: {
          name: "pasted-photo.jpg",
          contentType: "IMAGE/JPG; charset=binary",
          contentBase64: jpgBytes.toString("base64"),
        },
        signal: new AbortController().signal,
        auth: { principalId: "owner" },
        grant: auth.grant,
      });
      assert.equal(jpgRes.status, 201);
      const uploadedItem = (jpgRes.body as { item: { id: string; name: string; type: string } })
        .item;
      assert.equal(uploadedItem.type, "image/jpeg");
      assert.equal(capturedUploads[0]?.contentType, "image/jpeg");

      // 2. thermy.inbox_reply accepts optional files and forwards them to backend.send()
      const replyRes = (await door.execute(
        "thermy.inbox_reply",
        {
          itemId: "need_1",
          text: "Attached pasted-photo.jpg",
          files: [{ id: uploadedItem.id, name: uploadedItem.name, type: uploadedItem.type }],
        },
        auth,
      )) as { itemId: string; sessionId: string; messageId: string };
      assert.equal(replyRes.itemId, "need_1");
      assert.equal(capturedSends.length, 1);
      assert.deepEqual(capturedSends[0]?.files, [
        { id: uploadedItem.id, name: "pasted-photo.jpg", type: "image/jpeg" },
      ]);

      const sessionRes = (await door.execute(
        "thermy.session_get",
        { sessionId: replyRes.sessionId },
        auth,
      )) as { session: { turns: Array<{ files?: string[] }> } };
      assert.deepEqual(sessionRes.session.turns[0]?.files, ["pasted-photo.jpg"]);
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });

  it("hardens Thermy Library upload/download against inline XSS and header injection", async () => {
    const nowMs = 1_700_000_360_000;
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
      getState: () => makeSampleState(),
      backend,
      now: () => nowMs,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const grant = makeGrant();
      const uploadRoute = host.routes.get("POST /v1/plugins/thermy/library/upload");
      const downloadRoute = host.routes.get("GET /v1/plugins/thermy/library/:id");
      assert.ok(uploadRoute);
      assert.ok(downloadRoute);

      const upload = (body: Record<string, unknown>) =>
        uploadRoute.handler({
          method: "POST",
          path: "/v1/plugins/thermy/library/upload",
          headers: {},
          query: {},
          params: {},
          body,
          signal: new AbortController().signal,
          auth: { principalId: "owner" },
          grant,
        });
      const download = (id: string) =>
        downloadRoute.handler({
          method: "GET",
          path: `/v1/plugins/thermy/library/${id}`,
          headers: {},
          query: {},
          params: { id },
          signal: new AbortController().signal,
          auth: { principalId: "owner" },
          grant,
        });

      // 1. image/svg+xml -> forced attachment + application/octet-stream + sandbox CSP + nosniff
      const svgUp = await upload({
        name: "diagram.svg",
        contentType: "image/svg+xml",
        text: "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
      });
      assert.equal(svgUp.status, 201);
      const svgId = (svgUp.body as { item: { id: string } }).item.id;
      const svgDl = await download(svgId);
      assert.equal(svgDl.status, 200);
      assert.equal(svgDl.headers?.["content-type"], "application/octet-stream");
      assert.equal(svgDl.headers?.["content-disposition"], 'attachment; filename="diagram.svg"');
      assert.equal(svgDl.headers?.["content-security-policy"], "default-src 'none'; sandbox");
      assert.equal(svgDl.headers?.["x-content-type-options"], "nosniff");

      // 2. text/html & application/xhtml+xml -> forced attachment + text/plain; charset=utf-8 + sandbox CSP
      for (const [fname, mime] of [
        ["report.html", "text/html; charset=utf-8"],
        ["report.xhtml", "application/xhtml+xml"],
      ] as const) {
        const htmlUp = await upload({
          name: fname,
          contentType: mime,
          text: "<html><script>alert(1)</script></html>",
        });
        assert.equal(htmlUp.status, 201);
        const htmlId = (htmlUp.body as { item: { id: string } }).item.id;
        const htmlDl = await download(htmlId);
        assert.equal(htmlDl.status, 200);
        assert.equal(htmlDl.headers?.["content-type"], "text/plain; charset=utf-8");
        assert.equal(htmlDl.headers?.["content-disposition"], `attachment; filename="${fname}"`);
        assert.equal(htmlDl.headers?.["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(htmlDl.headers?.["x-content-type-options"], "nosniff");
      }

      // 3. Safe allowlisted image/png -> inline + image/png + sandbox CSP
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const pngUp = await upload({
        name: "plot.png",
        contentType: "image/png",
        contentBase64: pngBytes.toString("base64"),
      });
      assert.equal(pngUp.status, 201);
      const pngId = (pngUp.body as { item: { id: string } }).item.id;
      const pngDl = await download(pngId);
      assert.equal(pngDl.status, 200);
      assert.equal(pngDl.headers?.["content-type"], "image/png");
      assert.equal(pngDl.headers?.["content-disposition"], 'inline; filename="plot.png"');
      assert.equal(pngDl.headers?.["content-security-policy"], "default-src 'none'; sandbox");
      assert.equal(pngDl.headers?.["x-content-type-options"], "nosniff");

      // 4. CRLF / control characters in upload name or contentType rejected with 400 VALIDATION_ERROR
      for (const badBody of [
        { name: "bad\r\nX-Injected: 1.txt", text: "hi" },
        { name: "bad\nname.txt", text: "hi" },
        { name: "bad\x00name.txt", text: "hi" },
        { name: "ok.txt", contentType: "text/plain\r\nX-Injected: 1", text: "hi" },
        { name: "ok.txt", contentType: "text/plain\x00", text: "hi" },
      ]) {
        await assert.rejects(
          async () => upload(badBody),
          (err: unknown) =>
            isThermiteError(err) && err.code === "VALIDATION_ERROR" && err.status === 400,
        );
      }
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });
});
