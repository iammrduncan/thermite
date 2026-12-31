import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import {
  type AttemptState,
  type ControlState,
  canAdmitJobOnMachine,
  createInitialState,
  type DeviceInfo,
  type ResourceLease,
  RUNNER_CONSUMER_MAX_ACK_PENDING,
  type RunState,
} from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type JudgePlugin,
} from "@thermite/core/plugin";
import { evaluateSystem1Advisor } from "../src/engine/advisors.ts";
import { buildProposeSchema, renderBootstrappedCampaignYaml } from "../src/engine/bootstrap.ts";
import { createStatisticalJudgePlugin, STATISTICAL_JUDGE_ID } from "../src/engine/judge.ts";
import {
  assertDevicesDrained,
  buildGoalStepSpecs,
  buildProposeResearchQuestionTool,
  isNonExclusiveFractionalLease,
} from "../src/engine/scheduler.ts";
import {
  bootControlRuntime,
  type Clock,
  type ControlBus,
  createSecretsStore,
  createWallToolsPlugin,
  type JobResultMessage,
  type MachineHeartbeatMessage,
} from "../src/index.ts";
import { loadPluginFromDisk } from "../src/plugins/loader.ts";
import { resolveRunBareRepoPath } from "../src/walls/worktree.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);

class FakeClock implements Clock {
  #now: number;
  constructor(startMs = 1_780_000_000_000) {
    this.#now = startMs;
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): void {
    this.#now += ms;
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const realMs = Math.min(Math.max(5, ms), 50);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      }, realMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Thermite Test",
      GIT_AUTHOR_EMAIL: "test@thermite.local",
      GIT_COMMITTER_NAME: "Thermite Test",
      GIT_COMMITTER_EMAIL: "test@thermite.local",
    },
  });
  return stdout.trim();
}

async function createLocalBareRepo(
  baseDir: string,
  name: string,
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const bareDir = join(baseDir, `${name}.git`);
  const workDir = join(baseDir, `${name}-seed`);
  await mkdir(bareDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await git(["init", "--bare", "--initial-branch=main"], bareDir);
  await git(["init", "--initial-branch=main"], workDir);
  await git(["config", "user.name", "Thermite Test"], workDir);
  await git(["config", "user.email", "test@thermite.local"], workDir);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(workDir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, body, "utf8");
  }
  await git(["add", "."], workDir);
  await git(["commit", "-m", "initial seed"], workDir);
  await git(["remote", "add", "origin", bareDir], workDir);
  await git(["push", "-u", "origin", "main"], workDir);
  await rm(workDir, { recursive: true, force: true });
  return bareDir;
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  label: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for ${msg} after ${timeoutMs}ms`);
}

async function setupMockProvider(
  rt: Awaited<ReturnType<typeof bootControlRuntime>>,
  id = "prv_p2_test",
) {
  const store = rt.server.providerStore;
  assert.ok(store, "providerStore must exist");
  const prov = await store.connectProvider({
    id,
    kind: "ollama",
    name: "P2 Mock Ollama",
    authKind: "local_http",
    apiShape: "openai_chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    config: { defaultModel: "p2-model", modelIds: ["p2-model"] },
    enabled: true,
  });
  await store.setWorkspaceDefaultProviderId(prov.id);
  return prov;
}

async function enrollTestMachine(
  rt: Awaited<ReturnType<typeof bootControlRuntime>>,
  sql: Awaited<ReturnType<typeof createTestPgSql>>,
  opts: {
    machineId: string;
    name: string;
    devices: readonly DeviceInfo[];
    nkeyPub?: string;
  },
) {
  const nkeyPub = opts.nkeyPub ?? `UDTEST${opts.machineId.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
  await sql`
    INSERT INTO thermite_machines (machine_id, name, public_key, devices, wall_plugin, wall_version, wall_passed)
    VALUES (
      ${opts.machineId},
      ${opts.name},
      ${nkeyPub},
      ${JSON.stringify(opts.devices)}::jsonb,
      'wall-os',
      '1.0.0',
      true
    )
    ON CONFLICT (machine_id) DO UPDATE SET devices = EXCLUDED.devices
  `;
  await rt.server.record.dispatch({
    type: "machine.enrolled",
    machineId: opts.machineId,
    devices: opts.devices,
    wallPlugin: "wall-os",
    wallVersion: "1.0.0",
  });
  await rt.server.record.dispatch({
    type: "machine.wall_checked",
    machineId: opts.machineId,
    passed: true,
    proofDigest: `sha256:test-${opts.machineId}`,
    devices: opts.devices,
  });
}

function createFakeRunnerBus(opts: {
  onDispatch?: (
    machineId: string,
    payload: Parameters<ControlBus["dispatchJob"]>[1],
  ) => JobResultMessage | undefined | Promise<JobResultMessage | undefined>;
}) {
  const raw = createTestBus();
  const dispatched: Array<{
    machineId: string;
    payload: Parameters<ControlBus["dispatchJob"]>[1];
  }> = [];
  let hbHandler: ((msg: MachineHeartbeatMessage) => Promise<void> | void) | null = null;
  let resHandler: ((msg: JobResultMessage) => Promise<void> | void) | null = null;

  const bus: ControlBus = {
    ...raw,
    async subscribeHeartbeats(handler) {
      hbHandler = handler;
      return raw.subscribeHeartbeats(handler);
    },
    async subscribeJobResults(handler) {
      resHandler = handler;
      return raw.subscribeJobResults(handler);
    },
    async dispatchJob(machineId, payload, dispatchOpts) {
      dispatched.push({ machineId, payload });
      const res = await raw.dispatchJob(machineId, payload, dispatchOpts);
      if (opts.onDispatch) {
        queueMicrotask(() => {
          void Promise.resolve(opts.onDispatch?.(machineId, payload)).then(async (out) => {
            if (out && resHandler) await resHandler(out);
          });
        });
      }
      return res;
    },
  };

  return {
    bus,
    dispatched,
    emitHeartbeat: async (msg: MachineHeartbeatMessage) => {
      if (hbHandler) await hbHandler(msg);
    },
    emitJobResult: async (msg: JobResultMessage) => {
      if (resHandler) await resHandler(msg);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. REQ-097: Fractional Pool Admission, <= 16 Cap, bootId Reclaim, MIG Refresh,
//    Fractional Drain Bypass & poolCheck / poolUtilization
// ---------------------------------------------------------------------------
test("REQ-097: fractional admission, <=16 runner cap, bootId crash reclaim, MIG devices refresh, drain bypass, poolCheck & poolUtilization", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "thermite-p2-req097-"));
  const dataDir = join(workRoot, "data");
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(workRoot, "frac-repo", {
    "kernel.c": "int k(void) { return 1; }\n",
  });

  const runnerBus = createFakeRunnerBus({
    onDispatch: (mid, payload) => {
      if (payload.kind === "self_test") {
        return {
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          exitCode: 0,
          ...(payload.selfTestNonce ? { selfTestNonce: payload.selfTestNonce } : {}),
          devices: [
            {
              id: "cuda-0:mig-0",
              kind: "cuda",
              name: "MIG 1g.10gb #0",
              memoryBytes: 10 * 1024 ** 3,
              parentDeviceId: "cuda-0",
              fractionalCapabilities: { supported: true, modes: ["mig"], migInstance: true },
            },
            {
              id: "cuda-0:mig-1",
              kind: "cuda",
              name: "MIG 1g.10gb #1",
              memoryBytes: 10 * 1024 ** 3,
              parentDeviceId: "cuda-0",
              fractionalCapabilities: { supported: true, modes: ["mig"], migInstance: true },
            },
          ],
        };
      }
      return undefined;
    },
  });
  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: runnerBus.bus,
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    wall: createWallToolsPlugin(),
    fetch: async () => Response.json({ data: [{ id: "p2-model" }] }),
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_git_cpu",
      name: "git-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    });
    const nowMs = Date.now();
    const machineId = "mach_gpu_frac";

    const initialDevices: DeviceInfo[] = [
      {
        id: "cuda-0",
        kind: "cuda",
        name: "NVIDIA A100 80GB (MPS)",
        memoryBytes: 80 * 1024 ** 3,
        fractionalCapabilities: {
          supported: true,
          modes: ["mps_soft", "exclusive"],
          minMilliShare: 250,
        },
      },
      {
        id: "cuda-1",
        kind: "cuda",
        name: "NVIDIA A100 80GB (MIG)",
        memoryBytes: 80 * 1024 ** 3,
        fractionalCapabilities: {
          supported: true,
          modes: ["mig", "exclusive"],
          migInstance: true,
          parentDeviceId: "cuda-1",
        },
      },
    ];
    await enrollTestMachine(rt, sql, {
      machineId,
      name: "gpu-frac-node",
      devices: initialDevices,
    });
    await runnerBus.emitHeartbeat({
      machineId,
      at: nowMs,
      bootId: "boot-alpha-1",
      activeJobs: [],
      devices: [
        { id: "cuda-0", drained: false, activeSlots: 0, allocatedMilliShare: 0 },
        { id: "cuda-1", drained: true, activeSlots: 0, allocatedMilliShare: 0 },
      ],
    });
    await waitUntil(
      () => rt.server.record.getState().machines[machineId]?.bootId === "boot-alpha-1",
    );

    // (a) Non-exclusive fractional drain bypass vs exclusive/mig Judge drain enforcement
    const mpsLease: ResourceLease = {
      deviceIds: ["cuda-0"],
      gpuMilliShare: 500,
      exclusive: false,
      isolationMode: "mps_soft",
    };
    const migExclusiveLease: ResourceLease = {
      deviceIds: ["cuda-1"],
      gpuMilliShare: 1000,
      exclusive: true,
      isolationMode: "mig",
    };
    assert.equal(isNonExclusiveFractionalLease(mpsLease), true);
    assert.equal(isNonExclusiveFractionalLease(migExclusiveLease), false);
    assert.doesNotThrow(() =>
      assertDevicesDrained(rt.server.record.getState(), machineId, ["cuda-0"], mpsLease),
    );
    assert.throws(
      () =>
        assertDevicesDrained(rt.server.record.getState(), machineId, ["cuda-0"], {
          ...mpsLease,
          exclusive: true,
        }),
      /not drained/i,
    );

    // (b) campaigns.dry_run.poolCheck + Hill-Climb Judge timing guard
    const badHcYaml = [
      "name: hc-timing-guard",
      "mode: hill_climb",
      `repo: ${bareRepo}`,
      "device: cuda",
      "editable_paths: [kernel.c]",
      'build: "true"',
      'run: "echo 1.0"',
      "score:",
      "  metric: gflops",
      "  direction: max",
      "resources:",
      "  pools:",
      "    - pool_id: mps-judge-pool",
      "      role: judge",
      `      machine_id: ${machineId}`,
      "      device_ids: [cuda-0]",
      "      gpu_share: 0.5",
      "      isolation_preference: mps",
    ].join("\n");
    const dryBad = await client.call("campaigns.dry_run", { yaml: badHcYaml });
    assert.ok(dryBad.poolCheck, "dry_run must populate poolCheck");
    assert.equal(
      dryBad.poolCheck.ok,
      false,
      "Hill-Climb Judge on mps must fail without allowSharedJudgeTiming opt-in",
    );
    assert.ok(
      (dryBad.poolCheck.warnings ?? []).some((w) =>
        /allowSharedJudgeTiming|timing|MIG|exclusive|MPS|shared/i.test(w),
      ),
      `expected timing warning, got: ${JSON.stringify(dryBad.poolCheck.warnings)}`,
    );

    const optInHcYaml = [
      badHcYaml,
      "parallelism:",
      "  allow_shared_judge_timing: true",
      "  judge_demand:",
      "    gpu_share: 0.5",
    ].join("\n");
    const dryOptIn = await client.call("campaigns.dry_run", { yaml: optInHcYaml });
    assert.ok(dryOptIn.poolCheck);
    assert.equal(dryOptIn.poolCheck.ok, true);
    assert.ok((dryOptIn.poolCheck.totalJudgeSlots ?? 0) >= 1);

    // (c) Control-side per-device milli-share admission + <= 16 cap + bootId crash reclaim
    const fracCmp = await client.call("campaigns.create", {
      name: "frac-admission-run",
      yaml: [
        "name: frac-admission-run",
        "mode: goal",
        `repo: ${bareRepo}`,
        "device: cuda",
        "editable_paths: [kernel.c]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
      ].join("\n"),
    });
    const fracStarted = await client.call("runs.start", { campaignId: fracCmp.campaignId });
    for (const jid of ["job:frac:1", "job:frac:2"]) {
      const curState = rt.server.record.getState();
      const curMach = curState.machines[machineId];
      assert.ok(curMach);
      const check = canAdmitJobOnMachine(curState, curMach, mpsLease);
      assert.equal(check.ok, true, `expected ${jid} admitted: ${check.reason ?? ""}`);
      await rt.server.record.dispatch({
        type: "job.dispatched",
        jobId: jid,
        runId: fracStarted.runId,
        machineId,
        kind: "measure",
        deviceIds: ["cuda-0"],
        deadlineAt: nowMs + 60_000,
        resourceLease: mpsLease,
      });
    }
    const stBeforeDeny = rt.server.record.getState();
    const machBeforeDeny = stBeforeDeny.machines[machineId];
    assert.ok(machBeforeDeny);
    const deny3 = canAdmitJobOnMachine(stBeforeDeny, machBeforeDeny, mpsLease);
    assert.equal(deny3.ok, false, "3rd 500m job on 1000m cuda-0 must be denied");
    assert.match(deny3.reason ?? "", /milli|capacity|share|cuda-0|exceed/i);

    // Runner crash/restart with NEW bootId -> immediate reclaim of activeJobs & fractional GPU leases
    await runnerBus.emitHeartbeat({
      machineId,
      at: Date.now() + 1_000,
      bootId: "boot-beta-2",
      activeJobs: [],
      devices: [
        { id: "cuda-0", drained: true, activeSlots: 0, allocatedMilliShare: 0 },
        { id: "cuda-1", drained: true, activeSlots: 0, allocatedMilliShare: 0 },
      ],
    });
    await waitUntil(
      () => rt.server.record.getState().machines[machineId]?.bootId === "boot-beta-2",
    );
    const stAfterReclaim = rt.server.record.getState();
    const machAfterReclaim = stAfterReclaim.machines[machineId];
    assert.ok(machAfterReclaim);
    assert.equal(
      machAfterReclaim.activeJobs.length,
      0,
      "bootId change must reclaim orphaned activeJobs immediately",
    );
    assert.equal(
      canAdmitJobOnMachine(stAfterReclaim, machAfterReclaim, mpsLease).ok,
      true,
      "reclaimed fractional GPU capacity must immediately admit new 500m job",
    );
    await client.call("runs.close", { runId: fracStarted.runId, reason: "admission check done" });

    // <= 16 in-flight cap per runner (`RUNNER_CONSUMER_MAX_ACK_PENDING`)
    const capState = createInitialState();
    const capMachine = {
      ...machAfterReclaim,
      activeJobs: Array.from({ length: RUNNER_CONSUMER_MAX_ACK_PENDING }, (_, i) => `job:cap:${i}`),
    };
    const capDeny = canAdmitJobOnMachine(capState, capMachine, {
      deviceIds: ["cuda-1"],
      gpuMilliShare: 100,
      exclusive: false,
      isolationMode: "mps_soft",
    });
    assert.equal(capDeny.ok, false);
    assert.equal(capDeny.reason, "runner_max_ack_pending_reached");

    // (d) machines.reverify -> self_test JobResultMessage with `devices` refreshes both ControlState AND SQL thermite_machines.devices
    await client.call("machines.reverify", { machineId });
    await waitUntil(() =>
      (rt.server.record.getState().machines[machineId]?.devices ?? []).some(
        (d) => d.id === "cuda-0:mig-0",
      ),
    );
    assert.deepEqual(
      (rt.server.record.getState().machines[machineId]?.devices ?? []).map((d) => d.id),
      ["cuda-0:mig-0", "cuda-0:mig-1"],
    );
    const dbRows = await sql<{ devices: unknown }>`
      SELECT devices FROM thermite_machines WHERE machine_id = ${machineId}
    `;
    const dbDevs = Array.isArray(dbRows[0]?.devices)
      ? (dbRows[0].devices as Array<{ id?: string }>)
      : [];
    assert.deepEqual(
      dbDevs.map((d) => d.id),
      ["cuda-0:mig-0", "cuda-0:mig-1"],
      "thermite_machines.devices must persist live MIG refresh in Postgres",
    );

    // (e) runs.get exposes poolUtilization on a pooled run
    const pooledCmp = await client.call("campaigns.create", {
      name: "pooled-goal-util",
      yaml: [
        "name: pooled-goal-util",
        "mode: goal",
        `repo: ${bareRepo}`,
        "device: cuda",
        "editable_paths: [kernel.c]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
        "resources:",
        "  pools:",
        "    - pool_id: mig-pool",
        "      role: shared",
        `      machine_id: ${machineId}`,
        "      gpu_share: 0.5",
        "      isolation_preference: mig",
      ].join("\n"),
    });
    const started = await client.call("runs.start", { campaignId: pooledCmp.campaignId });
    const runView = await client.call("runs.get", { runId: started.runId });
    assert.ok(runView.poolUtilization, "runs.get must include poolUtilization");
    assert.ok((runView.poolUtilization.pools?.length ?? 0) >= 1);
    assert.equal(runView.poolUtilization.pools?.[0]?.poolId, "mig-pool");
    await client.call("runs.close", { runId: started.runId, reason: "test done" });
  } finally {
    await rt.close();
    await sql.end();
    await rm(workRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. REQ-097: Non-Destructive Live reconcileTopology (Goal & Research)
//    4 -> 3 -> 4 Draining Re-arm (zero duplicate laneId) + apply_now Selective Abort
// ---------------------------------------------------------------------------
test("REQ-097: non-destructive live reconcileTopology across code & research modes (4->3->4 re-arm + apply_now selective abort)", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "thermite-p2-reconcile-"));
  const dataDir = join(workRoot, "data");
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(workRoot, "scale-repo", {
    "app.c": "int f(void) { return 0; }\n",
  });

  const laneStarts = new Map<string, number>();
  const laneTurnReleases = new Map<string, () => void>();
  const laneAbortEvents: string[] = [];

  const harness: HarnessPlugin = {
    id: "mock-scale-harness",
    name: "Mock Scale Harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      const lane = spec.laneId ?? "unknown";
      return {
        sessionId: spec.sessionId,
        async *runTurn(_prompt, turnOpts) {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            const tool = spec.tools.find((t) => t.name === "submit_advisor_output");
            if (tool) {
              await tool.execute(
                { finding: { kind: "clean", summary: "ok" }, answerGrade: "minimal" },
                { callId: `adv-${spec.sessionId}`, signal: new AbortController().signal },
              );
            }
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }
          laneStarts.set(lane, (laneStarts.get(lane) ?? 0) + 1);
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              laneAbortEvents.push(lane);
              resolve();
            };
            if (turnOpts?.signal?.aborted) {
              onAbort();
              return;
            }
            turnOpts?.signal?.addEventListener("abort", onAbort, { once: true });
            laneTurnReleases.set(lane, () => {
              turnOpts?.signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" } as HarnessEvent;
            return;
          }
          yield { type: "text_delta", delta: `done ${lane}` } as HarnessEvent;
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  const runnerBus = createFakeRunnerBus({
    onDispatch: (mid, payload) => {
      const isBaseline = payload.laneId === "epoch-baseline";
      return {
        jobId: payload.jobId,
        runId: payload.runId,
        machineId: mid,
        outcome: isBaseline ? "invalid" : "ok",
        exitCode: isBaseline ? 1 : 0,
        stepResults: (payload.steps ?? []).map((s) => ({
          id: s.id,
          kind: s.kind,
          outcome: isBaseline && s.kind === "goal" ? ("invalid" as const) : ("ok" as const),
          exitCode: isBaseline && s.kind === "goal" ? 1 : 0,
          durationMs: 5,
        })),
      };
    },
  });

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: runnerBus.bus,
    harness,
    wall: createWallToolsPlugin(),
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    trialPollMs: 40,
    fetch: async () => Response.json({ data: [{ id: "p2-model" }] }),
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_git_cpu",
      name: "git-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_scale_cpu",
      name: "scale-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 8 }],
    });
    await runnerBus.emitHeartbeat({
      machineId: "mach_scale_cpu",
      at: Date.now(),
      bootId: "scale-boot-1",
      activeJobs: [],
      devices: [{ id: "cpu-0", drained: true }],
    });

    // Part A: Code mode (Goal) 4 -> 3 (next_attempt) -> 4 (clear draining, zero duplicate) -> 2 (apply_now selective abort)
    const cmpGoal = await client.call("campaigns.create", {
      name: "live-scale-goal",
      yaml: [
        "name: live-scale-goal",
        "mode: goal",
        `repo: ${bareRepo}`,
        "device: cpu",
        "editable_paths: [app.c]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
        "parallelism:",
        "  worker_lanes: 4",
      ].join("\n"),
    });
    const startedGoal = await client.call("runs.start", { campaignId: cmpGoal.campaignId });
    await waitUntil(
      () =>
        laneStarts.get("lane-1") === 1 &&
        laneStarts.get("lane-2") === 1 &&
        laneStarts.get("lane-3") === 1 &&
        laneStarts.get("lane-4") === 1,
      6_000,
      "all 4 goal lanes started",
    );

    await client.call("runs.update_config", {
      runId: startedGoal.runId,
      patch: { parallelism: { workerLanes: 3 } },
      applyMode: "next_attempt",
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      laneAbortEvents.length,
      0,
      "next_attempt scale-down must NOT abort in-flight lane-4",
    );

    await client.call("runs.update_config", {
      runId: startedGoal.runId,
      patch: { parallelism: { workerLanes: 4 } },
      applyMode: "next_attempt",
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      laneStarts.get("lane-4"),
      1,
      "scaling 4->3->4 while lane-4 is draining must reuse existing handle with zero duplicate lane-4 spawn",
    );
    assert.equal(laneAbortEvents.length, 0, "healthy lanes must remain untouched during 4->3->4");

    await client.call("runs.update_config", {
      runId: startedGoal.runId,
      patch: { parallelism: { workerLanes: 2 } },
      applyMode: "apply_now",
    });
    await waitUntil(
      () => laneAbortEvents.includes("lane-3") && laneAbortEvents.includes("lane-4"),
      4_000,
      "apply_now selective abort of lane-3 and lane-4",
    );
    assert.equal(laneAbortEvents.includes("lane-1"), false, "lane-1 must NOT abort on 4->2");
    assert.equal(laneAbortEvents.includes("lane-2"), false, "lane-2 must NOT abort on 4->2");

    await client.call("runs.close", { runId: startedGoal.runId, reason: "scale test done" });
    for (const rel of laneTurnReleases.values()) rel();

    // Part B: Research mode live scale 2 -> 3 (hyp-3 spawns immediately without aborting hyp-1/hyp-2)
    laneStarts.clear();
    laneTurnReleases.clear();
    laneAbortEvents.length = 0;

    const cmpRes = await client.call("campaigns.create", {
      name: "live-scale-research",
      yaml: [
        "name: live-scale-research",
        "mode: research",
        "topic: Live scaling research lanes",
        "parallelism:",
        "  worker_lanes: 2",
        "questions:",
        "  - Question Alpha",
        "  - Question Beta",
        "  - Question Gamma",
      ].join("\n"),
    });
    const startedRes = await client.call("runs.start", { campaignId: cmpRes.campaignId });
    await waitUntil(
      () => laneStarts.get("hyp-1") === 1 && laneStarts.get("hyp-2") === 1,
      6_000,
      "initial 2 research lanes active",
    );
    assert.equal(laneStarts.get("hyp-3") ?? 0, 0, "hyp-3 should wait while workerLanes=2");

    await client.call("runs.update_config", {
      runId: startedRes.runId,
      patch: { parallelism: { workerLanes: 3 } },
      applyMode: "next_attempt",
    });
    await waitUntil(() => laneStarts.get("hyp-3") === 1, 6_000, "hyp-3 spawned live on scale 2->3");
    assert.equal(
      laneAbortEvents.length,
      0,
      "hyp-1 and hyp-2 must NOT be aborted when scaling 2->3",
    );
    assert.equal(laneStarts.get("hyp-1"), 1);
    assert.equal(laneStarts.get("hyp-2"), 1);

    await client.call("runs.close", { runId: startedRes.runId, reason: "research scale done" });
    for (const rel of laneTurnReleases.values()) rel();
  } finally {
    await rt.close();
    await sql.end();
    await rm(workRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. REQ-098: 3-Mode Git Preflight (Real probeRemoteAccess), Auto-Internal Repos,
//    cleanupRunAlternates & /git/runs/:runId.git/* HTTP Auth & Read-Only Guard
// ---------------------------------------------------------------------------
test("REQ-098: real 3-mode git preflight, offline validate, /git/runs/:runId.git/* auth, and cleanupRunAlternates on runs.close", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "thermite-p2-req098-"));
  const dataDir = join(workRoot, "data");
  const sql = await createTestPgSql();
  const writableBare = await createLocalBareRepo(workRoot, "writable-repo", {
    "README.md": "# Writable Repo\n",
  });
  const readonlyBare = await createLocalBareRepo(workRoot, "readonly-repo", {
    "README.md": "# Readonly Repo\n",
  });
  await chmod(readonlyBare, 0o555);
  await chmod(join(readonlyBare, "refs"), 0o555);
  await chmod(join(readonlyBare, "objects"), 0o555);

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: createTestBus(),
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    wall: createWallToolsPlugin(),
    fetch: async () => Response.json({ data: [{ id: "p2-model" }] }),
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_git_cpu",
      name: "git-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    });

    // (a) campaigns.validate stays offline & fast even with unresolvable remote URL
    const t0 = performance.now();
    const valRes = await client.call("campaigns.validate", {
      yaml: [
        "name: offline-validate",
        "mode: hill_climb",
        "repo: https://example.invalid/never-networked.git",
        "device: cpu",
        "editable_paths: [main.c]",
        'build: "true"',
        'run: "echo 1"',
        "score:",
        "  metric: ops",
        "  direction: max",
      ].join("\n"),
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(valRes.valid, true);
    assert.ok(elapsedMs < 500, `campaigns.validate must stay offline/fast, took ${elapsedMs}ms`);

    // (b) No repo -> internal_managed
    const dryManaged = await client.call("campaigns.dry_run", {
      yaml: [
        "name: no-repo-research",
        "mode: research",
        "topic: Internal managed repo check",
        "questions:",
        "  - How does internal_managed initialize?",
      ].join("\n"),
    });
    assert.equal(dryManaged.gitCheck?.ok, true);
    assert.equal(dryManaged.gitCheck?.resolvedGitMode, "internal_managed");

    // (c) Writable bare repo -> remote_push
    const dryWritable = await client.call("campaigns.dry_run", {
      yaml: [
        "name: writable-goal",
        "mode: goal",
        `repo: ${writableBare}`,
        "device: cpu",
        "editable_paths: [README.md]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
      ].join("\n"),
    });
    assert.equal(dryWritable.gitCheck?.ok, true);
    assert.equal(dryWritable.gitCheck?.readable, true);
    assert.equal(dryWritable.gitCheck?.pushable, true);
    assert.equal(dryWritable.gitCheck?.resolvedGitMode, "remote_push");

    // (d) Read-only bare repo -> internal_mirror, AND requireRemotePush: true fails fast
    const roYaml = [
      "name: readonly-goal",
      "mode: goal",
      `repo: ${readonlyBare}`,
      "device: cpu",
      "editable_paths: [README.md]",
      'build: "true"',
      "goals:",
      "  - id: g1",
      '    run: "true"',
    ].join("\n");
    const dryRo = await client.call("campaigns.dry_run", { yaml: roYaml });
    assert.equal(dryRo.gitCheck?.ok, true);
    assert.equal(dryRo.gitCheck?.readable, true);
    assert.equal(dryRo.gitCheck?.pushable, false);
    assert.equal(dryRo.gitCheck?.resolvedGitMode, "internal_mirror");
    assert.equal(dryRo.gitCheck?.pushCheckMethod, "local_fs");

    const cmpRoStrict = await client.call("campaigns.create", {
      name: "readonly-require-push",
      yaml: `${roYaml}\nrequire_remote_push: true\n`,
    });
    await assert.rejects(
      () => client.call("runs.start", { campaignId: cmpRoStrict.campaignId }),
      /push|remote_push|writable/i,
    );

    // (e) Unreadable repo -> dry_run.gitCheck.ok === false AND runs.start fails fast
    const badRepoYaml = [
      "name: missing-repo",
      "mode: goal",
      `repo: ${join(workRoot, "does-not-exist.git")}`,
      "device: cpu",
      "editable_paths: [README.md]",
      'build: "true"',
      "goals:",
      "  - id: g1",
      '    run: "true"',
    ].join("\n");
    const dryMissing = await client.call("campaigns.dry_run", { yaml: badRepoYaml });
    assert.equal(dryMissing.gitCheck?.ok, false);
    const cmpMissing = await client.call("campaigns.create", {
      name: "missing-repo",
      yaml: badRepoYaml,
    });
    await assert.rejects(
      () => client.call("runs.start", { campaignId: cmpMissing.campaignId }),
      /unreadable|preflight|accessible|git ls-remote|not appear to be a git repository/i,
    );

    // (f) Start internal_mirror run -> verify gitMode, gitPreflight.clonePath, /git/runs/:runId.git/* auth
    const cmpRo = await client.call("campaigns.create", {
      name: "readonly-mirror-run",
      yaml: roYaml,
    });
    const started = await client.call("runs.start", { campaignId: cmpRo.campaignId });
    const runGet = await client.call("runs.get", { runId: started.runId });
    assert.equal(runGet.gitMode, "internal_mirror");
    assert.equal(runGet.gitPreflight?.clonePath, `/git/runs/${started.runId}.git`);

    const runBarePath = resolveRunBareRepoPath(join(dataDir, "repos"), started.runId);
    await waitUntil(
      async () => {
        try {
          return (await git(["rev-parse", "--is-bare-repository"], runBarePath)) === "true";
        } catch {
          return false;
        }
      },
      6_000,
      "per-run bare repo initialized",
    );

    const readerGrant = await client.call("tokens.create", {
      label: "git-reader",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const noRunsGrant = await client.call("tokens.create", {
      label: "no-runs-read",
      principalKind: "operator_token",
      capabilities: ["machines:read"],
    });

    const okRefs = await fetch(
      `${rt.url}/git/runs/${started.runId}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${readerGrant.token}` } },
    );
    assert.equal(
      okRefs.status,
      200,
      "viewer with runs:read must fetch /git/runs/:runId.git/info/refs",
    );
    assert.ok((await okRefs.text()).includes("git-upload-pack"));

    const deniedScope = await fetch(
      `${rt.url}/git/runs/${started.runId}.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${noRunsGrant.token}` } },
    );
    assert.equal(deniedScope.status, 403, "token lacking runs:read must get 403");

    const deniedPush = await fetch(
      `${rt.url}/git/runs/${started.runId}.git/info/refs?service=git-receive-pack`,
      { headers: { authorization: `Bearer ${readerGrant.token}` } },
    );
    assert.equal(deniedPush.status, 403, "git-receive-pack must always be denied");

    // (g) runs.close triggers cleanupRunAlternates(runId) on real repos/cache/*.git
    const { readdir } = await import("node:fs/promises");
    const cacheDir = join(dataDir, "repos", "cache");
    const cacheRepos = (await readdir(cacheDir).catch(() => []))
      .filter((e) => e.endsWith(".git"))
      .map((e) => join(cacheDir, e));
    const firstCacheRepo = cacheRepos[0];
    assert.ok(firstCacheRepo, "ensureRunRepo must create shared cache mirror under repos/cache/");
    const beforeRefs = await git(["show-ref"], firstCacheRepo).catch(() => "");
    assert.ok(
      beforeRefs.includes(`refs/thermite/alternates/${started.runId}`),
      `expected keep ref before runs.close, got: ${beforeRefs}`,
    );

    await client.call("runs.close", { runId: started.runId, reason: "closing" });
    await waitUntil(
      async () => {
        const refs = await git(["show-ref"], firstCacheRepo).catch(() => "");
        return !refs.includes(`refs/thermite/alternates/${started.runId}`);
      },
      5_000,
      "cleanupRunAlternates removes refs/thermite/alternates/<runId>",
    );
  } finally {
    await chmod(readonlyBare, 0o755).catch(() => {});
    await chmod(join(readonlyBare, "refs"), 0o755).catch(() => {});
    await chmod(join(readonlyBare, "objects"), 0o755).catch(() => {});
    await rt.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. REQ-099 (Research): propose_research_question, Judge-Only AnswerGrade,
//    Pause-Safe Clock & research.wrap_up_requested Atomic Git Synthesis
// ---------------------------------------------------------------------------
test("REQ-099 (Research): propose_research_question Need, Judge-only AnswerGrade, pause-safe clock, and atomic Git synthesis before completion", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-p2-research-"));
  const sql = await createTestPgSql();
  const clock = new FakeClock(1_780_100_000_000);

  let workerRounds = 0;
  let proposedOnce = false;
  let allowReviewerSolid = false;

  const harness: HarnessPlugin = {
    id: "mock-research-p2",
    name: "Mock Research P2",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn() {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
            if (sub) {
              await sub.execute(
                {
                  finding: {
                    kind: "clean",
                    summary: allowReviewerSolid
                      ? "Reviewer verified verbatim source evidence"
                      : "Reviewer: insufficient depth yet",
                  },
                  answerGrade: allowReviewerSolid ? "solid" : "minimal",
                },
                { callId: `rev-${spec.sessionId}`, signal: new AbortController().signal },
              );
            }
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }
          if (spec.laneId === "synthesis") {
            yield {
              type: "text_delta",
              delta: "# Structured Synthesis\n\nAll primary findings verified.",
            } as HarnessEvent;
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }
          workerRounds += 1;
          if (!proposedOnce) {
            proposedOnce = true;
            const propTool = spec.tools.find((t) => t.name === "propose_research_question");
            assert.ok(propTool, "Research worker must receive propose_research_question tool");
            await propTool.execute(
              {
                text: "Does FP8 KV cache outperform INT4 on long-context recall?",
                rationale: "Follow-up quantization ablation",
              },
              { callId: "prop-q2", signal: new AbortController().signal },
            );
          }
          const recTool = spec.tools.find((t) => t.name === "record_hypothesis_round");
          if (recTool) {
            await recTool.execute(
              {
                decision: "support",
                certainty: "verified",
                settled: true,
                summary: `Worker evidence round ${workerRounds}`,
              },
              { callId: `hyp-r-${workerRounds}`, signal: new AbortController().signal },
            );
          }
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  // Standalone buildProposeResearchQuestionTool validation
  const proposedPayloads: unknown[] = [];
  const standaloneTool = buildProposeResearchQuestionTool({
    runId: "run_unit",
    proposedBy: "worker:hyp-1",
    getState: () => createInitialState(),
    dispatch: async (ev) => {
      proposedPayloads.push(ev);
      return { state: createInitialState(), effects: [] };
    },
  });
  await standaloneTool.execute(
    { text: "Unit question?", rationale: "Testing tool" },
    { callId: "c1", signal: new AbortController().signal },
  );
  assert.equal(proposedPayloads.length, 1);

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: createTestBus(),
    harness,
    wall: createWallToolsPlugin(),
    clock,
    clockTickMs: 80,
    trialPollMs: 40,
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "p2-model" }] });
      return new Response("not found", { status: 404 });
    },
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_git_cpu",
      name: "git-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    });
    const cmp = await client.call("campaigns.create", {
      name: "p2-research-full",
      yaml: [
        "name: p2-research-full",
        "mode: research",
        "objective: Evaluate KV cache quantization",
        "research:",
        "  min_duration_ms: 60000",
        "  target_grade: solid",
        "  questions:",
        "    - id: q1",
        "      text: Does INT4 KV cache preserve 99% accuracy?",
        "      target_grade: solid",
      ].join("\n"),
    });
    const started = await client.call("runs.start", { campaignId: cmp.campaignId });

    // 1. Non-blocking research_question_proposal Need
    await waitUntil(() =>
      Object.values(rt.server.record.getState().needs).some(
        (n) =>
          n.runId === started.runId &&
          n.kind === "research_question_proposal" &&
          n.status === "open",
      ),
    );
    const propNeed = Object.values(rt.server.record.getState().needs).find(
      (n) => n.runId === started.runId && n.kind === "research_question_proposal",
    );
    assert.ok(propNeed, "research_question_proposal Need must exist");
    assert.equal(
      rt.server.record.getState().runs[started.runId]?.status,
      "running",
      "research_question_proposal Need must be non-blocking",
    );

    // 2. Worker settled=true MUST NOT settle hypothesis when independent Reviewer graded minimal
    await waitUntil(
      () =>
        (rt.server.record.getState().runs[started.runId]?.hypotheses.q1?.history.length ?? 0) >= 1,
      6_000,
      "first research round recorded on q1",
    );
    assert.equal(
      rt.server.record.getState().runs[started.runId]?.hypotheses.q1?.status,
      "active",
      "Worker settled: true MUST NOT settle hypothesis",
    );

    // Approve proposed question -> appends to runs.get.researchQuestions
    await client.call("needs.resolve", {
      needId: propNeed.needId,
      resolution: "approve",
    });
    const afterApprove = await client.call("runs.get", { runId: started.runId });
    assert.equal(afterApprove.researchQuestions?.length, 2);

    // 3. Independent Reviewer grades both questions 'solid'
    allowReviewerSolid = true;
    await waitUntil(
      () => {
        const qs = rt.server.record.getState().runs[started.runId]?.researchQuestions;
        return Boolean(qs && qs.length === 2 && qs.every((q) => q.grade === "solid"));
      },
      6_000,
      () =>
        `independent Reviewer graded both questions solid (qs=${JSON.stringify(rt.server.record.getState().runs[started.runId]?.researchQuestions)}, hyps=${JSON.stringify(rt.server.record.getState().runs[started.runId]?.hypotheses)})`,
    );

    // 4. Pause-safe clock: paused time does NOT satisfy minDurationMs
    clock.advance(10_000);
    await client.call("runs.pause", { runId: started.runId, reason: "pause-clock-test" });
    clock.advance(120_000);
    await client.call("runs.resume", { runId: started.runId });
    await new Promise((r) => setTimeout(r, 180));
    const midRun = await client.call("runs.get", { runId: started.runId });
    assert.equal(midRun.status, "running", "Paused time must not satisfy minDurationMs wrap-up");
    assert.equal(midRun.researchProgressClock?.wrapUpRequestedAt, undefined);

    // 5. Advance active time past minDurationMs -> research.wrap_up_requested -> atomic Git synthesis -> completed
    clock.advance(55_000);
    await waitUntil(
      () => rt.server.record.getState().runs[started.runId]?.status === "completed",
      8_000,
      "research run completes after atomic Git synthesis",
    );
    await waitUntil(
      () => Boolean(rt.server.record.getState().runs[started.runId]?.handoffRef),
      6_000,
      "research run handoffRef recorded",
    );

    const finalRun = await client.call("runs.get", { runId: started.runId });
    assert.equal(finalRun.status, "completed");
    assert.ok(finalRun.researchProgressClock?.wrapUpRequestedAt);
    assert.ok(finalRun.handoffRef);

    const runRepo = resolveRunBareRepoPath(join(dataDir, "repos"), started.runId);
    const treeFiles = (await git(["ls-tree", "-r", "--name-only", "HEAD"], runRepo))
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const required of [
      "paper/README.md",
      "sources/index.json",
      "data/citations.jsonl",
      "data/ideas.jsonl",
      "handoff/campaign-output.v1.json",
    ]) {
      assert.ok(
        treeFiles.includes(required),
        `Research Git commit missing "${required}"; got: ${JSON.stringify(treeFiles)}`,
      );
    }
    assert.ok(treeFiles.some((f) => f.startsWith("paper/questions/")));
    assert.ok(treeFiles.some((f) => f.startsWith("notes/rounds/")));

    const handoff = JSON.parse(
      await git(["show", "HEAD:handoff/campaign-output.v1.json"], runRepo),
    ) as { schemaVersion?: string; sourceRunId?: string; mode?: string };
    assert.equal(handoff.schemaVersion, "thermite.handoff.v1");
    assert.equal(handoff.sourceRunId, started.runId);
    assert.equal(handoff.mode, "research");

    const kbItems = await client.call("kb.search", { query: started.runId });
    assert.ok(
      kbItems.hits.some(
        (it) =>
          (it.path ?? "").includes("handoff") ||
          it.title.toLowerCase().includes("handoff") ||
          it.snippet.includes("campaign-output.v1"),
      ),
      "Run completion must index CampaignHandoffV1 into KB",
    );
  } finally {
    await rt.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. REQ-099 (Hill-Climb & Handoff): secondaryMetrics Tiebreak, informationalMetrics,
//    score.target completion, opt-in limits.maxFailedAttempts & CampaignHandoffV1
// ---------------------------------------------------------------------------
test("REQ-099 (Hill-Climb): secondaryMetrics tiebreak, informationalMetrics zero-impact, score.target, opt-in maxFailedAttempts & CampaignHandoffV1", async () => {
  // Part A: Statistical judge secondaryMetrics tiebreaker & informationalMetrics zero-impact
  const judgeSec = createStatisticalJudgePlugin({
    direction: "max",
    secondaryMetrics: [
      { metric: "mem_mb", direction: "min" },
      { metric: "compile_ms", direction: "min" },
    ],
    informationalMetrics: [{ metric: "flops_pct" }],
  });

  // 1) Neutral primary + secondary improvement -> improve with reason: secondary_tiebreak:mem_mb
  const tiebreak = await judgeSec.evaluate({
    runId: "run_hc_unit",
    attemptId: "att_1",
    mode: "hill_climb",
    baselineMetrics: { b_0: 100, b_1: 100, b_2: 100, mem_mb: 500, compile_ms: 200, flops_pct: 50 },
    candidateMetrics: {
      c_0: 100,
      c_1: 100,
      c_2: 100,
      direction_max: 1,
      heldOutOk: 1,
      mem_mb: 420,
      compile_ms: 210,
      flops_pct: 99,
    },
  });
  assert.equal(
    tiebreak.verdict.outcome,
    "improve",
    `expected secondary tiebreak improve, got ${JSON.stringify(tiebreak.verdict)}`,
  );
  assert.equal(
    (tiebreak.verdict.details as { reason?: string } | undefined)?.reason,
    "secondary_tiebreak:mem_mb",
  );

  // 2) Primary regression NEVER overridden by secondaryMetrics improvement
  const primaryReg = await judgeSec.evaluate({
    runId: "run_hc_unit",
    attemptId: "att_2",
    mode: "hill_climb",
    baselineMetrics: { b_0: 100, b_1: 100.1, b_2: 99.9, mem_mb: 500 },
    candidateMetrics: {
      c_0: 80,
      c_1: 80.1,
      c_2: 79.9,
      direction_max: 1,
      heldOutOk: 1,
      mem_mb: 100,
    },
  });
  assert.equal(
    primaryReg.verdict.outcome,
    "regress",
    "secondaryMetrics must NEVER override primary regression",
  );

  // 3) Higher-priority secondary regression NOT overridden by lower-priority secondary improvement
  const secReg = await judgeSec.evaluate({
    runId: "run_hc_unit",
    attemptId: "att_3",
    mode: "hill_climb",
    baselineMetrics: { b_0: 100, b_1: 100, b_2: 100, mem_mb: 500, compile_ms: 200 },
    candidateMetrics: {
      c_0: 100,
      c_1: 100,
      c_2: 100,
      direction_max: 1,
      heldOutOk: 1,
      mem_mb: 600,
      compile_ms: 50,
    },
  });
  assert.notEqual(
    secReg.verdict.outcome,
    "improve",
    "higher-priority secondary regression must prevent tiebreak promotion",
  );

  // 4) informationalMetrics / tertiaryMetrics have ZERO verdict impact on neutral primary
  const judgeInfo = createStatisticalJudgePlugin({
    direction: "max",
    informationalMetrics: [{ metric: "code_lines" }],
  });
  const infoOnly = await judgeInfo.evaluate({
    runId: "run_hc_unit",
    attemptId: "att_4",
    mode: "hill_climb",
    baselineMetrics: { b_0: 100, b_1: 100, b_2: 100, code_lines: 1000 },
    candidateMetrics: {
      c_0: 100,
      c_1: 100,
      c_2: 100,
      direction_max: 1,
      heldOutOk: 1,
      code_lines: 10,
    },
  });
  assert.equal(infoOnly.verdict.outcome, "neutral");
  assert.equal(
    (infoOnly.verdict.details as { informationalMetrics?: Record<string, number> } | undefined)
      ?.informationalMetrics?.code_lines,
    10,
  );

  // Part B: E2E Hill-Climb score.target + CampaignHandoffV1 + opt-in maxFailedAttempts
  const workRoot = await mkdtemp(join(tmpdir(), "thermite-p2-hc-e2e-"));
  const dataDir = join(workRoot, "data");
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(workRoot, "hc-e2e-repo", {
    "kernel.c": "int speed(void) { return 10; }\n",
  });
  const baselineSha = await git(["rev-parse", "main"], bareRepo);

  let jobMode: "target" | "fail" = "target";
  let turnSeq = 0;

  const harness: HarnessPlugin = {
    id: "mock-hc-p2",
    name: "Mock HC P2",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: false,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(prompt) {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
            if (sub) {
              await sub.execute(
                { finding: { kind: "clean", summary: "auditor clean" } },
                { callId: `aud-${spec.sessionId}`, signal: new AbortController().signal },
              );
            }
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }
          turnSeq += 1;
          const wf = spec.tools.find((t) => t.name === "write_file");
          if (wf) {
            await wf.execute(
              { path: "kernel.c", content: `int speed(void) { return ${100 + turnSeq}; }\n` },
              { callId: `wf-${turnSeq}`, signal: new AbortController().signal },
            );
          }
          await submitWorkerTools(spec.tools, {
            summary: `hc edit ${turnSeq}`,
            prompt,
            instructions: spec.instructions,
            ...(jobMode === "fail"
              ? {
                  allowRegressionOverride: true,
                  overrideReason: "Testing Judge maxFailedAttempts handling on regressed candidate",
                }
              : {}),
            callIdPrefix: `p2-hc-${turnSeq}`,
          });
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  const runnerBus = createFakeRunnerBus({
    onDispatch: (mid, payload) => {
      const isCandidate = Boolean(
        payload.commitRef &&
          payload.commitRef !== baselineSha &&
          payload.commitRef !== "main" &&
          payload.commitRef !== "HEAD",
      );
      if (jobMode === "fail" && isCandidate) {
        return {
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          exitCode: 0,
          metrics: { primary: 5.0, values: [5.0, 5.0, 5.0, 5.0] },
        };
      }
      const val = isCandidate ? 25.0 : 10.0;
      return {
        jobId: payload.jobId,
        runId: payload.runId,
        machineId: mid,
        outcome: "ok",
        exitCode: 0,
        metrics: { primary: val, values: [val, val, val, val] },
      };
    },
  });

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: runnerBus.bus,
    harness,
    wall: createWallToolsPlugin(),
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    trialPollMs: 30,
    fetch: async () => Response.json({ data: [{ id: "p2-model" }] }),
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_git_cpu",
      name: "git-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    });
    await enrollTestMachine(rt, sql, {
      machineId: "mach_hc_cpu",
      name: "hc-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    });
    await runnerBus.emitHeartbeat({
      machineId: "mach_hc_cpu",
      at: Date.now(),
      bootId: "hc-boot-1",
      activeJobs: [],
      devices: [{ id: "cpu-0", drained: true }],
    });

    // 1) score.target completion + parentRunId / workflowGroupId + CampaignHandoffV1
    jobMode = "target";
    const cmpTarget = await client.call("campaigns.create", {
      name: "hc-target-achieved",
      yaml: [
        "name: hc-target-achieved",
        "mode: hill_climb",
        `repo: ${bareRepo}`,
        "device: cpu",
        "editable_paths: [kernel.c]",
        'build: "true"',
        'run: "echo 25.0"',
        "score:",
        "  metric: gflops",
        "  direction: max",
        "  target: 20.0",
        '  target_op: ">="',
      ].join("\n"),
    });
    const startedTarget = await client.call("runs.start", {
      campaignId: cmpTarget.campaignId,
      parentRunId: "run_parent_research_01",
      parentHandoffRef: "handoff/campaign-output.v1.json",
      workflowGroupId: "wf_auto_research_01",
    });
    await waitUntil(
      () => rt.server.record.getState().runs[startedTarget.runId]?.status === "completed",
      10_000,
      "hill_climb completes on score.target",
    );
    await waitUntil(
      () => Boolean(rt.server.record.getState().runs[startedTarget.runId]?.handoffRef),
      6_000,
      "handoffRef persisted on completion",
    );
    const targetView = await client.call("runs.get", { runId: startedTarget.runId });
    assert.equal(targetView.status, "completed");
    assert.equal(targetView.parentRunId, "run_parent_research_01");
    assert.equal(targetView.workflowGroupId, "wf_auto_research_01");
    assert.ok(targetView.handoffRef);

    const runRepo = resolveRunBareRepoPath(join(dataDir, "repos"), startedTarget.runId);
    const handoffJson = JSON.parse(
      await git(["show", "HEAD:handoff/campaign-output.v1.json"], runRepo),
    ) as { schemaVersion?: string; sourceRunId?: string };
    assert.equal(handoffJson.schemaVersion, "thermite.handoff.v1");
    assert.equal(handoffJson.sourceRunId, startedTarget.runId);

    // 2) Opt-in limits.maxFailedAttempts: 2 -> completes with max_failed_attempts_reached
    jobMode = "fail";
    const cmpMaxFail = await client.call("campaigns.create", {
      name: "hc-max-failed",
      yaml: [
        "name: hc-max-failed",
        "mode: hill_climb",
        `repo: ${bareRepo}`,
        "device: cpu",
        "editable_paths: [kernel.c]",
        'build: "false"',
        'run: "echo 1.0"',
        "score:",
        "  metric: gflops",
        "  direction: max",
        "limits:",
        "  max_failed_attempts: 2",
      ].join("\n"),
    });
    const startedMaxFail = await client.call("runs.start", { campaignId: cmpMaxFail.campaignId });
    await waitUntil(
      () => rt.server.record.getState().runs[startedMaxFail.runId]?.status === "completed",
      10_000,
      "hill_climb completes on limits.maxFailedAttempts=2",
    );
    assert.ok(
      (rt.server.record.getState().runs[startedMaxFail.runId]?.consecutiveFailedAttempts ?? 0) >= 2,
    );

    // 3) Default OFF (Tenet #7): omitting limits.maxFailedAttempts does NOT auto-complete after 3 failures
    const cmpNoCap = await client.call("campaigns.create", {
      name: "hc-no-default-fail-cap",
      yaml: [
        "name: hc-no-default-fail-cap",
        "mode: hill_climb",
        `repo: ${bareRepo}`,
        "device: cpu",
        "editable_paths: [kernel.c]",
        'build: "false"',
        'run: "echo 1.0"',
        "score:",
        "  metric: gflops",
        "  direction: max",
      ].join("\n"),
    });
    const startedNoCap = await client.call("runs.start", { campaignId: cmpNoCap.campaignId });
    await waitUntil(
      () =>
        (rt.server.record.getState().runs[startedNoCap.runId]?.consecutiveFailedAttempts ?? 0) >= 3,
      20_000,
      "3 consecutive failed attempts recorded without completing run",
    );
    assert.notEqual(
      rt.server.record.getState().runs[startedNoCap.runId]?.status,
      "completed",
      "Tenet #7: omitting limits.maxFailedAttempts must NEVER auto-complete a run",
    );
    await client.call("runs.close", { runId: startedNoCap.runId, reason: "test done" });
  } finally {
    await rt.close();
    await sql.end();
    await rm(workRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. REQ-099 (2-Mode System-1 JudgePlugin Seam + Dynamic loader.ts verifyJudge
//    & All 4 Fail-Closed Invariants)
// ---------------------------------------------------------------------------
test("REQ-099 (System-1 JudgePlugin): loader.ts verifyJudge + prejudge cascade + replace mode all 4 fail-closed invariants", async () => {
  const tmpPlugins = await mkdtemp(join(tmpdir(), "thermite-p2-s1-plugins-"));
  const sql = await createTestPgSql();
  const secrets = await createSecretsStore(sql, join(tmpPlugins, "master.key"));
  try {
    const passDir = join(tmpPlugins, "judge-s1-pass");
    const failDir = join(tmpPlugins, "judge-s1-fail");
    await mkdir(passDir, { recursive: true });
    await mkdir(failDir, { recursive: true });

    await writeFile(
      join(passDir, "plugin.json"),
      JSON.stringify({
        name: "judge-s1-pass",
        version: "1.0.0",
        description: "Passing S1 Judge",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0", control: "index.mjs" } },
      }),
      "utf8",
    );
    await writeFile(
      join(passDir, "index.mjs"),
      `export function setup(t) {
        t.registerJudge({
          id: "s1-verified-disk",
          version: "1.0.0",
          kind: "decision_s1",
          capabilities: { canWriteText: false },
          async evaluate() {
            return {
              verdict: { outcome: "pass", confidence: 0.96, rationale: "SECRET_RAW_TEXT" },
              judgePlugin: "s1-verified-disk",
              judgeVersion: "1.0.0",
            };
          },
          async calibrateAA() {
            return { ok: true, judgePlugin: "s1-verified-disk", judgeVersion: "1.0.0", sampleCount: 10, detail: "AA calibrated" };
          },
        });
      }\n`,
      "utf8",
    );

    await writeFile(
      join(failDir, "plugin.json"),
      JSON.stringify({
        name: "judge-s1-fail",
        version: "1.0.0",
        description: "Failing S1 Judge",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0", control: "index.mjs" } },
      }),
      "utf8",
    );
    await writeFile(
      join(failDir, "index.mjs"),
      `export function setup(t) {
        t.registerJudge({
          id: "s1-failed-aa-disk",
          version: "1.0.0",
          kind: "decision_s1",
          async evaluate() {
            return {
              verdict: { outcome: "pass", confidence: 0.99 },
              judgePlugin: "s1-failed-aa-disk",
              judgeVersion: "1.0.0",
            };
          },
          async calibrateAA() {
            return { ok: false, judgePlugin: "s1-failed-aa-disk", judgeVersion: "1.0.0", sampleCount: 10, detail: "AA rejected" };
          },
        });
      }\n`,
      "utf8",
    );

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unexpected callAction");
      },
    });
    await loadPluginFromDisk({
      pluginsDir: tmpPlugins,
      slug: "judge-s1-pass",
      pluginHost: host,
      sql,
      secrets,
    });
    await loadPluginFromDisk({
      pluginsDir: tmpPlugins,
      slug: "judge-s1-fail",
      pluginHost: host,
      sql,
      secrets,
    });

    // Invariant (d): passing calibrateAA -> verified; failing calibrateAA -> stays unverified
    assert.ok(host.getVerifiedJudge("s1-verified-disk"));
    assert.equal(host.getVerifiedJudge("s1-failed-aa-disk"), null);

    // Part B: Verify all 4 fail-closed invariants directly through evaluateSystem1Advisor
    const state: ControlState = createInitialState();
    const baseRun: RunState = {
      runId: "run_s1",
      campaignId: "cmp_s1",
      mode: "goal",
      status: "running",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      infraCrashStreak: 0,
      advisorsPaused: false,
      advisorLastAt: {},
      activeDirectives: [],
      pendingAudits: {},
      pendingRejudges: [],
      lanes: {},
      hypotheses: {},
    };
    const cleanAttempt: AttemptState = {
      attemptId: "att_clean",
      runId: "run_s1",
      laneId: "lane-1",
      commitRef: "refs/thermite/attempts/att_clean",
      summary: "clean candidate",
      status: "judged",
      verdicts: [],
      rejudges: [],
      verdict: {
        outcome: "pass",
        summary: "all goals passed",
        details: {
          goalChecks: [
            { id: "pub-1", passed: true, hidden: false },
            { id: "hid-1", passed: true, hidden: true, detail: "SECRET_HIDDEN_ORACLE" },
          ],
        },
      },
    };
    const hiddenFailedAttempt: AttemptState = {
      ...cleanAttempt,
      attemptId: "att_hidden_fail",
      verdict: {
        outcome: "fail",
        summary: "hidden failed",
        details: {
          hiddenPassed: false,
          goalChecks: [
            { id: "pub-1", passed: true, hidden: false },
            { id: "hid-1", passed: false, hidden: true },
          ],
        },
      },
    };

    let seenEvidence: Record<string, unknown> | undefined;
    let nextVerdict: Record<string, unknown> = {
      outcome: "pass",
      confidence: 0.95,
      rationale: "LEAKED_FREE_TEXT_RATIONALE",
    };
    let evalDelayMs = 0;
    let shouldThrow = false;

    const spyJudge: JudgePlugin = {
      id: "s1-spy",
      version: "1.0.0",
      kind: "decision_s1",
      capabilities: { canWriteText: false },
      async evaluate(ctx) {
        seenEvidence = ctx.evidence as Record<string, unknown> | undefined;
        if (evalDelayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, evalDelayMs);
            ctx.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new Error("aborted by System-1 timeout"));
            });
          });
        }
        if (shouldThrow) throw new Error("boom in s1 judge");
        return {
          verdict: nextVerdict as unknown as Awaited<
            ReturnType<JudgePlugin["evaluate"]>
          >["verdict"],
          judgePlugin: "s1-spy",
          judgeVersion: "1.0.0",
        };
      },
      async calibrateAA() {
        return {
          ok: true,
          judgePlugin: "s1-spy",
          judgeVersion: "1.0.0",
          sampleCount: 10,
          detail: "ok",
        };
      },
    };
    await host.load({
      manifest: {
        name: "spy-plugin",
        version: "1.0.0",
        description: "Spy S1 judge",
        license: "Apache-2.0",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup: (t) => {
        t.registerJudge(spyJudge);
      },
    });
    await host.verifyJudge("s1-spy");

    // Invariant (a): Zero-text strip when canWriteText === false + NEVER pass hiddenResults to reviewer
    const revPass = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "reviewer",
        targetId: "att_clean",
        reason: "goal_review",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "replace", target: "both", judgeId: "s1-spy" },
      pluginHost: host,
      targetAttempt: cleanAttempt,
      hiddenEvidence: "TOP_SECRET_HIDDEN_BENCHMARK",
    });
    assert.equal(revPass.handled, true);
    assert.equal(revPass.finding?.kind, "clean");
    assert.equal(
      revPass.summary?.includes("LEAKED_FREE_TEXT_RATIONALE"),
      false,
      "Invariant (a): canWriteText=false must structurally strip free text",
    );
    assert.equal(
      "hiddenResults" in (seenEvidence ?? {}),
      false,
      "Invariant (a): reviewer MUST NEVER receive evidence.hiddenResults",
    );
    assert.equal(
      JSON.stringify(seenEvidence).includes("SECRET_HIDDEN_ORACLE"),
      false,
      "Invariant (a): reviewer MUST NEVER receive hidden goalChecks",
    );

    // Auditor DOES receive hiddenResults
    await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_clean",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "replace", target: "both", judgeId: "s1-spy" },
      pluginHost: host,
      targetAttempt: cleanAttempt,
      hiddenEvidence: "AUDITOR_HIDDEN_EVIDENCE",
    });
    assert.ok("hiddenResults" in (seenEvidence ?? {}), "auditor must receive hiddenResults");

    // Invariant (b): Deterministic hidden failure overrides System-1 'pass' unconditionally
    const hidOverride = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_hidden_fail",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "replace", target: "auditor", judgeId: "s1-spy" },
      pluginHost: host,
      targetAttempt: hiddenFailedAttempt,
    });
    assert.equal(hidOverride.handled, true);
    assert.equal(hidOverride.finding?.kind, "defect");

    // Invariant (c) prejudge: uncertain band escalates; timeout escalates
    nextVerdict = { outcome: "pass", confidence: 0.5 };
    const preUncertain = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_clean",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: {
        mode: "prejudge",
        target: "auditor",
        judgeId: "s1-spy",
        failThreshold: 0.2,
        passThreshold: 0.8,
      },
      pluginHost: host,
      targetAttempt: cleanAttempt,
    });
    assert.equal(preUncertain.handled, false);
    assert.equal(preUncertain.escalated, true);

    nextVerdict = { outcome: "pass", confidence: 0.95 };
    evalDelayMs = 300;
    const preTimeout = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_clean",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "prejudge", target: "auditor", judgeId: "s1-spy" },
      pluginHost: host,
      targetAttempt: cleanAttempt,
      timeoutMs: 30,
    });
    assert.equal(preTimeout.handled, false);
    assert.equal(preTimeout.escalated, true);

    // Invariant (c) replace: timeout, NaN, throw, unverified -> ALL fail closed!
    const repTimeout = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_clean",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "replace", target: "auditor", judgeId: "s1-spy" },
      pluginHost: host,
      targetAttempt: cleanAttempt,
      timeoutMs: 30,
    });
    assert.equal(repTimeout.handled, true);
    assert.equal(repTimeout.finding?.kind, "defect");

    evalDelayMs = 0;
    nextVerdict = { outcome: "pass", confidence: Number.NaN };
    const repNaN = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "reviewer",
        targetId: "hyp-1",
        reason: "research_round_recorded",
        deadlineAt: Date.now() + 5_000,
      },
      run: { ...baseRun, mode: "research" },
      state,
      system1: { mode: "replace", target: "reviewer", judgeId: "s1-spy" },
      pluginHost: host,
    });
    assert.equal(repNaN.handled, true);
    assert.equal(repNaN.finding?.kind, "defect");
    assert.equal(repNaN.answerGrade, "unanswered");

    shouldThrow = true;
    const repThrow = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_clean",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "replace", target: "auditor", judgeId: "s1-spy" },
      pluginHost: host,
      targetAttempt: cleanAttempt,
    });
    assert.equal(repThrow.handled, true);
    assert.equal(repThrow.finding?.kind, "defect");
    shouldThrow = false;

    // Invariant (d): Unverified judge in replace mode fails closed
    const repUnverified = await evaluateSystem1Advisor({
      ef: {
        kind: "trigger_advisor",
        runId: "run_s1",
        role: "auditor",
        targetId: "att_clean",
        reason: "promotion_audit",
        deadlineAt: Date.now() + 5_000,
      },
      run: baseRun,
      state,
      system1: { mode: "replace", target: "auditor", judgeId: "s1-failed-aa-disk" },
      pluginHost: host,
      targetAttempt: cleanAttempt,
    });
    assert.equal(repUnverified.handled, true);
    assert.equal(repUnverified.finding?.kind, "defect");
    assert.match(repUnverified.summary ?? "", /calibrateAA|unverified|unavailable/i);
  } finally {
    await sql.end();
    await rm(tmpPlugins, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. REQ-100 (GOAL-18, GOAL-19): Goal guards, Per-Step timeoutMs/continueOnFail
//    & Lossless bootstrap.ts (reviewPanel, limits, watchPaths, pools, parallelism)
// ---------------------------------------------------------------------------
test("REQ-100: evalGoal enforces guards, buildGoalStepSpecs forwards timeoutMs/continueOnFail, and bootstrap.ts is lossless", async () => {
  // (a) evalGoal enforces guards when all goals pass
  const judge = createStatisticalJudgePlugin({
    guards: [{ metric: "vram_gb", op: "<=", value: 16 }],
  });
  const guardFail = await judge.evaluate({
    runId: "run_goal_guards",
    attemptId: "att_g1",
    mode: "goal",
    candidateMetrics: { verifiersPassed: 1, thresholdsPassed: 1, vram_gb: 22.5 },
  });
  assert.equal(guardFail.verdict.outcome, "fail");
  assert.match(guardFail.verdict.summary ?? "", /guards/i);
  const violations = (guardFail.verdict.details as { guardViolations?: unknown[] } | undefined)
    ?.guardViolations;
  assert.equal(violations?.length, 1);

  const guardPass = await judge.evaluate({
    runId: "run_goal_guards",
    attemptId: "att_g2",
    mode: "goal",
    candidateMetrics: { verifiersPassed: 1, thresholdsPassed: 1, vram_gb: 12.0 },
  });
  assert.equal(guardPass.verdict.outcome, "pass");
  assert.equal(judge.id, STATISTICAL_JUDGE_ID);

  // (b) buildGoalStepSpecs forwards per-step timeoutMs & continueOnFail
  const steps = buildGoalStepSpecs({
    build: "make -j",
    check: "pytest -q tests/unit",
    goals: [
      { id: "accuracy", run: "python eval.py", timeoutMs: 120_000, continueOnFail: true },
      {
        id: "latency",
        run: "python bench.py",
        metric: "p99_ms",
        timeoutMs: 30_000,
        continueOnFail: false,
      },
    ],
  });
  assert.deepEqual(
    steps.map((s) => ({
      id: s.id,
      kind: s.kind,
      timeoutMs: s.timeoutMs,
      continueOnFail: s.continueOnFail,
    })),
    [
      { id: "build", kind: "build", timeoutMs: undefined, continueOnFail: undefined },
      { id: "check", kind: "check", timeoutMs: undefined, continueOnFail: undefined },
      { id: "accuracy", kind: "goal", timeoutMs: 120_000, continueOnFail: true },
      { id: "latency", kind: "goal", timeoutMs: 30_000, continueOnFail: false },
    ],
  );

  // (c) Lossless bootstrap.ts: preserves reviewPanel, pools, parallelism, limits, watchPaths & emits ZERO Goal score:/cases:
  const origYaml = [
    "name: lossless-goal-bootstrap",
    "mode: goal",
    "repo: https://github.com/example/project.git",
    "device: cpu",
    "objective: Pass all compiler tests with zero regressions",
    "editable_paths: [src/]",
    "global_trigger_paths: [include/]",
    "review_panel: true",
    "limits:",
    "  timeout_ms: 90000",
    "  max_attempts: 25",
    "parallelism:",
    "  worker_lanes: 3",
    "resources:",
    "  pools:",
    "    - pool_id: cpu-pool",
    "      role: shared",
    "      cpu_cores: 4",
  ].join("\n");
  const parsedOrig = parseCampaignYaml(origYaml);
  assert.equal(
    parsedOrig.errors.length,
    0,
    `orig YAML errors: ${JSON.stringify(parsedOrig.errors)}`,
  );
  assert.ok(parsedOrig.manifest);

  const rendered = renderBootstrappedCampaignYaml(parsedOrig.manifest, {
    build: "cmake --build build",
    check: "ctest --output-on-failure -R unit",
    editablePaths: ["src/"],
    goals: [
      {
        id: "suite",
        run: "ctest --output-on-failure",
        timeoutMs: 45_000,
        continueOnFail: true,
        watchPaths: ["src/", "tests/"],
      },
    ],
    guards: [{ metric: "rss_mb", op: "<=", value: 1024 }],
    summary: "Bootstrapped goal checks",
    rationale: "Separated fast unit check from slow full suite with memory guard.",
  });
  assert.equal(/^\s*score:/m.test(rendered), false, "Goal bootstrap YAML must NEVER emit score:");
  assert.equal(/^\s*cases:/m.test(rendered), false, "Goal bootstrap YAML must NEVER emit cases:");
  assert.match(rendered, /review_panel:\s*true/);
  assert.match(rendered, /global_trigger_paths:/);
  assert.match(rendered, /watchPaths:/);
  assert.match(rendered, /parallelism:/);
  assert.match(rendered, /pools:/);
  assert.match(rendered, /timeoutMs: 45000/);
  assert.match(rendered, /continueOnFail: true/);

  const reparsed = parseCampaignYaml(rendered);
  assert.equal(
    reparsed.errors.length,
    0,
    `Rendered Goal bootstrap YAML must round-trip cleanly: ${JSON.stringify(reparsed.errors)}\n${rendered}`,
  );
  assert.equal(reparsed.manifest?.reviewPanel, true);
  assert.equal(reparsed.manifest?.parallelism?.workerLanes, 3);
  assert.equal(reparsed.manifest?.limits?.maxAttempts, 25);
  assert.equal(reparsed.manifest?.resources?.pools?.[0]?.poolId, "cpu-pool");
  assert.equal(reparsed.manifest?.goals?.[0]?.timeoutMs, 45_000);
  assert.equal(reparsed.manifest?.goals?.[0]?.continueOnFail, true);
  assert.deepEqual(reparsed.manifest?.goals?.[0]?.watchPaths, ["src/", "tests/"]);

  // (d) buildProposeSchema("goal") exposes limits, review_panel, watch_paths, timeout_ms & continue_on_fail
  const goalSchema = buildProposeSchema("goal", true, parsedOrig.manifest) as {
    properties?: Record<string, unknown>;
  };
  assert.ok(goalSchema.properties?.limits);
  assert.ok(goalSchema.properties?.review_panel);
  assert.equal(goalSchema.properties?.score, undefined);
  const goalsProp = goalSchema.properties?.goals as
    | { items?: { properties?: Record<string, unknown> } }
    | undefined;
  assert.ok(goalsProp?.items?.properties?.watch_paths);
  assert.ok(goalsProp?.items?.properties?.timeout_ms);
  assert.ok(goalsProp?.items?.properties?.continue_on_fail);
});

// ---------------------------------------------------------------------------
// 8. REQ-097 Regression: ensureLaneSpawned preserves entry.poolId when resuming
//    a single paused lane after audit_hold resolution
// ---------------------------------------------------------------------------
test("REQ-097 regression: ensureLaneSpawned preserves entry.poolId binding on single-lane resume", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "thermite-p2-pool-resume-"));
  const dataDir = join(workRoot, "data");
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(workRoot, "pool-resume-repo", {
    "app.c": "int f(void) { return 0; }\n",
  });

  let lane2WriteSeq = 0;
  let holdLane2Once = true;
  let lane1Release: (() => void) | null = null;

  const harness: HarnessPlugin = {
    id: "mock-pool-resume",
    name: "Mock Pool Resume",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: false,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(_prompt, turnOpts) {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
            if (sub) {
              const defect = spec.role === "auditor" && holdLane2Once;
              if (defect) holdLane2Once = false;
              await sub.execute(
                {
                  finding: defect
                    ? { kind: "defect", severity: "high", summary: "Hold lane-2 to pause it" }
                    : { kind: "clean", summary: "Clean on resumed lane-2" },
                },
                { callId: `aud-${spec.sessionId}`, signal: new AbortController().signal },
              );
            }
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }
          if (spec.laneId === "lane-1") {
            await new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              if (turnOpts?.signal?.aborted) {
                resolve();
                return;
              }
              turnOpts?.signal?.addEventListener("abort", onAbort, { once: true });
              lane1Release = () => {
                turnOpts?.signal?.removeEventListener("abort", onAbort);
                resolve();
              };
            });
            yield { type: "turn_end", stopReason: "cancelled" } as HarnessEvent;
            return;
          }
          lane2WriteSeq += 1;
          const wf = spec.tools.find((t) => t.name === "write_file");
          if (wf) {
            await wf.execute(
              { path: "app.c", content: `int f(void) { return ${lane2WriteSeq}; }\n` },
              { callId: `wf-l2-${lane2WriteSeq}`, signal: new AbortController().signal },
            );
          }
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: `lane2 edit ${lane2WriteSeq}`,
            prompt: _prompt,
            instructions: spec.instructions,
            callIdPrefix: `p2-l2-${lane2WriteSeq}`,
          });
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  const runnerBus = createFakeRunnerBus({
    onDispatch: (mid, payload) => {
      const isBaseline = payload.laneId === "epoch-baseline";
      return {
        jobId: payload.jobId,
        runId: payload.runId,
        machineId: mid,
        outcome: isBaseline ? "invalid" : "ok",
        exitCode: isBaseline ? 1 : 0,
        stepResults: (payload.steps ?? []).map((s) => ({
          id: s.id,
          kind: s.kind,
          outcome: isBaseline && s.kind === "goal" ? ("invalid" as const) : ("ok" as const),
          exitCode: isBaseline && s.kind === "goal" ? 1 : 0,
          durationMs: 5,
        })),
      };
    },
  });

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: runnerBus.bus,
    harness,
    wall: createWallToolsPlugin(),
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    trialPollMs: 30,
    fetch: async () => Response.json({ data: [{ id: "p2-model" }] }),
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    const machineId = "mach_pool_resume";
    await enrollTestMachine(rt, sql, {
      machineId,
      name: "pool-resume-cpu",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 8 }],
    });
    await runnerBus.emitHeartbeat({
      machineId,
      at: Date.now(),
      bootId: "pool-resume-boot-1",
      activeJobs: [],
      devices: [{ id: "cpu-0", drained: true }],
    });

    const cmp = await client.call("campaigns.create", {
      name: "pool-resume-goal",
      yaml: [
        "name: pool-resume-goal",
        "mode: goal",
        `repo: ${bareRepo}`,
        "device: cpu",
        "editable_paths: [app.c]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
        "parallelism:",
        "  worker_lanes: 2",
        "resources:",
        "  pools:",
        "    - pool_id: pool-a",
        "      role: shared",
        `      machine_id: ${machineId}`,
        "      cpu_cores: 2",
        "    - pool_id: pool-b",
        "      role: shared",
        `      machine_id: ${machineId}`,
        "      cpu_cores: 2",
      ].join("\n"),
    });
    const started = await client.call("runs.start", { campaignId: cmp.campaignId });

    // Wait for lane-2 to hit audit_hold and pause ONLY lane-2
    await waitUntil(
      () =>
        Object.values(rt.server.record.getState().needs).some(
          (n) =>
            n.runId === started.runId &&
            n.kind === "audit_hold" &&
            n.status === "open" &&
            n.scope.laneId === "lane-2",
        ) && rt.server.record.getState().runs[started.runId]?.lanes["lane-2"]?.status === "paused",
      8_000,
      "lane-2 paused by audit_hold",
    );

    const lane2DispatchesBefore = runnerBus.dispatched.filter(
      (d) => d.payload.runId === started.runId && d.payload.laneId === "lane-2",
    );
    assert.ok(lane2DispatchesBefore.length >= 1, "expected initial lane-2 job dispatch");
    assert.equal(
      lane2DispatchesBefore[0]?.payload.resourceLease?.poolId,
      "pool-b",
      "initial lane-2 dispatch must bind to pool-b",
    );

    // Allow lane-2's paused loop iteration to exit `existing.lanes` so needs.resolve
    // genuinely exercises `ensureLaneSpawned` -> `spawnLane(laneId, machineId, poolId)`.
    await new Promise((r) => setTimeout(r, 150));

    // Resolve audit_hold with decline -> invokes ensureLaneSpawned(runId, "lane-2")
    const holdNeed = Object.values(rt.server.record.getState().needs).find(
      (n) =>
        n.runId === started.runId &&
        n.kind === "audit_hold" &&
        n.status === "open" &&
        n.scope.laneId === "lane-2",
    );
    assert.ok(holdNeed);
    await client.call("needs.resolve", { needId: holdNeed.needId, resolution: "decline" });

    // Wait for resumed lane-2 to dispatch a new job and verify its poolId is STILL "pool-b"
    await waitUntil(
      () =>
        runnerBus.dispatched.filter(
          (d) => d.payload.runId === started.runId && d.payload.laneId === "lane-2",
        ).length > lane2DispatchesBefore.length,
      8_000,
      "resumed lane-2 dispatches follow-up job",
    );
    const lane2DispatchesAfter = runnerBus.dispatched.filter(
      (d) => d.payload.runId === started.runId && d.payload.laneId === "lane-2",
    );
    assert.equal(
      lane2DispatchesAfter.at(-1)?.payload.resourceLease?.poolId,
      "pool-b",
      "ensureLaneSpawned must preserve entry.poolId ('pool-b') on single-lane resume",
    );

    await client.call("runs.close", { runId: started.runId, reason: "regression test done" });
    if (lane1Release) (lane1Release as () => void)();
  } finally {
    await rt.close();
    await sql.end();
    await rm(workRoot, { recursive: true, force: true });
  }
});

test("13. REQ-097 regression: pool-only machine pinning, split judge/worker GPU deviceIds & per-slot CPU/RAM limits, and judge slot queueing", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "thermite-p2-pool-pin-"));
  const dataDir = join(workRoot, "data");
  const sql = await createTestPgSql();
  const bareRepo = await createLocalBareRepo(workRoot, "pool-pin-repo", {
    "app.c": "int f(void) { return 1; }\n",
  });

  // Lane-1 and Lane-2 both run worker_preview concurrently on cuda-1, then submit
  // to judge (cuda-0, exclusive, judgeConcurrency=1). Lane-1 holds cuda-0 open
  // while Lane-2 submits so Lane-2 must queue cleanly instead of crashing with
  // `Fractional admission rejected`.
  let releaseLane1Judge: (() => void) | null = null;
  const lane1JudgeHold = new Promise<void>((r) => {
    releaseLane1Judge = r;
  });
  let releasePreviewBarrier: (() => void) | null = null;
  const previewBarrier = new Promise<void>((r) => {
    releasePreviewBarrier = r;
  });
  let activePreviews = 0;
  let peakConcurrentPreviews = 0;
  let activeJudges = 0;
  let peakConcurrentJudges = 0;
  let completedLaneJudges = 0;
  const laneTurnCounts = new Map<string, number>();

  const harness: HarnessPlugin = {
    id: "p2-pool-pin-harness",
    name: "P2 Pool Pin Harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: false,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(_prompt, turnOpts) {
          const sig = turnOpts?.signal ?? new AbortController().signal;
          const laneId = spec.laneId ?? spec.sessionId;
          const n = (laneTurnCounts.get(laneId) ?? 0) + 1;
          laneTurnCounts.set(laneId, n);
          if (n > 1) {
            await new Promise<void>((resolve) => {
              if (sig.aborted) return resolve();
              sig.addEventListener("abort", () => resolve(), { once: true });
            });
            yield { type: "turn_end", stopReason: "cancelled" } as HarnessEvent;
            return;
          }
          // Write edit first, then call run_experiment (worker_preview) from BOTH lanes simultaneously, then submit_attempt!
          const writeTool = spec.tools.find((t) => t.name === "write_file");
          assert.ok(writeTool);
          await writeTool.execute(
            {
              path: "app.c",
              content: `int f(void) { return ${laneId === "lane-1" ? 2 : 3}; }\n`,
            },
            { callId: `wf-${laneId}`, signal: sig },
          );
          const previewTool = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(previewTool, `${laneId}: expected run_experiment tool`);
          await previewTool.execute(
            { goalId: "g1", build: true },
            { callId: `prev-${laneId}`, signal: sig },
          );
          const submitTool = spec.tools.find((t) => t.name === "submit_attempt");
          assert.ok(submitTool, `${laneId}: expected submit_attempt tool`);
          await submitTool.execute(
            { goalId: "g1", summary: `pool pin edit from ${laneId}` },
            { callId: `sub-${laneId}`, signal: sig },
          );
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };

  const runnerBus = createFakeRunnerBus({
    onDispatch: async (mid, payload) => {
      if (payload.executionRole === "worker_preview" || payload.kind === "worker_preview") {
        activePreviews += 1;
        peakConcurrentPreviews = Math.max(peakConcurrentPreviews, activePreviews);
        if (activePreviews >= 2 && releasePreviewBarrier) {
          releasePreviewBarrier();
        }
        await Promise.race([previewBarrier, new Promise((r) => setTimeout(r, 1_500))]);
        activePreviews -= 1;
        return {
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          exitCode: 0,
          stepResults: (payload.steps ?? []).map((s) => ({
            id: s.id,
            kind: s.kind,
            outcome: "ok" as const,
            exitCode: 0,
            durationMs: 5,
          })),
        };
      }
      if (payload.laneId === "epoch-baseline") {
        return {
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "invalid",
          exitCode: 1,
          stepResults: (payload.steps ?? []).map((s) => ({
            id: s.id,
            kind: s.kind,
            outcome: s.kind === "goal" ? ("invalid" as const) : ("ok" as const),
            exitCode: s.kind === "goal" ? 1 : 0,
            durationMs: 5,
          })),
        };
      }
      // Judge job from lane-1 or lane-2
      activeJudges += 1;
      peakConcurrentJudges = Math.max(peakConcurrentJudges, activeJudges);
      if (completedLaneJudges === 0) {
        // Hold first judge job open briefly so the second lane submits while cuda-0 is busy
        await Promise.race([lane1JudgeHold, new Promise((r) => setTimeout(r, 350))]);
      }
      activeJudges -= 1;
      completedLaneJudges += 1;
      return {
        jobId: payload.jobId,
        runId: payload.runId,
        machineId: mid,
        outcome: "invalid",
        exitCode: 1,
        stepResults: (payload.steps ?? []).map((s) => ({
          id: s.id,
          kind: s.kind,
          outcome: s.kind === "goal" ? ("invalid" as const) : ("ok" as const),
          exitCode: s.kind === "goal" ? 1 : 0,
          durationMs: 5,
        })),
      };
    },
  });

  const rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: runnerBus.bus,
    harness,
    wall: createWallToolsPlugin(),
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    trialPollMs: 30,
    fetch: async () => Response.json({ data: [{ id: "p2-model" }] }),
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });
    const twoGpuDevices = (): readonly DeviceInfo[] => [
      {
        id: "cpu-0",
        kind: "cpu",
        name: "Xeon 8c",
        cpuCores: 8,
        memoryBytes: 101_187_227_648,
      },
      {
        id: "cuda-0",
        kind: "cuda",
        name: "V100-32GB",
        memoryBytes: 34_359_738_368,
        capabilities: ["cuda", "gpu"],
        fractionalCapabilities: {
          supported: true,
          modes: ["exclusive", "unisolated_time_slice"],
          minMilliShare: 100,
        },
      },
      {
        id: "cuda-1",
        kind: "cuda",
        name: "V100-32GB",
        memoryBytes: 34_359_738_368,
        capabilities: ["cuda", "gpu"],
        fractionalCapabilities: {
          supported: true,
          modes: ["exclusive", "unisolated_time_slice"],
          minMilliShare: 100,
        },
      },
    ];

    const machA = "mach_gpu_a";
    const machB = "mach_gpu_b";
    await enrollTestMachine(rt, sql, {
      machineId: machA,
      name: "gpu-node-a",
      devices: twoGpuDevices(),
    });
    await enrollTestMachine(rt, sql, {
      machineId: machB,
      name: "gpu-node-b",
      devices: twoGpuDevices(),
    });
    // Simulate an active background prewarm job on machA so an unpinned scheduler
    // sorting by activeJobs.length would mistakenly pick idle machB!
    await runnerBus.emitHeartbeat({
      machineId: machA,
      at: Date.now(),
      bootId: "boot-a-1",
      activeJobs: ["artifact_op:prewarm:bg"],
      devices: [
        { id: "cpu-0", drained: true },
        { id: "cuda-0", drained: true },
        { id: "cuda-1", drained: true },
      ],
    });
    await runnerBus.emitHeartbeat({
      machineId: machB,
      at: Date.now(),
      bootId: "boot-b-1",
      activeJobs: [],
      devices: [
        { id: "cpu-0", drained: true },
        { id: "cuda-0", drained: true },
        { id: "cuda-1", drained: true },
      ],
    });

    const cmp = await client.call("campaigns.create", {
      name: "pool-pin-split-gpu",
      yaml: [
        "name: pool-pin-split-gpu",
        "mode: goal",
        `repo: ${bareRepo}`,
        "device: cuda",
        "editable_paths: [app.c]",
        'build: "true"',
        "goals:",
        "  - id: g1",
        '    run: "true"',
        "resources:",
        "  pools:",
        "    - pool_id: judge-a",
        "      role: judge",
        `      machine_id: ${machA}`,
        "      device_ids: [cuda-0]",
        "      cpu_cores: 4",
        "      memory_mb: 57344",
        "      isolation_preference: exclusive",
        "    - pool_id: worker-a",
        "      role: worker",
        `      machine_id: ${machA}`,
        "      device_ids: [cuda-1]",
        "      cpu_cores: 4",
        "      memory_mb: 36864",
        "      isolation_preference: time_slice",
        "parallelism:",
        "  worker_lanes: 2",
        "  judge_concurrency: 1",
        "  worker_demand:",
        "    gpu_share: 0.5",
        "  judge_demand:",
        "    gpu_share: 1",
        "    exclusive_device: true",
      ].join("\n"),
    });

    const started = await client.call("runs.start", { campaignId: cmp.campaignId });
    await waitUntil(
      () => completedLaneJudges >= 2,
      20_000,
      () => {
        const st = rt.server.record.getState();
        const r = st.runs[started.runId];
        return `both lane judge jobs complete (completed=${completedLaneJudges}, activePreviews=${activePreviews}, peakPreviews=${peakConcurrentPreviews}, activeJudges=${activeJudges}, runStatus=${r?.status}, dispatched=${JSON.stringify(runnerBus.dispatched.map((d) => ({ mid: d.machineId, lane: d.payload.laneId, kind: d.payload.kind, dev: d.payload.deviceIds, lease: d.payload.resourceLease })))}, needs=${JSON.stringify(Object.values(st.needs))}, attempts=${JSON.stringify(Object.values(st.attempts).map((a) => ({ id: a.attemptId, lane: a.laneId, status: a.status, summary: a.summary })))})`;
      },
    );

    const runDetail = await client.call("runs.get", { runId: started.runId });
    assert.equal(
      runDetail.assignedMachineName,
      "gpu-node-a",
      "pool-only run must report pinned machine gpu-node-a, not gpu-node-b",
    );

    const runDispatches = runnerBus.dispatched.filter((d) => d.payload.runId === started.runId);
    assert.ok(
      runDispatches.length >= 5,
      `expected baseline + 2 previews + 2 judges, got ${runDispatches.length}`,
    );
    for (const d of runDispatches) {
      assert.equal(
        d.machineId,
        machA,
        `every job (${d.payload.laneId}/${d.payload.kind}) must run on pinned machA, never idle machB`,
      );
    }

    const baselineDisp = runDispatches.find((d) => d.payload.laneId === "epoch-baseline");
    assert.ok(baselineDisp, "expected epoch-baseline dispatch");
    assert.deepEqual(baselineDisp.payload.deviceIds, ["cuda-0"]);
    assert.equal(baselineDisp.payload.resourceLease?.poolId, "judge-a");

    const previewDisps = runDispatches.filter(
      (d) => d.payload.kind === "worker_preview" || d.payload.executionRole === "worker_preview",
    );
    assert.equal(previewDisps.length, 2, "expected 2 worker_preview dispatches");
    for (const p of previewDisps) {
      assert.deepEqual(p.payload.deviceIds, ["cuda-1"]);
      assert.equal(p.payload.resourceLease?.poolId, "worker-a");
      assert.equal(p.payload.resourceLease?.gpuMilliShare, 500);
      assert.equal(p.payload.resourceLease?.cpuCores, 2);
      assert.equal(p.payload.resourceLease?.memoryMb, 18432);
      assert.equal(p.payload.limits?.cpuCores, 2);
      assert.equal(p.payload.limits?.memoryMb, 18432);
    }
    assert.equal(
      peakConcurrentPreviews,
      2,
      "both 0.5-share worker_preview jobs must run concurrently on cuda-1",
    );

    const judgeDisps = runDispatches.filter(
      (d) =>
        d.payload.laneId !== "epoch-baseline" &&
        d.payload.kind !== "worker_preview" &&
        d.payload.executionRole !== "worker_preview",
    );
    assert.equal(judgeDisps.length, 2, "expected 2 queued judge dispatches");
    for (const j of judgeDisps) {
      assert.deepEqual(j.payload.deviceIds, ["cuda-0"]);
      assert.equal(j.payload.resourceLease?.poolId, "judge-a");
      assert.equal(j.payload.resourceLease?.gpuMilliShare, 1000);
      assert.equal(j.payload.resourceLease?.exclusive, true);
      assert.equal(j.payload.resourceLease?.cpuCores, 4);
      assert.equal(j.payload.resourceLease?.memoryMb, 57344);
      assert.equal(j.payload.limits?.cpuCores, 4);
      assert.equal(j.payload.limits?.memoryMb, 57344);
    }
    assert.equal(
      peakConcurrentJudges,
      1,
      "exclusive judge pool (judgeConcurrency=1) must serialize judge jobs on cuda-0 without aborting",
    );

    const abortedAttempts = Object.values(rt.server.record.getState().attempts).filter(
      (a) => a.runId === started.runId && a.status === "aborted",
    );
    assert.equal(
      abortedAttempts.length,
      0,
      `second lane must queue cleanly behind judge slot, not abort: ${JSON.stringify(abortedAttempts)}`,
    );

    await client.call("runs.close", { runId: started.runId, reason: "pool pin regression done" });
    if (releaseLane1Judge) (releaseLane1Judge as () => void)();
    if (releasePreviewBarrier) (releasePreviewBarrier as () => void)();
  } finally {
    await rt.close();
    await sql.end();
    await rm(workRoot, { recursive: true, force: true });
  }
});
