import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { isThermiteError } from "@thermite/core/errors";
import type { DomainEvent, RunConfig } from "@thermite/core/machine";
import {
  createPluginHost,
  type EventReactorHandle,
  EventReactorSkipError,
  normalizeEventReactorSpec,
  type PluginSql,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { bootControlRuntime, createControlServer } from "../src/index.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import {
  createEventReactorHost,
  getReactorCausalMeta,
  type ReactorCausalMeta,
} from "../src/record/event-reactors.ts";
import { CONTROL_TABLES, migrateControlDb } from "../src/record/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const OWNER_ACTOR = {
  principalId: "owner:test",
  principalKind: "owner_session" as const,
};

const BASE_CONFIG: RunConfig = {
  mode: "hill_climb",
  live: false,
  gitPolicy: { onChampion: "none" },
};

const SAMPLE_YAML = [
  "name: reactor-test",
  "mode: hill_climb",
  "repo: https://example.test/reactor.git",
  "device: cpu",
  "editable_paths: [kernel.c]",
  'build: "echo ok"',
  'run: "echo 1.0"',
  "score:",
  "  metric: gflops",
  "  direction: max",
].join("\n");

function ownerAuth() {
  return {
    principalId: "owner:test",
    grant: createGrantFromProfile({
      id: "grant-owner-reactor",
      label: "Owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

function makeManifest(name: string) {
  return {
    name,
    version: "1.0.0",
    description: `Test plugin ${name}`,
    license: "Apache-2.0",
    extensions: {
      "com.usethermite": {
        minThermite: "1.0.0",
      },
    },
  };
}

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createManualClock(startMs = 10_000): Clock & { advance(ms: number): void } {
  let nowMs = startMs;
  const waiters: Array<{
    until: number;
    resolve: (ok: boolean) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  const flush = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w && w.until <= nowMs) {
        waiters.splice(i, 1);
        if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
        w.resolve(true);
      }
    }
  };

  return {
    now: () => nowMs,
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.resolve(false);
      if (ms <= 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const entry = {
          until: nowMs + ms,
          resolve,
          signal,
          onAbort: undefined as (() => void) | undefined,
        };
        if (signal) {
          entry.onAbort = () => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve(false);
          };
          signal.addEventListener("abort", entry.onAbort, { once: true });
        }
        waiters.push(entry);
      });
    },
    advance(ms: number) {
      nowMs += Math.max(0, ms);
      flush();
    },
  };
}

async function seedRun(
  dispatch: (ev: DomainEvent) => Promise<unknown>,
  runId: string,
  campaignId = "camp-1",
  resources?: RunConfig["resources"],
) {
  await dispatch({
    type: "run.created",
    runId,
    campaignId,
    mode: "hill_climb",
    config: { ...BASE_CONFIG, ...(resources ? { resources } : {}) },
    actor: OWNER_ACTOR,
  });
}

describe("Control EventReactorHost (PGlite)", () => {
  test("keeps CONTROL_TABLES at 32 (0 Core SQL migrations) and costs 0 queries when idle", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      assert.equal(CONTROL_TABLES.length, 32);

      let sqlCalls = 0;
      const countingSql: PluginSql = Object.assign(
        <T extends Record<string, unknown> = Record<string, unknown>>(
          strings: TemplateStringsArray,
          ...values: readonly unknown[]
        ) => {
          sqlCalls += 1;
          return sql<T>(strings, ...values);
        },
        {
          begin: sql.begin,
          unsafe: sql.unsafe
            ? <T extends Record<string, unknown> = Record<string, unknown>>(
                q: string,
                params?: readonly unknown[],
              ) => {
                sqlCalls += 1;
                return sql.unsafe ? sql.unsafe<T>(q, params) : Promise.resolve([]);
              }
            : undefined,
        },
      );

      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
      });
      try {
        const host = createEventReactorHost({
          sql: countingSql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });
        assert.equal(host.size(), 0);
        const before = sqlCalls;
        host.notifyPersisted(
          [
            {
              seq: 1,
              at: 1000,
              event: {
                type: "need.opened",
                runId: "r-1",
                needId: "n-1",
                kind: "audit_hold",
                scope: {},
                summary: "hold",
              },
            },
          ],
          1,
        );
        assert.equal(sqlCalls, before);
        await host.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("delivers post-commit without blocking ControlRecord.dispatch", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });
        const gate = deferred<void>();
        const started = deferred<number>();
        const committedCount = { value: 0 };

        const ac = new AbortController();
        reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "slow-consumer",
              events: ["need.opened"],
              handle: async (stored) => {
                const rows = await sql<{ seq: string }>`
                  SELECT seq FROM thermite_events WHERE seq = ${stored.seq}
                `;
                committedCount.value = rows.length;
                started.resolve(stored.seq);
                await gate.promise;
              },
            },
            "demo",
          ),
          ac.signal,
        );

        await seedRun(srv.record.dispatch, "run-nb");
        // dispatch MUST resolve immediately even while the slow reactor is blocked on `gate`
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-nb",
          needId: "need-nb-1",
          kind: "audit_hold",
          scope: {},
          summary: "non-blocking proof",
        });

        const handledSeq = await started.promise;
        assert.ok(handledSeq >= 2);
        assert.equal(committedCount.value, 1, "event must already be committed in thermite_events");
        gate.resolve();
        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("performs paginated gap-free catching_up -> live handoff, initialPosition: latest zero-storm, and catch-up cancelOn", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost: ReturnType<typeof createEventReactorHost> | null = null;
      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost?.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        await seedRun(srv.record.dispatch, "run-cu");
        // Persist 20 need.opened events (> catchUpBatchSize=6) plus 2 resolved needs before restart
        for (let i = 1; i <= 20; i += 1) {
          await srv.record.dispatch({
            type: "need.opened",
            runId: "run-cu",
            needId: `need-${i}`,
            kind: "build_loop",
            scope: {},
            summary: `Need ${i}`,
          });
        }
        // Resolve need-3 and need-15 before reactor boots -> cancelOn must suppress them during catch-up!
        for (const nid of ["need-3", "need-15"]) {
          await srv.record.dispatch({
            type: "need.resolved",
            needId: nid,
            runId: "run-cu",
            resolution: "approve",
            actor: OWNER_ACTOR,
          });
        }
        const bootHeadSeq = srv.record.getState().seq;

        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });

        // 1. initialPosition: "latest" with cursor === null persists bootHeadSeq with 0 historical calls
        let latestCursor: number | null = null;
        const latestHandled: string[] = [];
        const acLatest = new AbortController();
        reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "latest-only",
              events: ["need.opened"],
              cursor: {
                load: async () => latestCursor,
                save: async (seq) => {
                  latestCursor = seq;
                },
                initialPosition: "latest",
              },
              handle: async (s) => {
                if (s.event.type === "need.opened") latestHandled.push(s.event.needId);
              },
            },
            "demo",
          ),
          acLatest.signal,
        );

        await waitFor(() => latestCursor === bootHeadSeq);
        assert.deepEqual(latestHandled, []);

        // 2. Paginated catch-up from saved cursor=0 across 4 batches (catchUpBatchSize=6) + live event mid-catchup
        let catchupCursor: number | null = 0;
        const seen: Array<{ needId: string; delivery: "live" | "catchup"; seq: number }> = [];
        const loadGate = deferred<void>();
        const acCatchup = new AbortController();
        reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "paginated-catchup",
              events: ["need.opened"],
              key: (s) => (s.event.type === "need.opened" ? `need:${s.event.needId}` : ""),
              cancelOn: {
                events: ["need.resolved"],
                keys: (s) => (s.event.type === "need.resolved" ? [`need:${s.event.needId}`] : []),
              },
              concurrency: 2,
              cursor: {
                load: async () => {
                  await loadGate.promise;
                  return catchupCursor;
                },
                save: async (seq) => {
                  catchupCursor = seq;
                },
                catchUpBatchSize: 6,
              },
              handle: async (s, ctx) => {
                if (s.event.type === "need.opened") {
                  seen.push({ needId: s.event.needId, delivery: ctx.delivery, seq: s.seq });
                }
              },
            },
            "demo",
          ),
          acCatchup.signal,
        );

        // Dispatch a live event AND a live cancelOn for historical need-19 WHILE reactor is still catching_up
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-cu",
          needId: "need-live-21",
          kind: "audit_hold",
          scope: {},
          summary: "Live during catch-up",
        });
        const liveOpenedSeq = srv.record.getState().seq;
        await srv.record.dispatch({
          type: "need.resolved",
          needId: "need-19",
          runId: "run-cu",
          resolution: "dismiss",
          actor: OWNER_ACTOR,
        });
        const finalHeadSeq = srv.record.getState().seq;

        loadGate.resolve();

        // Both reactors settle cleanly up to their latest relevant seq (latest-only subscribes only to need.opened)
        await waitFor(() => catchupCursor === finalHeadSeq && latestCursor === liveOpenedSeq);
        assert.deepEqual(latestHandled, ["need-live-21"]);

        // 20 historical - 3 cancelled (need-3, need-15, need-19) + 1 live (need-live-21) = 18 unique needs
        const seenIds = seen.map((x) => x.needId);
        assert.equal(seenIds.length, 18);
        assert.equal(new Set(seenIds).size, 18, "zero duplicates across catchup -> live handoff");
        assert.equal(seenIds.includes("need-3"), false);
        assert.equal(seenIds.includes("need-15"), false);
        assert.equal(seenIds.includes("need-19"), false);
        assert.equal(
          seen.find((x) => x.needId === "need-live-21")?.delivery,
          "live",
          "buffered live event keeps delivery=live",
        );
        assert.equal(
          seen.find((x) => x.needId === "need-1")?.delivery,
          "catchup",
          "replayed event keeps delivery=catchup",
        );

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("spills bounded queue to PG without live-event bypass, clamps watermark <= spilledFromSeq - 1, and recovers in order", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });
        await seedRun(srv.record.dispatch, "run-spill");

        let savedCursor: number | null = srv.record.getState().seq;
        const firstStarted = deferred<void>();
        const releaseFirst = deferred<void>();
        const processed: string[] = [];
        const ac = new AbortController();

        reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "spill-test",
              events: ["need.opened"],
              key: (s) => (s.event.type === "need.opened" ? `need:${s.event.needId}` : ""),
              cancelOn: {
                events: ["need.resolved"],
                keys: (s) => (s.event.type === "need.resolved" ? [`need:${s.event.needId}`] : []),
              },
              concurrency: 1,
              maxQueueSize: 2,
              cursor: {
                load: async () => savedCursor,
                save: async (seq) => {
                  savedCursor = seq;
                },
                catchUpBatchSize: 4,
              },
              handle: async (s) => {
                if (s.event.type !== "need.opened") return;
                if (s.event.needId === "n-1") {
                  firstStarted.resolve();
                  await releaseFirst.promise;
                }
                processed.push(s.event.needId);
              },
            },
            "demo",
          ),
          ac.signal,
        );

        await waitFor(() => reactorHost.getStats("demo:spill-test")?.mode === "live");

        // Dispatch n-1 (becomes in-flight)
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill",
          needId: "n-1",
          kind: "build_loop",
          scope: {},
          summary: "1",
        });
        await firstStarted.promise;

        // Dispatch n-2, n-3 (fills maxQueueSize=2), then n-4, n-5, n-6 (triggers spillover!)
        for (let i = 2; i <= 6; i += 1) {
          await srv.record.dispatch({
            type: "need.opened",
            runId: "run-spill",
            needId: `n-${i}`,
            kind: "build_loop",
            scope: {},
            summary: `${i}`,
          });
        }

        const statsMid = reactorHost.getStats("demo:spill-test");
        assert.ok(statsMid);
        assert.equal(statsMid.queued, 2, "RAM queue never exceeds maxQueueSize=2");
        assert.ok(statsMid.spilledFromSeq !== null, "spillover must be active");
        assert.ok(
          statsMid.watermark <= statsMid.spilledFromSeq - 1,
          "watermark must be strictly clamped <= spilledFromSeq - 1",
        );

        // Live cancelOn during spillover cancels queued n-2 in RAM while keeping n-4..n-6 spilled
        await srv.record.dispatch({
          type: "need.resolved",
          needId: "n-2",
          runId: "run-spill",
          resolution: "dismiss",
          actor: OWNER_ACTOR,
        });

        // Live n-7 arrives while spilled -> MUST NOT bypass spilled n-4..n-6 into queue!
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill",
          needId: "n-7",
          kind: "build_loop",
          scope: {},
          summary: "7",
        });

        releaseFirst.resolve();

        const finalSeq = srv.record.getState().seq;
        await waitFor(() => savedCursor === finalSeq);
        // Exact order preserved (n-2 cancelled in RAM, n-7 did NOT bypass n-4..n-6)
        assert.deepEqual(processed, ["n-1", "n-3", "n-4", "n-5", "n-6", "n-7"]);
        assert.equal(reactorHost.getStats("demo:spill-test")?.spilledFromSeq, null);

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("regression: spillover recovery deduplicating a queued dedupeKey settles prior tracked seq and advances watermark", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });
        await seedRun(srv.record.dispatch, "run-spill-dedupe");

        let savedCursor: number | null = srv.record.getState().seq;
        const n1Started = deferred<void>();
        const releaseN1 = deferred<void>();
        const n2Started = deferred<void>();
        const releaseN2 = deferred<void>();
        const processed: string[] = [];
        const ac = new AbortController();

        reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "spill-dedupe",
              events: ["need.opened"],
              key: (s) => {
                if (s.event.type !== "need.opened") return "";
                return s.event.needId.startsWith("dup-") ? "shared-key" : s.event.needId;
              },
              concurrency: 1,
              maxQueueSize: 2,
              cursor: {
                load: async () => savedCursor,
                save: async (seq) => {
                  savedCursor = seq;
                },
                catchUpBatchSize: 4,
              },
              handle: async (s) => {
                if (s.event.type !== "need.opened") return;
                if (s.event.needId === "n-1") {
                  n1Started.resolve();
                  await releaseN1.promise;
                } else if (s.event.needId === "n-2") {
                  n2Started.resolve();
                  await releaseN2.promise;
                }
                processed.push(s.event.needId);
              },
            },
            "demo",
          ),
          ac.signal,
        );

        await waitFor(() => reactorHost.getStats("demo:spill-dedupe")?.mode === "live");

        // n-1 goes in-flight
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill-dedupe",
          needId: "n-1",
          kind: "build_loop",
          scope: {},
          summary: "1",
        });
        await n1Started.promise;

        // Fill maxQueueSize=2 with [n-2, dup-a]
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill-dedupe",
          needId: "n-2",
          kind: "build_loop",
          scope: {},
          summary: "2",
        });
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill-dedupe",
          needId: "dup-a",
          kind: "build_loop",
          scope: {},
          summary: "dup a",
        });

        // Spilled events: dup-b shares dedupeKey "shared-key" with queued dup-a, followed by n-after
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill-dedupe",
          needId: "dup-b",
          kind: "build_loop",
          scope: {},
          summary: "dup b",
        });
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-spill-dedupe",
          needId: "n-after",
          kind: "build_loop",
          scope: {},
          summary: "after",
        });

        const statsSpilled = reactorHost.getStats("demo:spill-dedupe");
        assert.ok(statsSpilled?.spilledFromSeq !== null, "expected spillover before release");

        // Release n-1 -> n-2 starts in-flight while dup-a stays queued, so spillover recovery
        // reads dup-b and deduplicates queued dup-a in-place!
        releaseN1.resolve();
        await n2Started.promise;
        await waitFor(() => reactorHost.getStats("demo:spill-dedupe")?.spilledFromSeq === null);

        releaseN2.resolve();
        const finalSeq = srv.record.getState().seq;
        await waitFor(() => savedCursor === finalSeq);

        assert.deepEqual(processed, ["n-1", "n-2", "dup-b", "n-after"]);
        assert.equal(reactorHost.getStats("demo:spill-dedupe")?.watermark, finalSeq);
        assert.equal(reactorHost.getStats("demo:spill-dedupe")?.spilledFromSeq, null);

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("supports multi-key cancelOn (need.resolved + terminal run.status_changed) and imperative handle.cancelByKey", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });
        await seedRun(srv.record.dispatch, "run-A");
        await seedRun(srv.record.dispatch, "run-B");

        const abortedIds: string[] = [];
        const completedIds: string[] = [];
        const started = new Map<string, ReturnType<typeof deferred<void>>>();
        const gates = new Map<string, ReturnType<typeof deferred<void>>>();
        for (const id of ["n-resolve", "n-runclose-1", "n-runclose-2", "n-imp", "n-other-run"]) {
          started.set(id, deferred<void>());
          gates.set(id, deferred<void>());
        }

        const ac = new AbortController();
        const handle: EventReactorHandle = reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "cancel-multi",
              events: ["need.opened"],
              key: (s) => (s.event.type === "need.opened" ? `need:${s.event.needId}` : ""),
              cancelKeys: (s) =>
                s.event.type === "need.opened"
                  ? [`need:${s.event.needId}`, `run:${s.event.runId}`]
                  : [],
              cancelOn: {
                events: ["need.resolved", "run.status_changed"],
                keys: (s) => {
                  if (s.event.type === "need.resolved") return [`need:${s.event.needId}`];
                  if (
                    s.event.type === "run.status_changed" &&
                    (s.event.status === "closed" || s.event.status === "completed")
                  ) {
                    return [`run:${s.event.runId}`];
                  }
                  return [];
                },
              },
              concurrency: 2,
              maxRetries: 2,
              handle: async (s, ctx) => {
                if (s.event.type !== "need.opened") return;
                const nid = s.event.needId;
                started.get(nid)?.resolve();
                await new Promise<void>((resolve, reject) => {
                  const onAbort = () => {
                    abortedIds.push(nid);
                    reject(new Error("aborted"));
                  };
                  if (ctx.signal.aborted) {
                    onAbort();
                    return;
                  }
                  ctx.signal.addEventListener("abort", onAbort, { once: true });
                  void gates.get(nid)?.promise.then(() => {
                    ctx.signal.removeEventListener("abort", onAbort);
                    resolve();
                  });
                });
                completedIds.push(nid);
              },
            },
            "demo",
          ),
          ac.signal,
        );

        // 1. need.resolved cancels in-flight need
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-A",
          needId: "n-resolve",
          kind: "audit_hold",
          scope: {},
          summary: "to resolve",
        });
        await started.get("n-resolve")?.promise;
        await srv.record.dispatch({
          type: "need.resolved",
          needId: "n-resolve",
          runId: "run-A",
          resolution: "approve",
          actor: OWNER_ACTOR,
        });
        await waitFor(() => abortedIds.includes("n-resolve"));

        // 2. Terminal run.status_changed cancels BOTH in-flight & queued items for run-A, preserving run-B
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-A",
          needId: "n-runclose-1",
          kind: "build_loop",
          scope: {},
          summary: "A1",
        });
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-B",
          needId: "n-other-run",
          kind: "build_loop",
          scope: {},
          summary: "B1",
        });
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-A",
          needId: "n-runclose-2",
          kind: "build_loop",
          scope: {},
          summary: "A2 queued",
        });
        await started.get("n-runclose-1")?.promise;
        await started.get("n-other-run")?.promise;

        await srv.record.dispatch({
          type: "run.status_changed",
          runId: "run-A",
          status: "closed",
          reason: "owner_closed",
          actor: OWNER_ACTOR,
        });
        await waitFor(() => abortedIds.includes("n-runclose-1"));
        assert.equal(abortedIds.includes("n-other-run"), false, "run-B must not be cancelled");

        // Release run-B cleanly
        gates.get("n-other-run")?.resolve();
        await waitFor(() => completedIds.includes("n-other-run"));
        assert.equal(
          completedIds.includes("n-runclose-2"),
          false,
          "queued n-runclose-2 must have been purged",
        );

        // 3. Imperative handle.cancelByKey awaits abort settlement before resolving
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-B",
          needId: "n-imp",
          kind: "audit_hold",
          scope: {},
          summary: "imperative cancel",
        });
        await started.get("n-imp")?.promise;
        await handle.cancelByKey("need:n-imp");
        assert.equal(abortedIds.includes("n-imp"), true);

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("handles EventReactorSkipError without retries, exponential retry backoff, circuit breaker cooldown & resetCircuit()", async () => {
    const sql = await createTestPgSql();
    try {
      const clock = createManualClock(50_000);
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const srv = await createControlServer({
        sql,
        port: 0,
        now: () => clock.now(),
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
          clock,
        });
        await seedRun(srv.record.dispatch, "run-cb");

        let savedCursor: number | null = srv.record.getState().seq;
        const attemptsByNeed = new Map<string, number[]>();
        const ac = new AbortController();

        const handle = reactorHost.register(
          "demo",
          normalizeEventReactorSpec(
            {
              id: "retry-cb",
              events: ["need.opened"],
              concurrency: 1,
              maxRetries: 2,
              retryBaseMs: 100,
              failureThreshold: 3,
              cooldownMs: 10_000,
              cursor: {
                load: async () => savedCursor,
                save: async (seq) => {
                  savedCursor = seq;
                },
              },
              handle: async (s, ctx) => {
                if (s.event.type !== "need.opened") return;
                const nid = s.event.needId;
                const list = attemptsByNeed.get(nid) ?? [];
                list.push(ctx.attempt);
                attemptsByNeed.set(nid, list);
                if (nid === "n-skip") throw new EventReactorSkipError("no_provider");
                if (nid === "n-fail") throw new Error("provider 429");
              },
            },
            "demo",
          ),
          ac.signal,
        );

        await waitFor(() => reactorHost.getStats("demo:retry-cb")?.mode === "live");

        // 1. EventReactorSkipError settles immediately with 0 retries & 0 circuit failures
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-cb",
          needId: "n-skip",
          kind: "audit_hold",
          scope: {},
          summary: "skip me",
        });
        const skipSeq = srv.record.getState().seq;
        await waitFor(() => savedCursor === skipSeq);
        assert.deepEqual(attemptsByNeed.get("n-skip"), [1]);

        // 2. Failing need retries 3 total attempts (100ms, 200ms) -> dead-letters & trips circuit (3 failures)
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-cb",
          needId: "n-fail",
          kind: "audit_hold",
          scope: {},
          summary: "fail 3 times",
        });
        await waitFor(() => (attemptsByNeed.get("n-fail")?.length ?? 0) === 1);
        clock.advance(100);
        await waitFor(() => (attemptsByNeed.get("n-fail")?.length ?? 0) === 2);
        clock.advance(200);
        await waitFor(() => (attemptsByNeed.get("n-fail")?.length ?? 0) === 3);
        const failSeq = srv.record.getState().seq;
        await waitFor(() => savedCursor === failSeq);
        assert.deepEqual(attemptsByNeed.get("n-fail"), [1, 2, 3]);

        // 3. Circuit is now open for 10_000ms: new need stays queued until resetCircuit()
        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-cb",
          needId: "n-after-trip",
          kind: "audit_hold",
          scope: {},
          summary: "held by open circuit",
        });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(attemptsByNeed.has("n-after-trip"), false, "open circuit must pause pumping");

        // Calling resetCircuit() resumes immediately without waiting 10_000ms
        handle.resetCircuit();
        const afterSeq = srv.record.getState().seq;
        await waitFor(() => savedCursor === afterSeq);
        assert.deepEqual(attemptsByNeed.get("n-after-trip"), [1]);

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("enforces non-leaking two-layer causal loop guard (originReactor self-suppression, MAX_REACTION_DEPTH=2, reactorAls.exit)", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const alsInsideExecuteEffect: Array<ReactorCausalMeta | undefined> = [];
      const alsInsideSpawnedTask: Array<ReactorCausalMeta | undefined> = [];
      const warnings: string[] = [];

      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            // Proves reactorAls.exit(...) stripped ALS before executeEffect & any spawned task!
            alsInsideExecuteEffect.push(getReactorCausalMeta());
            queueMicrotask(() => {
              alsInsideSpawnedTask.push(getReactorCausalMeta());
            });
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
          log: (m) => warnings.push(m),
        });
        await seedRun(srv.record.dispatch, "run-loop");

        const seenA: string[] = [];
        const seenB: string[] = [];
        const seenC: string[] = [];
        const ac = new AbortController();

        // Reactor A (depth 1): reacts to need.opened("start"), dispatches need.opened("from-a")
        // Self-delivery to A must be suppressed; B (depth 2) must run!
        reactorHost.register(
          "loop",
          normalizeEventReactorSpec(
            {
              id: "reactor-a",
              events: ["need.opened"],
              handle: async (s) => {
                if (s.event.type !== "need.opened") return;
                seenA.push(s.event.needId);
                if (s.event.needId === "start") {
                  await srv.record.dispatch({
                    type: "need.opened",
                    runId: "run-loop",
                    needId: "from-a",
                    kind: "custom",
                    scope: {},
                    summary: "emitted by A",
                  });
                }
              },
            },
            "loop",
          ),
          ac.signal,
        );

        // Reactor B (depth 2): reacts to "from-a", dispatches need.opened("from-b")
        reactorHost.register(
          "loop",
          normalizeEventReactorSpec(
            {
              id: "reactor-b",
              events: ["need.opened"],
              filter: (s) => s.event.type === "need.opened" && s.event.needId === "from-a",
              handle: async (s) => {
                if (s.event.type !== "need.opened") return;
                seenB.push(s.event.needId);
                await srv.record.dispatch({
                  type: "need.opened",
                  runId: "run-loop",
                  needId: "from-b",
                  kind: "custom",
                  scope: {},
                  summary: "emitted by B (depth 2)",
                });
              },
            },
            "loop",
          ),
          ac.signal,
        );

        // Reactor C (would be depth 3 > MAX_REACTION_DEPTH=2): MUST be dropped with warning!
        reactorHost.register(
          "loop",
          normalizeEventReactorSpec(
            {
              id: "reactor-c",
              events: ["need.opened"],
              filter: (s) => s.event.type === "need.opened" && s.event.needId === "from-b",
              handle: async (s) => {
                if (s.event.type === "need.opened") seenC.push(s.event.needId);
              },
            },
            "loop",
          ),
          ac.signal,
        );

        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-loop",
          needId: "start",
          kind: "custom",
          scope: {},
          summary: "initial trigger",
        });

        await waitFor(
          () => seenB.includes("from-a") && warnings.some((w) => w.includes("MAX_REACTION_DEPTH")),
        );
        await new Promise((r) => setTimeout(r, 30));

        assert.deepEqual(
          seenA,
          ["start"],
          "Reactor A must suppress self-delivery of from-a (and drop depth-3 from-b)",
        );
        assert.deepEqual(seenB, ["from-a"], "Reactor B runs at depth 2");
        assert.deepEqual(seenC, [], "Reactor C must be dropped past MAX_REACTION_DEPTH=2");
        assert.ok(
          warnings.some((w) => w.includes("MAX_REACTION_DEPTH=2")),
          "expected structured depth warning",
        );

        // Every executeEffect & microtask spawned inside it saw clean undefined ALS store!
        assert.ok(alsInsideExecuteEffect.length >= 3);
        assert.ok(alsInsideExecuteEffect.every((m) => m === undefined));
        assert.ok(alsInsideSpawnedTask.length >= 3);
        assert.ok(alsInsideSpawnedTask.every((m) => m === undefined));

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("ctx.callReadAction enforces CoreReadActionName, runId-scoped machines.{list,get}, thermite_audit, and internal-principal 403", async () => {
    const sql = await createTestPgSql();
    try {
      let reactorHost!: ReturnType<typeof createEventReactorHost>;
      const srv = await createControlServer({
        sql,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: (ef, st, causalMeta) => {
          if (ef.kind === "persist_pg") {
            reactorHost.notifyPersisted(ef.events, st.seq, causalMeta);
          }
        },
      });
      try {
        reactorHost = createEventReactorHost({
          sql,
          getState: () => srv.record.getState(),
          getDoor: () => srv.door,
        });
        const auth = ownerAuth();

        // Enroll 3 machines: m1 allocated to run-A, m2 allocated to run-B, m3 unallocated
        const enrollMachine = async (name: string) => {
          const tok = await srv.door.execute("machines.token_create", { label: name }, auth);
          const key = createUser();
          const res = await srv.door.execute(
            "machines.enroll",
            {
              token: tok.token,
              name,
              publicKey: key.getPublicKey(),
              wallPlugin: "wall-tools",
              wallVersion: "1.0.0",
              devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
            },
            auth,
          );
          return res.machineId;
        };
        const m1 = await enrollMachine("node-a");
        const m2 = await enrollMachine("node-b");
        const m3 = await enrollMachine("node-idle");

        const camp = await srv.door.execute(
          "campaigns.create",
          { name: "scoped-camp", yaml: SAMPLE_YAML },
          auth,
        );
        await seedRun(srv.record.dispatch, "run-A", camp.campaignId, { machineId: m1 });
        await seedRun(srv.record.dispatch, "run-B", camp.campaignId, { machineId: m2 });

        // Unscoped owner still sees all 3 machines
        const ownerList = await srv.door.execute("machines.list", {}, auth);
        assert.equal(ownerList.machines.length, 3);

        // Internal run_worker & run_advisor remain structurally denied 403 on machines.{list,get}
        for (const callerKind of ["run_worker", "run_advisor"] as const) {
          await assert.rejects(
            () => srv.door.execute("machines.list", {}, { ...auth, callerKind }),
            (e) => isThermiteError(e) && e.code === "FORBIDDEN",
          );
          await assert.rejects(
            () => srv.door.execute("machines.get", { machineId: m1 }, { ...auth, callerKind }),
            (e) => isThermiteError(e) && e.code === "FORBIDDEN",
          );
        }

        const results = deferred<{
          runAId: string;
          machineIds: string[];
          machine1Id: string;
          machine2ErrCode: string;
          runBErrCode: string;
          writeErrCode: string;
          tokensListErrCode: string;
          settingsErrCode: string;
        }>();

        const ac = new AbortController();
        reactorHost.register(
          "auditor",
          normalizeEventReactorSpec(
            {
              id: "scope-check",
              events: ["need.opened"],
              handle: async (_stored, ctx) => {
                const runA = await ctx.callReadAction("runs.get", { runId: "run-A" });
                const mList = await ctx.callReadAction("machines.list", {});
                const mOne = await ctx.callReadAction("machines.get", { machineId: m1 });

                const catchCode = async (p: Promise<unknown>): Promise<string> => {
                  try {
                    await p;
                    return "OK";
                  } catch (e) {
                    return isThermiteError(e) ? e.code : String(e);
                  }
                };

                const machine2ErrCode = await catchCode(
                  ctx.callReadAction("machines.get", { machineId: m2 }),
                );
                const runBErrCode = await catchCode(
                  ctx.callReadAction("runs.get", { runId: "run-B" }),
                );
                const writeErrCode = await catchCode(
                  ctx.callReadAction("runs.close" as never, { runId: "run-A" } as never),
                );
                const tokensListErrCode = await catchCode(
                  ctx.callReadAction("tokens.list" as never, {} as never),
                );
                const settingsErrCode = await catchCode(
                  ctx.callReadAction("settings.get" as never, {} as never),
                );

                results.resolve({
                  runAId: runA.runId,
                  machineIds: mList.machines.map((m) => m.machineId),
                  machine1Id: mOne.machineId,
                  machine2ErrCode,
                  runBErrCode,
                  writeErrCode,
                  tokensListErrCode,
                  settingsErrCode,
                });
              },
            },
            "auditor",
          ),
          ac.signal,
        );

        await srv.record.dispatch({
          type: "need.opened",
          runId: "run-A",
          needId: "need-scope-1",
          kind: "infra_paused",
          scope: {},
          summary: "infra check",
        });

        const out = await results.promise;
        assert.equal(out.runAId, "run-A");
        assert.deepEqual(
          out.machineIds,
          [m1],
          "machines.list must only include machines for run-A",
        );
        assert.equal(out.machine1Id, m1);
        assert.equal(out.machine2ErrCode, "FORBIDDEN", "out-of-scope machine m2 must fail 403");
        assert.equal(out.runBErrCode, "FORBIDDEN", "cross-run read run-B must fail 403");
        assert.equal(out.writeErrCode, "FORBIDDEN", "write action runs.close must fail 403");
        assert.equal(out.tokensListErrCode, "FORBIDDEN", "tokens.list must fail 403");
        assert.equal(out.settingsErrCode, "FORBIDDEN", "settings.get must fail 403");
        assert.equal(out.machineIds.includes(m3), false);

        // Verify thermite_audit rows recorded reactor principal and grant
        const auditRows = await sql<{ principal_id: string; grant_id: string; action: string }>`
          SELECT principal_id, grant_id, action
          FROM thermite_audit
          WHERE principal_id = 'reactor:auditor'
          ORDER BY action ASC
        `;
        assert.deepEqual(
          auditRows.map((r) => ({ p: r.principal_id, g: r.grant_id, a: r.action })),
          [
            { p: "reactor:auditor", g: "reactor:auditor:scope-check", a: "machines.get" },
            { p: "reactor:auditor", g: "reactor:auditor:scope-check", a: "machines.list" },
            { p: "reactor:auditor", g: "reactor:auditor:scope-check", a: "runs.get" },
          ],
        );

        await reactorHost.drain();
      } finally {
        await srv.close();
      }
    } finally {
      await sql.end();
    }
  });

  test("regression: server.ts emits machine.version_updated once when executeEffect is wired (Bug #2)", async () => {
    const sql = await createTestPgSql();
    const bus = createTestBus();
    try {
      const versionEvents: Array<{ machineId: string; runnerVersion: string }> = [];
      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
      });
      await pluginHost.load({
        manifest: makeManifest("ver-watch"),
        setup(t) {
          t.onEvent("machine.version_updated", (ev) => {
            versionEvents.push({ machineId: ev.machineId, runnerVersion: ev.runnerVersion });
          });
        },
      });

      const srv = await createControlServer({
        sql,
        bus,
        pluginHost,
        port: 0,
        gitPreflightCache: createMockGitPreflightCache(),
        executeEffect: async (ef) => {
          if (ef.kind === "persist_pg") {
            for (const s of ef.events) await pluginHost.emitEvent(s.event);
          }
        },
      });
      try {
        const auth = ownerAuth();
        const tok = await srv.door.execute("machines.token_create", { label: "ver-node" }, auth);
        const key = createUser();
        const enrolled = await srv.door.execute(
          "machines.enroll",
          {
            token: tok.token,
            name: "ver-node",
            publicKey: key.getPublicKey(),
            wallPlugin: "wall-tools",
            wallVersion: "1.0.0",
            runnerVersion: "1.0.0-alpha.2",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
          },
          auth,
        );

        const runnerPort = bus.createRunnerPort(enrolled.machineId);
        await runnerPort.publishHeartbeat({
          devices: [],
          activeJobs: [],
          runnerVersion: "1.0.0-alpha.3",
        });
        await runnerPort.close();

        await waitFor(() => versionEvents.length >= 1);
        await new Promise((r) => setTimeout(r, 30));
        assert.deepEqual(versionEvents, [
          { machineId: enrolled.machineId, runnerVersion: "1.0.0-alpha.3" },
        ]);
      } finally {
        await srv.close();
      }
    } finally {
      await bus.close();
      await sql.end();
    }
  });

  test("regression & lifecycle on bootControlRuntime: need.resolved delivery across early-continue branches (Bug #1), unload pre-cleanup drain & shutdown drain", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-reactor-rt-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const prevDisableThermy = process.env.THERMITE_DISABLE_THERMY;
    process.env.THERMITE_DISABLE_THERMY = "1";
    try {
      const rt = await bootControlRuntime({
        sql,
        bus,
        dataDir: join(dir, "data"),
        port: 0,
        host: "127.0.0.1",
        natsUrl: "nats://127.0.0.1:4222",
        autoResumeRuns: false,
        bootGraceMs: 0,
        clockTickMs: 60_000,
      });

      const onEventResolved: string[] = [];
      const reactorResolved: string[] = [];
      const unloadOrder: string[] = [];
      const shutdownOrder: string[] = [];
      let unloadCursor: number | null = 0;

      const unloadStarted = deferred<void>();
      const shutdownStarted = deferred<void>();

      try {
        // Plugin 1: verifies Bug #1 (need.resolved reaches BOTH onEvent & registerEventReactor
        // even on infra_paused auto-reverify & missing-run early-continue branches)
        await rt.pluginHost.load({
          manifest: makeManifest("resolved-watch"),
          setup(t) {
            t.onEvent("need.resolved", (ev) => {
              onEventResolved.push(ev.needId);
            });
            t.registerEventReactor({
              id: "need-resolved-watch",
              events: ["need.resolved"],
              handle: async (s) => {
                if (s.event.type === "need.resolved") reactorResolved.push(s.event.needId);
              },
            });
          },
        });

        // Plugin 2: verifies PluginHost.unload drains active reactor BEFORE rec.cleanup & keeps cursor uncommitted
        await rt.pluginHost.load({
          manifest: makeManifest("unload-drain"),
          setup(t) {
            t.registerEventReactor({
              id: "slow-unload",
              events: ["need.opened"],
              filter: (s) => s.event.type === "need.opened" && s.event.needId === "need-unload-1",
              cursor: {
                load: async () => unloadCursor,
                save: async (seq) => {
                  unloadCursor = seq;
                },
                initialPosition: "beginning",
              },
              handle: async (_s, ctx) => {
                unloadStarted.resolve();
                await new Promise<void>((_resolve, reject) => {
                  ctx.signal.addEventListener(
                    "abort",
                    () => {
                      unloadOrder.push("reactor-aborted-and-finished");
                      reject(new Error("aborted on unload"));
                    },
                    { once: true },
                  );
                });
              },
            });
            return async () => {
              unloadOrder.push("plugin-cleanup");
            };
          },
        });

        // Plugin 3: verifies Control shutdown drains active reactor BEFORE unloadAllPlugins & sql.end
        await rt.pluginHost.load({
          manifest: makeManifest("shutdown-drain"),
          setup(t) {
            t.registerEventReactor({
              id: "slow-shutdown",
              events: ["need.opened"],
              filter: (s) => s.event.type === "need.opened" && s.event.needId === "need-shutdown-1",
              handle: async (_s, ctx) => {
                shutdownStarted.resolve();
                await new Promise<void>((_resolve, reject) => {
                  ctx.signal.addEventListener(
                    "abort",
                    () => {
                      shutdownOrder.push("shutdown-reactor-drained");
                      reject(new Error("aborted on shutdown"));
                    },
                    { once: true },
                  );
                });
              },
            });
            return async () => {
              shutdownOrder.push("shutdown-plugin-cleanup");
            };
          },
        });

        const auth = ownerAuth();
        // Enroll a degraded machine so resolving infra_paused hits runtime.ts:9877 early `continue`!
        const tok = await rt.server.door.execute("machines.token_create", { label: "deg-m" }, auth);
        const key = createUser();
        const m = await rt.server.door.execute(
          "machines.enroll",
          {
            token: tok.token,
            name: "deg-m",
            publicKey: key.getPublicKey(),
            wallPlugin: "wall-tools",
            wallVersion: "1.0.0",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
          },
          auth,
        );
        await rt.server.record.dispatch({
          type: "machine.wall_checked",
          machineId: m.machineId,
          passed: false,
          proofDigest: "sha256:bad",
          detail: "degraded for test",
        });

        await seedRun(rt.server.record.dispatch, "run-infra", "camp-infra", {
          machineId: m.machineId,
        });
        await rt.server.record.dispatch({
          type: "need.opened",
          runId: "run-infra",
          needId: "need-infra-1",
          kind: "infra_paused",
          scope: {},
          summary: "degraded node",
        });
        // Resolve infra_paused while run is running & sole machine is degraded -> hits runtime.ts:9877 continue!
        await rt.server.record.dispatch({
          type: "need.resolved",
          needId: "need-infra-1",
          runId: "run-infra",
          resolution: "resume",
          actor: OWNER_ACTOR,
        });
        // Also resolve a need without ev.runId on the event payload
        await rt.server.record.dispatch({
          type: "need.opened",
          runId: "run-infra",
          needId: "need-no-ev-runid",
          kind: "custom",
          scope: {},
          summary: "custom need",
        });
        await rt.server.record.dispatch({
          type: "need.resolved",
          needId: "need-no-ev-runid",
          resolution: "dismiss",
          actor: OWNER_ACTOR,
        });

        await waitFor(
          () =>
            onEventResolved.includes("need-infra-1") &&
            onEventResolved.includes("need-no-ev-runid") &&
            reactorResolved.includes("need-infra-1") &&
            reactorResolved.includes("need-no-ev-runid"),
        );

        // Trigger unload-drain reactor & verify unload drains BEFORE cleanup without advancing cursor past aborted seq
        const beforeUnloadSeq = rt.server.record.getState().seq;
        await rt.server.record.dispatch({
          type: "need.opened",
          runId: "run-infra",
          needId: "need-unload-1",
          kind: "custom",
          scope: {},
          summary: "block until unload",
        });
        const unloadEventSeq = rt.server.record.getState().seq;
        assert.ok(unloadEventSeq > beforeUnloadSeq);
        await unloadStarted.promise;

        await rt.pluginHost.unload("unload-drain");
        assert.deepEqual(unloadOrder, ["reactor-aborted-and-finished", "plugin-cleanup"]);
        assert.ok(
          (unloadCursor ?? 0) < unloadEventSeq,
          "aborted-on-unload event must NOT advance cursor past its seq",
        );

        // Simulate a DB that previously had Thermy installed before restarting with --no-thermy:
        // plugins.set_enabled("thermy", true) must reject with 409 CONFLICT and keep enabled=FALSE.
        await sql`
          INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
          VALUES ('thermy', '1.0.0', 'Thermy', 'bundled:thermy', '{}'::jsonb, FALSE)
          ON CONFLICT (name) DO UPDATE SET enabled = FALSE
        `;
        await assert.rejects(
          () =>
            rt.server.door.execute(
              "plugins.set_enabled",
              { name: "thermy", enabled: true },
              {
                principalId: "owner",
                grant: createGrantFromProfile({
                  id: "g-owner",
                  label: "Owner",
                  profile: "owner",
                  grantedBy: "owner",
                }),
                nowMs: Date.now(),
              },
            ),
          (err: unknown) => isThermiteError(err) && err.code === "CONFLICT" && err.status === 409,
        );
        const [thermyRow] = await sql<{ enabled: boolean }>`
          SELECT enabled FROM thermite_plugins WHERE name = 'thermy'
        `;
        assert.equal(thermyRow?.enabled, false);

        // Trigger shutdown-drain reactor & verify rt.close() drains BEFORE plugin cleanup
        await rt.server.record.dispatch({
          type: "need.opened",
          runId: "run-infra",
          needId: "need-shutdown-1",
          kind: "custom",
          scope: {},
          summary: "block until shutdown",
        });
        await shutdownStarted.promise;
      } finally {
        await rt.close();
      }
      assert.deepEqual(shutdownOrder, ["shutdown-reactor-drained", "shutdown-plugin-cleanup"]);
    } finally {
      if (prevDisableThermy === undefined) delete process.env.THERMITE_DISABLE_THERMY;
      else process.env.THERMITE_DISABLE_THERMY = prevDisableThermy;
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
