import { eventToSubject, publicLiveSubject, runLiveSubject } from "@thermite/core/bus";
import type * as M from "@thermite/core/machine";
import type { ControlBus } from "../bus/index.ts";
import type { Clock, TaskScope } from "../lib/task-scope.ts";

function assertNever(x: never): never {
  throw new Error(`Unhandled Effect kind: ${JSON.stringify(x)}`);
}

function sanitizeChannel(scope: string, runId?: string): string {
  const pfx = runId ? `run.${runId}.` : "";
  const raw = pfx && scope.startsWith(pfx) ? scope.slice(pfx.length) : scope;
  return raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "event";
}

export type RouterAdvisorEffect = Extract<M.Effect, { kind: "trigger_advisor" }>;
export type GitSyncEffect = Extract<M.Effect, { kind: "sync_git" }>;
export type NotifyLiveEffect = Extract<M.Effect, { kind: "notify_live" }>;

const HIDDEN_KEYS = new Set([
  "hiddenRepo",
  "hiddenMounts",
  "hiddenCases",
  "hiddenGoals",
  "hiddenChecks",
  "hiddenEvidence",
  "hiddenSummary",
  "hiddenDetails",
  "hiddenGoalIds",
]);

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Redacts hidden judge metadata, hidden goal commands/details, and hidden step diagnostics
 * from deltas published on unauthenticated `t.live.<runId>.*` public streams (REQ-095).
 */
export function redactHiddenLiveDelta(
  delta: unknown,
  hiddenGoalIds?: ReadonlySet<string>,
): unknown {
  if (!isPlainObj(delta)) return delta;
  const hiddenSet = new Set<string>(hiddenGoalIds ?? []);
  const collectHiddenIds = (obj: Record<string, unknown>) => {
    const rawIds = obj.hiddenGoalIds;
    if (Array.isArray(rawIds)) {
      for (const id of rawIds) if (typeof id === "string" && id) hiddenSet.add(id);
    }
    const verdict = isPlainObj(obj.verdict) ? obj.verdict : undefined;
    const details = verdict && isPlainObj(verdict.details) ? verdict.details : undefined;
    if (details && Array.isArray(details.hiddenGoalIds)) {
      for (const id of details.hiddenGoalIds) if (typeof id === "string" && id) hiddenSet.add(id);
    }
  };
  collectHiddenIds(delta);

  const scrub = (val: unknown, depth: number): unknown => {
    if (depth > 8 || val === null || val === undefined || typeof val !== "object") return val;
    if (Array.isArray(val)) {
      return val
        .filter((item) => {
          if (!isPlainObj(item)) return true;
          if (item.hidden === true) return false;
          const gid =
            typeof item.goalId === "string"
              ? item.goalId
              : typeof item.id === "string"
                ? item.id
                : "";
          if (gid && hiddenSet.has(gid)) return false;
          return true;
        })
        .map((item) => scrub(item, depth + 1));
    }
    const src = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (HIDDEN_KEYS.has(k)) continue;
      if (k === "goalChecks" && Array.isArray(v)) {
        out[k] = v
          .filter((c) => {
            if (!isPlainObj(c)) return true;
            if (c.hidden === true) return false;
            return !(typeof c.goalId === "string" && hiddenSet.has(c.goalId));
          })
          .map((c) => scrub(c, depth + 1));
        continue;
      }
      if (k === "stepResults" && Array.isArray(v)) {
        out[k] = v
          .filter((sr) => {
            if (!isPlainObj(sr)) return true;
            if (sr.hidden === true) return false;
            return !(typeof sr.id === "string" && hiddenSet.has(sr.id));
          })
          .map((sr) => scrub(sr, depth + 1));
        continue;
      }
      if (k === "goalId" && typeof v === "string" && hiddenSet.has(v)) {
        out[k] = "[hidden]";
        continue;
      }
      out[k] = scrub(v, depth + 1);
    }
    return out;
  };
  return scrub(delta, 0);
}

export interface EffectRouterDeps {
  readonly bus?: ControlBus;
  readonly clock: Clock;
  readonly rootScope: TaskScope;
  readonly getRunScope?: (runId: string) => TaskScope | undefined;
  readonly isCoordinatorOwnedJob?: (jobId: string) => boolean;
  readonly dispatchJobEnriched?: (
    machineId: string,
    job: M.JobSpec,
    state: M.ControlState,
  ) => Promise<void>;
  readonly enqueueRejudge?: (
    machineId: string,
    job: M.JobSpec,
    state: M.ControlState,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly runAdvisor?: (
    ef: RouterAdvisorEffect,
    state: M.ControlState,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly runGitSync?: (
    ef: GitSyncEffect,
    state: M.ControlState,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly onPersistedEvents?: (
    events: readonly M.StoredEvent[],
    state: M.ControlState,
  ) => void | Promise<void>;
  readonly publishLive?: (ef: NotifyLiveEffect) => Promise<void>;
  readonly redactPublicLiveDelta?: (ef: NotifyLiveEffect, state: M.ControlState) => unknown;
  readonly onEffectError?: (ef: M.Effect, err: unknown) => void;
}

export interface EffectRouter {
  execute(ef: M.Effect, state: M.ControlState): Promise<void>;
  awaitPendingAudit(runId: string, attemptId: string): Promise<void>;
  awaitPendingAdvisor(runId: string, role: M.AdvisorRole, targetId: string): Promise<void>;
  drain(): Promise<void>;
}

export function createEffectRouter(deps: EffectRouterDeps): EffectRouter {
  const pendingTasks = new Set<Promise<void>>();
  const pendingAuditTasks = new Map<string, Promise<void>>();
  const pendingAdvisorTasks = new Map<string, Promise<void>>();

  const track = (p: Promise<void>): Promise<void> => {
    pendingTasks.add(p);
    void p.finally(() => {
      pendingTasks.delete(p);
    });
    return p;
  };

  async function execute(ef: M.Effect, state: M.ControlState): Promise<void> {
    switch (ef.kind) {
      case "persist_pg": {
        if (deps.onPersistedEvents) {
          await deps.onPersistedEvents(ef.events, state);
        }
        return;
      }
      case "publish_nats": {
        if (!deps.bus) return;
        const ev =
          ef.payload && typeof ef.payload === "object" && "event" in ef.payload
            ? (ef.payload as M.StoredEvent).event
            : undefined;
        const subj = ef.subject || (ev ? (eventToSubject(ev) ?? ef.subject) : ef.subject);
        await deps.bus.publishEvent(subj, ef.payload, { msgId: ef.msgId, headers: ef.headers });
        return;
      }
      case "cancel_job": {
        if (!deps.bus) return;
        await deps.bus.cancelJob(ef.machineId, ef.jobId, ef.reason);
        return;
      }
      case "notify_live": {
        if (deps.publishLive) {
          await deps.publishLive(ef);
          return;
        }
        if (!deps.bus) return;
        const chan = sanitizeChannel(ef.scope, ef.runId);
        await deps.bus.publishLive(runLiveSubject(ef.runId ?? "global", chan), ef.delta);
        if (ef.publishPublic && ef.runId) {
          const publicDelta = deps.redactPublicLiveDelta
            ? deps.redactPublicLiveDelta(ef, state)
            : redactHiddenLiveDelta(ef.delta);
          await deps.bus.publishLive(publicLiveSubject(ef.runId, chan), publicDelta);
        }
        return;
      }
      case "dispatch_job": {
        if (deps.isCoordinatorOwnedJob?.(ef.job.jobId)) {
          return;
        }
        if (ef.job.rejudgeOf !== undefined) {
          if (!deps.enqueueRejudge) return;
          const scope = deps.getRunScope?.(ef.job.runId) ?? deps.rootScope;
          const fn = deps.enqueueRejudge;
          void track(
            scope.spawn(`rejudge:${ef.job.jobId}`, (sig) => fn(ef.machineId, ef.job, state, sig), {
              onError: (err) => deps.onEffectError?.(ef, err),
            }),
          );
          return;
        }
        if (deps.dispatchJobEnriched) {
          await deps.dispatchJobEnriched(ef.machineId, ef.job, state);
        } else if (deps.bus) {
          await deps.bus.dispatchJob(ef.machineId, ef.job);
        }
        return;
      }
      case "trigger_advisor": {
        if (!deps.runAdvisor) return;
        const parentScope = deps.getRunScope?.(ef.runId) ?? deps.rootScope;
        const advScope = parentScope.fork(`advisor:${ef.role}:${ef.targetId ?? ef.runId}`);
        const runAdvisor = deps.runAdvisor;
        const p = track(
          advScope
            .spawn(
              `advisor:${ef.role}`,
              async (sig) => {
                const remainingMs = Math.max(1, ef.deadlineAt - deps.clock.now());
                const combined = AbortSignal.any([sig, AbortSignal.timeout(remainingMs)]);
                await runAdvisor(ef, state, combined);
              },
              { onError: (err) => deps.onEffectError?.(ef, err) },
            )
            .finally(() => advScope.close("done")),
        );
        if (ef.targetId) {
          const advKey = `${ef.runId}:${ef.role}:${ef.targetId}`;
          pendingAdvisorTasks.set(advKey, p);
          void p.finally(() => {
            if (pendingAdvisorTasks.get(advKey) === p) pendingAdvisorTasks.delete(advKey);
          });
        }
        if (ef.role === "auditor" && ef.targetId) {
          const key = `${ef.runId}:${ef.targetId}`;
          pendingAuditTasks.set(key, p);
          void p.finally(() => {
            if (pendingAuditTasks.get(key) === p) pendingAuditTasks.delete(key);
          });
        }
        return;
      }
      case "sync_git": {
        if (!deps.runGitSync) return;
        const runGitSync = deps.runGitSync;
        void track(
          deps.rootScope.spawn(
            `sync_git:${ef.runId}:${ef.attemptId}`,
            (sig) => runGitSync(ef, state, sig),
            { onError: (err) => deps.onEffectError?.(ef, err) },
          ),
        );
        return;
      }
      default:
        assertNever(ef);
    }
  }

  return {
    execute,
    async awaitPendingAudit(runId, attemptId) {
      const key = `${runId}:${attemptId}`;
      const p = pendingAuditTasks.get(key);
      if (p) await p;
    },
    async awaitPendingAdvisor(runId, role, targetId) {
      const key = `${runId}:${role}:${targetId}`;
      const p = pendingAdvisorTasks.get(key);
      if (p) await p;
    },
    async drain() {
      while (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
  };
}
