import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { isThermiteError } from "@thermite/core/errors";
import type {
  HarnessEvent,
  HarnessPlugin,
  HarnessSession,
  HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { parseCampaignYaml } from "../src/campaigns/index.ts";
import { createControlDoor } from "../src/door/handlers.ts";
import {
  BootstrapLogBuffer,
  renderBootstrappedCampaignYaml,
  runTeacherBootstrap,
} from "../src/engine/bootstrap.ts";
import type { HarnessModelConfig } from "../src/engine/scheduler.ts";
import { createGitPreflightCache, type RemoteAccessProbeResult } from "../src/git/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { bootControlRuntime } from "../src/runtime.ts";
import {
  computeMirrorCacheKey,
  createWallToolsPlugin,
  createWorktreeManager,
  resolveBareRef,
} from "../src/walls/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const OWNER_GRANT = createGrantFromProfile({
  id: "g-owner-boot",
  label: "Owner",
  profile: "owner",
  grantedBy: "owner-1",
});
const OWNER_ACTOR = {
  principalId: "owner-1",
  principalKind: "owner_session" as const,
  grantId: OWNER_GRANT.id,
};

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Thermite Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Thermite Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

async function runGit(args: readonly string[], cwd?: string): Promise<string> {
  const res = await execFileP("git", [...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  return res.stdout.trim();
}

async function createMultiCommitBareRepo(baseDir: string) {
  const bareDir = path.join(baseDir, "origin.git");
  const workDir = path.join(baseDir, "origin-work");
  await runGit(["init", "--bare", "--initial-branch=main", bareDir]);
  await runGit(["init", "--initial-branch=main", workDir]);

  await fs.writeFile(path.join(workDir, "version.txt"), "v1\n", "utf8");
  await fs.writeFile(path.join(workDir, "smoke.sh"), "#!/bin/sh\necho ok\n", "utf8");
  await runGit(["add", "."], workDir);
  await runGit(["commit", "-m", "commit v1"], workDir);
  const sha1 = await runGit(["rev-parse", "HEAD"], workDir);
  await runGit(["tag", "v1.0.0"], workDir);
  await runGit(["tag", "-a", "v1.0.0-ann", "-m", "Annotated v1"], workDir);
  await runGit(["branch", "release/old", sha1], workDir);

  await fs.writeFile(path.join(workDir, "version.txt"), "v2\n", "utf8");
  await runGit(["add", "."], workDir);
  await runGit(["commit", "-m", "commit v2"], workDir);
  const sha2 = await runGit(["rev-parse", "HEAD"], workDir);

  await fs.writeFile(path.join(workDir, "version.txt"), "v3\n", "utf8");
  await runGit(["add", "."], workDir);
  await runGit(["commit", "-m", "commit v3"], workDir);
  const sha3 = await runGit(["rev-parse", "HEAD"], workDir);

  await runGit(["push", bareDir, "refs/heads/main", "refs/heads/release/old", "--tags"], workDir);
  return { bareDir, workDir, sha1, sha2, sha3 };
}

function makeModelConfig(): HarnessModelConfig {
  return {
    model: { id: "gpt-4o" },
    provider: {
      id: "prov-test",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
  };
}

function makeScriptedHarness(
  handler: (spec: HarnessSessionSpec, prompt: string) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  return {
    id: "scripted-boot-harness",
    name: "scripted-boot-harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: false,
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

describe("W2: worktree resolveBareRef & fail-closed base_ref enforcement", () => {
  test("ensureAlternatesRunRepo checks out exact non-HEAD SHA, lightweight/annotated/fresh tags, branch, forceUpdateHead, and fails closed on missing ref", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-baseref-wt-"));
    try {
      const origin = await createMultiCommitBareRepo(tmp);
      const wm = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });

      // 1. Non-HEAD commit SHA checkout (sha1 instead of HEAD sha3)
      const bySha = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-sha",
        remoteUrl: origin.bareDir,
        baseRef: origin.sha1,
      });
      assert.equal(bySha.baseCommit, origin.sha1);
      assert.notEqual(bySha.baseCommit, origin.sha3);
      assert.equal(await wm.resolveCommitSha("run-sha", "HEAD"), origin.sha1);
      const wtSha = await wm.createTrialWorktree({ repoId: bySha.repoId, trialId: "t-sha" });
      assert.equal(wtSha.baseCommit, origin.sha1);
      assert.equal(await fs.readFile(path.join(wtSha.worktreeDir, "version.txt"), "utf8"), "v1\n");
      await wtSha.destroy();

      // 2. Lightweight tag and annotated tag checkout
      const byTag = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-tag",
        remoteUrl: origin.bareDir,
        baseRef: "v1.0.0",
      });
      assert.equal(byTag.baseCommit, origin.sha1);

      const byAnnTag = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-ann-tag",
        remoteUrl: origin.bareDir,
        baseRef: "v1.0.0-ann",
      });
      assert.equal(byAnnTag.baseCommit, origin.sha1);

      // 3. Push a brand-new tag to origin AFTER cache already exists; verify syncUpstreamCache fetches tags
      await runGit(["tag", "v2.0.0", origin.sha2], origin.workDir);
      await runGit(["push", origin.bareDir, "refs/tags/v2.0.0"], origin.workDir);
      const byFreshTag = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-fresh-tag",
        remoteUrl: origin.bareDir,
        baseRef: "v2.0.0",
      });
      assert.equal(byFreshTag.baseCommit, origin.sha2);

      // 4. Non-default branch checkout
      const byBranch = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-branch",
        remoteUrl: origin.bareDir,
        baseRef: "release/old",
      });
      assert.equal(byBranch.baseCommit, origin.sha1);
      assert.equal(byBranch.branch, "release/old");

      // 5. Tier-3 base_ref update at 0 attempts (alreadyExists + forceUpdateHead)
      const keepOld = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-sha",
        remoteUrl: origin.bareDir,
        baseRef: origin.sha2,
      });
      assert.equal(keepOld.baseCommit, origin.sha1, "without forceUpdateHead, HEAD stays pinned");

      const updatedHead = await wm.ensureRunRepo({
        mode: "internal_mirror",
        runId: "run-sha",
        remoteUrl: origin.bareDir,
        baseRef: origin.sha2,
        forceUpdateHead: true,
      });
      assert.equal(updatedHead.baseCommit, origin.sha2);
      assert.equal(await wm.resolveCommitSha("run-sha", "HEAD"), origin.sha2);

      // 6. Missing ref MUST fail closed with VALIDATION_ERROR (never fall back to HEAD)
      await assert.rejects(
        () =>
          wm.ensureRunRepo({
            mode: "internal_mirror",
            runId: "run-missing",
            remoteUrl: origin.bareDir,
            baseRef: "does-not-exist-tag",
          }),
        (err) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /does-not-exist-tag/.test(err.message),
      );

      // 7. Invalid ref syntax MUST fail closed with VALIDATION_ERROR
      await assert.rejects(
        () =>
          wm.ensureRunRepo({
            mode: "internal_mirror",
            runId: "run-invalid",
            remoteUrl: origin.bareDir,
            baseRef: "--upload-pack=evil",
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 8. Direct resolveBareRef check
      const resolved = await resolveBareRef(origin.bareDir, "v2.0.0");
      assert.equal(resolved?.commitSha, origin.sha2);
      assert.equal(await resolveBareRef(origin.bareDir, "nope"), null);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("W2: Teacher Bootstrap inspects exact base_ref and preserves base_ref in rendered YAML", () => {
  test("runTeacherBootstrap checks out pinned base_ref, reports it in prompt, preserves base_ref in YAML, and fails closed on missing ref", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-boot-baseref-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const origin = await createMultiCommitBareRepo(tmp);
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      const wall = createWallToolsPlugin();
      const logBuffer = new BootstrapLogBuffer();

      const yaml = `name: pin-goal
mode: goal
repo: ${origin.bareDir}
base_ref: ${origin.sha1}
device: cpu
objective: Verify pinned v1 baseline
`;
      await record.dispatch({
        type: "run.created",
        runId: "run_boot_pin",
        campaignId: "cmp_boot_pin",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
        initialStatus: "bootstrapping",
        campaignYaml: yaml,
        remoteUrl: origin.bareDir,
        gitMode: "internal_mirror",
        bootstrap: {
          status: "running",
          objective: "Verify pinned v1 baseline",
          repoUrl: origin.bareDir,
          stage: "queued",
          attempt: 1,
          startedAt: 1000,
          updatedAt: 1000,
        },
        actor: OWNER_ACTOR,
      });

      let seenPrompt = "";
      let seenVersionText = "";
      const harness = makeScriptedHarness(async function* (spec, prompt) {
        const ac = new AbortController();
        seenPrompt = prompt;
        const readTool = spec.tools.find((t) => t.name === "read_file");
        const proposeTool = spec.tools.find((t) => t.name === "propose_campaign_config");
        assert.ok(readTool && proposeTool);
        const content = (await readTool.execute(
          { path: "version.txt" },
          { signal: ac.signal, callId: "boot-read" },
        )) as string;
        seenVersionText = content;
        await proposeTool.execute(
          {
            goals: [{ id: "smoke", run: "./smoke.sh" }],
            summary: "Pinned v1 smoke check",
            rationale: "Inspected pinned base_ref commit.",
          },
          { signal: ac.signal, callId: "boot-propose" },
        );
        yield { type: "text_delta", delta: "Proposed config." };
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const res = await runTeacherBootstrap(
        {
          record,
          harness,
          wall,
          worktrees,
          resolveModel: async () => ({
            config: makeModelConfig(),
            provenance: { providerId: "prov-test", modelId: "gpt-4o" },
          }),
          scratchRoot: path.join(tmp, "scratch"),
          getCampaignYaml: async () => ({ yaml, repoUrl: origin.bareDir }),
          resolveRepoSource: async (_cid, manifest, repoUrl) => {
            const ensured = await worktrees.ensureRunRepo({
              mode: "internal_mirror",
              runId: "run_boot_pin",
              remoteUrl: repoUrl ?? origin.bareDir,
              ...(manifest.baseRef ? { baseRef: manifest.baseRef, forceUpdateHead: true } : {}),
            });
            return { repoId: ensured.repoId, ref: ensured.baseCommit };
          },
          logBuffer,
        },
        "run_boot_pin",
      );

      assert.equal(res.ok, true, res.ok ? "" : res.error);
      assert.equal(seenVersionText, "v1\n", "Teacher must inspect pinned base_ref, not HEAD v3");
      assert.ok(
        seenPrompt.includes(`Base ref: ${origin.sha1} (checked out commit: ${origin.sha1})`),
        `expected Base ref line in prompt, got:\n${seenPrompt}`,
      );
      if (res.ok) {
        assert.ok(
          res.proposal.yaml.includes(`base_ref: ${origin.sha1}`),
          `expected base_ref preserved in rendered YAML:\n${res.proposal.yaml}`,
        );
        const reparsed = parseCampaignYaml(res.proposal.yaml, { strict: true });
        assert.equal(reparsed.valid, true, reparsed.errors.join("; "));
        assert.equal(reparsed.manifest?.baseRef, origin.sha1);
      }

      // Direct renderBootstrappedCampaignYaml unit check with tag base_ref
      const tagManifest = parseCampaignYaml(
        `name: tag-demo\nmode: goal\nrepo: https://github.com/org/repo.git\nbase_ref: v1.0.0\nobjective: test\n`,
      ).manifest;
      assert.ok(tagManifest);
      const renderedTag = renderBootstrappedCampaignYaml(tagManifest, {
        goals: [{ id: "g1", run: "./g1.sh" }],
        summary: "ok",
        rationale: "ok",
      });
      assert.ok(renderedTag.includes("base_ref: v1.0.0"));

      // Fallback mirror path (no resolveRepoSource) fails closed when base_ref is missing
      const badYaml = `name: missing-pin\nmode: goal\nrepo: ${origin.bareDir}\nbase_ref: missing-ref-xyz\ndevice: cpu\nobjective: Should fail closed\n`;
      await record.dispatch({
        type: "run.created",
        runId: "run_boot_missing",
        campaignId: "cmp_boot_missing",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
        initialStatus: "bootstrapping",
        campaignYaml: badYaml,
        remoteUrl: origin.bareDir,
        gitMode: "internal_mirror",
        bootstrap: {
          status: "running",
          objective: "Should fail closed",
          repoUrl: origin.bareDir,
          stage: "queued",
          attempt: 1,
          startedAt: 1000,
          updatedAt: 1000,
        },
        actor: OWNER_ACTOR,
      });
      const failRes = await runTeacherBootstrap(
        {
          record,
          harness,
          wall,
          worktrees,
          resolveModel: async () => ({
            config: makeModelConfig(),
            provenance: { providerId: "prov-test", modelId: "gpt-4o" },
          }),
          scratchRoot: path.join(tmp, "scratch"),
          getCampaignYaml: async () => ({ yaml: badYaml, repoUrl: origin.bareDir }),
          logBuffer,
        },
        "run_boot_missing",
      );
      assert.equal(failRes.ok, false);
      if (!failRes.ok) {
        assert.match(failRes.error, /missing-ref-xyz/);
      }
      assert.equal(record.getState().runs.run_boot_missing?.bootstrap?.status, "failed");
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime runBootstrapCoordinator & Epoch 1 baseline pin exact base_ref tag end-to-end", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-baseref-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const origin = await createMultiCommitBareRepo(tmp);

    let bootSeenVersion = "";
    let bootSeenPrompt = "";
    const dispatchedBaseRefs: string[] = [];

    const harness = makeScriptedHarness(async function* (spec, prompt) {
      const ac = new AbortController();
      if (spec.sessionId.startsWith("boot-")) {
        bootSeenPrompt = prompt;
        const readTool = spec.tools.find((t) => t.name === "read_file");
        const proposeTool = spec.tools.find((t) => t.name === "propose_campaign_config");
        assert.ok(readTool && proposeTool);
        bootSeenVersion = (await readTool.execute(
          { path: "version.txt" },
          { signal: ac.signal, callId: "rt-boot-read" },
        )) as string;
        await proposeTool.execute(
          {
            goals: [{ id: "smoke", run: "./smoke.sh" }],
            summary: "Smoke check on pinned tag",
            rationale: "Verified v1.0.0 tag checkout.",
          },
          { signal: ac.signal, callId: "rt-boot-propose" },
        );
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const rt = await bootControlRuntime({
      dataDir: path.join(tmp, "data"),
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      harness,
      maxAttemptsPerRun: 1,
      trialPollMs: 25,
    });

    const ownerCtx = () => ({
      principalId: OWNER_ACTOR.principalId,
      grant: OWNER_GRANT,
      nowMs: Date.now(),
    });
    const waitFor = async (fn: () => boolean | Promise<boolean>, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms`);
    };

    try {
      assert.ok(rt.server.providerStore, "providerStore must exist");
      await rt.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const nk = createUser();
      const { token } = (await rt.server.door.execute(
        "machines.token_create",
        { label: "baseref-runner", ttlSeconds: 300 },
        ownerCtx(),
      )) as { token: string };
      const enrolled = (await rt.server.door.execute(
        "machines.enroll",
        {
          token,
          name: "baseref-runner",
          publicKey: nk.getPublicKey(),
          wallPlugin: "wall-tools",
          wallVersion: "1.0.0",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "CPU 4c",
              capabilities: ["cpu"],
              memoryBytes: 8 * 1024 ** 3,
            },
          ],
        },
        ownerCtx(),
      )) as { machineId: string };
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: enrolled.machineId,
        passed: true,
        proofDigest: "sha256:verified-baseref",
        detail: "all probes blocked",
      });
      await rt.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: enrolled.machineId,
        devices: [{ id: "cpu-0", utilizationPct: 5, drained: true }],
        activeJobs: [],
      });

      const runnerPort = bus.createRunnerPort(enrolled.machineId);
      const runnerStop = new AbortController();
      const runnerLoop = (async () => {
        while (!runnerStop.signal.aborted) {
          const pulled = await runnerPort.pullJob(30);
          if (!pulled) continue;
          const { job } = pulled;
          if (job.kind === "self_test") {
            await pulled.ack();
            continue;
          }
          if (job.commitRef) dispatchedBaseRefs.push(job.commitRef);
          await runnerPort.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId: enrolled.machineId,
            outcome: "ok",
            exitCode: 0,
            metrics: {},
            stepResults: [{ id: "smoke", kind: "goal", outcome: "ok", exitCode: 0 }],
          });
          await pulled.ack();
        }
      })();

      try {
        const yaml = `name: rt-tag-goal
mode: goal
repo: ${origin.bareDir}
base_ref: v1.0.0
device: cpu
objective: Run smoke check on v1.0.0
`;
        const created = (await rt.server.door.execute(
          "campaigns.create",
          { name: "rt-tag-goal", yaml, repoUrl: origin.bareDir },
          ownerCtx(),
        )) as { campaignId: string };
        const started = (await rt.server.door.execute(
          "runs.start",
          { campaignId: created.campaignId },
          ownerCtx(),
        )) as { runId: string; status: string };
        assert.equal(started.status, "bootstrapping");

        await waitFor(
          () => rt.server.record.getState().runs[started.runId]?.status === "awaiting_confirmation",
        );
        assert.equal(
          bootSeenVersion,
          "v1\n",
          "Runtime bootstrap must inspect v1.0.0 tag, not HEAD",
        );
        assert.ok(bootSeenPrompt.includes(`Base ref: v1.0.0 (checked out commit: ${origin.sha1})`));

        const propYaml =
          rt.server.record.getState().runs[started.runId]?.bootstrap?.proposal?.yaml ?? "";
        assert.ok(propYaml.includes("base_ref: v1.0.0"));

        await rt.server.door.execute(
          "runs.confirm_bootstrap",
          { runId: started.runId },
          ownerCtx(),
        );

        await waitFor(() => dispatchedBaseRefs.length >= 1);
        assert.equal(
          dispatchedBaseRefs[0],
          origin.sha1,
          "Epoch 1 baseline job must run on pinned base_ref SHA",
        );
        await waitFor(
          () =>
            rt.server.record.getState().runs[started.runId]?.epochBaseline?.baseCommitRef ===
            origin.sha1,
        );
      } finally {
        runnerStop.abort();
        await runnerLoop.catch(() => {});
        await runnerPort.close();
      }
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("W1 + W2: Door campaigns.dry_run & runs.start base_ref enforcement", () => {
  test("campaigns.dry_run returns willBootstrap + bootstrapReasons, verifies local/cached base_ref, and runs.start rejects invalid base_ref syntax", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-door-baseref-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const origin = await createMultiCommitBareRepo(tmp);
      const dataDir = path.join(tmp, "data");
      const reposDir = path.join(dataDir, "repos");

      const realPreflightCache = createGitPreflightCache();
      const mockRemoteProbe = async (
        repoUrl: string | null | undefined,
      ): Promise<RemoteAccessProbeResult> => {
        if (repoUrl?.startsWith("https://")) {
          return {
            readable: true,
            pushable: false,
            resolvedGitMode: "internal_mirror",
            detail: "Mock remote readable.",
            checkedAt: 1000,
          };
        }
        return realPreflightCache.probe(repoUrl ?? null, null);
      };

      const door = createControlDoor({
        record,
        sql,
        natsUrl: "nats://127.0.0.1:4222",
        reposDir,
        dataDir,
        gitPreflightCache: {
          ...realPreflightCache,
          probe: mockRemoteProbe,
        },
      });
      const exec = <T>(action: string, input: unknown) =>
        door.execute(action, input, {
          grant: OWNER_GRANT,
          principalId: OWNER_ACTOR.principalId,
          nowMs: 1000,
        }) as Promise<T>;

      // 1. Objective-only Goal draft returns willBootstrap: true + bootstrapReasons
      const bootDry = await exec<{
        valid: boolean;
        willBootstrap?: boolean;
        bootstrapReasons?: string[];
      }>("campaigns.dry_run", {
        yaml: `name: g-boot\nmode: goal\nobjective: Add smoke tests\nruntime:\n  bootstrap: true\n`,
      });
      assert.equal(bootDry.willBootstrap, true);
      assert.deepEqual(bootDry.bootstrapReasons, [
        "runtime.bootstrap: true is set",
        'Goal campaign has an objective but no "goals" milestones defined',
      ]);

      // 2. Concrete Goal draft returns willBootstrap: false and omits bootstrapReasons
      const directDry = await exec<{
        valid: boolean;
        willBootstrap?: boolean;
        bootstrapReasons?: string[];
        gitCheck?: { ok: boolean; summary: string };
      }>("campaigns.dry_run", {
        yaml: `name: g-direct\nmode: goal\nrepo: ${origin.bareDir}\nbase_ref: ${origin.sha1}\ngoals:\n  - { id: smoke, run: ./smoke.sh }\n`,
      });
      assert.equal(directDry.willBootstrap, false);
      assert.equal(directDry.bootstrapReasons, undefined);
      assert.equal(directDry.gitCheck?.ok, true);
      assert.match(directDry.gitCheck?.summary ?? "", /Verified base_ref/);

      // 3. Local repo + missing base_ref fails preflight
      const missingLocalDry = await exec<{
        valid: boolean;
        errors?: string[];
        gitCheck?: { ok: boolean; summary: string };
      }>("campaigns.dry_run", {
        yaml: `name: g-missing\nmode: goal\nrepo: ${origin.bareDir}\nbase_ref: no-such-tag\ngoals:\n  - { id: smoke, run: ./smoke.sh }\n`,
      });
      assert.equal(missingLocalDry.valid, false);
      assert.equal(missingLocalDry.gitCheck?.ok, false);
      assert.ok(missingLocalDry.errors?.some((e) => e.includes("no-such-tag")));

      // 4. Uncached remote repo + base_ref does NOT clone and returns crisp verification note
      const remoteUrl = "https://github.com/example/uncached-repo.git";
      const uncachedDry = await exec<{
        gitCheck?: { ok: boolean; summary: string };
      }>("campaigns.dry_run", {
        yaml: `name: g-remote\nmode: goal\nrepo: ${remoteUrl}\nbase_ref: v1.0.0\ngoals:\n  - { id: smoke, run: ./smoke.sh }\n`,
      });
      assert.equal(uncachedDry.gitCheck?.ok, true);
      assert.match(
        uncachedDry.gitCheck?.summary ?? "",
        /base_ref "v1\.0\.0" will be verified on mirror sync at launch/,
      );

      // 5. Once remote repo IS cached in Control's bare cache, dry_run verifies base_ref against cache
      const cacheKey = computeMirrorCacheKey(remoteUrl, null);
      const cacheDir = path.join(reposDir, "cache", `${cacheKey}.git`);
      await fs.mkdir(path.dirname(cacheDir), { recursive: true });
      await runGit(["clone", "--bare", origin.bareDir, cacheDir]);

      const cachedOkDry = await exec<{
        gitCheck?: { ok: boolean; summary: string };
      }>("campaigns.dry_run", {
        yaml: `name: g-remote-ok\nmode: goal\nrepo: ${remoteUrl}\nbase_ref: v1.0.0\ngoals:\n  - { id: smoke, run: ./smoke.sh }\n`,
      });
      assert.equal(cachedOkDry.gitCheck?.ok, true);
      assert.match(cachedOkDry.gitCheck?.summary ?? "", /Verified base_ref "v1\.0\.0" in cache/);

      const cachedStaleDry = await exec<{
        valid: boolean;
        errors?: string[];
        warnings: string[];
        gitCheck?: { ok: boolean; summary: string; warnings?: string[] };
      }>("campaigns.dry_run", {
        yaml: `name: g-remote-stale\nmode: goal\nrepo: ${remoteUrl}\nbase_ref: freshly-pushed-ref\ngoals:\n  - { id: smoke, run: ./smoke.sh }\n`,
      });
      assert.equal(cachedStaleDry.valid, true);
      assert.equal(cachedStaleDry.errors, undefined);
      assert.equal(cachedStaleDry.gitCheck?.ok, true);
      assert.match(
        cachedStaleDry.gitCheck?.summary ?? "",
        /base_ref "freshly-pushed-ref" not found in local mirror cache yet — will fetch and verify fail-closed at launch/,
      );
      assert.ok(
        cachedStaleDry.warnings.some((w) =>
          w.includes('base_ref "freshly-pushed-ref" not found in local mirror cache yet'),
        ),
      );
      assert.ok(
        cachedStaleDry.gitCheck?.warnings?.some((w) =>
          w.includes('base_ref "freshly-pushed-ref" not found in local mirror cache yet'),
        ),
      );

      // 6. runs.start fails closed (400 VALIDATION_ERROR) if stored campaign has invalid base_ref syntax
      await sql`
        INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, repo_url, created_at)
        VALUES (
          'cmp_bad_ref',
          'bad-ref-run',
          'goal',
          'name: bad-ref-run\nmode: goal\nbase_ref: "--upload-pack=evil"\ngoals:\n  - { id: g1, run: ./g1.sh }\n',
          ${origin.bareDir},
          '2026-12-29T00:00:00.000Z'
        )
      `;
      await assert.rejects(
        () => exec("runs.start", { campaignId: "cmp_bad_ref" }),
        (err) =>
          isThermiteError(err) &&
          err.code === "VALIDATION_ERROR" &&
          /Invalid base_ref/.test(err.message),
      );
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
