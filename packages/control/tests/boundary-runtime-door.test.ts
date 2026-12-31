import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import {
  type CampaignManifest,
  CORE_ACTIONS,
  type ControlState,
  createDoorExecutor,
  createInitialState,
  type DomainEvent,
  type HarnessEvent,
  type HarnessPlugin,
  type MachineState,
  type PolicyGrant,
  parseCampaignYaml,
  reduce,
  SAFE_BUILD_CACHE_VOLUME_RE,
  type WallBoundary,
} from "@thermite/core";
import { type JobDispatchPayload, parseJobResultMessage } from "../src/bus/index.ts";
import { createControlDoor } from "../src/door/handlers.ts";
import { getLocalHostStatus } from "../src/door/local-host.ts";
import { EXAMPLES } from "../src/door/portal.ts";
import { createRestHandler } from "../src/door/rest.ts";
import { createKbBridge } from "../src/engine/kb-bridge.ts";
import { createKnowledgeStore } from "../src/kb/index.ts";
import { createNotebookSessionManager } from "../src/plugins/notebooks/src/session-manager.ts";
import { createNotebooksStore } from "../src/plugins/notebooks/src/store.ts";
import { createThermyDoorBridge } from "../src/plugins/thermy/src/door-bridge.ts";
import { type ControlRecord, createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createPluginSql } from "../src/record/pg.ts";
import {
  bootControlRuntime,
  buildCacheVolumeNameForEpoch,
  buildJobCacheMounts,
  buildJobSecurityEnvelope,
  checkRunnerVersionForRuntimeFeatures,
  explainNoMachine,
  formatRecentRunnerFeedback,
  type JobSecurityEnvelopeInput,
  selectEligibleMachinesForRun,
  sortMachinesByLoad,
  toKbBridgeRole,
} from "../src/runtime.ts";
import { createControlServer } from "../src/server.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);
const OWNER_GRANT = (): PolicyGrant => ({
  id: "g-owner",
  label: "owner",
  grantedBy: "owner:bnd",
  principalKind: "owner_session",
  capabilities: ["*"],
  scope: {},
});
const AUTH = () => ({ principalId: "owner:bnd", grant: OWNER_GRANT(), nowMs: Date.now() });
const CLEAN_ADVISOR = JSON.stringify({
  finding: { kind: "clean", severity: "low", summary: "Audit clean" },
  directives: [],
});

async function waitFor(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function mkMachine(o: Partial<MachineState> & { machineId: string }): MachineState {
  return {
    machineId: o.machineId,
    status: o.status ?? "online",
    wallPlugin: o.wallPlugin ?? "wall-container",
    wallVersion: o.wallVersion ?? "1.0.0",
    ...(o.wallBoundary ? { wallBoundary: o.wallBoundary } : {}),
    wallPassed: o.wallPassed ?? true,
    degraded: o.degraded ?? false,
    telemetry: o.telemetry ?? [],
    infraCrashStreak: o.infraCrashStreak ?? 0,
    devices: o.devices ?? [
      { id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 8, memoryBytes: 16 * 1024 ** 3 },
    ],
    activeJobs: o.activeJobs ?? [],
    ...(o.runnerVersion ? { runnerVersion: o.runnerVersion } : {}),
    ...(o.runtimeCapabilities ? { runtimeCapabilities: o.runtimeCapabilities } : {}),
    enrolledAt: o.enrolledAt ?? 1000,
  };
}

async function enrollViaDoor(
  door: ReturnType<typeof createControlDoor>,
  record: ControlRecord,
  o: {
    name: string;
    wallPlugin?: string;
    wallBoundary?: WallBoundary;
    caps?: MachineState["runtimeCapabilities"];
    artifacts?: readonly string[];
  },
): Promise<string> {
  const wallPlugin = o.wallPlugin ?? "wall-container";
  const wallBoundary = o.wallBoundary ?? (wallPlugin === "wall-host" ? "app" : "container");
  const tok = await door.execute("machines.token_create", { label: o.name }, AUTH());
  const enr = await door.execute(
    "machines.enroll",
    {
      token: tok.token,
      publicKey: createUser().getPublicKey(),
      name: o.name,
      wallPlugin,
      wallVersion: "1.0.0",
      wallBoundary,
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
    },
    AUTH(),
  );
  await record.dispatch({
    type: "machine.wall_checked",
    machineId: enr.machineId,
    passed: true,
    proofDigest: "sha256:ok",
    wallBoundary,
  });
  if (o.caps || o.artifacts) {
    await record.dispatch({
      type: "machine.heartbeat",
      machineId: enr.machineId,
      devices: [{ id: "cpu-0", drained: true }],
      activeJobs: [],
      ...(o.caps ? { runtimeCapabilities: o.caps } : {}),
      ...(o.artifacts
        ? {
            artifacts: o.artifacts.map((name) => ({
              name,
              kind: "dir" as const,
              available: true,
            })),
          }
        : {}),
    });
  }
  return enr.machineId;
}

async function initBareRepo(root: string, name: string, files: Record<string, string>) {
  const [bare, work] = [path.join(root, `${name}.git`), path.join(root, `${name}-src`)];
  await fs.mkdir(work, { recursive: true });
  await execFileAsync("git", ["init", "--bare", bare]);
  await execFileAsync("git", ["init", work]);
  await execFileAsync("git", ["-C", work, "config", "user.email", "t@example.com"]);
  await execFileAsync("git", ["-C", work, "config", "user.name", "Test"]);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(work, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, "utf8");
  }
  await execFileAsync("git", ["-C", work, "add", "."]);
  await execFileAsync("git", ["-C", work, "commit", "-m", "init"]);
  await execFileAsync("git", ["-C", work, "push", bare, "HEAD:refs/heads/main"]);
  await execFileAsync("git", ["--git-dir", bare, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const { stdout } = await execFileAsync("git", ["--git-dir", bare, "rev-parse", "HEAD"]);
  return { bare, work, headSha: stdout.trim() };
}

function makeStubHarness(
  onWorker: (spec: Parameters<HarnessPlugin["openSession"]>[0]) => Promise<string>,
): HarnessPlugin {
  return {
    id: "harness-bnd-test",
    name: "harness-bnd-test",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: true,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(_p, turnOpts): AsyncIterable<HarnessEvent> {
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" };
            return;
          }
          const out = spec.role === "worker" ? await onWorker(spec) : CLEAN_ADVISOR;
          if (out) yield { type: "text_delta", delta: out };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st-bnd", mode: "live" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("Boundary hardening: runtime, Door, REST, notebooks & Thermy (REQ-196..200)", () => {
  test("W1 (B1, Q2A): pre-headroom non-spillover, pools[*].machineId pinning, explainNoMachine & solo wall-host fallback", () => {
    const hostIdle = mkMachine({
      machineId: "m-host",
      wallPlugin: "wall-host",
      wallBoundary: "app",
      devices: [
        { id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 16, memoryBytes: 32 * 1024 ** 3 },
      ],
    });
    const isoBusy = mkMachine({
      machineId: "m-iso",
      wallPlugin: "wall-container",
      wallBoundary: "container",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4, memoryBytes: 8 * 1024 ** 3 }],
      activeJobs: ["job-busy"],
    });
    const seeded = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-other",
        campaignId: "cmp-other",
        mode: "goal",
        devicePool: "cpu",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-iso", cpuCores: 4, memoryMb: 8_192 }] },
        },
      },
      1000,
    ).state;
    const mixed: ControlState = { ...seeded, machines: { "m-host": hostIdle, "m-iso": isoBusy } };
    const req = { cpuCores: 4, memoryMb: 4_096 };
    // Even with m-iso at 0 headroom and m-host idle, unpinned runs MUST NOT spill onto wall-host
    assert.deepEqual(selectEligibleMachinesForRun(mixed, "cpu", req), []);
    assert.equal(sortMachinesByLoad([hostIdle, isoBusy], mixed)[0]?.machineId, "m-iso");
    assert.match(explainNoMachine(mixed, "cpu", req), /wall-host/i);
    // Explicit pin via resources.machines OR resources.pools[*].machineId unlocks wall-host
    const pinIds = (r: Parameters<typeof selectEligibleMachinesForRun>[2]) =>
      selectEligibleMachinesForRun(mixed, "cpu", r).map((m) => m.machineId);
    assert.deepEqual(pinIds({ ...req, machines: [{ machineId: "m-host" }] }), ["m-host"]);
    assert.deepEqual(
      pinIds({ ...req, pools: [{ poolId: "p-h", role: "worker", machineId: "m-host" }] }),
      ["m-host"],
    );
    // Solo wall-host cluster (e.g., macOS laptop) keeps working cleanly
    const solo: ControlState = { ...createInitialState(), machines: { "m-host": hostIdle } };
    assert.deepEqual(
      selectEligibleMachinesForRun(solo, "cpu", req).map((m) => m.machineId),
      ["m-host"],
    );
  });

  test("W1 (B1): notebooks startKernel prefers isolated machines over wall-host unless pinned or solo", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const store = createNotebooksStore(await createPluginSql(sql, "notebooks"));
      await store.init();
      const host = mkMachine({
        machineId: "mac-host",
        wallPlugin: "wall-host",
        wallBoundary: "app",
        runtimeCapabilities: { notebooksSupported: true },
      });
      const iso = mkMachine({
        machineId: "linux-iso",
        wallPlugin: "wall-container",
        wallBoundary: "container",
        activeJobs: ["j1", "j2"],
        runtimeCapabilities: { notebooksSupported: true },
      });
      const mixed: ControlState = {
        ...createInitialState(),
        machines: { "mac-host": host, "linux-iso": iso },
      };
      const mgr = createNotebookSessionManager(store, { getState: () => mixed });
      assert.equal((await mgr.startKernel(OWNER_GRANT(), "owner:nb", {})).machineId, "linux-iso");
      assert.equal(
        (await mgr.startKernel(OWNER_GRANT(), "owner:nb", { machineId: "mac-host" })).machineId,
        "mac-host",
      );
      const solo: ControlState = { ...createInitialState(), machines: { "mac-host": host } };
      const sMgr = createNotebookSessionManager(store, { getState: () => solo });
      assert.equal((await sMgr.startKernel(OWNER_GRANT(), "owner:nb", {})).machineId, "mac-host");
    } finally {
      await sql.end();
    }
  });

  test("W1 (B1, Q1A): wallBoundary & allowHostHiddenInputs wire through Door, dry_run runtimeWarnings, and Linux container-first defaults", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bnd-w1-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const door = createControlDoor({
        record,
        sql,
        natsUrl: "nats://127.0.0.1:4222",
        dataDir: path.join(tmp, "data"),
      });
      const hostMid = await enrollViaDoor(door, record, {
        name: "h1",
        wallPlugin: "wall-host",
        caps: { allowHostHiddenInputs: true },
      });
      const recM = (await door.execute("machines.list", {}, AUTH())).machines.find(
        (m) => m.machineId === hostMid,
      );
      assert.equal(recM?.wallBoundary, "app");
      assert.equal(recM?.runtimeCapabilities?.allowHostHiddenInputs, true);

      const yaml =
        'name: hw\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals: [{ id: g1, run: "true" }]\n';
      assert.ok(
        (await door.execute("campaigns.dry_run", { yaml }, AUTH())).runtimeWarnings?.some((w) =>
          /wall-host/i.test(w),
        ),
      );
      // A failed-self-test container runner must NOT classify as isolated or suppress wall-host warnings
      const badTok = await door.execute("machines.token_create", { label: "c-unverified" }, AUTH());
      const badEnr = await door.execute(
        "machines.enroll",
        {
          token: badTok.token,
          publicKey: createUser().getPublicKey(),
          name: "c-unverified",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          wallBoundary: "container",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
        },
        AUTH(),
      );
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: badEnr.machineId,
        passed: false,
        proofDigest: "sha256:bad",
        wallBoundary: "container",
      });
      assert.ok(
        (await door.execute("campaigns.dry_run", { yaml }, AUTH())).runtimeWarnings?.some((w) =>
          /wall-host/i.test(w),
        ),
        "failed-self-test container machine must not suppress wall-host dry_run warning",
      );
      await enrollViaDoor(door, record, { name: "c1" });
      assert.ok(
        !((await door.execute("campaigns.dry_run", { yaml }, AUTH())).runtimeWarnings ?? []).some(
          (w) => /wall-host/i.test(w),
        ),
      );

      const lhDir = path.join(tmp, "lh");
      await fs.mkdir(lhDir, { recursive: true });
      const checkLh = async (obj: Record<string, unknown>, exp: string) => {
        await fs.writeFile(
          path.join(lhDir, "local-host.json"),
          JSON.stringify({ hostname: "dev", arch: "x64", devices: [], ...obj }),
        );
        assert.equal(
          (await getLocalHostStatus({ sql, record, dataDir: lhDir, canManage: true })).host
            ?.wallMode,
          exp,
        );
      };
      await checkLh({ platform: "linux" }, "container");
      await checkLh({ platform: "darwin" }, "host");
      await checkLh({ platform: "linux", wallMode: "host" }, "host");
      assert.equal(
        (EXAMPLES["machines.local_host_configure"] as { wall?: string } | undefined)?.wall,
        "container",
      );
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("W2 (B2, B4, Q4B): buildJobSecurityEnvelope enforces hiddenArtifactMounts, multi-provider artifactPrepTokens, wall-host refusal, target collision & w/j cache domains", async () => {
    const mf = parseCampaignYaml(
      'name: env\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  image: alpine:3.20\n  mounts: [{ artifact: pub-ds, target: /data/pub, provider: prov-a }]\njudge:\n  hidden:\n    mounts: [{ artifact: hid-ds, target: /data/hid, provider: prov-b }]\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;
    const iso = mkMachine({
      machineId: "iso-1",
      wallPlugin: "wall-container",
      wallBoundary: "container",
    });
    const hostDeny = mkMachine({
      machineId: "host-1",
      wallPlugin: "wall-host",
      wallBoundary: "app",
    });
    const hostOk = mkMachine({
      machineId: "host-2",
      wallPlugin: "wall-host",
      wallBoundary: "app",
      runtimeCapabilities: { allowHostHiddenInputs: true },
    });
    const mkIn = (over: Partial<JobSecurityEnvelopeInput> = {}): JobSecurityEnvelopeInput => ({
      jobId: "j-1",
      runId: "r-1",
      judgeEpoch: 1,
      manifest: mf,
      snapshot: null,
      targetMachine: iso,
      executionRole: "judge",
      isCleanRoom: false,
      includeHidden: true,
      timeoutMs: 30_000,
      controlBaseUrl: "http://127.0.0.1:8800",
      ...over,
    });

    // 1. All 5 ExecutionRoles cache domains + SAFE_BUILD_CACHE_VOLUME_RE + labels
    const plain = { ...mf, judge: undefined };
    const [wc] = buildJobCacheMounts(plain, "run-abc", 2, false, {
      executionRole: "worker_preview",
    });
    const [jc] = buildJobCacheMounts(plain, "run-abc", 2, false, { executionRole: "judge" });
    const [bc] = buildJobCacheMounts(plain, "run-abc", 2, false, { executionRole: "baseline" });
    assert.ok(wc && jc && bc);
    assert.notEqual(wc.volumeName, jc.volumeName);
    assert.equal(jc.volumeName, bc.volumeName);
    assert.match(wc.volumeName, SAFE_BUILD_CACHE_VOLUME_RE);
    assert.match(jc.volumeName, SAFE_BUILD_CACHE_VOLUME_RE);
    assert.equal(wc.labels?.["thermite.cache_domain"], "worker");
    assert.equal(jc.labels?.["thermite.cache_domain"], "judge");
    assert.equal(wc.labels?.["thermite.lane"], undefined);
    assert.deepEqual(
      buildJobCacheMounts(plain, "run-abc", 2, false, { executionRole: "prepare" }),
      [],
    );
    assert.deepEqual(
      buildJobCacheMounts(plain, "run-abc", 2, false, { executionRole: "clean_room" }),
      [],
    );
    const wVol = buildCacheVolumeNameForEpoch("run-abc", 2, "primary", "w");
    const jVol = buildCacheVolumeNameForEpoch("run-abc", 2, "primary", "j");
    assert.notEqual(wVol, jVol);
    assert.ok(
      wVol.endsWith(
        `-w-${createHash("sha256").update(["run-abc", "2", "worker", "primary"].join("\0")).digest("hex").slice(0, 12)}`,
      ),
      "worker volume digest must hash full domain label 'worker' matching runner",
    );
    assert.ok(
      jVol.endsWith(
        `-j-${createHash("sha256").update(["run-abc", "2", "judge", "primary"].join("\0")).digest("hex").slice(0, 12)}`,
      ),
      "judge volume digest must hash full domain label 'judge' matching runner",
    );

    // 2. Judge envelope: logical hiddenArtifactMounts + multi-provider artifactPrepTokens + stripCache
    const issued: string[] = [];
    const envJ = await buildJobSecurityEnvelope(
      mkIn({
        issueArtifactPrepToken: async (pid) => {
          issued.push(pid);
          return `tok-${pid}`;
        },
      }),
    );
    assert.equal(envJ.ok, true);
    if (envJ.ok) {
      assert.deepEqual(issued.sort(), ["prov-a", "prov-b"]);
      assert.deepEqual(envJ.runtime?.hiddenArtifactMounts, [
        { artifact: "hid-ds", target: "/data/hid", provider: "prov-b" },
      ]);
      assert.deepEqual(envJ.runtime?.artifactPrepTokens, {
        "prov-a": "tok-prov-a",
        "prov-b": "tok-prov-b",
      });
      assert.equal(envJ.runtime?.artifactPrepToken, undefined);
      assert.equal(envJ.stripCache, true);
      assert.deepEqual(envJ.cacheMounts, []);
      assert.equal(envJ.runtime?.buildCache, undefined);
    }

    // 3. Single-provider sets BOTH artifactPrepTokens + scalar artifactPrepToken + controlUrl
    assert.ok(mf.runtime);
    const envOne = await buildJobSecurityEnvelope(
      mkIn({
        manifest: { ...mf, runtime: { ...mf.runtime, mounts: undefined } },
        executionRole: "clean_room",
        isCleanRoom: true,
        issueArtifactPrepToken: async (pid) => `tok-${pid}`,
      }),
    );
    assert.equal(envOne.ok, true);
    if (envOne.ok) {
      assert.equal(envOne.runtime?.artifactPrepToken, "tok-prov-b");
      assert.deepEqual(envOne.runtime?.artifactPrepTokens, { "prov-b": "tok-prov-b" });
      assert.equal(envOne.runtime?.controlUrl, "http://127.0.0.1:8800");
    }

    // 4. worker_preview & prepare NEVER receive hidden mounts/files
    for (const executionRole of ["worker_preview", "prepare"] as const) {
      const r = await buildJobSecurityEnvelope(
        mkIn({ executionRole, hiddenFiles: [{ name: "s.txt", contentBase64: "QQ==" }] }),
      );
      assert.equal(r.ok, true);
      if (r.ok) {
        assert.equal(r.allowHidden, false);
        assert.equal(r.runtime?.hiddenArtifactMounts, undefined);
        assert.equal(r.hiddenFiles, undefined);
      }
    }

    // 5. wall-host refusal unless allowHostHiddenInputs + exact & prefix mount target collision denial
    const denied = await buildJobSecurityEnvelope(mkIn({ targetMachine: hostDeny }));
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.match(denied.error, /wall-host.*allowHostHiddenInputs/i);
    assert.equal((await buildJobSecurityEnvelope(mkIn({ targetMachine: hostOk }))).ok, true);
    for (const badTarget of ["/data/pub/", "/data/pub/sub", "/data"]) {
      const collided = await buildJobSecurityEnvelope(
        mkIn({
          manifest: {
            ...mf,
            judge: { hidden: { mounts: [{ artifact: "hid-ds", target: badTarget }] } },
          },
        }),
      );
      assert.equal(collided.ok, false, `hidden target ${badTarget} must collide with /data/pub`);
      if (!collided.ok) assert.match(collided.error, /collides/i);
    }
  });

  test("W2 (B2): evaluateRuntimeReadiness validates judge.hidden.mounts strictly against Judge-eligible machines", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const door = createControlDoor({ record, sql, natsUrl: "nats://127.0.0.1:4222" });
      const wMid = await enrollViaDoor(door, record, {
        name: "worker-iso",
        artifacts: ["pub-ds"],
      });
      const jMid = await enrollViaDoor(door, record, {
        name: "judge-iso",
        artifacts: ["pub-ds"],
      });
      const mkYaml = (target = "/data/hid") =>
        `name: rd\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nresources:\n  pools:\n    - { poolId: pw, role: worker, machineId: ${wMid} }\n    - { poolId: pj, role: judge, machineId: ${jMid} }\nruntime:\n  mounts: [{ artifact: pub-ds, target: /data/pub/nested }]\njudge:\n  hidden:\n    mounts: [{ artifact: hid-ds, target: ${target} }]\ngoals: [{ id: g1, run: "true" }]\n`;
      const missing = await door.execute("campaigns.dry_run", { yaml: mkYaml() }, AUTH());
      assert.equal(missing.readiness?.ready, false);
      assert.ok(missing.readiness?.issues?.some((x) => /hid-ds/i.test(x)));
      for (const badTarget of ["/data/pub/nested", "/data/pub/nested/sub", "/data/pub"]) {
        const collide = await door.execute(
          "campaigns.dry_run",
          { yaml: mkYaml(badTarget) },
          AUTH(),
        );
        assert.equal(collide.readiness?.ready, false);
        assert.ok(collide.readiness?.issues?.some((x) => /collides/i.test(x)));
      }
      // Worker-only wall-host pin alongside unpinned judge pool must NOT bleed wall-host into judge readiness
      const hostWorker = await enrollViaDoor(door, record, {
        name: "worker-host",
        wallPlugin: "wall-host",
        artifacts: ["pub-ds"],
      });
      await enrollViaDoor(door, record, {
        name: "judge-ready",
        artifacts: ["pub-ds", "hid-ds"],
      });
      const mixedPoolsYaml = `name: rd-mix\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nresources:\n  pools:\n    - { poolId: pw, role: worker, machineId: ${hostWorker} }\n    - { poolId: pj, role: judge }\nruntime:\n  mounts: [{ artifact: pub-ds, target: /data/pub }]\njudge:\n  hidden:\n    mounts: [{ artifact: hid-ds, target: /data/hid }]\ngoals: [{ id: g1, run: "true" }]\n`;
      const mixedRes = await door.execute("campaigns.dry_run", { yaml: mixedPoolsYaml }, AUTH());
      assert.equal(mixedRes.readiness?.ready, true);
      const hostCheck = mixedRes.readiness?.machines?.find((m) => m.machineId === hostWorker);
      assert.equal(
        hostCheck?.ready,
        true,
        "worker-only wall-host must not be graded for hidden judge mounts",
      );
    } finally {
      await sql.end();
    }
  });

  test("W2 E2E (Q4B + Q3A): zero hidden mounts on prepare, on-demand staging, pinned epochBaseCommitRef Dockerfile + LRU retry & cold-peer rejudge", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bnd-e2e-"));
    const repo = await initBareRepo(tmp, "q3a-repo", { "src/a.txt": "v0\n" });
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const dispatched: JobDispatchPayload[] = [];
    const pinnedTag = "localhost/thermite-rt:0123456789abcdef";
    let evictedOnce = false;
    const rt = await bootControlRuntime({
      dataDir: path.join(tmp, "data"),
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      trialPollMs: 10,
      maxAttemptsPerRun: 1,
      connectRetries: 1,
      retryDelayMs: 10,
      harness: makeStubHarness(async (spec) => {
        const wr = spec.tools.find((t) => t.name === "write_file");
        await wr?.execute(
          { path: "src/a.txt", content: "v1\n" },
          { callId: "w1", signal: new AbortController().signal },
        );
        await submitWorkerTools(spec.tools, { goalId: "g1", summary: "v1", callIdPrefix: "bnd" });
        return "submitted";
      }),
      onLog: () => {},
    });
    const orig = bus.dispatchJob.bind(bus);
    let retriedTokenValidForCanonical = false;
    bus.dispatchJob = async (machineId, payload, opts) => {
      dispatched.push(payload);
      if (payload.jobId.endsWith("_r1") && payload.jobToken) {
        const canonicalId = payload.jobId.slice(0, -3);
        retriedTokenValidForCanonical = Boolean(
          rt.server.jobTokens.validateForJob(payload.jobToken, canonicalId),
        );
      }
      const res = await orig(machineId, payload, opts);
      const port = bus.createRunnerPort(machineId);
      setTimeout(() => {
        if (payload.kind === "self_test") {
          const artifactsDigest = createHash("sha256")
            .update(`proof:${payload.jobId}`)
            .digest("hex");
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId,
            outcome: "ok",
            artifactsDigest,
            selfTestNonce: payload.selfTestNonce,
            wallBoundary: "container",
          });
          return;
        }
        if (payload.executionRole === "prepare") {
          rt.server.logIngestWriter.push({
            streamId: payload.jobId,
            source: "prepare_log",
            stream: "stdout",
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            atMs: Date.now(),
            text: `[prepare_runtime] stage=ready image=${pinnedTag} tag=${pinnedTag} digest=sha256:${"e".repeat(64)} cacheHit=false`,
          });
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            runtimeImageDigest: `sha256:${"e".repeat(64)}`,
            runtimeCacheHit: false,
          });
          return;
        }
        if (payload.kind === "worker_preview") {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            stepResults: (payload.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
              durationMs: 5,
            })),
            exitCode: 0,
          });
          return;
        }
        if (
          !evictedOnce &&
          payload.executionRole === "judge" &&
          payload.laneId !== "epoch-baseline"
        ) {
          evictedOnce = true;
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "crash_infra",
            errorCode: "RUNTIME_PREPARE_REQUIRED",
            error: "Pinned image evicted",
          });
          return;
        }
        const isBase = payload.laneId === "epoch-baseline";
        void port.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId,
          outcome: "ok",
          stepResults: [
            {
              id: "g1",
              kind: "goal",
              outcome: isBase ? "invalid" : "ok",
              exitCode: isBase ? 1 : 0,
              durationMs: 5,
            },
          ],
          exitCode: 0,
        });
      }, 5);
      return res;
    };
    try {
      await rt.server.providerStore?.connectProvider({
        id: "prv_q3a",
        kind: "ollama",
        name: "Local",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "m-q3a", modelIds: ["m-q3a"] },
        enabled: true,
      });
      await rt.server.providerStore?.setWorkspaceDefaultProviderId("prv_q3a");
      const enrollIso = async (label: string) => {
        const tok = await rt.server.door.execute("machines.token_create", { label }, AUTH());
        const enr = await rt.server.door.execute(
          "machines.enroll",
          {
            token: tok.token,
            publicKey: createUser().getPublicKey(),
            name: label,
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallBoundary: "container",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
          },
          AUTH(),
        );
        await bus
          .createRunnerPort(enr.machineId)
          .publishHeartbeat({ devices: [{ id: "cpu-0", drained: true }], activeJobs: [] });
        await waitFor(() =>
          Boolean(rt.server.record.getState().machines[enr.machineId]?.wallPassed),
        );
        return enr.machineId;
      };
      const m1 = await enrollIso("iso-1");
      const yaml = `name: q3a-e2e\nmode: goal\nrepo: "${repo.bare}"\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  dockerfile_inline: |\n    FROM alpine:3.20\n    RUN echo pinned\n  mounts: [{ artifact: pub-art, target: /data/pub }]\njudge:\n  hidden:\n    mounts: [{ artifact: hid-art, target: /data/hid }]\ngoals: [{ id: g1, run: "true" }]\ngit: { onChampion: none }\n`;
      const cmp = await rt.server.door.execute("campaigns.create", { name: "q3a", yaml }, AUTH());
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, live: false },
        AUTH(),
      );
      await waitFor(
        () => rt.server.record.getState().runs[started.runId]?.status === "completed",
        10_000,
      );

      const preps = dispatched.filter((j) => j.executionRole === "prepare");
      assert.ok(preps.length >= 2);
      for (const pj of preps) {
        assert.equal(pj.commitRef, repo.headSha);
        assert.equal(pj.hiddenMounts, undefined);
        assert.equal(pj.runtime?.hiddenArtifactMounts, undefined);
        assert.deepEqual(pj.cacheMounts ?? [], []);
        assert.equal(pj.runtime?.buildCache, undefined);
      }
      const evals = dispatched.filter(
        (j) =>
          (j.executionRole === "judge" || j.executionRole === "clean_room") &&
          j.laneId !== "epoch-baseline",
      );
      const cleans = evals.filter((j) => j.executionRole === "clean_room");
      assert.ok(evals.length >= 3 && cleans.length >= 1 && evictedOnce);
      for (const jj of evals) {
        assert.equal(jj.runtime?.image, pinnedTag);
        assert.equal(jj.runtime?.dockerfileBytes, undefined);
        assert.equal(jj.hiddenMounts, undefined);
      }
      for (const cj of cleans) {
        assert.deepEqual(cj.runtime?.hiddenArtifactMounts, [
          { artifact: "hid-art", target: "/data/hid" },
        ]);
        assert.deepEqual(cj.cacheMounts ?? [], []);
        assert.equal(cj.runtime?.buildCache, undefined);
      }
      // Retried judge after LRU eviction must target canonical jobId on artifactUploadUrl & jobToken
      const retriedJudge = evals.find((j) => j.jobId.endsWith("_r1"));
      assert.ok(retriedJudge, "expected _r1 retried judge job after RUNTIME_PREPARE_REQUIRED");
      const canonicalJudgeId = retriedJudge.jobId.slice(0, -3);
      assert.ok(
        retriedJudge.artifactUploadUrl?.endsWith(
          `/v1/jobs/${encodeURIComponent(canonicalJudgeId)}/artifacts`,
        ),
        `retried artifactUploadUrl must target canonical ${canonicalJudgeId}, got ${retriedJudge.artifactUploadUrl}`,
      );
      assert.equal(retriedTokenValidForCanonical, true);

      // Cold-peer rejudge auto-prepares on epochBaseCommitRef & omits hidden mounts when includeHidden is not true
      await enrollIso("iso-2-cold");
      await rt.server.door.execute("machines.drain", { machineId: m1, drained: true }, AUTH());
      const att = Object.values(rt.server.record.getState().attempts).find(
        (a) => a.runId === started.runId,
      );
      assert.ok(att);
      const before = dispatched.length;
      await rt.server.door.execute(
        "attempts.rejudge",
        { runId: started.runId, attemptId: att.attemptId, reason: "cold_peer" },
        AUTH(),
      );
      await waitFor(() => dispatched.slice(before).some((j) => j.executionRole === "judge"));
      const rjSlice = dispatched.slice(before);
      const coldPrep = rjSlice.find((j) => j.executionRole === "prepare");
      const rjJudge = rjSlice.find((j) => j.executionRole === "judge");
      assert.equal(coldPrep?.commitRef, repo.headSha);
      assert.equal(coldPrep?.runtime?.hiddenArtifactMounts, undefined);
      assert.equal(rjJudge?.runtime?.image, pinnedTag);
      assert.equal(rjJudge?.runtime?.dockerfileBytes, undefined);
      assert.equal(rjJudge?.hiddenMounts, undefined);
      assert.equal(
        rjJudge?.runtime?.hiddenArtifactMounts,
        undefined,
        "rejudge without includeHidden=true must not leak hidden mounts",
      );
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("W2 (B2): Thermy gates BOTH campaigns.create and runs.confirm_bootstrap declaring judge.hidden.* behind mandatoryHold", async () => {
    const pick = (n: string) => {
      const act = CORE_ACTIONS.find((a) => a.name === n);
      assert.ok(act);
      return act;
    };
    const plainYaml =
      'name: plain\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals: [{ id: g1, run: "true" }]\n';
    const hiddenYaml = `${plainYaml}judge:\n  hidden:\n    mounts: [{ artifact: secret-ds, target: /data/secret }]\n`;
    const door = createDoorExecutor({
      actions: [pick("campaigns.create"), pick("runs.confirm_bootstrap"), pick("runs.get")],
      handlers: {
        "campaigns.create": async () => ({ ok: true }) as never,
        "runs.confirm_bootstrap": async () => ({ ok: true }) as never,
        "runs.get": async (inp: unknown) => {
          const rid = (inp as { runId: string }).runId;
          return {
            runId: rid,
            campaignId: "cmp_1",
            mode: "goal",
            status: "awaiting_confirmation",
            devicePool: "cpu",
            live: false,
            config: {},
            infraCrashStreak: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            bootstrap: {
              status: "proposed",
              objective: "obj",
              attempt: 1,
              startedAt: 1000,
              updatedAt: 1000,
              proposal: { yaml: rid === "run_hidden" ? hiddenYaml : plainYaml, summary: "s" },
            },
          } as never;
        },
      },
    });
    const bridge = createThermyDoorBridge({ door });
    const grant = OWNER_GRANT();
    const ctx = (callId: string) => ({ sessionId: "s1", messageId: "m1", callId, botId: "b1" });
    bridge.bindTurnGrant({ sessionId: "s1", messageId: "m1", botId: "b1" }, grant);

    const p0 = await bridge.preflightTool(
      "thermite_campaigns_create",
      { name: "plain", yaml: plainYaml },
      ctx("c0"),
    );
    assert.equal(p0.ok && p0.mandatoryHold, undefined);
    for (const [k, blk] of [
      ["repo", "    repo: { url: https://example.com/hidden.git }"],
      ["mounts", "    mounts: [{ artifact: hid-ds, target: /data/hid }]"],
      ["dynamic", "    dynamic: { generator: custom }"],
    ] as const) {
      const yaml = `${plainYaml}judge:\n  hidden:\n${blk}\n`;
      const pre = await bridge.preflightTool(
        "thermite_campaigns_create",
        { name: `h-${k}`, yaml },
        ctx(`c-${k}`),
      );
      assert.equal(pre.ok && pre.mandatoryHold, true);
      const pol = await bridge.resolveAskApprovalPolicy({
        tool: "thermite_campaigns_create",
        input: { name: `h-${k}`, yaml },
        callerGrant: grant,
      });
      assert.equal(pol.mandatoryHold, true);
    }
    const c1 = await bridge.preflightTool(
      "thermite_runs_confirm_bootstrap",
      { runId: "run_plain", yaml: hiddenYaml },
      ctx("b1"),
    );
    const c2 = await bridge.preflightTool(
      "thermite_runs_confirm_bootstrap",
      { runId: "run_hidden" },
      ctx("b2"),
    );
    const c3 = await bridge.preflightTool(
      "thermite_runs_confirm_bootstrap",
      { runId: "run_plain" },
      ctx("b3"),
    );
    assert.equal(c1.ok && c1.mandatoryHold, true);
    assert.equal(c2.ok && c2.mandatoryHold, true);
    assert.equal(c3.ok, true);
    assert.equal(c3.ok && c3.mandatoryHold, undefined);
  });

  test("W3 (B3, Q5A): Door handlers and REST /v1/git/credentials/test reject dataDir, symlinks into dataDir, and restricted system paths", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bnd-w3-"));
    const dataDir = path.join(tmp, "control-data");
    const secretRepo = path.join(dataDir, "repos", "secret.git");
    const symEscape = path.join(tmp, "sneaky-link");
    await fs.mkdir(secretRepo, { recursive: true });
    await fs.symlink(secretRepo, symEscape);
    const sql = await createTestPgSql();
    const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: true, dataDir });
    const rest = createRestHandler({
      door: ctl.door,
      sql,
      natsUrl: ctl.natsUrl,
      wsFallbackUrl: ctl.wsFallbackUrl,
      noAuthLoopback: true,
      dataDir,
    });
    const restSrv = http.createServer((req, res) => {
      void rest(req, res).then((h) => {
        if (!h && !res.writableEnded) {
          res.statusCode = 404;
          res.end();
        }
      });
    });
    await new Promise<void>((r) => restSrv.listen(0, "127.0.0.1", r));
    const port = (restSrv.address() as { port: number }).port;
    try {
      for (const bad of [
        secretRepo,
        symEscape,
        "/etc/thermite/control.env",
        "/var/lib/thermite/repos/x.git",
      ]) {
        const y = `name: bad\nmode: goal\nrepo: "${bad}"\ndevice: cpu\neditable_paths: [src/**]\ngoals: [{ id: g1, run: "true" }]\n`;
        const yHid = `name: bh\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\njudge:\n  hidden:\n    repo: { url: "${bad}" }\ngoals: [{ id: g1, run: "true" }]\n`;
        assert.equal(
          (await ctl.door.execute("campaigns.validate", { yaml: y }, AUTH())).valid,
          false,
        );
        assert.equal(
          (await ctl.door.execute("campaigns.dry_run", { yaml: y }, AUTH())).gitCheck?.ok,
          false,
        );
        assert.equal(
          (await ctl.door.execute("campaigns.dry_run", { yaml: yHid }, AUTH())).gitCheck?.ok,
          false,
        );
        await assert.rejects(
          () => ctl.door.execute("campaigns.inspect_repo", { repoUrl: bad }, AUTH()),
          /restricted|FORBIDDEN/i,
        );
        await assert.rejects(
          () => ctl.door.execute("campaigns.create", { name: "bad", yaml: y }, AUTH()),
          /restricted|FORBIDDEN/i,
        );
        await assert.rejects(
          () => ctl.door.execute("campaigns.create", { name: "bh", yaml: yHid }, AUTH()),
          /restricted|FORBIDDEN/i,
        );
        const r = await fetch(`http://127.0.0.1:${port}/v1/git/credentials/test`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repoUrl: bad }),
        });
        assert.equal(r.status, 403);
        // Live createControlServer REST handler must also propagate opts.dataDir without THERMITE_DATA_DIR env
        const rLive = await fetch(`${ctl.url}/v1/git/credentials/test`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repoUrl: bad }),
        });
        assert.equal(rLive.status, 403);
      }
    } finally {
      await new Promise<void>((r) => restSrv.close(() => r()));
      await ctl.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("W3 (B3) + git-sync lifecycle: bootControlRuntime propagates custom dataDir to worktrees/git-sync and persists git-sync enabled=false across restart", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bnd-ddir-"));
    const dataDir = path.join(tmp, "custom-control-data");
    const repo = await initBareRepo(tmp, "alt-escape", { "src/a.txt": "v0\n" });
    const snapLeakDir = path.join(dataDir, "snapshots", "leak-objs");
    const snapPushTarget = path.join(dataDir, "snapshots", "push-target.git");
    await fs.mkdir(snapLeakDir, { recursive: true });
    await execFileAsync("git", ["init", "--bare", snapPushTarget]);
    await fs.mkdir(path.join(repo.bare, "objects", "info"), { recursive: true });
    await fs.writeFile(path.join(repo.bare, "objects", "info", "alternates"), `${snapLeakDir}\n`);
    const cleanRepo = await initBareRepo(tmp, "clean-push", { "src/a.txt": "v0\n" });
    const sql = await createTestPgSql();
    const bus1 = createTestBus();
    const prevEnvDataDir = process.env.THERMITE_DATA_DIR;
    delete process.env.THERMITE_DATA_DIR;
    let rt1: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    let rt2: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    const bus2 = createTestBus();
    try {
      rt1 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus1,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        onLog: () => {},
      });
      // 1. Live server REST /v1/git/credentials/test blocks custom dataDir/snapshots even without THERMITE_DATA_DIR env
      const liveTestRes = await fetch(`${rt1.url}/v1/git/credentials/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoUrl: snapPushTarget }),
      });
      assert.equal(liveTestRes.status, 403);

      // 2. inspect_repo blocks local source repo whose objects/info/alternates points into custom dataDir/snapshots
      const door1 = rt1.server.door;
      await assert.rejects(
        () => door1.execute("campaigns.inspect_repo", { repoUrl: repo.bare }, AUTH()),
        /restricted|FORBIDDEN/i,
      );

      // 3. Even with allowLocalPush="true", git-sync blocks local pushes into custom dataDir/snapshots
      await door1.execute(
        "plugins.install",
        { source: "git-sync", settings: { allowLocalPush: "true" } },
        AUTH(),
      );
      const runId = "run-ddir-push";
      const mirrorBare = path.join(dataDir, "repos", `${runId}.git`);
      await execFileAsync("git", ["clone", "--bare", cleanRepo.bare, mirrorBare]);
      await rt1.server.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-ddir",
        mode: "hill_climb",
        repoId: runId,
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });
      await rt1.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-ddir-1",
        commitRef: cleanRepo.headSha,
        summary: "seed",
      });
      await rt1.server.record.dispatch({
        type: "attempt.promoted",
        runId,
        attemptId: "att-ddir-1",
        commitRef: cleanRepo.headSha,
        metricDelta: 1,
        actor: { principalId: "owner:bnd", principalKind: "owner_session" },
      });
      await assert.rejects(
        () =>
          door1.execute(
            "git-sync.push_to_remote",
            { runId, targetRemoteUrl: snapPushTarget, branch: "leak" },
            AUTH(),
          ),
        /restricted|FORBIDDEN/i,
      );

      // 4. Disabling git-sync via plugins.set_enabled persists across bootControlRuntime restart
      await rt1.server.door.execute(
        "plugins.set_enabled",
        { name: "git-sync", enabled: false },
        AUTH(),
      );
      assert.equal(rt1.pluginHost.getPlugin("git-sync"), null);
      await rt1.close();
      rt1 = null;

      rt2 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        onLog: () => {},
      });
      assert.equal(
        rt2.pluginHost.getPlugin("git-sync"),
        null,
        "disabled git-sync must remain unloaded after Control restart",
      );
    } finally {
      if (prevEnvDataDir !== undefined) process.env.THERMITE_DATA_DIR = prevEnvDataDir;
      await rt1?.close();
      await rt2?.close();
      await bus1.close();
      await bus2.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("W4 (B8 Q6A, B9 Q7A, B11/B5): audit_hold redaction, toKbBridgeRole least privilege, and validate/dry_run script & Dockerfile COPY advisories", async () => {
    let s = createInitialState();
    const [runId, needId, secret] = [
      "run-q6a",
      "need-q6a-1",
      "Hidden case h_secret failed with token=SECRET_ALPHA_999",
    ];
    const events: DomainEvent[] = [
      {
        type: "run.created",
        runId,
        campaignId: "cmp-q6a",
        mode: "goal",
        devicePool: "cpu",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      {
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "111111111111",
        summary: "try 1",
        judgeEpoch: 1,
      },
      {
        type: "attempt.judged",
        runId,
        attemptId: "att-1",
        judgePlugin: "goal",
        judgeVersion: "1.0.0",
        verdict: { outcome: "pass", summary: "passed", auditHold: true },
      },
      {
        type: "need.opened",
        needId,
        runId,
        kind: "audit_hold",
        scope: { attemptId: "att-1", laneId: "lane-1" },
        summary: `Auditor flagged defect on attempt att-1: ${secret}`,
      },
      {
        type: "need.resolved",
        needId,
        runId,
        resolution: "decline",
        actor: { principalId: "owner:1", principalKind: "owner_session" },
      },
    ];
    for (const ev of events) s = reduce(s, ev, 1000).state;
    const run = s.runs[runId];
    assert.ok(run);
    assert.ok(formatRecentRunnerFeedback(run, s, "lane-1").join("\n").includes(secret));
    const hidNoNote = formatRecentRunnerFeedback(run, s, "lane-1", new Set(["h_secret"]), {
      hasHiddenInputs: true,
    }).join("\n");
    assert.ok(
      !hidNoNote.includes(secret) && hidNoNote.includes("Auditor flagged defect; see owner review"),
    );
    const hidWithNote = formatRecentRunnerFeedback(run, s, "lane-1", new Set(["h_secret"]), {
      hasHiddenInputs: true,
      resolvedNeedNotes: new Map([[needId, "Fix edge case in parser"]]),
    }).join("\n");
    assert.ok(!hidWithNote.includes(secret) && hidWithNote.includes("Fix edge case in parser"));

    assert.equal(toKbBridgeRole("combiner"), null);
    assert.equal(toKbBridgeRole("advisor"), "auditor");
    assert.equal(toKbBridgeRole("judge"), "auditor");
    assert.equal(toKbBridgeRole("worker"), "worker");
    assert.equal(toKbBridgeRole("teacher"), "teacher");

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bnd-w4-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const kb = createKnowledgeStore({ sql });
      const col = await kb.createCollection({
        name: "q7a",
        kind: "campaign",
        campaignId: "cmp-q7a",
      });
      await kb.writeItem({
        collectionId: col.collectionId,
        runId: "run-q7a",
        slot: "worker:lane-1",
        kind: "note",
        path: "notes/w.md",
        title: "W",
        content: "WORKER_PRIVATE_HINT",
        by: "agent:worker:lane-1",
        syncIndex: true,
      });
      await kb.writeItem({
        collectionId: col.collectionId,
        runId: "run-q7a",
        slot: "verdicts",
        kind: "verdict",
        path: "verdicts/v.md",
        title: "V",
        content: "PUBLIC_VERDICT_FACT",
        by: "control",
        syncIndex: true,
      });
      const advRole = toKbBridgeRole("advisor");
      assert.equal(advRole, "auditor");
      const bridge = createKbBridge(kb);
      const kbCtx = {
        runId: "run-q7a",
        campaignId: "cmp-q7a",
        role: advRole,
        run: {
          ...run,
          runId: "run-q7a",
          campaignId: "cmp-q7a",
          config: {
            ...run.config,
            kb: { collectionId: col.collectionId, readableCollections: [col.collectionId] },
          },
        },
      };
      assert.deepEqual(
        bridge
          .buildKbTools(kbCtx)
          .map((t) => t.name)
          .sort(),
        ["kb_read", "kb_search"],
      );
      const brief = await bridge.buildRoleBriefSection(kbCtx);
      assert.ok(!brief.includes("WORKER_PRIVATE_HINT") && brief.includes("PUBLIC_VERDICT_FACT"));

      const record = await createControlRecord({ sql });
      const door = createControlDoor({
        record,
        sql,
        natsUrl: "nats://127.0.0.1:4222",
        dataDir: path.join(tmp, "data"),
      });
      const repoDir = path.join(tmp, "df-repo");
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "Dockerfile"),
        "FROM alpine:3.20\nCOPY src/ /app/src/\n",
      );
      const baseYaml =
        'name: adv\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  dockerfile_inline: |\n    FROM alpine:3.20\n    COPY src/ /app/src/\ngoals: [{ id: g1, run: "python3 src/eval.py" }]\n';
      const val = await door.execute("campaigns.validate", { yaml: baseYaml }, AUTH());
      assert.equal(val.valid, true);
      assert.ok(val.warnings.some((w) => /src\/eval\.py/i.test(w)));
      assert.ok(val.runtimeWarnings?.some((w) => /COPY/i.test(w)));
      // Both review_panel: true AND per-goal review: true genuinely suppress the B11 warning
      const valPanel = await door.execute(
        "campaigns.validate",
        { yaml: `${baseYaml}review_panel: true\n` },
        AUTH(),
      );
      assert.equal(
        valPanel.warnings.some((w) => /src\/eval\.py/i.test(w)),
        false,
      );
      const valGoalRev = await door.execute(
        "campaigns.validate",
        {
          yaml: baseYaml.replace(
            'run: "python3 src/eval.py"',
            'run: "python3 src/eval.py", review: true',
          ),
        },
        AUTH(),
      );
      assert.equal(
        valGoalRev.warnings.some((w) => /src\/eval\.py/i.test(w)),
        false,
      );
      const dryLocal = await door.execute(
        "campaigns.dry_run",
        {
          yaml: `name: adv-local\nmode: goal\nrepo: "${repoDir}"\ndevice: cpu\neditable_paths: [src/**]\nruntime: { dockerfile: Dockerfile }\ngoals: [{ id: g1, run: "true" }]\n`,
        },
        AUTH(),
      );
      assert.ok(dryLocal.runtimeWarnings?.some((w) => /COPY/i.test(w)));
      // Oversized (>= 64 KiB) local Dockerfile is safely skipped by lstat size check
      await fs.writeFile(
        path.join(repoDir, "Dockerfile.huge"),
        `FROM alpine\nCOPY src/ /app/\n${"#".repeat(70 * 1024)}\n`,
      );
      const dryHuge = await door.execute(
        "campaigns.dry_run",
        {
          yaml: `name: adv-huge\nmode: goal\nrepo: "${repoDir}"\ndevice: cpu\neditable_paths: [src/**]\nruntime: { dockerfile: Dockerfile.huge }\ngoals: [{ id: g1, run: "true" }]\n`,
        },
        AUTH(),
      );
      assert.equal(
        (dryHuge.runtimeWarnings ?? []).some((w) => /COPY/i.test(w)),
        false,
      );
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("Should-fix #10 & #13 + Blocker #1: advisory need auto-resume, structured runtimeImageTag + deviceIds:[] + empty-tag non-caching, and <1.0.0-alpha.5 dispatch guard", async () => {
    // 1. parseJobResultMessage preserves valid localhost/thermite-rt:* tag and strips spoofed tags
    const validTag = "localhost/thermite-rt:0123456789abcdef";
    assert.equal(
      parseJobResultMessage({
        jobId: "j1",
        machineId: "m1",
        outcome: "ok",
        runtimeImageTag: `  ${validTag}  `,
      }).runtimeImageTag,
      validTag,
    );
    assert.equal(
      parseJobResultMessage({
        jobId: "j1",
        machineId: "m1",
        outcome: "ok",
        runtimeImageTag: "evil.registry/pwn:latest",
      }).runtimeImageTag,
      undefined,
    );

    // 2. Blocker #1: checkRunnerVersionForRuntimeFeatures & buildJobSecurityEnvelope fail closed for < 1.0.0-alpha.5 runners
    const mfAlpha5 = parseCampaignYaml(
      'name: a5\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  image: alpine:3.20\n  mounts: [{ artifact: pub-ds, target: /data/pub, provider: prov-a }]\njudge:\n  hidden:\n    mounts: [{ artifact: hid-ds, target: /data/hid, provider: prov-b }]\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;
    const oldRunner = mkMachine({
      machineId: "m-alpha4",
      runnerVersion: "1.0.0-alpha.4",
    });
    const newRunner = mkMachine({
      machineId: "m-alpha5",
      runnerVersion: "1.0.0-alpha.5",
    });
    const mkEnvIn = (
      targetMachine: MachineState,
      over: Partial<JobSecurityEnvelopeInput> = {},
    ): JobSecurityEnvelopeInput => ({
      jobId: "j-a5",
      runId: "r-a5",
      judgeEpoch: 1,
      manifest: mfAlpha5,
      snapshot: null,
      targetMachine,
      executionRole: "judge",
      isCleanRoom: false,
      includeHidden: true,
      timeoutMs: 30_000,
      controlBaseUrl: "http://127.0.0.1:8800",
      issueArtifactPrepToken: async (pid) => `tok-${pid}`,
      ...over,
    });

    // Hidden mounts denied on alpha.4
    const errHidden = await buildJobSecurityEnvelope(mkEnvIn(oldRunner));
    assert.equal(errHidden.ok, false);
    if (!errHidden.ok) {
      assert.match(errHidden.error, /1\.0\.0-alpha\.4.*join\.sh --upgrade/i);
      assert.match(errHidden.error, /hiddenArtifactMounts/);
    }
    // Multi-provider artifactPrepTokens denied on alpha.4 even without hidden mounts
    const mfMultiProv = parseCampaignYaml(
      'name: mp\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  image: alpine:3.20\n  mounts:\n    - { artifact: ds-a, target: /data/a, provider: prov-a }\n    - { artifact: ds-b, target: /data/b, provider: prov-b }\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;
    const errMulti = await buildJobSecurityEnvelope(
      mkEnvIn(oldRunner, { manifest: mfMultiProv, includeHidden: false }),
    );
    assert.equal(errMulti.ok, false);
    if (!errMulti.ok) {
      assert.match(errMulti.error, /multi-provider.*join\.sh --upgrade/i);
    }
    // Prepared localhost/thermite-rt:* tag denied on alpha.4
    const mfPlain = parseCampaignYaml(
      'name: plain\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;
    const errPrepTag = await buildJobSecurityEnvelope(
      mkEnvIn(oldRunner, { manifest: mfPlain, includeHidden: false, preparedImage: validTag }),
    );
    assert.equal(errPrepTag.ok, false);
    if (!errPrepTag.ok) {
      assert.match(errPrepTag.error, /localhost\/thermite-rt:\*.*join\.sh --upgrade/i);
    }
    // Standard single-provider non-hidden public image STILL allowed on alpha.4
    const mfSingleProv = parseCampaignYaml(
      'name: sp\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  image: alpine:3.20\n  mounts: [{ artifact: ds-a, target: /data/a, provider: prov-a }]\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;
    assert.equal(
      (
        await buildJobSecurityEnvelope(
          mkEnvIn(oldRunner, { manifest: mfSingleProv, includeHidden: false }),
        )
      ).ok,
      true,
    );
    // alpha.5 and unversioned mock runners pass all 3 checks
    assert.equal((await buildJobSecurityEnvelope(mkEnvIn(newRunner))).ok, true);
    assert.equal(
      checkRunnerVersionForRuntimeFeatures(newRunner, {
        image: validTag,
        hiddenArtifactMounts: [{ artifact: "h", target: "/h" }],
        artifactPrepTokens: { a: "1", b: "2" },
      }),
      null,
    );

    // 3. Should-fix #13 + #10 E2E: structured runtimeImageTag without logs, deviceIds: [], never cache "", and advisory Need does not block paused-run auto-resume
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-sf13-e2e-"));
    const repo = await initBareRepo(tmp, "sf13-repo", { "src/a.txt": "v0\n" });
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const dispatched: JobDispatchPayload[] = [];
    let prepCount = 0;
    const rt = await bootControlRuntime({
      dataDir: path.join(tmp, "data"),
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      trialPollMs: 10,
      maxAttemptsPerRun: 1,
      connectRetries: 1,
      retryDelayMs: 10,
      harness: makeStubHarness(async (spec) => {
        const wr = spec.tools.find((t) => t.name === "write_file");
        await wr?.execute(
          { path: "src/a.txt", content: "v1\n" },
          { callId: "w1", signal: new AbortController().signal },
        );
        await submitWorkerTools(spec.tools, { goalId: "g1", summary: "v1", callIdPrefix: "sf13" });
        return "submitted";
      }),
      onLog: () => {},
    });
    const origDispatch = bus.dispatchJob.bind(bus);
    bus.dispatchJob = async (machineId, payload, opts) => {
      dispatched.push(payload);
      const res = await origDispatch(machineId, payload, opts);
      const port = bus.createRunnerPort(machineId);
      setTimeout(() => {
        if (payload.kind === "self_test") {
          const artifactsDigest = createHash("sha256")
            .update(`proof:${payload.jobId}`)
            .digest("hex");
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId,
            outcome: "ok",
            artifactsDigest,
            selfTestNonce: payload.selfTestNonce,
            wallBoundary: "container",
          });
          return;
        }
        if (payload.executionRole === "prepare") {
          prepCount += 1;
          // First prepare returns NO tag and emits NO log lines -> must NOT cache ""!
          // Second prepare returns structured runtimeImageTag with ZERO log lines -> must resolve tag!
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            runtimeImageDigest: `sha256:${"d".repeat(64)}`,
            ...(prepCount >= 2 ? { runtimeImageTag: validTag } : {}),
          });
          return;
        }
        if (payload.kind === "worker_preview") {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            stepResults: (payload.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
              durationMs: 5,
            })),
            exitCode: 0,
          });
          return;
        }
        const isBase = payload.laneId === "epoch-baseline";
        void port.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId,
          outcome: "ok",
          stepResults: [
            {
              id: "g1",
              kind: "goal",
              outcome: isBase ? "invalid" : "ok",
              exitCode: isBase ? 1 : 0,
              durationMs: 5,
            },
          ],
          exitCode: 0,
        });
      }, 5);
      return res;
    };
    try {
      await rt.server.providerStore?.connectProvider({
        id: "prv_sf13",
        kind: "ollama",
        name: "Local",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "m-sf13", modelIds: ["m-sf13"] },
        enabled: true,
      });
      await rt.server.providerStore?.setWorkspaceDefaultProviderId("prv_sf13");
      const tok = await rt.server.door.execute(
        "machines.token_create",
        { label: "iso-sf13" },
        AUTH(),
      );
      const enr = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: createUser().getPublicKey(),
          name: "iso-sf13",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          wallBoundary: "container",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
        },
        AUTH(),
      );
      await bus
        .createRunnerPort(enr.machineId)
        .publishHeartbeat({ devices: [{ id: "cpu-0", drained: true }], activeJobs: [] });
      await waitFor(() => Boolean(rt.server.record.getState().machines[enr.machineId]?.wallPassed));

      const yaml = `name: sf13-e2e\nmode: goal\nrepo: "${repo.bare}"\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  dockerfile_inline: |\n    FROM alpine:3.20\n    RUN echo ok\ngoals: [{ id: g1, run: "true" }]\ngit: { onChampion: none }\n`;
      const cmp = await rt.server.door.execute("campaigns.create", { name: "sf13", yaml }, AUTH());
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, live: false },
        AUTH(),
      );
      await waitFor(
        () => rt.server.record.getState().runs[started.runId]?.status === "completed",
        10_000,
      );

      const preps = dispatched.filter((j) => j.executionRole === "prepare");
      assert.ok(
        preps.length >= 2,
        `empty tag on first prepare must not be cached (saw ${preps.length} prepares)`,
      );
      for (const pj of preps) {
        assert.deepEqual(pj.deviceIds, [], "prepare job must use deviceIds: []");
      }
      const judgeJobs = dispatched.filter(
        (j) =>
          (j.executionRole === "judge" || j.executionRole === "clean_room") &&
          j.laneId !== "epoch-baseline",
      );
      assert.ok(judgeJobs.length >= 1);
      for (const jj of judgeJobs) {
        assert.equal(
          jj.runtime?.image,
          validTag,
          "subsequent jobs must use structured runtimeImageTag without needing log scraping",
        );
      }

      // Should-fix #10 (runtime): open advisory Need must not block auto-resuming a paused run when its blocking Need resolves
      const pauseRunId = "run-adv-autoresume";
      await rt.server.record.dispatch({
        type: "run.created",
        runId: pauseRunId,
        campaignId: cmp.campaignId,
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      await rt.server.record.dispatch({
        type: "run.status_changed",
        runId: pauseRunId,
        status: "paused",
        reason: "custom_need",
        actor: { principalId: "owner:bnd", principalKind: "owner_session" },
      });
      await rt.server.record.dispatch({
        type: "need.opened",
        needId: "need-adv-open",
        runId: pauseRunId,
        kind: "worker_blocked",
        advisory: true,
        scope: { laneId: "lane-1" },
        summary: "Advisory stall",
      });
      await rt.server.record.dispatch({
        type: "need.opened",
        needId: "need-blk-custom",
        runId: pauseRunId,
        kind: "custom",
        scope: {},
        summary: "Blocking owner review",
      });
      // Resolving the blocking Need while advisory Need stays open MUST auto-resume run to "running"
      await rt.server.record.dispatch({
        type: "need.resolved",
        needId: "need-blk-custom",
        runId: pauseRunId,
        resolution: "resume",
        actor: { principalId: "owner:bnd", principalKind: "owner_session" },
      });
      await waitFor(() => rt.server.record.getState().runs[pauseRunId]?.status === "running");
      assert.equal(rt.server.record.getState().needs["need-adv-open"]?.status, "open");
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
