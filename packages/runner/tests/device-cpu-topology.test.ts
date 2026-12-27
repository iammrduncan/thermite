import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { WallPlugin, WallSelfTestTargets, ZoneSpec } from "@thermite/core/plugin";
import {
  buildContainerArgs,
  buildContainerCreateArgs,
  buildResourceEnv,
  type ContainerExecRunner,
  countCpusetCpus,
  createCpuDevicePlugin,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createRunnerWorker,
  createWallContainerPlugin,
  deriveCpusetCapabilityFromWallReport,
  expandCpusetCpus,
  probeContainerCpuset,
  probeCpuTopology,
  type RunnerBus,
  runActiveWallSelfTest,
  validateCpusetCpus,
} from "../src/index.ts";

async function writeFixtureFiles(
  root: string,
  files: Readonly<Record<string, string>>,
  dirs: readonly string[] = [],
): Promise<void> {
  for (const rel of dirs) {
    await fs.mkdir(path.join(root, rel), { recursive: true });
  }
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
}

function createNoopBus(): RunnerBus {
  return {
    transport: "memory",
    pullJob: async () => null,
    publishJobResult: async () => {},
    publishLive: async () => {},
    publishHeartbeat: async () => {},
    subscribeCancel: async () => ({ unsubscribe() {} }),
    close: async () => {},
  };
}

async function createSelfTestTargets(base: string): Promise<WallSelfTestTargets> {
  const targets: WallSelfTestTargets = {
    secretFile: path.join(base, "secret.key"),
    stateDir: path.join(base, "state"),
    siblingDir: path.join(base, "sibling"),
    blockedTcp: [{ host: "127.0.0.1", port: 5432 }],
  };
  await fs.mkdir(targets.stateDir, { recursive: true });
  await fs.mkdir(targets.siblingDir, { recursive: true });
  await fs.writeFile(targets.secretFile, "super-secret", "utf8");
  return targets;
}

test("(a) probeCpuTopology parses Intel-style hybrid 8P(16 SMT) + 12E = 28 logical CPU sysfs tree", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-sysfs-hybrid-"));
  try {
    const files: Record<string, string> = {
      "system/cpu/online": "0-27\n",
      "cpu_core/cpus": "0-15\n",
      "cpu_atom/cpus": "16-27\n",
    };
    const dirs: string[] = [];
    // 8 P-cores with 2-way SMT: [0,1], [2,3], ..., [14,15]
    for (let core = 0; core < 8; core += 1) {
      const lo = core * 2;
      const hi = lo + 1;
      for (const id of [lo, hi]) {
        files[`system/cpu/cpu${id}/topology/physical_package_id`] = "0\n";
        files[`system/cpu/cpu${id}/topology/core_id`] = `${core * 4}\n`;
        files[`system/cpu/cpu${id}/topology/thread_siblings_list`] = `${lo}-${hi}\n`;
        dirs.push(`system/cpu/cpu${id}/node0`);
      }
    }
    // 12 E-cores without SMT: 16..27
    for (let e = 0; e < 12; e += 1) {
      const id = 16 + e;
      files[`system/cpu/cpu${id}/topology/physical_package_id`] = "0\n";
      files[`system/cpu/cpu${id}/topology/core_id`] = `${32 + e}\n`;
      files[`system/cpu/cpu${id}/topology/thread_siblings_list`] = `${id}\n`;
      dirs.push(`system/cpu/cpu${id}/node0`);
    }
    await writeFixtureFiles(root, files, dirs);

    const topo = await probeCpuTopology({
      sysfsRoot: root,
      platform: "linux",
      cpusetCapability: { enforceable: true, method: "cgroup_cpuset" },
    });
    assert.equal(topo.physicalCores, 20);
    assert.equal(topo.logicalCpus, 28);
    assert.equal(topo.smtEnabled, true);
    assert.equal(topo.hybrid, true);
    assert.equal(topo.numaNodes, 1);
    assert.equal(topo.cpusetEnforceable, true);
    assert.equal(topo.cpusetMethod, "cgroup_cpuset");
    assert.equal(topo.cpusetDetail, undefined);

    assert.equal(topo.groups.length, 2);
    const pGroup = topo.groups[0];
    const eGroup = topo.groups[1];
    assert.ok(pGroup && eGroup);
    assert.equal(pGroup.kind, "p_core");
    assert.equal(pGroup.physicalCores, 8);
    assert.deepEqual(
      pGroup.logicalCpus,
      Array.from({ length: 16 }, (_, i) => i),
    );
    assert.deepEqual(pGroup.primaryLogicalCpus, [0, 2, 4, 6, 8, 10, 12, 14]);
    assert.deepEqual(pGroup.smtSiblings, [
      [0, 1],
      [2, 3],
      [4, 5],
      [6, 7],
      [8, 9],
      [10, 11],
      [12, 13],
      [14, 15],
    ]);

    assert.equal(eGroup.kind, "e_core");
    assert.equal(eGroup.physicalCores, 12);
    assert.deepEqual(
      eGroup.logicalCpus,
      Array.from({ length: 12 }, (_, i) => 16 + i),
    );
    assert.deepEqual(
      eGroup.primaryLogicalCpus,
      Array.from({ length: 12 }, (_, i) => 16 + i),
    );
    assert.equal(eGroup.smtSiblings, undefined);

    // createCpuDevicePlugin attaches cpuTopology onto cpu-0 DeviceInfo
    const cpuPlugin = createCpuDevicePlugin({
      sysfsRoot: root,
      platform: "linux",
      cpusetCapability: { enforceable: true, method: "cgroup_cpuset" },
    });
    const devs = await cpuPlugin.probe();
    assert.equal(devs.length, 1);
    assert.equal(devs[0]?.id, "cpu-0");
    assert.equal(devs[0]?.cpuCores, 28);
    assert.deepEqual(devs[0]?.cpuTopology, topo);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("(b) probeCpuTopology parses uniform dual-socket NUMA SMT tree and ARM cpu_capacity hybrid fallback", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-sysfs-numa-"));
  try {
    // Dual-socket NUMA: 2 sockets x 4 physical cores x 2 SMT = 16 logical CPUs
    // Socket 0 (node0): [0,8], [1,9], [2,10], [3,11]
    // Socket 1 (node1): [4,12], [5,13], [6,14], [7,15]
    const files: Record<string, string> = { "system/cpu/online": "0-15\n" };
    const dirs: string[] = [];
    for (let sock = 0; sock < 2; sock += 1) {
      for (let c = 0; c < 4; c += 1) {
        const p = sock * 4 + c;
        const s = p + 8;
        for (const id of [p, s]) {
          files[`system/cpu/cpu${id}/topology/physical_package_id`] = `${sock}\n`;
          files[`system/cpu/cpu${id}/topology/core_id`] = `${c}\n`;
          files[`system/cpu/cpu${id}/topology/thread_siblings_list`] = `${p},${s}\n`;
          dirs.push(`system/cpu/cpu${id}/node${sock}`);
        }
      }
    }
    await writeFixtureFiles(root, files, dirs);

    const numaTopo = await probeCpuTopology({ sysfsRoot: root, platform: "linux" });
    assert.equal(numaTopo.physicalCores, 8);
    assert.equal(numaTopo.logicalCpus, 16);
    assert.equal(numaTopo.smtEnabled, true);
    assert.equal(numaTopo.hybrid, false);
    assert.equal(numaTopo.numaNodes, 2);
    assert.equal(numaTopo.groups.length, 1);
    assert.equal(numaTopo.groups[0]?.kind, "standard");
    assert.equal(numaTopo.groups[0]?.physicalCores, 8);
    assert.deepEqual(numaTopo.groups[0]?.primaryLogicalCpus, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(numaTopo.groups[0]?.smtSiblings, [
      [0, 8],
      [1, 9],
      [2, 10],
      [3, 11],
      [4, 12],
      [5, 13],
      [6, 14],
      [7, 15],
    ]);

    // ARM big.LITTLE fallback via distinct cpu_capacity (4 big=1024 + 4 little=512, enumerated via cpuN dirs without online file)
    const armRoot = path.join(root, "arm");
    const armFiles: Record<string, string> = {};
    for (let i = 0; i < 4; i += 1) {
      armFiles[`system/cpu/cpu${i}/cpu_capacity`] = "512\n";
      armFiles[`system/cpu/cpu${i}/topology/core_id`] = `${i}\n`;
      armFiles[`system/cpu/cpu${i}/topology/physical_package_id`] = "0\n";
    }
    for (let i = 4; i < 8; i += 1) {
      armFiles[`system/cpu/cpu${i}/cpu_capacity`] = "1024\n";
      armFiles[`system/cpu/cpu${i}/topology/core_id`] = `${i}\n`;
      armFiles[`system/cpu/cpu${i}/topology/physical_package_id`] = "0\n";
    }
    // Offline cpu8 must be ignored during directory enumeration
    armFiles["system/cpu/cpu8/online"] = "0\n";
    armFiles["system/cpu/cpu8/cpu_capacity"] = "1024\n";
    await writeFixtureFiles(armRoot, armFiles);

    const armTopo = await probeCpuTopology({ sysfsRoot: armRoot, platform: "linux" });
    assert.equal(armTopo.hybrid, true);
    assert.equal(armTopo.physicalCores, 8);
    assert.equal(armTopo.logicalCpus, 8);
    assert.equal(armTopo.smtEnabled, false);
    assert.equal(armTopo.groups.length, 2);
    assert.equal(armTopo.groups[0]?.kind, "p_core");
    assert.deepEqual(armTopo.groups[0]?.primaryLogicalCpus, [4, 5, 6, 7]);
    assert.equal(armTopo.groups[1]?.kind, "e_core");
    assert.deepEqual(armTopo.groups[1]?.primaryLogicalCpus, [0, 1, 2, 3]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("(c) probeCpuTopology degrades cleanly on minimal Linux VMs and non-Linux (macOS) hosts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-sysfs-vm-"));
  try {
    // 1. Minimal VM: sysfs directory completely missing
    const emptyVm = await probeCpuTopology({
      sysfsRoot: path.join(root, "does-not-exist"),
      platform: "linux",
      fallbackLogicalCpus: 4,
    });
    assert.equal(emptyVm.physicalCores, 4);
    assert.equal(emptyVm.logicalCpus, 4);
    assert.equal(emptyVm.smtEnabled, false);
    assert.equal(emptyVm.hybrid, false);
    assert.equal(emptyVm.numaNodes, 1);
    assert.equal(emptyVm.cpusetEnforceable, false);
    assert.equal(emptyVm.cpusetMethod, "none");
    assert.deepEqual(emptyVm.groups, [
      {
        kind: "standard",
        label: "CPU cores",
        physicalCores: 4,
        logicalCpus: [0, 1, 2, 3],
        primaryLogicalCpus: [0, 1, 2, 3],
      },
    ]);

    // 2. Linux VM with /system/cpu/online only (no topology/* files)
    await writeFixtureFiles(root, { "system/cpu/online": "0-5\n" });
    const onlineOnlyVm = await probeCpuTopology({ sysfsRoot: root, platform: "linux" });
    assert.equal(onlineOnlyVm.physicalCores, 6);
    assert.equal(onlineOnlyVm.logicalCpus, 6);
    assert.equal(onlineOnlyVm.smtEnabled, false);
    assert.equal(onlineOnlyVm.hybrid, false);
    assert.deepEqual(onlineOnlyVm.groups[0]?.primaryLogicalCpus, [0, 1, 2, 3, 4, 5]);

    // 3. macOS (darwin) fallback ignores sysfsRoot and reports non-enforceable cpuset
    const mac = await probeCpuTopology({
      sysfsRoot: root,
      platform: "darwin",
      fallbackLogicalCpus: 10,
    });
    assert.equal(mac.physicalCores, 10);
    assert.equal(mac.logicalCpus, 10);
    assert.equal(mac.smtEnabled, false);
    assert.equal(mac.hybrid, false);
    assert.equal(mac.numaNodes, 1);
    assert.equal(mac.cpusetEnforceable, false);
    assert.equal(mac.cpusetMethod, "none");
    assert.match(mac.cpusetDetail ?? "", /darwin/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("(d) wall-container enforces --cpuset-cpus, rejects injection/bounds violations, probes delegation honestly, and fails closed when unavailable", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wall-cpuset-"));
  try {
    const spec: ZoneSpec = {
      runId: "run-pin",
      laneId: "lane-0",
      workspaceDir: path.join(base, "ws"),
      scratchDir: path.join(base, "scratch"),
      limits: { memoryMb: 512, diskMb: 128, cpuCores: 4, cpusetCpus: "0,2,4,6" },
    };

    // Valid cpusetCpus passed to --cpuset-cpus on both run and create container args
    const runArgs = buildContainerArgs(spec, ["make", "bench"], {
      engine: "podman",
      image: "alpine:3.20",
      containerName: "thermite-pin-run",
    });
    const runIdx = runArgs.indexOf("--cpuset-cpus");
    assert.ok(runIdx >= 0, "expected --cpuset-cpus in buildContainerArgs");
    assert.equal(runArgs[runIdx + 1], "0,2,4,6");

    const createArgs = buildContainerCreateArgs(spec, {
      engine: "docker",
      image: "alpine:3.20",
      containerName: "thermite-pin-create",
    });
    const createIdx = createArgs.indexOf("--cpuset-cpus");
    assert.ok(createIdx >= 0, "expected --cpuset-cpus in buildContainerCreateArgs");
    assert.equal(createArgs[createIdx + 1], "0,2,4,6");

    // Strict validation & expansion helpers
    assert.equal(validateCpusetCpus("0-3,8,10"), "0-3,8,10");
    assert.deepEqual(expandCpusetCpus("0-3,8,10"), [0, 1, 2, 3, 8, 10]);
    assert.equal(countCpusetCpus("0-3,8,10"), 6);
    assert.equal(countCpusetCpus("0-2,2-4"), 5);

    // Strict injection, whitespace, range-order, and bounds rejection
    const badSpecs = [
      "",
      " 0,2 ",
      "0, 2",
      "0;rm -rf /",
      "0 --privileged",
      "--cpuset-cpus=0",
      "0\n1",
      "-1",
      "4-2",
      "4096",
      "0-4096",
      `${"0,".repeat(130)}1`, // > 256 chars
    ];
    for (const bad of badSpecs) {
      assert.throws(() => validateCpusetCpus(bad), /Invalid cpusetCpus/, `should reject ${bad}`);
      assert.throws(
        () =>
          buildContainerArgs({ ...spec, limits: { ...spec.limits, cpusetCpus: bad } }, ["true"], {
            engine: "podman",
            image: "alpine:3.20",
            containerName: "thermite-bad",
          }),
        /Invalid cpusetCpus/,
      );
    }

    const targets = await createSelfTestTargets(base);

    // selfTest() reports probes.cpuset = "enforced" when container runtime enforces --cpuset-cpus
    const seenCpusetProbeCmds: string[][] = [];
    const okExec: ContainerExecRunner = async (argv) => {
      if (argv[1] === "--version") {
        return {
          exitCode: 0,
          signal: null,
          stdout: "podman 5.2\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      if (argv.includes("--cpuset-cpus")) {
        seenCpusetProbeCmds.push([...argv]);
        return {
          exitCode: 0,
          signal: null,
          stdout: "0\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: "BLOCKED\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    };
    const enforcedWall = createWallContainerPlugin({
      engine: "podman",
      execRunner: okExec,
      probeCpuId: "0",
      platform: "linux",
      gitProbe: async () => ({ ok: true }),
    });
    const okReport = await enforcedWall.selfTest(targets);
    assert.equal(okReport.ok, true, JSON.stringify(okReport));
    assert.equal(okReport.probes.cpuset, "enforced");
    assert.equal(seenCpusetProbeCmds.length, 1);
    assert.ok(seenCpusetProbeCmds[0]?.includes("--cpuset-cpus"));

    // Pinned createZone succeeds once enforced
    const okZone = await enforcedWall.createZone(spec);
    await okZone.destroy();

    // selfTest() reports probes.cpuset = "unavailable: ... Delegate=yes ..." when rootless Podman lacks cgroup v2 cpuset delegation,
    // keeps selfTest().ok true for unpinned runs, and createZone FAILS CLOSED when limits.cpusetCpus is requested (4A).
    const noDelegateExec: ContainerExecRunner = async (argv) => {
      if (argv[1] === "--version") {
        return {
          exitCode: 0,
          signal: null,
          stdout: "podman 5.2\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      if (argv.includes("--cpuset-cpus")) {
        return {
          exitCode: 126,
          signal: null,
          stdout: "",
          stderr:
            "Error: OCI runtime error: crun: the requested cgroup controller 'cpuset' is not available\n",
          timedOut: false,
          cancelled: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: "BLOCKED\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    };
    const noDelegateWall = createWallContainerPlugin({
      engine: "podman",
      execRunner: noDelegateExec,
      probeCpuId: "0",
      platform: "linux",
      gitProbe: async () => ({ ok: true }),
    });
    const noDelReport = await noDelegateWall.selfTest(targets);
    assert.equal(
      noDelReport.ok,
      true,
      "unpinned workloads must remain eligible when only cpuset delegation is absent",
    );
    assert.match(noDelReport.probes.cpuset ?? "", /^unavailable:/);
    assert.match(noDelReport.probes.cpuset ?? "", /Delegate=yes/);

    // Unpinned createZone still works
    const unpinnedZone = await noDelegateWall.createZone({
      ...spec,
      limits: { memoryMb: 512, diskMb: 128, cpuCores: 2 },
    });
    await unpinnedZone.destroy();

    // Pinned createZone MUST fail closed (4A)
    await assert.rejects(() => noDelegateWall.createZone(spec), /unenforceable.*Delegate=yes/i);

    // Rootless cgroup v1 stderr warning ("Resource limits are not supported and ignored...")
    // must ALSO report unavailable + fail closed even when container exits 0.
    const warnOnlyWall = createWallContainerPlugin({
      engine: "podman",
      probeCpuId: "0",
      platform: "linux",
      gitProbe: async () => ({ ok: true }),
      execRunner: async (argv) => ({
        exitCode: 0,
        signal: null,
        stdout:
          argv[1] === "--version"
            ? "podman 4.9\n"
            : argv.includes("--cpuset-cpus")
              ? "0\n"
              : "BLOCKED\n",
        stderr: argv.includes("--cpuset-cpus")
          ? "Resource limits are not supported and ignored on cgroups V1 rootless systems\n"
          : "",
        timedOut: false,
        cancelled: false,
      }),
    });
    const warnReport = await warnOnlyWall.selfTest(targets);
    assert.equal(warnReport.ok, true);
    assert.match(warnReport.probes.cpuset ?? "", /^unavailable:.*Delegate=yes/);
    await assert.rejects(() => warnOnlyWall.createZone(spec), /unenforceable.*Delegate=yes/i);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("(e) wall-host wraps argv with taskset -c on Linux, preserves boundary='app', and fails closed when taskset/OS lacks support (4A)", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-host-cpuset-"));
  try {
    const targets = await createSelfTestTargets(base);
    const seenArgvs: string[][] = [];
    const mockHostExec: ContainerExecRunner = async (argv) => {
      seenArgvs.push([...argv]);
      return {
        exitCode: 0,
        signal: null,
        stdout: "ok\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    };

    // 1. Linux with taskset available -> boundary: "app", probes.cpuset: "taskset", wraps exec with taskset -c
    const linuxHost = createHostWallPlugin({
      platform: "linux",
      execRunner: mockHostExec,
      gitProbe: async () => ({ ok: true }),
      tasksetProbe: async () => ({ ok: true }),
    });
    assert.equal(linuxHost.capabilities.boundary, "app");
    const linuxReport = await linuxHost.selfTest(targets);
    assert.equal(linuxReport.ok, true, JSON.stringify(linuxReport));
    assert.equal(linuxReport.boundary, "app");
    assert.equal(linuxReport.probes.cpuset, "taskset");

    const pinnedZone = await linuxHost.createZone({
      runId: "run-host-pin",
      laneId: "lane-0",
      workspaceDir: path.join(base, "ws1"),
      scratchDir: path.join(base, "scr1"),
      limits: { memoryMb: 256, diskMb: 64, cpusetCpus: "0,2" },
    });
    await pinnedZone.exec(["python3", "bench.py"]);
    await pinnedZone.destroy();
    assert.deepEqual(seenArgvs, [["taskset", "-c", "0,2", "python3", "bench.py"]]);

    // Invalid cpusetCpus rejected on wall-host too
    await assert.rejects(
      () =>
        linuxHost.createZone({
          runId: "run-host-bad",
          laneId: "lane-0",
          workspaceDir: path.join(base, "ws-bad"),
          scratchDir: path.join(base, "scr-bad"),
          limits: { memoryMb: 256, diskMb: 64, cpusetCpus: "0;id" },
        }),
      /Invalid cpusetCpus/,
    );

    // 2. Linux WITHOUT taskset -> probes.cpuset = "unavailable: install util-linux for taskset", pinned createZone fails closed (4A)
    const missingTasksetHost = createHostWallPlugin({
      platform: "linux",
      gitProbe: async () => ({ ok: true }),
      execRunner: async (argv) => {
        if (argv[0] === "taskset") {
          const err = new Error("spawn taskset ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      },
    });
    const noTsReport = await missingTasksetHost.selfTest(targets);
    assert.equal(noTsReport.ok, true);
    assert.equal(noTsReport.boundary, "app");
    assert.equal(noTsReport.probes.cpuset, "unavailable: install util-linux for taskset");

    await assert.rejects(
      () =>
        missingTasksetHost.createZone({
          runId: "run-no-ts",
          laneId: "lane-0",
          workspaceDir: path.join(base, "ws2"),
          scratchDir: path.join(base, "scr2"),
          limits: { memoryMb: 256, diskMb: 64, cpusetCpus: "0,2" },
        }),
      /unenforceable.*taskset/i,
    );

    // 3. macOS (darwin) wall-host -> probes.cpuset unavailable, pinned createZone fails closed (4A)
    const macHost = createHostWallPlugin({
      platform: "darwin",
      gitProbe: async () => ({ ok: true }),
    });
    const macReport = await macHost.selfTest(targets);
    assert.equal(macReport.ok, true);
    assert.equal(macReport.boundary, "app");
    assert.match(macReport.probes.cpuset ?? "", /^unavailable:.*darwin/i);

    await assert.rejects(
      () =>
        macHost.createZone({
          runId: "run-mac-pin",
          laneId: "lane-0",
          workspaceDir: path.join(base, "ws3"),
          scratchDir: path.join(base, "scr3"),
          limits: { memoryMb: 256, diskMb: 64, cpusetCpus: "0" },
        }),
      /unenforceable.*darwin/i,
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("(f) worker propagates resourceLease.cpusetCpus, derives pinned env/thread counts, fails closed on unenforceable wall, and wires cpuset capability onto cpu-0 topology", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-worker-cpuset-"));
  try {
    // 1. Direct buildResourceEnv check with mixed range + list ("0-3,8,10" => 6 CPUs)
    const pinnedEnv = buildResourceEnv({ memoryMb: 2048, cpuCores: 8, cpusetCpus: "0-3,8,10" });
    assert.equal(pinnedEnv.THERMITE_CPUSET_CPUS, "0-3,8,10");
    assert.equal(pinnedEnv.THERMITE_CPU_PINNED, "1");
    assert.equal(pinnedEnv.OMP_NUM_THREADS, "6");
    assert.equal(pinnedEnv.OPENBLAS_NUM_THREADS, "6");
    assert.equal(pinnedEnv.MKL_NUM_THREADS, "6");
    assert.equal(pinnedEnv.NUMEXPR_NUM_THREADS, "6");
    assert.equal(pinnedEnv.RAYON_NUM_THREADS, "6");
    assert.equal(pinnedEnv.THERMITE_CPU_CORES, "8");

    // 2. Worker propagates job.resourceLease.cpusetCpus into zone.limits.cpusetCpus and child env
    const seenSpecs: ZoneSpec[] = [];
    const seenEnvs: Array<Record<string, string> | undefined> = [];
    const baseWall = createHostTestWallPlugin({
      platform: "linux",
      tasksetProbe: async () => ({ ok: true }),
      execRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: false,
      }),
    });
    const spyWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        seenSpecs.push(spec);
        const z = await baseWall.createZone(spec);
        return {
          ...z,
          async exec(_argv, opts) {
            seenEnvs.push(opts?.env ? { ...opts.env } : undefined);
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };

    const worker = createRunnerWorker({
      machineId: "m-pin-1",
      bus: createNoopBus(),
      wall: spyWall,
      devicePlugins: [],
      workRoot: joinPath(dir, "work"),
    });

    const res = await worker.processOne({
      job: {
        jobId: "job-pin-1",
        runId: "run-pin",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        resourceLease: {
          gpuMilliShare: 0,
          cpuCores: 4,
          cpusetCpus: "0,2,4,6",
          memoryMb: 4096,
        },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(res.outcome, "ok", JSON.stringify(res));
    assert.equal(seenSpecs[0]?.limits.cpusetCpus, "0,2,4,6");
    assert.equal(seenEnvs[0]?.THERMITE_CPUSET_CPUS, "0,2,4,6");
    assert.equal(seenEnvs[0]?.THERMITE_CPU_PINNED, "1");
    assert.equal(seenEnvs[0]?.OMP_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.OPENBLAS_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.MKL_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.NUMEXPR_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.RAYON_NUM_THREADS, "4");

    // Range cpuset ("0-3,8,10" = 6 CPUs) + explicit job.env override preserved
    const resRange = await worker.processOne({
      job: {
        jobId: "job-pin-range",
        runId: "run-pin",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        resourceLease: {
          gpuMilliShare: 0,
          cpuCores: 12,
          cpusetCpus: "0-3,8,10",
          memoryMb: 2048,
        },
        env: { OMP_NUM_THREADS: "3" },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(resRange.outcome, "ok", JSON.stringify(resRange));
    assert.equal(seenSpecs[1]?.limits.cpusetCpus, "0-3,8,10");
    assert.equal(seenEnvs[1]?.THERMITE_CPUSET_CPUS, "0-3,8,10");
    assert.equal(seenEnvs[1]?.THERMITE_CPU_PINNED, "1");
    assert.equal(seenEnvs[1]?.OMP_NUM_THREADS, "3", "explicit job.env overrides OMP_NUM_THREADS");
    assert.equal(seenEnvs[1]?.OPENBLAS_NUM_THREADS, "6");
    assert.equal(seenEnvs[1]?.MKL_NUM_THREADS, "6");
    assert.equal(seenEnvs[1]?.NUMEXPR_NUM_THREADS, "6");

    // 3. Unenforceable wall (macOS host wall) fails closed on pinned job with crash_infra & actionable error
    const macWorker = createRunnerWorker({
      machineId: "m-pin-mac",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin({ platform: "darwin", gitProbe: async () => ({ ok: true }) }),
      devicePlugins: [],
      workRoot: joinPath(dir, "work-mac"),
    });
    const macRes = await macWorker.processOne({
      job: {
        jobId: "job-pin-mac",
        runId: "run-pin",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        resourceLease: { gpuMilliShare: 0, cpuCores: 2, cpusetCpus: "0,2", memoryMb: 1024 },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(macRes.outcome, "crash_infra");
    assert.match(macRes.error ?? "", /unenforceable/i);

    // 4. runActiveWallSelfTest wires wall.selfTest() cpuset enforceability onto cpu-0 DeviceInfo.cpuTopology
    const sysfsFixture = path.join(dir, "sysfs");
    await writeFixtureFiles(sysfsFixture, {
      "system/cpu/online": "0-3\n",
      "cpu_core/cpus": "0-1\n",
      "cpu_atom/cpus": "2-3\n",
      "system/cpu/cpu0/topology/thread_siblings_list": "0-1\n",
      "system/cpu/cpu1/topology/thread_siblings_list": "0-1\n",
      "system/cpu/cpu2/topology/thread_siblings_list": "2\n",
      "system/cpu/cpu3/topology/thread_siblings_list": "3\n",
    });
    const cpuPlug = createCpuDevicePlugin({ sysfsRoot: sysfsFixture, platform: "linux" });
    const targets = await createSelfTestTargets(dir);

    const containerWall = createWallContainerPlugin({
      engine: "podman",
      probeCpuId: "0",
      platform: "linux",
      gitProbe: async () => ({ ok: true }),
      execRunner: async (argv) => ({
        exitCode: 0,
        signal: null,
        stdout:
          argv[1] === "--version"
            ? "podman 5\n"
            : argv.includes("--cpuset-cpus")
              ? "0\n"
              : "BLOCKED\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      }),
    });
    const containerProof = await runActiveWallSelfTest(
      containerWall,
      targets,
      async () => ({ ok: true }),
      {
        devicePlugins: [cpuPlug],
        containerEngine: "podman",
      },
    );
    assert.equal(containerProof.passed, true);
    const cDev = containerProof.devices?.find((d) => d.id === "cpu-0");
    assert.equal(cDev?.cpuTopology?.cpusetEnforceable, true);
    assert.equal(cDev?.cpuTopology?.cpusetMethod, "cgroup_cpuset");
    assert.equal(cDev?.cpuTopology?.cpusetDetail, undefined);
    assert.equal(cDev?.cpuTopology?.hybrid, true);

    const hostWallNoTs = createHostWallPlugin({
      platform: "linux",
      gitProbe: async () => ({ ok: true }),
      tasksetProbe: async () => ({ ok: false, detail: "install util-linux for taskset" }),
    });
    const hostProof = await runActiveWallSelfTest(
      hostWallNoTs,
      targets,
      async () => ({ ok: true }),
      {
        devicePlugins: [cpuPlug],
      },
    );
    assert.equal(hostProof.passed, true);
    const hDev = hostProof.devices?.find((d) => d.id === "cpu-0");
    assert.equal(hDev?.cpuTopology?.cpusetEnforceable, false);
    assert.equal(hDev?.cpuTopology?.cpusetMethod, "none");
    assert.match(hDev?.cpuTopology?.cpusetDetail ?? "", /util-linux/i);

    // self_test job result returns enriched cpu-0 topology to Control
    const stWorker = createRunnerWorker({
      machineId: "m-pin-st",
      bus: createNoopBus(),
      wall: containerWall,
      devicePlugins: [cpuPlug],
      selfTestTargets: targets,
      gitProbe: async () => ({ ok: true }),
      workRoot: joinPath(dir, "work-st"),
    });
    const stRes = await stWorker.processOne({
      job: {
        jobId: "self_test:m-pin-st:1",
        runId: "system",
        kind: "self_test",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        selfTestNonce: "nonce-pin-1",
      },
      ack: async () => {},
    });
    assert.equal(stRes.outcome, "ok", JSON.stringify(stRes));
    const stCpu = stRes.devices?.find((d) => d.id === "cpu-0");
    assert.equal(stCpu?.cpuTopology?.cpusetEnforceable, true);
    assert.equal(stCpu?.cpuTopology?.cpusetMethod, "cgroup_cpuset");
    assert.equal(stCpu?.cpuTopology?.hybrid, true);

    assert.deepEqual(
      deriveCpusetCapabilityFromWallReport({ boundary: "app", probes: { cpuset: "taskset" } }),
      { enforceable: true, method: "taskset" },
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("(g) concurrent disjoint CPU-pinned jobs allocate & execute concurrently on default device-cpu + worker without exclusive collision", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-cpu-pin-concurrent-"));
  try {
    // 1. Direct device-cpu fractional behavior: explicit exclusive:false without milliShare
    //    defaults to 1m (never 1000m) and checkDrained stays true while non-exclusive jobs run.
    const directCpu = createCpuDevicePlugin({ loadAvg: () => [0.1] });
    const a1 = await directCpu.allocate(["cpu-0"], "direct-1", { exclusive: false });
    assert.equal(
      (await directCpu.checkDrained(["cpu-0"], { exclusive: false, milliShare: 1 })).drained,
      true,
    );
    assert.equal((await directCpu.checkDrained(["cpu-0"], { exclusive: false })).drained, true);
    const a2 = await directCpu.allocate(["cpu-0"], "direct-2", {
      exclusive: false,
      milliShare: 1,
    });
    const directTel = await directCpu.telemetry();
    assert.equal(directTel[0]?.activeSlots, 2);
    assert.equal(directTel[0]?.allocatedMilliShare, 2);
    assert.equal(
      (await directCpu.checkDrained(["cpu-0"], { exclusive: false, milliShare: 1 })).drained,
      true,
    );
    await a1.release();
    await a2.release();

    // Empty thread_siblings_list falls through to core_cpus_list in probeCpuTopology.
    const emptySibRoot = path.join(dir, "sysfs-empty-sib");
    await writeFixtureFiles(emptySibRoot, {
      "system/cpu/online": "0-1\n",
      "system/cpu/cpu0/topology/thread_siblings_list": "\n",
      "system/cpu/cpu0/topology/core_cpus_list": "0-1\n",
      "system/cpu/cpu1/topology/thread_siblings_list": "\n",
      "system/cpu/cpu1/topology/core_cpus_list": "0-1\n",
    });
    const fallbackTopo = await probeCpuTopology({ sysfsRoot: emptySibRoot, platform: "linux" });
    assert.equal(fallbackTopo.physicalCores, 1);
    assert.equal(fallbackTopo.logicalCpus, 2);
    assert.equal(fallbackTopo.smtEnabled, true);
    assert.deepEqual(fallbackTopo.groups[0]?.smtSiblings, [[0, 1]]);

    // 2. End-to-end concurrent execution on DEFAULT createCpuDevicePlugin() + createRunnerWorker():
    //    job 1 has exclusive:false, job 2 has exclusive:undefined — both must enter exec simultaneously.
    const cpuPlugin = createCpuDevicePlugin({ loadAvg: () => [0.1] });
    const seenCpusets: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let midFlightDrained = false;
    let midFlightSlots = 0;
    let midFlightMilli = 0;
    let releaseBarrier!: () => void;
    const bothInside = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const baseWall = createHostTestWallPlugin({
      platform: "linux",
      tasksetProbe: async () => ({ ok: true }),
      execRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: false,
      }),
    });
    const barrierWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        if (spec.limits.cpusetCpus) seenCpusets.push(spec.limits.cpusetCpus);
        const z = await baseWall.createZone(spec);
        return {
          ...z,
          async exec() {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            if (inFlight === 2) {
              const dr = await cpuPlugin.checkDrained(["cpu-0"], {
                exclusive: false,
                milliShare: 1,
              });
              midFlightDrained = dr.drained;
              const tel = await cpuPlugin.telemetry();
              midFlightSlots = tel[0]?.activeSlots ?? 0;
              midFlightMilli = tel[0]?.allocatedMilliShare ?? 0;
              releaseBarrier();
            }
            const timedOut = await Promise.race([
              bothInside.then(() => false),
              new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 3_000)),
            ]);
            inFlight -= 1;
            assert.equal(timedOut, false, "second CPU-pinned job never reached exec concurrently");
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };

    const worker = createRunnerWorker({
      machineId: "m-pin-concurrent",
      bus: createNoopBus(),
      wall: barrierWall,
      devicePlugins: [cpuPlugin],
      deviceAcquireWaitMs: 0,
      workRoot: joinPath(dir, "work-concurrent"),
    });

    const [r1, r2] = await Promise.all([
      worker.processOne({
        job: {
          jobId: "job-pin-a",
          runId: "run-pin-conc",
          kind: "measure",
          deviceIds: ["cpu-0"],
          deadlineAt: Date.now() + 10_000,
          resourceLease: {
            gpuMilliShare: 0,
            cpuCores: 2,
            cpusetCpus: "0,2",
            memoryMb: 1024,
            exclusive: false,
          },
          command: ["true"],
        },
        ack: async () => {},
      }),
      worker.processOne({
        job: {
          jobId: "job-pin-b",
          runId: "run-pin-conc",
          kind: "measure",
          deviceIds: ["cpu-0"],
          deadlineAt: Date.now() + 10_000,
          resourceLease: {
            gpuMilliShare: 0,
            cpuCores: 2,
            cpusetCpus: "4,6",
            memoryMb: 1024,
          },
          command: ["true"],
        },
        ack: async () => {},
      }),
    ]);

    assert.equal(r1.outcome, "ok", JSON.stringify(r1));
    assert.equal(r2.outcome, "ok", JSON.stringify(r2));
    assert.equal(maxInFlight, 2, "expected both CPU-pinned jobs to run simultaneously");
    assert.equal(midFlightDrained, true);
    assert.equal(midFlightSlots, 2);
    assert.equal(midFlightMilli, 2);
    assert.deepEqual([...seenCpusets].sort(), ["0,2", "4,6"]);
    const afterTel = await cpuPlugin.telemetry();
    assert.equal(afterTel[0]?.activeSlots, 0);
    assert.equal(afterTel[0]?.allocatedMilliShare, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("(h) probeContainerCpuset rejects non-Linux hosts without spawning and verifies kernel Cpus_allowed_list honestly on Linux", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-cpuset-probe-honest-"));
  try {
    // 1. macOS (darwin): returns ok:false immediately without spawning a container
    let macSpawnCount = 0;
    const macExec: ContainerExecRunner = async () => {
      macSpawnCount += 1;
      return {
        exitCode: 0,
        signal: null,
        stdout: "0\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    };
    const macRes = await probeContainerCpuset("docker", "alpine:3.20", macExec, "0", "darwin");
    assert.equal(macRes.ok, false);
    assert.match(macRes.detail ?? "", /Linux host.*darwin/i);
    assert.equal(macSpawnCount, 0, "darwin probe must not spawn a container");

    // WallContainer plugin on darwin also skips --cpuset-cpus probe container and fails closed on pinned zone
    const targets = await createSelfTestTargets(base);
    let macCpusetSpawns = 0;
    const macWall = createWallContainerPlugin({
      engine: "docker",
      platform: "darwin",
      probeCpuId: "0",
      gitProbe: async () => ({ ok: true }),
      execRunner: async (argv) => {
        if (argv.includes("--cpuset-cpus")) macCpusetSpawns += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout: argv[1] === "--version" ? "Docker version 27.0\n" : "BLOCKED\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      },
    });
    const macWallReport = await macWall.selfTest(targets);
    assert.equal(macWallReport.ok, true);
    assert.match(macWallReport.probes.cpuset ?? "", /^unavailable:.*Linux host.*darwin/i);
    assert.equal(macCpusetSpawns, 0);
    await assert.rejects(
      () =>
        macWall.createZone({
          runId: "run-mac-container-pin",
          laneId: "lane-0",
          workspaceDir: path.join(base, "ws"),
          scratchDir: path.join(base, "scr"),
          limits: { memoryMb: 256, diskMb: 64, cpusetCpus: "0" },
        }),
      /unenforceable.*darwin/i,
    );

    // 2. Linux happy path: probes Cpus_allowed_list from /proc/self/status and succeeds only when stdout matches cpuId
    const seenProbeArgvs: string[][] = [];
    const okLinux = await probeContainerCpuset(
      "podman",
      "alpine:3.20",
      async (argv) => {
        seenProbeArgvs.push([...argv]);
        return {
          exitCode: 0,
          signal: null,
          stdout: "2\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      },
      "2",
      "linux",
    );
    assert.equal(okLinux.ok, true, JSON.stringify(okLinux));
    assert.equal(seenProbeArgvs.length, 1);
    assert.deepEqual(seenProbeArgvs[0]?.slice(-3), [
      "sh",
      "-c",
      "awk '/^Cpus_allowed_list:/{print $2}' /proc/self/status",
    ]);

    // 3. Linux silent ignore: exit 0 with unpinned Cpus_allowed_list ("0-15") or empty output fails closed
    const silentIgnore = await probeContainerCpuset(
      "podman",
      "alpine:3.20",
      async () => ({
        exitCode: 0,
        signal: null,
        stdout: "0-15\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      }),
      "0",
      "linux",
    );
    assert.equal(silentIgnore.ok, false);
    assert.match(
      silentIgnore.detail ?? "",
      /ignored --cpuset-cpus 0.*observed Cpus_allowed_list=0-15.*Delegate=yes/i,
    );

    const emptyObserved = await probeContainerCpuset(
      "podman",
      "alpine:3.20",
      async () => ({
        exitCode: 0,
        signal: null,
        stdout: "\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      }),
      "0",
      "linux",
    );
    assert.equal(emptyObserved.ok, false);
    assert.match(emptyObserved.detail ?? "", /observed Cpus_allowed_list=empty/);

    // 4. Linux stderr warnings fail closed even when exit 0 and stdout echoes cpuId
    for (const stderrWarning of [
      "WARNING: ignoring --cpuset-cpus because cgroup controller is unavailable\n",
      "Your kernel does not support cpuset limits\n",
      "cpuset controller is not enabled\n",
      "cpuset flag ignoring requested CPU mask\n",
    ]) {
      const warnRes = await probeContainerCpuset(
        "docker",
        "alpine:3.20",
        async () => ({
          exitCode: 0,
          signal: null,
          stdout: "0\n",
          stderr: stderrWarning,
          timedOut: false,
          cancelled: false,
        }),
        "0",
        "linux",
      );
      assert.equal(warnRes.ok, false, `expected failure for stderr: ${stderrWarning}`);
      assert.match(warnRes.detail ?? "", /Delegate=yes/);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

function joinPath(a: string, b: string): string {
  return path.join(a, b);
}
