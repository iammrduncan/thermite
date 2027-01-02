import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDoorExecutor, type DoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import {
  type ControlState,
  createInitialState,
  type PersistedDomainEvent,
  type StoredEvent,
} from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { handleMcpRpc } from "../src/door/mcp.ts";
import { buildOpenApiSpec } from "../src/door/portal.ts";
import { migrateControlDb } from "../src/index.ts";
import {
  buildThermyProviderBaseUrl,
  clampHomeBriefingMaxOutputTokens,
  cleanHighlightTitle,
  createStubThermyBackend,
  createThermyLlmFetch,
  createThermyPlugin,
  formatThermyTurnNonceMarker,
  HOME_BRIEFING_MAX_OUTPUT_TOKENS,
  HOME_BRIEFING_TIMEOUT_MS,
  parseHomeBriefingJson,
  resolveHomeBriefingMaxOutputTokens,
  sanitizeHomeBriefingProse,
  type ThermyHomeSummaryAskInput,
  type ThermyHomeSummaryAskResult,
  type ThermyTurnOverride,
} from "../src/plugins/thermy/src/index.ts";
import type { ProviderRecord, ProviderStore } from "../src/providers/store.ts";
import { createEventReactorHost } from "../src/record/event-reactors.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createLlmExchangeStore } from "../src/telemetry/llm-store.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeOwnerGrant(overrides: Partial<PolicyGrant> = {}): PolicyGrant {
  return {
    id: "g-owner",
    label: "Owner",
    principalKind: "owner_session",
    capabilities: ["*"],
    grantedBy: "owner",
    ...overrides,
  };
}

function makeProviderRecord(overrides: Partial<ProviderRecord> = {}): ProviderRecord {
  const nowIso = new Date(1_700_000_000_000).toISOString();
  return {
    id: "prov_home",
    kind: "anthropic",
    name: "Home Test Provider",
    authKind: "api_key",
    apiShape: "anthropic_messages",
    baseUrl: null,
    headers: {},
    config: { defaultModel: "claude-sonnet-4-6" },
    enabled: true,
    hasSecret: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeProviderStore(getList: () => ProviderRecord[]): ProviderStore {
  return {
    listProviders: async () => getList(),
    getProvider: async (id: string) => getList().find((p) => p.id === id) ?? null,
    resolveCredentials: async () => ({ apiKey: "test-api-key-home-fixture" }),
    getWorkspaceDefaultProviderId: async () => getList().find((p) => p.enabled)?.id ?? null,
    setWorkspaceDefaultProviderId: async (id: string | null) => id,
    connectProvider: async () => {
      throw new Error("not implemented");
    },
    removeProvider: async () => {
      throw new Error("not implemented");
    },
    updateCredentials: async () => {
      throw new Error("not implemented");
    },
    recordAuthState: async () => {
      throw new Error("not implemented");
    },
    updateProviderConfig: async () => {
      throw new Error("not implemented");
    },
    updateProviderBaseUrl: async () => {
      throw new Error("not implemented");
    },
  };
}

function makeActiveLabState(): ControlState {
  const base = createInitialState();
  return {
    ...base,
    runs: {
      run_alpha: {
        runId: "run_alpha",
        campaignId: "camp_alpha",
        mode: "goal",
        status: "running",
        startedAt: 1_700_000_010_000,
        lanes: {},
      } as unknown as ControlState["runs"][string],
      run_beta: {
        runId: "run_beta",
        campaignId: "camp_beta",
        mode: "hill_climb",
        status: "running",
        startedAt: 1_700_000_020_000,
        lanes: {},
      } as unknown as ControlState["runs"][string],
    },
    needs: {
      need_alpha_1: {
        needId: "need_alpha_1",
        runId: "run_alpha",
        kind: "audit_hold",
        scope: { attemptId: "att_1" },
        status: "open",
        summary: "Auditor flagged tests/bench.spec.ts edit on attempt att_1",
        openedAt: 1_700_000_050_000,
      },
      need_beta_1: {
        needId: "need_beta_1",
        runId: "run_beta",
        kind: "approval",
        scope: { attemptId: "att_2" },
        status: "open",
        summary: "Approve +3.8% matmul kernel",
        openedAt: 1_700_000_060_000,
      },
    },
  };
}

async function appendAndNotifyEvent(
  baseSql: Awaited<ReturnType<typeof createTestPgSql>>,
  reactorHost: ReturnType<typeof createEventReactorHost>,
  seq: number,
  event: PersistedDomainEvent,
  at = 1_700_000_100_000 + seq,
): Promise<StoredEvent> {
  const stored: StoredEvent = { seq, at, event };
  await baseSql`
    INSERT INTO thermite_events (seq, type, run_id, at, payload)
    VALUES (
      ${seq},
      ${event.type},
      ${"runId" in event && typeof event.runId === "string" ? event.runId : null},
      ${at},
      ${JSON.stringify(event)}::jsonb
    )
  `;
  reactorHost.notifyPersisted([stored], seq);
  return stored;
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 4_000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition did not settle within ${timeoutMs}ms`);
}

function startSseCollector(stream: ReadableStream<Uint8Array>, ac: AbortController) {
  let buffer = "";
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) buffer += decoder.decode(value, { stream: true });
      }
    } catch {
      // Stream aborted on cleanup.
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    get text() {
      return buffer;
    },
    async close() {
      ac.abort();
      await pump;
    },
  };
}

describe("M2 Thermy Morning Desk Home Briefing: sanitizer, parser & highlight cleaner", () => {
  it("strips Markdown links, bare URLs, HTML tags, headings, and lists while preserving bold & inline code", () => {
    const raw = [
      "# Heading should vanish",
      "Check **[Kernel Qualification](https://example.com/runs/1)** on `att_1` and visit https://evil.example/exfil <b>now</b>.",
      "",
      "- Bullet one should become plain text",
      "2. Numbered item second sentence.",
      "",
      "Third paragraph must be dropped so only two paragraphs stay.",
    ].join("\n");

    const cleaned = sanitizeHomeBriefingProse(raw);
    assert.ok(!cleaned.includes("https://"), "must strip all URLs");
    assert.ok(!cleaned.includes("<b>"), "must strip HTML tags");
    assert.ok(!cleaned.includes("# Heading"), "must strip Markdown headings");
    assert.ok(!/^\s*[-*]\s+/m.test(cleaned), "must strip bullet lists");
    assert.ok(cleaned.includes("**Kernel Qualification**"), "must preserve bold");
    assert.ok(cleaned.includes("`att_1`"), "must preserve inline code");
    assert.ok(cleaned.split(/\n\n+/).length <= 2, "must cap at <= 2 paragraphs");
    assert.ok(cleaned.length <= 750, "must cap at <= 750 chars");

    const parsed = parseHomeBriefingJson(
      [
        "```json",
        JSON.stringify({
          headline: "Two runs need your review [open](https://example.com)",
          narrative:
            "**Kernel Qualification** paused on `att_1` because of an Auditor hold.\n\n**Beta Optimization** has a `+3.8%` promotion ready.",
        }),
        "```",
      ].join("\n"),
    );
    assert.equal(parsed.headline, "Two runs need your review open");
    assert.ok(parsed.narrative.includes("**Kernel Qualification**"));
    assert.ok(!parsed.narrative.includes("https://"));

    assert.throws(
      () => parseHomeBriefingJson("not json at all"),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    const longRawTitle = `Audit hold: ${"very long technical traceback message ".repeat(6)}`;
    const cleanedTitle = cleanHighlightTitle(longRawTitle, "Fallback");
    assert.ok(
      cleanedTitle.length <= 90,
      `cleaned title must be <= 90 chars, got ${cleanedTitle.length}`,
    );
  });
});

describe("M2 Thermy Morning Desk Home Briefing: quiet lab, debounce, fingerprint, SSE & scope isolation", () => {
  it("short-circuits quiet labs with 0 LLM calls and 0 ensureFx boots", async () => {
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
    const pluginSql = await createPluginSql(baseSql, "thermy");
    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: ["thermy"],
    });
    const reactorHost = createEventReactorHost({
      sql: baseSql,
      getState: createInitialState,
      getDoor: () => door,
    });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, {
          principalId: "plugin:thermy",
          grant,
          nowMs: 1_700_000_200_000,
        }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      eventReactors: reactorHost.pluginHostBridge,
    });

    let askCount = 0;
    const backend = createStubThermyBackend({
      now: () => 1_700_000_200_000,
      onAutonomousHomeSummary: async () => {
        askCount += 1;
        return {
          text: JSON.stringify({ headline: "Should not run", narrative: "Quiet lab" }),
        };
      },
    });

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: createInitialState,
      providerStore: makeProviderStore(() => [makeProviderRecord()]),
      backend,
      now: () => 1_700_000_200_000,
      homeBriefingTimings: {
        urgentDebounceMs: 15,
        urgentMinGapMs: 30,
        routineMinGapMs: 100,
      },
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const ownerAuth = {
        principalId: "owner",
        grant: makeOwnerGrant(),
        nowMs: 1_700_000_200_000,
      };
      const brief = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(brief.source, "deterministic");
      assert.equal(brief.status, "fallback");

      await appendAndNotifyEvent(baseSql, reactorHost, 1, {
        type: "run.status_changed",
        runId: "run_old",
        status: "completed",
        reason: "done",
        actor: { principalId: "control", principalKind: "system" },
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(askCount, 0, "quiet lab must trigger 0 LLM calls and 0 ensureFx boots");
    } finally {
      await host.unload("thermy");
      await reactorHost.drain({ graceMs: 1_000 });
      await baseSql.end();
    }
  });

  it("debounces bursts, short-circuits unchanged SHA-256 fingerprint, pushes unscoped-only briefing SSE, and enforces scope + MCP/REST/OpenAPI parity", async () => {
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
    const pluginSql = await createPluginSql(baseSql, "thermy");
    let state = makeActiveLabState();

    const door: DoorExecutor = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: ["thermy"],
    });
    const reactorHost = createEventReactorHost({
      sql: baseSql,
      getState: () => state,
      getDoor: () => door,
    });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      eventReactors: reactorHost.pluginHostBridge,
    });

    const askInputs: ThermyHomeSummaryAskInput[] = [];
    let customAskHandler:
      | ((input: ThermyHomeSummaryAskInput) => Promise<ThermyHomeSummaryAskResult>)
      | null = null;
    const backend = createStubThermyBackend({
      onAutonomousHomeSummary: async (input) => {
        askInputs.push(input);
        if (customAskHandler) return customAskHandler(input);
        return {
          text: JSON.stringify({
            headline: "Two runs need decisions while both campaigns stay active",
            narrative:
              "**Kernel Qualification** paused on `att_1` after an Auditor hold. Review the Inbox briefing before overriding.\n\n**Beta Optimization** produced a `+3.8%` candidate waiting for approval.",
          }),
          model: "claude-sonnet-4-6",
        };
      },
    });

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => state,
      getCampaignNames: async () =>
        new Map([
          ["camp_alpha", "Kernel Qualification"],
          ["camp_beta", "Beta Optimization"],
        ]),
      providerStore: makeProviderStore(() => [makeProviderRecord()]),
      backend,
      homeBriefingTimings: {
        urgentDebounceMs: 25,
        urgentMinGapMs: 60,
        routineMinGapMs: 420,
        staleRefreshMs: 60_000,
      },
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const streamEp = host.routes.get("GET /v1/plugins/thermy/stream");
      assert.ok(streamEp, "SSE route must be registered");
      const ownerGrant = makeOwnerGrant();
      const alphaScopedGrant = makeOwnerGrant({
        id: "g-alpha",
        label: "Alpha Scoped",
        scope: { runIds: ["run_alpha"] },
      });

      const ownerSseAc = new AbortController();
      const scopedSseAc = new AbortController();
      const ownerSseRes = await streamEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/stream",
        headers: {},
        query: {},
        signal: ownerSseAc.signal,
        auth: { principalId: "owner" },
        grant: ownerGrant,
      });
      const scopedSseRes = await streamEp.handler({
        method: "GET",
        path: "/v1/plugins/thermy/stream",
        headers: {},
        query: {},
        signal: scopedSseAc.signal,
        auth: { principalId: "owner:alpha" },
        grant: alphaScopedGrant,
      });
      const ownerSse = startSseCollector(
        ownerSseRes.body as ReadableStream<Uint8Array>,
        ownerSseAc,
      );
      const scopedSse = startSseCollector(
        scopedSseRes.body as ReadableStream<Uint8Array>,
        scopedSseAc,
      );

      // 1. Burst of 3 urgent events within debounce window -> coalesces to 1 ask call
      await appendAndNotifyEvent(baseSql, reactorHost, 10, {
        type: "need.opened",
        runId: "run_alpha",
        needId: "need_alpha_1",
        kind: "audit_hold",
        scope: { attemptId: "att_1" },
        summary: "Auditor flagged tests/bench.spec.ts",
      });
      await appendAndNotifyEvent(baseSql, reactorHost, 11, {
        type: "need.opened",
        runId: "run_beta",
        needId: "need_beta_1",
        kind: "approval",
        scope: { attemptId: "att_2" },
        summary: "Approve +3.8% matmul kernel",
      });
      await appendAndNotifyEvent(baseSql, reactorHost, 12, {
        type: "run.status_changed",
        runId: "run_alpha",
        status: "running",
        reason: "started",
        actor: { principalId: "control", principalKind: "system" },
      });

      await waitForCondition(() => askInputs.length === 1);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(askInputs.length, 1, "burst of 3 urgent events must debounce into 1 LLM call");
      assert.equal(askInputs[0]!.effort, "low");

      // Verify SSE pushed event: briefing ONLY to unscoped owner stream (NEVER scoped stream)
      await waitForCondition(() => ownerSse.text.includes("event: briefing"));
      assert.ok(
        !scopedSse.text.includes("event: briefing"),
        "scoped SSE streams must NEVER receive lab-wide briefing SSE events",
      );

      // 2. Unchanged SHA-256 fingerprint short-circuit (0 extra LLM calls on new event with same state)
      await appendAndNotifyEvent(baseSql, reactorHost, 13, {
        type: "run.status_changed",
        runId: "run_beta",
        status: "running",
        reason: "heartbeat",
        actor: { principalId: "control", principalKind: "system" },
      });
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(
        askInputs.length,
        1,
        "unchanged SHA-256 stateFingerprint must short-circuit with 0 extra LLM calls",
      );

      // 3. Routine attempt.promoted respects longer routine cooldown (420ms) when state changes
      state = {
        ...state,
        attempts: {
          att_promo: {
            attemptId: "att_promo",
            runId: "run_beta",
            laneId: "lane_1",
            status: "promoted",
            commitRef: "11223344",
          } as unknown as ControlState["attempts"][string],
        },
      };
      const tBeforeRoutine = Date.now();
      await appendAndNotifyEvent(baseSql, reactorHost, 14, {
        type: "attempt.promoted",
        runId: "run_beta",
        attemptId: "att_promo",
        commitRef: "11223344",
        metricDelta: 0.038,
        actor: { principalId: "judge", principalKind: "system" },
      });
      await waitForCondition(() => askInputs.length === 2, 2_000);
      assert.ok(
        Date.now() - tBeforeRoutine >= 150,
        "routine attempt.promoted must wait for routine cooldown window",
      );

      // 4. Non-blocking briefing_get for unscoped owner vs scoped caller isolation
      const ownerAuth = { principalId: "owner", grant: ownerGrant, nowMs: Date.now() };
      const t0 = performance.now();
      const ownerBrief = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as Record<
        string,
        unknown
      >;
      const elapsedMs = performance.now() - t0;
      assert.ok(
        elapsedMs < 200,
        `briefing_get must stay fast & non-blocking (${elapsedMs.toFixed(1)}ms)`,
      );
      assert.equal(ownerBrief.source, "thermy");
      assert.equal(ownerBrief.status, "ready");
      assert.equal(ownerBrief.headline, "Two runs need decisions while both campaigns stay active");
      assert.ok(String(ownerBrief.narrative).includes("**Kernel Qualification**"));
      assert.equal(ownerBrief.model, "claude-sonnet-4-6");
      assert.equal(ownerBrief.effort, "low");

      // Scoped caller MUST NOT receive owner's lab-wide narrative
      const scopedAuth = {
        principalId: "token:alpha_only",
        grant: alphaScopedGrant,
        nowMs: Date.now(),
      };
      const scopedBrief = (await door.execute("thermy.briefing_get", {}, scopedAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(scopedBrief.source, "deterministic");
      assert.ok(
        !String(scopedBrief.narrative ?? "").includes("Beta Optimization") &&
          !String(scopedBrief.narrative ?? "").includes("Auditor hold") &&
          !String(scopedBrief.headline ?? "").includes("Two runs need decisions"),
        "scoped caller must NEVER receive owner's lab-wide Thermy narrative or out-of-scope runs",
      );
      assert.equal(scopedBrief.activeRunsCount, 1);

      // Scoped caller calling thermy.briefing_refresh -> 403 FORBIDDEN
      await assert.rejects(
        () => door.execute("thermy.briefing_refresh", { force: true }, scopedAuth),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Unscoped autonomous_delegate MCP parity on thermy_briefing_get
      const delegateAuth = {
        principalId: "token:delegate_home",
        grant: createGrantFromProfile({
          id: "g-del-home",
          label: "Delegate Home",
          profile: "autonomous_delegate",
          grantedBy: "owner",
        }),
        nowMs: Date.now(),
      };
      const mcpBrief = await handleMcpRpc(
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "thermy_briefing_get", arguments: {} },
        },
        door,
        delegateAuth,
      );
      const mcpBriefResult = (mcpBrief.body as { result?: { content?: Array<{ text: string }> } })
        ?.result;
      const mcpBriefBody = JSON.parse(mcpBriefResult?.content?.[0]?.text ?? "{}") as Record<
        string,
        unknown
      >;
      assert.equal(mcpBriefBody.source, "thermy");
      assert.equal(
        mcpBriefBody.headline,
        "Two runs need decisions while both campaigns stay active",
      );

      // Idempotent manual briefing_refresh coalesces concurrent calls
      let releaseSlowAsk!: () => void;
      const slowAskStarted = new Promise<void>((resolve) => {
        customAskHandler = async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseSlowAsk = done;
          });
          return {
            text: JSON.stringify({
              headline: "Refreshed Morning Desk headline",
              narrative: "**Kernel Qualification** and **Beta Optimization** refreshed cleanly.",
            }),
            model: "claude-sonnet-4-6",
          };
        };
      });
      const r1 = door.execute("thermy.briefing_refresh", { force: true }, ownerAuth) as Promise<{
        alreadyRunning: boolean;
      }>;
      await slowAskStarted;
      const r2 = (await door.execute("thermy.briefing_refresh", { force: true }, ownerAuth)) as {
        alreadyRunning: boolean;
      };
      assert.equal(r2.alreadyRunning, true, "concurrent briefing_refresh must coalesce");
      releaseSlowAsk();
      await r1;
      await waitForCondition(async () => {
        const b = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as {
          headline: string;
        };
        return b.headline === "Refreshed Morning Desk headline";
      });

      // Internal actor denied 403
      await assert.rejects(
        () =>
          door.execute(
            "thermy.briefing_refresh",
            {},
            {
              principalId: "worker:lane_1",
              callerKind: "run_worker",
              grant: ownerGrant,
              nowMs: Date.now(),
            },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // OpenAPI exposes briefing_get & briefing_refresh
      const openapi = buildOpenApiSpec(door.listActions()) as {
        paths: Record<string, Record<string, unknown>>;
      };
      assert.ok(openapi.paths["/v1/plugins/thermy/briefing"]?.get);
      assert.ok(openapi.paths["/v1/plugins/thermy/briefing/refresh"]?.post);

      await ownerSse.close();
      await scopedSse.close();
    } finally {
      await host.unload("thermy");
      await reactorHost.drain({ graceMs: 1_000 });
      await baseSql.end();
    }
  });

  it("tags home briefing LLM requests with purpose=thermy_home_briefing and strips [thermy-turn:<nonce>] across all 3 llm-bridge branches", async () => {
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
    const llmStore = createLlmExchangeStore({ sql: baseSql });
    const providers: ProviderRecord[] = [
      makeProviderRecord({
        id: "h_anth",
        kind: "anthropic",
        apiShape: "anthropic_messages",
        config: { defaultModel: "claude-sonnet-4-6" },
      }),
      makeProviderRecord({
        id: "h_resp",
        kind: "openai",
        apiShape: "openai_responses",
        config: { defaultModel: "o3-mini" },
      }),
      makeProviderRecord({
        id: "h_chat",
        kind: "local_http",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1:8b" },
      }),
    ];
    const overrides = new Map<string, ThermyTurnOverride>([
      ["home-nonce-1", { effort: "low", purpose: "thermy_home_briefing" }],
      ["home-nonce-2", { effort: "low", purpose: "thermy_home_briefing" }],
      ["home-nonce-3", { effort: "low", purpose: "thermy_home_briefing" }],
    ]);
    const bodies: Record<string, unknown>[] = [];
    let tickNow = 1_700_000_200_000;
    const llmFetch = createThermyLlmFetch({
      providerStore: makeProviderStore(() => providers),
      llmStore,
      resolveHost: async () => ["203.0.113.10"],
      resolveTurnOverride: (n) => overrides.get(n),
      now: () => {
        tickNow += 10;
        return tickNow;
      },
      baseFetch: async (urlInput, init) => {
        const url = typeof urlInput === "string" ? urlInput : String(urlInput);
        const rawBody =
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : init?.body instanceof ArrayBuffer
                ? new TextDecoder().decode(new Uint8Array(init.body))
                : "{}";
        bodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        if (url.includes("/messages")) {
          const sse = [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"{\\"headline\\":\\"Ok\\",\\"narrative\\":\\"Ok\\"}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.includes("/responses")) {
          return new Response(
            JSON.stringify({
              id: "r1",
              output_text: '{"headline":"Ok","narrative":"Ok"}',
              usage: { input_tokens: 5, output_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "c1",
            choices: [
              { message: { role: "assistant", content: '{"headline":"Ok","narrative":"Ok"}' } },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      const rAnth = await llmFetch(`${buildThermyProviderBaseUrl("h_anth")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          stream: true,
          messages: [
            {
              role: "system",
              content: `Home rules\n${formatThermyTurnNonceMarker("home-nonce-1")}`,
            },
            { role: "user", content: "Digest" },
          ],
        }),
      });
      await rAnth.text();
      await llmFetch(`${buildThermyProviderBaseUrl("h_resp")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "o3-mini",
          stream: false,
          messages: [
            {
              role: "system",
              content: `Home rules\n${formatThermyTurnNonceMarker("home-nonce-2")}`,
            },
            { role: "user", content: "Digest" },
          ],
        }),
      });
      await llmFetch(`${buildThermyProviderBaseUrl("h_chat")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "llama3.1:8b",
          stream: false,
          messages: [
            {
              role: "system",
              content: `Home rules\n${formatThermyTurnNonceMarker("home-nonce-3")}`,
            },
            { role: "user", content: "Digest" },
          ],
        }),
      });

      assert.equal(bodies.length, 3);
      for (const b of bodies) {
        assert.ok(!JSON.stringify(b).includes("[thermy-turn:"));
      }
      assert.equal(bodies[2]!.reasoning_effort, undefined);

      await llmStore.flush();
      const rows = await baseSql<{ purpose: string }>`
        SELECT purpose FROM thermite_llm_requests ORDER BY started_at_ms ASC
      `;
      assert.deepEqual(
        rows.map((r) => r.purpose),
        ["thermy_home_briefing", "thermy_home_briefing", "thermy_home_briefing"],
      );
    } finally {
      await baseSql.end();
    }
  });

  it("clears orphaned home_briefings status='updating' rows on Control restart without wedging Home Refresh", async () => {
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
    const pluginSql = await createPluginSql(baseSql, "thermy");
    const state = makeActiveLabState();
    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: ["thermy"],
    });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    const backend = createStubThermyBackend({
      onAutonomousHomeSummary: async () => ({
        text: JSON.stringify({
          headline: "Recovered Morning Desk summary",
          narrative: "**Kernel Qualification** is active after restart.",
        }),
        model: "claude-sonnet-4-6",
      }),
    });

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => state,
      // Disable providerStore so Case A asserts clean fallback status without triggering auto lazy warm mid-assertion
      backend,
      now: () => 1_700_000_200_000,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const ownerAuth = {
        principalId: "owner",
        grant: makeOwnerGrant(),
        nowMs: 1_700_000_200_000,
      };

      // Case A: Restart while first summary was 'updating' with NULL headline/narrative -> recovers to 'fallback'
      await pluginSql`
        INSERT INTO home_briefings (owner_principal_id, status, headline, narrative, updated_at)
        VALUES ('owner', 'updating', NULL, NULL, NOW())
        ON CONFLICT (owner_principal_id) DO UPDATE SET
          status = 'updating',
          headline = NULL,
          narrative = NULL,
          updated_at = NOW()
      `;
      await host.unload("thermy");
      await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

      const [rowA] = await pluginSql<{ status: string }>`
        SELECT status FROM home_briefings WHERE owner_principal_id = 'owner'
      `;
      assert.equal(rowA?.status, "fallback");
      const briefA = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(briefA.source, "deterministic");
      assert.equal(
        briefA.status,
        "fallback",
        "empty orphaned updating row must NOT wedge Home on 'updating'",
      );

      // Case B: Restart while refreshing an existing valid summary -> restores 'ready' with prior prose
      await pluginSql`
        UPDATE home_briefings
        SET status = 'updating',
            headline = 'Previous valid headline',
            narrative = '**Kernel Qualification** was running smoothly.',
            updated_at = NOW()
        WHERE owner_principal_id = 'owner'
      `;
      await host.unload("thermy");
      await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

      const [rowB] = await pluginSql<{ status: string }>`
        SELECT status FROM home_briefings WHERE owner_principal_id = 'owner'
      `;
      assert.equal(rowB?.status, "ready");
      const briefB = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(briefB.source, "thermy");
      assert.equal(
        briefB.status,
        "ready",
        "populated orphaned updating row must restore to 'ready', not wedge on 'updating'",
      );
      assert.equal(briefB.headline, "Previous valid headline");
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });

  it("does not return stuck status 'updating' on thermy.briefing_get when offline (cloud provider) or at daily spend cap", async () => {
    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
    const pluginSql = await createPluginSql(baseSql, "thermy");
    const state = makeActiveLabState();
    let offline = true;
    let dailySpendUsd = 0;
    let summaryCalls = 0;

    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: ["thermy"],
    });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs: Date.now() }),
      registerPluginActions: (p, defs) => door.registerPluginActions(p, defs),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      isOfflineMode: async () => offline,
    });

    const backend = createStubThermyBackend({
      onAutonomousHomeSummary: async () => {
        summaryCalls += 1;
        return {
          text: JSON.stringify({ headline: "Should not run", narrative: "Blocked." }),
          model: "claude-sonnet-4-6",
        };
      },
    });

    const providerStore = makeProviderStore(() => [makeProviderRecord({ authKind: "api_key" })]);
    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => state,
      providerStore,
      backend,
      getDailySpendUsd: async () => dailySpendUsd,
      now: () => 1_700_000_300_000,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const ownerAuth = {
        principalId: "owner",
        grant: makeOwnerGrant(),
        nowMs: 1_700_000_300_000,
      };

      // 1. Offline with cloud provider -> immediate fallback, never stuck "updating"
      const offlineRes = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(offlineRes.status, "fallback");
      assert.equal(offlineRes.source, "deterministic");
      assert.equal(summaryCalls, 0);

      // 2. Online but daily spend cap reached -> immediate fallback, never stuck "updating"
      offline = false;
      dailySpendUsd = 10;
      await door.execute("thermy.config_update", { dailySpendCapUsd: 5 }, ownerAuth);
      const capRes = (await door.execute("thermy.briefing_get", {}, ownerAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(capRes.status, "fallback");
      assert.equal(capRes.source, "deterministic");
      assert.equal(summaryCalls, 0);
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });

  it("scales Morning Desk maxOutputTokens by autoBriefEffort with reasoning headroom and clamps to model limits", async () => {
    assert.deepEqual(HOME_BRIEFING_MAX_OUTPUT_TOKENS, {
      low: 4_096,
      default: 4_096,
      medium: 8_192,
      high: 16_384,
    });
    assert.equal(HOME_BRIEFING_TIMEOUT_MS, 60_000);
    assert.equal(resolveHomeBriefingMaxOutputTokens("low"), 4_096);
    assert.equal(resolveHomeBriefingMaxOutputTokens("default"), 4_096);
    assert.equal(resolveHomeBriefingMaxOutputTokens("medium"), 8_192);
    assert.equal(resolveHomeBriefingMaxOutputTokens("high"), 16_384);
    assert.equal(resolveHomeBriefingMaxOutputTokens(undefined), 4_096);

    // Clamping preserves reasoning headroom on normal models, respects model maxOutputTokens,
    // and stays strictly below small contextWindow so libfx never throws RangeError.
    assert.equal(
      clampHomeBriefingMaxOutputTokens(8_192, { contextWindow: 128_000, maxOutputTokens: 16_384 }),
      8_192,
    );
    assert.equal(
      clampHomeBriefingMaxOutputTokens(16_384, { contextWindow: 128_000, maxOutputTokens: 4_096 }),
      4_096,
    );
    assert.equal(clampHomeBriefingMaxOutputTokens(4_096, { contextWindow: 4_096 }), 2_048);
    assert.equal(clampHomeBriefingMaxOutputTokens(16_384, { contextWindow: 32_768 }), 16_384);
    assert.equal(clampHomeBriefingMaxOutputTokens(4_096, { contextWindow: 2 }), 1);

    const baseSql = await createTestPgSql();
    await migrateControlDb(baseSql);
    const pluginSql = await createPluginSql(baseSql, "thermy");
    const state = makeActiveLabState();
    const askInputs: ThermyHomeSummaryAskInput[] = [];

    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: ["thermy"],
    });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs: Date.now() }),
      registerPluginActions: (p, defs) => door.registerPluginActions(p, defs),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    const backend = createStubThermyBackend({
      onAutonomousHomeSummary: async (input) => {
        askInputs.push(input);
        return {
          text: JSON.stringify({
            headline: "Two runs active with clear progress",
            narrative: "**Kernel Qualification** and **Beta Optimization** are running normally.",
          }),
          model: "o4-mini",
        };
      },
    });

    const def = createThermyPlugin({
      getDoor: () => door,
      getState: () => state,
      providerStore: makeProviderStore(() => [
        makeProviderRecord({
          id: "prov_openai",
          kind: "openai",
          apiShape: "openai_responses",
          config: { defaultModel: "o4-mini" },
        }),
      ]),
      backend,
      now: () => 1_700_000_400_000,
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    try {
      const ownerAuth = {
        principalId: "owner",
        grant: makeOwnerGrant(),
        nowMs: 1_700_000_400_000,
      };
      for (const [effort, expectedMax] of [
        ["low", 4_096],
        ["default", 4_096],
        ["medium", 8_192],
        ["high", 16_384],
      ] as const) {
        await door.execute("thermy.config_update", { autoBriefEffort: effort }, ownerAuth);
        await door.execute("thermy.briefing_refresh", { force: true }, ownerAuth);
        const last = askInputs.at(-1);
        assert.ok(last, `expected askAutonomousHomeSummary call for effort=${effort}`);
        assert.equal(last.effort, effort);
        assert.equal(last.maxOutputTokens, expectedMax);
        assert.equal(last.timeoutMs, 60_000);
      }
    } finally {
      await host.unload("thermy");
      await baseSql.end();
    }
  });
});
