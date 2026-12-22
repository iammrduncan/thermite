import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DoorAuth } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import {
  MAX_LOG_CONTENT_PREVIEW_CHARS,
  type ObservabilitySettings,
  resolveObservabilitySettings,
} from "@thermite/core/telemetry";
import {
  bootControlRuntime,
  CONTROL_TABLES,
  createControlServer,
  migrateControlDb,
} from "../src/index.ts";
import {
  compileAnalyticsQuery,
  createMetricRollupWriter,
  gcExpiredMetricSamples,
  runTelemetryGc,
} from "../src/telemetry/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const SAMPLE_YAML = [
  "name: wave-d-test",
  "mode: hill_climb",
  "repo: https://example.test/wave-d.git",
  "device: cpu",
  "editable_paths: [kernel.c]",
  'build: "echo ok"',
  'run: "echo 1.0"',
  "score:",
  "  metric: time_ms",
  "  direction: min",
].join("\n");

function ownerAuth(nowMs = Date.now(), opts?: { viaWebPairing?: boolean }): DoorAuth {
  return {
    principalId: "owner:owner",
    grant: {
      id: "session:sess-owner-1",
      label: "owner-session",
      principalKind: "owner_session",
      capabilities: ["*"],
      grantedBy: "owner-1",
    },
    nowMs,
    ...(opts?.viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

function scopedAuth(
  profile: "viewer" | "operator",
  scope: PolicyGrant["scope"],
  nowMs = Date.now(),
  opts?: { viaWebPairing?: boolean },
): DoorAuth {
  const grant = createGrantFromProfile({
    id: `gr-${profile}-${Math.random().toString(36).slice(2, 8)}`,
    label: `${profile}-scoped`,
    profile,
    grantedBy: "owner-1",
    scope,
  });
  return {
    principalId: `token:${grant.id}`,
    grant,
    nowMs,
    ...(opts?.viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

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

test("migration 014_explorer_views_metrics is idempotent on PGlite and preserves thermite_events replay", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    await migrateControlDb(sql);

    assert.equal(CONTROL_TABLES.length, 30);
    assert.ok(CONTROL_TABLES.includes("thermite_explorer_views"));
    assert.ok(CONTROL_TABLES.includes("thermite_metric_samples"));

    const idxs = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'thermite_metric_samples'
    `;
    const idxNames = new Set(idxs.map((i) => i.indexname));
    assert.ok(idxNames.has("idx_metric_samples_run_bucket"));
    assert.ok(idxNames.has("idx_metric_samples_machine_bucket"));
    assert.ok(idxNames.has("idx_metric_samples_bucket"));

    const [evCount] = await sql<{ n: string | number }>`SELECT COUNT(*) AS n FROM thermite_events`;
    assert.equal(Number(evCount?.n ?? 0), 0);
  } finally {
    await sql.end();
  }
});

test("explorer.views_{list,save,delete}: CRUD, strict scope containment, and transactional upsert-hijack protection", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    gitPreflightCache: createMockGitPreflightCache(),
  });
  try {
    const nowMs = 1_796_600_000_000;
    const owner = ownerAuth(nowMs);
    const cmpA = await ctl.door.execute(
      "campaigns.create",
      { name: "cmp-a", yaml: SAMPLE_YAML },
      owner,
    );
    const cmpB = await ctl.door.execute(
      "campaigns.create",
      { name: "cmp-b", yaml: SAMPLE_YAML },
      owner,
    );
    const runA = await ctl.door.execute("runs.start", { campaignId: cmpA.campaignId }, owner);
    const runB = await ctl.door.execute("runs.start", { campaignId: cmpB.campaignId }, owner);

    // Owner saves workspace-wide view, runA view, runB view, and mixed [runA, runB] view.
    const wsSaved = await ctl.door.execute(
      "explorer.views_save",
      {
        id: "ws_errors",
        name: "Workspace Errors",
        description: "Workspace-wide error & warning stream",
        querySpec: { q: "level:error,warn", window: "24h" },
      },
      owner,
    );
    assert.equal(wsSaved.view.id, "ws_errors");
    assert.equal(wsSaved.view.scopeRunIds, null);
    assert.equal(wsSaved.view.scopeCampaignIds, null);

    const runASaved = await ctl.door.execute(
      "explorer.views_save",
      {
        id: "view_run_a",
        name: "Run A Slow LLM",
        scopeRunIds: [runA.runId],
        querySpec: { sources: ["llm_request"], sort: "duration" },
      },
      owner,
    );
    assert.deepEqual(runASaved.view.scopeRunIds, [runA.runId]);

    await ctl.door.execute(
      "explorer.views_save",
      {
        id: "view_run_b",
        name: "Run B Errors",
        scopeRunIds: [runB.runId],
        querySpec: { q: "level:error" },
      },
      owner,
    );
    await ctl.door.execute(
      "explorer.views_save",
      {
        id: "view_mixed",
        name: "Mixed Runs",
        scopeRunIds: [runA.runId, runB.runId],
        querySpec: { q: "level:warn" },
      },
      owner,
    );

    // Scoped operator for runA: strict read containment hides workspace-wide, runB, and mixed views.
    const opRunA = scopedAuth("operator", { runIds: [runA.runId] }, nowMs);
    const runAList = await ctl.door.execute("explorer.views_list", {}, opRunA);
    assert.deepEqual(
      runAList.views.map((v) => v.id),
      ["view_run_a"],
    );

    // Listing out-of-scope runId fails 403.
    await assert.rejects(
      () => ctl.door.execute("explorer.views_list", { runId: runB.runId }, opRunA),
      (err) => isThermiteError(err) && err.status === 403,
    );

    // Auto-binding on scoped save without explicit scope pins to caller's grant scope.
    const autoBound = await ctl.door.execute(
      "explorer.views_save",
      {
        name: "Run A Auto-Scoped",
        querySpec: { q: "level:error,warn" },
      },
      opRunA,
    );
    assert.deepEqual(autoBound.view.scopeRunIds, [runA.runId]);
    assert.equal(autoBound.view.scopeCampaignIds, null);

    // Scoped operator cannot escalate to workspace-wide (explicit scopeRunIds: null).
    await assert.rejects(
      () =>
        ctl.door.execute(
          "explorer.views_save",
          {
            name: "Escalation Attempt",
            scopeRunIds: null,
            querySpec: {},
          },
          opRunA,
        ),
      (err) => isThermiteError(err) && err.status === 403,
    );

    // Scoped operator cannot persist out-of-scope runIds or out-of-scope querySpec chips.
    await assert.rejects(
      () =>
        ctl.door.execute(
          "explorer.views_save",
          {
            name: "Cross-Scope View",
            scopeRunIds: [runA.runId, runB.runId],
            querySpec: {},
          },
          opRunA,
        ),
      (err) => isThermiteError(err) && err.status === 403,
    );
    await assert.rejects(
      () =>
        ctl.door.execute(
          "explorer.views_save",
          {
            name: "Cross-Scope Query Chip",
            scopeRunIds: [runA.runId],
            querySpec: { q: `run:${runB.runId}` },
          },
          opRunA,
        ),
      (err) => isThermiteError(err) && err.status === 403,
    );

    // Transactional upsert-hijack guard: scoped operator cannot overwrite owner's workspace-wide
    // view or runB's view by reusing its `id`.
    await assert.rejects(
      () =>
        ctl.door.execute(
          "explorer.views_save",
          {
            id: "ws_errors",
            name: "Hijacked",
            scopeRunIds: [runA.runId],
            querySpec: {},
          },
          opRunA,
        ),
      (err) => isThermiteError(err) && err.status === 403,
    );
    await assert.rejects(
      () =>
        ctl.door.execute(
          "explorer.views_save",
          {
            id: "view_run_b",
            name: "Hijacked B",
            scopeRunIds: [runA.runId],
            querySpec: {},
          },
          opRunA,
        ),
      (err) => isThermiteError(err) && err.status === 403,
    );

    // Scoped operator cannot delete workspace-wide, out-of-scope, or nonexistent IDs (403).
    for (const forbiddenId of ["ws_errors", "view_run_b", "nonexistent_view"]) {
      await assert.rejects(
        () => ctl.door.execute("explorer.views_delete", { viewId: forbiddenId }, opRunA),
        (err) => isThermiteError(err) && err.status === 403,
      );
    }

    // Scoped viewer can list its in-scope views but cannot save or delete (403).
    const viewerRunA = scopedAuth("viewer", { runIds: [runA.runId] }, nowMs);
    const vList = await ctl.door.execute("explorer.views_list", {}, viewerRunA);
    assert.equal(vList.views.length, 2);
    await assert.rejects(
      () => ctl.door.execute("explorer.views_save", { name: "Nope", querySpec: {} }, viewerRunA),
      (err) => isThermiteError(err) && err.status === 403,
    );
    await assert.rejects(
      () => ctl.door.execute("explorer.views_delete", { viewId: autoBound.view.id }, viewerRunA),
      (err) => isThermiteError(err) && err.status === 403,
    );

    // Internal principals are structurally denied across explorer.views_* and analytics.query.
    const workerAuth: DoorAuth = { ...owner, callerKind: "run_worker" };
    const advisorAuth: DoorAuth = { ...owner, callerKind: "run_advisor" };
    for (const internal of [workerAuth, advisorAuth]) {
      await assert.rejects(
        () => ctl.door.execute("explorer.views_list", {}, internal),
        (err) => isThermiteError(err) && err.status === 403,
      );
      await assert.rejects(
        () =>
          ctl.door.execute(
            "analytics.query",
            { dataset: "logs", measures: [{ agg: "count", alias: "n" }] },
            internal,
          ),
        (err) => isThermiteError(err) && err.status === 403,
      );
    }

    // Scoped operator can update and delete its own in-scope view.
    const updated = await ctl.door.execute(
      "explorer.views_save",
      {
        id: autoBound.view.id,
        name: "Run A Renamed",
        scopeRunIds: [runA.runId],
        querySpec: { q: "level:error" },
      },
      opRunA,
    );
    assert.equal(updated.view.name, "Run A Renamed");

    const del = await ctl.door.execute(
      "explorer.views_delete",
      { viewId: autoBound.view.id },
      opRunA,
    );
    assert.deepEqual(del, { viewId: autoBound.view.id, deleted: true });

    // Campaign-scoped operator sees views for runs in cmpA and can create campaign-scoped views.
    const opCampA = scopedAuth("operator", { campaignIds: [cmpA.campaignId] }, nowMs);
    const campView = await ctl.door.execute(
      "explorer.views_save",
      {
        name: "Campaign A Errors",
        querySpec: { q: "level:error,warn" },
      },
      opCampA,
    );
    assert.deepEqual(campView.view.scopeCampaignIds, [cmpA.campaignId]);
    const campList = await ctl.door.execute("explorer.views_list", {}, opCampA);
    assert.deepEqual(
      campList.views.map((v) => v.id).sort(),
      [campView.view.id, "view_run_a"].sort(),
    );

    // Owner workspace view survived intact.
    const ownerList = await ctl.door.execute("explorer.views_list", {}, owner);
    const wsStill = ownerList.views.find((v) => v.id === "ws_errors");
    assert.equal(wsStill?.name, "Workspace Errors");
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("metrics rollup writer coalesces 1-min buckets atomically and batched LIMIT GC prunes >30d samples", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const baseMs = 1_796_600_040_000; // divisible by 60_000 -> 1_796_600_040_000
    const bucketMs = Math.floor(baseMs / 60_000) * 60_000;

    const degraded: string[] = [];
    const writer = createMetricRollupWriter({
      sql,
      now: () => baseMs,
      flushMs: 60_000,
      maxPending: 64,
      onDegraded: (m) => degraded.push(m),
    });

    // Two heartbeats in the same 1-min bucket coalesce before flush.
    writer.recordMachineHeartbeat({
      machineId: "m-gpu-1",
      atMs: bucketMs + 5_000,
      activeJobsCount: 2,
      devices: [
        {
          id: "gpu-0",
          utilizationPct: 40,
          memoryUsedBytes: 10_000,
          temperatureC: 62,
          drained: false,
        },
      ],
    });
    writer.recordMachineHeartbeat({
      machineId: "m-gpu-1",
      atMs: bucketMs + 25_000,
      activeJobsCount: 4,
      devices: [
        {
          id: "gpu-0",
          utilizationPct: 80,
          memoryUsedBytes: 20_000,
          temperatureC: 70,
          drained: false,
        },
      ],
    });
    await writer.flush();

    // Third heartbeat in the same bucket merges atomically in PG via ON CONFLICT DO UPDATE.
    writer.recordMachineHeartbeat({
      machineId: "m-gpu-1",
      atMs: bucketMs + 45_000,
      activeJobsCount: 3,
      devices: [
        {
          id: "gpu-0",
          utilizationPct: 90,
          memoryUsedBytes: 15_000,
          temperatureC: 68,
          drained: false,
        },
      ],
    });
    writer.recordLlmExchange({
      runId: "run-m1",
      campaignId: "cmp-m1",
      startedAtMs: bucketMs + 10_000,
      tokensIn: 100,
      tokensOut: 50,
      costUsd: 0.012,
      durationMs: 420,
    });
    writer.recordAttempt({ runId: "run-m1", campaignId: "cmp-m1", atMs: bucketMs + 12_000 });
    await writer.close();

    assert.equal(degraded.length, 0);
    const [gpuRow] = await sql<{
      sample_count: number;
      val_sum: number;
      val_min: number;
      val_max: number;
    }>`
      SELECT sample_count, val_sum, val_min, val_max
      FROM thermite_metric_samples
      WHERE bucket_ms = ${bucketMs} AND metric = 'gpu_util_pct' AND scope_key = 'm-gpu-1:gpu-0'
    `;
    assert.equal(Number(gpuRow?.sample_count), 3);
    assert.equal(Number(gpuRow?.val_sum), 210);
    assert.equal(Number(gpuRow?.val_min), 40);
    assert.equal(Number(gpuRow?.val_max), 90);

    // Insert 5 expired (> 30d old) metric samples + 1 fresh sample and verify batched GC (batchSize: 2).
    const dayMs = 86_400_000;
    const nowMs = bucketMs + 40 * dayMs;
    for (let i = 0; i < 5; i += 1) {
      await sql`
        INSERT INTO thermite_metric_samples (
          bucket_ms, metric, scope_key, machine_id, sample_count, val_sum, val_min, val_max
        ) VALUES (
          ${nowMs - (35 + i) * dayMs}, 'gpu_util_pct', ${`m-old-${i}:gpu-0`}, ${`m-old-${i}`}, 1, 50, 50, 50
        )
      `;
    }
    const freshBucket = nowMs - 2 * dayMs;
    await sql`
      INSERT INTO thermite_metric_samples (
        bucket_ms, metric, scope_key, machine_id, sample_count, val_sum, val_min, val_max
      ) VALUES (
        ${freshBucket}, 'gpu_util_pct', 'm-fresh:gpu-0', 'm-fresh', 1, 77, 77, 77
      )
    `;

    // Earlier bucketMs samples are 40d old too (4 heartbeat + 4 llm + 1 attempt = 9 rows) + 5 old rows = 14 expired rows total.
    const gcRes = await runTelemetryGc({
      sql,
      nowMs,
      metricRetentionDays: 30,
      metricBatchSize: 2,
    });
    assert.equal(gcRes.expiredMetricSamples, 14);

    const remaining = await sql<{ scope_key: string }>`
      SELECT scope_key FROM thermite_metric_samples
    `;
    assert.deepEqual(
      remaining.map((r) => r.scope_key),
      ["m-fresh:gpu-0"],
    );

    const secondPass = await gcExpiredMetricSamples(sql, {
      nowMs,
      retentionDays: 30,
      batchSize: 5000,
    });
    assert.equal(secondPass, 0);
  } finally {
    await sql.end();
  }
});

test("analytics.query: SQL-injection resistance, all 5 datasets, JSONB numeric regex, p50/p95, bucketing & PolicyGrant scoping", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    gitPreflightCache: createMockGitPreflightCache(),
  });
  try {
    const baseMs = 1_796_600_040_000;
    const owner = ownerAuth(baseMs + 7_200_000);
    const cmpA = await ctl.door.execute(
      "campaigns.create",
      { name: "ana-a", yaml: SAMPLE_YAML },
      owner,
    );
    const cmpB = await ctl.door.execute(
      "campaigns.create",
      { name: "ana-b", yaml: SAMPLE_YAML },
      owner,
    );
    const runA = await ctl.door.execute("runs.start", { campaignId: cmpA.campaignId }, owner);
    const runB = await ctl.door.execute("runs.start", { campaignId: cmpB.campaignId }, owner);

    // 1. Seed LLM requests across runA and runB (different models, latencies, buckets).
    const llmSeeds = [
      {
        id: "r1",
        run: runA.runId,
        camp: cmpA.campaignId,
        model: "gpt-5",
        dur: 100,
        tin: 100,
        tout: 50,
        at: baseMs + 1_000,
      },
      {
        id: "r2",
        run: runA.runId,
        camp: cmpA.campaignId,
        model: "gpt-5",
        dur: 200,
        tin: 200,
        tout: 50,
        at: baseMs + 2_000,
      },
      {
        id: "r3",
        run: runA.runId,
        camp: cmpA.campaignId,
        model: "gpt-5",
        dur: 300,
        tin: 300,
        tout: 50,
        at: baseMs + 3_000,
      },
      {
        id: "r4",
        run: runA.runId,
        camp: cmpA.campaignId,
        model: "gpt-5",
        dur: 1000,
        tin: 400,
        tout: 50,
        at: baseMs + 4_000,
      },
      {
        id: "r5",
        run: runB.runId,
        camp: cmpB.campaignId,
        model: "claude-4",
        dur: 9999,
        tin: 9000,
        tout: 1000,
        at: baseMs + 3_600_000,
      },
    ];
    for (const s of llmSeeds) {
      await sql`
        INSERT INTO thermite_llm_requests (
          request_id, run_id, campaign_id, role, session_id, provider_id, model_id, api_shape,
          http_status, started_at_ms, duration_ms, tokens_in, tokens_out, cost_usd, stop_reason, retained_until_ms
        ) VALUES (
          ${s.id}, ${s.run}, ${s.camp}, 'worker', 'sess-1', 'openai', ${s.model}, 'openai_chat',
          200, ${s.at}, ${s.dur}, ${s.tin}, ${s.tout}, 0.05, 'stop', ${s.at + 86_400_000}
        )
      `;
    }

    // 2. Seed log chunks (runA, runB, and NULL run_id system_log).
    await sql`
      INSERT INTO thermite_log_streams (id, source, run_id, campaign_id, started_at_ms, ended_at_ms, retained_until_ms)
      VALUES
        ('s-a', 'attempt_log', ${runA.runId}, ${cmpA.campaignId}, ${baseMs}, ${baseMs + 1000}, ${baseMs + 86_400_000}),
        ('s-b', 'attempt_log', ${runB.runId}, ${cmpB.campaignId}, ${baseMs}, ${baseMs + 1000}, ${baseMs + 86_400_000}),
        ('s-sys', 'system_log', NULL, NULL, ${baseMs}, ${baseMs + 1000}, ${baseMs + 86_400_000})
    `;
    await sql`
      INSERT INTO thermite_log_chunks (
        stream_id, source, stream, level, run_id, campaign_id, seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
      ) VALUES
        ('s-a', 'attempt_log', 'stderr', 'error', ${runA.runId}, ${cmpA.campaignId}, 1, 5, 5, 500, ${baseMs + 500}, ${baseMs + 600}, 'err a'),
        ('s-b', 'attempt_log', 'stderr', 'error', ${runB.runId}, ${cmpB.campaignId}, 1, 7, 7, 700, ${baseMs + 500}, ${baseMs + 600}, 'err b'),
        ('s-sys', 'system_log', 'system', 'warn', NULL, NULL, 1, 9, 9, 900, ${baseMs + 500}, ${baseMs + 600}, 'sys warn')
    `;

    // 3. Seed attempts projections including MALFORMED non-numeric JSONB fields to verify regex guard.
    await sql`
      INSERT INTO thermite_projections (table_name, id, run_id, data, updated_at) VALUES
        ('attempts', 'att-valid', ${runA.runId}, ${JSON.stringify({
          attemptId: "att-valid",
          runId: runA.runId,
          laneId: "lane-1",
          status: "promoted",
          model: { modelId: "gpt-5", providerId: "openai" },
          verdict: { outcome: "improve", score: 42.5, metrics: { primary: 12.25 } },
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.25 },
        })}::jsonb, ${baseMs + 1000}),
        ('attempts', 'att-malformed', ${runA.runId}, ${JSON.stringify({
          attemptId: "att-malformed",
          runId: runA.runId,
          laneId: "lane-1",
          status: "held",
          model: { modelId: "gpt-5", providerId: "openai" },
          verdict: {
            outcome: "invalid",
            score: "NaN",
            metrics: { primary: "not-a-number; DROP TABLE" },
          },
          usage: { inputTokens: "", outputTokens: "Infinity", costUsd: "bad" },
        })}::jsonb, ${baseMs + 2000}),
        ('attempts', 'att-run-b', ${runB.runId}, ${JSON.stringify({
          attemptId: "att-run-b",
          runId: runB.runId,
          laneId: "lane-1",
          status: "promoted",
          model: { modelId: "claude-4", providerId: "anthropic" },
          verdict: { outcome: "improve", score: 999, metrics: { primary: 1.0 } },
          usage: { inputTokens: 500, outputTokens: 200, costUsd: 1.5 },
        })}::jsonb, ${baseMs + 3000})
    `;

    // 4. Seed events with NULL run_id (system/machine event) and run-scoped events.
    await sql`
      INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload) VALUES
        (9001, ${baseMs + 1000}, 'machine.enrolled', NULL, 'm-1', '{"status":"online"}'::jsonb),
        (9002, ${baseMs + 2000}, 'attempt.judged', ${runA.runId}, NULL, '{"outcome":"improve"}'::jsonb),
        (9003, ${baseMs + 3000}, 'attempt.judged', ${runB.runId}, NULL, '{"outcome":"regress"}'::jsonb)
    `;

    // 5. Seed metric samples for weighted val_avg + PolicyGrant NULL run_id exclusion.
    // Bucket 1: 1 sample of 100 (sum=100, count=1); Bucket 2: 3 samples of 20 (sum=60, count=3).
    // Weighted avg = (100 + 60) / (1 + 3) = 40.0 (unweighted avg of averages would wrongly be 60.0!).
    await sql`
      INSERT INTO thermite_metric_samples (
        bucket_ms, metric, scope_key, run_id, campaign_id, machine_id, sample_count, val_sum, val_min, val_max
      ) VALUES
        (${baseMs}, 'gpu_util_pct', 'm-1:gpu-0', NULL, NULL, 'm-1', 1, 100, 100, 100),
        (${baseMs + 60_000}, 'gpu_util_pct', 'm-1:gpu-0', NULL, NULL, 'm-1', 3, 60, 20, 20),
        (${baseMs}, 'tokens_in', ${runA.runId}, ${runA.runId}, ${cmpA.campaignId}, NULL, 2, 300, 100, 200),
        (${baseMs}, 'tokens_in', ${runB.runId}, ${runB.runId}, ${cmpB.campaignId}, NULL, 1, 900, 900, 900)
    `;

    // A. Compile-time SQL-injection inspection: caller alias NEVER enters SQL text!
    const compiled = compileAnalyticsQuery(
      {
        dataset: "llm_requests",
        measures: [
          { agg: "p50", field: "duration_ms", alias: "custom_p50_alias" },
          { agg: "p95", field: "duration_ms", alias: "custom_p95_alias" },
        ],
        groupBy: ["model"],
        timeBucketSec: 3600,
        filters: [{ field: "model", op: "eq", value: "gpt-5'; DROP TABLE thermite_events; --" }],
        fromMs: baseMs,
        toMs: baseMs + 7_200_000,
        orderBy: [{ field: "bucket_ms", dir: "asc" }],
        limit: 50,
      },
      { unrestricted: true, allowAudit: true },
      baseMs + 7_200_000,
    );
    assert.equal(compiled.sqlText.includes("custom_p50_alias"), false);
    assert.equal(compiled.sqlText.includes("custom_p95_alias"), false);
    assert.equal(compiled.sqlText.includes("DROP TABLE"), false);
    assert.ok(compiled.sqlText.includes("AS g0"));
    assert.ok(compiled.sqlText.includes("AS m0"));
    assert.ok(compiled.sqlText.includes("AS m1"));
    assert.ok(compiled.sqlText.includes("AS bucket_ms"));

    // B. Injection & mismatch rejections -> 400 VALIDATION_ERROR.
    const badSpecs: unknown[] = [
      {
        dataset: "llm_requests",
        measures: [{ agg: "count", alias: "x; DROP TABLE thermite_events--" }],
      },
      {
        dataset: "llm_requests",
        measures: [{ agg: "sum", field: "duration_ms; SELECT 1", alias: "m" }],
      },
      {
        dataset: "logs",
        measures: [{ agg: "count", alias: "n" }],
        groupBy: ["model"], // disallowed on logs
      },
      {
        dataset: "events",
        measures: [{ agg: "sum", field: "line_count", alias: "n" }], // no measures on events
      },
      {
        dataset: "llm_requests",
        measures: [{ agg: "count", alias: "n" }],
        orderBy: [{ field: "1; DROP TABLE", dir: "desc" }],
      },
    ];
    for (const bad of badSpecs) {
      await assert.rejects(
        () => ctl.door.execute("analytics.query", bad as never, owner),
        (err) => isThermiteError(err) && err.status === 400,
      );
    }

    // C. Live execution: llm_requests p50/p95 + exact integer timeBucketSec + auto-widening.
    const llmRes = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "llm_requests",
        measures: [
          { agg: "p50", field: "duration_ms", alias: "p50_ms" },
          { agg: "p95", field: "duration_ms", alias: "p95_ms" },
          { agg: "sum", field: "total_tokens", alias: "tok" },
          { agg: "count", alias: "reqs" },
        ],
        groupBy: ["model"],
        timeBucketSec: 3600,
        fromMs: baseMs,
        toMs: baseMs + 7_200_000,
        orderBy: [{ field: "bucket_ms", dir: "asc" }],
      },
      owner,
    );
    assert.equal(llmRes.effectiveBucketSec, 3600);
    const gptRow = llmRes.rows.find((r) => r.model === "gpt-5");
    assert.ok(gptRow, "expected gpt-5 row");
    assert.equal(gptRow.reqs, 4);
    assert.equal(gptRow.tok, 1200); // (100+200+300+400) + 4*50
    assert.equal(gptRow.p50_ms, 250); // median of [100, 200, 300, 1000]
    assert.ok(typeof gptRow.p95_ms === "number" && gptRow.p95_ms > 800 && gptRow.p95_ms <= 1000);

    // Auto-widening when requested timeBucketSec=60 over 30d exceeds 240 buckets.
    const widened = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "llm_requests",
        measures: [{ agg: "count", alias: "n" }],
        timeBucketSec: 60,
        fromMs: baseMs - 30 * 86_400_000,
        toMs: baseMs,
      },
      owner,
    );
    assert.ok((widened.effectiveBucketSec ?? 0) >= 14_400);

    // D. Filter injection string executes safely via `$N` binding with zero table damage.
    const injRes = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "llm_requests",
        measures: [{ agg: "count", alias: "n" }],
        filters: [
          { field: "model", op: "eq", value: "gpt-5'; DROP TABLE thermite_llm_requests; --" },
        ],
        fromMs: baseMs,
        toMs: baseMs + 7_200_000,
      },
      owner,
    );
    assert.equal(injRes.rows[0]?.n, 0);

    // E. Attempts dataset with malformed non-numeric JSONB survives without 22P02 error.
    const attRes = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "attempts",
        measures: [
          { agg: "avg", field: "score", alias: "avg_score" },
          { agg: "max", field: "primary_metric", alias: "max_primary" },
          { agg: "sum", field: "cost_usd", alias: "total_cost" },
          { agg: "count", alias: "cnt" },
        ],
        groupBy: ["run_id"],
        fromMs: baseMs,
        toMs: baseMs + 10_000,
      },
      owner,
    );
    const attRunA = attRes.rows.find((r) => r.run_id === runA.runId);
    assert.equal(attRunA?.cnt, 2);
    assert.equal(attRunA?.avg_score, 42.5);
    assert.equal(attRunA?.max_primary, 12.25);
    assert.equal(attRunA?.total_cost, 0.25);

    // F. Machines dataset weighted val_avg = 40.0 (not 60.0).
    const machOwner = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "machines",
        measures: [
          { agg: "avg", field: "val_avg", alias: "weighted_avg" },
          { agg: "max", field: "val_max", alias: "peak" },
          { agg: "min", field: "val_min", alias: "low" },
        ],
        groupBy: ["machine_id", "source"],
        filters: [{ field: "source", op: "eq", value: "gpu_util_pct" }],
        fromMs: baseMs,
        toMs: baseMs + 120_000,
      },
      owner,
    );
    assert.equal(machOwner.rows.length, 1);
    assert.equal(machOwner.rows[0]?.weighted_avg, 40);
    assert.equal(machOwner.rows[0]?.peak, 100);
    assert.equal(machOwner.rows[0]?.low, 20);

    // G. Scoped PolicyGrant isolation across ALL 5 datasets (excludes runB AND run_id IS NULL!).
    const viewerRunA = scopedAuth("viewer", { runIds: [runA.runId] }, baseMs + 7_200_000);

    const scopedLlm = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "llm_requests",
        measures: [{ agg: "count", alias: "n" }],
        groupBy: ["run_id"],
        fromMs: baseMs,
        toMs: baseMs + 7_200_000,
      },
      viewerRunA,
    );
    assert.deepEqual(scopedLlm.rows, [{ run_id: runA.runId, n: 4 }]);

    const scopedLogs = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "logs",
        measures: [{ agg: "sum", field: "line_count", alias: "lines" }],
        groupBy: ["source"],
        fromMs: baseMs,
        toMs: baseMs + 10_000,
      },
      viewerRunA,
    );
    assert.deepEqual(scopedLogs.rows, [{ source: "attempt_log", lines: 5 }]);

    const scopedEvents = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "events",
        measures: [{ agg: "count", alias: "n" }],
        groupBy: ["source"],
        fromMs: baseMs,
        toMs: baseMs + 10_000,
      },
      viewerRunA,
    );
    assert.equal(
      scopedEvents.rows.some((r) => r.source === "machine.enrolled"),
      false,
      "scoped grant must exclude NULL run_id machine.enrolled event",
    );
    const judgedEv = scopedEvents.rows.find((r) => r.source === "attempt.judged");
    assert.equal(judgedEv?.n, 1);

    const scopedMachines = await ctl.door.execute(
      "analytics.query",
      {
        dataset: "machines",
        measures: [{ agg: "sum", field: "val_sum", alias: "total" }],
        groupBy: ["source"],
        fromMs: baseMs,
        toMs: baseMs + 120_000,
      },
      viewerRunA,
    );
    assert.deepEqual(scopedMachines.rows, [{ source: "tokens_in", total: 300 }]);
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("logs.query Wave D upgrades: level:error,warn, sort:duration, and includeContentPreview redaction", async () => {
  const sql = await createTestPgSql();
  let obsSettings: ObservabilitySettings = resolveObservabilitySettings({
    captureLlmPayloads: "truncated",
  });
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    getObservabilitySettings: () => obsSettings,
    gitPreflightCache: createMockGitPreflightCache(),
  });
  try {
    const baseMs = 1_796_600_100_000;
    const owner = ownerAuth(baseMs + 60_000);
    const cmp = await ctl.door.execute(
      "campaigns.create",
      { name: "logs-d", yaml: SAMPLE_YAML },
      owner,
    );
    const run = await ctl.door.execute("runs.start", { campaignId: cmp.campaignId }, owner);

    // Seed chunks across debug/info/warn/error.
    await sql`
      INSERT INTO thermite_log_streams (id, source, run_id, campaign_id, started_at_ms, ended_at_ms, retained_until_ms)
      VALUES ('st-lv', 'attempt_log', ${run.runId}, ${cmp.campaignId}, ${baseMs}, ${baseMs + 5000}, ${baseMs + 86_400_000})
    `;
    await sql`
      INSERT INTO thermite_log_chunks (
        stream_id, source, stream, level, run_id, campaign_id, seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
      ) VALUES
        ('st-lv', 'attempt_log', 'stdout', 'debug', ${run.runId}, ${cmp.campaignId}, 1, 1, 1, 10, ${baseMs + 100}, ${baseMs + 100}, 'debug msg'),
        ('st-lv', 'attempt_log', 'stdout', 'info', ${run.runId}, ${cmp.campaignId}, 2, 2, 1, 10, ${baseMs + 200}, ${baseMs + 200}, 'info msg'),
        ('st-lv', 'attempt_log', 'stderr', 'warn', ${run.runId}, ${cmp.campaignId}, 3, 3, 1, 10, ${baseMs + 300}, ${baseMs + 300}, 'warn msg'),
        ('st-lv', 'attempt_log', 'stderr', 'error', ${run.runId}, ${cmp.campaignId}, 4, 4, 1, 10, ${baseMs + 400}, ${baseMs + 400}, 'error msg')
    `;

    // Seed LLM requests with varied durations, HTTP statuses, and payloads (including a long text & Bearer secret).
    const longReply = `${"optimize_matmul ".repeat(30)}with Authorization Bearer secretval987654`;
    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, role, session_id, provider_id, model_id, api_shape,
        http_status, started_at_ms, duration_ms, tokens_in, tokens_out, stop_reason, error_message,
        payload_mode, request_body, response_body, retained_until_ms
      ) VALUES
        ('llm-fast', ${run.runId}, ${cmp.campaignId}, 'worker', 's1', 'openai', 'gpt-5', 'openai_chat',
          200, ${baseMs + 1000}, 150, 50, 25, 'stop', NULL, 'truncated',
          ${JSON.stringify({ messages: [{ role: "user", content: "Speed up loop" }] })}::jsonb,
          ${JSON.stringify({ text: "Use AVX2" })}::jsonb,
          ${baseMs + 86_400_000}),
        ('llm-slow', ${run.runId}, ${cmp.campaignId}, 'worker', 's1', 'openai', 'gpt-5', 'openai_chat',
          500, ${baseMs + 2000}, 4200, 100, 0, NULL, 'upstream timeout', 'truncated',
          ${JSON.stringify({ messages: [{ role: "user", content: "Compile kernel with https://alice:demopass@example.test/r" }] })}::jsonb,
          ${JSON.stringify({ text: longReply })}::jsonb,
          ${baseMs + 86_400_000}),
        ('llm-mid', ${run.runId}, ${cmp.campaignId}, 'worker', 's1', 'openai', 'gpt-5', 'openai_chat',
          429, ${baseMs + 3000}, 900, 60, 0, NULL, 'rate limited', 'truncated',
          ${JSON.stringify({ messages: [{ role: "user", content: "Retry turn" }] })}::jsonb,
          ${JSON.stringify({ error: "429 too many requests" })}::jsonb,
          ${baseMs + 86_400_000})
    `;

    // 1. Comma-separated multi-value `level:error,warn` returns both warn and error across chunks + LLM!
    const multiLevel = await ctl.door.execute(
      "logs.query",
      { runId: run.runId, q: "level:error,warn", limit: 50 },
      owner,
    );
    const levels = new Set(multiLevel.entries.map((e) => e.level));
    assert.deepEqual([...levels].sort(), ["error", "warn"]);
    assert.ok(multiLevel.entries.some((e) => e.id === "llm:llm-slow"));
    assert.ok(multiLevel.entries.some((e) => e.id === "llm:llm-mid"));
    assert.ok(multiLevel.entries.some((e) => e.message === "warn msg"));
    assert.ok(multiLevel.entries.some((e) => e.message === "error msg"));
    assert.equal(
      multiLevel.entries.some((e) => e.level === "info" || e.level === "debug"),
      false,
    );

    // 2. `sort: "duration"` puts slowest LLM first (`duration_ms DESC NULLS LAST`), then non-duration rows.
    const byDur = await ctl.door.execute(
      "logs.query",
      { runId: run.runId, sort: "duration", order: "desc", limit: 2 },
      owner,
    );
    assert.deepEqual(
      byDur.entries.map((e) => e.id),
      ["llm:llm-slow", "llm:llm-mid"],
    );
    assert.equal(byDur.entries[0]?.durationMs, 4200);
    assert.equal(byDur.entries[1]?.durationMs, 900);
    assert.ok(byDur.nextCursor, "expected nextCursor for duration pagination");

    // Page 2 of duration sort continues with llm-fast, then null-duration rows.
    const byDurPage2 = await ctl.door.execute(
      "logs.query",
      { runId: run.runId, sort: "duration", order: "desc", limit: 10, cursor: byDur.nextCursor },
      owner,
    );
    assert.equal(byDurPage2.entries[0]?.id, "llm:llm-fast");
    assert.equal(byDurPage2.entries[0]?.durationMs, 150);
    assert.ok(byDurPage2.entries.length > 1, "expected non-duration rows after LLM rows");

    // Clean fallback for non-duration sources ONLY with `sort: "duration"`.
    const nonDurFallback = await ctl.door.execute(
      "logs.query",
      { runId: run.runId, sources: ["attempt_log"], sort: "duration", order: "desc", limit: 10 },
      owner,
    );
    assert.equal(nonDurFallback.entries.length, 4);

    // 3. `includeContentPreview: true` returns bounded <= 240 chars pre-scrubbed snippet.
    const withPreview = await ctl.door.execute(
      "logs.query",
      {
        runId: run.runId,
        sources: ["llm_request"],
        sort: "duration",
        includeContentPreview: true,
        limit: 10,
      },
      owner,
    );
    const slowEntry = withPreview.entries.find((e) => e.id === "llm:llm-slow");
    assert.ok(typeof slowEntry?.contentPreview === "string" && slowEntry.contentPreview.length > 0);
    assert.ok(slowEntry.contentPreview.length <= MAX_LOG_CONTENT_PREVIEW_CHARS);
    assert.equal(
      slowEntry.contentPreview.includes("demopass"),
      false,
      "userinfo secret must be scrubbed",
    );
    assert.equal(
      slowEntry.contentPreview.includes("secretval987654"),
      false,
      "bearer secret must be scrubbed",
    );

    // 4. `includeContentPreview: true` with `viaWebPairing: true` -> `contentPreview: null`!
    const pairedOwner = ownerAuth(baseMs + 60_000, { viaWebPairing: true });
    const pairedPreview = await ctl.door.execute(
      "logs.query",
      { runId: run.runId, sources: ["llm_request"], includeContentPreview: true, limit: 10 },
      pairedOwner,
    );
    for (const e of pairedPreview.entries) {
      assert.equal(e.contentPreview, null, "viaWebPairing must redact contentPreview to null");
    }

    // 5. `includeContentPreview: true` when `captureLlmPayloads === "metadata_only"` -> `contentPreview: null`!
    obsSettings = resolveObservabilitySettings({ captureLlmPayloads: "metadata_only" });
    const metaOnlyPreview = await ctl.door.execute(
      "logs.query",
      { runId: run.runId, sources: ["llm_request"], includeContentPreview: true, limit: 10 },
      owner,
    );
    for (const e of metaOnlyPreview.entries) {
      assert.equal(e.contentPreview, null, "metadata_only must redact contentPreview to null");
    }
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("POST /v1/explorer/export: streaming 500-row batches, caps, JSONL trailer, CSV neutralization, policy & audit", async () => {
  const sql = await createTestPgSql();
  let obsSettings: ObservabilitySettings = resolveObservabilitySettings({
    captureLlmPayloads: "truncated",
  });
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused in export test");
    },
  });
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    pluginHost,
    getObservabilitySettings: () => obsSettings,
    gitPreflightCache: createMockGitPreflightCache(),
  });

  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    const cmpA = await ownerClient.call("campaigns.create", { name: "exp-a", yaml: SAMPLE_YAML });
    const cmpB = await ownerClient.call("campaigns.create", { name: "exp-b", yaml: SAMPLE_YAML });
    const runA = await ownerClient.call("runs.start", { campaignId: cmpA.campaignId });
    const runB = await ownerClient.call("runs.start", { campaignId: cmpB.campaignId });

    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: runA.runId,
      attemptId: "att-exp-1",
      laneId: "lane-1",
      commitRef: "deadbeef1234",
      summary: "export test attempt",
    });

    const scopedViewer = await ownerClient.call("tokens.create", {
      label: "exp-viewer-a",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: [runA.runId] },
    });

    const baseMs = 1_796_600_200_000;
    // Seed 520 LLM requests on runA (> 500 EXPORT_BATCH_SIZE to verify multi-batch streaming!)
    // + 2 rows on runB + formula-injection attempt log lines on runA.
    for (let i = 0; i < 520; i += 1) {
      await sql`
        INSERT INTO thermite_llm_requests (
          request_id, run_id, campaign_id, attempt_id, role, session_id, provider_id, model_id, api_shape,
          http_status, started_at_ms, duration_ms, tokens_in, tokens_out, stop_reason,
          payload_mode, request_body, response_body, retained_until_ms
        ) VALUES (
          ${`req_${String(i).padStart(4, "0")}`}, ${runA.runId}, ${cmpA.campaignId}, 'att-exp-1',
          'worker', 'sess-exp', 'openai', 'gpt-5', 'openai_chat',
          200, ${baseMs + i}, ${100 + i}, 10, 5, 'stop',
          'truncated',
          ${JSON.stringify({ prompt: `prompt-${i}` })}::jsonb,
          ${JSON.stringify({ text: `reply-${i}` })}::jsonb,
          ${baseMs + 86_400_000}
        )
      `;
    }
    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, role, session_id, provider_id, model_id, api_shape,
        http_status, started_at_ms, duration_ms, tokens_in, tokens_out, stop_reason,
        payload_mode, request_body, response_body, retained_until_ms
      ) VALUES (
        'req_run_b_secret', ${runB.runId}, ${cmpB.campaignId}, 'worker', 'sess-b', 'openai', 'gpt-5', 'openai_chat',
        200, ${baseMs + 9999}, 50, 10, 5, 'stop', 'truncated',
        '{"prompt":"secret-b"}'::jsonb, '{"text":"reply-b"}'::jsonb, ${baseMs + 86_400_000}
      )
    `;
    await sql`
      INSERT INTO thermite_log_streams (id, source, run_id, campaign_id, attempt_id, started_at_ms, ended_at_ms, retained_until_ms)
      VALUES ('st-csv', 'attempt_log', ${runA.runId}, ${cmpA.campaignId}, 'att-exp-1', ${baseMs + 5000}, ${baseMs + 5005}, ${baseMs + 86_400_000})
    `;
    await sql`
      INSERT INTO thermite_log_chunks (
        stream_id, source, stream, level, run_id, campaign_id, attempt_id, seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
      ) VALUES (
        'st-csv', 'attempt_log', 'stdout', 'info', ${runA.runId}, ${cmpA.campaignId}, 'att-exp-1', 1, 3, 3, 60, ${baseMs + 5000}, ${baseMs + 5002},
        ${"=CMD|' /C calc'!A0\n  +SUM(A1:A2)\nnormal, \"quoted\" line"}
      )
    `;

    // 1. Pre-header auth / scope checks: unauth 401, internal worker 403, out-of-scope explicit & q chips 403, viaWebPairing payloads 403.
    const unauthRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "jsonl" }),
    });
    assert.equal(unauthRes.status, 401);

    for (const internalRole of ["run_worker", "run_advisor"] as const) {
      const internalRes = await fetch(`${ctl.url}/v1/explorer/export`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
          "x-thermite-internal-role": internalRole,
        },
        body: JSON.stringify({ format: "jsonl" }),
      });
      assert.equal(internalRes.status, 403, `expected 403 for internal role ${internalRole}`);
    }

    for (const badBody of [
      { format: "jsonl", runId: runB.runId },
      { format: "jsonl", campaignId: cmpB.campaignId },
      { format: "jsonl", q: `run:${runB.runId}` },
      { format: "jsonl", q: `campaign:${cmpB.campaignId}` },
    ]) {
      const oosRes = await fetch(`${ctl.url}/v1/explorer/export`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${scopedViewer.token}`,
        },
        body: JSON.stringify(badBody),
      });
      assert.equal(oosRes.status, 403, `expected pre-header 403 for ${JSON.stringify(badBody)}`);
      assert.match(oosRes.headers.get("content-type") ?? "", /application\/json/);
    }

    // viaWebPairing + includePayloads: true -> 403! viaWebPairing + includePayloads: false -> 200!
    const pairedPayloadRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: ownerCookie,
        "x-thermite-web-pairing": "1",
      },
      body: JSON.stringify({ format: "jsonl", includePayloads: true }),
    });
    assert.equal(pairedPayloadRes.status, 403);

    const pairedNoPayloadRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: ownerCookie,
        "x-thermite-web-pairing": "1",
      },
      body: JSON.stringify({ format: "jsonl", includePayloads: false, maxRows: 2 }),
    });
    assert.equal(pairedNoPayloadRes.status, 200);
    await pairedNoPayloadRes.text();

    // savedViewId export: workspace view is 403 for scoped viewer, 200 for owner.
    await ownerClient.call("explorer.views_save", {
      id: "ws_exp_view",
      name: "Workspace Export View",
      querySpec: { sources: ["attempt_log"], runId: runA.runId },
    });
    const scopedWsViewRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${scopedViewer.token}`,
      },
      body: JSON.stringify({ format: "jsonl", savedViewId: "ws_exp_view" }),
    });
    assert.equal(scopedWsViewRes.status, 403);

    const ownerViewExport = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ format: "jsonl", savedViewId: "ws_exp_view" }),
    });
    assert.equal(ownerViewExport.status, 200);
    const viewExportLines = (await ownerViewExport.text()).trim().split("\n");
    assert.equal(viewExportLines.length, 3);

    // 1b. OSS Free tier default: blocks includePayloads: true (403) and caps maxRows to 1,000.
    const ossPayloadRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ format: "jsonl", includePayloads: true, maxRows: 5000 }),
    });
    assert.equal(ossPayloadRes.status, 403);

    const ossCapRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ format: "jsonl", includePayloads: false, maxRows: 5000 }),
    });
    assert.equal(ossCapRes.status, 200);
    assert.equal(ossCapRes.headers.get("x-thermite-export-max-rows"), "1000");
    await ossCapRes.text();

    // Load a synthetic plugin providing "explorer.bulk_export" to unlock 50k-row + full-payload export.
    assert.ok(ctl.pluginHost, "expected pluginHost on control server");
    await ctl.pluginHost.load({
      manifest: {
        name: "synthetic-bulk-export",
        version: "1.0.0",
        description: "Synthetic bulk export capability plugin",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            provides: ["explorer.bulk_export"],
          },
        },
      },
      setup: async (t) => {
        t.provide({ capabilities: ["explorer.bulk_export"] });
      },
    });

    // 2. Multi-batch (> 500 rows) streaming JSONL with batch payload join & Plane 1 gitClonePath + commitRef.
    const streamRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${scopedViewer.token}`,
      },
      body: JSON.stringify({
        format: "jsonl",
        sources: ["llm_request"],
        includePayloads: true,
        maxRows: 5000,
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.equal(streamRes.headers.get("cache-control"), "no-store");
    assert.equal(streamRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(streamRes.headers.get("x-thermite-export-max-rows"), "5000");

    const lines = (await streamRes.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(
      lines.length,
      520,
      "expected all 520 runA LLM rows streamed across >1 500-row batch (zero runB rows)",
    );
    assert.equal(
      lines.some((r) => r.requestId === "req_run_b_secret"),
      false,
      "scoped token must never receive runB rows",
    );
    assert.equal(lines[0]?.gitClonePath, `/git/runs/${encodeURIComponent(runA.runId)}.git`);
    assert.equal(lines[0]?.commitRef, "deadbeef1234");
    assert.ok(lines[0]?.requestBody && typeof lines[0].requestBody === "object");
    assert.ok(lines[0]?.responseBody && typeof lines[0].responseBody === "object");

    // 3. `captureLlmPayloads === "metadata_only"` yields `null` payloads cleanly when `includePayloads: true`.
    obsSettings = resolveObservabilitySettings({ captureLlmPayloads: "metadata_only" });
    const metaRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({
        format: "jsonl",
        runId: runA.runId,
        sources: ["llm_request"],
        includePayloads: true,
        maxRows: 3,
      }),
    });
    assert.equal(metaRes.status, 200);
    const metaLines = (await metaRes.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    // 3 data rows + 1 truncation trailer (because 520 > 3).
    assert.equal(metaLines.length, 4);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(metaLines[i]?.requestBody, null);
      assert.equal(metaLines[i]?.responseBody, null);
    }
    const trailer = metaLines[3];
    assert.equal(trailer?._thermiteExportNotice, "truncated");
    assert.equal(trailer?.reason, "max_rows");
    assert.equal(trailer?.rowsWritten, 3);
    assert.ok(typeof trailer?.nextCursor === "string" && trailer.nextCursor.length > 0);
    obsSettings = resolveObservabilitySettings({ captureLlmPayloads: "truncated" });

    // 4. CSV export with RFC 4180 quoting and spreadsheet formula neutralization on strings ONLY.
    const csvRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({
        format: "csv",
        runId: runA.runId,
        sources: ["attempt_log"],
        order: "asc",
      }),
    });
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.headers.get("content-type"), "text/csv; charset=utf-8");
    const csvBody = await csvRes.text();
    const csvLines = csvBody.trimEnd().split("\r\n");
    assert.equal(csvLines.length, 4); // header + 3 log lines
    assert.ok(csvLines[0]?.startsWith("id,atMs,seq,source,stream,level,"));
    assert.ok(
      csvLines[1]?.includes("'=CMD|' /C calc'!A0"),
      "leading '=' must be neutralized with single quote",
    );
    assert.ok(
      csvLines[2]?.includes("'  +SUM(A1:A2)"),
      "leading spaces before '+' must be neutralized",
    );
    assert.ok(csvLines[3]?.includes('"normal, ""quoted"" line"'), "RFC 4180 escaping preserved");
    assert.ok(
      csvLines[1]?.includes(`,${baseMs + 5000},1,`),
      "numeric atMs/seq must NOT be quote-prefixed",
    );

    // 5. Verify `thermite_audit` recorded `explorer.export` rows.
    const auditRows = await sql<{
      action: string;
      capability: string;
      ok: boolean;
      scope: unknown;
    }>`
      SELECT action, capability, ok, scope FROM thermite_audit WHERE action = 'explorer.export'
    `;
    assert.ok(auditRows.length >= 3, "expected thermite_audit rows for explorer.export");
    assert.equal(auditRows[0]?.capability, "runs:read");
    assert.equal(auditRows[0]?.ok, true);
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("POST /v1/explorer/export enforces exact UTF-8 byte cap for JSONL trailer and CSV full-row cutoff", async () => {
  const sql = await createTestPgSql();
  const byteCap = 1200;
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: true,
    exportMaxBytes: byteCap,
    gitPreflightCache: createMockGitPreflightCache(),
  });
  try {
    const owner = ownerAuth();
    const cmp = await ctl.door.execute(
      "campaigns.create",
      { name: "cap-cmp", yaml: SAMPLE_YAML },
      owner,
    );
    const run = await ctl.door.execute("runs.start", { campaignId: cmp.campaignId }, owner);
    const baseMs = 1_796_600_300_000;
    await sql`
      INSERT INTO thermite_log_streams (id, source, run_id, campaign_id, started_at_ms, ended_at_ms, retained_until_ms)
      VALUES ('st-cap', 'attempt_log', ${run.runId}, ${cmp.campaignId}, ${baseMs}, ${baseMs + 100}, ${baseMs + 86_400_000})
    `;
    await sql`
      INSERT INTO thermite_log_chunks (
        stream_id, source, stream, level, run_id, campaign_id, seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
      ) VALUES (
        'st-cap', 'attempt_log', 'stdout', 'info', ${run.runId}, ${cmp.campaignId}, 1, 10, 10, 1000, ${baseMs}, ${baseMs + 10},
        ${Array.from({ length: 10 }, (_, i) => `line-${i}-${"x".repeat(80)}`).join("\n")}
      )
    `;

    const jsonlRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "jsonl", runId: run.runId, sources: ["attempt_log"] }),
    });
    assert.equal(jsonlRes.status, 200);
    assert.equal(jsonlRes.headers.get("x-thermite-export-max-bytes"), String(byteCap));
    const jsonlLines = (await jsonlRes.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const notice = jsonlLines[jsonlLines.length - 1];
    assert.equal(notice?._thermiteExportNotice, "truncated");
    assert.equal(notice?.reason, "max_bytes");
    assert.ok(typeof notice?.bytesWritten === "number" && notice.bytesWritten <= byteCap);
    assert.ok(
      typeof notice?.rowsWritten === "number" && notice.rowsWritten >= 1 && notice.rowsWritten < 10,
    );

    const csvRes = await fetch(`${ctl.url}/v1/explorer/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "csv", runId: run.runId, sources: ["attempt_log"] }),
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(
      Buffer.byteLength(csvText, "utf8") <= byteCap,
      "CSV output must never exceed exact UTF-8 byte cap",
    );
    assert.equal(
      csvText.includes("_thermiteExportNotice"),
      false,
      "CSV must stop cleanly without JSONL trailer",
    );
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("core: true bundled dashboards plugin: 403 disable/uninstall, 409 update, anti-spoofing, and boot self-healing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-core-plugin-"));
  const dataDir = join(dir, "data");
  const pluginsDir = join(dir, "plugins");
  await mkdir(join(pluginsDir, "spoof-core"), { recursive: true });
  await writeFile(
    join(pluginsDir, "spoof-core", "plugin.json"),
    JSON.stringify({
      name: "spoof-core",
      version: "1.0.0",
      description: "External plugin attempting to spoof core: true",
      license: "MIT",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0",
          core: true,
          control: "./index.js",
        },
      },
    }),
    "utf8",
  );
  await writeFile(
    join(pluginsDir, "spoof-core", "index.js"),
    "export async function setup() {}\n",
    "utf8",
  );

  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);

    // Tamper DB BEFORE boot: mark plugins_bootstrap as seeded AND flip `dashboards` to enabled = FALSE.
    await sql`
      INSERT INTO thermite_settings (section, value)
      VALUES ('plugins_bootstrap', '{"seeded":true,"slugs":["dashboards","nats"],"bundledSeededSlugs":["dashboards","nats"]}'::jsonb)
    `;
    await sql`
      INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
      VALUES ('dashboards', '0.9.0', 'tampered', 'bundled:dashboards', '{"keepMe":true}'::jsonb, FALSE)
    `;

    const bus1 = createTestBus();
    const rt1 = await bootControlRuntime({
      dataDir,
      pluginsDir,
      sql,
      bus: bus1,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const auth = ownerAuth();

      // 1. Boot self-heal forced `dashboards` back to enabled = TRUE while preserving settings, and loaded it.
      assert.ok(rt1.pluginHost.getPlugin("dashboards"), "core dashboards plugin must load on boot");
      const [dbRow] = await sql<{ enabled: boolean; settings: unknown }>`
        SELECT enabled, settings FROM thermite_plugins WHERE name = 'dashboards'
      `;
      assert.equal(dbRow?.enabled, true);
      const parsedSettings =
        typeof dbRow?.settings === "string" ? JSON.parse(dbRow.settings) : dbRow?.settings;
      assert.deepEqual(parsedSettings, { keepMe: true });

      // 2. plugins.list reports `dashboards` as core: true, bundled: true, and IGNORES spoofed `core: true` on external plugin!
      const listedBefore = await rt1.server.door.execute("plugins.list", {}, auth);
      const dashEntry = listedBefore.plugins.find((p) => p.name === "dashboards");
      assert.equal(dashEntry?.core, true);
      assert.equal(dashEntry?.bundled, true);
      assert.equal(dashEntry?.enabled, true);
      assert.equal(dashEntry?.updateAvailable, false);

      const spoofAvail = listedBefore.available?.find((p) => p.name === "spoof-core");
      assert.ok(spoofAvail, "expected spoof-core in available catalog");
      assert.equal(spoofAvail?.core, false, "external disk manifest.core must be ignored");

      // 3. Server guards on core/bundled plugins: 403 disable, 403 uninstall, 409 update.
      await assert.rejects(
        () =>
          rt1.server.door.execute(
            "plugins.set_enabled",
            { name: "dashboards", enabled: false },
            auth,
          ),
        (err) => isThermiteError(err) && err.status === 403,
      );
      await assert.rejects(
        () => rt1.server.door.execute("plugins.uninstall", { pluginName: "dashboards" }, auth),
        (err) => isThermiteError(err) && err.status === 403,
      );
      for (const bundledSlug of ["dashboards", "nats", "git-sync"]) {
        await assert.rejects(
          () => rt1.server.door.execute("plugins.update", { name: bundledSlug }, auth),
          (err) => isThermiteError(err) && err.status === 409,
        );
      }

      // 4. Installing spoof-core still keeps `core: false`, allowing disable & uninstall cleanly.
      await rt1.server.door.execute("plugins.install", { source: "spoof-core" }, auth);
      const listedAfter = await rt1.server.door.execute("plugins.list", {}, auth);
      const spoofInstalled = listedAfter.plugins.find((p) => p.name === "spoof-core");
      assert.equal(spoofInstalled?.core, false);

      const disabledSpoof = await rt1.server.door.execute(
        "plugins.set_enabled",
        { name: "spoof-core", enabled: false },
        auth,
      );
      assert.equal(disabledSpoof.enabled, false);

      const uninstalledSpoof = await rt1.server.door.execute(
        "plugins.uninstall",
        { pluginName: "spoof-core" },
        auth,
      );
      assert.equal(uninstalledSpoof.uninstalled, true);
    } finally {
      await rt1.close();
    }

    // 5. Boot self-heal when `dashboards` DB row is manually DELETED!
    await sql`DELETE FROM thermite_plugins WHERE name = 'dashboards'`;
    const bus2 = createTestBus();
    const rt2 = await bootControlRuntime({
      dataDir,
      pluginsDir,
      sql,
      bus: bus2,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      assert.ok(
        rt2.pluginHost.getPlugin("dashboards"),
        "core dashboards plugin must self-heal even when DB row was deleted",
      );
      const [restored] = await sql<{ enabled: boolean }>`
        SELECT enabled FROM thermite_plugins WHERE name = 'dashboards'
      `;
      assert.equal(restored?.enabled, true);
    } finally {
      await rt2.close();
    }
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
