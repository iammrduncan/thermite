import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  CampaignManifestSchema,
  computeHostProportionalLimits,
  createJudgeSnapshot,
  createMatmulSampleBareRepo,
  MATMUL_CPU_FILES,
  MATMUL_CPU_JUDGE_FILES,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  manifestToRunConfig,
  parseCampaignYaml,
  parseSimpleYaml,
} from "../src/campaigns/index.ts";
import { createControlServer } from "../src/index.ts";
import {
  createWallToolsPlugin,
  createWorktreeManager,
  matchesEditablePaths,
} from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

const HILL_CLIMB_YAML = `name: matmul-speed
mode: hill_climb
repo: https://github.com/org/matmul.git    # ref defaults to repo default branch, pinned at start
build: cc -O2 -o bench bench.c src/kernel.c
run: ./bench --size {size} --out {out}/res.txt
check: ./check.sh {out}/res.txt            # exit 0 = valid; optional last-line JSON metrics
cases:
  small: { size: 128 }
  large: { size: 512 }
  held:  { size: 384, hidden: true }
score: { metric: time_s, direction: min }
git: { onChampion: push, branch: thermite/matmul-speed }   # push | tag | none
live: false
`;

const GOAL_YAML = `name: add-fp16
mode: goal
repo: https://github.com/org/engine.git
build: cmake --build build
goals:
  - { id: tests, run: ctest --output-on-failure }
  - { id: speed, run: ./bench --fp16, metric: tok_s, op: ">=", value: 120 }
git: { onChampion: push, branch: thermite/add-fp16 }
live: false
`;

const RESEARCH_YAML = `name: allocator-tail-latency
mode: research
topic: How modern allocators keep p99 latency low under high thread contention
questions:
  - Which thread-local caching designs avoid lock contention?
  - What do published benchmarks show for jemalloc vs mimalloc vs snmalloc?
seeds: [https://example.com/allocators-overview]
live: true
`;

test("campaigns yaml: parses all 3 exact 7-12 line manifests and defaults", () => {
  const hc = parseCampaignYaml(HILL_CLIMB_YAML, { strict: true });
  assert.equal(hc.valid, true);
  assert.equal(hc.mode, "hill_climb");
  assert.deepEqual(hc.errors, []);
  assert.deepEqual(hc.warnings, []);
  assert.ok(hc.manifest);
  assert.equal(hc.manifest.name, "matmul-speed");
  assert.equal(hc.manifest.repo, "https://github.com/org/matmul.git");
  assert.equal(hc.manifest.device, "cpu");
  assert.deepEqual(hc.manifest.editable_paths, ["**"]);
  assert.equal(hc.manifest.run, "./bench --size {size} --out {out}/res.txt");
  assert.equal(hc.manifest.check, "./check.sh {out}/res.txt");
  assert.deepEqual(hc.manifest.cases, {
    small: { size: 128 },
    large: { size: 512 },
    held: { size: 384, hidden: true },
  });
  assert.deepEqual(hc.manifest.score, {
    metric: "time_s",
    direction: "min",
    scale: "ratio",
    deterministic: false,
    minEffect: 0.03,
  });
  assert.deepEqual(hc.manifest.git, { onChampion: "push", branch: "thermite/matmul-speed" });
  assert.equal(hc.manifest.live, false);

  const gl = parseCampaignYaml(GOAL_YAML, { strict: true });
  assert.equal(gl.valid, true);
  assert.equal(gl.mode, "goal");
  assert.ok(gl.manifest?.goals);
  assert.equal(gl.manifest.goals.length, 2);
  assert.deepEqual(gl.manifest.goals[0], { id: "tests", run: "ctest --output-on-failure" });
  assert.deepEqual(gl.manifest.goals[1], {
    id: "speed",
    run: "./bench --fp16",
    metric: "tok_s",
    op: ">=",
    value: 120,
  });

  const rs = parseCampaignYaml(RESEARCH_YAML, { strict: true });
  assert.equal(rs.valid, true);
  assert.equal(rs.mode, "research");
  assert.ok(rs.manifest);
  assert.equal(rs.manifest.live, true);
  assert.equal(rs.manifest.questions?.length, 2);
  assert.deepEqual(rs.manifest.seeds, ["https://example.com/allocators-overview"]);
  assert.deepEqual(rs.manifest.git, { onChampion: "none" });
});

test("campaigns yaml: backward compat, strict mode, parser features, and error cases", () => {
  // Minimal manifests from door.test.ts and dev-portal.mjs remain valid when strict is omitted
  for (const stub of [
    "name: matmul-fast\nmode: hill_climb\n",
    "name: matmul-cpu-demo\nmode: hill_climb\ntarget: cpu\n",
  ]) {
    const lax = parseCampaignYaml(stub);
    assert.equal(lax.valid, true);
    assert.equal(lax.mode, "hill_climb");
    assert.equal(lax.manifest?.device, "cpu");
    assert.deepEqual(lax.manifest?.editable_paths, ["**"]);
    assert.ok(lax.warnings.length >= 1);

    const strict = parseCampaignYaml(stub, { strict: true });
    assert.equal(strict.valid, false);
    assert.ok(strict.errors[0]?.includes("run"));
  }

  // Strict checks for goal & research modes
  assert.equal(parseCampaignYaml("name: g1\nmode: goal\n", { strict: true }).valid, false);
  assert.equal(parseCampaignYaml("name: g1\nmode: goal\n").valid, true);
  assert.equal(parseCampaignYaml("name: r1\nmode: research\n", { strict: true }).valid, false);
  assert.equal(parseCampaignYaml("name: r1\nmode: research\n").valid, true);

  // Nested maps, multi-line block sequences, quotes, escapes, numbers, booleans, null
  const rich = parseSimpleYaml(`
# leading comment
title: "quoted: #not-a-comment \\n\\t\\u0041"
single: 'it''s ok'
flag: true
empty: null
nested:
  depth:
    value: -42.5
items:
  - id: first
    run: ./check --flag
  - second
flow: { a: [1, 2, "three"], url: https://example.com/a#frag }
`);
  assert.equal(rich.title, "quoted: #not-a-comment \n\tA");
  assert.equal(rich.single, "it's ok");
  assert.equal(rich.flag, true);
  assert.equal(rich.empty, null);
  assert.deepEqual(rich.nested, { depth: { value: -42.5 } });
  assert.deepEqual(rich.items, [{ id: "first", run: "./check --flag" }, "second"]);
  assert.deepEqual(rich.flow, { a: [1, 2, "three"], url: "https://example.com/a#frag" });

  // Schema direct parse accepts target alias
  const direct = CampaignManifestSchema.parse({ name: "gpu-demo", target: "cuda" });
  assert.equal(direct.device, "cuda");
  assert.deepEqual(direct.editable_paths, ["**"]);

  // Syntax & validation rejections with clear line-numbered errors
  assert.equal(parseCampaignYaml("").valid, false);
  assert.equal(parseCampaignYaml("   # only comment\n").valid, false);
  assert.throws(() => parseSimpleYaml("name: a\n\tmode: hill_climb\n"), /Line 2:.*Tabs/i);
  assert.throws(() => parseSimpleYaml("name: a\nname: b\n"), /Line 2:.*Duplicate key "name"/);
  assert.throws(
    () => parseSimpleYaml("score: { metric: a, metric: b }\n"),
    /Line 1:.*Duplicate key "metric"/,
  );
  assert.throws(() => parseSimpleYaml("score: { metric: a\n"), /Line 1:/);
  assert.throws(() => parseSimpleYaml('name: "unterminated\n'), /Line 1:/);
  assert.throws(() => parseSimpleYaml("- top-level-seq\n"), /Line 1:/);

  assert.equal(parseCampaignYaml("name: x\nmode: turbo\n").valid, false);
  assert.equal(parseCampaignYaml("name: x\ngit: { onChampion: force }\n").valid, false);
  assert.equal(parseCampaignYaml("name: x\nscore: { direction: sideways }\n").valid, false);
  assert.equal(
    parseCampaignYaml('name: x\nmode: goal\ngoals:\n  - { id: g, run: ok, op: "!=", value: 1 }\n')
      .valid,
    false,
  );
  assert.equal(
    parseCampaignYaml("name: x\nmode: research\ntopic: t\nseeds: [file:///etc/passwd]\n").valid,
    false,
  );
});

test("campaigns yaml security & edge regressions: prototype pollution, nested seq maps/lists, inline tabs", () => {
  // Reject __proto__, constructor, prototype in block maps, flow maps, quoted keys, and duplicates
  for (const bad of [
    "__proto__:\n  polluted: true\nname: x\n",
    "a: { __proto__: { polluted: true } }\n",
    'a: { "__proto__": 1 }\n',
    "constructor: bad\n",
    "a: { prototype: 1 }\n",
    "__proto__:\n  a: 1\n__proto__:\n  b: 2\n",
    "items:\n  - __proto__: 1\n",
  ]) {
    assert.throws(
      () => parseSimpleYaml(bad),
      (err) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /Forbidden key/.test(err.message),
    );
  }

  // parseCampaignYaml rejects __proto__ and never reads mode off prototype
  const protoCamp = parseCampaignYaml("__proto__:\n  mode: research\nname: 123\n");
  assert.equal(protoCamp.valid, false);
  assert.equal(protoCamp.mode, "hill_climb");
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Nested maps and nested lists under empty-valued sequence-item map keys
  const nestedSeq = parseSimpleYaml(`items:
  - nested:
      a: 1
      b: 2
    sibling: ok
  - tags:
    - x
    - y
  - deep:
      - p
      - q
    after: true
  - empty:
    nextKey: 42
`);
  assert.deepEqual(nestedSeq, {
    items: [
      { nested: { a: 1, b: 2 }, sibling: "ok" },
      { tags: ["x", "y"] },
      { deep: ["p", "q"], after: true },
      { empty: null, nextKey: 42 },
    ],
  });

  // Inline tabs inside flow collections are accepted while leading indentation tabs stay rejected
  const tabbedFlow = parseSimpleYaml('a: [1,\t"two",\t[3]]\nb: {\tk:\t"v",\tn:\t4\t}\n');
  assert.deepEqual(tabbedFlow, { a: [1, "two", [3]], b: { k: "v", n: 4 } });
  assert.throws(() => parseSimpleYaml("a:\n  \tb: 1\n"), /Line 2:.*Tabs/i);
});

test("campaigns limits & manifestToRunConfig: host-proportional math and zero default caps", () => {
  // 75% of 8 GiB RAM = 6144 MiB; 5x 25s baseline = 125_000 ms
  const l1 = computeHostProportionalLimits({
    runnerRamBytes: 8 * 1024 * 1024 * 1024,
    baselineMs: 25_000,
  });
  assert.deepEqual(l1, { memoryMb: 6144, timeoutMs: 125_000 });

  // RAM floor >= 256 MiB, timeout clamped to [10_000, 3_600_000]
  assert.deepEqual(
    computeHostProportionalLimits({ runnerRamBytes: 128 * 1024 * 1024, baselineMs: 500 }),
    { memoryMb: 256, timeoutMs: 10_000 },
  );
  assert.deepEqual(
    computeHostProportionalLimits({
      runnerRamBytes: 4 * 1024 * 1024 * 1024,
      baselineMs: 2_000_000,
    }),
    { memoryMb: 3072, timeoutMs: 3_600_000 },
  );

  // Default uses os.totalmem() and 600_000 ms when baselineMs omitted
  const def = computeHostProportionalLimits();
  assert.equal(def.memoryMb, Math.max(256, Math.floor((os.totalmem() * 0.75) / (1024 * 1024))));
  assert.equal(def.timeoutMs, 600_000);

  // Explicit overrides take precedence
  assert.deepEqual(
    computeHostProportionalLimits({
      runnerRamBytes: 8 * 1024 * 1024 * 1024,
      baselineMs: 25_000,
      overrides: { memoryMb: 1024, timeoutMs: 45_000 },
    }),
    { memoryMb: 1024, timeoutMs: 45_000 },
  );

  // manifestToRunConfig: zero default caps; preserves explicit caps & gitPolicy
  const noCaps = parseCampaignYaml(HILL_CLIMB_YAML, { strict: true }).manifest;
  assert.ok(noCaps);
  const cfg1 = manifestToRunConfig(noCaps);
  assert.equal(cfg1.mode, "hill_climb");
  assert.equal(cfg1.live, false);
  assert.deepEqual(cfg1.gitPolicy, { onChampion: "push", branch: "thermite/matmul-speed" });
  assert.equal(cfg1.caps, undefined);

  const withCaps = parseCampaignYaml(
    `${HILL_CLIMB_YAML}limits: { timeoutMs: 90000, maxAttempts: 20, maxSpendUsd: 5.5 }\n`,
    { strict: true },
  ).manifest;
  assert.ok(withCaps);
  const cfg2 = manifestToRunConfig(withCaps, { live: true });
  assert.equal(cfg2.live, true);
  assert.equal(cfg2.defaultJobTimeoutMs, 90_000);
  assert.deepEqual(cfg2.caps, { maxAttempts: 20, maxSpendUsd: 5.5 });
});

test("campaigns judge snapshot: immutable isolation, forbidden-root rejection, and wall-tools block", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-snap-test-"));
  const workDir = path.join(root, "worker-ws");
  const scratchDir = path.join(root, "worker-scratch");
  const snapRoot = path.join(root, "judge-snapshots");
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(scratchDir, { recursive: true });

  const manifest = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML, { strict: true }).manifest;
  assert.ok(manifest);

  try {
    // Rejects overlapping, nested, or enclosing forbiddenRoots
    for (const badRoot of [workDir, path.join(workDir, "nested-judge"), root]) {
      await assert.rejects(
        () =>
          createJudgeSnapshot(manifest, {
            snapshotRoot: badRoot,
            judgeFiles: MATMUL_CPU_JUDGE_FILES,
            forbiddenRoots: [workDir],
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }

    // Valid snapshot strictly outside worker workspace
    const snap1 = await createJudgeSnapshot(manifest, {
      snapshotRoot: snapRoot,
      judgeFiles: MATMUL_CPU_JUDGE_FILES,
      forbiddenRoots: [workDir],
    });
    const snap2 = await createJudgeSnapshot(manifest, {
      snapshotRoot: snapRoot,
      judgeFiles: MATMUL_CPU_JUDGE_FILES,
      forbiddenRoots: [workDir],
    });
    try {
      assert.equal(snap1.digest, snap2.digest);
      assert.ok(snap1.digest.startsWith("sha256:"));
      assert.deepEqual(Object.keys(snap1.visibleCases).sort(), ["large", "small"]);
      assert.deepEqual(snap1.hiddenCases, { held: { size: 48, hidden: true } });

      // Verify read-only permissions (0o555 dir, 0o444 files)
      const dirMode = (await fs.stat(snap1.dir)).mode & 0o777;
      const casesMode = (await fs.stat(path.join(snap1.dir, "cases.json"))).mode & 0o777;
      assert.equal(dirMode, 0o555);
      assert.equal(casesMode, 0o444);

      // Verify wall-tools worker zone CANNOT read or write judge snapshot or hidden cases
      const wall = createWallToolsPlugin();
      const zone = await wall.createZone({
        runId: "run-iso",
        laneId: "lane-1",
        workspaceDir: workDir,
        scratchDir,
        limits: { memoryMb: 256, diskMb: 64, timeoutMs: 5_000 },
      });
      try {
        const casesFile = path.join(snap1.dir, "cases.json");
        await assert.rejects(() => zone.readFile(casesFile));
        await assert.rejects(() => zone.listFiles(snap1.dir));
        await assert.rejects(() => zone.writeFile(path.join(snap1.dir, "pwn.txt"), "x"));
        const catRes = await zone.exec(["cat", casesFile]);
        assert.notEqual(catRes.exitCode, 0);
        assert.equal(catRes.stdout.includes("held"), false);
        const wrRes = await zone.exec([
          "sh",
          "-c",
          `echo x > "${path.join(snap1.dir, "pwn.txt")}"`,
        ]);
        assert.notEqual(wrRes.exitCode, 0);
      } finally {
        await zone.destroy();
      }
    } finally {
      await snap1.cleanup();
      await snap2.cleanup();
    }
    await assert.rejects(() => fs.stat(snap1.dir));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("campaigns matmul-cpu sample: bare repo excludes judge scripts, baseline & optimized kernels verify cleanly", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-matmul-test-"));
  const reposDir = path.join(root, "repos");
  const wtDir = path.join(root, "worktrees");
  const snapRoot = path.join(root, "snapshots");
  const outDir = path.join(root, "out");

  try {
    const parsed = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML, { strict: true });
    assert.equal(parsed.valid, true);
    assert.ok(parsed.manifest);
    assert.deepEqual(parsed.manifest.editable_paths, ["src/matmul.mjs"]);
    assert.equal(matchesEditablePaths("src/matmul.mjs", parsed.manifest.editable_paths), true);
    assert.equal(matchesEditablePaths("bench.mjs", parsed.manifest.editable_paths), false);
    assert.equal(matchesEditablePaths("check.mjs", parsed.manifest.editable_paths), false);
    assert.equal(matchesEditablePaths("README.md", parsed.manifest.editable_paths), false);
    assert.equal(matchesEditablePaths("thermite.yaml", parsed.manifest.editable_paths), false);
    assert.ok(
      MATMUL_CPU_FILES["src/matmul.mjs"] &&
        MATMUL_CPU_FILES["bench.mjs"] &&
        MATMUL_CPU_FILES["check.mjs"],
    );

    const repo = await createMatmulSampleBareRepo(reposDir);
    assert.equal(repo.repoId, "matmul-cpu");
    assert.match(repo.initialCommit, /^[0-9a-f]{40}$/);

    // Verify bare repo contains ONLY worker-visible files (never bench.mjs / check.mjs!)
    const tree = (
      await execFileP("git", [
        "--git-dir",
        repo.bareRepoPath,
        "ls-tree",
        "-r",
        "--name-only",
        "HEAD",
      ])
    ).stdout
      .trim()
      .split("\n")
      .sort();
    assert.deepEqual(tree, ["README.md", "src/matmul.mjs", "thermite.yaml"]);

    const mgr = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtDir });
    const wt = await mgr.createTrialWorktree({ repoId: repo.repoId, trialId: "trial-1" });
    const snap = await createJudgeSnapshot(parsed.manifest, {
      snapshotRoot: snapRoot,
      judgeFiles: MATMUL_CPU_JUDGE_FILES,
      forbiddenRoots: [wt.worktreeDir],
    });
    try {
      const runBenchAndCheck = async (size: number, tag: string) => {
        const resFile = path.join(outDir, `${tag}-${size}.json`);
        const b = await execFileP(
          process.execPath,
          [path.join(snap.dir, "bench.mjs"), "--size", String(size), "--out", resFile],
          { cwd: wt.worktreeDir },
        );
        const lastBench = JSON.parse(b.stdout.trim().split("\n").at(-1) ?? "{}") as {
          time_ms: number;
          gflops: number;
          correct: boolean;
        };
        assert.equal(lastBench.correct, true);
        assert.ok(lastBench.time_ms > 0 && lastBench.gflops > 0);
        const c = await execFileP(process.execPath, [path.join(snap.dir, "check.mjs"), resFile]);
        const lastCheck = JSON.parse(c.stdout.trim().split("\n").at(-1) ?? "{}") as {
          correct: boolean;
        };
        assert.equal(lastCheck.correct, true);
        return lastBench;
      };

      // Baseline kernel passes visible + hidden held-out sizes
      const baseLarge = await runBenchAndCheck(64, "base");
      await runBenchAndCheck(48, "base-held");
      assert.ok(baseLarge.time_ms > 0);

      // Optimized kernel passes exact correctness on visible + hidden held-out sizes
      await fs.writeFile(
        path.join(wt.worktreeDir, "src/matmul.mjs"),
        MATMUL_CPU_OPTIMIZED_KERNEL,
        "utf8",
      );
      const optSmall = await runBenchAndCheck(32, "opt");
      const optLarge = await runBenchAndCheck(64, "opt");
      const optHeld = await runBenchAndCheck(48, "opt-held");
      assert.ok(optSmall.correct && optLarge.correct && optHeld.correct);

      // Broken kernel is rejected by bench.mjs (exit code != 0, correct: false)
      await fs.writeFile(
        path.join(wt.worktreeDir, "src/matmul.mjs"),
        "export function matmul(_a, _b, n) { return new Float64Array(n * n); }\n",
        "utf8",
      );
      await assert.rejects(() =>
        execFileP(process.execPath, [path.join(snap.dir, "bench.mjs"), "--size", "32"], {
          cwd: wt.worktreeDir,
        }),
      );
    } finally {
      await snap.cleanup();
      await wt.destroy();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("door integration: campaigns.{validate,dry_run,create} and runs.start propagate manifest gitPolicy & limits", async () => {
  const sql = await createTestPgSql();
  const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: true });
  try {
    const client = createThermiteClient({ baseUrl: ctl.url });

    // Enroll one CPU machine (16 GiB RAM) and one CUDA machine (24 GiB VRAM)
    const enroll = async (name: string, kind: string, memGiB: number) => {
      const jt = await client.call("machines.token_create", { label: name, ttlSeconds: 600 });
      const res = await fetch(`${ctl.url}/v1/machines/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: jt.token,
          publicKey: createUser().getPublicKey(),
          name,
          wallPlugin: "wall-tools",
          wallVersion: "1.0.0",
          devices: [
            {
              id: `${kind}-0`,
              kind,
              name: `${kind} dev`,
              memoryBytes: memGiB * 1024 * 1024 * 1024,
              capabilities: [kind],
            },
          ],
        }),
      });
      const body = (await res.json()) as { machineId: string };
      return body.machineId;
    };

    const cpuId = await enroll("cpu-box", "cpu", 16);
    const gpuId = await enroll("gpu-box", "cuda", 24);

    // Validate good and bad YAML through Door
    const vOk = await client.call("campaigns.validate", { yaml: MATMUL_CPU_SAMPLE_YAML });
    assert.equal(vOk.valid, true);
    assert.deepEqual(vOk.errors, []);

    const vBad = await client.call("campaigns.validate", {
      yaml: "name: bad\ngit: { onChampion: nope }\n",
    });
    assert.equal(vBad.valid, false);
    assert.ok(vBad.errors.length >= 1);

    // dry_run filters by device & machineIds and surfaces host-proportional limits
    const dryCpu = await client.call("campaigns.dry_run", { yaml: MATMUL_CPU_SAMPLE_YAML });
    assert.equal(dryCpu.valid, true);
    assert.deepEqual(dryCpu.matchedMachines, [cpuId]);
    assert.ok(dryCpu.planSummary.includes("hill_climb on cpu"));
    assert.ok(dryCpu.planSummary.includes("12288 MiB"));

    const dryCuda = await client.call("campaigns.dry_run", {
      yaml: "name: gpu-run\nmode: hill_climb\ndevice: cuda\nrun: ./bench\n",
    });
    assert.deepEqual(dryCuda.matchedMachines, [gpuId]);
    assert.ok(dryCuda.planSummary.includes("18432 MiB"));

    const dryMiss = await client.call("campaigns.dry_run", {
      yaml: "name: metal-run\nmode: hill_climb\ndevice: metal\nrun: ./bench\n",
    });
    assert.deepEqual(dryMiss.matchedMachines, []);
    assert.ok(dryMiss.warnings.some((w) => w.includes('device "metal"')));

    // campaigns.create + runs.start propagates gitPolicy, live, and explicit caps from thermite.yaml
    const cmp = await client.call("campaigns.create", {
      name: "matmul-cpu",
      yaml: `${MATMUL_CPU_SAMPLE_YAML}\nlimits: { maxAttempts: 12 }\n`,
    });
    const run = await client.call("runs.start", { campaignId: cmp.campaignId });
    const details = await client.call("runs.get", { runId: run.runId });
    assert.equal(details.live, false);
    assert.deepEqual(details.config.gitPolicy, {
      onChampion: "push",
      branch: "thermite/matmul-cpu",
    });
    assert.deepEqual(details.config.caps, { maxAttempts: 12 });

    // Explicit live override still overrides manifest default
    const liveRun = await client.call("runs.start", { campaignId: cmp.campaignId, live: true });
    assert.equal((await client.call("runs.get", { runId: liveRun.runId })).live, true);
  } finally {
    await ctl.close();
    await sql.end();
  }
});
