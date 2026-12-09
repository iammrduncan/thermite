import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorExecutor, type DoorAuth } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import {
  type ControlState,
  canAdmitJobOnMachine,
  createInitialState,
  type MachineState,
  type ResourceLease,
} from "@thermite/core/machine";
import { createPluginHost, parsePluginManifest } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import {
  type ControlBus,
  createInMemoryNotebookBus,
  type NotebookCtrlCommand,
  type NotebookCtrlReply,
} from "../src/bus/control-bus.ts";
import {
  buildStarterNotebook,
  createNotebooksPlugin,
  NOTEBOOKS_PLUGIN_ACTIONS,
  NOTEBOOKS_PLUGIN_MANIFEST,
  type NotebookRecord,
  type NotebooksPluginDeps,
  type NotebooksProvidedApi,
  normalizeNbformatDocument,
  renderNotebookToMarkdown,
  type SessionSummaryView,
} from "../src/plugins/notebooks/src/index.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeAuth(
  profile: "owner" | "autonomous_delegate" | "operator" | "viewer",
  extra?: Partial<PolicyGrant>,
  opts?: { callerKind?: "run_worker" | "run_advisor"; viaWebPairing?: boolean },
): DoorAuth {
  const base = createGrantFromProfile({
    id: `grant-${profile}-${Math.random().toString(36).slice(2, 6)}`,
    label: `test-${profile}`,
    profile,
    grantedBy: "test",
  });
  const grant: PolicyGrant = { ...base, ...extra };
  return {
    principalId: `${profile}:test`,
    grant,
    nowMs: Date.now(),
    ...(opts?.callerKind ? { callerKind: opts.callerKind } : {}),
    ...(opts?.viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

function makeMachine(overrides: Partial<MachineState> & { machineId: string }): MachineState {
  return {
    status: "online",
    degraded: false,
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    wallProofDigest: "sha256:proof-ok",
    devices: [
      {
        id: "cuda:0",
        kind: "cuda",
        name: "RTX 4090 24GB",
        memoryBytes: 24 * 1024 ** 3,
        fractionalCapabilities: {
          supported: true,
          modes: ["mps_soft"],
          minMilliShare: 250,
        },
      },
      { id: "cpu:0", kind: "cpu", name: "CPU 16c", memoryBytes: 64 * 1024 ** 3 },
    ],
    telemetry: [],
    activeJobs: [],
    infraCrashStreak: 0,
    enrolledAt: 1_700_000_000_000,
    bootId: "boot-1",
    runtimeCapabilities: {
      notebooksSupported: true,
      allowNotebookEgress: false,
    },
    ...overrides,
  };
}

async function createNotebooksHarness(opts?: {
  deps?: NotebooksPluginDeps;
  kbWriteHandler?: (input: unknown, auth: DoorAuth) => unknown;
  skipBootReconcile?: boolean;
}) {
  const baseSql = await createTestPgSql();
  const pluginSql = await createPluginSql(baseSql, "notebooks");
  const kbCalls: Array<{ input: unknown; auth: DoorAuth }> = [];
  const door = createDoorExecutor({
    handlers: {
      "kb.item_write": async (input, ctx) => {
        kbCalls.push({ input, auth: ctx.auth });
        if (opts?.kbWriteHandler) {
          return opts.kbWriteHandler(input, ctx.auth) as never;
        }
        return {
          itemId: "kbi_nb_snap_1",
          versionId: "kbv_1",
          collectionId: input.collectionId,
          ...(input.path ? { path: input.path } : {}),
          version: 1,
        };
      },
    } as Parameters<typeof createDoorExecutor>[0]["handlers"],
    installedPluginPrefixes: ["notebooks"],
  });
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    verifyGrant: () => true,
    callAction: (name, input, grant) =>
      door.execute(name, input, { principalId: "plugin:notebooks", grant, nowMs: Date.now() }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  let providedRef: NotebooksProvidedApi | null = null;
  const def = createNotebooksPlugin(opts?.deps, {
    skipBootReconcile: opts?.skipBootReconcile,
  });
  await host.load({
    manifest: def.manifest,
    setup: async (t) => {
      const origProvide = t.provide.bind(t);
      const wrapped = {
        ...t,
        provide: (api: Record<string, unknown>) => {
          providedRef = api as unknown as NotebooksProvidedApi;
          origProvide(api);
        },
      };
      const cleanup = await def.setup(wrapped);
      return cleanup ?? undefined;
    },
    sql: pluginSql,
  });
  assert.ok(providedRef, "notebooks plugin must provide its API");
  const provided: NotebooksProvidedApi = providedRef;
  return { baseSql, pluginSql, door, host, provided, kbCalls };
}

describe("Core bundled notebooks plugin", () => {
  test("manifest declares core: true, uiSlots, capabilities, and parses cleanly", () => {
    const ext = NOTEBOOKS_PLUGIN_MANIFEST.extensions["com.usethermite"];
    assert.equal(NOTEBOOKS_PLUGIN_MANIFEST.name, "notebooks");
    assert.equal(NOTEBOOKS_PLUGIN_MANIFEST.version, "1.0.0");
    assert.equal(ext.core, true);
    assert.equal(ext.defaultEnabled, true);
    assert.equal(ext.minThermite, "1.0.0");
    assert.equal(ext.uiEntry, "/v1/plugins/notebooks/ui.js");
    assert.equal(ext.page, "./ui/client.mjs");
    assert.deepEqual(ext.uiSlots, ["nav.item", "compute.machine.detail", "run.header.action"]);
    assert.deepEqual(ext.provides, ["notebooks:read", "notebooks:write", "notebooks:execute"]);
    assert.ok(parsePluginManifest(NOTEBOOKS_PLUGIN_MANIFEST));
    assert.equal(Object.keys(NOTEBOOKS_PLUGIN_ACTIONS).length, 15);
    assert.equal(NOTEBOOKS_PLUGIN_ACTIONS.create.http.maxBodyBytes, 10 * 1024 * 1024);
    assert.equal(NOTEBOOKS_PLUGIN_ACTIONS.save.http.maxBodyBytes, 10 * 1024 * 1024);
    assert.equal(NOTEBOOKS_PLUGIN_ACTIONS.import.http.maxBodyBytes, 10 * 1024 * 1024);
  });

  test("idempotent migration creates exact 5 tables strictly inside plugin_notebooks schema", async () => {
    const { baseSql, pluginSql, host } = await createNotebooksHarness();
    try {
      const tables = await baseSql<{ table_schema: string; table_name: string }>`
        SELECT table_schema, table_name
          FROM information_schema.tables
         WHERE table_schema = 'plugin_notebooks'
         ORDER BY table_name
      `;
      assert.deepEqual(
        tables.map((t) => t.table_name),
        ["kernel_sessions", "notebook_revisions", "notebooks", "output_blobs", "user_settings"],
      );
      const publicLeak = await baseSql<{ table_name: string }>`
        SELECT table_name
          FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name IN ('notebooks', 'notebook_revisions', 'output_blobs', 'kernel_sessions', 'user_settings')
      `;
      assert.equal(publicLeak.length, 0, "Zero notebook tables may exist in public schema");

      // Reloading must be strictly idempotent.
      await host.unload("notebooks");
      const def2 = createNotebooksPlugin();
      await host.load({ manifest: def2.manifest, setup: def2.setup, sql: pluginSql });
    } finally {
      await host.unload("notebooks");
    }
  });

  test("nbformat normalization, starter templates, Markdown render, >64 KiB blob offload/GC, CAS 409 & 25-revision pruning", async () => {
    const { baseSql, door, host, provided } = await createNotebooksHarness();
    const owner = makeAuth("owner");
    try {
      // Starter templates & pure normalization
      const starterChamp = buildStarterNotebook("champion_inspect", {
        title: "Champ Inspect",
        runId: "run_1",
        commitRef: "abc1234",
      });
      assert.equal(starterChamp.nbformat, 4);
      assert.equal(starterChamp.nbformat_minor, 5);
      assert.ok(starterChamp.cells.length >= 2);
      const starterBench = buildStarterNotebook("gpu_benchmark", { machineId: "gpu-box-1" });
      assert.ok(starterBench.cells.some((c) => String(c.source).includes("matmul")));

      // Duplicate & missing cell IDs normalized; trusted flag stripped
      const norm = normalizeNbformatDocument(
        {
          nbformat: 4,
          nbformat_minor: 0,
          metadata: { trusted: true },
          cells: [
            { cell_type: "code", metadata: { trusted: true }, source: "x = 1" },
            { id: "dup", cell_type: "code", metadata: {}, source: "x = 2" },
            { id: "dup", cell_type: "markdown", metadata: {}, source: "# Note" },
          ],
        },
        { stripTrust: true },
      );
      assert.equal(norm.nbformat_minor, 5);
      assert.equal(norm.metadata.trusted, undefined);
      assert.equal(norm.cells[0]?.metadata.trusted, undefined);
      assert.equal(new Set(norm.cells.map((c) => c.id)).size, 3);

      // Import notebook with > 64 KiB PNG output -> offloads to output_blobs & forces htmlTrusted=false
      const largePngRaw = Buffer.alloc(72 * 1024, 0x42);
      const largePngB64 = largePngRaw.toString("base64");
      const imported = (await door.execute(
        "notebooks.import",
        {
          title: "Imported Plot",
          ipynb: {
            nbformat: 4,
            nbformat_minor: 4,
            metadata: { trusted: true },
            cells: [
              {
                id: "plot-cell",
                cell_type: "code",
                metadata: { trusted: true },
                execution_count: 1,
                source: "plot()",
                outputs: [
                  {
                    output_type: "display_data",
                    data: {
                      "image/png": largePngB64,
                      "text/plain": "<Figure>",
                    },
                    metadata: {},
                  },
                ],
              },
            ],
          },
        },
        owner,
      )) as { notebook: NotebookRecord };

      assert.equal(imported.notebook.htmlTrusted, false);
      assert.equal(imported.notebook.revision, 1);

      // Blob must be stored in plugin_notebooks.output_blobs and hydrated back losslessly on get.
      const blobRows = await baseSql<{ sha256: string; byte_size: number }>`
        SELECT sha256, byte_size FROM plugin_notebooks.output_blobs
      `;
      assert.equal(blobRows.length, 1);
      assert.equal(Number(blobRows[0]?.byte_size), largePngRaw.byteLength);

      const fetched = (await door.execute(
        "notebooks.get",
        { notebookId: imported.notebook.id },
        owner,
      )) as { notebook: NotebookRecord };
      const hydratedPng = (
        fetched.notebook.doc.cells[0]?.outputs?.[0] as { data?: Record<string, string> }
      )?.data?.["image/png"];
      assert.equal(hydratedPng, largePngB64);

      // Oversized output > 16 MiB rejected with VALIDATION_ERROR
      const hugeText = "a".repeat(16 * 1024 * 1024 + 128);
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.save",
            {
              notebookId: imported.notebook.id,
              expectedRevision: 1,
              doc: {
                nbformat: 4,
                nbformat_minor: 5,
                metadata: {},
                cells: [
                  {
                    id: "big",
                    cell_type: "code",
                    metadata: {},
                    execution_count: 1,
                    source: "x",
                    outputs: [
                      {
                        output_type: "display_data",
                        data: { "text/plain": hugeText },
                        metadata: {},
                      },
                    ],
                  },
                ],
              },
            },
            owner,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Optimistic expectedRevision CAS 409 CONFLICT
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.save",
            {
              notebookId: imported.notebook.id,
              expectedRevision: 99,
              title: "Stale Update",
            },
            owner,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "CONFLICT" && err.status === 409,
      );

      // Save 27 revisions clearing the large PNG -> prunes notebook_revisions to 25 AND GCs orphaned blob!
      let rev = 1;
      for (let i = 0; i < 27; i += 1) {
        const saved = (await door.execute(
          "notebooks.save",
          {
            notebookId: imported.notebook.id,
            expectedRevision: rev,
            doc: {
              nbformat: 4,
              nbformat_minor: 5,
              metadata: {},
              cells: [
                {
                  id: "c1",
                  cell_type: "code",
                  metadata: {},
                  execution_count: i + 1,
                  source: `print(${i})`,
                  outputs: [{ output_type: "stream", name: "stdout", text: `${i}\n` }],
                },
              ],
            },
          },
          owner,
        )) as { notebook: NotebookRecord };
        rev = saved.notebook.revision;
      }
      assert.equal(rev, 28);
      const keptRevs = await provided.store.listRevisions(imported.notebook.id);
      assert.equal(keptRevs.length, 25);
      assert.equal(keptRevs[0]?.revision, 28);
      assert.equal(keptRevs[24]?.revision, 4);

      // Because revisions 1..3 were pruned and revisions 4..28 don't reference the PNG, blob is GC'd!
      const blobsAfterGc = await baseSql<{ sha256: string }>`
        SELECT sha256 FROM plugin_notebooks.output_blobs
      `;
      assert.equal(blobsAfterGc.length, 0);

      // Markdown snapshot renderer sanity
      const md = renderNotebookToMarkdown("Demo", fetched.notebook.doc, {
        notebookId: imported.notebook.id,
        revision: 1,
      });
      assert.ok(md.includes("# Demo"));
      assert.ok(md.includes("plot()"));
    } finally {
      await host.unload("notebooks");
    }
  });

  test("all 15 notebooks.* actions work end-to-end (preview kernel, execute persist, files_list, snapshot_kb, reset_workspace, delete)", async () => {
    const { door, host, kbCalls } = await createNotebooksHarness();
    const owner = makeAuth("owner");
    try {
      const created = (await door.execute(
        "notebooks.create",
        { title: "Preview Analysis", template: "blank" },
        owner,
      )) as { notebook: NotebookRecord };
      const nbId = created.notebook.id;
      const cellId = created.notebook.doc.cells[0]?.id ?? "cell-1";

      const listed = (await door.execute("notebooks.list", {}, owner)) as {
        notebooks: Array<{ id: string }>;
      };
      assert.equal(listed.notebooks.length, 1);
      assert.equal(listed.notebooks[0]?.id, nbId);

      // Start kernel (preview fallback when no NATS notebookBus)
      const started = (await door.execute(
        "notebooks.kernel_start",
        { notebookId: nbId },
        owner,
      )) as { session: SessionSummaryView };
      const sid = started.session.sessionId;
      assert.equal(started.session.state, "idle");

      const sessionsList = (await door.execute(
        "notebooks.sessions_list",
        { notebookId: nbId, activeOnly: true },
        owner,
      )) as { sessions: SessionSummaryView[] };
      assert.equal(sessionsList.sessions.length, 1);
      assert.equal(sessionsList.sessions[0]?.sessionId, sid);

      // Execute cell synchronously & persist output into cellId
      const execRes = (await door.execute(
        "notebooks.cell_execute",
        { sessionId: sid, cellId, code: 'print("hello thermite")\n2 + 3' },
        owner,
      )) as {
        status: string;
        executionCount: number;
        outputs: Array<{ output_type: string; text?: string; data?: Record<string, string> }>;
        notebookRevision?: number;
      };
      assert.equal(execRes.status, "ok");
      assert.equal(execRes.executionCount, 1);
      assert.ok(
        execRes.outputs.some(
          (o) => o.output_type === "stream" && o.text?.includes("hello thermite"),
        ),
      );
      assert.ok(
        execRes.outputs.some(
          (o) => o.output_type === "execute_result" && o.data?.["text/plain"] === "5",
        ),
      );
      assert.equal(execRes.notebookRevision, 2);

      // Verify output persisted on notebooks.get
      const got = (await door.execute("notebooks.get", { notebookId: nbId }, owner)) as {
        notebook: NotebookRecord;
        activeSession: SessionSummaryView | null;
      };
      assert.equal(got.notebook.revision, 2);
      assert.equal(got.notebook.doc.cells[0]?.execution_count, 1);
      assert.equal(got.activeSession?.sessionId, sid);

      // List workspace files
      const filesRes = (await door.execute("notebooks.files_list", { sessionId: sid }, owner)) as {
        files: Array<{ path: string }>;
        truncated: boolean;
      };
      assert.ok(filesRes.files.length >= 1);
      assert.equal(filesRes.truncated, false);

      // Interrupt & restart
      const intRes = (await door.execute(
        "notebooks.kernel_interrupt",
        { sessionId: sid },
        owner,
      )) as { interrupted: true };
      assert.equal(intRes.interrupted, true);

      const restarted = (await door.execute(
        "notebooks.kernel_restart",
        { sessionId: sid },
        owner,
      )) as { session: SessionSummaryView };
      assert.equal(restarted.session.state, "idle");

      // Snapshot to Knowledge Base (calls kb.item_write with caller grant)
      const snap = (await door.execute(
        "notebooks.snapshot_kb",
        { notebookId: nbId, collectionId: "col_research", tags: ["nb"] },
        owner,
      )) as { itemId: string; collectionId: string; notebookRevision: number };
      assert.equal(snap.itemId, "kbi_nb_snap_1");
      assert.equal(snap.collectionId, "col_research");
      assert.equal(snap.notebookRevision, 2);
      assert.equal(kbCalls.length, 1);
      const firstKbInput = kbCalls[0]?.input as { content?: string } | undefined;
      assert.ok(String(firstKbInput?.content ?? "").includes("hello thermite"));

      // Reset workspace stops active kernel cleanly
      const resetRes = (await door.execute(
        "notebooks.reset_workspace",
        { notebookId: nbId },
        owner,
      )) as { reset: true; notebookId: string };
      assert.equal(resetRes.reset, true);

      // Explicit kernel_stop is idempotent on already-stopped session
      const stopRes = (await door.execute("notebooks.kernel_stop", { sessionId: sid }, owner)) as {
        stopped: true;
      };
      assert.equal(stopRes.stopped, true);

      // Delete notebook
      const delRes = (await door.execute("notebooks.delete", { notebookId: nbId }, owner)) as {
        deleted: true;
      };
      assert.equal(delRes.deleted, true);
    } finally {
      await host.unload("notebooks");
    }
  });

  test("enforces PolicyGrant, PolicyScope, run_worker/run_advisor 403, trustHtml execute gate & active-kernel delete gate", async () => {
    const { door, host } = await createNotebooksHarness();
    const owner = makeAuth("owner");
    const viewer = makeAuth("viewer");
    const writeOnly = makeAuth("viewer", {
      capabilities: ["notebooks:read", "notebooks:write"],
    });
    const runAScoped = makeAuth("operator", { scope: { runIds: ["run_a"] } });
    const runBScoped = makeAuth("operator", { scope: { runIds: ["run_b"] } });
    const worker = makeAuth("owner", undefined, { callerKind: "run_worker" });
    const advisor = makeAuth("owner", undefined, { callerKind: "run_advisor" });

    try {
      const wsNb = (await door.execute("notebooks.create", { title: "Workspace NB" }, owner)) as {
        notebook: NotebookRecord;
      };
      const runANb = (await door.execute(
        "notebooks.create",
        { title: "Run A NB", scope: "run", scopeId: "run_a" },
        runAScoped,
      )) as { notebook: NotebookRecord };

      // Viewer reads, denied writes & execute
      const vList = (await door.execute("notebooks.list", {}, viewer)) as { notebooks: unknown[] };
      assert.equal(vList.notebooks.length, 2);
      await assert.rejects(
        () => door.execute("notebooks.create", { title: "No" }, viewer),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => door.execute("notebooks.kernel_start", { notebookId: wsNb.notebook.id }, viewer),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Write-only denied trustHtml: true
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.save",
            { notebookId: wsNb.notebook.id, trustHtml: true },
            writeOnly,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Out-of-scope write-only grant gets scope 403 BEFORE active-kernel probing!
      const outOfScopeWriteOnly = makeAuth("viewer", {
        capabilities: ["notebooks:read", "notebooks:write"],
        scope: { runIds: ["run_b"] },
      });
      await assert.rejects(
        () =>
          door.execute("notebooks.delete", { notebookId: wsNb.notebook.id }, outOfScopeWriteOnly),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "FORBIDDEN" &&
          err.message.includes("outside caller scope"),
      );

      // Write-only denied deleting a notebook with an active kernel
      await door.execute("notebooks.kernel_start", { notebookId: wsNb.notebook.id }, owner);
      await assert.rejects(
        () => door.execute("notebooks.delete", { notebookId: wsNb.notebook.id }, writeOnly),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          door.execute("notebooks.delete", { notebookId: wsNb.notebook.id }, outOfScopeWriteOnly),
        (err: unknown) =>
          isThermiteError(err) &&
          err.code === "FORBIDDEN" &&
          err.message.includes("outside caller scope"),
      );

      // Scoped grant only sees in-scope run_a notebook, denied workspace & run_b
      const aList = (await door.execute("notebooks.list", {}, runAScoped)) as {
        notebooks: Array<{ id: string }>;
      };
      assert.deepEqual(
        aList.notebooks.map((n) => n.id),
        [runANb.notebook.id],
      );
      await assert.rejects(
        () => door.execute("notebooks.get", { notebookId: wsNb.notebook.id }, runAScoped),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => door.execute("notebooks.get", { notebookId: runANb.notebook.id }, runBScoped),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // Internal run_worker & run_advisor structurally blocked 403
      for (const internal of [worker, advisor]) {
        await assert.rejects(
          () => door.execute("notebooks.list", {}, internal),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          () => door.execute("notebooks.kernel_start", { notebookId: wsNb.notebook.id }, internal),
          (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }
    } finally {
      await host.unload("notebooks");
    }
  });

  test("enforces legacy runner 409 RUNNER_UPGRADE_REQUIRED, viaWebPairing egress 403, GPU lease admission, attachRun/mount token revocation, bootId disconnect, reconcile, and lazy idle reaper", async () => {
    let fakeNow = 1_700_000_000_000;
    const state: ControlState = {
      ...createInitialState(),
      machines: {
        "gpu-box-1": makeMachine({
          machineId: "gpu-box-1",
          bootId: "boot-1",
          runtimeCapabilities: { notebooksSupported: true, allowNotebookEgress: true },
        }),
        "offline-only-box": makeMachine({
          machineId: "offline-only-box",
          bootId: "boot-off",
          runtimeCapabilities: { notebooksSupported: true, allowNotebookEgress: false },
        }),
        "legacy-box": makeMachine({
          machineId: "legacy-box",
          bootId: "boot-old",
          runtimeCapabilities: { notebooksSupported: false },
        }),
      },
      runs: {
        run_champ: {
          runId: "run_champ",
          campaignId: "camp_1",
          mode: "hill_climb",
          status: "running",
          config: {} as ControlState["runs"][string]["config"],
          championAttemptId: "att_42",
          repoId: "repo_demo",
          infraCrashStreak: 0,
          advisorsPaused: false,
          advisorLastAt: {},
          activeDirectives: [],
          pendingAudits: {},
          pendingRejudges: [],
          lanes: {},
          hypotheses: {},
        },
      },
      attempts: {
        att_42: {
          attemptId: "att_42",
          runId: "run_champ",
          laneId: "lane_1",
          commitRef: "deadbeef1234",
          summary: "best",
          status: "promoted",
          verdicts: [],
          rejudges: [],
        },
      },
    };

    const inMemNb = createInMemoryNotebookBus({ now: () => fakeNow });
    const receivedCmds: NotebookCtrlCommand[] = [];
    const activeRunnerSessions = new Map<
      string,
      {
        sessionId: string;
        notebookId: string;
        bootId: string;
        deviceIds: readonly string[];
        milliShare: number;
      }
    >();

    inMemNb.registerRunner("gpu-box-1", {
      onCtrl: (cmd): NotebookCtrlReply => {
        receivedCmds.push(cmd);
        if (cmd.type === "session.start") {
          activeRunnerSessions.set(cmd.sessionId, {
            sessionId: cmd.sessionId,
            notebookId: cmd.notebookId,
            bootId: "boot-1",
            deviceIds: cmd.deviceIds,
            milliShare: cmd.milliShare,
          });
          return {
            reqId: cmd.reqId,
            ok: true,
            machineId: "gpu-box-1",
            bootId: "boot-1",
            sessionId: cmd.sessionId,
            wallId: "wall-container",
            state: "idle",
          };
        }
        if (cmd.type === "session.stop") {
          activeRunnerSessions.delete(cmd.sessionId);
          return { reqId: cmd.reqId, ok: true, machineId: "gpu-box-1", sessionId: cmd.sessionId };
        }
        if (cmd.type === "session.reconcile") {
          return {
            reqId: cmd.reqId,
            ok: true,
            machineId: "gpu-box-1",
            bootId: "boot-1",
            sessions: [...activeRunnerSessions.values()].map((s) => ({
              ...s,
              state: "idle",
              lastActivityAt: fakeNow,
            })),
          };
        }
        if (cmd.type === "session.files_list") {
          return {
            reqId: cmd.reqId,
            ok: true,
            machineId: "gpu-box-1",
            sessionId: cmd.sessionId,
            files: [
              { path: cmd.path || "data.csv", name: "data.csv", kind: "file", sizeBytes: 12 },
            ],
            truncated: false,
          };
        }
        return { reqId: cmd.reqId, ok: true, machineId: "gpu-box-1" };
      },
    });

    const issuedGitTokens: string[] = [];
    const revokedGitTokens: string[] = [];
    const revokedPrepJobs: string[] = [];
    const stubBus = { notebookBus: inMemNb.bus } as unknown as ControlBus;

    const deps: NotebooksPluginDeps = {
      getState: () => state,
      bus: stubBus,
      now: () => fakeNow,
      idleCheckIntervalMs: 50,
      getControlUrl: () => "http://127.0.0.1:8800",
      resolveRunRepo: async (runId) =>
        runId === "run_champ"
          ? { repoId: "repo_demo", repoUrl: "http://127.0.0.1:8800/git/repo_demo.git" }
          : null,
      issueGitReadToken: ({ jobId }) => {
        const tok = `thm_git_v2.test.${jobId}`;
        issuedGitTokens.push(tok);
        return tok;
      },
      revokeGitReadToken: (tok) => {
        revokedGitTokens.push(tok);
      },
      issueArtifactPrepToken: async (_pid, req) => `thm_prep.${req.jobId}`,
      revokeArtifactPrepToken: async (jobId) => {
        revokedPrepJobs.push(jobId);
      },
    };

    const { door, host, provided, pluginSql } = await createNotebooksHarness({ deps });
    const owner = makeAuth("owner");
    const pairedOwner = makeAuth("owner", undefined, { viaWebPairing: true });

    try {
      // Zero active sessions => 0 idle timers!
      assert.equal(provided.sessions.hasIdleTimer(), false);

      const nb = (await door.execute("notebooks.create", { title: "GPU Kernel NB" }, owner)) as {
        notebook: NotebookRecord;
      };

      // Legacy runner rejected with 409 RUNNER_UPGRADE_REQUIRED
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.kernel_start",
            { notebookId: nb.notebook.id, machineId: "legacy-box" },
            owner,
          ),
        (err: unknown) =>
          isThermiteError(err) &&
          err.status === 409 &&
          err.message.includes("RUNNER_UPGRADE_REQUIRED"),
      );

      // viaWebPairing denied networkMode: "egress" (403)
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.kernel_start",
            { notebookId: nb.notebook.id, machineId: "gpu-box-1", networkMode: "egress" },
            pairedOwner,
          ),
        (err: unknown) => isThermiteError(err) && err.status === 403,
      );

      // Machine with allowNotebookEgress: false rejects networkMode: "egress" (403)
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.kernel_start",
            { notebookId: nb.notebook.id, machineId: "offline-only-box", networkMode: "egress" },
            owner,
          ),
        (err: unknown) => isThermiteError(err) && err.status === 403,
      );

      // Start exclusive GPU kernel with attachRun & artifact mount
      const started = (await door.execute(
        "notebooks.kernel_start",
        {
          notebookId: nb.notebook.id,
          machineId: "gpu-box-1",
          deviceIds: ["cuda:0"],
          gpuMilliShare: 1000,
          attachRun: { runId: "run_champ" },
          mounts: [{ artifact: "demo-weights", target: "/models/demo", provider: "ml-models" }],
          idleTimeoutSec: 300,
        },
        owner,
      )) as { session: SessionSummaryView };
      const sid = started.session.sessionId;
      assert.equal(started.session.state, "idle");
      assert.equal(started.session.attachCommitRef, "deadbeef1234");

      // Git token & artifact prep token were issued and revoked immediately after session.start!
      assert.equal(issuedGitTokens.length, 1);
      assert.deepEqual(revokedGitTokens, issuedGitTokens);
      assert.deepEqual(revokedPrepJobs, [`nb:${sid}`]);

      // files_list normalizes "/workspace" -> "" (omitted) and "/workspace/sub" -> "sub" for runner
      await door.execute("notebooks.files_list", { sessionId: sid }, owner);
      await door.execute("notebooks.files_list", { sessionId: sid, path: "/workspace/sub" }, owner);
      const fileCmds = receivedCmds.filter((c) => c.type === "session.files_list");
      assert.equal(fileCmds.length, 2);
      assert.equal(fileCmds[0]?.path, undefined);
      assert.equal(fileCmds[1]?.path, "sub");

      // Lease registered on PluginHost blocks exclusive Hill-Climb Judge!
      const extLeases = host.getExternalMachineLeases("gpu-box-1");
      assert.equal(extLeases.length, 1);
      const judgeLease: ResourceLease = {
        gpuMilliShare: 1000,
        deviceIds: ["cuda:0"],
        exclusive: true,
      };
      const gpuBox = state.machines["gpu-box-1"];
      assert.ok(gpuBox);
      assert.ok(owner.grant);
      const ownerGrant = owner.grant;
      const admitJudge = canAdmitJobOnMachine(state, gpuBox, judgeLease, extLeases);
      assert.equal(admitJudge.ok, false);

      // Second kernel on same exclusive GPU also rejected 409
      await assert.rejects(
        () =>
          door.execute(
            "notebooks.kernel_start",
            { notebookId: nb.notebook.id, machineId: "gpu-box-1", deviceIds: ["cuda:0"] },
            owner,
          ),
        (err: unknown) => isThermiteError(err) && err.status === 409,
      );

      // Lazy idle timer active while >= 1 session exists
      assert.equal(provided.sessions.hasIdleTimer(), true);

      // Control restart reconciliation: unload & reload plugin -> matching live session re-attaches!
      await host.unload("notebooks");
      let provided2Ref: NotebooksProvidedApi | null = null;
      const defReconcile = createNotebooksPlugin(deps);
      await host.load({
        manifest: defReconcile.manifest,
        setup: async (t) => {
          const origProvide = t.provide.bind(t);
          const cleanup = await defReconcile.setup({
            ...t,
            provide: (api) => {
              provided2Ref = api as unknown as NotebooksProvidedApi;
              origProvide(api);
            },
          });
          return cleanup ?? undefined;
        },
        sql: pluginSql,
      });
      assert.ok(provided2Ref);
      const provided2: NotebooksProvidedApi = provided2Ref;
      assert.equal(host.getExternalMachineLeases("gpu-box-1").length, 1);

      // bootId mismatch via machine.heartbeat disconnects session & frees lease!
      await host.emitEvent({
        type: "machine.heartbeat",
        machineId: "gpu-box-1",
        bootId: "boot-2-rebooted",
        devices: [],
        activeJobs: [],
      });
      assert.equal(host.getExternalMachineLeases("gpu-box-1").length, 0);
      assert.equal(provided2.sessions.hasIdleTimer(), false);
      const afterDisconnect = await provided2.sessions.getSession(ownerGrant, sid);
      assert.equal(afterDisconnect.state, "disconnected");

      // Fractional MPS coexistence (500m + 500m allowed, 1000m exclusive blocked)
      const nb2 = (await door.execute("notebooks.create", { title: "MPS NB" }, owner)) as {
        notebook: NotebookRecord;
      };
      const sFrac = (await door.execute(
        "notebooks.kernel_start",
        {
          notebookId: nb2.notebook.id,
          machineId: "gpu-box-1",
          deviceIds: ["cuda:0"],
          gpuMilliShare: 500,
          exclusive: false,
          idleTimeoutSec: 60,
        },
        owner,
      )) as { session: SessionSummaryView };
      const admitOtherFrac = canAdmitJobOnMachine(
        state,
        gpuBox,
        { gpuMilliShare: 500, deviceIds: ["cuda:0"], exclusive: false },
        host.getExternalMachineLeases("gpu-box-1"),
      );
      assert.equal(admitOtherFrac.ok, true);

      // Advance fake clock past 60s idleTimeoutSec -> lazy reaper stops kernel & clears timer!
      fakeNow += 120_000;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(host.getExternalMachineLeases("gpu-box-1").length, 0);
      assert.equal(provided2.sessions.hasIdleTimer(), false);
      const reaped = await provided2.sessions.getSession(ownerGrant, sFrac.session.sessionId);
      assert.equal(reaped.state, "stopped");
      assert.equal(reaped.stopReason, "idle_timeout");
      assert.ok(receivedCmds.some((c) => c.type === "session.stop" && c.reason === "idle_timeout"));
    } finally {
      await host.unload("notebooks");
    }
  });
});
