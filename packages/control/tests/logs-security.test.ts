import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createGrantFromProfile } from "@thermite/core/policy";
import type { LogEntry } from "@thermite/core/telemetry";
import { createLibfxHarnessPlugin } from "@thermite/harness-libfx";
import { createControlServer } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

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

async function readSseLogs(
  url: string,
  headers: Record<string, string>,
  onConnected: () => Promise<void>,
  expectedLogs: number,
  timeoutMs = 2_500,
): Promise<LogEntry[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const res = await fetch(url, { headers, signal: ac.signal });
  assert.equal(res.status, 200, `Expected 200 SSE on ${url}, got ${res.status}`);
  const reader = res.body?.getReader();
  assert.ok(reader, "Expected SSE stream body");
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let triggered = false;
  const entries: LogEntry[] = [];

  try {
    while (entries.length < expectedLogs) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf("\n\n");
      while (idx >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let evName = "";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) evName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (evName === "connected" && !triggered) {
          triggered = true;
          await onConnected();
        } else if (evName === "log" && dataLines.length > 0) {
          entries.push(JSON.parse(dataLines.join("\n")) as LogEntry);
        }
        idx = buf.indexOf("\n\n");
      }
    }
  } catch (err) {
    if (!(err instanceof Error && err.name === "AbortError")) throw err;
  } finally {
    clearTimeout(timer);
    ac.abort();
    await reader.cancel().catch(() => {});
  }
  return entries;
}

test("logs-security: adversarial PolicyGrant scoping (run_worker/run_advisor, run-scoped, campaign-only-scoped, system_log/audit isolation, viaWebPairing settings guard)", async () => {
  const sql = await createTestPgSql();
  const baseNow = 1_770_000_000_000;
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    now: () => baseNow,
  });

  try {
    // Bootstrap owner session & mint tokens
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-logs-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    // Seed two runs in two campaigns
    for (const [runId, campaignId, attId] of [
      ["run-A", "camp-A", "att-A"],
      ["run-B", "camp-B", "att-B"],
    ] as const) {
      await ctl.record.dispatch({
        type: "run.created",
        runId,
        campaignId,
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: attId,
        laneId: "lane-1",
        commitRef: "abc1234",
        summary: `Attempt for ${runId}`,
      });
    }

    // Seed attempt logs for run-A & run-B, plus system_log (runId: null)
    ctl.logIngestWriter.push({
      streamId: "job:j-A",
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "run-A",
      campaignId: "camp-A",
      attemptId: "att-A",
      jobId: "j-A",
      stepId: "goal_2",
      machineId: "m-1",
      laneId: "lane-1",
      text: "alpha-only-error line 1\nalpha-only-error line 2",
      atMs: baseNow + 100,
    });
    ctl.logIngestWriter.push({
      streamId: "job:j-B",
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "run-B",
      campaignId: "camp-B",
      attemptId: "att-B",
      jobId: "j-B",
      stepId: "goal_2",
      machineId: "m-1",
      laneId: "lane-1",
      text: "beta-secret-error line 1\nbeta-secret-error line 2",
      atMs: baseNow + 200,
    });
    ctl.logIngestWriter.push({
      streamId: "job:self_test:m-1:sec",
      source: "system_log",
      stream: "system",
      level: "info",
      runId: null,
      campaignId: null,
      jobId: "self_test:m-1:sec",
      machineId: "m-1",
      text: "system-only-self-test-output",
      atMs: baseNow + 300,
    });
    await ctl.logIngestWriter.flush();

    // Seed LLM requests for run-A & run-B
    for (const [reqId, runId, campaignId, attId] of [
      ["req-A", "run-A", "camp-A", "att-A"],
      ["req-B", "run-B", "camp-B", "att-B"],
    ] as const) {
      ctl.llmExchangeStore.record({
        requestId: reqId,
        runId,
        campaignId,
        attemptId: attId,
        laneId: "lane-1",
        role: "worker",
        sessionId: `sess-${runId}`,
        providerId: "openai",
        modelId: "gpt-5.4",
        apiShape: "openai_responses",
        purpose: "agent",
        retryAttempt: 0,
        httpStatus: 200,
        startedAtMs: baseNow + 400,
        ttftMs: 120,
        durationMs: 900,
        tokensIn: 500,
        tokensOut: 120,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        reasoningTokens: 40,
        costUsd: 0.01,
        stopReason: "end_turn",
        errorMessage: null,
        requestBody: { messages: [{ role: "user", content: `prompt for ${runId}` }] },
        responseBody: { text: `response for ${runId}` },
      });
    }
    await ctl.llmExchangeStore.flush();

    // Emit an audit row via owner action so thermite_audit is populated
    await ownerClient.call("settings.update", {
      patch: { observability: { logRetentionDays: 14 } },
    });

    // Discover entry IDs as owner
    const allOwner = await ownerClient.call("logs.query", { limit: 100 });
    const entryA = allOwner.entries.find((e) => e.runId === "run-A" && e.source === "attempt_log");
    const entryB = allOwner.entries.find((e) => e.runId === "run-B" && e.source === "attempt_log");
    const entrySys = allOwner.entries.find(
      (e) => e.source === "system_log" && e.stream === "system",
    );
    const entryAud = allOwner.entries.find(
      (e) => e.source === "system_log" && e.stream === "audit",
    );
    assert.ok(
      entryA && entryB && entrySys && entryAud,
      "Expected seeded entries across all sources",
    );

    // Create scoped & unscoped tokens
    const runATok = await ownerClient.call("tokens.create", {
      label: "run-a-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: ["run-A"] },
    });
    const campATok = await ownerClient.call("tokens.create", {
      label: "camp-a-viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { campaignIds: ["camp-A"] },
    });
    const unscopedViewerTok = await ownerClient.call("tokens.create", {
      label: "unscoped-viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const runsReadOnlyTok = await ownerClient.call("tokens.create", {
      label: "runs-read-only-no-settings",
      principalKind: "operator_token",
      capabilities: ["runs:read"],
    });

    const runAClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { authorization: `Bearer ${runATok.token}` },
    });
    const campAClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { authorization: `Bearer ${campATok.token}` },
    });
    const viewerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { authorization: `Bearer ${unscopedViewerTok.token}` },
    });
    const runsOnlyClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { authorization: `Bearer ${runsReadOnlyTok.token}` },
    });

    // 1. run_worker & run_advisor ALWAYS 403 FORBIDDEN across Door & REST (including /v1/logs/live)
    const ownerGrant = createGrantFromProfile({
      id: "g-owner-int",
      label: "owner",
      profile: "owner",
      principalKind: "owner_session",
      grantedBy: "test",
    });
    for (const callerKind of ["run_worker", "run_advisor"] as const) {
      const intAuth = {
        principalId: `${callerKind}:1`,
        grant: ownerGrant,
        nowMs: baseNow,
        callerKind,
      };
      for (const [act, input] of [
        ["logs.query", {}],
        ["logs.facets", {}],
        ["logs.context", { entryId: entryA.id }],
        ["attempts.logs", { runId: "run-A", attemptId: "att-A" }],
        ["llm_requests.list", {}],
        ["llm_requests.get", { requestId: "req-A" }],
        ["events.list", { runId: "run-A" }],
      ] as const) {
        await assert.rejects(
          () => ctl.door.execute(act, input, intAuth),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
          `Expected 403 for ${callerKind} on ${act}`,
        );
      }
      const sseInt = await fetch(`${ctl.url}/v1/logs/live`, {
        headers: { cookie: ownerCookie, "x-thermite-internal-role": callerKind },
      });
      assert.equal(sseInt.status, 403, `Expected 403 for ${callerKind} on /v1/logs/live`);
    }

    // Unauthenticated rejected 401
    assert.equal((await fetch(`${ctl.url}/v1/logs`)).status, 401);
    assert.equal((await fetch(`${ctl.url}/v1/logs/live`)).status, 401);
    assert.equal((await fetch(`${ctl.url}/v1/llm-requests`)).status, 401);

    // 2. Both run-scoped AND campaign-only-scoped tokens:
    for (const [label, client] of [
      ["run-scoped", runAClient],
      ["campaign-only-scoped", campAClient],
    ] as const) {
      // logs.query({}) -> ONLY run-A rows, ZERO run-B, ZERO system_log/audit/run_id IS NULL
      const qRes = await client.call("logs.query", { limit: 100 });
      assert.ok(qRes.entries.length > 0, `${label}: expected run-A entries`);
      assert.equal(
        qRes.entries.some((e) => e.runId !== "run-A" || e.source === "system_log"),
        false,
        `${label}: leaked cross-run or system/audit row`,
      );
      // logs.query({ runId: "run-B" }) & unknown -> 403
      await assert.rejects(
        () => client.call("logs.query", { runId: "run-B" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `${label}: logs.query(run-B) must 403`,
      );
      await assert.rejects(
        () => client.call("logs.query", { runId: "run-unknown" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `${label}: logs.query(unknown) must 403`,
      );

      // logs.facets({}) -> ONLY run-A
      const fRes = await client.call("logs.facets", {});
      assert.deepEqual(
        fRes.facets.runId.map((b) => b.value),
        ["run-A"],
        `${label}: facets must only contain run-A`,
      );
      await assert.rejects(
        () => client.call("logs.facets", { runId: "run-B" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // attempts.logs -> 200 on run-A, 403 on run-B & unknown
      const attOk = await client.call("attempts.logs", { runId: "run-A", attemptId: "att-A" });
      assert.ok(attOk.entries.length >= 2, `${label}: expected att-A log entries`);
      await assert.rejects(
        () => client.call("attempts.logs", { runId: "run-B", attemptId: "att-B" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `${label}: attempts.logs(run-B) must 403`,
      );
      await assert.rejects(
        () => client.call("attempts.logs", { runId: "run-unknown", attemptId: "att-X" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `${label}: attempts.logs(unknown) must 403`,
      );

      // llm_requests.list -> ONLY req-A
      const llmList = await client.call("llm_requests.list", {});
      assert.deepEqual(
        llmList.requests.map((r) => r.requestId),
        ["req-A"],
        `${label}: llm_requests.list must only return req-A`,
      );
      assert.equal("requestBody" in (llmList.requests[0] as Record<string, unknown>), false);

      // llm_requests.get -> 200 on req-A, 403 on req-B & unknown
      const llmOk = await client.call("llm_requests.get", { requestId: "req-A" });
      assert.equal(llmOk.requestId, "req-A");
      assert.ok(llmOk.requestBody && llmOk.responseBody);
      await assert.rejects(
        () => client.call("llm_requests.get", { requestId: "req-B" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `${label}: llm_requests.get(req-B) must 403`,
      );
      await assert.rejects(
        () => client.call("llm_requests.get", { requestId: "req-unknown" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `${label}: llm_requests.get(unknown) must 403`,
      );

      // logs.context -> 200 on entryA, 403 on entryB, system_log, audit, & unknown
      const entryAId: string = entryA.id;
      const ctxOk = await client.call("logs.context", {
        entryId: entryAId,
        before: 20,
        after: 20,
      });
      assert.equal(ctxOk.targetId, entryAId);
      for (const forbiddenId of [entryB.id, entrySys.id, entryAud.id, "chunk:999999:0"]) {
        await assert.rejects(
          () => client.call("logs.context", { entryId: forbiddenId }),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
          `${label}: logs.context(${forbiddenId}) must 403`,
        );
      }

      // events.list -> 200 on run-A (including campaign-only-scoped!), 403 on run-B, unknown, or omitted
      const evOk = await client.call("events.list", { runId: "run-A" });
      assert.ok(evOk.events.length > 0 && evOk.events.every((e) => e.runId === "run-A"));
      await assert.rejects(
        () => client.call("events.list", { runId: "run-B" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => client.call("events.list", { runId: "run-unknown" }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => client.call("events.list", {}),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }

    // 3. thermite_audit requires unscoped settings:read
    const viewerLogs = await viewerClient.call("logs.query", {
      sources: ["system_log"],
      limit: 100,
    });
    assert.ok(viewerLogs.entries.some((e) => e.stream === "system"));
    assert.ok(viewerLogs.entries.some((e) => e.stream === "audit"));

    const runsOnlyLogs = await runsOnlyClient.call("logs.query", {
      sources: ["system_log"],
      limit: 100,
    });
    assert.ok(runsOnlyLogs.entries.some((e) => e.stream === "system"));
    assert.equal(
      runsOnlyLogs.entries.some((e) => e.stream === "audit"),
      false,
      "runs:read-only token without settings:read must not receive thermite_audit rows",
    );
    await assert.rejects(
      () => runsOnlyClient.call("logs.context", { entryId: entryAud.id }),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // 4. settings.update observability.* validation, audit & viaWebPairing guard
    await assert.rejects(
      () =>
        ownerClient.call("settings.update", { patch: { observability: { logRetentionDays: 0 } } }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    const webPairAuth = {
      principalId: "owner:webpair",
      grant: ownerGrant,
      nowMs: baseNow,
      viaWebPairing: true,
    };
    await assert.rejects(
      () =>
        ctl.door.execute(
          "settings.update",
          { patch: { observability: { logRetentionDays: 7 } } },
          webPairAuth,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      "viaWebPairing must block logRetentionDays reduction",
    );
    await assert.rejects(
      () =>
        ctl.door.execute(
          "settings.update",
          { patch: { observability: { maxJobLogBytes: 524_288 } } },
          webPairAuth,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      "viaWebPairing must block maxJobLogBytes reduction",
    );
    await assert.rejects(
      () =>
        ctl.door.execute(
          "settings.update",
          { patch: { observability: { captureLlmPayloads: "full" } } },
          webPairAuth,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      "viaWebPairing must block captureLlmPayloads=full escalation",
    );
    // Non-destructive viaWebPairing update (increasing retention & downgrading to metadata_only) succeeds
    const nonDestructive = await ctl.door.execute(
      "settings.update",
      { patch: { observability: { logRetentionDays: 30, captureLlmPayloads: "metadata_only" } } },
      webPairAuth,
    );
    assert.equal(
      (nonDestructive.settings.observability as Record<string, unknown>).logRetentionDays,
      30,
    );
    assert.equal(
      (nonDestructive.settings.observability as Record<string, unknown>).captureLlmPayloads,
      "metadata_only",
    );
    // Owner session (non-web-pairing) CAN set full + lower retention & writes thermite_audit
    await ownerClient.call("settings.update", {
      patch: { observability: { logRetentionDays: 7, captureLlmPayloads: "full" } },
    });
    const obsAudits = await sql<{ action: string }>`
      SELECT action FROM thermite_audit WHERE action = 'settings.observability_update'
    `;
    assert.ok(obsAudits.length >= 2, "Expected settings.observability_update audit rows");

    // 5. GET /v1/logs/live SSE: rejects out-of-scope runId upfront, filters every frame by PolicyGrant & query, lightweight LLM metadata only
    const badSse = await fetch(`${ctl.url}/v1/logs/live?runId=run-B`, {
      headers: { authorization: `Bearer ${runATok.token}` },
    });
    assert.equal(badSse.status, 403);
    const badCampSse = await fetch(`${ctl.url}/v1/logs/live?runId=run-B`, {
      headers: { authorization: `Bearer ${campATok.token}` },
    });
    assert.equal(badCampSse.status, 403);

    const sseFrames = await readSseLogs(
      `${ctl.url}/v1/logs/live`,
      { authorization: `Bearer ${campATok.token}` },
      async () => {
        // Push run-B, system_log, run-A, and LLM exchanges for run-B & run-A
        ctl.logIngestWriter.push({
          streamId: "job:live-B",
          source: "attempt_log",
          stream: "stdout",
          runId: "run-B",
          campaignId: "camp-B",
          text: "live-run-B-must-not-appear",
          atMs: baseNow + 1_000,
        });
        ctl.logIngestWriter.push({
          streamId: "job:self_test:live",
          source: "system_log",
          stream: "system",
          runId: null,
          campaignId: null,
          text: "live-system-must-not-appear",
          atMs: baseNow + 1_001,
        });
        ctl.logIngestWriter.push({
          streamId: "job:live-A",
          source: "attempt_log",
          stream: "stderr",
          runId: "run-A",
          campaignId: "camp-A",
          attemptId: "att-A",
          stepId: "goal_2",
          text: "live-run-A-visible",
          atMs: baseNow + 1_002,
        });
        ctl.llmExchangeStore.record({
          requestId: "req-live-B",
          runId: "run-B",
          campaignId: "camp-B",
          role: "worker",
          sessionId: "sess-live-B",
          providerId: "openai",
          modelId: "gpt-5.4",
          apiShape: "openai_responses",
          purpose: "agent",
          retryAttempt: 0,
          httpStatus: 200,
          startedAtMs: baseNow + 1_003,
          ttftMs: 50,
          durationMs: 200,
          tokensIn: 10,
          tokensOut: 5,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: 0.001,
          stopReason: "end_turn",
          errorMessage: null,
          requestBody: { messages: [{ role: "user", content: "SECRET_PROMPT_BODY_B" }] },
          responseBody: { text: "SECRET_RESPONSE_BODY_B" },
        });
        ctl.llmExchangeStore.record({
          requestId: "req-live-A",
          runId: "run-A",
          campaignId: "camp-A",
          role: "worker",
          sessionId: "sess-live-A",
          providerId: "anthropic",
          modelId: "claude-sonnet-4",
          apiShape: "anthropic_messages",
          purpose: "agent",
          retryAttempt: 0,
          httpStatus: 200,
          startedAtMs: baseNow + 1_004,
          ttftMs: 80,
          durationMs: 420,
          tokensIn: 120,
          tokensOut: 40,
          cacheReadTokens: 60,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: 0.002,
          stopReason: "end_turn",
          errorMessage: null,
          requestBody: { messages: [{ role: "user", content: "SECRET_PROMPT_BODY_A" }] },
          responseBody: { text: "SECRET_RESPONSE_BODY_A" },
        });
      },
      2,
    );

    assert.equal(sseFrames.length, 2);
    assert.equal(sseFrames[0]?.runId, "run-A");
    assert.equal(sseFrames[0]?.message, "live-run-A-visible");
    assert.equal(sseFrames[1]?.source, "llm_request");
    assert.equal(sseFrames[1]?.requestId, "req-live-A");
    const sseSerialized = JSON.stringify(sseFrames);
    assert.equal(sseSerialized.includes("live-run-B"), false);
    assert.equal(sseSerialized.includes("live-system"), false);
    assert.equal(
      sseSerialized.includes("SECRET_PROMPT_BODY"),
      false,
      "SSE must never stream LLM requestBody",
    );
    assert.equal(
      sseSerialized.includes("SECRET_RESPONSE_BODY"),
      false,
      "SSE must never stream LLM responseBody",
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("logs-e2e: onJobLive enrichment, system_log retention, Control restart survival, REST/MCP parity, and bootstrap forwardLiveEvents=false LLM capture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-logs-e2e-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const baseNow = 1_771_000_000_000;

  let ctl1: Awaited<ReturnType<typeof createControlServer>> | null = null;
  let ctl2: Awaited<ReturnType<typeof createControlServer>> | null = null;
  try {
    ctl1 = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: false,
      now: () => baseNow,
    });

    const boot = await postJson(`${ctl1.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-e2e-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient1 = createThermiteClient({
      baseUrl: ctl1.url,
      headers: { cookie: ownerCookie },
    });
    const ownerTok = await ownerClient1.call("tokens.create", {
      label: "e2e-owner-bearer",
      principalKind: "operator_token",
      profile: "owner",
    });

    await ctl1.record.dispatch({
      type: "machine.enrolled",
      machineId: "m-gpu-1",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [{ id: "gpu-0", kind: "cuda", name: "GPU 0" }],
    });
    await ctl1.record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-gpu-1",
      passed: true,
      proofDigest: "1".repeat(64),
    });
    await ctl1.record.dispatch({
      type: "run.created",
      runId: "run-e2e",
      campaignId: "camp-e2e",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    });
    await ctl1.record.dispatch({
      type: "attempt.submitted",
      runId: "run-e2e",
      attemptId: "att-189575d6",
      laneId: "lane-1",
      commitRef: "deadbeef",
      summary: "Multi-step goal attempt",
    });
    await ctl1.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-e2e:att-189575d6:1",
      runId: "run-e2e",
      attemptId: "att-189575d6",
      laneId: "lane-1",
      machineId: "m-gpu-1",
      deviceIds: ["gpu-0"],
      kind: "measure",
      deadlineAt: baseNow + 60_000,
    });
    await ctl1.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-e2e:prep_1_abc",
      runId: "run-e2e",
      laneId: "prepare-runtime",
      machineId: "m-gpu-1",
      deviceIds: ["gpu-0"],
      kind: "build",
      deadlineAt: baseNow + 60_000,
    });

    // Observe enriched rebroadcast on t.run.run-e2e.live.job
    const rebroadcast: Array<Record<string, unknown>> = [];
    const sub = await bus.subscribeLive("t.run.run-e2e.live.job", (m) => {
      if (m.data && typeof m.data === "object") {
        rebroadcast.push(m.data as Record<string, unknown>);
      }
    });

    // Simulate runner live chunks via TestRunnerBusPort: multi-step attempt (structured stepId + legacy prefix + Bearer secret), prepare_runtime, and self_test maintenance job
    const runner = bus.createRunnerPort("m-gpu-1");
    const leakedBearer = ["thm", "e2e", "secret", "token", "abcdef123456"].join("_");
    await runner.publishLive("job:run-e2e:att-189575d6:1", {
      jobId: "job:run-e2e:att-189575d6:1",
      machineId: "m-gpu-1",
      stream: "stdout",
      seq: 1,
      atMs: baseNow + 100,
      data: `[step:build] compiling kernel with Authorization: Bearer ${leakedBearer}\n`,
    });
    await runner.publishLive("job:run-e2e:att-189575d6:1", {
      jobId: "job:run-e2e:att-189575d6:1",
      machineId: "m-gpu-1",
      stream: "stderr",
      stepId: "goal_2",
      seq: 2,
      atMs: baseNow + 200,
      data: "CUDA error: illegal memory access (exit 134)\n",
    });
    await runner.publishLive("job:run-e2e:prep_1_abc", {
      jobId: "job:run-e2e:prep_1_abc",
      machineId: "m-gpu-1",
      stream: "stdout",
      seq: 1,
      atMs: baseNow + 250,
      data: "[prepare_runtime] stage=cached image=cuda:12.4\n",
    });
    await runner.publishLive("self_test:m-gpu-1:nonce1", {
      jobId: "self_test:m-gpu-1:nonce1",
      machineId: "m-gpu-1",
      runId: "system",
      stream: "stdout",
      seq: 1,
      atMs: baseNow + 300,
      data: "wall self-test passed cleanly\n",
    });

    // Emit job.finished via runner port to verify markStreamOutcome
    await runner.publishJobResult({
      jobId: "job:run-e2e:att-189575d6:1",
      machineId: "m-gpu-1",
      runId: "run-e2e",
      outcome: "invalid",
      error: "exit 134",
    });
    await runner.publishJobResult({
      jobId: "job:run-e2e:prep_1_abc",
      machineId: "m-gpu-1",
      runId: "run-e2e",
      outcome: "ok",
    });
    await runner.close();
    await ctl1.logIngestWriter.flush();
    sub.unsubscribe();

    // Assert enriched rebroadcast carried full correlation fields
    const goalChunk = rebroadcast.find((r) => r.stepId === "goal_2");
    assert.ok(goalChunk, "Expected enriched rebroadcast frame with stepId=goal_2");
    assert.equal(goalChunk.runId, "run-e2e");
    assert.equal(goalChunk.campaignId, "camp-e2e");
    assert.equal(goalChunk.attemptId, "att-189575d6");
    assert.equal(goalChunk.laneId, "lane-1");
    assert.equal(goalChunk.jobKind, "measure");
    assert.equal(goalChunk.seq, 2);

    // Exercise harness-libfx with forwardLiveEvents=false (no onLiveEvent) + 429 retry -> 200 SSE -> llmExchangeStore
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      fetchCalls += 1;
      assert.ok(init?.headers);
      if (fetchCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limited 429" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      const sse = [
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"role":"assistant","content":"Bootstrap proposal ok"},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":42,"completion_tokens":7}}\n\n',
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": "req-hdr-ok",
          "set-cookie": "session=secret-cookie-must-strip",
        },
      });
    };
    const harness = createLibfxHarnessPlugin({
      runId: "run-e2e",
      campaignId: "camp-e2e",
      scratchDir: join(dir, "scratch"),
      fetch: mockFetch,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      onLlmExchange: (ex) => ctl1?.llmExchangeStore.record(ex),
      // Deliberately omit onLiveEvent (simulating Teacher bootstrap forwardLiveEvents = false!)
    });
    const sess = await harness.openSession({
      sessionId: "boot-run-e2e-1",
      role: "advisor",
      model: { id: "gpt-5.4" },
      provider: { id: "openai", authKind: "api_key", apiShape: "openai_chat" },
      credentials: async () => ({
        apiKey: ["sk", "fake", "bootstrap", "key", "987654321"].join("-"),
      }),
      instructions: "Inspect repo",
      tools: [],
      workspaceDir: dir,
    });
    for await (const _ev of sess.runTurn("Propose campaign")) {
      // drain turn
    }
    await sess.close();
    await ctl1.llmExchangeStore.flush();

    // Restart Control server (wipes in-memory RunLiveBuffer!) on the same PGlite SQL instance
    await ctl1.close();
    ctl1 = null;

    ctl2 = await createControlServer({
      sql,
      port: 0,
      noAuthLoopback: false,
      now: () => baseNow + 10_000,
    });
    const ownerClient2 = createThermiteClient({
      baseUrl: ctl2.url,
      headers: { authorization: `Bearer ${ownerTok.token}` },
    });

    // 1. Attempt logs survive restart with scrubbed secrets, stepId, and outcome
    const attLogs = await ownerClient2.call("attempts.logs", {
      runId: "run-e2e",
      attemptId: "att-189575d6",
    });
    assert.equal(attLogs.streams.length, 1);
    assert.equal(attLogs.streams[0]?.outcome, "invalid");
    assert.equal(attLogs.entries.length, 2);
    assert.equal(attLogs.entries[0]?.stepId, "build");
    assert.equal(
      attLogs.entries[0]?.message.includes(leakedBearer),
      false,
      "Secret must be scrubbed",
    );
    assert.match(attLogs.entries[0]?.message ?? "", /\[REDACTED\]/);
    assert.equal(attLogs.entries[1]?.stepId, "goal_2");
    assert.equal(attLogs.entries[1]?.stream, "stderr");
    assert.match(attLogs.entries[1]?.message ?? "", /exit 134/);

    // 2. Prepare log & self_test system_log survived restart!
    const prepLogs = await ownerClient2.call("logs.query", {
      sources: ["prepare_log"],
      runId: "run-e2e",
    });
    assert.equal(prepLogs.entries.length, 1);
    assert.match(prepLogs.entries[0]?.message ?? "", /stage=cached/);

    const sysLogs = await ownerClient2.call("logs.query", {
      sources: ["system_log"],
      q: "wall self-test",
    });
    assert.ok(
      sysLogs.entries.some((e) => e.jobId === "self_test:m-gpu-1:nonce1" && e.runId === null),
    );

    // 3. Context (±20) works after restart
    const targetId = attLogs.entries[1]?.id ?? "";
    const ctxRes = await ownerClient2.call("logs.context", {
      entryId: targetId,
      before: 20,
      after: 20,
    });
    assert.equal(ctxRes.targetId, targetId);
    assert.equal(ctxRes.lines.length, 2);
    assert.equal(ctxRes.lines.find((l) => l.isTarget)?.stepId, "goal_2");

    // 4. Both the 429 retry AND the 200 SSE bootstrap LLM call survived restart (with 0 auth/cookie headers!)
    const llmList = await ownerClient2.call("llm_requests.list", { runId: "run-e2e" });
    assert.equal(llmList.requests.length, 2, "Expected both 429 retry and 200 success captured");
    const retryRow = llmList.requests.find((r) => r.httpStatus === 429);
    const okRow = llmList.requests.find((r) => r.httpStatus === 200);
    assert.ok(retryRow && okRow);
    const retryDetail = await ownerClient2.call("llm_requests.get", {
      requestId: retryRow.requestId,
    });
    assert.match(JSON.stringify(retryDetail), /rate limited 429/);
    const okDetail = await ownerClient2.call("llm_requests.get", { requestId: okRow.requestId });
    assert.equal(JSON.stringify(okDetail).includes("secret-cookie-must-strip"), false);
    assert.equal(JSON.stringify(okDetail).includes("987654321"), false);
    assert.match(JSON.stringify(okDetail.responseBody), /Bootstrap proposal ok/);

    // 5. MCP parity: all 6 new telemetry actions appear in tools/list & invoke cleanly via tools/call
    const mcpList = await postJson(
      `${ctl2.url}/mcp`,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { authorization: `Bearer ${ownerTok.token}` },
    );
    assert.equal(mcpList.status, 200);
    const toolNames = new Set(
      (mcpList.body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
    );
    for (const tool of [
      "logs_query",
      "logs_facets",
      "logs_context",
      "attempts_logs",
      "llm_requests_list",
      "llm_requests_get",
    ]) {
      assert.ok(toolNames.has(tool), `Missing MCP tool ${tool}`);
    }
    const mcpCall = await postJson(
      `${ctl2.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "attempts_logs",
          arguments: { runId: "run-e2e", attemptId: "att-189575d6" },
        },
      },
      { authorization: `Bearer ${ownerTok.token}` },
    );
    assert.equal(mcpCall.status, 200);
    assert.equal((mcpCall.body.result as { isError?: boolean }).isError, undefined);

    // 6. REST GET /v1/logs?exclude=stream:stdout works cleanly via coerceQuery
    const restExcl = await fetch(
      `${ctl2.url}/v1/logs?runId=run-e2e&sources=attempt_log&exclude=stream:stdout`,
      { headers: { authorization: `Bearer ${ownerTok.token}` } },
    );
    assert.equal(restExcl.status, 200);
    const restExclBody = (await restExcl.json()) as { entries: LogEntry[] };
    assert.equal(restExclBody.entries.length, 1);
    assert.equal(restExclBody.entries[0]?.stream, "stderr");
  } finally {
    await ctl1?.close();
    await ctl2?.close();
    await bus.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
