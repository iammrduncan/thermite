import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import {
  bootControlRuntime,
  createControlServer,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeAuth(
  grant: PolicyGrant,
  principalId = "owner:test",
  callerKind?: "run_worker" | "run_advisor",
) {
  return {
    principalId,
    grant,
    ...(callerKind ? { callerKind } : {}),
    nowMs: Date.now(),
  };
}

function ownerAuth() {
  return makeAuth(
    createGrantFromProfile({
      id: "gr-owner-edit",
      label: "test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
  );
}

const SAMPLE_WITH_COMMENTS_AND_CASES = `# Top comment must survive surgical patch
name: matmul-cpu
mode: hill_climb
device: cpu
editable_paths: [src/matmul.mjs]
run: node bench.mjs --size 64
check: node check.mjs
score: { metric: time_s, direction: min, minEffect: 0.03 }
# Keep cases verbatim
cases:
  small: { size: 64 }
  secret_holdout: { size: 128, hidden: true }
git: { onChampion: none }
live: false
`;

async function enrollVerifiedMachine(
  door: Awaited<ReturnType<typeof createControlServer>>["door"],
  bus: ReturnType<typeof createTestBus>,
  label: string,
) {
  const tok = await door.execute("machines.token_create", { label, ttlSeconds: 300 }, ownerAuth());
  const kp = createUser();
  const enrolled = await door.execute(
    "machines.enroll",
    {
      token: tok.token,
      publicKey: kp.getPublicKey(),
      name: label,
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Test CPU (8 cores)",
          cpuCores: 8,
          memoryBytes: 16 * 1024 ** 3,
          capabilities: ["cpu"],
        },
      ],
    },
    ownerAuth(),
  );
  const port = bus.createRunnerPort(enrolled.machineId);
  return { machineId: enrolled.machineId, port };
}

async function seedOllamaProvider(
  providerStore: NonNullable<Awaited<ReturnType<typeof createControlServer>>["providerStore"]>,
) {
  const created = await providerStore.connectProvider({
    id: "prv_edit_test",
    kind: "ollama",
    name: "Test Ollama",
    authKind: "local_http",
    apiShape: "openai_chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    config: { defaultModel: "test-model", modelIds: ["test-model"] },
    enabled: true,
  });
  await providerStore.setWorkspaceDefaultProviderId(created.id);
  return created.id;
}

describe("Edit Existing Run (Control Wave 2)", () => {
  test("per-run snapshot isolation, legacy template fallback, confirm_bootstrap non-mutation, and update_config hardening (Hazard #1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-edit-snap-"));
    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      secretKeyPath: join(dir, "secret.key"),
      noAuthLoopback: false,
      gitPreflightCache: createMockGitPreflightCache(),
    });
    try {
      const cmp = await ctl.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: SAMPLE_WITH_COMMENTS_AND_CASES },
        ownerAuth(),
      );
      const runA = await ctl.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        ownerAuth(),
      );
      const runB = await ctl.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        ownerAuth(),
      );

      // Both runs start as isolated per-run snapshots at revision 0
      const campA0 = await ctl.door.execute(
        "runs.get_campaign",
        { runId: runA.runId },
        ownerAuth(),
      );
      assert.equal(campA0.source, "run_snapshot");
      assert.equal(campA0.revision, 0);
      assert.equal(campA0.judgeEpoch, 1);
      assert.ok(campA0.judgeContractDigest.startsWith("sha256:"));
      assert.equal(campA0.mutability.canEdit, true);
      assert.equal(campA0.mutability.canEditScope, true);
      assert.equal(campA0.mutability.canEditJudge, true);
      assert.equal(campA0.revisions?.length, 1);
      assert.equal(campA0.revisions?.[0]?.tier, "initial");

      // Edit runA via typed patch; comments & hidden cases survive byte-identically
      const updA = await ctl.door.execute(
        "runs.update_campaign",
        {
          runId: runA.runId,
          expectedRevision: 0,
          patch: { editable_paths: ["src/matmul.mjs", "build.zig"] },
          reason: "Allow build.zig edits",
        },
        ownerAuth(),
      );
      assert.equal(updA.changed, true);
      assert.equal(updA.revision, 1);
      assert.equal(updA.previousRevision, 0);
      assert.equal(updA.judgeEpoch, 1);
      assert.equal(updA.epochBumped, false);
      assert.equal(updA.appliedTier, "scope");
      assert.ok(updA.yaml.includes("# Top comment must survive surgical patch"));
      assert.ok(updA.yaml.includes("# Keep cases verbatim"));
      assert.ok(updA.yaml.includes("secret_holdout: { size: 128, hidden: true }"));
      assert.ok(updA.unifiedDiff.includes("@@"));

      // Sibling runB and thermite_campaigns.yaml are 100% untouched
      const campB = await ctl.door.execute("runs.get_campaign", { runId: runB.runId }, ownerAuth());
      assert.equal(campB.revision, 0);
      assert.equal(campB.yaml, SAMPLE_WITH_COMMENTS_AND_CASES);
      const [dbRow] = await sql<{ yaml: string }>`
        SELECT yaml FROM thermite_campaigns WHERE campaign_id = ${cmp.campaignId}
      `;
      assert.equal(dbRow?.yaml, SAMPLE_WITH_COMMENTS_AND_CASES);

      // Legacy run without campaignYaml falls back lazily to campaign_template at revision 0
      const legacyRunId = "run_legacy_fallback";
      await ctl.record.dispatch({
        type: "run.created",
        runId: legacyRunId,
        campaignId: cmp.campaignId,
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });
      const legacyGet = await ctl.door.execute(
        "runs.get_campaign",
        { runId: legacyRunId },
        ownerAuth(),
      );
      assert.equal(legacyGet.source, "campaign_template");
      assert.equal(legacyGet.revision, 0);
      assert.equal(legacyGet.yaml, SAMPLE_WITH_COMMENTS_AND_CASES);

      // First edit promotes legacy run to run_snapshot revision 1 without mutating template
      const legacyUpd = await ctl.door.execute(
        "runs.update_campaign",
        { runId: legacyRunId, patch: { limits: { maxAttempts: 5 } } },
        ownerAuth(),
      );
      assert.equal(legacyUpd.revision, 1);
      assert.equal(legacyUpd.appliedTier, "runtime");
      const legacyAfter = await ctl.door.execute(
        "runs.get_campaign",
        { runId: legacyRunId },
        ownerAuth(),
      );
      assert.equal(legacyAfter.source, "run_snapshot");
      assert.equal(legacyAfter.revision, 1);

      // runs.confirm_bootstrap snapshots per-run YAML without mutating thermite_campaigns.yaml
      const bootYaml =
        "name: boot-iso\nmode: hill_climb\ndevice: cpu\nobjective: Speed up kernel\n";
      const bootCmp = await ctl.door.execute(
        "campaigns.create",
        { name: "boot-iso", yaml: bootYaml },
        ownerAuth(),
      );
      const bootRun = await ctl.door.execute(
        "runs.start",
        { campaignId: bootCmp.campaignId },
        ownerAuth(),
      );
      assert.equal(bootRun.status, "bootstrapping");
      // Editing during bootstrapping fails with 409 CONFLICT
      await assert.rejects(
        () =>
          ctl.door.execute(
            "runs.update_campaign",
            { runId: bootRun.runId, patch: { live: true } },
            ownerAuth(),
          ),
        (e: unknown) => (e as { code?: string }).code === "CONFLICT",
      );
      const proposedYaml = "name: boot-iso\nmode: hill_climb\ndevice: cpu\nrun: node bench.mjs\n";
      await ctl.record.dispatch({
        type: "run.bootstrap_proposed",
        runId: bootRun.runId,
        proposal: { yaml: proposedYaml, summary: "Proposed bench" },
      });
      await ctl.door.execute("runs.confirm_bootstrap", { runId: bootRun.runId }, ownerAuth());
      const [bootDbRow] = await sql<{ yaml: string }>`
        SELECT yaml FROM thermite_campaigns WHERE campaign_id = ${bootCmp.campaignId}
      `;
      assert.equal(
        bootDbRow?.yaml,
        bootYaml,
        "confirm_bootstrap must not mutate thermite_campaigns.yaml",
      );
      const bootSnap = await ctl.door.execute(
        "runs.get_campaign",
        { runId: bootRun.runId },
        ownerAuth(),
      );
      assert.equal(bootSnap.source, "run_snapshot");
      assert.equal(bootSnap.yaml, proposedYaml);

      // Hazard #1: runs.update_config rejects mode & secret keys
      await assert.rejects(
        () =>
          ctl.door.execute(
            "runs.update_config",
            { runId: runA.runId, patch: { mode: "goal" } },
            ownerAuth(),
          ),
        (e: unknown) => (e as { code?: string }).code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        () =>
          ctl.door.execute(
            "runs.update_config",
            { runId: runA.runId, patch: { apiKey: "secret-val" } },
            ownerAuth(),
          ),
        (e: unknown) => (e as { code?: string }).code === "VALIDATION_ERROR",
      );
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CAS 409, dryRun zero side-effects, secret/URL/path/Tier-4 rejections, terminal 409, PolicyGrant REST+MCP parity, and thermite_audit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-edit-sec-"));
    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      secretKeyPath: join(dir, "secret.key"),
      noAuthLoopback: false,
      gitPreflightCache: createMockGitPreflightCache(),
    });
    try {
      const cmp = await ctl.door.execute(
        "campaigns.create",
        {
          name: "sec-test",
          yaml: SAMPLE_WITH_COMMENTS_AND_CASES,
          repoUrl: "https://example.com/org/repo.git",
        },
        ownerAuth(),
      );
      const run = await ctl.door.execute("runs.start", { campaignId: cmp.campaignId }, ownerAuth());

      // Mint tokens for viewer, operator, autonomous_delegate, owner, and wrong-scope
      const tokViewer = await ctl.door.execute(
        "tokens.create",
        { label: "viewer", principalKind: "operator_token", profile: "viewer" },
        ownerAuth(),
      );
      const tokOp = await ctl.door.execute(
        "tokens.create",
        { label: "operator", principalKind: "operator_token", profile: "operator" },
        ownerAuth(),
      );
      const tokDelegate = await ctl.door.execute(
        "tokens.create",
        { label: "delegate", principalKind: "delegated_agent", profile: "autonomous_delegate" },
        ownerAuth(),
      );
      const tokWrongScope = await ctl.door.execute(
        "tokens.create",
        {
          label: "wrong-scope",
          principalKind: "operator_token",
          profile: "operator",
          scope: { runIds: [run.runId], campaignIds: ["cmp_other"] },
        },
        ownerAuth(),
      );

      const viewerClient = createThermiteClient({ baseUrl: ctl.url, token: tokViewer.token });
      const opClient = createThermiteClient({ baseUrl: ctl.url, token: tokOp.token });
      const delClient = createThermiteClient({ baseUrl: ctl.url, token: tokDelegate.token });
      const wrongClient = createThermiteClient({ baseUrl: ctl.url, token: tokWrongScope.token });

      // Viewer: read ok (canEdit=false), write 403
      const vCamp = await viewerClient.call("runs.get_campaign", { runId: run.runId });
      assert.equal(vCamp.mutability.canEdit, false);
      assert.equal(vCamp.mutability.canEditScope, false);
      assert.equal(vCamp.mutability.canEditJudge, false);
      await assert.rejects(
        () =>
          viewerClient.call("runs.update_campaign", { runId: run.runId, patch: { live: true } }),
        (e: unknown) => (e as { status?: number }).status === 403,
      );

      // Wrong-scope token fails closed 403
      await assert.rejects(
        () => wrongClient.call("runs.get_campaign", { runId: run.runId }),
        (e: unknown) => (e as { status?: number }).status === 403,
      );

      // Internal run_worker and run_advisor unconditionally 403
      for (const kind of ["run_worker", "run_advisor"] as const) {
        const internalAuth = makeAuth(ownerAuth().grant, `internal:${kind}`, kind);
        await assert.rejects(
          () => ctl.door.execute("runs.get_campaign", { runId: run.runId }, internalAuth),
          (e: unknown) => (e as { code?: string }).code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            ctl.door.execute(
              "runs.update_campaign",
              { runId: run.runId, patch: { live: true } },
              internalAuth,
            ),
          (e: unknown) => (e as { code?: string }).code === "FORBIDDEN",
        );
      }

      // CAS expectedRevision mismatch -> 409 CONFLICT
      await assert.rejects(
        () =>
          opClient.call("runs.update_campaign", {
            runId: run.runId,
            expectedRevision: 5,
            patch: { live: true },
          }),
        (e: unknown) => (e as { status?: number }).status === 409,
      );

      // dryRun returns diff & impact with ZERO events written
      const evBefore = await ctl.record.listEvents(0);
      const dry = await opClient.call("runs.update_campaign", {
        runId: run.runId,
        patch: { editable_paths: ["src/**"], run: "node bench.mjs --size 128" },
        dryRun: true,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.changed, true);
      assert.equal(dry.appliedTier, "judge");
      assert.equal(dry.requiresRebaseline, true);
      assert.ok(dry.unifiedDiff.includes("node bench.mjs --size 128"));
      assert.ok(dry.warnings.some((w) => w.includes("runs:edit_judge")));
      const evAfterDry = await ctl.record.listEvents(0);
      assert.equal(evAfterDry.length, evBefore.length, "dryRun must write zero events");

      // Secret keys, secret env vars, embedded URL creds, unsafe editable_paths, Tier 4 immutable -> 400
      for (const badYaml of [
        `${SAMPLE_WITH_COMMENTS_AND_CASES}apiKey: leaked\n`,
        `${SAMPLE_WITH_COMMENTS_AND_CASES}env:\n  OPENAI_API_KEY: leaked\n`,
        SAMPLE_WITH_COMMENTS_AND_CASES.replace(
          "git: { onChampion: none }",
          "repo: https://user:pass@example.com/org/repo.git\ngit: { onChampion: none }",
        ),
        SAMPLE_WITH_COMMENTS_AND_CASES.replace(
          "editable_paths: [src/matmul.mjs]",
          "editable_paths: [../outside.txt]",
        ),
        SAMPLE_WITH_COMMENTS_AND_CASES.replace(
          "editable_paths: [src/matmul.mjs]",
          "editable_paths: [.git/config]",
        ),
        SAMPLE_WITH_COMMENTS_AND_CASES.replace("mode: hill_climb", "mode: goal"),
        `${SAMPLE_WITH_COMMENTS_AND_CASES}repo: https://example.com/other/repo.git\n`,
      ]) {
        await assert.rejects(
          () => delClient.call("runs.update_campaign", { runId: run.runId, yaml: badYaml }),
          (e: unknown) => (e as { status?: number }).status === 400,
        );
      }

      // Operator (lacks runs:edit_judge) can commit Tier 2, blocked 403 on Tier 3 commit
      const opCamp = await opClient.call("runs.get_campaign", { runId: run.runId });
      assert.equal(opCamp.mutability.canEditScope, true);
      assert.equal(opCamp.mutability.canEditJudge, false);
      const opTier2 = await opClient.call("runs.update_campaign", {
        runId: run.runId,
        expectedRevision: 0,
        patch: { editable_paths: ["src/**"], score: { minEffect: 0.05 } },
      });
      assert.equal(opTier2.revision, 1);
      assert.equal(opTier2.appliedTier, "scope");
      assert.equal(opTier2.judgeEpoch, 1);

      await assert.rejects(
        () =>
          opClient.call("runs.update_campaign", {
            runId: run.runId,
            expectedRevision: 1,
            patch: { run: "node bench.mjs --size 128" },
          }),
        (e: unknown) => (e as { status?: number }).status === 403,
      );

      // autonomous_delegate (runs:*) CAN commit Tier 3 via MCP AND emits thermite_audit scope + judge row!
      const mcpRes = await fetch(`${ctl.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokDelegate.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "runs_update_campaign",
            arguments: {
              runId: run.runId,
              expectedRevision: 1,
              patch: { run: "node bench.mjs --size 128" },
              reason: "Fix benchmark size before first attempt",
            },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpJson = (await mcpRes.json()) as { result?: { content?: { text: string }[] } };
      const parsedMcp = JSON.parse(mcpJson.result?.content?.[0]?.text ?? "{}") as {
        revision: number;
        judgeEpoch: number;
        epochBumped: boolean;
        appliedTier: string;
      };
      assert.equal(parsedMcp.revision, 2);
      // Zero ghost epoch: 0 attempts exist yet, so judgeEpoch stays 1 while requiresRebaseline=true
      assert.equal(parsedMcp.judgeEpoch, 1);
      assert.equal(parsedMcp.epochBumped, false);
      assert.equal(parsedMcp.appliedTier, "judge");

      // Check thermite_audit rows: scope populated + secondary runs.update_campaign.judge row
      const auditRows = await sql<{
        action: string;
        capability: string;
        scope: Record<string, unknown> | null;
      }>`
        SELECT action, capability, scope FROM thermite_audit
        WHERE action IN ('runs.update_campaign', 'runs.update_campaign.judge')
        ORDER BY id ASC
      `;
      const mainAud = auditRows.find((r) => r.action === "runs.update_campaign");
      const judgeAud = auditRows.find((r) => r.action === "runs.update_campaign.judge");
      assert.ok(mainAud, "primary runs.update_campaign audit row must exist");
      assert.equal((mainAud.scope as Record<string, unknown>)?.runId, run.runId);
      assert.ok(judgeAud, "secondary runs.update_campaign.judge audit row must exist");
      assert.equal(judgeAud.capability, "runs:edit_judge");
      assert.equal((judgeAud.scope as Record<string, unknown>)?.revision, 2);

      // Closed run rejects edits with 409 CONFLICT
      await ctl.door.execute("runs.close", { runId: run.runId, reason: "done" }, ownerAuth());
      const closedCamp = await delClient.call("runs.get_campaign", { runId: run.runId });
      assert.equal(closedCamp.mutability.canEdit, false);
      assert.ok(closedCamp.mutability.blockedReason?.includes("closed"));
      await assert.rejects(
        () => delClient.call("runs.update_campaign", { runId: run.runId, patch: { live: true } }),
        (e: unknown) => (e as { status?: number }).status === 409,
      );
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("paused-run Tier 2 recovery: operator resolveBlockingNeeds resolves trial_err/build_loop, never touches audit_hold, resumes once (Hazard #5), and updates KB scope", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-edit-rec-"));
    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      secretKeyPath: join(dir, "secret.key"),
      noAuthLoopback: false,
      gitPreflightCache: createMockGitPreflightCache(),
    });
    try {
      const sharedCol = await ctl.kb.createCollection({
        name: "shared-notes",
        kind: "shared",
        description: "Shared findings",
      });
      const cmp = await ctl.door.execute(
        "campaigns.create",
        { name: "rec-test", yaml: SAMPLE_WITH_COMMENTS_AND_CASES },
        ownerAuth(),
      );
      const run = await ctl.door.execute("runs.start", { campaignId: cmp.campaignId }, ownerAuth());

      // Submit an attempt and hold it with an audit_hold need
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        laneId: "lane-1",
        attemptId: "att_held_1",
        commitRef: "abc1234",
        summary: "Held attempt",
      });
      await ctl.record.dispatch({
        type: "need.opened",
        runId: run.runId,
        needId: "need_audit_hold_1",
        kind: "audit_hold",
        scope: { attemptId: "att_held_1" },
        summary: "Auditor flagged potential gaming",
      });
      // Also open a trial_err custom need + a build_loop need + pause the run
      await ctl.record.dispatch({
        type: "need.opened",
        runId: run.runId,
        needId: `need_${run.runId}_trial_err_abc123`,
        kind: "custom",
        scope: {},
        summary: "Disallowed editable path(s): build.zig",
      });
      await ctl.record.dispatch({
        type: "need.opened",
        runId: run.runId,
        needId: `need_${run.runId}_build_loop_def456`,
        kind: "build_loop",
        scope: { laneId: "lane-1" },
        summary: "Repeated identical invalid build",
      });
      await ctl.record.dispatch({
        type: "run.status_changed",
        runId: run.runId,
        status: "paused",
        reason: "trial_err",
        actor: { principalId: "system", principalKind: "operator_token" },
      });

      const tokOp = await ctl.door.execute(
        "tokens.create",
        { label: "op-rec", principalKind: "operator_token", profile: "operator" },
        ownerAuth(),
      );
      const opClient = createThermiteClient({ baseUrl: ctl.url, token: tokOp.token });

      const statusEventsBefore = (await ctl.record.listEvents(0)).filter(
        (e) => e.event.type === "run.status_changed" && e.event.runId === run.runId,
      ).length;

      // Operator (runs:write only, NO needs:resolve) fixes editable_paths + KB scope + resolves blockers + resumes
      const res = await opClient.call("runs.update_campaign", {
        runId: run.runId,
        expectedRevision: 0,
        patch: {
          editable_paths: ["src/matmul.mjs", "build.zig"],
          knowledge: { readableCollections: [sharedCol.collectionId], ownRunOnly: true },
        },
        resolveBlockingNeeds: true,
        resume: true,
        reason: "Allow build.zig and attach shared KB",
      });

      assert.equal(res.revision, 1);
      assert.equal(res.judgeEpoch, 1);
      assert.equal(res.resumed, true);
      assert.equal(res.status, "running");
      assert.deepEqual(
        [...res.resolvedNeedIds].sort(),
        [`need_${run.runId}_build_loop_def456`, `need_${run.runId}_trial_err_abc123`].sort(),
      );

      // audit_hold need MUST remain strictly open and attempt MUST remain strictly held
      const stateAfter = ctl.record.getState();
      assert.equal(stateAfter.needs.need_audit_hold_1?.status, "open");
      assert.equal(stateAfter.attempts.att_held_1?.status, "held");
      assert.equal(stateAfter.attempts.att_held_1?.pendingNeedId, "need_audit_hold_1");

      // Hazard #5: exactly 1 run.status_changed event emitted (no duplicates)
      const statusEventsAfter = (await ctl.record.listEvents(0)).filter(
        (e) => e.event.type === "run.status_changed" && e.event.runId === run.runId,
      ).length;
      assert.equal(statusEventsAfter, statusEventsBefore + 1);

      // KB scope updated in PostgreSQL
      const kbResolved = await ctl.kb.resolveReadableCollections({ runId: run.runId });
      assert.ok(kbResolved.collectionIds.includes(sharedCol.collectionId));
      assert.equal(kbResolved.ownRunOnly, true);
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("E2E runtime: Tier 3 judgeEpoch cutover, 3-block calibrateAA baseline, epoch-scoped toRun, cross-epoch promote 409, git-sync pull fallback, and Hazard #3 pinned repoId", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-edit-e2e-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const workerCalls: { attemptId?: string; turnNum: number }[] = [];
    const jobEvents: { jobId: string; role: string; command: string }[] = [];
    let turnNum = 0;

    const harness: HarnessPlugin = {
      id: "edit-e2e-harness",
      name: "Edit E2E Harness",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            if (
              spec.role === "teacher" ||
              spec.role === "reviewer" ||
              spec.role === "auditor" ||
              spec.role === "combiner" ||
              spec.role === "advisor"
            ) {
              yield {
                type: "text_delta",
                delta: JSON.stringify({ finding: { kind: "clean", summary: "ok" } }),
              };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            turnNum += 1;
            workerCalls.push({ attemptId: spec.attemptId, turnNum });
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool);
            await writeTool.execute(
              {
                path: "src/matmul.mjs",
                content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// turn ${turnNum}\n`,
              },
              { signal: new AbortController().signal, callId: `w-${turnNum}` },
            );
            await submitWorkerTools(spec.tools, {
              summary: `Optimized kernel turn ${turnNum}`,
              prompt,
              instructions: spec.instructions,
              callIdPrefix: `rce1-${turnNum}`,
            });
            yield { type: "text_delta", delta: `Optimized kernel turn ${turnNum}` };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      hillClimbBlocks: 2,
      trialPollMs: 20,
    });

    try {
      assert.ok(rt.server.providerStore);
      await seedOllamaProvider(rt.server.providerStore);
      const { machineId, port } = await enrollVerifiedMachine(rt.server.door, bus, "runner-e2e");

      // Fake runner on bus: pass self_test, respond to measure jobs deterministically
      let baselineCallsBeforeEpoch2Worker = 0;
      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        const cmd = payload.command?.join(" ") ?? "";
        const isEpochBaseline = payload.laneId === "epoch-baseline";
        if (isEpochBaseline && turnNum === 1) baselineCallsBeforeEpoch2Worker += 1;
        jobEvents.push({
          jobId: payload.jobId,
          role: isEpochBaseline ? "epoch-baseline" : "attempt",
          command: cmd,
        });
        setTimeout(() => {
          const stateNow = rt.server.record.getState();
          const att = payload.attemptId ? stateNow.attempts[payload.attemptId] : undefined;
          const legPrimary = isEpochBaseline
            ? 2.0 + (jobEvents.length % 2 === 0 ? 0.001 : -0.001)
            : att && payload.commitRef === att.commitRef
              ? 5.0
              : 10.0;
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: legPrimary },
          });
        }, 5);
        return res;
      };

      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        ownerAuth(),
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 1 } } },
        ownerAuth(),
      );

      // Wait for Attempt 1 to complete & be promoted in Epoch 1
      await waitFor(
        () => rt.server.record.getState().runs[started.runId]?.status === "completed",
        8_000,
      );
      // Pause instead so we can test Epoch 2 transition cleanly (start a second run with maxAttempts=2 paused after 1)
      const started2 = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 2 } } },
        ownerAuth(),
      );
      await waitFor(
        () =>
          Object.values(rt.server.record.getState().attempts).filter(
            (a) => a.runId === started2.runId && a.status === "promoted",
          ).length >= 1,
        8_000,
      );
      await rt.server.door.execute(
        "runs.pause",
        { runId: started2.runId, reason: "inspect" },
        ownerAuth(),
      );
      await waitFor(() => !rt.activeRunIds().includes(started2.runId), 4_000);

      // Verify Epoch 1 state, provenance, and Hazard #3 (editing name never breaks attempts.diff)
      const r1 = await rt.server.door.execute("runs.get", { runId: started2.runId }, ownerAuth());
      assert.equal(r1.judgeEpoch, 1);
      assert.equal(r1.campaignRevision, 0);
      assert.ok(r1.championAttemptId);
      assert.ok(r1.championMetric !== undefined);
      assert.ok(r1.sparkline && r1.sparkline.length >= 1);

      const attList1 = await rt.server.door.execute(
        "attempts.list",
        { runId: started2.runId },
        ownerAuth(),
      );
      const epoch1Att = attList1.attempts.find((a) => a.attemptId === r1.championAttemptId);
      assert.ok(epoch1Att);
      assert.equal(epoch1Att.judgeEpoch, 1);
      assert.equal(epoch1Att.campaignRevision, 0);
      assert.ok(epoch1Att.judgeDigest?.startsWith("sha256:"));

      // Hazard #3: edit display name -> attempts.diff STILL locates pinned matmul-cpu.git bare mirror!
      const renamed = await rt.server.door.execute(
        "runs.update_campaign",
        { runId: started2.runId, expectedRevision: 0, patch: { name: "renamed-matmul-display" } },
        ownerAuth(),
      );
      assert.equal(renamed.revision, 1);
      assert.equal(renamed.judgeEpoch, 1);
      const diffRes = await rt.server.door.execute(
        "attempts.diff",
        { runId: started2.runId, attemptId: epoch1Att.attemptId },
        ownerAuth(),
      );
      assert.ok(
        diffRes.files.includes("src/matmul.mjs"),
        "attempts.diff must still work after renaming",
      );

      // Tier 3 edit without confirmComparabilityBreak fails 409 CONFLICT
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "runs.update_campaign",
            {
              runId: started2.runId,
              expectedRevision: 1,
              patch: { run: "node bench.mjs --size 96" },
            },
            ownerAuth(),
          ),
        (e: unknown) => (e as { code?: string }).code === "CONFLICT",
      );

      // Commit Tier 3 edit with confirmComparabilityBreak + calibrateAA: true
      const snapDirsBefore = await readdir(join(dataDir, "snapshots"));
      assert.equal(snapDirsBefore.length, 0, "Epoch 1 snapshot must be cleaned up after pause");
      const tier3 = await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: started2.runId,
          expectedRevision: 1,
          patch: { run: "node bench.mjs --size 96", limits: { maxAttempts: 2 } },
          confirmComparabilityBreak: true,
          calibrateAA: true,
          reason: "Switch benchmark size to 96",
        },
        ownerAuth(),
      );
      assert.equal(tier3.revision, 2);
      assert.equal(tier3.judgeEpoch, 2);
      assert.equal(tier3.epochBumped, true);
      assert.equal(tier3.requiresRebaseline, true);

      // Epoch-scoped toRun(): championMetric & sparkline cleared for Epoch 2 until measured
      const r2Pre = await rt.server.door.execute(
        "runs.get",
        { runId: started2.runId },
        ownerAuth(),
      );
      assert.equal(r2Pre.judgeEpoch, 2);
      assert.equal(r2Pre.championAttemptId, undefined);
      assert.equal(r2Pre.championMetric, undefined);
      assert.equal(r2Pre.sparkline, undefined);

      // Cross-epoch promotions.approve returns 409 CONFLICT with rejudge hint
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "promotions.approve",
            { runId: started2.runId, attemptId: epoch1Att.attemptId },
            ownerAuth(),
          ),
        (e: unknown) =>
          (e as { code?: string; message?: string }).code === "CONFLICT" &&
          /rejudge/i.test((e as { message?: string }).message ?? ""),
      );

      // git-sync pull_bundle falls back to epochBaseAttemptId cleanly
      const pullOut = (await rt.server.door.execute(
        "git-sync.pull_bundle",
        { runId: started2.runId, outputPath: "epoch-carry.bundle" },
        ownerAuth(),
      )) as { commit: string; bytes: number };
      assert.equal(pullOut.commit, epoch1Att.commitRef);
      assert.ok(pullOut.bytes > 0);

      // Resume into Epoch 2: Judge-only 3-block A/A Epoch Baseline runs BEFORE Epoch 2 worker turn
      const workersBeforeResume = workerCalls.length;
      const baselineJobsBefore = jobEvents.filter((j) => j.role === "epoch-baseline").length;
      await rt.server.door.execute(
        "runs.resume",
        { runId: started2.runId, reason: "start epoch 2" },
        ownerAuth(),
      );
      await waitFor(
        () => rt.server.record.getState().runs[started2.runId]?.status === "completed",
        10_000,
      );

      const finalState = rt.server.record.getState();
      const finalRun = finalState.runs[started2.runId];
      assert.ok(finalRun);
      assert.equal(finalRun.epochBaseline?.judgeEpoch, 2);
      assert.equal(finalRun.epochBaseline?.status, "measured");
      assert.equal(finalRun.epochBaseline?.baseCommitRef, epoch1Att.commitRef);
      assert.ok(finalRun.epochBaseline?.noiseFloor !== undefined);
      assert.ok(finalRun.epochBaseline?.falsePositiveRate !== undefined);
      assert.ok(finalRun.epochBaseline?.judgeDigest?.startsWith("sha256:"));
      const baselineJobsAfter = jobEvents.filter((j) => j.role === "epoch-baseline").length;
      // 3 A/A blocks * 4 legs = 12 baseline measure jobs (+ any hidden cases)
      assert.ok(
        baselineJobsAfter - baselineJobsBefore >= 12,
        `expected >= 12 A/A calibration jobs, got ${baselineJobsAfter - baselineJobsBefore}`,
      );
      assert.ok(workerCalls.length > workersBeforeResume, "Epoch 2 worker turn ran after baseline");
      // Epoch 2 attempt branched from Epoch 1's champion (epochBaseAttemptId)
      const epoch2Att = Object.values(finalState.attempts).find(
        (a) => a.runId === started2.runId && a.judgeEpoch === 2,
      );
      assert.ok(epoch2Att, "Epoch 2 attempt must be stamped with judgeEpoch: 2");
      assert.equal(epoch2Att.parentId, epoch1Att.attemptId);
      assert.equal(epoch2Att.campaignRevision, 2);
      void baselineCallsBeforeEpoch2Worker;
    } finally {
      await rt.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("E2E runtime: Epoch Baseline failure pauses before spending a single worker token + Goal & Research Epoch Baselines", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-edit-basefail-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    let epoch2WorkerTurns = 0;
    let failBaselineJobs = false;
    const harness: HarnessPlugin = {
      id: "basefail-harness",
      name: "Basefail Harness",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            if (spec.role === "research") {
              yield { type: "text_delta", delta: "Synthesized research findings." };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            if (spec.role === "worker") epoch2WorkerTurns += 1;
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            if (writeTool) {
              await writeTool.execute(
                { path: "src/matmul.mjs", content: MATMUL_CPU_OPTIMIZED_KERNEL },
                { signal: new AbortController().signal, callId: "w-1" },
              );
            }
            if (spec.role === "worker" && spec.tools.some((t) => t.name === "submit_attempt")) {
              await submitWorkerTools(spec.tools, {
                summary: "Edited",
                prompt,
                instructions: spec.instructions,
                callIdPrefix: `rce2-${epoch2WorkerTurns}`,
              });
            }
            yield { type: "text_delta", delta: "Edited" };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response(
        `<html><title>Seed</title><body>Archived content from ${url}</body></html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" },
        },
      );
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      fetch: mockFetch,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      hillClimbBlocks: 2,
      trialPollMs: 20,
    });

    try {
      assert.ok(rt.server.providerStore);
      await seedOllamaProvider(rt.server.providerStore);
      const { machineId, port } = await enrollVerifiedMachine(rt.server.door, bus, "runner-bf");

      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        setTimeout(() => {
          if (payload.laneId === "epoch-baseline" && failBaselineJobs) {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "invalid",
            });
            return;
          }
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: 1.5 },
          });
        }, 5);
        return res;
      };

      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

      // 1. Hill-climb baseline failure pauses BEFORE spending a single worker token
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        ownerAuth(),
      );
      const run = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        ownerAuth(),
      );
      await rt.server.door.execute("runs.pause", { runId: run.runId, reason: "prep" }, ownerAuth());
      await waitFor(() => !rt.activeRunIds().includes(run.runId));

      epoch2WorkerTurns = 0;
      failBaselineJobs = true;
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run.runId,
          patch: { run: "node broken-bench.mjs" },
          confirmComparabilityBreak: true,
          resume: true,
        },
        ownerAuth(),
      );
      await waitFor(() => rt.server.record.getState().runs[run.runId]?.status === "paused", 6_000);
      const bfRun = rt.server.record.getState().runs[run.runId];
      assert.equal(bfRun?.epochBaseline?.status, "failed");
      assert.equal(
        epoch2WorkerTurns,
        0,
        "baseline failure must pause before spending ANY worker token",
      );
      const bfNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === run.runId && n.status === "open" && n.needId.includes("epoch_baseline"),
      );
      assert.ok(bfNeed, "epoch_baseline_failed need must be opened");

      // 2. Goal mode Epoch Baseline records verifiersPassed / thresholdsPassed
      failBaselineJobs = false;
      const goalYaml = `name: matmul-cpu\nmode: goal\ndevice: cpu\neditable_paths: [src/matmul.mjs]\ngoals:\n  - { id: g1, run: "node check.mjs" }\n`;
      const goalCmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: goalYaml },
        ownerAuth(),
      );
      const goalRun = await rt.server.door.execute(
        "runs.start",
        { campaignId: goalCmp.campaignId, configOverrides: { caps: { maxAttempts: 1 } } },
        ownerAuth(),
      );
      await rt.server.door.execute(
        "runs.pause",
        { runId: goalRun.runId, reason: "edit goal" },
        ownerAuth(),
      );
      await waitFor(() => !rt.activeRunIds().includes(goalRun.runId));
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: goalRun.runId,
          patch: { goals: [{ id: "g1", run: "node check.mjs --strict" }] },
          confirmComparabilityBreak: true,
          resume: true,
        },
        ownerAuth(),
      );
      await waitFor(
        () => rt.server.record.getState().runs[goalRun.runId]?.epochBaseline?.status === "measured",
        6_000,
      );
      const gBase = rt.server.record.getState().runs[goalRun.runId]?.epochBaseline;
      assert.equal((gBase?.metrics as Record<string, unknown>)?.verifiersPassed, 1);
      assert.equal((gBase?.metrics as Record<string, unknown>)?.totalGoals, 1);

      // 3. Research mode Epoch Baseline re-archives updated seeds via SSRF-safe fetch
      const resYaml = `name: res-edit\nmode: research\ndevice: cpu\ntopic: KV cache quantization\nquestions:\n  - Does int4 hurt recall?\nseeds:\n  - https://198.51.100.10/paper1.html\n`;
      const resCmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "res-edit", yaml: resYaml },
        ownerAuth(),
      );
      const resRunId = "run_res_epoch_base";
      await rt.server.record.dispatch({
        type: "run.created",
        runId: resRunId,
        campaignId: resCmp.campaignId,
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        campaignYaml: resYaml,
        yamlSha256: createHash("sha256").update(resYaml).digest("hex"),
        judgeContractDigest: "sha256:initial-res",
      });
      await rt.server.door.execute("runs.pause", { runId: resRunId, reason: "prep" }, ownerAuth());
      await waitFor(() => !rt.activeRunIds().includes(resRunId));
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: resRunId,
          patch: { seeds: ["https://203.0.113.20/paper2.html"] },
          confirmComparabilityBreak: true,
          resume: true,
        },
        ownerAuth(),
      );
      await waitFor(
        () => rt.server.record.getState().runs[resRunId]?.epochBaseline?.status === "measured",
        6_000,
      );
      const resBase = rt.server.record.getState().runs[resRunId]?.epochBaseline;
      assert.equal(resBase?.status, "measured");
      assert.equal((resBase?.metrics as Record<string, unknown>)?.sourcesArchived, 1);
    } finally {
      await rt.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("E2E runtime: Hazard #2 (dynamic maxAttempts), Hazard #4 (lane topology reconciliation 1 -> 2 machines), and apply_now worker-only abort", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-edit-hazards-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const lanesSeen = new Set<string>();
    let firstTurnStartedResolve!: () => void;
    const firstTurnStarted = new Promise<void>((r) => {
      firstTurnStartedResolve = r;
    });
    let firstTurnAborted = false;
    let turnCount = 0;

    const harness: HarnessPlugin = {
      id: "hazards-harness",
      name: "Hazards Harness",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(_prompt, turnOpts): AsyncIterable<HarnessEvent> {
            if (
              spec.role === "teacher" ||
              spec.role === "reviewer" ||
              spec.role === "auditor" ||
              spec.role === "combiner" ||
              spec.role === "advisor"
            ) {
              yield {
                type: "text_delta",
                delta: JSON.stringify({ finding: { kind: "clean", summary: "ok" } }),
              };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            turnCount += 1;
            const myTurn = turnCount;
            if (spec.laneId) lanesSeen.add(spec.laneId);
            if (myTurn === 1) {
              firstTurnStartedResolve();
              // Hold turn 1 open until apply_now aborts it
              await new Promise<void>((resolve) => {
                if (turnOpts?.signal?.aborted) {
                  firstTurnAborted = true;
                  resolve();
                  return;
                }
                const timer = setTimeout(resolve, 4_000);
                turnOpts?.signal?.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(timer);
                    firstTurnAborted = true;
                    resolve();
                  },
                  { once: true },
                );
              });
              if (turnOpts?.signal?.aborted) {
                yield { type: "turn_end", stopReason: "cancelled" };
                return;
              }
            }
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool);
            await writeTool.execute(
              {
                path: "src/matmul.mjs",
                content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// turn ${myTurn} lane ${spec.laneId}\n`,
              },
              { signal: new AbortController().signal, callId: `w-${myTurn}` },
            );
            await submitWorkerTools(spec.tools, {
              summary: `Turn ${myTurn}`,
              prompt: _prompt,
              instructions: spec.instructions,
              callIdPrefix: `rce3-${myTurn}`,
            });
            yield { type: "text_delta", delta: `Turn ${myTurn}` };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      hillClimbBlocks: 2,
      trialPollMs: 15,
    });

    try {
      assert.ok(rt.server.providerStore);
      await seedOllamaProvider(rt.server.providerStore);
      const { machineId: m1, port: p1 } = await enrollVerifiedMachine(
        rt.server.door,
        bus,
        "runner-h1",
      );
      const { machineId: m2, port: p2 } = await enrollVerifiedMachine(
        rt.server.door,
        bus,
        "runner-h2",
      );
      const ports = new Map([
        [m1, p1],
        [m2, p2],
      ]);

      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        const port = ports.get(mid) ?? p1;
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        setTimeout(() => {
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: 5.0 },
          });
        }, 5);
        return res;
      };

      for (const port of [p1, p2]) {
        await port.publishHeartbeat({
          devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
          activeJobs: [],
        });
      }
      await waitFor(
        () =>
          rt.server.record.getState().machines[m1]?.wallPassed === true &&
          rt.server.record.getState().machines[m2]?.wallPassed === true,
      );

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        ownerAuth(),
      );
      const run = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          resources: { machines: [{ machineId: m1, cpuCores: 2 }] },
          configOverrides: { caps: { maxAttempts: 1 } },
        },
        ownerAuth(),
      );

      await firstTurnStarted;

      // Live Tier 1 edit with applyMode: "apply_now":
      // - aborts Turn 1 cleanly
      // - raises maxAttempts from 1 -> 2 dynamically (Hazard #2)
      // - expands resources.machines from [m1] -> [m1, m2] (Hazard #4)
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run.runId,
          expectedRevision: 0,
          applyMode: "apply_now",
          patch: {
            limits: { maxAttempts: 2 },
            resources: {
              machines: [
                { machineId: m1, cpuCores: 2 },
                { machineId: m2, cpuCores: 2 },
              ],
            },
          },
        },
        ownerAuth(),
      );

      await waitFor(
        () => rt.server.record.getState().runs[run.runId]?.status === "completed",
        10_000,
      );
      assert.equal(firstTurnAborted, true, "apply_now must abort active worker turn");
      const judgedCount = Object.values(rt.server.record.getState().attempts).filter(
        (a) => a.runId === run.runId && a.verdict !== undefined,
      ).length;
      assert.equal(judgedCount, 2, "Hazard #2: dynamic maxAttempts=2 must be respected");
      assert.ok(
        lanesSeen.has("lane-1") && lanesSeen.has("lane-2"),
        `Hazard #4: expected both lane-1 and lane-2 after expanding machines, saw ${[...lanesSeen].join(", ")}`,
      );
    } finally {
      await rt.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("E2E runtime: live running Tier 3 drain-and-restart cutover + baseline_noise_warning + cross-epoch rejudge->promote", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-edit-live-t3-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    let attemptNum = 0;
    let triggerTier3DuringAttempt1Judge!: () => void;
    const attempt1JudgeStarted = new Promise<void>((r) => {
      triggerTier3DuringAttempt1Judge = r;
    });
    let releaseAttempt1Judge!: () => void;
    const allowAttempt1JudgeFinish = new Promise<void>((r) => {
      releaseAttempt1Judge = r;
    });

    const harness: HarnessPlugin = {
      id: "live-t3-harness",
      name: "Live T3 Harness",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            if (
              spec.role === "teacher" ||
              spec.role === "reviewer" ||
              spec.role === "auditor" ||
              spec.role === "combiner" ||
              spec.role === "advisor"
            ) {
              yield {
                type: "text_delta",
                delta: JSON.stringify({ finding: { kind: "clean", summary: "ok" } }),
              };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            attemptNum += 1;
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool);
            await writeTool.execute(
              {
                path: "src/matmul.mjs",
                content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// live-t3 ${attemptNum}\n`,
              },
              { signal: new AbortController().signal, callId: `lt3-${attemptNum}` },
            );
            await submitWorkerTools(spec.tools, {
              summary: `Live T3 attempt ${attemptNum}`,
              prompt,
              instructions: spec.instructions,
              callIdPrefix: `rce4-${attemptNum}`,
            });
            yield { type: "text_delta", delta: `Live T3 attempt ${attemptNum}` };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      hillClimbBlocks: 2,
      trialPollMs: 15,
    });

    try {
      assert.ok(rt.server.providerStore);
      await seedOllamaProvider(rt.server.providerStore);
      const { machineId, port } = await enrollVerifiedMachine(rt.server.door, bus, "runner-lt3");

      let sawFirstJudgeJob = false;
      let baselineLegIdx = 0;
      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        const isBaseline = payload.laneId === "epoch-baseline";
        const isPreview =
          payload.kind === "worker_preview" || payload.executionRole === "worker_preview";
        if (!isBaseline && !isPreview && !sawFirstJudgeJob) {
          sawFirstJudgeJob = true;
          triggerTier3DuringAttempt1Judge();
          void allowAttempt1JudgeFinish.then(() => {
            const stNow = rt.server.record.getState();
            const att = payload.attemptId ? stNow.attempts[payload.attemptId] : undefined;
            const legPrimary = att && payload.commitRef === att.commitRef ? 5.0 : 10.0;
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              metrics: { primary: legPrimary },
            });
          });
          return res;
        }
        setTimeout(() => {
          let legPrimary = 5.0;
          if (isBaseline) {
            // Deliberately noisy 1-block baseline (spread > minEffect 0.03) to emit baseline_noise_warning
            baselineLegIdx += 1;
            legPrimary = baselineLegIdx === 1 ? 2.0 : 2.3;
          } else {
            const stNow = rt.server.record.getState();
            const att = payload.attemptId ? stNow.attempts[payload.attemptId] : undefined;
            legPrimary = att && payload.commitRef === att.commitRef ? 5.0 : 10.0;
          }
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: legPrimary },
          });
        }, 5);
        return res;
      };

      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        ownerAuth(),
      );
      const run = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 3 } } },
        ownerAuth(),
      );

      // Wait until Attempt 1 is actively inside Judge measurement (Epoch 1)
      await attempt1JudgeStarted;

      // Apply a Tier 3 edit while Epoch 1 Judge is in flight (next_attempt must NOT interrupt Judge!)
      const t3Res = await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run.runId,
          expectedRevision: 0,
          patch: { run: "node bench.mjs --size 80" },
          confirmComparabilityBreak: true,
          applyMode: "apply_now",
        },
        ownerAuth(),
      );
      assert.equal(t3Res.judgeEpoch, 2);
      assert.equal(t3Res.epochBumped, true);

      // Now let Epoch 1's active Judge job finish — it must complete cleanly (not cancelled!)
      releaseAttempt1Judge();

      // Coordinator drains Epoch 1, cleans up Epoch 1 snapshot, restarts into Epoch 2,
      // runs noisy 1-block Epoch Baseline (emitting baseline_noise_warning), and finishes Attempt 2 in Epoch 2!
      await waitFor(
        () =>
          Object.values(rt.server.record.getState().attempts).some(
            (a) => a.runId === run.runId && a.judgeEpoch === 2 && a.verdict !== undefined,
          ),
        10_000,
      );
      await rt.server.door.execute(
        "runs.pause",
        { runId: run.runId, reason: "check_rejudge" },
        ownerAuth(),
      );
      await rt.drainEffects();

      const stFinal = rt.server.record.getState();
      const atts = Object.values(stFinal.attempts).filter((a) => a.runId === run.runId);
      const e1Att = atts.find((a) => a.judgeEpoch === 1);
      const e2Att = atts.find((a) => a.judgeEpoch === 2);
      assert.ok(
        e1Att && e1Att.verdict !== undefined,
        "Epoch 1 Judge must finish cleanly without interruption",
      );
      assert.ok(
        e2Att && e2Att.verdict !== undefined,
        "Epoch 2 attempt must complete after drain & restart",
      );
      assert.notEqual(
        e1Att.verdicts.at(-1)?.judgeDigest,
        e2Att.verdicts.at(-1)?.judgeDigest,
        "Epoch 2 must use a fresh createJudgeSnapshot digest",
      );
      assert.equal(stFinal.runs[run.runId]?.epochBaseline?.status, "measured");
      assert.ok(
        bus.liveMessages.some(
          (m) =>
            m.subject.includes(run.runId) &&
            (m.data as Record<string, unknown>)?.type === "baseline_noise_warning",
        ),
        "noisy Epoch Baseline must emit baseline_noise_warning live event",
      );

      // Cross-epoch rejudge -> promote: re-judging Epoch 1 attempt under Epoch 2 allows promotion
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId: run.runId,
        attemptId: e1Att.attemptId,
        rejudgeOf: e1Att.attemptId,
        judgePlugin: "thermite-stat-judge",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "improve",
          score: 0.2,
          metricDelta: 20,
          summary: "Rejudged in Epoch 2",
        },
        judgeDigest: e2Att.verdicts.at(-1)?.judgeDigest,
      });
      if (rt.server.record.getState().runs[run.runId]?.pendingAudits[e1Att.attemptId]) {
        await rt.server.record.dispatch({
          type: "advisor.completed",
          runId: run.runId,
          role: "auditor",
          targetId: e1Att.attemptId,
          finding: { kind: "clean", summary: "clean" },
        });
      }
      const promo = await rt.server.door.execute(
        "promotions.approve",
        { runId: run.runId, attemptId: e1Att.attemptId },
        ownerAuth(),
      );
      assert.equal(promo.promoted, true);
    } finally {
      await rt.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("HIGH-02: Goal mode stale-epoch attempt.promoted no-op MUST NOT return promoted:true or complete run with no champion", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-high02-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    let releaseEval!: () => void;
    const evalGate = new Promise<void>((r) => {
      releaseEval = r;
    });
    let evalStartedResolve!: () => void;
    const evalStarted = new Promise<void>((r) => {
      evalStartedResolve = r;
    });

    const GOAL_YAML = [
      "name: matmul-cpu",
      "mode: goal",
      "device: cpu",
      "editable_paths: [src/matmul.mjs]",
      "objective: Make the goal check pass",
      "goals:",
      "  - { id: pass-check, run: node check.mjs }",
      "git: { onChampion: none }",
      "live: false",
      "",
    ].join("\n");

    let workerCalls = 0;
    const harness: HarnessPlugin = {
      id: "mock-high02",
      name: "mock-high02",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            if (
              spec.role === "teacher" ||
              spec.role === "reviewer" ||
              spec.role === "auditor" ||
              spec.role === "combiner" ||
              spec.role === "advisor"
            ) {
              const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
              if (submit) {
                await submit.execute(
                  { finding: { kind: "clean", summary: "clean" } },
                  { callId: "adv-1", signal: new AbortController().signal },
                );
              }
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            workerCalls += 1;
            const wr = spec.tools.find((t) => t.name === "write_file");
            assert.ok(wr);
            await wr.execute(
              {
                path: "src/matmul.mjs",
                content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// high02-${workerCalls}\n`,
              },
              { callId: `w-${workerCalls}`, signal: new AbortController().signal },
            );
            await submitWorkerTools(spec.tools, {
              summary: `high02-${workerCalls}`,
              prompt,
              instructions: spec.instructions,
              callIdPrefix: `rce5-${workerCalls}`,
            });
            yield { type: "text_delta", delta: "edited" };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer() {
            return { id: "st-1", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      trialPollMs: 25,
    });
    try {
      assert.ok(rt.server.providerStore);
      await seedOllamaProvider(rt.server.providerStore);
      const { machineId, port } = await enrollVerifiedMachine(rt.server.door, bus, "cpu-high02");
      const origDispatch = bus.dispatchJob.bind(bus);
      let firstGoalJobSeen = false;
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        const isPreview =
          payload.kind === "worker_preview" || payload.executionRole === "worker_preview";
        const isBaseline = payload.laneId === "epoch-baseline";
        if (!firstGoalJobSeen && !isPreview && payload.laneId === "lane-1") {
          firstGoalJobSeen = true;
          evalStartedResolve();
          void evalGate.then(() =>
            port.publishJobResult({
              jobId: payload.jobId,
              runId: payload.runId,
              machineId: mid,
              outcome: "ok",
              stepResults: [{ id: "pass-check", kind: "goal", outcome: "ok", exitCode: 0 }],
            }),
          );
          return res;
        }
        setTimeout(() => {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: isBaseline ? "invalid" : "ok",
            stepResults: [
              {
                id: "pass-check",
                kind: "goal",
                outcome: isBaseline ? "invalid" : "ok",
                exitCode: isBaseline ? 1 : 0,
              },
            ],
          });
        }, 5);
        return res;
      };

      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: GOAL_YAML },
        ownerAuth(),
      );
      const run = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 3 } } },
        ownerAuth(),
      );

      // Wait until Epoch 1 attempt is mid-evaluation (before attempt.promoted dispatches).
      await evalStarted;

      // Bump judgeEpoch 1 -> 2 mid-evaluation so Epoch 1's attempt.promoted is fenced as a no-op!
      const t3 = await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run.runId,
          expectedRevision: 0,
          patch: { goals: [{ id: "pass-check", run: "node check.mjs --strict" }] },
          confirmComparabilityBreak: true,
          applyMode: "next_attempt",
        },
        ownerAuth(),
      );
      assert.equal(t3.judgeEpoch, 2);

      // Pause the run right after Epoch 1 finishes judging so we can assert Epoch 1 did NOT falsely complete the run.
      releaseEval();
      await waitFor(() => {
        const atts = Object.values(rt.server.record.getState().attempts).filter(
          (a) => a.runId === run.runId && (a.judgeEpoch ?? 1) === 1,
        );
        return atts.some((a) => a.verdict !== undefined);
      }, 10_000);

      // Check the persisted event log: Epoch 1 attempt MUST NOT have caused a champion-less "goal_achieved" completion!
      const events = await rt.server.record.listEvents();
      const falseCompletion = events.find(
        (e) =>
          e.event.type === "run.status_changed" &&
          e.event.runId === run.runId &&
          e.event.status === "completed" &&
          e.event.reason === "goal_achieved" &&
          !events.some(
            (p) =>
              p.seq < e.seq &&
              p.event.type === "attempt.promoted" &&
              p.event.runId === run.runId &&
              (rt.server.record.getState().attempts[p.event.attemptId]?.judgeEpoch ?? 1) === 2,
          ),
      );
      assert.equal(
        falseCompletion,
        undefined,
        "stale Epoch 1 attempt.promoted no-op must NEVER complete the Goal run with no champion",
      );

      // And Epoch 2 should cleanly run, promote, and complete WITH an Epoch 2 champion!
      await waitFor(
        () => rt.server.record.getState().runs[run.runId]?.status === "completed",
        10_000,
      );
      const finalRun = rt.server.record.getState().runs[run.runId];
      assert.ok(finalRun?.championAttemptId, "completed Goal run must have a real champion");
      assert.equal(
        rt.server.record.getState().attempts[finalRun.championAttemptId]?.judgeEpoch,
        2,
        "champion must be from Epoch 2",
      );
    } finally {
      await rt.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("HIGH-05: resolving a paused run's blocking Need with resolution='override' auto-resumes the run loop", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-high05-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    let workerTurns = 0;

    const harness: HarnessPlugin = {
      id: "mock-high05",
      name: "mock-high05",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            workerTurns += 1;
            const wr = spec.tools.find((t) => t.name === "write_file");
            assert.ok(wr);
            await wr.execute(
              { path: "src/matmul.mjs", content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// h05\n` },
              { callId: "w-h05", signal: new AbortController().signal },
            );
            if (spec.role === "worker" && spec.tools.some((t) => t.name === "submit_attempt")) {
              await submitWorkerTools(spec.tools, {
                summary: `h05-${workerTurns}`,
                prompt,
                instructions: spec.instructions,
                callIdPrefix: `rce6-${workerTurns}`,
              });
            }
            yield { type: "text_delta", delta: "ok" };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer() {
            return { id: "st-1", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      hillClimbBlocks: 1,
      trialPollMs: 25,
    });
    try {
      assert.ok(rt.server.providerStore);
      await seedOllamaProvider(rt.server.providerStore);
      const { machineId, port } = await enrollVerifiedMachine(rt.server.door, bus, "cpu-high05");
      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        setTimeout(() => {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: 5.0 },
          });
        }, 5);
        return res;
      };
      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === true);

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        ownerAuth(),
      );
      // Create a paused run with an open custom Need (simulating a blocked run)
      const runId = "run_high05_override";
      await rt.server.record.dispatch({
        type: "run.created",
        runId,
        campaignId: cmp.campaignId,
        mode: "hill_climb",
        campaignYaml: MATMUL_CPU_SAMPLE_YAML,
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          caps: { maxAttempts: 1 },
        },
      });
      await rt.server.record.dispatch({
        type: "run.status_changed",
        runId,
        status: "paused",
        reason: "custom_block",
        actor: { principalId: "test", principalKind: "owner_session" },
      });
      const needId = "need_high05_override";
      await rt.server.record.dispatch({
        type: "need.opened",
        needId,
        runId,
        kind: "custom",
        scope: {},
        summary: "Operator review required",
      });
      assert.equal(rt.server.record.getState().runs[runId]?.status, "paused");

      // Resolve with resolution: "override" — MUST auto-resume the run and complete attempt #1!
      await rt.server.door.execute(
        "needs.resolve",
        { needId, runId, resolution: "override", note: "proceed anyway" },
        ownerAuth(),
      );

      await waitFor(() => rt.server.record.getState().runs[runId]?.status === "completed", 5_000);
      assert.ok(
        workerTurns >= 1,
        "overriding blocking Need must auto-resume and execute worker turn",
      );
    } finally {
      await rt.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("HIGH-13: concurrent runs.update_campaign with same expectedRevision serializes cleanly (1 succeeds rev=1, 1 fails CONFLICT)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-high13-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const srv = await createControlServer({
      sql,
      bus,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      dataDir: dir,
    });
    try {
      const cmp = await srv.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: SAMPLE_WITH_COMMENTS_AND_CASES },
        ownerAuth(),
      );
      const run = await srv.door.execute("runs.start", { campaignId: cmp.campaignId }, ownerAuth());
      const colA = await srv.door.execute(
        "kb.collection_create",
        { kind: "shared", name: "Concurrent KB A" },
        ownerAuth(),
      );
      const colB = await srv.door.execute(
        "kb.collection_create",
        { kind: "shared", name: "Concurrent KB B" },
        ownerAuth(),
      );

      // Fire two concurrent runs.update_campaign requests with expectedRevision: 0 and async KB scope work!
      const [resA, resB] = await Promise.allSettled([
        srv.door.execute(
          "runs.update_campaign",
          {
            runId: run.runId,
            expectedRevision: 0,
            patch: {
              limits: { maxAttempts: 7 },
              knowledge: { readableCollections: [colA.collectionId] },
            },
            reason: "concurrent-A",
          },
          ownerAuth(),
        ),
        srv.door.execute(
          "runs.update_campaign",
          {
            runId: run.runId,
            expectedRevision: 0,
            patch: {
              limits: { maxAttempts: 9 },
              knowledge: { readableCollections: [colB.collectionId] },
            },
            reason: "concurrent-B",
          },
          ownerAuth(),
        ),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected");
      assert.equal(
        fulfilled.length,
        1,
        `exactly 1 concurrent update must succeed (got fulfilled=${fulfilled.length}, rejected=${rejected.length})`,
      );
      assert.equal(rejected.length, 1, "exactly 1 concurrent update must fail with CONFLICT");
      const err = (rejected[0] as PromiseRejectedResult).reason as { code?: string };
      assert.equal(err?.code, "CONFLICT");
      assert.equal(
        (fulfilled[0] as PromiseFulfilledResult<{ revision: number }>).value.revision,
        1,
      );

      const updateEvents = (await srv.record.listEvents()).filter(
        (e) => e.event.type === "run.campaign_updated" && e.event.runId === run.runId,
      );
      assert.equal(updateEvents.length, 1, "must persist only 1 run.campaign_updated event");
      assert.equal(srv.record.getState().runs[run.runId]?.campaignRevision, 1);
    } finally {
      await srv.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
