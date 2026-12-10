import assert from "node:assert/strict";
import test from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import type { DomainEvent, RunConfig } from "@thermite/core/machine";
import { createSystemClock, createTaskScope } from "../src/lib/task-scope.ts";
import {
  CONTROL_TABLES,
  createControlRecord,
  createEffectRouter,
  createPluginSql,
  migrateControlDb,
  persistPg,
  pluginSchemaName,
} from "../src/record/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const OWNER = {
  principalId: "owner-1",
  principalKind: "owner_session" as const,
};

const BASE_CONFIG: RunConfig = {
  mode: "hill_climb",
  live: false,
  gitPolicy: { onChampion: "none" },
};

test("migrateControlDb creates all 30 tables and is idempotent", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    await migrateControlDb(sql);

    assert.equal(CONTROL_TABLES.length, 30);
    const rows = await sql<{ tablename: string }>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
    `;
    const names = new Set(rows.map((r) => r.tablename));
    for (const table of CONTROL_TABLES) {
      assert.ok(names.has(table), `expected table ${table} to exist`);
    }

    // Verify 011_git_credentials additive column and 012_telemetry_logs generated columns work on PGlite.
    const campCols = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'thermite_campaigns'
    `;
    assert.ok(
      campCols.some((c) => c.column_name === "git_credential_id"),
      "expected thermite_campaigns.git_credential_id column",
    );

    await sql`
      INSERT INTO thermite_log_streams (id, source, started_at_ms, ended_at_ms, retained_until_ms)
      VALUES (${"job:j-mig"}, ${"attempt_log"}, ${1000}, ${2000}, ${9000})
    `;
    await sql`
      INSERT INTO thermite_log_chunks (
        stream_id, source, stream, seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
      ) VALUES (
        ${"job:j-mig"}, ${"attempt_log"}, ${"stderr"}, ${1}, ${1}, ${1}, ${26}, ${1000}, ${1000}, ${"error: undefined symbol"}
      )
    `;
    const [chunkHit] = await sql<{ id: string }>`
      SELECT id::text FROM thermite_log_chunks WHERE tsv @@ plainto_tsquery('simple', 'undefined')
    `;
    assert.ok(chunkHit?.id, "expected generated tsv column to match FTS query");

    await sql`
      INSERT INTO thermite_llm_requests (
        request_id, run_id, role, session_id, provider_id, model_id, api_shape,
        started_at_ms, duration_ms, tokens_in, tokens_out, retained_until_ms
      ) VALUES (
        ${"req-mig-1"}, ${"run-1"}, ${"worker"}, ${"sess-1"}, ${"prv-1"}, ${"m-1"}, ${"openai_chat"},
        ${1000}, ${250}, ${120}, ${45}, ${9000}
      )
    `;
    const [llmRow] = await sql<{ total_tokens: number }>`
      SELECT total_tokens FROM thermite_llm_requests WHERE request_id = ${"req-mig-1"}
    `;
    assert.equal(llmRow?.total_tokens, 165);

    // Verify 013_kb_hierarchy additive columns and partial unique/prefix indexes on PGlite.
    const kbCols = await sql<{ table_name: string; column_name: string }>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('kb_collections', 'kb_items', 'kb_versions', 'kb_blobs')
    `;
    const hasCol = (tbl: string, col: string) =>
      kbCols.some((r) => r.table_name === tbl && r.column_name === col);
    assert.ok(hasCol("kb_collections", "auto_grant_new_campaigns"));
    assert.ok(hasCol("kb_items", "path"));
    assert.ok(hasCol("kb_versions", "path"));
    assert.ok(hasCol("kb_blobs", "filename"));
    assert.ok(hasCol("kb_blobs", "raw_sha256"));

    const kbIndexes = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename IN ('kb_items', 'kb_blobs')
    `;
    const idxNames = new Set(kbIndexes.map((r) => r.indexname));
    assert.ok(idxNames.has("idx_kb_items_col_path_prefix"));
    assert.ok(idxNames.has("kb_items_col_path_uniq"));
    assert.ok(idxNames.has("idx_kb_blobs_raw_sha256"));

    // Verify partial unique index allows multiple path='' items while rejecting duplicate non-empty paths.
    await sql`
      INSERT INTO kb_collections (id, name, kind, auto_grant_new_campaigns)
      VALUES (${"col_mig_13"}, ${"mig-shared"}, ${"shared"}, TRUE)
    `;
    await sql`
      INSERT INTO kb_items (collection_id, slot, kind, ref, title, path)
      VALUES (${"col_mig_13"}, ${"owner"}, ${"note"}, ${"ref-empty-1"}, ${"Empty 1"}, ${""})
    `;
    await sql`
      INSERT INTO kb_items (collection_id, slot, kind, ref, title, path)
      VALUES (${"col_mig_13"}, ${"owner"}, ${"note"}, ${"ref-empty-2"}, ${"Empty 2"}, ${""})
    `;
    await sql`
      INSERT INTO kb_items (collection_id, slot, kind, ref, title, path)
      VALUES (${"col_mig_13"}, ${"owner"}, ${"lesson"}, ${"ref-p-1"}, ${"Lesson 1"}, ${"lessons/a.md"})
    `;
    await assert.rejects(
      () => sql`
        INSERT INTO kb_items (collection_id, slot, kind, ref, title, path)
        VALUES (${"col_mig_13"}, ${"owner"}, ${"lesson"}, ${"ref-p-2"}, ${"Lesson 2"}, ${"lessons/a.md"})
      `,
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "23505"),
      "duplicate non-empty path in same collection must violate kb_items_col_path_uniq (23505)",
    );
  } finally {
    await sql.end();
  }
});

test("createControlRecord serializes concurrent dispatches, persists projections, and replays identically", async () => {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  let tick = 10_000;
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql, bus, now: () => (tick += 100) });

    const events: DomainEvent[] = [
      {
        type: "machine.enrolled",
        machineId: "m-1",
        devices: [{ id: "cpu-0", kind: "cpu", name: "Test CPU" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      },
      { type: "machine.wall_checked", machineId: "m-1", passed: true, proofDigest: "sha256:ok" },
      {
        type: "run.created",
        runId: "r-1",
        campaignId: "c-1",
        mode: "hill_climb",
        config: BASE_CONFIG,
      },
      {
        type: "attempt.submitted",
        runId: "r-1",
        laneId: "lane-a",
        attemptId: "att-1",
        commitRef: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        summary: "initial kernel",
      },
      {
        type: "job.dispatched",
        jobId: "j-1",
        runId: "r-1",
        attemptId: "att-1",
        machineId: "m-1",
        deviceIds: ["cpu-0"],
        kind: "measure",
        deadlineAt: 60_000,
      },
      {
        type: "job.finished",
        jobId: "j-1",
        machineId: "m-1",
        outcome: "ok",
        metrics: { primary: 1.25 },
      },
    ];

    // Fire concurrently to verify single-writer queue serialization.
    await Promise.all(events.map((ev) => record.dispatch(ev)));

    const liveState = record.getState();
    assert.equal(liveState.seq, 6);
    assert.equal(liveState.machines["m-1"]?.wallPassed, true);
    assert.equal(liveState.runs["r-1"]?.status, "running");
    assert.equal(liveState.jobs["j-1"]?.outcome, "ok");

    const allEvents = await record.listEvents();
    assert.deepEqual(
      allEvents.map((e) => e.seq),
      [1, 2, 3, 4, 5, 6],
    );
    const since4 = await record.listEvents(4);
    assert.deepEqual(
      since4.map((e) => e.seq),
      [5, 6],
    );

    // Verify projections were upserted into thermite_projections.
    const projRows = await sql<{ table_name: string; id: string }>`
      SELECT table_name, id FROM thermite_projections ORDER BY table_name, id
    `;
    assert.ok(projRows.some((r) => r.table_name === "runs" && r.id === "r-1"));
    assert.ok(projRows.some((r) => r.table_name === "machines" && r.id === "m-1"));
    assert.ok(projRows.some((r) => r.table_name === "jobs" && r.id === "j-1"));
    assert.ok(projRows.some((r) => r.table_name === "attempts" && r.id === "att-1"));

    // Verify projection delete op succeeds and duplicate seq insert fails loud with CONFLICT.
    const firstEvent = allEvents[0];
    assert.ok(firstEvent);
    await assert.rejects(
      () =>
        persistPg(
          sql,
          [firstEvent],
          [{ table: "jobs", op: "delete", id: "j-1", runId: "r-1", data: null }],
          tick,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
    );
    await persistPg(
      sql,
      [],
      [{ table: "jobs", op: "delete", id: "j-1", runId: "r-1", data: null }],
      tick,
    );
    const afterDup = await record.listEvents();
    assert.equal(afterDup.length, 6);
    const deletedJobProj = await sql<{ id: string }>`
      SELECT id FROM thermite_projections WHERE table_name = 'jobs' AND id = 'j-1'
    `;
    assert.equal(deletedJobProj.length, 0);

    // Replay into a fresh ControlRecord and verify deep state parity (JSONB normalizes object key order).
    const replayed = await createControlRecord({ sql, now: () => tick });
    assert.deepEqual(replayed.getState(), liveState);
  } finally {
    await sql.end();
  }
});

test("replay preserves breaker synthetic needs without double-applying seq", async () => {
  const sql = await createTestPgSql();
  let tick = 20_000;
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql, now: () => (tick += 50) });

    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m-b",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-b",
      passed: true,
      proofDigest: "sha256:p",
    });
    await record.dispatch({
      type: "run.created",
      runId: "r-b",
      campaignId: "c-b",
      mode: "hill_climb",
      config: { ...BASE_CONFIG, infraCrashLimit: 2 },
    });

    for (const jid of ["jb-1", "jb-2"]) {
      await record.dispatch({
        type: "job.dispatched",
        jobId: jid,
        runId: "r-b",
        machineId: "m-b",
        deviceIds: ["cpu-0"],
        kind: "build",
        deadlineAt: 90_000,
      });
      await record.dispatch({
        type: "job.finished",
        jobId: jid,
        machineId: "m-b",
        outcome: "crash_infra",
      });
    }

    const live = record.getState();
    assert.equal(live.runs["r-b"]?.status, "paused");
    assert.equal(Object.keys(live.needs).length, 1);

    const replayed = await createControlRecord({ sql, now: () => tick });
    assert.equal(replayed.getState().seq, live.seq);
    assert.deepEqual(replayed.getState(), live);
  } finally {
    await sql.end();
  }
});

test("notify_live enforces publishPublic privacy guard and ephemeral events stay out of thermite_events", async () => {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  let tick = 5_000;
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql, bus, now: () => (tick += 10) });

    await record.dispatch({
      type: "run.created",
      runId: "r-priv",
      campaignId: "c-1",
      mode: "hill_climb",
      config: { ...BASE_CONFIG, live: false },
    });
    await record.dispatch({
      type: "run.status_changed",
      runId: "r-priv",
      status: "paused",
      reason: "check",
      actor: OWNER,
    });
    assert.ok(bus.liveMessages.some((m) => m.subject.startsWith("t.run.r-priv.live.")));
    assert.equal(
      bus.liveMessages.some((m) => m.subject.startsWith("t.live.r-priv.")),
      false,
      "private run must never publish to t.live.>",
    );

    await record.dispatch({
      type: "run.created",
      runId: "r-pub",
      campaignId: "c-1",
      mode: "hill_climb",
      config: { ...BASE_CONFIG, live: true },
    });
    assert.ok(
      bus.liveMessages.some((m) => m.subject.startsWith("t.live.r-pub.")),
      "public live run must publish to t.live.<runId>.*",
    );

    // Machine heartbeat & clock.tick must remain ephemeral (not stored in thermite_events).
    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m-ep",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-ep",
      passed: true,
      proofDigest: "sha256:ok",
    });
    await record.dispatch({
      type: "job.dispatched",
      jobId: "j-to",
      runId: "r-pub",
      machineId: "m-ep",
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: 5_500,
    });
    const seqBeforeEphemeral = (await record.listEvents()).length;

    await record.dispatch({
      type: "machine.heartbeat",
      machineId: "m-ep",
      devices: [{ id: "cpu-0", drained: false, utilizationPct: 42 }],
      activeJobs: ["j-to"],
    });
    assert.equal(record.getState().machines["m-ep"]?.telemetry[0]?.utilizationPct, 42);

    await record.dispatch({ type: "clock.tick", now: 6_000 });
    assert.equal(bus.cancels.length, 1);
    assert.equal(bus.cancels[0]?.jobId, "j-to");
    assert.equal((await record.listEvents()).length, seqBeforeEphemeral);
  } finally {
    await sql.end();
  }
});

test("pluginSchemaName and createPluginSql enforce strict Postgres schema isolation", async () => {
  assert.equal(pluginSchemaName("demo-ext"), "plugin_demo_ext");
  for (const bad of ["", "UPPER", "has_underscore", "../escape", "1leading"]) {
    assert.throws(
      () => pluginSchemaName(bad),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  }

  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const pluginSql = await createPluginSql(sql, "demo");

    await pluginSql.unsafe?.("CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)");
    await pluginSql.begin?.(async (tx) => {
      await tx`INSERT INTO items (id, val) VALUES (${"k1"}, ${"v1"})`;
    });

    const pluginRows = await pluginSql<{ id: string; val: string }>`SELECT id, val FROM items`;
    assert.deepEqual(pluginRows, [{ id: "k1", val: "v1" }]);

    // Unqualified query on public cannot see plugin_demo.items.
    await assert.rejects(() => sql`SELECT * FROM items`);
    // Unqualified query inside pluginSql cannot see public.thermite_events.
    await assert.rejects(() => pluginSql`SELECT * FROM thermite_events`);

    // Rollback inside plugin transaction leaves prior state intact.
    await assert.rejects(
      () =>
        pluginSql.begin?.(async (tx) => {
          await tx`INSERT INTO items (id, val) VALUES (${"k2"}, ${"v2"})`;
          throw new Error("boom");
        }) ?? Promise.resolve(),
    );
    const afterRollback = await pluginSql<{ id: string }>`SELECT id FROM items`;
    assert.deepEqual(afterRollback, [{ id: "k1" }]);

    // Control queries on public remain unaffected after plugin queries.
    const schemaCheck = await sql<{ schemaname: string; tablename: string }>`
      SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'plugin_demo'
    `;
    assert.deepEqual(schemaCheck, [{ schemaname: "plugin_demo", tablename: "items" }]);
  } finally {
    await sql.end();
  }
});

test("CRIT-05: persistPg and record.dispatch fail loud with CONFLICT on PG seq collision without mutating state", async () => {
  const sql = await createTestPgSql();
  let tick = 30_000;
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql, now: () => (tick += 10) });

    await record.dispatch({
      type: "run.created",
      runId: "r-seq",
      campaignId: "c-seq",
      mode: "hill_climb",
      config: BASE_CONFIG,
    });
    assert.equal(record.getState().seq, 1);

    // Inject an out-of-band colliding row at seq = 2 to simulate split-brain writer skew.
    await sql`INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
      VALUES (${2}, ${tick}, ${"run.status_changed"}, ${"r-seq"}, ${null}, ${JSON.stringify({
        type: "run.status_changed",
        runId: "r-seq",
        status: "paused",
        reason: "injected",
        actor: OWNER,
      })}::jsonb)`;

    // Next dispatch computes seq = 2 and MUST fail loud with CONFLICT, rolling back projections & RAM state.
    await assert.rejects(
      () =>
        record.dispatch({
          type: "run.status_changed",
          runId: "r-seq",
          status: "closed",
          reason: "must_fail_conflict",
          actor: OWNER,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
      "must throw CONFLICT on seq collision instead of silently swallowing via DO NOTHING",
    );

    assert.equal(record.getState().seq, 1, "in-memory seq must not advance after conflict");
    assert.equal(
      record.getState().runs["r-seq"]?.status,
      "running",
      "in-memory state must remain untouched after conflict",
    );
  } finally {
    await sql.end();
  }
});

test("CRIT-03: EffectRouter executes re-entrant auditor outside ControlRecord.tail without deadlocking and supports awaitPendingAudit", async () => {
  const sql = await createTestPgSql();
  const rootScope = createTaskScope({ label: "router-test" });
  const runScope = rootScope.fork("run-r-aud");
  try {
    await migrateControlDb(sql);
    let gitSynced = 0;
    let recordRef: Awaited<ReturnType<typeof createControlRecord>> | null = null;

    const router = createEffectRouter({
      clock: createSystemClock(),
      rootScope,
      getRunScope: (rid) => (rid === "r-aud" ? runScope : undefined),
      runAdvisor: async (ef) => {
        if (ef.role === "auditor" && recordRef) {
          // Re-entrant dispatch MUST NOT deadlock ControlRecord.tail!
          await recordRef.dispatch({
            type: "advisor.completed",
            runId: ef.runId,
            role: "auditor",
            targetId: ef.targetId,
            finding: { kind: "defect", severity: "high", summary: "Detected hardcoded score" },
          });
        }
      },
      runGitSync: async () => {
        gitSynced += 1;
      },
    });
    const record = await createControlRecord({
      sql,
      executeEffect: (ef, st) => router.execute(ef, st),
    });
    recordRef = record;

    await record.dispatch({
      type: "run.created",
      runId: "r-aud",
      campaignId: "c-aud",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "push" } },
    });
    await record.dispatch({
      type: "attempt.submitted",
      runId: "r-aud",
      laneId: "lane-1",
      attemptId: "att-1",
      commitRef: "c".repeat(40),
      summary: "candidate",
    });
    await record.dispatch({
      type: "attempt.judged",
      runId: "r-aud",
      attemptId: "att-1",
      verdict: { outcome: "improve", score: 1, metricDelta: 1, summary: "fast" },
      judgePlugin: "statistical-judge",
      judgeVersion: "1.0.0",
    });
    await router.awaitPendingAudit("r-aud", "att-1");
    assert.equal(
      record.getState().attempts["att-1"]?.status,
      "held",
      "awaitPendingAudit must wait until re-entrant auditor.completed holds the attempt",
    );

    // Direct sync_git on rootScope (surviving runScope.close()).
    await runScope.close("completed");
    await router.execute(
      {
        kind: "sync_git",
        runId: "r-aud",
        attemptId: "att-1",
        commitRef: "c".repeat(40),
        policy: { onChampion: "push" },
      },
      record.getState(),
    );
    await router.drain();
    assert.equal(gitSynced, 1, "sync_git on rootScope must execute even after runScope closes");
  } finally {
    await rootScope.close();
    await sql.end();
  }
});

test("createControlRecord after replaying historical no-op events keeps seq at max(seq) and allows subsequent writes", async () => {
  const sql = await createTestPgSql();
  let tick = 50_000;
  try {
    await migrateControlDb(sql);
    const seed: Array<{ seq: number; at: number; event: DomainEvent }> = [
      {
        seq: 1,
        at: 10_000,
        event: {
          type: "machine.enrolled",
          machineId: "m-hist",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
        },
      },
      {
        seq: 2,
        at: 10_010,
        event: {
          type: "machine.wall_checked",
          machineId: "m-hist",
          passed: true,
          proofDigest: "sha256:old",
        },
      },
      {
        seq: 3,
        at: 10_020,
        event: {
          type: "run.created",
          runId: "r-hist",
          campaignId: "c-hist",
          mode: "goal",
          config: { ...BASE_CONFIG, mode: "goal", infraCrashLimit: 1 },
        },
      },
      {
        seq: 4,
        at: 10_030,
        event: {
          type: "job.dispatched",
          jobId: "j-hist",
          runId: "r-hist",
          machineId: "m-hist",
          deviceIds: ["cpu-0"],
          kind: "build",
          deadlineAt: 90_000,
        },
      },
      {
        seq: 5,
        at: 10_040,
        event: {
          type: "job.finished",
          jobId: "j-hist",
          runId: "r-hist",
          machineId: "m-hist",
          outcome: "crash_infra",
        },
      },
      {
        seq: 6,
        at: 10_040,
        event: {
          type: "need.opened",
          needId: "need:r-hist:infra_paused:6",
          runId: "r-hist",
          kind: "infra_paused",
          scope: {},
          summary: "Paused after 1 infra crashes",
        },
      },
      // Replaying seq=7 auto-resolves need:r-hist:infra_paused:6, so historical seq=8 need.resolved is a noop.
      {
        seq: 7,
        at: 10_050,
        event: {
          type: "run.status_changed",
          runId: "r-hist",
          status: "running",
          reason: "resume",
          actor: OWNER,
        },
      },
      {
        seq: 8,
        at: 10_060,
        event: {
          type: "need.resolved",
          needId: "need:r-hist:infra_paused:6",
          runId: "r-hist",
          resolution: "dismiss",
          actor: OWNER,
        },
      },
    ];
    for (const row of seed) {
      const ev = row.event;
      const runId = "runId" in ev ? (ev.runId ?? null) : null;
      const machineId = "machineId" in ev ? (ev.machineId ?? null) : null;
      await sql`
        INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
        VALUES (${row.seq}, ${row.at}, ${ev.type}, ${runId}, ${machineId}, ${JSON.stringify(ev)}::jsonb)
      `;
    }

    const record = await createControlRecord({ sql, now: () => (tick += 100) });
    assert.equal(record.getState().seq, 8, "replayed record seq must equal max persisted seq");

    // Subsequent dispatch (e.g. machines.reverify wall_checked) MUST succeed at seq=9 instead of CONFLICT!
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-hist",
      passed: true,
      proofDigest: "sha256:fresh-nonce-digest",
      detail: "runner active wall selfTest verified",
    });
    assert.equal(record.getState().seq, 9);
    assert.equal(
      record.getState().machines["m-hist"]?.wallProofDigest,
      "sha256:fresh-nonce-digest",
    );
    const events = await record.listEvents(8);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.seq, 9);
    assert.equal(events[0]?.event.type, "machine.wall_checked");
  } finally {
    await sql.end();
  }
});
