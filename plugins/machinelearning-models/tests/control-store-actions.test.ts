import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { buildApiCatalog } from "@thermite/control";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, type PluginSql, parsePluginManifest } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  createMachineLearningModelsPlugin,
  detectModelFormat,
  MACHINELEARNING_MODELS_MANIFEST,
  type MachineLearningModelsProvidedApi,
  parseHfSource,
  resolveDirectUrlModel,
  resolveHfModel,
} from "../src/index.ts";
import {
  buildMlMountSpec,
  formatModelBytes,
  ML_MODELS_UI_SLOTS,
  registerMachineLearningModelsUi,
} from "../ui/index.ts";

type Row = Record<string, unknown>;
type TestSql = PluginSql & {
  unsafe: NonNullable<PluginSql["unsafe"]>;
  end(): Promise<void>;
};

const OWNER_GRANT = createGrantFromProfile({
  id: "session:owner-ml-test",
  label: "owner",
  principalKind: "owner_session",
  profile: "owner",
  grantedBy: "owner",
});

const DELEGATE_GRANT = createGrantFromProfile({
  id: "token:delegate-ml-test",
  label: "delegate",
  principalKind: "delegated_agent",
  profile: "autonomous_delegate",
  grantedBy: "owner",
});

const COMMIT_A = "7a3f9c2e1b8d4a0f6c5e3d2b1a9f8e7d6c5b4a3f";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const PUBLIC_RESOLVE = async () => ["203.0.113.10"];

function compileTemplate(strings: TemplateStringsArray, values: readonly unknown[]) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
  return { text, params: [...values] };
}

function wrapTx(tx: Transaction, nextSp: () => string): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await tx.query<T>(text, params)).rows;
  };
  exec.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await tx.query<T>(q, p ? [...p] : undefined)).rows;
  exec.begin = async <T>(fn: (nested: PluginSql) => Promise<T>): Promise<T> => {
    const sp = nextSp();
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(wrapTx(tx, nextSp));
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (e) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw e;
    }
  };
  return exec;
}

async function createTestPgSql(): Promise<TestSql> {
  const db = new PGlite("memory://");
  await db.waitReady;
  let sp = 0;
  const nextSp = () => `sp_${++sp}`;
  const sql = (async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await db.query<T>(text, params)).rows;
  }) as TestSql;
  sql.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await db.query<T>(q, p ? [...p] : undefined)).rows;
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    db.transaction((tx) => fn(wrapTx(tx, nextSp)));
  sql.end = () => db.close();
  return sql;
}

function createFakeHfFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/models/Qwen/Qwen2.5-7B-GGUF/revision/")) {
      return new Response(
        JSON.stringify({
          sha: COMMIT_A,
          gated: false,
          private: false,
          cardData: { license: "apache-2.0" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (
      url.includes(`/api/models/Qwen/Qwen2.5-7B-GGUF/tree/${COMMIT_A}`) &&
      !url.includes("page=2")
    ) {
      return new Response(
        JSON.stringify([
          {
            type: "file",
            path: "qwen2.5-7b-q4_k_m.gguf",
            size: 4096,
            lfs: { oid: SHA_A, size: 4096 },
          },
        ]),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: `<https://huggingface.co/api/models/Qwen/Qwen2.5-7B-GGUF/tree/${COMMIT_A}?recursive=true&page=2>; rel="next"`,
          },
        },
      );
    }
    if (url.includes("page=2")) {
      return new Response(
        JSON.stringify([
          {
            type: "file",
            path: "config.json",
            size: 128,
            lfs: { oid: SHA_B, size: 128 },
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/api/models/Legacy/PickleModel/revision/")) {
      return new Response(JSON.stringify({ sha: COMMIT_A, gated: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes(`/api/models/Legacy/PickleModel/tree/${COMMIT_A}`)) {
      return new Response(
        JSON.stringify([
          { type: "file", path: "pytorch_model.bin", size: 2048, lfs: { oid: SHA_A, size: 2048 } },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://models.example.org/weights/demo.gguf") && init?.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-length": "8192", etag: '"v1"' },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

describe("machinelearning-models manifest, PGlite store, 9 actions & bootstrap", () => {
  test("manifest validates cleanly with all 5 declared UI slots and defaults", () => {
    const parsed = parsePluginManifest(MACHINELEARNING_MODELS_MANIFEST);
    assert.equal(parsed.name, "machinelearning-models");
    const ext = parsed.extensions["com.usethermite"];
    assert.equal(ext.minThermite, "1.0.0");
    assert.equal(ext.category, "artifacts");
    assert.deepEqual(ext.provides, ["artifact_provider"]);
    assert.equal(ext.control, "./src/index.ts");
    assert.equal(ext.runner, "./src/runner-adapter.ts");
    assert.equal(ext.uiEntry, "/v1/plugins/machinelearning-models/ui.js");
    assert.deepEqual(ext.uiSlots, [...ML_MODELS_UI_SLOTS]);
    const settingMap = Object.fromEntries((ext.settings ?? []).map((s) => [s.name, s.default]));
    assert.equal(settingMap.showNavItem, "true");
    assert.equal(settingMap.defaultStorageTarget, "container_volume");
    assert.equal(settingMap.maxArtifactCacheGb, "200");
    assert.equal(settingMap.requireSha256, "true");
    assert.equal(settingMap.autoDiscoverHeartbeat, "true");
    assert.equal(settingMap.scanRoots, "[]");
  });

  test("zero tables created when plugin is disabled; PGlite migration creates plugin_machinelearning_models only", async () => {
    const sql = await createTestPgSql();
    try {
      const before = await sql.unsafe<{ schema_name: string }>(
        "SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'plugin_machinelearning_models'",
      );
      assert.equal(before.length, 0);

      const door = createDoorExecutor({ handlers: {} });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
        registerPluginActions: (p, b) => door.registerPluginActions(p, b),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      });

      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const tables = await sql.unsafe<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'plugin_machinelearning_models' ORDER BY table_name",
      );
      assert.deepEqual(
        tables.map((t) => t.table_name),
        ["machine_models", "model_files", "models", "settings"],
      );

      // Unload cleanly removes all actions, routes, and bootstrap extensions
      await host.unload("machinelearning-models");
      assert.equal(host.actions.size, 0);
      assert.equal(host.routes.size, 0);
      assert.equal(host.getBootstrapExtensions().length, 0);
    } finally {
      await sql.end();
    }
  });

  test("HF client resolves pagination, detects formats/pickle weights, and checks direct URLs", async () => {
    const fakeFetch = createFakeHfFetch();
    const resolved = await resolveHfModel(
      { repoId: "Qwen/Qwen2.5-7B-GGUF", revision: "main" },
      { fetch: fakeFetch, resolveHost: PUBLIC_RESOLVE },
    );
    assert.equal(resolved.commitSha, COMMIT_A);
    assert.equal(resolved.format, "gguf");
    assert.equal(resolved.hasPickleWeights, false);
    assert.equal(resolved.files.length, 2);
    assert.equal(resolved.totalBytes, 4224);
    assert.equal(resolved.license, "apache-2.0");

    const pickle = await resolveHfModel(
      { repoId: "Legacy/PickleModel" },
      { fetch: fakeFetch, resolveHost: PUBLIC_RESOLVE },
    );
    assert.equal(pickle.format, "pickle_legacy");
    assert.equal(pickle.hasPickleWeights, true);

    assert.deepEqual(detectModelFormat(["model.tffp6"]), {
      format: "tffp6",
      hasPickleWeights: false,
    });
    assert.deepEqual(detectModelFormat(["a.safetensors", "b.pt"]), {
      format: "safetensors",
      hasPickleWeights: true,
    });
    assert.deepEqual(parseHfSource("hf:Qwen/Qwen2.5-7B-GGUF@main"), {
      repoId: "Qwen/Qwen2.5-7B-GGUF",
      revision: "main",
    });

    const direct = await resolveDirectUrlModel(
      { url: "https://models.example.org/weights/demo.gguf", expectedSha256: SHA_A },
      { fetch: fakeFetch, resolveHost: PUBLIC_RESOLVE },
    );
    assert.equal(direct.sourceKind, "url");
    assert.equal(direct.format, "gguf");
    assert.equal(direct.totalBytes, 8192);
  });

  test("all 9 ml.models.* actions work via Door, expose in catalog, dispatch artifact_op & sync heartbeats", async () => {
    const sql = await createTestPgSql();
    const dispatchedOps: Array<{
      pluginName: string;
      op: string;
      machineId: string;
      jobId?: string;
      prepToken?: string;
      hasPrepToken: boolean;
    }> = [];
    let jobSeq = 0;

    try {
      const door = createDoorExecutor({
        handlers: {},
        installedPluginPrefixes: ["machinelearning-models"],
      });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
        registerPluginActions: (p, b) => door.registerPluginActions(p, b),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
        dispatchMachineArtifactOp: async (pluginName, req) => {
          jobSeq += 1;
          const jobId = req.jobId ?? `job_art_${jobSeq}`;
          dispatchedOps.push({
            pluginName,
            op: req.op,
            machineId: req.machineId,
            jobId,
            prepToken: req.prepToken,
            hasPrepToken: Boolean(req.prepToken),
          });
          return { jobId, machineId: req.machineId, queued: true };
        },
      });

      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      // Verify all 9 actions in catalog & Door
      const catalog = buildApiCatalog(door.listActions());
      const mlActionNames = catalog.actions
        .map((a) => a.name)
        .filter((n) => n.startsWith("ml.models."))
        .sort();
      assert.deepEqual(mlActionNames, [
        "ml.models.get",
        "ml.models.list",
        "ml.models.pin",
        "ml.models.prewarm",
        "ml.models.prune",
        "ml.models.resolve",
        "ml.models.scan",
        "ml.models.unpin",
        "ml.models.verify",
      ]);

      // Verify REQ-195: read-only actions expose via mcp.readOnly; write/manage actions opt in via thermy.exposed
      const readOnlyNames = new Set(["ml.models.list", "ml.models.get", "ml.models.resolve"]);
      const writeManageNames = new Set([
        "ml.models.pin",
        "ml.models.unpin",
        "ml.models.prewarm",
        "ml.models.verify",
        "ml.models.prune",
        "ml.models.scan",
      ]);
      for (const action of door.listActions()) {
        if (!action.name.startsWith("ml.models.")) continue;
        const thermyMeta = (action as { thermy?: { exposed?: boolean } }).thermy;
        if (readOnlyNames.has(action.name)) {
          assert.equal(action.mcp?.readOnly, true, `${action.name} must be mcp.readOnly`);
          assert.equal(
            thermyMeta,
            undefined,
            `${action.name} does not need explicit thermy opt-in`,
          );
        } else if (writeManageNames.has(action.name)) {
          assert.notEqual(action.mcp?.readOnly, true, `${action.name} must not be mcp.readOnly`);
          assert.equal(thermyMeta?.exposed, true, `${action.name} must set thermy.exposed = true`);
        }
      }

      const authOwner = { principalId: "owner", grant: OWNER_GRANT, nowMs: Date.now() };
      const authDelegate = {
        principalId: "token:delegate",
        grant: DELEGATE_GRANT,
        nowMs: Date.now(),
      };

      // 1. resolve
      const resolved = (await door.execute(
        "ml.models.resolve",
        { sourceKind: "huggingface", repoId: "Qwen/Qwen2.5-7B-GGUF" },
        authDelegate,
      )) as { commitSha: string; format: string };
      assert.equal(resolved.commitSha, COMMIT_A);
      assert.equal(resolved.format, "gguf");

      // 2. pin (with idempotencyKey + prewarm)
      const pinned1 = (await door.execute(
        "ml.models.pin",
        {
          slug: "ml/qwen2.5-7b",
          sourceKind: "huggingface",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          prewarmMachineIds: ["m-gpu-1"],
          idempotencyKey: "pin-idem-1",
        },
        authDelegate,
      )) as { model: { slug: string; revision: string }; prewarmJobIds: string[] };
      assert.equal(pinned1.model.slug, "ml/qwen2.5-7b");
      assert.equal(pinned1.model.revision, COMMIT_A);
      assert.equal(pinned1.prewarmJobIds.length, 1);
      assert.equal(dispatchedOps[0]?.op, "prewarm");
      assert.equal(dispatchedOps[0]?.hasPrepToken, true);
      assert.equal(pinned1.prewarmJobIds[0], dispatchedOps[0]?.jobId);

      // Verify prewarm prepToken is bound to the exact dispatched jobId (verified via broker/manifest!)
      const manifestRoute = host.routes.get(
        "POST /v1/plugins/machinelearning-models/broker/manifest",
      );
      assert.ok(manifestRoute);
      const prewarmManifestRes = await manifestRoute.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/broker/manifest",
        headers: { authorization: `Bearer ${dispatchedOps[0]?.prepToken}` },
        query: {},
        body: {
          jobId: dispatchedOps[0]?.jobId,
          machineId: "m-gpu-1",
          slug: "ml/qwen2.5-7b",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          revision: COMMIT_A,
        },
        signal: new AbortController().signal,
      });
      assert.equal(prewarmManifestRes.status, 200);
      assert.equal((prewarmManifestRes.body as { commitSha: string }).commitSha, COMMIT_A);

      // Verify generic ArtifactPrepTokenProvider minting & revocation via PluginHost
      const hostTok = await host.issueArtifactPrepToken("machinelearning-models", {
        jobId: "job-exp-99",
        machineId: "m-gpu-1",
        mounts: [
          {
            artifact: "ml/qwen2.5-7b",
            target: "/models/qwen2.5-7b",
            provider: "machinelearning-models",
            source: "hf:Qwen/Qwen2.5-7B-GGUF",
          },
        ],
      });
      assert.ok(hostTok?.startsWith("thm_ml_"));
      const hostManifestRes = await manifestRoute.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/broker/manifest",
        headers: { authorization: `Bearer ${hostTok}` },
        query: {},
        body: {
          jobId: "job-exp-99",
          machineId: "m-gpu-1",
          slug: "ml/qwen2.5-7b",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          revision: COMMIT_A,
        },
        signal: new AbortController().signal,
      });
      assert.equal(hostManifestRes.status, 200);
      await host.revokeArtifactPrepTokensForJob("job-exp-99");
      await assert.rejects(
        () =>
          Promise.resolve(
            manifestRoute.handler({
              method: "POST",
              path: "/v1/plugins/machinelearning-models/broker/manifest",
              headers: { authorization: `Bearer ${hostTok}` },
              query: {},
              body: {
                jobId: "job-exp-99",
                machineId: "m-gpu-1",
                slug: "ml/qwen2.5-7b",
                repoId: "Qwen/Qwen2.5-7B-GGUF",
                revision: COMMIT_A,
              },
              signal: new AbortController().signal,
            }),
          ),
        (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
      );

      // Idempotent replay returns same model without re-dispatching
      const pinned2 = (await door.execute(
        "ml.models.pin",
        {
          slug: "ml/qwen2.5-7b",
          sourceKind: "huggingface",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          idempotencyKey: "pin-idem-1",
        },
        authDelegate,
      )) as { model: { slug: string }; prewarmJobIds: string[] };
      assert.equal(pinned2.model.slug, "ml/qwen2.5-7b");
      assert.equal(pinned2.prewarmJobIds.length, 0);

      // 3. list & 4. get
      const listed = (await door.execute("ml.models.list", {}, authOwner)) as {
        items: Array<{ slug: string }>;
        cacheSummary: { pinnedCount: number };
      };
      assert.equal(listed.items.length, 1);
      assert.equal(listed.cacheSummary.pinnedCount, 1);

      const got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, authOwner)) as {
        model: { slug: string };
        files: Array<{ path: string }>;
      };
      assert.equal(got.files.length, 2);

      // Heartbeat updates presence with activeRuns: 1
      await host.emitEvent({
        type: "machine.heartbeat",
        machineId: "m-gpu-1",
        devices: [],
        activeJobs: ["job-active-1"],
        runtimeCapabilities: { artifactStorage: "container_volume" },
        artifacts: [
          {
            name: "ml/qwen2.5-7b",
            kind: "volume",
            sizeBytes: 4224,
            available: true,
            provider: "machinelearning-models",
            source: "cached",
            storageTarget: "container_volume",
            format: "gguf",
            activeRuns: 1,
          },
        ],
      });

      // 5. prewarm, 6. verify, 7. prune (reports skippedActiveSlugs), 8. scan
      await door.execute(
        "ml.models.prewarm",
        { slug: "ml/qwen2.5-7b", machineIds: ["m-gpu-2"] },
        authOwner,
      );
      await door.execute(
        "ml.models.verify",
        { slug: "ml/qwen2.5-7b", machineId: "m-gpu-1" },
        authOwner,
      );
      const pruneRes = (await door.execute(
        "ml.models.prune",
        { machineId: "m-gpu-1", slug: "ml/qwen2.5-7b" },
        authOwner,
      )) as { skippedActiveSlugs?: string[] };
      assert.deepEqual(pruneRes.skippedActiveSlugs, ["ml/qwen2.5-7b"]);
      await door.execute("ml.models.scan", { machineId: "m-gpu-1" }, authOwner);

      // 9. unpin with pruneMachines blocked while activeRuns > 0
      const unpinBlocked = (await door.execute(
        "ml.models.unpin",
        { slug: "ml/qwen2.5-7b", pruneMachines: true },
        authOwner,
      )) as { blockedByActiveRuns?: string[] };
      assert.deepEqual(unpinBlocked.blockedByActiveRuns, ["m-gpu-1"]);

      // Once activeRuns drops to 0, unpin deletes cleanly
      await host.emitEvent({
        type: "machine.heartbeat",
        machineId: "m-gpu-1",
        devices: [],
        activeJobs: [],
        runtimeCapabilities: { artifactStorage: "container_volume" },
        artifacts: [
          {
            name: "ml/qwen2.5-7b",
            kind: "volume",
            sizeBytes: 4224,
            available: true,
            provider: "machinelearning-models",
            source: "cached",
            storageTarget: "container_volume",
            format: "gguf",
            activeRuns: 0,
          },
        ],
      });
      const unpinOk = (await door.execute(
        "ml.models.unpin",
        { slug: "ml/qwen2.5-7b", pruneMachines: true },
        authOwner,
      )) as { unpinned: boolean; blockedByActiveRuns?: string[] };
      assert.equal(unpinOk.unpinned, true);
      assert.equal(unpinOk.blockedByActiveRuns, undefined);

      await assert.rejects(
        () => door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, authOwner),
        (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
      );
    } finally {
      await sql.end();
    }
  });

  test("bootstrap extension exposes strictly read-only tools (writes === false) and normalizes mounts", async () => {
    const sql = await createTestPgSql();
    try {
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
      });
      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const exts = host.getBootstrapExtensions();
      assert.equal(exts.length, 1);
      const ext = exts[0];
      assert.ok(ext);
      assert.equal(ext.id, "machinelearning-models");

      const prompt = await ext.getPromptSection?.({ runId: "r1", mode: "hill_climb" });
      assert.ok(prompt?.includes("ml_resolve_hf_model"));

      const tools = (await ext.getTools?.({ runId: "r1", mode: "hill_climb" })) ?? [];
      assert.equal(tools.length, 2);
      for (const tool of tools) {
        assert.equal(tool.writes, false);
        assert.equal(tool.idempotent, true);
      }

      const resolveTool = tools.find((t) => t.name === "ml_resolve_hf_model");
      assert.ok(resolveTool);
      const resolved = (await resolveTool.execute(
        { repoId: "Qwen/Qwen2.5-7B-GGUF" },
        { signal: new AbortController().signal, callId: "c1" },
      )) as { revision: string; recommendedMount: { provider: string; target: string } };
      assert.equal(resolved.revision, COMMIT_A);
      assert.equal(resolved.recommendedMount.provider, "machinelearning-models");
      assert.ok(resolved.recommendedMount.target.startsWith("/models/"));

      const norm = await ext.normalizeProposedMount?.({
        artifact: "ml/qwen2.5-7b",
        target: "/models/qwen",
        source: "https://huggingface.co/Qwen/Qwen2.5-7B-GGUF",
      });
      assert.equal(norm?.provider, "machinelearning-models");
      assert.equal(norm?.source, "hf:Qwen/Qwen2.5-7B-GGUF");
      assert.equal(norm?.env, "MODEL_PATH");

      // Non-ML mount stays untouched
      const nonMl = await ext.normalizeProposedMount?.({
        artifact: "datasets/bench",
        target: "/data/bench",
        provider: "artifact-s3",
        source: "s3://bucket/bench",
      });
      assert.equal(nonMl?.provider, "artifact-s3");
      assert.equal(nonMl?.source, "s3://bucket/bench");
    } finally {
      await sql.end();
    }
  });

  test("UI module serves /ui.js and registers all 5 slots cleanly", async () => {
    const sql = await createTestPgSql();
    try {
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
      });
      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const uiRoute = host.routes.get("GET /v1/plugins/machinelearning-models/ui.js");
      assert.ok(uiRoute);
      assert.equal(uiRoute.auth, "public");
      const res = await uiRoute.handler({
        method: "GET",
        path: "/v1/plugins/machinelearning-models/ui.js",
        headers: {},
        query: {},
        signal: new AbortController().signal,
      });
      assert.equal(res.status, 200);
      assert.ok(String(res.headers?.["content-type"]).includes("text/javascript"));
      assert.ok(
        typeof res.body === "string" && res.body.includes("registerMachineLearningModelsUi"),
      );

      // Verify registerMachineLearningModelsUi registers 1 nav tab + 4 slots
      const tabs: unknown[] = [];
      const slots: Array<{ slot: string }> = [];
      const dispose = registerMachineLearningModelsUi({
        React: { createElement: () => null },
        magnesium: { parts: {}, primitives: {} },
        registerTab: (t: unknown) => {
          tabs.push(t);
          return () => {};
        },
        registerSlot: (s: { slot: string }) => {
          slots.push(s);
          return () => {};
        },
      });
      assert.equal(tabs.length, 1);
      assert.deepEqual(
        slots.map((s) => s.slot),
        ["runtime.artifacts", "compute.machine.summary", "compute.machine.detail", "setup.section"],
      );
      dispose();

      assert.equal(formatModelBytes(4096), "4.00 KiB");
      const mount = buildMlMountSpec({
        slug: "ml/demo",
        source: "hf:org/demo",
        revision: COMMIT_A,
      });
      assert.equal(mount.provider, "machinelearning-models");
      assert.equal(mount.target, "/models/demo");

      // Provided API exposes prep token issuer and revoker
      let api: MachineLearningModelsProvidedApi | null = null;
      await host.load({
        manifest: {
          name: "ml-reader-test",
          version: "1.0.0",
          description: "reads provided API",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup(t) {
          api = t.need<MachineLearningModelsProvidedApi>("machinelearning-models");
        },
      });
      assert.ok(api !== null);
      const issued = (api as MachineLearningModelsProvidedApi).issuePrepToken({
        jobId: "j1",
        machineId: "m1",
        artifactSlugs: ["ml/demo"],
        commitShas: [COMMIT_A],
      });
      assert.ok(issued.token.startsWith("thm_ml_"));
      await host.emitEvent({ type: "job.finished", machineId: "m1", jobId: "j1", outcome: "ok" });
      assert.equal((api as MachineLearningModelsProvidedApi).revokePrepToken(issued.token), false);
    } finally {
      await sql.end();
    }
  });

  test("MED-02 & MED-08: prewarm aligns timeoutMs=3_600_000 with token TTL >= 3_660_000 and sweeps stale warming rows after 65m", async () => {
    const sql = await createTestPgSql();
    let nowMs = Date.parse("2026-12-06T00:00:00.000Z");
    const dispatched: Array<{
      op: string;
      machineId: string;
      jobId?: string;
      timeoutMs?: number;
      prepToken?: string;
    }> = [];
    try {
      const door = createDoorExecutor({
        handlers: {},
        installedPluginPrefixes: ["machinelearning-models"],
      });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
        registerPluginActions: (p, b) => door.registerPluginActions(p, b),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
        dispatchMachineArtifactOp: async (_plugin, req) => {
          const jobId = req.jobId ?? `job_pw_${dispatched.length + 1}`;
          dispatched.push({
            op: req.op,
            machineId: req.machineId,
            jobId,
            timeoutMs: req.timeoutMs,
            prepToken: req.prepToken,
          });
          return { jobId, machineId: req.machineId, queued: true };
        },
      });
      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
        now: () => nowMs,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const auth = { principalId: "owner", grant: OWNER_GRANT, nowMs };
      await door.execute(
        "ml.models.pin",
        { slug: "ml/qwen2.5-7b", sourceKind: "huggingface", repoId: "Qwen/Qwen2.5-7B-GGUF" },
        auth,
      );
      await door.execute(
        "ml.models.prewarm",
        { slug: "ml/qwen2.5-7b", machineIds: ["m-slow-1"] },
        auth,
      );

      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]?.timeoutMs, 3_600_000);
      assert.ok(dispatched[0]?.prepToken);

      // At +60m, both the prewarm token (TTL >= timeoutMs + 60s) AND the 'warming' row must still be alive!
      nowMs += 60 * 60_000;
      const manifestRoute = host.routes.get(
        "POST /v1/plugins/machinelearning-models/broker/manifest",
      );
      assert.ok(manifestRoute);
      const stillValid = await manifestRoute.handler({
        method: "POST",
        path: "/v1/plugins/machinelearning-models/broker/manifest",
        headers: { authorization: `Bearer ${dispatched[0]?.prepToken}` },
        query: {},
        body: {
          jobId: dispatched[0]?.jobId,
          machineId: "m-slow-1",
          slug: "ml/qwen2.5-7b",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          revision: COMMIT_A,
        },
        signal: new AbortController().signal,
      });
      assert.equal(stillValid.status, 200);

      await host.emitEvent({
        type: "machine.heartbeat",
        machineId: "m-slow-1",
        devices: [],
        activeJobs: [],
        artifacts: [],
      });
      let got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(
        got.machines.find((m) => m.machineId === "m-slow-1")?.status,
        "warming",
        "warming row must NOT be swept at 60m during an active 1h prewarm",
      );

      // Past 65m (+6m more = 66m total), stale 'warming' row MUST be swept on heartbeat!
      nowMs += 6 * 60_000;
      await host.emitEvent({
        type: "machine.heartbeat",
        machineId: "m-slow-1",
        devices: [],
        activeJobs: [],
        artifacts: [],
      });
      got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(
        got.machines.find((m) => m.machineId === "m-slow-1"),
        undefined,
        "stale warming row older than 65m must be cleared on heartbeat",
      );
    } finally {
      await sql.end();
    }
  });
});
