import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CORE_ACTIONS,
  getCoreAction,
  MachineRuntimeCapabilitiesSchema,
  WallBoundarySchema,
} from "../src/api/index.ts";
import {
  findEditableDockerfileCopyOverlaps,
  findEditableJudgeScriptOverlaps,
  formatEditableDockerfileCopyWarnings,
  formatEditableJudgeScriptOverlapWarnings,
  parseCampaignYaml,
} from "../src/campaign/index.ts";
import { parseGitRemoteUrl, validateSafeRepoUrl } from "../src/git/index.ts";
import {
  type ControlState,
  createInitialState,
  filterMachinesByIsolationPreference,
  getPinnedMachineIds,
  isContainerIsolatedMachine,
  type JobDispatchRuntime,
  type MachineState,
  type RunState,
  reduce,
  selectActiveDirectives,
  selectEligibleMachine,
  selectJudgeMachineAndPool,
} from "../src/machine/index.ts";
import type { ExecOpts, WallBoundary, ZoneExecOptions, ZoneSpec } from "../src/plugin/wall.ts";

const mkMachine = (id: string, ov: Partial<MachineState> = {}): MachineState => ({
  machineId: id,
  status: "online",
  degraded: false,
  wallPlugin: "wall-container",
  wallVersion: "1.0.0",
  wallBoundary: "container",
  wallPassed: true,
  devices: [{ id: "cpu0", kind: "cpu", name: "CPU (8 cores)", cpuCores: 8 }],
  telemetry: [],
  activeJobs: [],
  infraCrashStreak: 0,
  enrolledAt: 1_000,
  ...ov,
});

const mkRun = (runId: string, ov: Partial<RunState> = {}): RunState => ({
  runId,
  campaignId: `camp-${runId}`,
  mode: "hill_climb",
  status: "running",
  config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
  infraCrashStreak: 0,
  advisorsPaused: false,
  advisorLastAt: {},
  activeDirectives: [],
  pendingAudits: {},
  pendingRejudges: [],
  lanes: {},
  hypotheses: {},
  ...ov,
});

const stateWith = (ms: readonly MachineState[], rs: readonly RunState[] = []): ControlState => ({
  ...createInitialState(),
  machines: Object.fromEntries(ms.map((m) => [m.machineId, m])),
  runs: Object.fromEntries(rs.map((r) => [r.runId, r])),
});

describe("Wave 0: wallBoundary stamping, isolation preference & pinning (REQ-196)", () => {
  it("stamps wallBoundary on enrolled/wall_checked and classifies isolated vs app boundaries", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "machine.enrolled",
        machineId: "m-c",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        wallBoundary: "container",
        runtimeCapabilities: { allowHostHiddenInputs: false },
      },
      1_000,
    ).state;
    assert.equal(s.machines["m-c"]?.wallBoundary, "container");
    assert.equal(s.machines["m-c"]?.runtimeCapabilities?.allowHostHiddenInputs, false);
    s = reduce(
      s,
      { type: "machine.wall_checked", machineId: "m-c", passed: true, proofDigest: "sha256:a" },
      1_050,
    ).state;
    assert.equal(s.machines["m-c"]?.wallBoundary, "container");
    s = reduce(
      s,
      {
        type: "machine.wall_checked",
        machineId: "m-c",
        passed: true,
        proofDigest: "sha256:b",
        wallBoundary: "microvm",
      },
      1_100,
    ).state;
    assert.equal(s.machines["m-c"]?.wallBoundary, "microvm");
    s = reduce(
      s,
      {
        type: "machine.enrolled",
        machineId: "m-leg",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      },
      1_150,
    ).state;
    assert.equal(s.machines["m-leg"]?.wallBoundary, undefined);

    for (const b of [
      "container",
      "os",
      "microvm",
      "wasm",
    ] as const satisfies readonly WallBoundary[]) {
      assert.equal(
        isContainerIsolatedMachine(mkMachine(b, { wallPlugin: "custom", wallBoundary: b })),
        true,
      );
      assert.equal(
        isContainerIsolatedMachine(
          mkMachine(`${b}-fail`, { wallPlugin: "custom", wallBoundary: b, wallPassed: false }),
        ),
        false,
        `unverified wallPassed=false machine with wallBoundary=${b} must not classify as isolated`,
      );
    }
    assert.equal(
      isContainerIsolatedMachine(
        mkMachine("a", { wallPlugin: "wall-container", wallBoundary: "app" }),
      ),
      false,
    );
    assert.equal(
      isContainerIsolatedMachine(
        mkMachine("lc", {
          wallBoundary: undefined,
          wallPlugin: "wall-container",
          wallPassed: true,
        }),
      ),
      true,
    );
    assert.equal(
      isContainerIsolatedMachine(
        mkMachine("lh", { wallBoundary: undefined, wallPlugin: "wall-host", wallPassed: true }),
      ),
      false,
    );
    assert.equal(
      isContainerIsolatedMachine(
        mkMachine("lf", {
          wallBoundary: undefined,
          wallPlugin: "wall-container",
          wallPassed: false,
        }),
      ),
      false,
    );
  });

  it("enforces pre-headroom non-spillover, solo wall-host scheduling, and pools[*].machineId pinning", () => {
    const mHost = mkMachine("a-host", {
      wallPlugin: "wall-host",
      wallBoundary: "app",
      activeJobs: [],
    });
    const mIso = mkMachine("z-iso", {
      wallPlugin: "wall-container",
      wallBoundary: "container",
      activeJobs: ["j1", "j2"],
    });
    const run = mkRun("r1");
    const st = stateWith([mHost, mIso], [run]);
    assert.equal(selectEligibleMachine(st, run)?.machineId, "z-iso");
    assert.equal(selectJudgeMachineAndPool(st, run)?.machine.machineId, "z-iso");

    const hostOnlyHeadroom = (m: MachineState) => m.machineId === "a-host";
    assert.equal(
      selectEligibleMachine(st, run, undefined, { hasHeadroom: hostOnlyHeadroom }),
      undefined,
    );
    assert.equal(
      selectJudgeMachineAndPool(st, run, undefined, { hasHeadroom: hostOnlyHeadroom }),
      undefined,
    );

    const unpinnedPoolRun = mkRun("rp", {
      config: { ...run.config, resources: { pools: [{ poolId: "j-any", role: "judge" }] } },
    });
    assert.equal(
      selectJudgeMachineAndPool(
        stateWith([mHost, mIso], [unpinnedPoolRun]),
        unpinnedPoolRun,
        undefined,
        { hasHeadroom: hostOnlyHeadroom },
      ),
      undefined,
    );

    // Solo wall-host and non-overlapping Metal pool schedule cleanly
    const macHost = mkMachine("mac", {
      wallPlugin: "wall-host",
      wallBoundary: "app",
      devices: [
        { id: "cpu0", kind: "cpu", name: "M3 (12 cores)", cpuCores: 12 },
        { id: "metal0", kind: "metal", name: "Metal GPU" },
      ],
    });
    assert.equal(selectEligibleMachine(stateWith([macHost], [run]), run)?.machineId, "mac");
    assert.equal(
      selectJudgeMachineAndPool(stateWith([macHost, mIso], [run]), run, "metal")?.machine.machineId,
      "mac",
    );

    // Explicit pinning counts machineId, machines[*], and pools[*].machineId
    assert.deepEqual(
      getPinnedMachineIds({
        machineId: "m1",
        machines: [{ machineId: "m2" }, { machineId: "m1" }],
        pools: [
          { poolId: "w", role: "worker", machineId: "m3" },
          { poolId: "j", role: "judge" },
        ],
      }),
      ["m1", "m2", "m3"],
    );
    const pinnedPoolRun = mkRun("rpin", {
      config: {
        ...run.config,
        resources: { pools: [{ poolId: "jh", role: "judge", machineId: "a-host" }] },
      },
    });
    assert.equal(
      selectJudgeMachineAndPool(stateWith([mHost, mIso], [pinnedPoolRun]), pinnedPoolRun)?.machine
        .machineId,
      "a-host",
    );

    // Worker pool pinned to wall-host must not let unpinned judge pool spill onto wall-host
    const splitRun = mkRun("rsplit", {
      config: {
        ...run.config,
        resources: {
          pools: [
            { poolId: "wh", role: "worker", machineId: "a-host" },
            { poolId: "j", role: "judge" },
          ],
        },
      },
    });
    assert.equal(
      selectJudgeMachineAndPool(stateWith([mHost, mIso], [splitRun]), splitRun, undefined, {
        hasHeadroom: hostOnlyHeadroom,
      }),
      undefined,
    );
    assert.deepEqual(
      filterMachinesByIsolationPreference([mHost, mIso]).map((m) => m.machineId),
      ["z-iso"],
    );
    assert.deepEqual(
      filterMachinesByIsolationPreference([mHost, mIso], ["a-host"]).map((m) => m.machineId),
      ["a-host", "z-iso"],
    );
  });
});

describe("Wave 0: Auditor directives, API/wall contracts, campaign overlaps & file:// host check", () => {
  it("ignores auditor directives in reduce and filters historical auditor directives in selectActiveDirectives", () => {
    let s = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-aud",
        campaignId: "c",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    ).state;
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "r-aud",
        role: "teacher",
        directives: [{ id: "t-1", kind: "focus", instruction: "Vectorize", sourceRole: "teacher" }],
      },
      1_100,
    ).state;
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "r-aud",
        role: "auditor",
        targetId: "att-1",
        finding: { kind: "defect", summary: "Hidden fail" },
        directives: [
          { id: "aud-1", kind: "constraint", instruction: "Leak", sourceRole: "auditor" },
        ],
      },
      1_200,
    ).state;
    const run = s.runs["r-aud"];
    assert.ok(run);
    assert.deepEqual(
      run.activeDirectives.map((d) => d.id),
      ["t-1"],
    );
    const historical: RunState = {
      ...run,
      activeDirectives: [
        ...run.activeDirectives,
        { id: "aud-old", kind: "avoid", instruction: "Old leak", sourceRole: "auditor" },
        { id: "own-1", kind: "constraint", instruction: "Owner rule", sourceRole: "owner" },
      ],
    };
    assert.deepEqual(
      selectActiveDirectives(historical, "lane-1", 1_300).map((d) => d.id),
      ["t-1", "own-1"],
    );
  });

  it("keeps CORE_ACTIONS=96 with described wallBoundary/allowHostHiddenInputs and additive wall/dispatch types", async () => {
    assert.equal(CORE_ACTIONS.length, 96);
    assert.equal(
      getCoreAction("machines.enroll").input.parse({
        token: "t",
        publicKey: "UABC",
        name: "r1",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        wallBoundary: "container",
        devices: [],
      }).wallBoundary,
      "container",
    );
    assert.throws(() => WallBoundarySchema.parse("bad"));
    const out = getCoreAction("machines.get").output.parse({
      machineId: "m1",
      name: "r1",
      status: "online",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      wallBoundary: "app",
      wallPassed: true,
      devices: [],
      runtimeCapabilities: { allowHostHiddenInputs: true },
    });
    assert.equal(out.runtimeCapabilities?.allowHostHiddenInputs, true);
    assert.ok(
      (MachineRuntimeCapabilitiesSchema.shape.allowHostHiddenInputs.description ?? "").length > 10,
    );
    assert.throws(() =>
      MachineRuntimeCapabilitiesSchema.parse({
        allowHostHiddenInputs: "yes" as unknown as boolean,
      }),
    );

    const seen: string[] = [];
    const assertWritePath = async (p: string) => {
      seen.push(p);
    };
    const execOpts: ZoneExecOptions = { assertWritePath };
    const alias: ExecOpts = execOpts;
    const spec: ZoneSpec = {
      runId: "r",
      laneId: "l",
      workspaceDir: "/w",
      scratchDir: "/s",
      limits: { memoryMb: 64, diskMb: 64 },
      assertWritePath,
    };
    await alias.assertWritePath?.("a.c");
    await spec.assertWritePath?.("b.sh");
    assert.deepEqual(seen, ["a.c", "b.sh"]);

    const rt: JobDispatchRuntime = {
      artifactPrepToken: "tok",
      artifactPrepTokens: { hf: "tok-hf" },
      hiddenArtifactMounts: [{ artifact: "hidden-eval", target: "/eval", provider: "hf" }],
    };
    assert.equal(rt.artifactPrepTokens?.hf, "tok-hf");
    assert.equal(rt.hiddenArtifactMounts?.[0]?.target, "/eval");
  });

  it("detects editable judge-script and Dockerfile COPY/ADD overlaps and rejects foreign file:// hosts", () => {
    const overlaps = findEditableJudgeScriptOverlaps({
      editable_paths: ["**"],
      build: "python3 scripts/build.py && cc -O3 src/matmul.c -o build/matmul",
      check: "pytest tests/test_ok.py -q",
      run: "bash -c 'python3 bench/run.py --out {out}/r.json'",
      goals: [
        { id: "g1", run: "./scripts/g1.sh" },
        { id: "g2", run: "./scripts/g2.sh", review: true },
      ],
    });
    assert.deepEqual(
      overlaps.map((o) => [o.step, o.scriptPath]),
      [
        ["build", "scripts/build.py"],
        ["run", "bench/run.py"],
        ["check", "tests/test_ok.py"],
        ["goals.g1", "scripts/g1.sh"],
      ],
    );
    assert.equal(
      findEditableJudgeScriptOverlaps(
        { editablePaths: ["**"], goals: [{ id: "g2", run: "./scripts/g2.sh", review: true }] },
        { includeReviewed: true },
      )[0]?.reviewed,
      true,
    );
    assert.deepEqual(
      findEditableJudgeScriptOverlaps({
        editable_paths: ["**"],
        run: "python3 eval.py",
        reviewPanel: true,
      }),
      [],
    );
    assert.deepEqual(
      findEditableJudgeScriptOverlaps({
        editable_paths: ["**"],
        run: "python3 eval.py",
        judge: { hidden: { repo: { url: "https://github.com/o/h.git" } } },
      }),
      [],
    );
    assert.deepEqual(
      findEditableJudgeScriptOverlaps({
        editable_paths: ["**"],
        run: "python3 eval.py",
        judge: { hidden: { mounts: [{ artifact: "h", target: "/h" }] } },
      }),
      [],
    );
    const parsed = parseCampaignYaml(
      "name: ok\nmode: hill_climb\neditable_paths: [src/matmul.c]\nbuild: cc -O3 src/matmul.c -o build/matmul\ncheck: python3 scripts/v.py\nrun: ./scripts/b.py\n",
    );
    assert.ok(parsed.manifest);
    assert.deepEqual(findEditableJudgeScriptOverlaps(parsed.manifest), []);
    assert.match(formatEditableJudgeScriptOverlapWarnings(overlaps)[0] ?? "", /scripts\/build\.py/);

    const df = [
      "FROM python:3.12 AS builder",
      "COPY requirements.txt /app/",
      "COPY --chown=1000:1000 src/ /app/src/",
      "ADD ./kernels/flash.cu \\",
      "  /app/kernels/",
      'COPY ["src/u.py", "/app/src/"]',
      "ADD https://example.com/a.tgz /tmp/",
      "COPY --from=builder /app/src /final/src",
      "COPY <<EOF /etc/motd",
    ].join("\n");
    const dfOv = findEditableDockerfileCopyOverlaps(df, ["src/**", "kernels/**"]);
    assert.deepEqual(
      dfOv.map((o) => [o.line, o.instruction, o.source]),
      [
        [3, "COPY", "src/"],
        [4, "ADD", "./kernels/flash.cu"],
        [6, "COPY", "src/u.py"],
      ],
    );
    assert.equal(
      findEditableDockerfileCopyOverlaps("FROM alpine\nCOPY . /app\n", ["src/a.c"])[0]?.source,
      ".",
    );
    assert.equal(
      findEditableDockerfileCopyOverlaps("FROM alpine\nCOPY r.sh /app\n", ["docker/**"], {
        context: "docker",
      }).length,
      1,
    );
    assert.deepEqual(
      findEditableDockerfileCopyOverlaps("FROM alpine\nCOPY requirements.txt /app\n", ["src/**"]),
      [],
    );
    assert.match(formatEditableDockerfileCopyWarnings(dfOv)[0] ?? "", /epochBaseCommitRef/);

    assert.equal(parseGitRemoteUrl("file:///srv/demo.git")?.repoPath, "/srv/demo.git");
    assert.equal(parseGitRemoteUrl("file://localhost/srv/demo.git")?.repoPath, "/srv/demo.git");
    assert.equal(parseGitRemoteUrl("file://LOCALHOST/srv/demo.git")?.repoPath, "/srv/demo.git");
    for (const bad of [
      "file://evil.example/repo.git",
      "file://127.0.0.1/repo.git",
      "file://[::1]/repo.git",
      "file://localhost:8080/repo.git",
      "file://user:pass@localhost/repo.git",
      "file:///srv/demo%00.git",
      "file:///tmp/safe#/../secret.git",
      "file:///tmp/safe?../secret.git",
      "file:///tmp/safe#",
      "file:///tmp/safe?",
      "file:///%76ar/lib/thermite/data/repos/%ZZ/..",
    ]) {
      assert.equal(parseGitRemoteUrl(bad), null, bad);
      assert.equal(validateSafeRepoUrl(bad).ok, false, bad);
    }
  });
});
