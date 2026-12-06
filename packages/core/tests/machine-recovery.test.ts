import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ControlState,
  createInitialState,
  type DomainEvent,
  isMachineEligible,
  reduce,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner-1", principalKind: "owner_session" as const };

function step(state: ControlState, event: DomainEvent, now: number) {
  return reduce(state, event, now);
}

function setupMachineAndRun() {
  let s = createInitialState();
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1000,
  ).state;
  s = step(
    s,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "sha256:init" },
    1010,
  ).state;
  s = step(
    s,
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "cmp-1",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    },
    1020,
  ).state;
  return s;
}

function degradeMachine(s0: ControlState, error?: string, errorHash?: string) {
  let s = s0;
  let t = 2000;
  let lastRes = step(s, { type: "clock.tick", now: t }, t);
  for (let i = 1; i <= 3; i += 1) {
    const jobId = `j-${i}`;
    t += 50;
    s = step(
      s,
      {
        type: "job.dispatched",
        jobId,
        runId: "run-1",
        laneId: "lane-1",
        machineId: "m1",
        deviceIds: ["gpu0"],
        kind: "experiment",
        deadlineAt: t + 10_000,
      },
      t,
    ).state;
    t += 50;
    lastRes = step(
      s,
      {
        type: "job.finished",
        jobId,
        machineId: "m1",
        runId: "run-1",
        outcome: "crash_infra",
        ...(errorHash ? { errorHash } : {}),
        ...(error ? { error } : {}),
      },
      t,
    );
    s = lastRes.state;
  }
  return { state: s, lastRes, now: t };
}

test("passing machine.wall_checked recovers degraded machine, resets infraCrashStreak, and restores eligibility", () => {
  const { state: degraded, now } = degradeMachine(setupMachineAndRun());
  assert.equal(degraded.machines.m1?.degraded, true);
  assert.equal(degraded.machines.m1?.infraCrashStreak, 3);
  assert.equal(isMachineEligible(degraded.machines.m1), false);

  // Failing wall_checked must NOT clear degraded or infraCrashStreak.
  const failed = step(
    degraded,
    {
      type: "machine.wall_checked",
      machineId: "m1",
      passed: false,
      proofDigest: "invalid:probe-1",
      detail: "self_test outcome=invalid: git binary not found",
    },
    now + 100,
  ).state;
  assert.equal(failed.machines.m1?.degraded, true);
  assert.equal(failed.machines.m1?.infraCrashStreak, 3);
  assert.equal(failed.machines.m1?.wallPassed, false);
  assert.equal(isMachineEligible(failed.machines.m1), false);

  // Passing wall_checked clears degraded + infraCrashStreak and restores eligibility.
  const recovered = step(
    failed,
    {
      type: "machine.wall_checked",
      machineId: "m1",
      passed: true,
      proofDigest: "a".repeat(64),
      detail: "runner active wall selfTest verified",
    },
    now + 200,
  ).state;
  assert.equal(recovered.machines.m1?.status, "online");
  assert.equal(recovered.machines.m1?.wallPassed, true);
  assert.equal(recovered.machines.m1?.degraded, false);
  assert.equal(recovered.machines.m1?.infraCrashStreak, 0);
  assert.equal(isMachineEligible(recovered.machines.m1), true);
});

test("passing machine.wall_checked restores offline machine to online while preserving draining and retired statuses", () => {
  const { state: degraded, now } = degradeMachine(setupMachineAndRun());

  // Offline + degraded -> passing wall_checked sets status online and clears degraded.
  const offline = step(
    degraded,
    { type: "machine.status_changed", machineId: "m1", status: "offline" },
    now + 10,
  ).state;
  const fromOffline = step(
    offline,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "b".repeat(64) },
    now + 20,
  ).state;
  assert.equal(fromOffline.machines.m1?.status, "online");
  assert.equal(fromOffline.machines.m1?.degraded, false);
  assert.equal(fromOffline.machines.m1?.infraCrashStreak, 0);
  assert.equal(isMachineEligible(fromOffline.machines.m1), true);

  // Draining + degraded -> passing wall_checked clears degraded/streak but keeps status draining.
  const draining = step(
    degraded,
    { type: "machine.status_changed", machineId: "m1", status: "draining" },
    now + 30,
  ).state;
  const fromDraining = step(
    draining,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "c".repeat(64) },
    now + 40,
  ).state;
  assert.equal(fromDraining.machines.m1?.status, "draining");
  assert.equal(fromDraining.machines.m1?.degraded, false);
  assert.equal(fromDraining.machines.m1?.infraCrashStreak, 0);
  assert.equal(isMachineEligible(fromDraining.machines.m1), false);

  // Retired -> passing wall_checked keeps status retired.
  const retired = step(
    degraded,
    { type: "machine.status_changed", machineId: "m1", status: "retired" },
    now + 50,
  ).state;
  const fromRetired = step(
    retired,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "d".repeat(64) },
    now + 60,
  ).state;
  assert.equal(fromRetired.machines.m1?.status, "retired");
  assert.equal(isMachineEligible(fromRetired.machines.m1), false);
});

test("passing machine.wall_checked on recovered machine drains pendingRejudges", () => {
  let s = setupMachineAndRun();
  s = step(
    s,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId: "lane-1",
      attemptId: "att-1",
      commitRef: "abc123",
      summary: "candidate",
    },
    1100,
  ).state;
  const { state: degraded, now } = degradeMachine(s);
  const need = Object.values(degraded.needs).find((n) => n.kind === "infra_paused");
  assert.ok(need);
  // Resume run while m1 is still degraded, then request a rejudge (queued in pendingRejudges).
  s = step(
    degraded,
    { type: "need.resolved", needId: need.needId, resolution: "resume", actor: OWNER },
    now + 10,
  ).state;
  s = step(
    s,
    {
      type: "attempt.rejudge_requested",
      runId: "run-1",
      attemptId: "att-1",
      reason: "verify_after_fix",
      actor: OWNER,
    },
    now + 20,
  ).state;
  assert.deepEqual(s.runs["run-1"]?.pendingRejudges, ["att-1"]);

  // Passing wall_checked recovers m1 and immediately schedules the queued rejudge job.
  const rec = step(
    s,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "e".repeat(64) },
    now + 30,
  );
  assert.equal(rec.state.machines.m1?.degraded, false);
  assert.deepEqual(rec.state.runs["run-1"]?.pendingRejudges, []);
  assert.ok(rec.effects.some((ef) => ef.kind === "dispatch_job" && ef.machineId === "m1"));
});

test("job.finished surfaces sanitized human-readable error in infra_paused need summary and JobState", () => {
  const rawErr =
    "git failed: spawn git ENOENT while fetching http://x-access-token:demo_secret_val@127.0.0.1:8800/git/repo.git with Bearer demo_bearer_val";
  const hash = "3e60642cca6ca46aea6fad085661295ce45119e8b665b4918e705841a7497d53";
  const { state } = degradeMachine(setupMachineAndRun(), rawErr, hash);

  const need = Object.values(state.needs).find((n) => n.kind === "infra_paused");
  assert.ok(need, "expected infra_paused need");
  assert.match(need.summary, /Paused after 3 infra crashes \(machine m1 degraded\)/);
  assert.match(need.summary, /git failed: spawn git ENOENT/);
  assert.ok(!need.summary.includes("demo_secret_val"), "must redact URL credentials");
  assert.ok(!need.summary.includes("demo_bearer_val"), "must redact Bearer tokens");

  const job3 = state.jobs["j-3"] as { error?: string } | undefined;
  assert.ok(job3?.error, "expected sanitized error preserved on JobState");
  assert.match(job3.error, /git failed: spawn git ENOENT/);
  assert.ok(!job3.error.includes("demo_secret_val"), "JobState.error must redact URL credentials");
  assert.ok(!job3.error.includes("demo_bearer_val"), "JobState.error must redact Bearer tokens");
});

test("HIGH-03 / HIGH-10: Breaker 1 sets degradedReason, undrain (status_changed online) preserves degraded, and wall_checked(passed: true) clears it", () => {
  const { state: degraded, now } = degradeMachine(
    setupMachineAndRun(),
    "cuda driver OOM while starting job",
    "aabbccddeeff00112233445566778899",
  );
  assert.equal(degraded.machines.m1?.degraded, true);
  assert.match(
    degraded.machines.m1?.degradedReason ?? "",
    /3 consecutive infra crashes.*cuda driver OOM/i,
  );

  // Drain -> undrain (machine.status_changed -> online) MUST preserve degraded & degradedReason (Decision #3).
  const drained = step(
    degraded,
    { type: "machine.status_changed", machineId: "m1", status: "draining" },
    now + 10,
  ).state;
  assert.equal(drained.machines.m1?.status, "draining");
  assert.equal(drained.machines.m1?.degraded, true);
  assert.ok(drained.machines.m1?.degradedReason);

  const undrained = step(
    drained,
    { type: "machine.status_changed", machineId: "m1", status: "online" },
    now + 20,
  ).state;
  assert.equal(undrained.machines.m1?.status, "online");
  assert.equal(undrained.machines.m1?.degraded, true);
  assert.ok(
    undrained.machines.m1?.degradedReason,
    "undrain must NOT clear degradedReason before wall_checked(passed: true)",
  );
  assert.equal(isMachineEligible(undrained.machines.m1), false);

  // Only passing wall_checked clears degraded & degradedReason.
  const recovered = step(
    undrained,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "f".repeat(64) },
    now + 30,
  ).state;
  assert.equal(recovered.machines.m1?.degraded, false);
  assert.equal(recovered.machines.m1?.degradedReason, undefined);
  assert.equal(isMachineEligible(recovered.machines.m1), true);
});
