import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createControlServer } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const SAMPLE_YAML = (name: string) =>
  [
    `name: ${name}`,
    "mode: goal",
    `repo: https://example.test/${name}.git`,
    "device: cpu",
    "editable_paths: [src/**]",
    'goals: [{ id: g1, run: "true" }]',
    "git: { onChampion: none }",
  ].join("\n");

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

async function setupAuthServer() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-kb-sec-"));
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const srv = await createControlServer({
    sql,
    bus,
    dataDir,
    port: 0,
    noAuthLoopback: false,
    gitPreflightCache: createMockGitPreflightCache(),
  });
  const boot = await postJson(`${srv.url}/v1/auth/bootstrap`, {
    username: "owner",
    password: "super-strong-password-p1",
  });
  assert.equal(boot.status, 201);
  const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const ownerClient = createThermiteClient({
    baseUrl: srv.url,
    headers: { cookie: ownerCookie },
  });
  return {
    dataDir,
    sql,
    bus,
    srv,
    ownerCookie,
    ownerClient,
    async cleanup() {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

describe("goal-audit-20261206 P1 (REQ-096 KB Door Auth, PolicyScope.collectionIds, Private Vault, Virtual Attempt Log & REST-vs-MCP maxBodyBytes)", () => {
  test("1. Private vault default-deny for unscoped external tokens + PolicyScope.collectionIds (thermy-ops) scoping + internal caller 403", async () => {
    const env = await setupAuthServer();
    try {
      // Interactive owner_session creates a private vault + a shared handbook
      const privCol = await env.ownerClient.call("kb.collection_create", {
        name: "thermy-memory",
        kind: "private",
        description: "Personal assistant private memory vault",
      });
      assert.equal(privCol.kind, "private");
      const sharedCol = await env.ownerClient.call("kb.collection_create", {
        name: "shared-handbook",
        kind: "shared",
        description: "Shared engineering notes",
      });

      const privItem = await env.ownerClient.call("kb.item_write", {
        collectionId: privCol.collectionId,
        path: "notes/secret-preferences.md",
        title: "Owner Preferences",
        kind: "note",
        content: "Private vault marker: obsidian-phoenix-91",
      });
      const sharedItem = await env.ownerClient.call("kb.item_write", {
        collectionId: sharedCol.collectionId,
        path: "guides/tuning.md",
        title: "Tuning Guide",
        kind: "lesson",
        content: "Shared handbook marker: cobalt-kernel-77",
      });

      // Mint unscoped autonomous_delegate (has kb:read, kb:write, runs:*, settings:*) and bearer owner token
      const delTok = await env.ownerClient.call("tokens.create", {
        label: "unscoped-delegate",
        principalKind: "delegated_agent",
        profile: "autonomous_delegate",
      });
      const delClient = createThermiteClient({ baseUrl: env.srv.url, token: delTok.token });

      const bearerOwnerTok = await env.ownerClient.call("tokens.create", {
        label: "unscoped-owner-bearer",
        principalKind: "operator_token",
        profile: "owner",
      });
      const bearerOwnerClient = createThermiteClient({
        baseUrl: env.srv.url,
        token: bearerOwnerTok.token,
      });

      // Default-deny: BOTH unscoped autonomous_delegate AND unscoped bearer owner token CANNOT see or access private vault!
      for (const ext of [delClient, bearerOwnerClient]) {
        const listed = await ext.call("kb.collections_list", {});
        assert.equal(
          listed.collections.some((c) => c.collectionId === privCol.collectionId),
          false,
          "private vault must be omitted from kb.collections_list for unscoped external tokens",
        );
        const srch = await ext.call("kb.search", { query: "obsidian-phoenix-91" });
        assert.equal(srch.hits.length, 0, "private vault must yield 0 search hits");

        await assert.rejects(
          () => ext.call("kb.tree", { collectionId: privCol.collectionId }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () => ext.call("kb.item_get", { itemId: privItem.itemId }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            ext.call("kb.item_write", {
              collectionId: privCol.collectionId,
              title: "sneak",
              kind: "note",
              content: "nope",
            }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            ext.call("kb.item_update", {
              itemId: privItem.itemId,
              content: "tamper",
            }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () => ext.call("kb.item_delete", { itemId: privItem.itemId }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            ext.call("kb.item_upload", {
              collectionId: privCol.collectionId,
              filename: "x.txt",
              contentBase64: Buffer.from("nope").toString("base64"),
            }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            ext.call("kb.collection_update", {
              collectionId: privCol.collectionId,
              description: "tamper",
            }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      // Now mint a scoped thermy-ops token explicitly granted PolicyScope.collectionIds: [privCol.collectionId]
      const thermyTok = await env.ownerClient.call("tokens.create", {
        label: "thermy-ops",
        principalKind: "delegated_agent",
        capabilities: ["kb:read", "kb:write"],
        scope: { collectionIds: [privCol.collectionId] },
      });
      const tokensList = await env.ownerClient.call("tokens.list", {});
      const listedThermy = tokensList.grants.find((g) => g.id === thermyTok.grant.id);
      assert.deepEqual(listedThermy?.scope?.collectionIds, [privCol.collectionId]);

      const thermyClient = createThermiteClient({ baseUrl: env.srv.url, token: thermyTok.token });

      // thermy-ops CAN list/tree/read/search/write/update/upload/delete strictly inside thermy-memory!
      const tCols = await thermyClient.call("kb.collections_list", {});
      assert.deepEqual(
        tCols.collections.map((c) => c.collectionId),
        [privCol.collectionId],
      );
      const tTree = await thermyClient.call("kb.tree", { collectionId: privCol.collectionId });
      assert.ok(tTree.entries.length >= 1);
      const tRead = await thermyClient.call("kb.item_get", { itemId: privItem.itemId });
      assert.ok(tRead.item.content.includes("obsidian-phoenix-91"));
      const tSearch = await thermyClient.call("kb.search", { query: "obsidian-phoenix-91" });
      assert.equal(tSearch.hits.length, 1);
      const tWrote = await thermyClient.call("kb.item_write", {
        collectionId: privCol.collectionId,
        path: "notes/session-log.md",
        title: "Session Log",
        kind: "note",
        content: "Remembered context",
      });
      await thermyClient.call("kb.item_update", {
        itemId: tWrote.itemId,
        content: "Remembered context v2",
      });
      await thermyClient.call("kb.item_delete", { itemId: tWrote.itemId });

      // thermy-ops CANNOT access shared collection, CANNOT create new collections, CANNOT call runs.list!
      await assert.rejects(
        () => thermyClient.call("kb.item_get", { itemId: sharedItem.itemId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          thermyClient.call("kb.collection_create", {
            name: "escape",
            kind: "shared",
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => thermyClient.call("runs.list", {}),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Internal run_worker & run_advisor callers are unconditionally 403 across KB REST endpoints (even with owner cookie!)
      for (const internalRole of ["run_worker", "run_advisor"] as const) {
        const colsRes = await fetch(`${env.srv.url}/v1/kb/collections`, {
          headers: { cookie: env.ownerCookie, "x-thermite-internal-role": internalRole },
        });
        assert.equal(colsRes.status, 403, `${internalRole} must be 403 on kb.collections_list`);
        const itemRes = await fetch(`${env.srv.url}/v1/kb/items/${sharedItem.itemId}`, {
          headers: { cookie: env.ownerCookie, "x-thermite-internal-role": internalRole },
        });
        assert.equal(itemRes.status, 403, `${internalRole} must be 403 on kb.item_get`);
        const mcpRes = await postJson(
          `${env.srv.url}/mcp`,
          { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
          { cookie: env.ownerCookie, "x-thermite-internal-role": internalRole },
        );
        assert.equal(mcpRes.status, 403, `${internalRole} must be 403 on POST /mcp`);
      }
    } finally {
      await env.cleanup();
    }
  });

  test("2. Interactive owner_session required + thermite_audit for creating private collections & toggling autoGrantNewCampaigns (strictly shared-only)", async () => {
    const env = await setupAuthServer();
    try {
      const delTok = await env.ownerClient.call("tokens.create", {
        label: "del-autograph",
        principalKind: "delegated_agent",
        profile: "autonomous_delegate",
      });
      const delClient = createThermiteClient({ baseUrl: env.srv.url, token: delTok.token });

      const bearerOwner = await env.ownerClient.call("tokens.create", {
        label: "bearer-owner-kb",
        principalKind: "operator_token",
        profile: "owner",
      });
      const bearerOwnerClient = createThermiteClient({
        baseUrl: env.srv.url,
        token: bearerOwner.token,
      });

      // Bearer tokens CANNOT create kind: "private" or autoGrantNewCampaigns: true
      for (const client of [delClient, bearerOwnerClient]) {
        await assert.rejects(
          () => client.call("kb.collection_create", { name: "sneak-priv", kind: "private" }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () =>
            client.call("kb.collection_create", {
              name: "sneak-auto",
              kind: "shared",
              autoGrantNewCampaigns: true,
            }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      // autoGrantNewCampaigns: true on private or campaign returns 400 VALIDATION_ERROR even for owner_session
      await assert.rejects(
        () =>
          env.ownerClient.call("kb.collection_create", {
            name: "bad-priv-auto",
            kind: "private",
            autoGrantNewCampaigns: true,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Owner session creates shared collection with autoGrantNewCampaigns: false, then toggles true via kb.collection_update
      const shared = await env.ownerClient.call("kb.collection_create", {
        name: "global-handbook",
        kind: "shared",
      });
      assert.equal(shared.autoGrantNewCampaigns, false);

      // Bearer token blocked from toggling autoGrantNewCampaigns on kb.collection_update
      await assert.rejects(
        () =>
          delClient.call("kb.collection_update", {
            collectionId: shared.collectionId,
            autoGrantNewCampaigns: true,
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Owner session toggles autoGrantNewCampaigns: true
      const updated = await env.ownerClient.call("kb.collection_update", {
        collectionId: shared.collectionId,
        autoGrantNewCampaigns: true,
      });
      assert.equal(updated.autoGrantNewCampaigns, true);

      // Creating a new campaign auto-grants this shared collection!
      const cmp = await env.ownerClient.call("campaigns.create", {
        name: "auto-grant-cmp",
        yaml: SAMPLE_YAML("auto-grant-cmp"),
      });
      const cmpColId = cmp.collectionId;
      assert.ok(cmpColId);
      const grants = await env.ownerClient.call("kb.grants_list", {
        granteeCollection: cmpColId,
      });
      assert.ok(
        grants.grants.some((g) => g.targetCollection === shared.collectionId),
        "new campaign must automatically receive grant to shared collection with autoGrantNewCampaigns=true",
      );

      // Trying to set autoGrantNewCampaigns on the campaign collection returns 400 VALIDATION_ERROR
      await assert.rejects(
        () =>
          env.ownerClient.call("kb.collection_update", {
            collectionId: cmpColId,
            autoGrantNewCampaigns: true,
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Owner session creates a private vault -> verify thermite_audit recorded BOTH sensitive ops!
      const priv = await env.ownerClient.call("kb.collection_create", {
        name: "audited-vault",
        kind: "private",
      });
      const auditRows = await env.sql<{ action: string; scope: Record<string, unknown> | null }>`
        SELECT action, scope FROM thermite_audit ORDER BY id ASC
      `;
      assert.ok(
        auditRows.some(
          (r) =>
            r.action === "kb.collection_create_private" &&
            JSON.stringify(r.scope ?? {}).includes(priv.collectionId),
        ),
        "private vault creation must emit thermite_audit row",
      );
      assert.ok(
        auditRows.some(
          (r) =>
            r.action === "kb.collection_auto_grant" &&
            JSON.stringify(r.scope ?? {}).includes(shared.collectionId),
        ),
        "autoGrantNewCampaigns toggle must emit thermite_audit row",
      );
    } finally {
      await env.cleanup();
    }
  });

  test("3. runIds-only null-runId leak fixed & private vault structurally blocked from campaigns/runs/briefings/kb.grant_create", async () => {
    const env = await setupAuthServer();
    try {
      const priv = await env.ownerClient.call("kb.collection_create", {
        name: "private-vault-blocked",
        kind: "private",
      });
      const privNote = await env.ownerClient.call("kb.item_write", {
        collectionId: priv.collectionId,
        title: "Secret Note",
        kind: "note",
        content: "top secret",
      });
      const grantedShared = await env.ownerClient.call("kb.collection_create", {
        name: "granted-shared",
        kind: "shared",
      });
      const grantedSharedItem = await env.ownerClient.call("kb.item_write", {
        collectionId: grantedShared.collectionId,
        title: "Granted Shared Doc",
        kind: "note",
        content: "allowed via grant",
      });
      const ungrantedShared = await env.ownerClient.call("kb.collection_create", {
        name: "ungranted-shared",
        kind: "shared",
      });
      const ungrantedSharedItem = await env.ownerClient.call("kb.item_write", {
        collectionId: ungrantedShared.collectionId,
        title: "Ungranted Shared Doc",
        kind: "note",
        content: "must not leak to runIds-scoped token",
      });

      const cmp1 = await env.ownerClient.call("campaigns.create", {
        name: "cmp-one",
        yaml: SAMPLE_YAML("cmp-one"),
        readableCollectionIds: [grantedShared.collectionId],
      });
      const cmp2 = await env.ownerClient.call("campaigns.create", {
        name: "cmp-two",
        yaml: SAMPLE_YAML("cmp-two"),
      });
      const cmp1ColId = cmp1.collectionId;
      const cmp2ColId = cmp2.collectionId;
      assert.ok(cmp1ColId && cmp2ColId);

      // Write null-runId items in both campaign collections
      const cmp1NullItem = await env.ownerClient.call("kb.item_write", {
        collectionId: cmp1ColId,
        title: "Campaign 1 Baseline Note",
        kind: "note",
        content: "cmp1 null-runId content",
      });
      const cmp2NullItem = await env.ownerClient.call("kb.item_write", {
        collectionId: cmp2ColId,
        title: "Campaign 2 Secret Note",
        kind: "note",
        content: "cmp2 null-runId content",
      });

      const run1 = await env.ownerClient.call("runs.start", { campaignId: cmp1.campaignId });

      // Token scoped STRICTLY to runIds: [run1.runId]
      const runScopedTok = await env.ownerClient.call("tokens.create", {
        label: "run1-only",
        principalKind: "operator_token",
        profile: "viewer",
        scope: { runIds: [run1.runId] },
      });
      const run1Client = createThermiteClient({ baseUrl: env.srv.url, token: runScopedTok.token });

      // ALLOWED: null-runId items inside run1's campaign collection & run1's granted shared collection
      const ok1 = await run1Client.call("kb.item_get", { itemId: cmp1NullItem.itemId });
      assert.ok(ok1.item.content.includes("cmp1 null-runId"));
      const okShared = await run1Client.call("kb.item_get", { itemId: grantedSharedItem.itemId });
      assert.ok(okShared.item.content.includes("allowed via grant"));

      // DENIED (403): null-runId items in UNRELATED campaign 2, UNGRANTED shared, or PRIVATE vault!
      await assert.rejects(
        () => run1Client.call("kb.item_get", { itemId: cmp2NullItem.itemId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => run1Client.call("kb.item_get", { itemId: ungrantedSharedItem.itemId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => run1Client.call("kb.item_get", { itemId: privNote.itemId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Private vault structurally BLOCKED in campaigns.create, runs.start (readableCollectionIds & briefingItemIds),
      // runs.update_campaign, and kb.grant_create!
      await assert.rejects(
        () =>
          env.ownerClient.call("campaigns.create", {
            name: "cmp-priv-leak",
            yaml: SAMPLE_YAML("cmp-priv-leak"),
            readableCollectionIds: [priv.collectionId],
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          env.ownerClient.call("runs.start", {
            campaignId: cmp1.campaignId,
            readableCollectionIds: [priv.collectionId],
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          env.ownerClient.call("runs.start", {
            campaignId: cmp1.campaignId,
            briefingItemIds: [Number(privNote.itemId)],
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          env.ownerClient.call("runs.update_campaign", {
            runId: run1.runId,
            patch: { knowledge: { readableCollections: [priv.collectionId] } },
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          env.ownerClient.call("kb.grant_create", {
            granteeCollection: cmp1ColId,
            targetCollection: priv.collectionId,
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    } finally {
      await env.cleanup();
    }
  });

  test("4. All 5 new kb.* actions + virtual attempt-log/ read-only enforcement + REST-vs-MCP maxBodyBytes (14 MiB REST vs 2 MiB MCP)", async () => {
    const env = await setupAuthServer();
    try {
      const cmp = await env.ownerClient.call("campaigns.create", {
        name: "kb-tree-cmp",
        yaml: SAMPLE_YAML("kb-tree-cmp"),
      });
      const cmpColId = cmp.collectionId;
      assert.ok(cmpColId);
      const run = await env.ownerClient.call("runs.start", { campaignId: cmp.campaignId });
      await env.srv.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        attemptId: "att-kb-1",
        laneId: "lane-1",
        commitRef: "abcdef1",
        summary: "Vectorized reduction loop",
      });
      await env.srv.record.dispatch({
        type: "attempt.judged",
        runId: run.runId,
        attemptId: "att-kb-1",
        verdict: { outcome: "pass", summary: "All checks green" },
        judgePlugin: "statistical-judge",
        judgeVersion: "1.0.0",
      });

      // A. Write, tree, update (with expectedVersion 409 check), upload, delete
      const w = await env.ownerClient.call("kb.item_write", {
        collectionId: cmpColId,
        path: "lessons/memory-coalescing.md",
        title: "Memory Coalescing",
        kind: "lesson",
        content: "Align warp loads to 128-byte cache lines.",
      });
      assert.equal(w.version, 1);

      const treeRoot = await env.ownerClient.call("kb.tree", {
        collectionId: cmpColId,
      });
      assert.ok(
        treeRoot.entries.some((e) => e.name === "lessons" && e.type === "folder"),
        "kb.tree lists real folders",
      );
      assert.ok(
        treeRoot.entries.some((e) => e.name === "attempt-log" && e.type === "folder" && e.virtual),
        "kb.tree lists live virtual attempt-log/ folder",
      );

      // Update with stale expectedVersion -> 409 CONFLICT; with current version -> succeeds & moves path!
      await assert.rejects(
        () =>
          env.ownerClient.call("kb.item_update", {
            itemId: w.itemId,
            content: "stale write",
            expectedVersion: 99,
          }),
        (err) => isThermiteError(err) && err.code === "CONFLICT",
      );
      const moved = await env.ownerClient.call("kb.item_update", {
        itemId: w.itemId,
        path: "plans/coalescing-plan.md",
        title: "Coalescing Plan",
        content: "Updated content v2",
        expectedVersion: 1,
      });
      assert.equal(moved.item.path, "plans/coalescing-plan.md");
      assert.equal(moved.item.version, 2);

      // Virtual attempt-log/ readable via kb.item_get & kb.search(includeAttemptLog: true), strictly read-only!
      const virtSearch = await env.ownerClient.call("kb.search", {
        query: "Vectorized reduction",
        collectionIds: [cmpColId],
        includeAttemptLog: true,
      });
      const virtHit = virtSearch.hits.find((h) => h.virtual);
      assert.ok(
        virtHit,
        "kb.search with includeAttemptLog:true returns live virtual attempt-log hit",
      );
      const virtRead = await env.ownerClient.call("kb.item_get", { itemId: virtHit.itemId });
      assert.equal(virtRead.item.virtual, true);
      assert.ok(virtRead.item.content.includes("att-kb-1"));

      // Writing/updating/deleting virtual attempt-log/ paths fails closed with 403 FORBIDDEN!
      await assert.rejects(
        () =>
          env.ownerClient.call("kb.item_write", {
            collectionId: cmpColId,
            path: `attempt-log/${run.runId}/forged.md`,
            title: "Forged",
            kind: "note",
            content: "forged",
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          env.ownerClient.call("kb.item_update", {
            itemId: virtHit.itemId,
            content: "forged",
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => env.ownerClient.call("kb.item_delete", { itemId: virtHit.itemId }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Delete real item succeeds cleanly
      const del = await env.ownerClient.call("kb.item_delete", { itemId: w.itemId });
      assert.equal(del.deleted, true);

      // B. REST-vs-MCP maxBodyBytes boundary: > 2 MiB body ACCEPTED on REST kb.item_upload,
      //    REJECTED (400) on POST /mcp AND REJECTED (400) on regular REST endpoints!
      const bigText = `Thermite large upload document.\n${"L".repeat(2_200_000)}`;
      const bigBase64 = Buffer.from(bigText, "utf8").toString("base64");
      assert.ok(bigBase64.length > 2 * 1024 * 1024, "encoded payload must exceed global 2 MiB cap");

      // 1) REST kb.item_upload accepts ~3 MiB payload (honor action.http.maxBodyBytes = 14 MiB)
      const restUpload = await postJson(
        `${env.srv.url}/v1/kb/collections/${cmp.collectionId}/upload`,
        {
          filename: "big-report.txt",
          mime: "text/plain",
          contentBase64: bigBase64,
        },
        { cookie: env.ownerCookie },
      );
      assert.equal(
        restUpload.status,
        200,
        `REST kb.item_upload must accept >2 MiB payload up to 14 MiB (got ${restUpload.status}: ${JSON.stringify(restUpload.body)})`,
      );
      assert.equal(restUpload.body.path, "uploads/big-report.txt");

      // 2) POST /mcp STILL enforces global 2 MiB cap even for kb_item_upload!
      const mcpUpload = await postJson(
        `${env.srv.url}/mcp`,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "kb_item_upload",
            arguments: {
              collectionId: cmp.collectionId,
              filename: "big-mcp.txt",
              mime: "text/plain",
              contentBase64: bigBase64,
            },
          },
        },
        { cookie: env.ownerCookie },
      );
      assert.equal(mcpUpload.status, 400, "POST /mcp must reject >2 MiB bodies with 400");

      // 3) Regular REST endpoint (kb.item_write) STILL enforces global 2 MiB cap!
      const restWriteTooBig = await postJson(
        `${env.srv.url}/v1/kb/collections/${cmp.collectionId}/items`,
        {
          title: "Too big",
          kind: "note",
          content: bigBase64,
        },
        { cookie: env.ownerCookie },
      );
      assert.equal(
        restWriteTooBig.status,
        400,
        "regular REST routes must keep global 2 MiB cap and reject >2 MiB bodies",
      );
    } finally {
      await env.cleanup();
    }
  });
});
