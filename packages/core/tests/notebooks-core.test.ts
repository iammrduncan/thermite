import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  CORE_BUNDLED_PLUGIN_PREFIXES,
  createDoorExecutor,
  definePluginAction,
  MachineRuntimeCapabilitiesSchema,
} from "../src/api/index.ts";
import {
  controlPrincipal,
  isPrincipalAllowed,
  liveReaderPrincipal,
  machineNotebookCtrlReplySubject,
  machineNotebookCtrlSubject,
  machineNotebookInSubject,
  machineNotebookInWildcard,
  machineNotebookOutSubject,
  machineNotebookOutWildcard,
  runnerPrincipal,
} from "../src/bus/index.ts";
import { isThermiteError } from "../src/errors.ts";
import {
  canAdmitJobOnMachine,
  createInitialState,
  deriveDeviceAllocatedMilli,
  deriveDeviceLeaseSummary,
  type ExternalMachineLease,
  type MachineRuntimeCapabilities,
  type MachineState,
  reduce,
} from "../src/machine/index.ts";
import {
  type BridgeSocketMount,
  createPluginHost,
  type EgressProxySocketMount,
  isSafeNotebookWorkspaceVolumeName,
  type PluginApi,
  type RouteOpts,
  type RouteReq,
  SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE,
  type SocketOpts,
  type SockReq,
  type WorkspaceVolumeMount,
  type ZoneSpec,
} from "../src/plugin/index.ts";
import {
  createGrantFromProfile,
  evaluatePolicy,
  POLICY_PROFILES,
  type PolicyGrant,
} from "../src/policy/index.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");

function makePluginManifest(name: string) {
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

function makeOnlineMachine(opts?: {
  machineId?: string;
  fractional?: boolean;
  cpuCores?: number;
  memoryGb?: number;
}): MachineState {
  const machineId = opts?.machineId ?? "m1";
  const fractional = opts?.fractional ?? true;
  const cpuCores = opts?.cpuCores ?? 8;
  const memoryBytes = (opts?.memoryGb ?? 16) * 1024 * 1024 * 1024;
  return {
    machineId,
    status: "online",
    devices: [
      {
        id: "cpu-0",
        kind: "cpu",
        name: `Host CPU (${cpuCores} cores)`,
        cpuCores,
        memoryBytes,
      },
      {
        id: "cuda-0",
        kind: "cuda",
        name: "GPU 0",
        memoryBytes: 24 * 1024 * 1024 * 1024,
        ...(fractional
          ? {
              fractionalCapabilities: {
                supported: true,
                modes: ["mps_soft", "unisolated_time_slice"] as const,
                minMilliShare: 100,
              },
            }
          : {}),
      },
    ],
    telemetry: [],
    infraCrashStreak: 0,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    degraded: false,
    bootId: "boot-1",
    lastHeartbeatAt: NOW,
    enrolledAt: NOW,
    activeJobs: [],
    runtimeCapabilities: {
      containerEngine: "podman",
      cdiReady: true,
      notebooksSupported: true,
      allowNotebookEgress: false,
    },
  };
}

describe("Core notebooks NATS subjects & least-privilege runnerPrincipal ACLs", () => {
  it("builds valid notebook NATS subjects and rejects malformed tokens", () => {
    assert.equal(machineNotebookCtrlSubject("m1"), "t.machine.m1.nb.ctrl");
    assert.equal(machineNotebookCtrlReplySubject("m1"), "t.machine.m1.nb.ctrl.reply");
    assert.equal(machineNotebookInSubject("m1", "sess-1"), "t.machine.m1.nb.sess-1.in");
    assert.equal(machineNotebookOutSubject("m1", "sess-1"), "t.machine.m1.nb.sess-1.out");
    assert.equal(machineNotebookInWildcard("m1"), "t.machine.m1.nb.*.in");
    assert.equal(machineNotebookOutWildcard("m1"), "t.machine.m1.nb.*.out");

    for (const bad of ["", "m1.*", "m1.sub", "m1>", "m1 space", "$m1", "m1/x", "m1\n"]) {
      assert.throws(() => machineNotebookCtrlSubject(bad));
      assert.throws(() => machineNotebookCtrlReplySubject(bad));
      assert.throws(() => machineNotebookInSubject(bad, "s1"));
      assert.throws(() => machineNotebookOutSubject(bad, "s1"));
      assert.throws(() => machineNotebookInSubject("m1", bad));
      assert.throws(() => machineNotebookOutSubject("m1", bad));
      assert.throws(() => machineNotebookInWildcard(bad));
      assert.throws(() => machineNotebookOutWildcard(bad));
    }
  });

  it("isolates runnerPrincipal notebook subjects per machineId and direction", () => {
    const runner = runnerPrincipal("m1");
    assert.equal(runner.publish.allow.includes("t.machine.m1.nb.ctrl.reply"), true);
    assert.equal(runner.publish.allow.includes("t.machine.m1.nb.*.out"), true);
    assert.equal(runner.subscribe.allow.includes("t.machine.m1.nb.ctrl"), true);
    assert.equal(runner.subscribe.allow.includes("t.machine.m1.nb.*.in"), true);

    // Allowed own-machine notebook traffic
    assert.equal(
      isPrincipalAllowed(runner, "publish", machineNotebookCtrlReplySubject("m1")),
      true,
    );
    assert.equal(
      isPrincipalAllowed(runner, "publish", machineNotebookOutSubject("m1", "sess-42")),
      true,
    );
    assert.equal(isPrincipalAllowed(runner, "subscribe", machineNotebookCtrlSubject("m1")), true);
    assert.equal(
      isPrincipalAllowed(runner, "subscribe", machineNotebookInSubject("m1", "sess-42")),
      true,
    );
    assert.equal(isPrincipalAllowed(runner, "subscribe", machineNotebookInWildcard("m1")), true);

    // Denied cross-machine & wrong-direction & multi-token escape
    for (const badPub of [
      machineNotebookCtrlReplySubject("m2"),
      machineNotebookOutSubject("m2", "sess-42"),
      machineNotebookCtrlSubject("m1"),
      machineNotebookInSubject("m1", "sess-42"),
      machineNotebookOutWildcard("m1"),
      "t.machine.m1.nb.a.b.out",
      "t.machine.m1.nb.ctrl.reply.extra",
    ]) {
      assert.equal(
        isPrincipalAllowed(runner, "publish", badPub),
        false,
        `runner:m1 must not publish ${badPub}`,
      );
    }

    for (const badSub of [
      machineNotebookCtrlSubject("m2"),
      machineNotebookInSubject("m2", "sess-42"),
      machineNotebookInWildcard("m2"),
      machineNotebookCtrlReplySubject("m1"),
      machineNotebookOutSubject("m1", "sess-42"),
      machineNotebookOutWildcard("m1"),
      "t.machine.m1.nb.>",
      "t.machine.m1.nb.a.b.in",
    ]) {
      assert.equal(
        isPrincipalAllowed(runner, "subscribe", badSub),
        false,
        `runner:m1 must not subscribe ${badSub}`,
      );
    }

    // Control can reach both directions; live-reader cannot touch notebook subjects
    const control = controlPrincipal();
    assert.equal(isPrincipalAllowed(control, "publish", machineNotebookCtrlSubject("m1")), true);
    assert.equal(
      isPrincipalAllowed(control, "publish", machineNotebookInSubject("m1", "sess-42")),
      true,
    );
    assert.equal(
      isPrincipalAllowed(control, "subscribe", machineNotebookCtrlReplySubject("m1")),
      true,
    );
    assert.equal(isPrincipalAllowed(control, "subscribe", machineNotebookOutWildcard("m1")), true);

    const live = liveReaderPrincipal();
    assert.equal(
      isPrincipalAllowed(live, "subscribe", machineNotebookOutSubject("m1", "s1")),
      false,
    );
    assert.equal(isPrincipalAllowed(live, "publish", machineNotebookInSubject("m1", "s1")), false);
  });
});

describe("MachineRuntimeCapabilities & externalLeases admission math", () => {
  it("validates additive notebooksSupported and allowNotebookEgress on MachineRuntimeCapabilitiesSchema", () => {
    const caps: MachineRuntimeCapabilities = {
      containerEngine: "podman",
      cdiReady: true,
      notebooksSupported: true,
      allowNotebookEgress: false,
    };
    const parsed = MachineRuntimeCapabilitiesSchema.parse(caps);
    assert.equal(parsed.notebooksSupported, true);
    assert.equal(parsed.allowNotebookEgress, false);

    // Omitting optional notebook capability flags stays valid for older runners
    const legacy = MachineRuntimeCapabilitiesSchema.parse({
      containerEngine: "docker",
      ctrlLane: true,
    });
    assert.equal(legacy.notebooksSupported, undefined);
    assert.equal(legacy.allowNotebookEgress, undefined);
  });

  it("accounts for externalLeases in deriveDeviceLeaseSummary, deriveDeviceAllocatedMilli, and canAdmitJobOnMachine", () => {
    const baseState = createInitialState();
    const m1 = makeOnlineMachine({ machineId: "m1", fractional: true, cpuCores: 8, memoryGb: 16 });
    const m1Exclusive = makeOnlineMachine({ machineId: "m1", fractional: false });

    const exclusiveNbLease: ExternalMachineLease = {
      leaseId: "nb:sess-exclusive",
      machineId: "m1",
      resourceLease: {
        gpuMilliShare: 1000,
        deviceIds: ["cuda-0"],
        exclusive: true,
        cpuCores: 2,
        memoryMb: 4096,
      },
    };
    const fractionalNbLease: ExternalMachineLease = {
      leaseId: "nb:sess-half",
      machineId: "m1",
      resourceLease: {
        gpuMilliShare: 500,
        deviceIds: ["cuda-0"],
        exclusive: false,
        cpuCores: 2,
        memoryMb: 4096,
      },
    };
    const otherMachineLease: ExternalMachineLease = {
      leaseId: "nb:sess-m2",
      machineId: "m2",
      resourceLease: {
        gpuMilliShare: 1000,
        deviceIds: ["cuda-0"],
        exclusive: true,
        cpuCores: 8,
        memoryMb: 16384,
      },
    };

    // Without externalLeases (backward compatibility)
    assert.deepEqual(deriveDeviceLeaseSummary(baseState, "m1", "cuda-0"), {
      allocatedMilli: 0,
      activeJobIds: [],
      hasExclusive: false,
    });
    assert.equal(
      canAdmitJobOnMachine(baseState, m1, {
        gpuMilliShare: 1000,
        deviceIds: ["cuda-0"],
        exclusive: true,
      }).ok,
      true,
    );

    // Other machine's leases never pollute m1
    assert.equal(deriveDeviceAllocatedMilli(baseState, "m1", "cuda-0", [otherMachineLease]), 0);
    assert.equal(
      canAdmitJobOnMachine(
        baseState,
        m1,
        {
          gpuMilliShare: 1000,
          deviceIds: ["cuda-0"],
          exclusive: true,
          cpuCores: 4,
          memoryMb: 8192,
        },
        [otherMachineLease],
      ).ok,
      true,
    );

    // Exclusive notebook GPU lease blocks exclusive Hill-Climb Judge AND fractional workers
    const exclSummary = deriveDeviceLeaseSummary(baseState, "m1", "cuda-0", [exclusiveNbLease]);
    assert.deepEqual(exclSummary, {
      allocatedMilli: 1000,
      activeJobIds: ["nb:sess-exclusive"],
      hasExclusive: true,
    });
    const blockedJudge = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 1000, deviceIds: ["cuda-0"], exclusive: true },
      [exclusiveNbLease],
    );
    assert.equal(blockedJudge.ok, false);
    assert.equal(blockedJudge.reason, "device_exclusively_leased:cuda-0");

    const blockedFrac = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 500, deviceIds: ["cuda-0"], exclusive: false },
      [exclusiveNbLease],
    );
    assert.equal(blockedFrac.ok, false);
    assert.equal(blockedFrac.reason, "device_exclusively_leased:cuda-0");

    // Fractional notebook GPU lease blocks exclusive Judge, but allows fractional MPS coexistence
    const fracSummary = deriveDeviceLeaseSummary(baseState, "m1", "cuda-0", [fractionalNbLease]);
    assert.deepEqual(fracSummary, {
      allocatedMilli: 500,
      activeJobIds: ["nb:sess-half"],
      hasExclusive: false,
    });
    const judgeVsFrac = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 1000, deviceIds: ["cuda-0"], exclusive: true },
      [fractionalNbLease],
    );
    assert.equal(judgeVsFrac.ok, false);
    assert.equal(judgeVsFrac.reason, "device_busy_for_exclusive_lease:cuda-0");

    const fracCoexist = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 500, deviceIds: ["cuda-0"], exclusive: false },
      [fractionalNbLease],
    );
    assert.equal(fracCoexist.ok, true);
    assert.equal(fracCoexist.effectiveIsolationMode, "mps_soft");

    // Non-fractional device still treats fractional request as exclusive & blocks when busy
    const nonFracBusy = canAdmitJobOnMachine(
      baseState,
      m1Exclusive,
      { gpuMilliShare: 500, deviceIds: ["cuda-0"], exclusive: false },
      [fractionalNbLease],
    );
    assert.equal(nonFracBusy.ok, false);
    assert.equal(nonFracBusy.reason, "device_busy_for_exclusive_lease:cuda-0");

    // Combines existing state.jobs fractional lease + external notebook fractional lease
    let stateWithJob = reduce(
      baseState,
      {
        type: "machine.enrolled",
        machineId: "m1",
        devices: m1.devices,
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          notebooksSupported: true,
          allowNotebookEgress: false,
        },
      },
      NOW,
    ).state;
    stateWithJob = reduce(
      stateWithJob,
      {
        type: "machine.wall_checked",
        machineId: "m1",
        passed: true,
        proofDigest: "sha256:wall-ok",
      },
      NOW + 1,
    ).state;
    stateWithJob = reduce(
      stateWithJob,
      {
        type: "run.created",
        runId: "r1",
        campaignId: "c1",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      },
      NOW + 2,
    ).state;
    stateWithJob = reduce(
      stateWithJob,
      {
        type: "job.dispatched",
        jobId: "j1",
        runId: "r1",
        laneId: "l1",
        machineId: "m1",
        deviceIds: ["cuda-0"],
        kind: "worker_preview",
        executionRole: "worker_preview",
        deadlineAt: NOW + 60_000,
        resourceLease: {
          gpuMilliShare: 500,
          deviceIds: ["cuda-0"],
          exclusive: false,
          cpuCores: 2,
          memoryMb: 4096,
        },
      },
      NOW + 3,
    ).state;

    const combinedSummary = deriveDeviceLeaseSummary(stateWithJob, "m1", "cuda-0", [
      fractionalNbLease,
    ]);
    assert.equal(combinedSummary.allocatedMilli, 1000);
    assert.equal(combinedSummary.hasExclusive, false);
    assert.deepEqual(combinedSummary.activeJobIds, ["j1", "nb:sess-half"]);

    const overGpu = canAdmitJobOnMachine(
      stateWithJob,
      m1,
      { gpuMilliShare: 200, deviceIds: ["cuda-0"], exclusive: false },
      [fractionalNbLease],
    );
    assert.equal(overGpu.ok, false);
    assert.equal(overGpu.reason, "insufficient_device_milli_share:cuda-0");

    // CPU & memory external leases also enforce machine CPU/RAM budgets
    const heavyCpuNb: ExternalMachineLease = {
      leaseId: "nb:sess-cpu",
      machineId: "m1",
      resourceLease: {
        gpuMilliShare: 0,
        cpuCores: 6,
        memoryMb: 12288,
      },
    };
    const cpuFits = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 0, cpuCores: 2, memoryMb: 4096 },
      [heavyCpuNb],
    );
    assert.equal(cpuFits.ok, true);

    const cpuOverflow = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 0, cpuCores: 3, memoryMb: 1024 },
      [heavyCpuNb],
    );
    assert.equal(cpuOverflow.ok, false);
    assert.equal(cpuOverflow.reason, "insufficient_cpu_cores");

    const memOverflow = canAdmitJobOnMachine(
      baseState,
      m1,
      { gpuMilliShare: 0, cpuCores: 1, memoryMb: 5120 },
      [heavyCpuNb],
    );
    assert.equal(memOverflow.ok, false);
    assert.equal(memOverflow.reason, "insufficient_memory_mb");
  });
});

describe("Policy profiles & CORE_BUNDLED_PLUGIN_PREFIXES for notebooks", () => {
  it("grants notebooks:read to viewer, notebooks:{read,write,execute} to operator, and adds notebooks prefix", async () => {
    assert.equal(POLICY_PROFILES.viewer.includes("notebooks:read"), true);
    assert.equal(POLICY_PROFILES.viewer.includes("notebooks:write"), false);
    assert.equal(POLICY_PROFILES.viewer.includes("notebooks:execute"), false);

    assert.equal(POLICY_PROFILES.operator.includes("notebooks:read"), true);
    assert.equal(POLICY_PROFILES.operator.includes("notebooks:write"), true);
    assert.equal(POLICY_PROFILES.operator.includes("notebooks:execute"), true);

    assert.equal((CORE_BUNDLED_PLUGIN_PREFIXES as readonly string[]).includes("dashboards"), true);
    assert.equal((CORE_BUNDLED_PLUGIN_PREFIXES as readonly string[]).includes("notebooks"), true);

    const viewer = createGrantFromProfile({
      id: "g-v",
      label: "Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
    });
    const operator = createGrantFromProfile({
      id: "g-op",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner-1",
    });
    const delegate = createGrantFromProfile({
      id: "g-del",
      label: "Delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
    });
    const owner = createGrantFromProfile({
      id: "g-own",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner-1",
    });

    assert.equal(
      evaluatePolicy(viewer, { capability: "notebooks:read", principalId: "u1" }, NOW).ok,
      true,
    );
    assert.equal(
      evaluatePolicy(viewer, { capability: "notebooks:write", principalId: "u1" }, NOW).ok,
      false,
    );
    assert.equal(
      evaluatePolicy(viewer, { capability: "notebooks:execute", principalId: "u1" }, NOW).ok,
      false,
    );

    for (const cap of ["notebooks:read", "notebooks:write", "notebooks:execute"] as const) {
      assert.equal(evaluatePolicy(operator, { capability: cap, principalId: "u1" }, NOW).ok, true);
      assert.equal(evaluatePolicy(delegate, { capability: cap, principalId: "u1" }, NOW).ok, true);
      assert.equal(evaluatePolicy(owner, { capability: cap, principalId: "u1" }, NOW).ok, true);
      for (const callerKind of ["run_worker", "run_advisor"] as const) {
        const denied = evaluatePolicy(
          owner,
          { capability: cap, principalId: "agent-1", callerKind },
          NOW,
        );
        assert.equal(denied.ok, false);
        if (!denied.ok) assert.equal(denied.code, "FORBIDDEN");
      }
    }

    // DoorExecutor recognizes notebooks bundled prefix even with empty installedPluginPrefixes
    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: [],
    });
    const listBinding = definePluginAction(
      {
        name: "notebooks.list",
        summary: "List notebooks",
        capability: "notebooks:read",
        http: { method: "GET", path: "/v1/plugins/notebooks/items" },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
      },
      () => ({ ok: true }),
    );
    const execBinding = definePluginAction(
      {
        name: "notebooks.kernel_start",
        summary: "Start kernel",
        capability: "notebooks:execute",
        http: { method: "POST", path: "/v1/plugins/notebooks/items/:notebookId/kernel/start" },
        input: z.object({ notebookId: z.string() }),
        output: z.object({ started: z.boolean() }),
      },
      () => ({ started: true }),
    );
    door.registerPluginActions("notebooks", [listBinding, execBinding]);

    assert.deepEqual(
      await door.execute("notebooks.list", {}, { grant: viewer, principalId: "v1", nowMs: NOW }),
      { ok: true },
    );
    await assert.rejects(
      () =>
        door.execute(
          "notebooks.kernel_start",
          { notebookId: "nb-1" },
          { grant: viewer, principalId: "v1", nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    assert.deepEqual(
      await door.execute(
        "notebooks.kernel_start",
        { notebookId: "nb-1" },
        { grant: delegate, principalId: "del-1", nowMs: NOW },
      ),
      { started: true },
    );
  });
});

describe("Additive PluginApi, PluginHost, RouteOpts/SocketOpts, and Wall ZoneSpec seams", () => {
  it("preserves RouteOpts.acceptJupyterToken and SocketOpts.{subprotocols,acceptJupyterToken,maxPayloadBytes} and types RouteReq/SockReq", async () => {
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });

    const routeOpts: RouteOpts = {
      auth: { capability: "notebooks:read" },
      acceptJupyterToken: true,
    };
    const socketOpts: SocketOpts = {
      auth: { capability: "notebooks:read" },
      acceptJupyterToken: true,
      subprotocols: ["v1.kernel.websocket.jupyter.org"],
      maxPayloadBytes: 2 * 1024 * 1024,
    };

    const sampleGrant: PolicyGrant = createGrantFromProfile({
      id: "g-1",
      label: "Op",
      profile: "operator",
      grantedBy: "owner",
    });

    let capturedRouteReq: RouteReq | null = null;
    let capturedSockReq: SockReq | null = null;

    await host.load({
      manifest: makePluginManifest("notebooks"),
      setup: (t: PluginApi) => {
        t.route(
          "GET",
          "/jupyter-api/api/contents/:notebookId",
          (req: RouteReq) => {
            capturedRouteReq = req;
            return { status: 200, body: { id: req.params?.notebookId, grantId: req.grant?.id } };
          },
          routeOpts,
        );
        t.socket(
          "/jupyter-api/api/kernels/:kernelId/channels",
          (_ws, req: SockReq) => {
            capturedSockReq = req;
          },
          socketOpts,
        );
      },
    });

    const routeEp = host.routes.get(
      "GET /v1/plugins/notebooks/jupyter-api/api/contents/:notebookId",
    );
    assert.ok(routeEp);
    assert.equal(routeEp.acceptJupyterToken, true);

    const ac = new AbortController();
    const routeRes = await routeEp.handler({
      method: "GET",
      path: "/v1/plugins/notebooks/jupyter-api/api/contents/nb-1",
      headers: {},
      query: {},
      params: { notebookId: "nb-1" },
      grant: sampleGrant,
      signal: ac.signal,
    });
    assert.deepEqual(routeRes.body, { id: "nb-1", grantId: "g-1" });
    assert.equal((capturedRouteReq as RouteReq | null)?.params?.notebookId, "nb-1");

    const sockEp = host.sockets.get(
      "/v1/plugins/notebooks/jupyter-api/api/kernels/:kernelId/channels",
    );
    assert.ok(sockEp);
    assert.equal(sockEp.acceptJupyterToken, true);
    assert.deepEqual(sockEp.subprotocols, ["v1.kernel.websocket.jupyter.org"]);
    assert.equal(Object.isFrozen(sockEp.subprotocols), true);
    assert.equal(sockEp.maxPayloadBytes, 2 * 1024 * 1024);

    await sockEp.handler(
      {
        send: () => {},
        close: () => {},
        onMessage: () => {},
        onClose: () => {},
      },
      {
        path: "/v1/plugins/notebooks/jupyter-api/api/kernels/k1/channels",
        headers: {},
        signal: ac.signal,
        params: { kernelId: "k1" },
        query: { session_id: "s1" },
        auth: { principalId: "u1", authMethod: "bearer" },
        grant: sampleGrant,
        hasCapability: (cap) => cap === "notebooks:execute",
        subprotocol: "v1.kernel.websocket.jupyter.org",
      },
    );
    const sockReq = capturedSockReq as SockReq | null;
    assert.equal(sockReq?.params?.kernelId, "k1");
    assert.equal(sockReq?.query?.session_id, "s1");
    assert.equal(sockReq?.subprotocol, "v1.kernel.websocket.jupyter.org");
    assert.equal(sockReq?.hasCapability?.("notebooks:execute"), true);
    assert.equal(sockReq?.hasCapability?.("notebooks:write"), false);

    // Validation rejects malformed SocketOpts.subprotocols and maxPayloadBytes
    await assert.rejects(
      () =>
        host.load({
          manifest: makePluginManifest("bad-subproto"),
          setup: (t) => {
            t.socket("/ws", () => {}, {
              auth: "authenticated",
              subprotocols: ["bad proto"],
            });
          },
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        host.load({
          manifest: makePluginManifest("bad-max-payload"),
          setup: (t) => {
            t.socket("/ws", () => {}, {
              auth: "authenticated",
              maxPayloadBytes: 0,
            });
          },
        }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  });

  it("tracks registerResourceLeaseProvider, filters getExternalMachineLeases, supports manual unregister, and auto-cleans on unload/setup failure", async () => {
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    assert.deepEqual(host.getExternalMachineLeases(), []);

    const leaseM1: ExternalMachineLease = {
      leaseId: "nb:s1",
      machineId: "m1",
      resourceLease: { gpuMilliShare: 1000, deviceIds: ["cuda-0"], exclusive: true },
    };
    const leaseM2: ExternalMachineLease = {
      leaseId: "nb:s2",
      machineId: "m2",
      resourceLease: { gpuMilliShare: 500, deviceIds: ["cuda-0"], exclusive: false },
    };

    let unregisterSecond: () => void = () => {};
    let capturedApi: PluginApi | null = null;
    await host.load({
      manifest: makePluginManifest("notebooks"),
      setup: (t) => {
        capturedApi = t;
        t.registerResourceLeaseProvider(() => [leaseM1]);
        unregisterSecond = t.registerResourceLeaseProvider(() => [leaseM2]);
      },
    });

    assert.deepEqual(host.getExternalMachineLeases(), [leaseM1, leaseM2]);
    assert.deepEqual(host.getExternalMachineLeases("m1"), [leaseM1]);
    assert.deepEqual(host.getExternalMachineLeases("m2"), [leaseM2]);
    assert.deepEqual(host.getExternalMachineLeases("m3"), []);

    // End-to-end check with canAdmitJobOnMachine
    const m1 = makeOnlineMachine({ machineId: "m1" });
    const baseState = createInitialState();
    assert.equal(
      canAdmitJobOnMachine(
        baseState,
        m1,
        { gpuMilliShare: 1000, deviceIds: ["cuda-0"], exclusive: true },
        host.getExternalMachineLeases("m1"),
      ).ok,
      false,
    );

    // Manual unregister is immediate and idempotent
    unregisterSecond();
    unregisterSecond();
    assert.deepEqual(host.getExternalMachineLeases(), [leaseM1]);

    // Plugin unload auto-cleans remaining lease providers
    await host.unload("notebooks");
    assert.deepEqual(host.getExternalMachineLeases(), []);
    assert.equal(
      canAdmitJobOnMachine(
        baseState,
        m1,
        { gpuMilliShare: 1000, deviceIds: ["cuda-0"], exclusive: true },
        host.getExternalMachineLeases("m1"),
      ).ok,
      true,
    );

    // Calling registerResourceLeaseProvider after unload fails closed
    assert.ok(capturedApi);
    const unloadedApi: PluginApi = capturedApi;
    assert.throws(
      () => unloadedApi.registerResourceLeaseProvider(() => [leaseM1]),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Setup failure rolls back registered lease provider
    await assert.rejects(
      () =>
        host.load({
          manifest: makePluginManifest("failing-plugin"),
          setup: (t) => {
            t.registerResourceLeaseProvider(() => [leaseM1]);
            throw new Error("boom");
          },
        }),
      /boom/,
    );
    assert.deepEqual(host.getExternalMachineLeases(), []);
  });

  it("validates SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE, additive ZoneSpec mounts, and keeps plugin-breaks.json empty", () => {
    assert.equal(SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE.test("thermite-nbws-nb1"), true);
    assert.equal(SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE.test("thermite-nbws-0123-abcd_e.f"), true);
    assert.equal(isSafeNotebookWorkspaceVolumeName("thermite-nbws-nb-01"), true);
    assert.equal(SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE.test(`thermite-nbws-a${"b".repeat(111)}`), true);

    for (const bad of [
      "",
      "thermite-nbws-",
      "thermite-nbws-.hidden",
      "thermite-nbws--leading-dash",
      "thermite-nbws-_leading-under",
      "thermite-nbws-UPPER",
      "thermite-nbws-has/slash",
      "thermite-nbws-has space",
      "thermite-bcache-run1",
      "thermite-art-model1",
      `thermite-nbws-a${"b".repeat(112)}`,
    ]) {
      assert.equal(SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE.test(bad), false, `must reject "${bad}"`);
      assert.equal(isSafeNotebookWorkspaceVolumeName(bad), false, `helper must reject "${bad}"`);
    }
    assert.equal(isSafeNotebookWorkspaceVolumeName("thermite-nbws-a..b"), false);

    const bridgeSocketMount: BridgeSocketMount = {
      hostDir: "/tmp/nb/s1/ipc",
      containerPath: "/run/thermite-nb",
    };
    const workspaceVolume: WorkspaceVolumeMount = {
      volumeName: "thermite-nbws-nb1",
      containerPath: "/workspace",
    };
    const egressProxySocket: EgressProxySocketMount = {
      hostPath: "/tmp/nb/s1/ipc/egress.sock",
      containerPath: "/run/thermite-nb/egress.sock",
    };
    const zoneSpec: ZoneSpec = {
      runId: "nb",
      laneId: "s1",
      workspaceDir: "/tmp/nb/s1/ws",
      scratchDir: "/tmp/nb/s1/scratch",
      bridgeSocketMount,
      workspaceVolume,
      egressProxySocket,
      limits: { memoryMb: 4096, diskMb: 2048 },
    };
    assert.equal(zoneSpec.bridgeSocketMount?.containerPath, "/run/thermite-nb");
    assert.equal(zoneSpec.workspaceVolume?.volumeName, "thermite-nbws-nb1");
    assert.equal(zoneSpec.egressProxySocket?.containerPath, "/run/thermite-nb/egress.sock");

    const breaksJson = JSON.parse(
      readFileSync(new URL("../src/plugin/plugin-breaks.json", import.meta.url), "utf8"),
    ) as { version: string; breaks: unknown[] };
    assert.deepEqual(breaksJson, { version: "1.0.0", breaks: [] });
  });
});
