import { eventToSubject, publicLiveSubject, runLiveSubject } from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import type * as M from "@thermite/core/machine";
import { createInitialState, reduce, replay } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import type { ControlBus } from "../bus/index.ts";
import { invalidateRunCostCache } from "../telemetry/analytics.ts";

export type ControlStateIndex = Readonly<{
  attemptsByRun: ReadonlyMap<string, readonly M.AttemptState[]>;
  jobsByRun: ReadonlyMap<string, readonly M.JobState[]>;
  activeJobsByMachine: ReadonlyMap<string, readonly M.JobState[]>;
  activeJobsRecordByMachine: ReadonlyMap<string, Readonly<Record<string, M.JobState>>>;
  needsByRun: ReadonlyMap<string, readonly M.NeedState[]>;
  openNeedsByRun: ReadonlyMap<string, readonly M.NeedState[]>;
  ideasByRun: ReadonlyMap<string, readonly M.IdeaState[]>;
  queuedIdeasCountByRun: ReadonlyMap<string, number>;
}>;

const stateIndexCache = new WeakMap<M.ControlState, ControlStateIndex>();

function pushBucket<V>(map: Map<string, V[]>, key: string, item: V): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

/**
 * Computes and memoizes secondary indices per immutable `ControlState` reference so
 * `runs.list`, `runs.get`, `attempts.list`, `needs.list`, and `machines.list` avoid
 * repeated `O(runs × attempts)` / `O(machines × devices × jobs)` full scans.
 */
export function getControlStateIndex(state: M.ControlState): ControlStateIndex {
  const cached = stateIndexCache.get(state);
  if (cached) return cached;

  const attemptsByRun = new Map<string, M.AttemptState[]>();
  for (const a of Object.values(state.attempts)) {
    pushBucket(attemptsByRun, a.runId, a);
  }

  const jobsByRun = new Map<string, M.JobState[]>();
  const activeJobsByMachine = new Map<string, M.JobState[]>();
  const activeJobsRecordByMachine = new Map<string, Record<string, M.JobState>>();
  for (const j of Object.values(state.jobs)) {
    pushBucket(jobsByRun, j.runId, j);
    if (j.status !== "finished") {
      pushBucket(activeJobsByMachine, j.machineId, j);
      let rec = activeJobsRecordByMachine.get(j.machineId);
      if (!rec) {
        rec = {};
        activeJobsRecordByMachine.set(j.machineId, rec);
      }
      rec[j.jobId] = j;
    }
  }

  const needsByRun = new Map<string, M.NeedState[]>();
  const openNeedsByRun = new Map<string, M.NeedState[]>();
  for (const n of Object.values(state.needs)) {
    pushBucket(needsByRun, n.runId, n);
    if (n.status === "open") pushBucket(openNeedsByRun, n.runId, n);
  }

  const ideasByRun = new Map<string, M.IdeaState[]>();
  const queuedIdeasCountByRun = new Map<string, number>();
  for (const idea of Object.values(state.ideas)) {
    pushBucket(ideasByRun, idea.runId, idea);
    if (idea.status === "queued") {
      queuedIdeasCountByRun.set(idea.runId, (queuedIdeasCountByRun.get(idea.runId) ?? 0) + 1);
    }
  }

  const built: ControlStateIndex = {
    attemptsByRun,
    jobsByRun,
    activeJobsByMachine,
    activeJobsRecordByMachine,
    needsByRun,
    openNeedsByRun,
    ideasByRun,
    queuedIdeasCountByRun,
  };
  stateIndexCache.set(state, built);
  return built;
}

export type ControlRecordOptions = Readonly<{
  sql: PluginSql;
  bus?: ControlBus;
  now?: () => number;
  onEffect?: (effect: M.Effect, state: M.ControlState) => void | Promise<void>;
  executeEffect?: (effect: M.Effect, state: M.ControlState) => void | Promise<void>;
}>;
export type ControlRecord = {
  getState(): M.ControlState;
  dispatch(event: M.DomainEvent): Promise<M.ReduceResult>;
  listEvents(sinceSeq?: number): Promise<M.StoredEvent[]>;
  readonly sql: PluginSql;
};

type EventRow = {
  seq: string | number;
  at: string | number;
  payload: string | M.PersistedDomainEvent;
};

const parseRow = (r: EventRow): M.StoredEvent => ({
  seq: Number(r.seq),
  at: Number(r.at),
  event:
    typeof r.payload === "string" ? (JSON.parse(r.payload) as M.PersistedDomainEvent) : r.payload,
});

function sanitizeChannel(scope: string, runId?: string): string {
  const pfx = runId ? `run.${runId}.` : "";
  const raw = pfx && scope.startsWith(pfx) ? scope.slice(pfx.length) : scope;
  return raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "event";
}

export async function persistPg(
  sql: PluginSql,
  events: readonly M.StoredEvent[],
  projections: readonly M.ProjectionOp[],
  ts: number,
): Promise<void> {
  const write = async (tx: PluginSql) => {
    let inserted = 0;
    for (const s of events) {
      const ev = s.event;
      const runId = "runId" in ev ? (ev.runId ?? null) : null;
      const machineId = "machineId" in ev ? (ev.machineId ?? null) : null;
      try {
        const rows = await tx<{ seq: string | number }>`
          INSERT INTO thermite_events (seq, at, type, run_id, machine_id, payload)
          VALUES (${s.seq}, ${s.at}, ${ev.type}, ${runId}, ${machineId}, ${JSON.stringify(ev)}::text::jsonb)
          RETURNING seq`;
        inserted += rows.length;
      } catch (err) {
        const pgCode =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code ?? "")
            : "";
        if (pgCode === "23505" || /duplicate key|unique constraint/i.test(String(err))) {
          throw new ThermiteError(
            "CONFLICT",
            `Event sequence conflict at seq=${s.seq} (${ev.type}); ledger diverged.`,
          );
        }
        throw err;
      }
    }
    if (inserted !== events.length) {
      throw new ThermiteError(
        "CONFLICT",
        `Event ledger write skew: expected ${events.length} inserted rows, got ${inserted}.`,
      );
    }
    for (const p of projections) {
      if (p.op === "delete") {
        await tx`DELETE FROM thermite_projections WHERE table_name = ${p.table} AND id = ${p.id}`;
      } else {
        await tx`INSERT INTO thermite_projections (table_name, id, run_id, data, updated_at)
          VALUES (${p.table}, ${p.id}, ${p.runId ?? null}, ${JSON.stringify(p.data)}::text::jsonb, ${ts})
          ON CONFLICT (table_name, id) DO UPDATE
          SET run_id = EXCLUDED.run_id, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`;
      }
    }
  };
  await (sql.begin ? sql.begin(write) : write(sql));
  for (const s of events) {
    if (s.event.type === "usage.recorded") {
      const rid = "runId" in s.event ? s.event.runId : undefined;
      invalidateRunCostCache(sql, typeof rid === "string" && rid ? rid : undefined);
    }
  }
}

async function forwardBusEffect(bus: ControlBus, ef: M.Effect): Promise<void> {
  if (ef.kind === "publish_nats") {
    const ev =
      ef.payload && typeof ef.payload === "object" && "event" in ef.payload
        ? (ef.payload as M.StoredEvent).event
        : undefined;
    const subj = ef.subject || (ev ? (eventToSubject(ev) ?? ef.subject) : ef.subject);
    await bus.publishEvent(subj, ef.payload, { msgId: ef.msgId, headers: ef.headers });
  } else if (ef.kind === "dispatch_job") {
    await bus.dispatchJob(ef.machineId, ef.job);
  } else if (ef.kind === "cancel_job") {
    await bus.cancelJob(ef.machineId, ef.jobId, ef.reason);
  } else if (ef.kind === "notify_live") {
    const chan = sanitizeChannel(ef.scope, ef.runId);
    await bus.publishLive(runLiveSubject(ef.runId ?? "global", chan), ef.delta);
    if (ef.publishPublic && ef.runId) {
      await bus.publishLive(publicLiveSubject(ef.runId, chan), ef.delta);
    }
  }
}

export async function createControlRecord(opts: ControlRecordOptions): Promise<ControlRecord> {
  const now = opts.now ?? (() => Date.now());
  const rows =
    await opts.sql<EventRow>`SELECT seq, at, payload FROM thermite_events ORDER BY seq ASC`;
  let state = createInitialState();
  state = replay(
    state,
    rows.map((row) => {
      const stored = parseRow(row);
      return { seq: stored.seq, event: stored.event, now: stored.at };
    }),
  );
  let tail: Promise<void> = Promise.resolve();
  const settle = (): void => undefined;

  async function applyOne(event: M.DomainEvent): Promise<M.ReduceResult> {
    const ts = now();
    const res = reduce(state, event, ts);
    for (const ef of res.effects) {
      if (ef.kind === "persist_pg") await persistPg(opts.sql, ef.events, ef.projections, ts);
    }
    state = res.state;
    for (const ef of res.effects) {
      if (opts.executeEffect) {
        await opts.executeEffect(ef, state);
      } else if (ef.kind !== "persist_pg" && opts.bus) {
        await forwardBusEffect(opts.bus, ef);
      }
      if (opts.onEffect) await opts.onEffect(ef, state);
    }
    return res;
  }

  return {
    sql: opts.sql,
    getState: () => state,
    dispatch(event) {
      const pending = tail.then(() => applyOne(event));
      tail = pending.then(settle, settle);
      return pending;
    },
    async listEvents(sinceSeq = 0) {
      const res = await opts.sql<EventRow>`SELECT seq, at, payload FROM thermite_events
        WHERE seq > ${sinceSeq} ORDER BY seq ASC`;
      return res.map(parseRow);
    },
  };
}
