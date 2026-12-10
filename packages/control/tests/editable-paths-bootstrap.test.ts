import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { isThermiteError } from "@thermite/core/errors";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createLibfxHarnessPlugin } from "@thermite/harness-libfx";
import { manifestToRunConfig, parseCampaignYaml } from "../src/campaigns/index.ts";
import {
  isDefaultEditablePaths,
  normalizeEditablePath,
  normalizeEditablePaths,
  renderBootstrappedCampaignYaml,
  runTeacherBootstrap,
} from "../src/engine/bootstrap.ts";
import { registerDefaultJudge } from "../src/engine/judge.ts";
import {
  buildTurnInstructions,
  buildZoneTools,
  createCampaignEngine,
  type HarnessModelConfig,
} from "../src/engine/scheduler.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import {
  createWallToolsPlugin,
  createWorktreeManager,
  matchesEditablePaths,
  validateAndDiffWorktree,
} from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@local",
};

async function createZigStyleBareRepo(baseDir: string): Promise<{
  repoId: string;
  bareRepoPath: string;
  initialCommit: string;
}> {
  const workDir = path.join(baseDir, "zig-work");
  const bareRepoPath = path.join(baseDir, "zig-sample.git");
  await fs.mkdir(path.join(workDir, "zig", "build"), { recursive: true });
  await fs.mkdir(path.join(workDir, "zig", "src", "families", "qwen4"), { recursive: true });
  await fs.writeFile(path.join(workDir, "README.md"), "# Zig Sample\n", "utf8");
  await fs.writeFile(path.join(workDir, "build.zig"), "// build.zig v1\n", "utf8");
  await fs.writeFile(path.join(workDir, "zig", "build", "cuda.zig"), "// cuda v1\n", "utf8");
  await fs.writeFile(
    path.join(workDir, "zig", "src", "families", "qwen4", "config.zig"),
    "pub const layers = 32;\n",
    "utf8",
  );
  await execFileP("git", ["init", "-b", "main"], { cwd: workDir, env: GIT_ENV });
  await execFileP("git", ["add", "-A"], { cwd: workDir, env: GIT_ENV });
  await execFileP("git", ["commit", "-m", "initial zig repo"], { cwd: workDir, env: GIT_ENV });
  const initialCommit = (
    await execFileP("git", ["rev-parse", "HEAD"], { cwd: workDir, env: GIT_ENV })
  ).stdout.trim();
  await execFileP("git", ["clone", "--bare", workDir, bareRepoPath], { env: GIT_ENV });
  return { repoId: "zig-sample", bareRepoPath, initialCommit };
}

function makeModelConfig(modelId = "worker-model"): HarnessModelConfig {
  return {
    model: { id: modelId },
    provider: {
      id: "mock-openai",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock-v1",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
  };
}

function makeScriptedHarness(
  handler: (spec: HarnessSessionSpec, prompt: string) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  return {
    id: "scripted-editable-harness",
    name: "scripted-editable-harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: true,
      compactionControl: "native_only",
    },
    supportsAuth: () => true,
    async openSession(spec): Promise<HarnessSession> {
      return {
        sessionId: spec.sessionId,
        runTurn(input) {
          return handler(spec, input);
        },
        async steer() {
          return { id: "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

function sseResponse(chunks: readonly unknown[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCallChunks(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): unknown[] {
  return [
    ...calls.map((c, idx) => ({
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            ...(idx === 0 ? { role: "assistant" } : {}),
            tool_calls: [
              {
                index: idx,
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })),
    {
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
    {
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 40, completion_tokens: 15 },
    },
  ];
}

function textChunks(text: string): unknown[] {
  return [
    {
      id: "cmpl-t",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "cmpl-t",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    {
      id: "cmpl-t",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 40, completion_tokens: 15 },
    },
  ];
}

describe("Bootstrap editable_paths adoption & live worker tool enforcement", () => {
  test("matchesEditablePaths handles trailing-slash directory entries including wildcards and leading ./", () => {
    assert.equal(
      matchesEditablePaths("zig/src/families/qwen4/config.zig", ["zig/src/families/qwen4/"]),
      true,
    );
    assert.equal(
      matchesEditablePaths("zig/src/families/qwen4/sub/deep.zig", ["zig/src/families/qwen4/"]),
      true,
    );
    assert.equal(
      matchesEditablePaths("zig/src/families/qwen4_extra/config.zig", ["zig/src/families/qwen4/"]),
      false,
    );
    assert.equal(matchesEditablePaths("zig/src/qwen4/config.zig", ["zig/*/qwen4/"]), true);
    assert.equal(
      matchesEditablePaths("./zig/src/families/qwen4/config.zig", ["zig/src/families/qwen4/"]),
      true,
    );
    assert.equal(
      matchesEditablePaths("././zig/src/families/qwen4/config.zig", ["zig/src/families/qwen4/**"]),
      true,
    );
    assert.equal(matchesEditablePaths(".git/config", ["**"]), false);
    assert.equal(matchesEditablePaths(".thermite/policy.json", ["**"]), false);

    // Direct normalization & default-detection checks
    assert.equal(normalizeEditablePath("zig/src/families/qwen4/"), "zig/src/families/qwen4/**");
    assert.equal(normalizeEditablePath("./zig/src/families/qwen4///"), "zig/src/families/qwen4/**");
    assert.equal(normalizeEditablePath("zig\\build\\"), "zig/build/**");
    assert.equal(normalizeEditablePath("zig/src/families/qwen4/**/"), "zig/src/families/qwen4/**");
    assert.equal(normalizeEditablePath("."), "**");
    assert.equal(normalizeEditablePath("./"), "**");
    assert.equal(normalizeEditablePath("/"), "");
    assert.equal(normalizeEditablePath("/etc/passwd"), "");
    assert.equal(normalizeEditablePath("../outside"), "");
    assert.equal(normalizeEditablePath(".git/"), "");
    assert.equal(normalizeEditablePath(".thermite/config.json"), "");
    assert.deepEqual(
      normalizeEditablePaths([
        "build.zig",
        "zig/build/",
        "zig/build/**",
        " ./build.zig ",
        ".git/",
        "../outside",
        "/",
        "",
      ]),
      ["build.zig", "zig/build/**"],
    );
    assert.equal(isDefaultEditablePaths([]), true);
    assert.equal(isDefaultEditablePaths(["**"]), true);
    assert.equal(isDefaultEditablePaths(["./**"]), true);
    assert.equal(isDefaultEditablePaths(["src/**"]), false);
    assert.equal(isDefaultEditablePaths([".git/"]), false);
  });

  test("renderBootstrappedCampaignYaml adopts and normalizes proposed editablePaths when omitted or empty, and preserves explicit user restrictions", () => {
    const proposed = {
      goals: [{ id: "build", run: "zig build" }],
      editablePaths: [
        "build.zig",
        "zig/build/",
        "zig/src/families/qwen4/",
        "zig/src/families/qwen4/**",
        "./tools/zig/qwen4_v100_qualify.py",
      ],
      summary: "Build and qualify qwen4",
      rationale: "Found Zig sources under zig/.",
    };

    // 1. Omitted editable_paths (defaults to ["**"]) -> adopts normalized proposed paths
    const omittedOrig = parseCampaignYaml(
      `name: zig-qwen4
mode: goal
device: cuda
objective: Qualify qwen4 on V100
`,
      { strict: true },
    ).manifest;
    assert.ok(omittedOrig);
    assert.deepEqual(omittedOrig.editable_paths, ["**"]);

    const renderedOmitted = renderBootstrappedCampaignYaml(omittedOrig, proposed);
    const parsedOmitted = parseCampaignYaml(renderedOmitted, { strict: true });
    assert.equal(parsedOmitted.valid, true, parsedOmitted.errors.join("; "));
    assert.deepEqual(parsedOmitted.manifest?.editable_paths, [
      "build.zig",
      "zig/build/**",
      "zig/src/families/qwen4/**",
      "tools/zig/qwen4_v100_qualify.py",
    ]);
    assert.equal(
      matchesEditablePaths("zig/build/cuda.zig", parsedOmitted.manifest?.editable_paths ?? []),
      true,
    );
    assert.equal(
      matchesEditablePaths(
        "zig/src/families/qwen4/config.zig",
        parsedOmitted.manifest?.editable_paths ?? [],
      ),
      true,
    );
    assert.equal(
      matchesEditablePaths("README.md", parsedOmitted.manifest?.editable_paths ?? []),
      false,
    );

    // 2. Empty editable_paths: [] (direct manifest object AND parsed YAML) -> adopts normalized proposed paths
    const emptyYamlParsed = parseCampaignYaml(
      `name: zig-empty
mode: goal
device: cuda
objective: Qualify qwen4 on V100
editable_paths: []
`,
      { strict: true },
    );
    assert.equal(emptyYamlParsed.valid, true, emptyYamlParsed.errors.join("; "));
    assert.ok(emptyYamlParsed.manifest);
    const renderedFromEmptyYaml = renderBootstrappedCampaignYaml(
      emptyYamlParsed.manifest,
      proposed,
    );
    assert.deepEqual(
      parseCampaignYaml(renderedFromEmptyYaml, { strict: true }).manifest?.editable_paths,
      ["build.zig", "zig/build/**", "zig/src/families/qwen4/**", "tools/zig/qwen4_v100_qualify.py"],
    );

    const renderedDirectEmpty = renderBootstrappedCampaignYaml(
      { ...omittedOrig, editable_paths: [] },
      proposed,
    );
    assert.deepEqual(
      parseCampaignYaml(renderedDirectEmpty, { strict: true }).manifest?.editable_paths,
      ["build.zig", "zig/build/**", "zig/src/families/qwen4/**", "tools/zig/qwen4_v100_qualify.py"],
    );

    // Empty editable_paths with NO proposed paths falls back to ["**"]
    const renderedBothEmpty = renderBootstrappedCampaignYaml(
      { ...omittedOrig, editable_paths: [] },
      { goals: [{ id: "build", run: "zig build" }], summary: "Build", rationale: "No paths." },
    );
    assert.deepEqual(
      parseCampaignYaml(renderedBothEmpty, { strict: true }).manifest?.editable_paths,
      ["**"],
    );

    // 3. Explicit user-supplied editable_paths restriction is preserved
    const explicitOrig = parseCampaignYaml(
      `name: zig-restricted
mode: goal
device: cuda
objective: Only touch qwen4 config
editable_paths: [zig/src/families/qwen4/config.zig]
`,
      { strict: true },
    ).manifest;
    assert.ok(explicitOrig);
    const renderedExplicit = renderBootstrappedCampaignYaml(explicitOrig, proposed);
    assert.deepEqual(
      parseCampaignYaml(renderedExplicit, { strict: true }).manifest?.editable_paths,
      ["zig/src/families/qwen4/config.zig"],
    );
  });

  test("runTeacherBootstrap adopts directory proposals on Zig repo and warns when explicit editable_paths matches 0 files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-boot-editable-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const repo = await createZigStyleBareRepo(path.join(root, "origin"));
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(root, "mirrors"),
        worktreesDir: path.join(root, "worktrees"),
      });
      const wall = createWallToolsPlugin();
      const scratchRoot = path.join(root, "scratch");

      const runCase = async (runId: string, campaignYaml: string) => {
        const parsed = parseCampaignYaml(campaignYaml, { strict: true });
        assert.equal(parsed.valid, true, parsed.errors.join("; "));
        assert.ok(parsed.manifest);
        await record.dispatch({
          type: "run.created",
          runId,
          campaignId: `cmp-${runId}`,
          mode: "goal",
          initialStatus: "bootstrapping",
          bootstrap: {
            status: "running",
            objective: parsed.manifest.objective,
            repoUrl: repo.bareRepoPath,
            attempt: 1,
            startedAt: Date.now(),
            updatedAt: Date.now(),
          },
          config: manifestToRunConfig(parsed.manifest),
        });

        const liveEvents: Array<Record<string, unknown>> = [];
        let seenPrompt = "";
        const harness = makeScriptedHarness(async function* (spec, prompt) {
          seenPrompt = prompt;
          const prop = spec.tools.find((t) => t.name === "propose_campaign_config");
          assert.ok(prop);
          await prop.execute(
            {
              goals: [{ id: "build", run: "zig build" }],
              editable_paths: ["build.zig", "zig/build/", "zig/src/families/qwen4/"],
              summary: "Build Zig qwen4 kernel",
              rationale: "Inspected build.zig and zig/src/families/qwen4/.",
            },
            { signal: new AbortController().signal, callId: `prop-${runId}` },
          );
          yield { type: "turn_end", stopReason: "end_turn" };
        });

        const res = await runTeacherBootstrap(
          {
            record,
            harness,
            wall,
            worktrees,
            scratchRoot,
            getCampaignYaml: async () => ({ yaml: campaignYaml, repoUrl: repo.bareRepoPath }),
            resolveModel: async () => ({
              config: makeModelConfig("teacher-1"),
              provenance: { providerId: "mock-openai", modelId: "teacher-1", harness: harness.id },
            }),
            publishLive: (_rid, data) => liveEvents.push({ ...data }),
          },
          runId,
        );
        return { res, liveEvents, seenPrompt };
      };

      // Case A: omitted editable_paths -> adopts normalized directory globs cleanly, no warning
      const a = await runCase(
        "run-zig-omitted",
        `name: zig-omitted
mode: goal
repo: ${repo.bareRepoPath}
device: cpu
objective: Build Zig qwen4 kernel
`,
      );
      assert.equal(a.res.ok, true);
      if (!a.res.ok) throw new Error("expected ok");
      assert.deepEqual(a.res.proposal.editablePaths, [
        "build.zig",
        "zig/build/**",
        "zig/src/families/qwen4/**",
      ]);
      assert.equal(a.res.proposal.summary, "Build Zig qwen4 kernel");
      assert.equal(
        a.liveEvents.some((e) => e.type === "bootstrap.warning"),
        false,
      );

      // Case B: explicit legacy editable_paths [src/**] matches 0 files in Zig repo -> preserves explicit restriction + warns in summary & live event
      const b = await runCase(
        "run-zig-zero-match",
        `name: zig-zero
mode: goal
repo: ${repo.bareRepoPath}
device: cpu
objective: Build Zig qwen4 kernel
editable_paths: [src/**]
`,
      );
      assert.equal(b.res.ok, true);
      if (!b.res.ok) throw new Error("expected ok");
      assert.ok(b.seenPrompt.includes("src/**"));
      assert.deepEqual(b.res.proposal.editablePaths, ["src/**"]);
      assert.match(b.res.proposal.summary, /src\/\*\*/);
      assert.match(b.res.proposal.summary, /0 files/i);
      assert.match(b.res.proposal.summary, /zig\/src\/families\/qwen4\/\*\*/);
      assert.equal(
        b.liveEvents.some((e) => e.type === "bootstrap.warning"),
        true,
      );

      // Case C: explicit matching editable_paths [zig/src/families/qwen4/**] -> preserved with NO warning
      const c = await runCase(
        "run-zig-valid-explicit",
        `name: zig-explicit
mode: goal
repo: ${repo.bareRepoPath}
device: cpu
objective: Build Zig qwen4 kernel
editable_paths: ["zig/src/families/qwen4/**"]
`,
      );
      assert.equal(c.res.ok, true);
      if (!c.res.ok) throw new Error("expected ok");
      assert.deepEqual(c.res.proposal.editablePaths, ["zig/src/families/qwen4/**"]);
      assert.equal(c.res.proposal.summary, "Build Zig qwen4 kernel");
      assert.equal(
        c.liveEvents.some((e) => e.type === "bootstrap.warning"),
        false,
      );
    } finally {
      await sql.end();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("worker tools enforce editablePaths live before disk writes, state allowed paths in instructions, and let model self-correct within a single turn", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-worker-editable-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unexpected");
        },
      });
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.05, 9.95, 10], a2: [10.01, 9.99, 10, 10] },
          { a1: [10.02, 9.98, 10, 10], a2: [9.99, 10.01, 10, 10] },
          { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
        ],
      });

      const origin = await createZigStyleBareRepo(path.join(root, "origin"));
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(root, "mirrors"),
        worktreesDir: path.join(root, "worktrees"),
      });
      await worktrees.ensureBareMirror(origin.repoId, origin.bareRepoPath);
      const wall = createWallToolsPlugin();

      await record.dispatch({
        type: "run.created",
        runId: "run-edit-guard",
        campaignId: "cmp-edit-guard",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      await record.dispatch({
        type: "machine.enrolled",
        machineId: "m-1",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: wall.id,
        wallVersion: wall.version,
      });
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-1",
        passed: true,
        proofDigest: "sha256:ok",
      });

      // 1. buildTurnInstructions preserves exact output when editablePaths omitted, and clearly states editablePaths when passed
      const runState = record.getState().runs["run-edit-guard"];
      assert.ok(runState);
      assert.equal(buildTurnInstructions("Base.", runState, "lane-1", Date.now()), "Base.");
      const withEditable = buildTurnInstructions("Base.", runState, "lane-1", Date.now(), [
        "zig/src/families/qwen4/**",
      ]);
      assert.match(withEditable, /zig\/src\/families\/qwen4\/\*\*/);

      // 2. Direct worker tool enforcement inside runGoalAttempt (out-of-scope write/edit + symlink blocked before touching disk; read_file still allowed)
      const allowedPaths = ["zig/src/families/qwen4/**"];
      let seenInstructions = "";
      let checkedDirect = false;
      const directHarness = makeScriptedHarness(async function* (spec) {
        seenInstructions = spec.instructions;
        const readTool = spec.tools.find((t) => t.name === "read_file");
        const writeTool = spec.tools.find((t) => t.name === "write_file");
        const editTool = spec.tools.find((t) => t.name === "edit_file");
        assert.ok(readTool && writeTool && editTool);
        const ctx = { signal: new AbortController().signal, callId: "tc" };

        // Read-only access to out-of-scope files MUST remain allowed
        const readme = (await readTool.execute({ path: "README.md" }, ctx)) as string;
        assert.equal(readme, "# Zig Sample\n");

        // write_file on out-of-scope existing file -> rejected, file untouched on disk
        await assert.rejects(
          () => writeTool.execute({ path: "README.md", content: "hacked" }, ctx),
          (err: unknown) =>
            isThermiteError(err) &&
            err.code === "VALIDATION_ERROR" &&
            err.message.includes("README.md") &&
            err.message.includes("zig/src/families/qwen4/**"),
        );
        assert.equal(await readTool.execute({ path: "README.md" }, ctx), "# Zig Sample\n");

        // write_file creating new out-of-scope file -> rejected, file never created on disk
        await assert.rejects(
          () => writeTool.execute({ path: "docs/unallowed.md", content: "nope" }, ctx),
          (err: unknown) =>
            isThermiteError(err) &&
            err.message.includes("docs/unallowed.md") &&
            err.message.includes("zig/src/families/qwen4/**"),
        );
        assert.equal(
          await fs
            .access(path.join(spec.workspaceDir ?? "", "docs", "unallowed.md"))
            .then(() => true)
            .catch(() => false),
          false,
        );

        // edit_file on out-of-scope existing file -> rejected, file untouched on disk
        await assert.rejects(
          () => editTool.execute({ path: "build.zig", old_text: "v1", new_text: "v2" }, ctx),
          (err: unknown) =>
            isThermiteError(err) &&
            err.message.includes("build.zig") &&
            err.message.includes("zig/src/families/qwen4/**"),
        );
        assert.equal(await readTool.execute({ path: "build.zig" }, ctx), "// build.zig v1\n");

        // Symlink inside allowed dir pointing to disallowed file -> rejected before modifying target
        const symlinkPath = path.join(
          spec.workspaceDir ?? "",
          "zig",
          "src",
          "families",
          "qwen4",
          "link-readme.md",
        );
        await fs.symlink(path.join(spec.workspaceDir ?? "", "README.md"), symlinkPath);
        try {
          await assert.rejects(
            () =>
              writeTool.execute(
                { path: "zig/src/families/qwen4/link-readme.md", content: "pwn" },
                ctx,
              ),
            (err: unknown) =>
              isThermiteError(err) && err.message.includes("zig/src/families/qwen4/**"),
          );
          assert.equal(await readTool.execute({ path: "README.md" }, ctx), "# Zig Sample\n");
        } finally {
          await fs.rm(symlinkPath, { force: true });
        }

        // In-scope edit_file & write_file succeed cleanly!
        const edRes = (await editTool.execute(
          {
            path: "zig/src/families/qwen4/config.zig",
            old_text: "layers = 32",
            new_text: "layers = 64",
          },
          ctx,
        )) as { replacements: number };
        assert.equal(edRes.replacements, 1);
        await writeTool.execute(
          { path: "zig/src/families/qwen4/helper.zig", content: "pub const ok = true;\n" },
          ctx,
        );
        const submitTool = spec.tools.find((t) => t.name === "submit_attempt");
        assert.ok(submitTool);
        await submitTool.execute(
          { goalId: "build", summary: "Updated qwen4 config and helper." },
          ctx,
        );
        checkedDirect = true;
        yield { type: "text_delta", delta: "Updated qwen4 config and helper." };
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const directEngine = createCampaignEngine({
        record,
        pluginHost,
        harness: directHarness,
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(root, "scratch-direct"),
        onAdvisor: async () => ({ finding: { kind: "clean", summary: "ok" } }),
        runJob: async () => ({ outcome: "ok", passed: true }),
      });

      const directRes = await directEngine.runGoalAttempt({
        runId: "run-edit-guard",
        laneId: "lane-1",
        attemptId: "att-direct-1",
        repoId: origin.repoId,
        machineId: "m-1",
        deviceIds: ["cpu0"],
        editablePaths: allowedPaths,
        goals: [{ id: "build", run: "zig build" }],
        instructions: "Optimize qwen4 configuration.",
        prompt: "Update layer config.",
      });
      assert.equal(checkedDirect, true);
      assert.match(seenInstructions, /zig\/src\/families\/qwen4\/\*\*/);
      assert.equal(directRes.promoted, true);
      assert.deepEqual(directRes.changedFiles, [
        "zig/src/families/qwen4/config.zig",
        "zig/src/families/qwen4/helper.zig",
      ]);

      // 2b. Direct buildZoneTools unit checks (tool descriptions, absolute paths, empty editablePaths)
      const directWt = await worktrees.createTrialWorktree({
        repoId: origin.repoId,
        trialId: "zone-tools-unit",
      });
      const directZone = await wall.createZone({
        runId: "run-edit-guard",
        laneId: "lane-1",
        workspaceDir: directWt.worktreeDir,
        scratchDir: path.join(root, "scratch-zone-tools"),
        limits: { memoryMb: 256, diskMb: 64, timeoutMs: 5_000 },
      });
      try {
        const tools = buildZoneTools(directZone, ["build.zig", "zig/src/families/qwen4/"]);
        const wr = tools.find((t) => t.name === "write_file");
        const ed = tools.find((t) => t.name === "edit_file");
        assert.ok(wr && ed);
        assert.match(wr.description, /build\.zig/);
        assert.match(ed.description, /zig\/src\/families\/qwen4\//);
        const ctx = { signal: new AbortController().signal, callId: "zt" };

        // Absolute path inside workspace matching allowed pattern succeeds; outside or disallowed rejects
        await wr.execute(
          {
            path: path.join(directZone.workspaceDir, "zig/src/families/qwen4/abs.zig"),
            content: "pub const abs = 1;\n",
          },
          ctx,
        );
        assert.equal(
          await directZone.readFile("zig/src/families/qwen4/abs.zig"),
          "pub const abs = 1;\n",
        );
        await assert.rejects(
          () =>
            wr.execute(
              { path: path.join(directZone.workspaceDir, "README.md"), content: "nope" },
              ctx,
            ),
          (err: unknown) => isThermiteError(err) && err.message.includes("build.zig"),
        );
        await assert.rejects(
          () => wr.execute({ path: path.join(root, "outside.txt"), content: "nope" }, ctx),
          (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        );

        // Empty editablePaths rejects all writes with "(none)" notice
        const emptyTools = buildZoneTools(directZone, []);
        const emptyWr = emptyTools.find((t) => t.name === "write_file");
        assert.ok(emptyWr);
        await assert.rejects(
          () => emptyWr.execute({ path: "build.zig", content: "nope" }, ctx),
          (err: unknown) => isThermiteError(err) && err.message.includes("(none)"),
        );
      } finally {
        await directZone.destroy();
        await directWt.destroy();
      }

      // 3. Full libfx SSE self-correction flow: model tries disallowed write_file -> receives actionable error naming allowed paths -> self-corrects in same turn!
      let modelCall = 0;
      let secondRequestBody = "";
      const libfxHarness = createLibfxHarnessPlugin({
        async fetch(_input, init) {
          modelCall += 1;
          if (modelCall === 1) {
            return sseResponse(
              toolCallChunks([
                {
                  id: "tc_bad_write",
                  name: "write_file",
                  args: { path: "README.md", content: "bad edit" },
                },
              ]),
            );
          }
          if (modelCall === 2) {
            const rawBody = init?.body;
            secondRequestBody =
              typeof rawBody === "string"
                ? rawBody
                : rawBody instanceof Uint8Array
                  ? new TextDecoder().decode(rawBody)
                  : "";
            return sseResponse(
              toolCallChunks([
                {
                  id: "tc_good_edit",
                  name: "edit_file",
                  args: {
                    path: "zig/src/families/qwen4/config.zig",
                    old_text: "layers = 32",
                    new_text: "layers = 48",
                  },
                },
              ]),
            );
          }
          if (modelCall === 3) {
            return sseResponse(
              toolCallChunks([
                {
                  id: "tc_submit",
                  name: "submit_attempt",
                  args: {
                    goalId: "build",
                    summary:
                      "Self-corrected to update layers in zig/src/families/qwen4/config.zig.",
                  },
                },
              ]),
            );
          }
          return sseResponse(
            textChunks("Self-corrected to edit zig/src/families/qwen4/config.zig."),
          );
        },
      });

      const libfxEngine = createCampaignEngine({
        record,
        pluginHost,
        harness: libfxHarness,
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(root, "scratch-libfx"),
        onAdvisor: async () => ({ finding: { kind: "clean", summary: "ok" } }),
        runJob: async () => ({ outcome: "ok", passed: true }),
      });

      await record.dispatch({
        type: "run.created",
        runId: "run-edit-guard-libfx",
        campaignId: "cmp-edit-guard",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      const libfxRes = await libfxEngine.runGoalAttempt({
        runId: "run-edit-guard-libfx",
        laneId: "lane-1",
        attemptId: "att-self-correct-1",
        repoId: origin.repoId,
        machineId: "m-1",
        deviceIds: ["cpu0"],
        editablePaths: ["zig/src/families/qwen4/"],
        goals: [{ id: "build", run: "zig build" }],
        instructions: "Optimize qwen4 configuration.",
        prompt: "Update config.",
      });
      assert.equal(modelCall, 4);
      assert.equal(libfxRes.promoted, true);
      assert.deepEqual(libfxRes.changedFiles, ["zig/src/families/qwen4/config.zig"]);
      assert.ok(
        secondRequestBody.includes("README.md") &&
          secondRequestBody.includes("zig/src/families/qwen4/"),
        "model must receive actionable error naming both disallowed path and allowed editable_paths",
      );
      const badEnd = libfxRes.harnessEvents.find(
        (e): e is Extract<HarnessEvent, { type: "tool_end" }> =>
          e.type === "tool_end" && e.callId === "tc_bad_write",
      );
      assert.equal(badEnd?.isError, true);
      assert.ok(
        badEnd?.outputPreview?.includes("README.md") &&
          badEnd?.outputPreview?.includes("zig/src/families/qwen4/"),
        `unexpected tool_end outputPreview: ${badEnd?.outputPreview ?? "(none)"}`,
      );

      // 4. Defense-in-depth: validateAndDiffWorktree still blocks out-of-scope disk mutations
      const wt = await worktrees.createTrialWorktree({
        repoId: origin.repoId,
        trialId: "defense-in-depth",
      });
      try {
        await fs.writeFile(path.join(wt.worktreeDir, "README.md"), "# Tampered\n", "utf8");
        await assert.rejects(
          () => validateAndDiffWorktree(wt.worktreeDir, ["zig/src/families/qwen4/**"]),
          (err: unknown) =>
            isThermiteError(err) &&
            err.code === "VALIDATION_ERROR" &&
            err.message.includes("Disallowed editable path(s): README.md") &&
            err.message.includes("zig/src/families/qwen4/**"),
        );
      } finally {
        await wt.destroy();
      }
    } finally {
      await sql.end();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
