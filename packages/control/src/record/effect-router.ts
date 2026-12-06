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
export type HarnessTurnEffect = Extract<M.Effect, { kind: "invoke_harness_turn" }>;
export type NotifyLiveEffect = Extract<M.Effect, { kind: "notify_live" }>;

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
  readonly enqueueHarnessTurn?: (
    ef: HarnessTurnEffect,
    state: M.ControlState,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly onPersistedEvents?: (
    events: readonly M.StoredEvent[],
    state: M.ControlState,
  ) => void | Promise<void>;
  readonly publishLive?: (ef: NotifyLiveEffect) => Promise<void>;
  readonly onEffectError?: (ef: M.Effect, err: unknown) => void;
}

export interface EffectRouter {
  execute(ef: M.Effect, state: M.ControlState): Promise<void>;
  awaitPendingAudit(runId: string, attemptId: string): Promise<void>;
  drain(): Promise<void>;
}

export function createEffectRouter(deps: EffectRouterDeps): EffectRouter {
  const pendingTasks = new Set<Promise<void>>();
  const pendingAuditTasks = new Map<string, Promise<void>>();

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
          await deps.bus.publishLive(publicLiveSubject(ef.runId, chan), ef.delta);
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
      case "invoke_harness_turn": {
        if (!deps.enqueueHarnessTurn) return;
        const scope = deps.getRunScope?.(ef.runId) ?? deps.rootScope;
        const fn = deps.enqueueHarnessTurn;
        void track(
          scope.spawn(`harness:${ef.runId}:${ef.laneId}`, (sig) => fn(ef, state, sig), {
            onError: (err) => deps.onEffectError?.(ef, err),
          }),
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
    async drain() {
      while (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
  };
}
