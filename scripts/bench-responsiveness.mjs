#!/usr/bin/env node
/**
 * Reproducible scale & responsiveness benchmark for Thermite Control (`ui-responsiveness` phase).
 *
 * Seeds an anonymized synthetic dataset into PostgreSQL 18 (via `DATABASE_URL`) or in-process
 * PGlite (`--scale small` default for fast local smoke; `--scale full` for §2.1 100k-row PG 18
 * scale) and measures:
 *   - Control API p50/p95 latencies (`runs.list`, `runs.list(includeCost: false)`, `runs.get(summary)`,
 *     `attempts.list(limit: 50, compact: true)`, `analytics.query(sum(cost_usd), 30d)`,
 *     `logs.facets`, `logs.query(includeContentPreview: true)`, `kb.tree(depth: 1)`, `machines.list`)
 *   - `RunLiveBuffer.append()` 10,000-delta micro-benchmark (`<= 15 ms` target)
 *   - Optional `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` `0 Seq Scan` checks (`--assert-explain`)
 *   - Optional budget assertions (`--assert-sla`)
 *
 * Usage:
 *   node --experimental-strip-types scripts/bench-responsiveness.mjs --scale small
 *   DATABASE_URL=postgres://... node --experimental-strip-types scripts/bench-responsiveness.mjs --scale full --assert-explain --assert-sla
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createControlDoor } from "../packages/control/src/door/handlers.ts";
import { RunLiveBuffer } from "../packages/control/src/engine/live-buffer.ts";
import {
  createControlRecord,
  createPgSql,
  migrateControlDb,
} from "../packages/control/src/record/index.ts";
import {
  backfillLlmPerfColumns,
  createTelemetryQueryStore,
} from "../packages/control/src/telemetry/index.ts";

const args = new Set(process.argv.slice(2));
const argVal = (flag, fallback) => {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
};

const scale = argVal("--scale", "small");
const assertSla = args.has("--assert-sla");
const assertExplain = args.has("--assert-explain");
const databaseUrl = argVal("--database-url", process.env.DATABASE_URL ?? "");

const PRESETS = {
  small: {
    runs: 12,
    archivedRuns: 4,
    llmRequests: 4_000,
    events: 2_000,
    usageEvents: 400,
    attempts: 120,
    logChunks: 800,
    kbItems: 400,
    auditRows: 1_000,
    iters: 5,
  },
  full: {
    runs: 50,
    archivedRuns: 10,
    llmRequests: 100_000,
    events: 100_000,
    usageEvents: 30_000,
    attempts: 1_000,
    logChunks: 20_000,
    kbItems: 10_000,
    auditRows: 50_000,
    iters: 7,
  },
};

const cfg = PRESETS[scale] ?? PRESETS.small;

function percentile(samples, p) {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function bench(label, iters, fn) {
  // Warmup once
  await fn();
  const times = [];
  for (let i = 0; i < iters; i += 1) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  return {
    label,
    p50Ms: Number(percentile(times, 50).toFixed(2)),
    p95Ms: Number(percentile(times, 95).toFixed(2)),
    minMs: Number(Math.min(...times).toFixed(2)),
  };
}

function createPglitePluginSql(pg) {
  const exec = (strings, values) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return pg.query(text, values).then((r) => r.rows);
  };
  const tag = (strings, ...values) => exec(strings, values);
  tag.unsafe = (raw, params = []) => pg.query(raw, params).then((r) => r.rows);
  tag.begin = async (fn) => {
    await pg.query("BEGIN");
    try {
      const out = await fn(tag);
      await pg.query("COMMIT");
      return out;
    } catch (err) {
      await pg.query("ROLLBACK").catch(() => {});
      throw err;
    }
  };
  return tag;
}

function collectSeqScanRelations(planNode, out = new Set()) {
  if (!planNode || typeof planNode !== "object") return out;
  if (planNode["Node Type"] === "Seq Scan" && typeof planNode["Relation Name"] === "string") {
    out.add(planNode["Relation Name"]);
  }
  if (Array.isArray(planNode.Plans)) {
    for (const child of planNode.Plans) collectSeqScanRelations(child, out);
  }
  return out;
}

async function seedFixture(sql) {
  const nowMs = Date.now();
  const baseMs = nowMs - 20 * 24 * 60 * 60 * 1000;
  const heavyRunId = "run_bench_heavy";
  const campId = "camp_bench_heavy";
  const yaml = [
    "version: 1",
    "name: bench-research-campaign",
    "mode: research",
    "device: cpu",
    "objective: Synthetic scale benchmark campaign.",
    "research:",
    "  questions:",
    "    - id: q1",
    "      text: Evaluate benchmark throughput scaling.",
  ].join("\n");

  await sql`
    INSERT INTO thermite_providers (id, kind, name, auth_kind, api_shape, base_url, enabled)
    VALUES ('prov_sub', 'openai-chatgpt', 'OpenAI Subscription', 'openai-chatgpt', 'plan', 'https://api.example.invalid/v1', TRUE)
    ON CONFLICT (id) DO NOTHING
  `;
  await sql`
    INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, repo_url, created_at)
    VALUES (${campId}, 'bench-research-campaign', 'research', ${yaml}, NULL, NOW())
    ON CONFLICT (campaign_id) DO NOTHING
  `;

  // Seed runs + events via bulk SQL
  let seq = 1;
  const eventRows = [];
  const pushEv = (at, type, runId, machineId, payload) => {
    eventRows.push([seq++, at, type, runId, machineId, JSON.stringify(payload)]);
  };

  for (let m = 0; m < 4; m += 1) {
    const machineId = `mach_bench_${m + 1}`;
    pushEv(baseMs + m * 1000, "machine.enrolled", null, machineId, {
      type: "machine.enrolled",
      machineId,
      name: `bench-node-${m + 1}`,
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      devices: [
        { id: "cpu", kind: "cpu", name: "Synthetic CPU", cpuCores: 16 },
        { id: "gpu0", kind: "cuda", name: "Synthetic GPU 0" },
      ],
    });
  }

  for (let r = 0; r < cfg.runs; r += 1) {
    const runId = r === 0 ? heavyRunId : `run_bench_${String(r).padStart(3, "0")}`;
    const at = baseMs + r * 60_000;
    pushEv(at, "run.created", runId, null, {
      type: "run.created",
      runId,
      campaignId: campId,
      mode: r === 0 ? "research" : "hill_climb",
      config: { mode: r === 0 ? "research" : "hill_climb", live: false },
      campaignYaml: yaml,
      yamlSha256: "bench_sha",
    });
    if (r > cfg.runs - 1 - cfg.archivedRuns) {
      pushEv(at + 10_000, "run.archived_changed", runId, null, {
        type: "run.archived_changed",
        runId,
        archived: true,
      });
    }
  }

  for (let a = 0; a < cfg.attempts; a += 1) {
    const attemptId = `att_bench_${String(a + 1).padStart(4, "0")}`;
    const at = baseMs + 1_000_000 + a * 10_000;
    pushEv(at, "attempt.submitted", heavyRunId, null, {
      type: "attempt.submitted",
      runId: heavyRunId,
      laneId: `lane-${(a % 4) + 1}`,
      attemptId,
      commitRef: `sha_${a + 1}`,
      summary: `Synthetic attempt #${a + 1}`,
    });
  }

  for (let u = 0; u < cfg.usageEvents; u += 1) {
    // Spread across 20 days; half older than LLM requests to exercise uncovered usage.recorded
    const at = u < cfg.usageEvents / 2 ? baseMs + u * 500 : nowMs - (u % 86_400) * 1000;
    pushEv(at, "usage.recorded", heavyRunId, null, {
      type: "usage.recorded",
      runId: heavyRunId,
      laneId: "lane-1",
      role: "worker",
      model: { providerId: "prov_sub", providerKind: "openai-chatgpt", modelId: "gpt-5.4" },
      usage: { calls: 1, inputTokens: 8_000, outputTokens: 1_200, costUsd: 0 },
    });
  }

  // Insert domain events in batches
  const batchSize = 500;
  for (let i = 0; i < eventRows.length; i += batchSize) {
    const slice = eventRows.slice(i, i + batchSize);
    const params = [];
    const tuples = slice.map((row, idx) => {
      const o = idx * 6;
      params.push(...row);
      return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6}::text::jsonb)`;
    });
    await sql.unsafe(
      `INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload) VALUES ${tuples.join(",")} ON CONFLICT (seq) DO NOTHING`,
      params,
    );
  }

  // Bulk seed thermite_llm_requests
  const llmBatch = 500;
  const retainedUntil = nowMs + 30 * 24 * 60 * 60 * 1000;
  for (let i = 0; i < cfg.llmRequests; i += llmBatch) {
    const count = Math.min(llmBatch, cfg.llmRequests - i);
    const params = [];
    const tuples = [];
    for (let j = 0; j < count; j += 1) {
      const n = i + j;
      const longCtx = n % 10 === 0;
      const tokensIn = longCtx ? 290_000 : 12_000;
      const tokensOut = 1_500;
      const startedAt = nowMs - (cfg.llmRequests - n) * 5_000;
      const o = j * 15;
      params.push(
        `req_bench_${n}`,
        heavyRunId,
        campId,
        `att_bench_${String((n % cfg.attempts) + 1).padStart(4, "0")}`,
        `lane-${(n % 4) + 1}`,
        n % 15 === 0 ? "thermy" : "worker",
        `sess_${n % 20}`,
        "prov_sub",
        "gpt-5.4",
        "plan",
        startedAt,
        850 + (n % 500),
        tokensIn,
        tokensOut,
        retainedUntil,
      );
      tuples.push(
        `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9},$${o + 10},'turn',0,200,$${o + 11},120,$${o + 12},$${o + 13},$${o + 14},0,0,0,0,'stop',NULL,'metadata_only',512,512,FALSE,FALSE,$${o + 15})`,
      );
    }
    await sql.unsafe(
      `INSERT INTO thermite_llm_requests (
        request_id, run_id, campaign_id, attempt_id, lane_id, role, session_id,
        provider_id, model_id, api_shape, purpose, retry_attempt, http_status,
        started_at_ms, ttft_ms, duration_ms, tokens_in, tokens_out,
        cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd,
        stop_reason, error_message, payload_mode, request_bytes, response_bytes,
        request_truncated, response_truncated, retained_until_ms
      ) VALUES ${tuples.join(",")} ON CONFLICT (request_id) DO NOTHING`,
      params,
    );
  }

  // Run batched backfill for modeled_cost_usd / content_preview / stored_payload_bytes
  await backfillLlmPerfColumns(sql, { batchSize: 1_000 });

  // Seed log stream & log chunks
  await sql`
    INSERT INTO thermite_log_streams (
      id, source, run_id, campaign_id, attempt_id, job_id, line_count,
      total_bytes, kept_bytes, dropped_bytes, truncated, started_at_ms, ended_at_ms, retained_until_ms
    ) VALUES (
      'stream_bench_1', 'runner_job', ${heavyRunId}, ${campId}, 'att_bench_0001', 'job_1',
      ${cfg.logChunks * 10}, ${cfg.logChunks * 48}, ${cfg.logChunks * 48}, 0, FALSE,
      ${baseMs}, ${nowMs}, ${retainedUntil}
    ) ON CONFLICT (id) DO NOTHING
  `;
  for (let i = 0; i < cfg.logChunks; i += 250) {
    const count = Math.min(250, cfg.logChunks - i);
    const params = [];
    const tuples = [];
    for (let j = 0; j < count; j += 1) {
      const n = i + j;
      const lvl = n % 20 === 0 ? "error" : n % 10 === 0 ? "warn" : "info";
      const o = j * 7;
      params.push(
        lvl,
        heavyRunId,
        campId,
        `att_bench_${String((n % cfg.attempts) + 1).padStart(4, "0")}`,
        n * 10 + 1,
        n * 10 + 10,
        nowMs - (cfg.logChunks - n) * 1_000,
      );
      tuples.push(
        `('stream_bench_1','runner_job','stdout',$${o + 1},$${o + 2},$${o + 3},$${o + 4},'job_1','build',NULL,'lane-1',$${o + 5},$${o + 6},10,48,$${o + 7},$${o + 7},'Synthetic benchmark log line for query testing\\n','{}'::jsonb)`,
      );
    }
    await sql.unsafe(
      `INSERT INTO thermite_log_chunks (
        stream_id, source, stream, level, run_id, campaign_id, attempt_id, job_id, step_id,
        machine_id, lane_id, seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body, meta
      ) VALUES ${tuples.join(",")}`,
      params,
    );
  }

  // Seed KB collection & items
  const colId = "col_bench_1";
  await sql`
    INSERT INTO kb_collections (id, name, kind, campaign_id, item_count, updated_at)
    VALUES (${colId}, 'Benchmark KB', 'campaign', ${campId}, ${cfg.kbItems}, NOW())
    ON CONFLICT (id) DO NOTHING
  `;
  for (let i = 0; i < cfg.kbItems; i += 250) {
    const count = Math.min(250, cfg.kbItems - i);
    const params = [];
    const tuples = [];
    for (let j = 0; j < count; j += 1) {
      const n = i + j;
      const dir = `folder-${n % 8}`;
      const rIdx = n % cfg.runs;
      const itemRunId = rIdx === 0 ? heavyRunId : `run_bench_${String(rIdx).padStart(3, "0")}`;
      const slot = n % 3 === 0 ? "records" : "owner";
      const kind = n % 3 === 0 ? "source" : "note";
      const o = j * 6;
      params.push(colId, itemRunId, slot, kind, `ref-${n}`, `${dir}/item-${n}.md`);
      tuples.push(
        `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},1,'Benchmark item',NULL,50,'{}'::jsonb,NULL,$${o + 6},NOW())`,
      );
    }
    await sql.unsafe(
      `INSERT INTO kb_items (collection_id, run_id, slot, kind, ref, version, title, outcome, authority, meta, blob_sha256, path, updated_at) VALUES ${tuples.join(",")} ON CONFLICT DO NOTHING`,
      params,
    );
  }

  // Seed audit rows
  for (let i = 0; i < cfg.auditRows; i += 500) {
    const count = Math.min(500, cfg.auditRows - i);
    const params = [];
    const tuples = [];
    for (let j = 0; j < count; j += 1) {
      const n = i + j;
      const atIso = new Date(nowMs - n * 60_000).toISOString();
      const o = j * 2;
      params.push(atIso, n % 2 === 0 ? "runs.list" : "runs.get");
      tuples.push(
        `($${o + 1},$${o + 2},'runs:read','owner','owner_session',NULL,TRUE,'{}'::jsonb)`,
      );
    }
    await sql.unsafe(
      `INSERT INTO thermite_audit (at, action, capability, principal_id, principal_kind, grant_id, ok, scope) VALUES ${tuples.join(",")}`,
      params,
    );
  }

  await sql.unsafe("ANALYZE").catch(() => {});
  return { heavyRunId, campId, colId, nowMs };
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "thermite-bench-"));
  let pgLite = null;
  let pgClose = null;
  let sql;

  try {
    if (databaseUrl) {
      const conn = createPgSql(databaseUrl, { max: 30 });
      sql = conn;
      pgClose = () => conn.end();
      console.log(`[bench] Connected to PostgreSQL via DATABASE_URL (scale=${scale})`);
    } else {
      pgLite = new PGlite({ extensions: { pg_trgm } });
      sql = createPglitePluginSql(pgLite);
      console.log(`[bench] Using in-process PGlite (scale=${scale})`);
    }

    const tMig0 = performance.now();
    await migrateControlDb(sql, { useLedger: true });
    const migFirstMs = performance.now() - tMig0;

    const tSeed0 = performance.now();
    const { heavyRunId, colId, nowMs } = await seedFixture(sql);
    const seedMs = performance.now() - tSeed0;

    const tMig2 = performance.now();
    await migrateControlDb(sql, { useLedger: true });
    const migRestartMs = performance.now() - tMig2;

    const record = await createControlRecord({ sql });
    const telemetryQuery = createTelemetryQueryStore(sql);
    const door = createControlDoor({
      record,
      sql,
      telemetryQuery,
      dataDir: workDir,
    });
    const ctx = {
      grant: createGrantFromProfile({
        id: "grant_bench_owner",
        profile: "owner",
        principalId: "owner",
        principalKind: "owner_session",
        issuedBy: "owner",
        issuedAt: Date.now(),
      }),
      principalId: "owner",
      principalKind: "owner_session",
      nowMs: Date.now(),
    };

    const results = [];
    results.push(
      await bench("runs.list(limit: 20)", cfg.iters, () =>
        door.execute("runs.list", { limit: 20 }, ctx),
      ),
    );
    results.push(
      await bench("runs.list(archived: false, includeCost: false)", cfg.iters, () =>
        door.execute("runs.list", { archived: false, includeCost: false }, ctx),
      ),
    );
    results.push(
      await bench("runs.get(heavy, summary)", cfg.iters, () =>
        door.execute("runs.get", { runId: heavyRunId, view: "summary" }, ctx),
      ),
    );
    results.push(
      await bench("attempts.list(heavy, limit: 50, compact)", cfg.iters, () =>
        door.execute("attempts.list", { runId: heavyRunId, limit: 50, compact: true }, ctx),
      ),
    );
    results.push(
      await bench("analytics.query(llm_requests, sum(cost_usd), 30d)", cfg.iters, () =>
        door.execute(
          "analytics.query",
          {
            dataset: "llm_requests",
            measures: [{ agg: "sum", field: "cost_usd", alias: "cost_usd" }],
            groupBy: ["run_id"],
            timeRange: "30d",
          },
          ctx,
        ),
      ),
    );
    results.push(
      await bench("logs.facets(heavy, 30d)", cfg.iters, () =>
        door.execute(
          "logs.facets",
          {
            runId: heavyRunId,
            fromMs: nowMs - 30 * 24 * 60 * 60 * 1000,
            toMs: nowMs + 60_000,
          },
          ctx,
        ),
      ),
    );
    results.push(
      await bench("logs.query(limit: 50, includeContentPreview)", cfg.iters, () =>
        door.execute(
          "logs.query",
          {
            runId: heavyRunId,
            limit: 50,
            includeContentPreview: true,
          },
          ctx,
        ),
      ),
    );
    results.push(
      await bench("kb.tree(depth: 1)", cfg.iters, () =>
        door.execute("kb.tree", { collectionId: colId, depth: 1 }, ctx),
      ),
    );
    results.push(
      await bench("machines.list()", cfg.iters, () => door.execute("machines.list", {}, ctx)),
    );

    // RunLiveBuffer.append(10_000) O(1) micro-benchmark
    const buf = new RunLiveBuffer({ maxBytesPerRun: 512 * 1024 });
    const tBuf0 = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      buf.append("run_bench", {
        subject: "t.run.run_bench.live.agent",
        data: {
          type: "text_delta",
          sessionId: "sess_bench",
          laneId: "lane-1",
          liveSeq: i + 1,
          delta: "token chunk 12",
        },
        at: nowMs + i,
      });
    }
    const liveBuffer10kMs = Number((performance.now() - tBuf0).toFixed(2));

    console.log(
      `\n[bench] Seeded (${seedMs.toFixed(0)}ms) | migrate(1st=${migFirstMs.toFixed(1)}ms, restart=${migRestartMs.toFixed(1)}ms) | RunLiveBuffer(10k deltas)=${liveBuffer10kMs}ms`,
    );
    console.table(results);

    const failures = [];
    if (assertExplain) {
      const explainChecks = [
        {
          name: "kb_items run_id/slot/kind count",
          sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT COUNT(*) FROM kb_items WHERE run_id = '${heavyRunId}' AND slot = 'records' AND kind = 'source'`,
          forbid: ["kb_items"],
        },
        {
          name: "thermite_events usage.recorded run_id lookup",
          sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT seq FROM thermite_events WHERE type = 'usage.recorded' AND run_id = '${heavyRunId}' ORDER BY at DESC LIMIT 10`,
          forbid: ["thermite_events"],
        },
      ];
      for (const chk of explainChecks) {
        const rows = await sql.unsafe(chk.sql);
        const planRoot = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
        const seqScans = collectSeqScanRelations(planRoot);
        const hit = chk.forbid.filter((rel) => seqScans.has(rel));
        if (hit.length > 0) {
          failures.push(`EXPLAIN ${chk.name}: unexpected Seq Scan on ${hit.join(", ")}`);
        } else {
          console.log(`[explain] ok: ${chk.name} (0 forbidden Seq Scans)`);
        }
      }
    }

    if (assertSla) {
      const limits = {
        "runs.list(limit: 20)": 40,
        "runs.list(archived: false, includeCost: false)": 25,
        "runs.get(heavy, summary)": 40,
        "attempts.list(heavy, limit: 50, compact)": 35,
        "analytics.query(llm_requests, sum(cost_usd), 30d)": 150,
        "logs.facets(heavy, 30d)": 120,
        "logs.query(limit: 50, includeContentPreview)": 60,
        "kb.tree(depth: 1)": 40,
        "machines.list()": 15,
      };
      for (const r of results) {
        const max = limits[r.label];
        if (max !== undefined && r.p95Ms > max) {
          failures.push(`SLA breach: ${r.label} p95=${r.p95Ms}ms > ${max}ms`);
        }
      }
      if (liveBuffer10kMs > 15) {
        failures.push(`SLA breach: RunLiveBuffer(10k) ${liveBuffer10kMs}ms > 15ms`);
      }
      if (migRestartMs > 50) {
        failures.push(`SLA breach: migrateControlDb restart ${migRestartMs.toFixed(1)}ms > 50ms`);
      }
    }

    if (failures.length > 0) {
      console.error(`\n[bench] FAILURES:\n - ${failures.join("\n - ")}`);
      process.exitCode = 1;
    }
  } finally {
    if (pgClose) await pgClose().catch(() => {});
    if (pgLite) await pgLite.close().catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
