import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CORE_ACTIONS, type DoorAuth } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createGitCredentialStore } from "../src/git/index.ts";
import {
  CONTROL_TABLES,
  createControlDoor,
  createControlRecord,
  createControlServer,
  createSecretsStore,
  migrateControlDb,
  pruneOldLaunchedDrafts,
  saveCampaignDraft,
} from "../src/index.ts";
import {
  createThermyDoorBridge,
  THERMY_AGENT_PRINCIPAL_ID,
} from "../src/plugins/thermy/src/door-bridge.ts";
import { resolveThermyOwnerPrincipal } from "../src/plugins/thermy/src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const VALID_YAML = `name: microgpt-cpu
mode: hill_climb
device: cpu
run: ./bench.sh
`;

function makeAuth(
  principalId: string,
  profile: "owner" | "operator" | "viewer" | "autonomous_delegate",
  opts?: {
    grantId?: string;
    principalKind?: "owner_session" | "operator_token" | "delegated_agent";
    nowMs?: number;
    callerKind?: "run_worker" | "run_advisor";
  },
): DoorAuth {
  const grant = createGrantFromProfile({
    id: opts?.grantId ?? `g-${principalId}`,
    label: principalId,
    profile,
    principalKind:
      opts?.principalKind ?? (profile === "owner" ? "owner_session" : "operator_token"),
    grantedBy: "owner",
  });
  return {
    principalId,
    grant,
    nowMs: opts?.nowMs ?? Date.parse("2026-12-27T19:00:00Z"),
    ...(opts?.callerKind ? { callerKind: opts.callerKind } : {}),
  };
}

test("migration 018_campaign_drafts is idempotent and registers CONTROL_TABLES (32) + both indexes", async () => {
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    await migrateControlDb(sql);

    assert.equal(CONTROL_TABLES.length, 32);
    assert.equal(CONTROL_TABLES.includes("thermite_campaign_drafts"), true);

    const idxs = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'thermite_campaign_drafts'
    `;
    const names = new Set(idxs.map((r) => r.indexname));
    assert.ok(names.has("idx_campaign_drafts_owner_updated"));
    assert.ok(names.has("idx_campaign_drafts_guided_scope"));
  } finally {
    await sql.end();
  }
});

test("campaign drafts: CRUD, principal scoping, 50-draft & 256 KiB caps, secret rejection, optimistic concurrency, 2A launch & 403 internal isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-drafts-"));
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({
      sql,
      now: () => Date.parse("2026-12-27T19:00:00Z"),
    });
    const secrets = await createSecretsStore(sql, join(dir, "secret.key"));
    const gitCredentialStore = createGitCredentialStore(sql, secrets);
    const door = createControlDoor({
      record,
      sql,
      natsUrl: "nats://127.0.0.1:4222",
      gitCredentialStore,
    });

    // Enroll a minimal CPU machine so campaigns.create / runs.start compute checks pass cleanly
    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m-cpu-1",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Test CPU (16 cores)",
          cpuCores: 16,
          memoryBytes: 32 * 1024 * 1024 * 1024,
        },
      ],
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-cpu-1",
      passed: true,
      proofDigest: "sha256:test",
    });

    const t0 = Date.parse("2026-12-27T19:00:00Z");
    const ownerSessionA = makeAuth("owner:alice", "owner", {
      grantId: "session:sess_a",
      principalKind: "owner_session",
      nowMs: t0,
    });
    const ownerSessionB = makeAuth("owner:alice", "owner", {
      grantId: "session:sess_b",
      principalKind: "owner_session",
      nowMs: t0 + 1_000,
    });
    const loopbackOwner = makeAuth("owner:loopback", "owner", {
      grantId: "loopback-dev",
      principalKind: "owner_session",
      nowMs: t0 + 2_000,
    });
    const opTokenA = makeAuth("token:op_a", "operator", {
      grantId: "op_a",
      principalKind: "operator_token",
      nowMs: t0 + 3_000,
    });
    const opTokenB = makeAuth("token:op_b", "operator", {
      grantId: "op_b",
      principalKind: "operator_token",
      nowMs: t0 + 4_000,
    });
    const viewerTokenA = makeAuth("token:op_a", "viewer", {
      grantId: "viewer_a",
      principalKind: "operator_token",
      nowMs: t0 + 5_000,
    });

    // 1. Save a draft via interactive owner session A with valid gitCredentialId reference
    const gitCred = await gitCredentialStore.create({
      name: "Bench Repo PAT",
      kind: "https_pat",
      forge: "github",
      host: "github.com",
      token: "pat_secret_never_stored_in_drafts",
    });

    const saved1 = await door.execute(
      "campaigns.drafts_save",
      {
        name: "microgpt-cpu",
        mode: "hill_climb",
        entry: "guided",
        repoUrl: "https://github.com/thermite-examples/microgpt-c23-seed",
        gitCredentialId: gitCred.id,
        yaml: VALID_YAML,
        structuredState: {
          device: "cpu",
          rawYamlMode: false,
          step: "guided",
        },
        guidedSessionId: "sess_guided_01",
        guidedScopeId: "campaign_setup:microgpt-cpu",
        lastDryRun: { valid: true, mode: "hill_climb", warnings: [] },
        summaryNote: "Pinned 4P Worker + 2P Judge",
      },
      ownerSessionA,
    );
    assert.ok(saved1.draft.draftId.startsWith("draft_"));
    assert.equal(saved1.draft.name, "microgpt-cpu");
    assert.equal(saved1.draft.status, "draft");
    assert.equal(saved1.draft.device, "cpu");
    assert.equal(saved1.draft.dryRunValid, true);
    assert.equal(saved1.draft.gitCredentialId, gitCred.id);
    assert.equal(saved1.draft.guidedSessionId, "sess_guided_01");
    assert.equal(saved1.draft.guidedScopeId, "campaign_setup:microgpt-cpu");

    // 2. Owner session B and loopback-dev share the same "owner" principal drafts
    const listedByB = await door.execute("campaigns.drafts_list", {}, ownerSessionB);
    assert.equal(listedByB.drafts.length, 1);
    assert.equal(listedByB.drafts[0]?.draftId, saved1.draft.draftId);
    const fetchedByLoopback = await door.execute(
      "campaigns.drafts_get",
      { draftId: saved1.draft.draftId },
      loopbackOwner,
    );
    assert.equal(fetchedByLoopback.draft.yaml, VALID_YAML);

    // 3. Principal scoping: API tokens cannot see, fetch, overwrite, or delete owner's drafts
    const opAList = await door.execute("campaigns.drafts_list", {}, opTokenA);
    assert.equal(opAList.drafts.length, 0);
    await assert.rejects(
      () => door.execute("campaigns.drafts_get", { draftId: saved1.draft.draftId }, opTokenA),
      (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            draftId: saved1.draft.draftId,
            name: "hijack",
            mode: "hill_climb",
            entry: "manual",
            yaml: VALID_YAML,
          },
          opTokenA,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => door.execute("campaigns.drafts_delete", { draftId: saved1.draft.draftId }, opTokenA),
      (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
    );

    // Operator A can create its own draft; Operator B cannot see it; Viewer with same principal can read but not write/delete
    const opADraft = await door.execute(
      "campaigns.drafts_save",
      { name: "op-a-draft", mode: "goal", entry: "manual", yaml: "name: op-a\nmode: goal\n" },
      opTokenA,
    );
    assert.equal((await door.execute("campaigns.drafts_list", {}, opTokenB)).drafts.length, 0);
    const viewerList = await door.execute("campaigns.drafts_list", {}, viewerTokenA);
    assert.equal(viewerList.drafts.length, 1);
    assert.equal(viewerList.drafts[0]?.draftId, opADraft.draft.draftId);
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          { name: "nope", mode: "goal", entry: "manual", yaml: "" },
          viewerTokenA,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        door.execute("campaigns.drafts_delete", { draftId: opADraft.draft.draftId }, viewerTokenA),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // 4. Optimistic concurrency (expectedUpdatedAt): matching succeeds, stale returns 409 CONFLICT
    const updated1 = await door.execute(
      "campaigns.drafts_save",
      {
        draftId: saved1.draft.draftId,
        name: "microgpt-cpu-v2",
        mode: "hill_climb",
        entry: "guided",
        yaml: `${VALID_YAML}# v2\n`,
        expectedUpdatedAt: saved1.draft.updatedAt,
      },
      ownerSessionB,
    );
    assert.equal(updated1.draft.name, "microgpt-cpu-v2");
    assert.notEqual(updated1.draft.updatedAt, saved1.draft.updatedAt);
    // Preserved omitted optional fields on update
    assert.equal(updated1.draft.guidedSessionId, "sess_guided_01");
    assert.equal(updated1.draft.gitCredentialId, gitCred.id);

    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            draftId: saved1.draft.draftId,
            name: "stale-overwrite",
            mode: "hill_climb",
            entry: "guided",
            yaml: VALID_YAML,
            expectedUpdatedAt: saved1.draft.updatedAt,
          },
          loopbackOwner,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "CONFLICT" && err.status === 409,
    );

    // 5. Embedded URL credentials and secret keys rejected cleanly
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            name: "bad-url",
            mode: "hill_climb",
            entry: "manual",
            repoUrl: "https://alice:supersecret@github.com/org/repo.git",
            yaml: VALID_YAML,
          },
          ownerSessionA,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            name: "bad-yaml-url",
            mode: "hill_climb",
            entry: "manual",
            yaml: "name: bad\nmode: hill_climb\nrepo: https://token:ghp_123@github.com/org/repo.git\n",
          },
          ownerSessionA,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            name: "bad-secret-state",
            mode: "hill_climb",
            entry: "manual",
            yaml: VALID_YAML,
            structuredState: { apiKey: "sk-live-secret" },
          },
          ownerSessionA,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // 6. 256 KiB YAML limit enforced (exact 256 KiB allowed, 256 KiB + 1 byte rejected)
    const exactMaxYaml = "a".repeat(256 * 1024);
    const maxSaved = await door.execute(
      "campaigns.drafts_save",
      { name: "max-yaml", mode: "hill_climb", entry: "manual", yaml: exactMaxYaml },
      opTokenB,
    );
    assert.equal(maxSaved.draft.yaml.length, 256 * 1024);
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          { name: "too-big", mode: "hill_climb", entry: "manual", yaml: `${exactMaxYaml}x` },
          opTokenB,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await door.execute("campaigns.drafts_delete", { draftId: maxSaved.draft.draftId }, opTokenB);

    // 7. <= 50 active drafts per principal cap (updating existing at 50 still works, 51st rejected)
    const createdIds: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const d = await door.execute(
        "campaigns.drafts_save",
        { name: `cap-${i}`, mode: "hill_climb", entry: "manual", yaml: VALID_YAML },
        makeAuth("token:op_b", "operator", {
          grantId: "op_b",
          principalKind: "operator_token",
          nowMs: t0 + 10_000 + i * 10,
        }),
      );
      createdIds.push(d.draft.draftId);
    }
    // Updating existing draft while at cap 50 succeeds
    const updatedAtCap = await door.execute(
      "campaigns.drafts_save",
      {
        draftId: createdIds[0],
        name: "cap-0-updated",
        mode: "hill_climb",
        entry: "manual",
        yaml: VALID_YAML,
      },
      opTokenB,
    );
    assert.equal(updatedAtCap.draft.name, "cap-0-updated");

    // 51st active draft rejected
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          { name: "cap-51", mode: "hill_climb", entry: "manual", yaml: VALID_YAML },
          opTokenB,
        ),
      (err: unknown) =>
        isThermiteError(err) && err.code === "VALIDATION_ERROR" && /50 active/i.test(err.message),
    );
    // Deleting one frees a slot
    const delRes = await door.execute(
      "campaigns.drafts_delete",
      { draftId: createdIds[49] as string },
      opTokenB,
    );
    assert.deepEqual(delRes, { deleted: true, draftId: createdIds[49] });
    const afterDelete = await door.execute(
      "campaigns.drafts_save",
      { name: "cap-50-again", mode: "hill_climb", entry: "manual", yaml: VALID_YAML },
      opTokenB,
    );
    assert.equal(afterDelete.draft.name, "cap-50-again");

    // 8. Gate 5 2A: campaigns.create with draftId marks draft launched & hides from default list;
    //    subsequent runs.start populates launchedRunId automatically; back-button get returns launched state!
    // First confirm passing another principal's draftId does NOT touch it
    await door.execute(
      "campaigns.create",
      { name: "cross-principal-create", yaml: VALID_YAML, draftId: opADraft.draft.draftId },
      ownerSessionA,
    );
    const opAStillDraft = await door.execute(
      "campaigns.drafts_get",
      { draftId: opADraft.draft.draftId },
      opTokenA,
    );
    assert.equal(opAStillDraft.draft.status, "draft");

    // Now launch owner's draft via campaigns.create -> runs.start
    const cmp = await door.execute(
      "campaigns.create",
      {
        name: "microgpt-cpu-v2",
        yaml: VALID_YAML,
        draftId: saved1.draft.draftId,
      },
      ownerSessionA,
    );

    // Hidden from default list, visible with includeLaunched: true
    assert.equal((await door.execute("campaigns.drafts_list", {}, ownerSessionA)).drafts.length, 0);
    const withLaunched = await door.execute(
      "campaigns.drafts_list",
      { includeLaunched: true },
      ownerSessionA,
    );
    assert.equal(withLaunched.drafts.length, 1);
    assert.equal(withLaunched.drafts[0]?.status, "launched");

    // Back-button get returns status = "launched"
    const beforeRun = await door.execute(
      "campaigns.drafts_get",
      { draftId: saved1.draft.draftId },
      ownerSessionA,
    );
    assert.equal(beforeRun.draft.status, "launched");

    // Starting the run stamps launchedRunId automatically even without repeating draftId
    const started = await door.execute("runs.start", { campaignId: cmp.campaignId }, ownerSessionA);
    const afterRun = await door.execute(
      "campaigns.drafts_get",
      { draftId: saved1.draft.draftId },
      ownerSessionA,
    );
    assert.equal(afterRun.draft.status, "launched");
    assert.equal(afterRun.draft.launchedRunId, started.runId);

    // Saving over an already-launched draft returns 409 CONFLICT
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            draftId: saved1.draft.draftId,
            name: "edit-launched",
            mode: "hill_climb",
            entry: "guided",
            yaml: VALID_YAML,
          },
          ownerSessionA,
        ),
      (err: unknown) => isThermiteError(err) && err.code === "CONFLICT" && err.status === 409,
    );

    // Deleting Git credential sets git_credential_id to NULL cleanly (FK ON DELETE SET NULL)
    await gitCredentialStore.remove(gitCred.id);
    const afterCredDelete = await door.execute(
      "campaigns.drafts_get",
      { draftId: saved1.draft.draftId },
      ownerSessionA,
    );
    assert.equal(afterCredDelete.draft.gitCredentialId, null);

    // pruneOldLaunchedDrafts removes launched drafts older than 30 days, keeps active drafts
    const pruned = await pruneOldLaunchedDrafts(sql, t0 + 31 * 86_400_000, 30);
    assert.equal(pruned, 1);
    assert.equal(
      (await door.execute("campaigns.drafts_list", { includeLaunched: true }, ownerSessionA)).drafts
        .length,
      0,
    );
    assert.equal((await door.execute("campaigns.drafts_list", {}, opTokenA)).drafts.length, 1);

    // 9. Verify thermite_audit rows emitted on campaigns.drafts_save and campaigns.drafts_delete
    const auditRows = await sql<{ action: string; ok: boolean }>`
      SELECT action, ok FROM thermite_audit
      WHERE action IN ('campaigns.drafts_save', 'campaigns.drafts_delete')
    `;
    assert.ok(auditRows.some((r) => r.action === "campaigns.drafts_save" && r.ok === true));
    assert.ok(auditRows.some((r) => r.action === "campaigns.drafts_delete" && r.ok === true));

    // 10. Structural 403 FORBIDDEN for run_worker & run_advisor across all 4 draft actions
    for (const callerKind of ["run_worker", "run_advisor"] as const) {
      const internalAuth = makeAuth(`internal:${callerKind}`, "owner", { callerKind });
      await assert.rejects(
        () => door.execute("campaigns.drafts_list", {}, internalAuth),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403,
      );
      await assert.rejects(
        () =>
          door.execute("campaigns.drafts_get", { draftId: opADraft.draft.draftId }, internalAuth),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403,
      );
      await assert.rejects(
        () =>
          door.execute(
            "campaigns.drafts_save",
            { name: "blocked", mode: "hill_climb", entry: "manual", yaml: VALID_YAML },
            internalAuth,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403,
      );
      await assert.rejects(
        () =>
          door.execute(
            "campaigns.drafts_delete",
            { draftId: opADraft.draft.draftId },
            internalAuth,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403,
      );
    }
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("campaign drafts: REST + ThermiteClient end-to-end round-trip with session cookie & Bearer token isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-drafts-http-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const ctl = await createControlServer({
    sql,
    bus,
    port: 0,
    secretKeyPath: join(dir, "secret.key"),
    natsUrl: "nats://127.0.0.1:4222",
    noAuthLoopback: false,
  });

  try {
    assert.equal(CORE_ACTIONS.length, 97);
    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    assert.equal(bootRes.status, 201);
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });
    const opTok = await ownerClient.call("tokens.create", {
      label: "ops-client",
      principalKind: "operator_token",
      profile: "operator",
    });
    const opClient = createThermiteClient({ baseUrl: ctl.url, token: opTok.token });

    const created = await ownerClient.call("campaigns.drafts_save", {
      name: "http-roundtrip",
      mode: "hill_climb",
      entry: "guided",
      yaml: VALID_YAML,
    });
    assert.equal(created.draft.name, "http-roundtrip");

    const ownerList = await ownerClient.call("campaigns.drafts_list", { limit: 10 });
    assert.equal(ownerList.drafts.length, 1);

    // Operator Bearer token has separate principal scope
    const opList = await opClient.call("campaigns.drafts_list", {});
    assert.equal(opList.drafts.length, 0);

    const got = await ownerClient.call("campaigns.drafts_get", { draftId: created.draft.draftId });
    assert.equal(got.draft.yaml, VALID_YAML);

    const deleted = await ownerClient.call("campaigns.drafts_delete", {
      draftId: created.draft.draftId,
    });
    assert.deepEqual(deleted, { deleted: true, draftId: created.draft.draftId });
    assert.equal((await ownerClient.call("campaigns.drafts_list", {})).drafts.length, 0);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("campaign drafts: partial update preserves yaml/mode/entry, depth > 10 fails closed, and ON CONFLICT WHERE guards ownership & launched races", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-drafts-reg-"));
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({
      sql,
      now: () => Date.parse("2026-12-27T19:00:00Z"),
    });
    const secrets = await createSecretsStore(sql, join(dir, "secret.key"));
    const gitCredentialStore = createGitCredentialStore(sql, secrets);
    const door = createControlDoor({
      record,
      sql,
      natsUrl: "nats://127.0.0.1:4222",
      gitCredentialStore,
    });
    const t0 = Date.parse("2026-12-27T19:00:00Z");
    const ownerAuth = makeAuth("owner:alice", "owner", {
      grantId: "session:sess_partial",
      principalKind: "owner_session",
      nowMs: t0,
    });

    // 1. Partial update omitting yaml, mode, entry preserves original values
    const created = await door.execute(
      "campaigns.drafts_save",
      {
        name: "goal-guided-draft",
        mode: "goal",
        entry: "guided",
        yaml: "name: goal-guided-draft\nmode: goal\ndevice: cpu\n",
        summaryNote: "initial note",
      },
      ownerAuth,
    );
    const partial = await door.execute(
      "campaigns.drafts_save",
      {
        draftId: created.draft.draftId,
        name: "goal-guided-renamed",
        summaryNote: "updated note",
      },
      ownerAuth,
    );
    assert.equal(partial.draft.name, "goal-guided-renamed");
    assert.equal(partial.draft.summaryNote, "updated note");
    assert.equal(partial.draft.mode, "goal");
    assert.equal(partial.draft.entry, "guided");
    assert.equal(partial.draft.yaml, "name: goal-guided-draft\nmode: goal\ndevice: cpu\n");

    // 2. Nesting depth > 10 in structuredState or lastDryRun throws VALIDATION_ERROR (cannot bypass secret scan)
    let deep: Record<string, unknown> = { apiKey: "sk-deep-secret" };
    for (let i = 0; i < 12; i += 1) {
      deep = { nested: deep };
    }
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            name: "too-deep-state",
            structuredState: deep,
          },
          ownerAuth,
        ),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /nesting depth/i.test(err.message),
    );
    await assert.rejects(
      () =>
        door.execute(
          "campaigns.drafts_save",
          {
            name: "too-deep-dry-run",
            lastDryRun: deep,
          },
          ownerAuth,
        ),
      (err: unknown) =>
        isThermiteError(err) &&
        err.code === "VALIDATION_ERROR" &&
        /nesting depth/i.test(err.message),
    );

    // 3. SQL-level ON CONFLICT ... WHERE owner_principal_id = EXCLUDED.owner_principal_id AND status = 'draft' race guard
    const wrapRaceSql = (onBeforeUpsert: (inner: PluginSql) => Promise<void>): PluginSql => {
      let injected = false;
      return Object.assign(
        ((strings: TemplateStringsArray, ...values: unknown[]) =>
          sql(strings, ...values)) as PluginSql,
        {
          unsafe: async <T extends Record<string, unknown>>(
            query: string,
            params?: readonly unknown[],
          ): Promise<T[]> => {
            if (!injected && query.includes("INSERT INTO thermite_campaign_drafts")) {
              injected = true;
              await onBeforeUpsert(sql);
            }
            if (!sql.unsafe) throw new Error("missing unsafe");
            return sql.unsafe<T>(query, params);
          },
        },
      );
    };

    // 3a. Concurrent insert by another principal on the same draftId -> FORBIDDEN, other principal's row untouched
    const raceOtherId = "draft_raceother0001";
    const raceSqlOther = wrapRaceSql(async (inner) => {
      if (!inner.unsafe) throw new Error("missing unsafe");
      await inner.unsafe(
        `INSERT INTO thermite_campaign_drafts (
           draft_id, owner_principal_id, name, mode, entry, yaml, structured_state, status, created_at, updated_at
         ) VALUES ($1, 'token:victim', 'victim-draft', 'hill_climb', 'manual', 'name: victim', '{}'::jsonb, 'draft', NOW(), NOW())`,
        [raceOtherId],
      );
    });
    await assert.rejects(
      () =>
        saveCampaignDraft(raceSqlOther, {
          ownerPrincipalId: "token:attacker",
          input: { draftId: raceOtherId, name: "attacker-overwrite", yaml: "name: pwned" },
          nowMs: t0 + 1_000,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN" && err.status === 403,
    );
    const victimRows = await sql<{ owner_principal_id: string; name: string }>`
      SELECT owner_principal_id, name FROM thermite_campaign_drafts WHERE draft_id = ${raceOtherId}
    `;
    assert.equal(victimRows[0]?.owner_principal_id, "token:victim");
    assert.equal(victimRows[0]?.name, "victim-draft");

    // 3b. Concurrent launch on the same draftId -> CONFLICT, launched row untouched
    const raceLaunchedId = "draft_racelaunch001";
    const raceSqlLaunched = wrapRaceSql(async (inner) => {
      if (!inner.unsafe) throw new Error("missing unsafe");
      await inner.unsafe(
        `INSERT INTO thermite_campaign_drafts (
           draft_id, owner_principal_id, name, mode, entry, yaml, structured_state, status, created_at, updated_at
         ) VALUES ($1, 'owner', 'already-launched', 'goal', 'manual', 'name: launched', '{}'::jsonb, 'launched', NOW(), NOW())`,
        [raceLaunchedId],
      );
    });
    await assert.rejects(
      () =>
        saveCampaignDraft(raceSqlLaunched, {
          ownerPrincipalId: "owner",
          input: { draftId: raceLaunchedId, name: "stale-save", yaml: "name: stale" },
          nowMs: t0 + 2_000,
        }),
      (err: unknown) => isThermiteError(err) && err.code === "CONFLICT" && err.status === 409,
    );
    const launchedRows = await sql<{ status: string; name: string }>`
      SELECT status, name FROM thermite_campaign_drafts WHERE draft_id = ${raceLaunchedId}
    `;
    assert.equal(launchedRows[0]?.status, "launched");
    assert.equal(launchedRows[0]?.name, "already-launched");
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Thermy DoorBridge delegates draft ownership to caller ownerPrincipalId while preserving agent:thermy audit & isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-drafts-thermy-"));
  const sql = await createTestPgSql();
  const t0 = 1_772_200_000_000;
  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql, now: () => t0 });
    const bus = createTestBus();
    const secrets = await createSecretsStore(sql, join(dir, "secret.key"));
    const gitCredentialStore = createGitCredentialStore(sql, secrets);
    const door = createControlDoor({
      record,
      bus,
      sql,
      natsUrl: "nats://127.0.0.1:4222",
      gitCredentialStore,
      now: () => t0,
    });

    const ownerAuth = makeAuth("owner:alice", "owner", {
      grantId: "session:owner-browser-1",
      nowMs: t0,
    });
    const ownerGrant = ownerAuth.grant!;

    const bobAuth = makeAuth("token:tok_bob", "operator", {
      grantId: "token:tok_bob",
      principalKind: "operator_token",
      nowMs: t0,
    });
    const bobGrant = bobAuth.grant!;

    const dispatchedCmds: Array<Record<string, unknown>> = [];
    const bridge = createThermyDoorBridge({
      door,
      now: () => t0,
      dispatchUiCommandEvent: (ownerId, clientId, commandId, command) => {
        dispatchedCmds.push(command as Record<string, unknown>);
        queueMicrotask(() => {
          bridge.resolveUiCommandResult(ownerId, { commandId, clientId, ok: true });
        });
        return true;
      },
    });

    // 1. Owner asks Thermy to save a Goal draft -> stored under owner_principal_id='owner'
    const ownerCallCtx = { sessionId: "sess_owner_1", messageId: "msg_owner_1", botId: "bot_1" };
    bridge.bindTurnGrant(ownerCallCtx, ownerGrant, "owner");
    bridge.bindTurnClient(ownerCallCtx, "owner", "tab_owner_1");

    const thermySaved = (await bridge.executeAction(
      "campaigns.drafts_save",
      {
        name: "ftlzig-repo-bootstrap",
        mode: "goal",
        entry: "guided",
        yaml: "name: ftlzig-repo-bootstrap\nmode: goal\ndevice: cpu\ngoals:\n  - name: smoke\n    run: echo ok\n",
      },
      ownerCallCtx,
    )) as { draft: { draftId: string; name: string; mode: string } };
    assert.ok(thermySaved.draft.draftId.startsWith("draft_"));

    // Owner browser session immediately lists and opens Thermy's saved draft (no 404 "Draft unavailable")
    const ownerList = await door.execute("campaigns.drafts_list", {}, ownerAuth);
    assert.equal(ownerList.drafts.length, 1);
    assert.equal(ownerList.drafts[0]?.draftId, thermySaved.draft.draftId);
    const ownerLoaded = await door.execute(
      "campaigns.drafts_get",
      { draftId: thermySaved.draft.draftId },
      ownerAuth,
    );
    assert.equal(ownerLoaded.draft.name, "ftlzig-repo-bootstrap");
    assert.equal(ownerLoaded.draft.mode, "goal");

    // Audit trail still attributes the write to agent:thermy
    const auditRows = await sql<{ principal_id: string; action: string }>`
      SELECT principal_id, action FROM thermite_audit WHERE action = 'campaigns.drafts_save'
    `;
    assert.ok(
      auditRows.some((r) => r.principal_id === THERMY_AGENT_PRINCIPAL_ID),
      "audit log must still attribute Thermy draft save to agent:thermy",
    );

    // 2. Non-owner bearer token calling Thermy stays isolated under token:tok_bob
    const bobCallCtx = { sessionId: "sess_bob_1", messageId: "msg_bob_1", botId: "bot_bob" };
    bridge.bindTurnGrant(bobCallCtx, bobGrant, "token:tok_bob");
    const bobSaved = (await bridge.executeAction(
      "campaigns.drafts_save",
      { name: "bob-private-draft", mode: "hill_climb", entry: "guided", yaml: VALID_YAML },
      bobCallCtx,
    )) as { draft: { draftId: string } };

    // Bob sees his own Thermy draft, NOT the owner's; owner does NOT see Bob's draft
    const bobList = await door.execute("campaigns.drafts_list", {}, bobAuth);
    assert.deepEqual(
      bobList.drafts.map((d) => d.draftId),
      [bobSaved.draft.draftId],
    );
    const ownerListAfterBob = await door.execute("campaigns.drafts_list", {}, ownerAuth);
    assert.deepEqual(
      ownerListAfterBob.drafts.map((d) => d.draftId),
      [thermySaved.draft.draftId],
    );

    // 3. open_campaign_setup forwards draftId directly so Thermy can open a saved draft cleanly
    const navRes = await bridge.openCampaignSetup(ownerCallCtx, {
      path: "guided",
      draftId: thermySaved.draft.draftId,
    });
    assert.equal(navRes.ok, true);
    assert.equal(dispatchedCmds[0]?.kind, "campaign_setup.open");
    assert.equal(dispatchedCmds[0]?.draftId, thermySaved.draft.draftId);

    // 4. Scoped wildcard (*) Bearer token NEVER collapses to "owner" in resolveThermyOwnerPrincipal
    //    and non-owner-session Bearer tokens NEVER delegate drafts to "owner" (matching direct REST).
    const scopedWildcardGrant = {
      ...createGrantFromProfile({
        id: "tok_scoped_star",
        label: "Scoped Wildcard",
        profile: "owner",
        principalKind: "operator_token",
        grantedBy: "owner",
      }),
      scope: { campaignIds: ["cmp_only_one"] },
    };
    assert.equal(
      resolveThermyOwnerPrincipal("token:tok_scoped_star", scopedWildcardGrant),
      "token:tok_scoped_star",
      "scoped wildcard token must remain isolated under its own principal",
    );

    const unscopedWildcardAuth: DoorAuth = {
      principalId: "token:tok_unscoped_star",
      grant: createGrantFromProfile({
        id: "tok_unscoped_star",
        label: "Unscoped CLI Wildcard",
        profile: "owner",
        principalKind: "operator_token",
        grantedBy: "owner",
      }),
      nowMs: t0,
    };
    assert.equal(
      resolveThermyOwnerPrincipal("token:tok_unscoped_star", unscopedWildcardAuth.grant),
      "owner",
      "unscoped wildcard token shares owner Thermy profile",
    );
    const cliCallCtx = { sessionId: "sess_cli_1", messageId: "msg_cli_1", botId: "bot_cli" };
    // Even if the Thermy profile bound "owner", DoorBridge delegates Bearer token drafts to token:<grantId>.
    bridge.bindTurnGrant(cliCallCtx, unscopedWildcardAuth.grant!, "owner");
    const cliSaved = (await bridge.executeAction(
      "campaigns.drafts_save",
      { name: "cli-token-draft", mode: "hill_climb", entry: "guided", yaml: VALID_YAML },
      cliCallCtx,
    )) as { draft: { draftId: string } };
    const cliDirectList = await door.execute("campaigns.drafts_list", {}, unscopedWildcardAuth);
    assert.deepEqual(
      cliDirectList.drafts.map((d) => d.draftId),
      [cliSaved.draft.draftId],
      "unscoped wildcard Bearer token sees its Thermy-saved draft via direct REST",
    );
    const ownerListAfterCli = await door.execute("campaigns.drafts_list", {}, ownerAuth);
    assert.deepEqual(
      ownerListAfterCli.drafts.map((d) => d.draftId),
      [thermySaved.draft.draftId],
      "owner browser session drafts stay isolated from Bearer token drafts",
    );
  } finally {
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
