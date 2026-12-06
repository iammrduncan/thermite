import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { createDoorExecutor } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import { createPluginHost, type PluginSql } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { createMachineLearningModelsPlugin } from "../src/index.ts";
import { organizeModelFiles } from "../ui/index.ts";

type Row = Record<string, unknown>;
type TestSql = PluginSql & {
  unsafe: NonNullable<PluginSql["unsafe"]>;
  end(): Promise<void>;
};

const COMMIT_A = "7a3f9c2e1b8d4a0f6c5e3d2b1a9f8e7d6c5b4a3f";
const SHA_A = "a".repeat(64);
const PUBLIC_RESOLVE = async () => ["203.0.113.10"];

const OWNER_GRANT = createGrantFromProfile({
  id: "session:owner-ml-sync",
  label: "owner",
  principalKind: "owner_session",
  profile: "owner",
  grantedBy: "owner",
});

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
  return (async (input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/models/Qwen/Qwen2.5-7B-GGUF/revision/")) {
      return new Response(JSON.stringify({ sha: COMMIT_A, gated: false, private: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes(`/api/models/Qwen/Qwen2.5-7B-GGUF/tree/${COMMIT_A}`)) {
      return new Response(
        JSON.stringify([
          {
            type: "file",
            path: "qwen2.5-7b-q4_k_m.gguf",
            size: 5_025_112_064,
            lfs: { oid: SHA_A, size: 5_025_112_064 },
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

describe("machinelearning-models presence reconciliation, warming cleanup & file organizer", () => {
  test("reconciles live machines.list artifacts on startup and ignores non-ML artifacts", async () => {
    const sql = await createTestPgSql();
    try {
      const door = createDoorExecutor({
        handlers: {},
        installedPluginPrefixes: ["machinelearning-models"],
      });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async (name) => {
          if (name === "machines.list") {
            return {
              machines: [
                {
                  machineId: "m-gpu-1",
                  name: "gpu-node-01",
                  status: "online",
                  wallPlugin: "wall-container",
                  wallVersion: "1.0.0",
                  wallPassed: true,
                  devices: [],
                  runtimeCapabilities: { artifactStorage: "container_volume" },
                  artifacts: [
                    {
                      name: "ml/qwen2.5-7b",
                      kind: "volume",
                      provider: "machinelearning-models",
                      source: "cached",
                      storageTarget: "container_volume",
                      sizeBytes: 5_025_112_064,
                      available: true,
                      format: "gguf",
                      activeRuns: 1,
                    },
                    {
                      name: "datasets/bench",
                      kind: "file",
                      sizeBytes: 1024,
                      available: true,
                    },
                  ],
                },
              ],
            } as never;
          }
          throw new Error(`unexpected action ${name}`);
        },
        registerPluginActions: (p, b) => door.registerPluginActions(p, b),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
      });

      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const auth = { principalId: "owner", grant: OWNER_GRANT, nowMs: Date.now() };
      const listed = (await door.execute("ml.models.list", {}, auth)) as {
        items: Array<{
          slug: string;
          machines: Array<{ machineId: string; status: string; sizeBytes: number }>;
          activeRunCount: number;
        }>;
        cacheSummary: { totalCachedBytes: number; activeRunCount: number };
      };

      assert.equal(listed.items.length, 1);
      assert.equal(listed.items[0]?.slug, "ml/qwen2.5-7b");
      assert.equal(listed.items[0]?.machines.length, 1);
      assert.equal(listed.items[0]?.machines[0]?.machineId, "m-gpu-1");
      assert.equal(listed.items[0]?.machines[0]?.status, "verified");
      assert.equal(listed.items[0]?.activeRunCount, 1);
      assert.equal(listed.cacheSummary.totalCachedBytes, 5_025_112_064);
      assert.equal(listed.cacheSummary.activeRunCount, 1);
    } finally {
      await sql.end();
    }
  });

  test("reconciles via callerGrant on ml.models.list when startup has no pluginGrant, preserves cached rows on empty heartbeat, and clears failed/expired warming rows", async () => {
    const sql = await createTestPgSql();
    let nowMs = Date.parse("2026-12-06T00:00:00.000Z");
    let liveMachines: Array<{
      machineId: string;
      runtimeCapabilities?: { artifactStorage?: "container_volume" | "runner_host" };
      artifacts?: Array<Record<string, unknown>>;
    }> = [
      {
        machineId: "m-gpu-1",
        runtimeCapabilities: { artifactStorage: "container_volume" },
        artifacts: [
          {
            name: "ml/qwen2.5-7b",
            kind: "volume",
            provider: "machinelearning-models",
            source: "cached",
            sizeBytes: 4_000_000_000,
            available: true,
            format: "gguf",
          },
          {
            name: "ml/local/ephemeral",
            kind: "dir",
            provider: "machinelearning-models",
            source: "local",
            storageTarget: "runner_host",
            sizeBytes: 1_000_000,
            available: true,
            format: "safetensors",
          },
        ],
      },
    ];
    let prewarmMode: "queue" | "fail_sync" | "throw" = "queue";

    try {
      const door = createDoorExecutor({
        handlers: {},
        installedPluginPrefixes: ["machinelearning-models"],
      });
      const activeGrants = new Set<PolicyGrant>();
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        verifyGrant: (g) => activeGrants.has(g),
        callAction: async (name, _input, grant) => {
          if (!grant) throw new ThermiteError("UNAUTHORIZED", "Plugin grant required.");
          if (name === "machines.list") return { machines: liveMachines } as never;
          throw new Error(`unexpected action ${name}`);
        },
        registerPluginActions: (p, bindings) =>
          door.registerPluginActions(
            p,
            bindings.map((b) => ({
              def: b.def,
              handler: async (inp, ctx) => {
                activeGrants.add(ctx.grant);
                try {
                  return await b.handler(inp, ctx);
                } finally {
                  activeGrants.delete(ctx.grant);
                }
              },
            })),
          ),
        unregisterPluginActions: (p) => door.unregisterPluginActions(p),
        dispatchMachineArtifactOp: async (_plugin, req) => {
          if (prewarmMode === "throw") {
            throw new ThermiteError("CONFLICT", "Machine offline");
          }
          if (prewarmMode === "fail_sync") {
            return {
              jobId: req.jobId ?? "job_fail_sync",
              machineId: req.machineId,
              queued: false,
              outcome: "timeout",
            };
          }
          return { jobId: req.jobId ?? "job_warm_1", machineId: req.machineId, queued: true };
        },
      });

      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
        now: () => nowMs,
      });
      // Startup has no pluginGrant -> must succeed cleanly without throwing
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const auth = { principalId: "owner", grant: OWNER_GRANT, nowMs };
      await door.execute(
        "ml.models.pin",
        { slug: "ml/qwen2.5-7b", sourceKind: "huggingface", repoId: "Qwen/Qwen2.5-7B-GGUF" },
        auth,
      );

      // ml.models.list reconciles live machines using ctx.grant
      const listed1 = (await door.execute("ml.models.list", {}, auth)) as {
        items: Array<{ slug: string; machines: Array<{ machineId: string; status: string }> }>;
        cacheSummary: { totalCachedBytes: number };
      };
      const qwen1 = listed1.items.find((i) => i.slug === "ml/qwen2.5-7b");
      assert.equal(qwen1?.machines.length, 1);
      assert.equal(qwen1?.machines[0]?.status, "verified");
      assert.equal(listed1.cacheSummary.totalCachedBytes, 4_000_000_000);

      // Empty first heartbeat after runner restart must preserve existing `cached` row (HIGH-07)
      // while removing vanished `local` rows
      liveMachines = [{ machineId: "m-gpu-1", artifacts: [] }];
      await host.emitEvent({
        type: "machine.heartbeat",
        machineId: "m-gpu-1",
        devices: [],
        activeJobs: [],
        artifacts: [],
      });
      const listedAfterEmpty = (await door.execute("ml.models.list", {}, auth)) as {
        items: Array<{ slug: string; machines: Array<{ machineId: string; status: string }> }>;
        cacheSummary: { totalCachedBytes: number };
      };
      const qwenAfterEmpty = listedAfterEmpty.items.find((i) => i.slug === "ml/qwen2.5-7b");
      assert.equal(qwenAfterEmpty?.machines.length, 1);
      assert.equal(listedAfterEmpty.cacheSummary.totalCachedBytes, 4_000_000_000);
      assert.equal(
        listedAfterEmpty.items.some((i) => i.slug === "ml/local/ephemeral"),
        false,
      );

      // Async prewarm marks 'warming', then failed job.finished clears 'warming' row
      prewarmMode = "queue";
      const pw = (await door.execute(
        "ml.models.prewarm",
        { slug: "ml/qwen2.5-7b", machineIds: ["m-gpu-2"] },
        auth,
      )) as { jobs: Array<{ machineId: string; jobId: string }> };
      const prewarmJobId = pw.jobs[0]?.jobId ?? "";
      assert.ok(prewarmJobId);

      let got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(got.machines.find((m) => m.machineId === "m-gpu-2")?.status, "warming");

      await host.emitEvent({
        type: "job.finished",
        machineId: "m-gpu-2",
        jobId: prewarmJobId,
        outcome: "timeout",
      });
      got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(
        got.machines.find((m) => m.machineId === "m-gpu-2"),
        undefined,
      );

      // Immediate non-ok outcome or thrown dispatch leaves zero 'warming' row
      prewarmMode = "fail_sync";
      await door.execute(
        "ml.models.prewarm",
        { slug: "ml/qwen2.5-7b", machineIds: ["m-gpu-3"] },
        auth,
      );
      got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(
        got.machines.find((m) => m.machineId === "m-gpu-3"),
        undefined,
      );

      prewarmMode = "throw";
      await assert.rejects(() =>
        door.execute("ml.models.prewarm", { slug: "ml/qwen2.5-7b", machineIds: ["m-gpu-3"] }, auth),
      );

      // Abandoned warming row survives within the 60m prewarm window and expires past 65m
      prewarmMode = "queue";
      await door.execute(
        "ml.models.prewarm",
        { slug: "ml/qwen2.5-7b", machineIds: ["m-gpu-4"] },
        auth,
      );
      liveMachines = [{ machineId: "m-gpu-4", artifacts: [] }];
      nowMs += 16 * 60_000;
      got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(got.machines.find((m) => m.machineId === "m-gpu-4")?.status, "warming");
      nowMs += 50 * 60_000;
      got = (await door.execute("ml.models.get", { slug: "ml/qwen2.5-7b" }, auth)) as {
        machines: Array<{ machineId: string; status: string }>;
      };
      assert.equal(
        got.machines.find((m) => m.machineId === "m-gpu-4"),
        undefined,
      );
    } finally {
      await sql.end();
    }
  });

  test("organizeModelFiles sorts weights first (sizeBytes DESC), pushes dotfiles last, and collapses multi-shard sequences", () => {
    const GIB = 1024 ** 3;
    const result = organizeModelFiles([
      { path: ".gitattributes", sizeBytes: 1500 },
      { path: "README.md", sizeBytes: 12_000 },
      { path: "config.json", sizeBytes: 820 },
      { path: "model-00003-of-00004.safetensors", sizeBytes: 4.5 * GIB },
      { path: "model-00001-of-00004.safetensors", sizeBytes: 4.9 * GIB },
      { path: "model-00004-of-00004.safetensors", sizeBytes: 1.2 * GIB },
      { path: "model-00002-of-00004.safetensors", sizeBytes: 4.8 * GIB },
      { path: "mmproj-model-f16.gguf", sizeBytes: 600 * 1024 * 1024 },
      { path: "single-00001-of-00001.safetensors", sizeBytes: 100 * 1024 * 1024 },
      { path: ".gitignore", sizeBytes: 400 },
      { path: "tokenizer.json", sizeBytes: 9_000_000 },
    ]);

    // 4-shard sequence collapses cleanly in ascending shard order; 1-shard stays standalone
    assert.equal(result.shardGroups.length, 1);
    const grp = result.shardGroups[0];
    assert.ok(grp);
    assert.equal(grp.files.length, 4);
    assert.deepEqual(
      grp.files.map((f) => f.path),
      [
        "model-00001-of-00004.safetensors",
        "model-00002-of-00004.safetensors",
        "model-00003-of-00004.safetensors",
        "model-00004-of-00004.safetensors",
      ],
    );
    assert.match(grp.label, /^4 weight shards · /);

    // Standalone list: weights first (sizeBytes DESC), regular configs next (sizeBytes DESC), dotfiles last
    assert.deepEqual(
      result.files.map((f) => f.path),
      [
        "mmproj-model-f16.gguf",
        "single-00001-of-00001.safetensors",
        "tokenizer.json",
        "README.md",
        "config.json",
        ".gitattributes",
        ".gitignore",
      ],
    );
    assert.equal(result.files[0]?.isWeight, true);
    assert.equal(result.files[2]?.isWeight, false);

    // allSorted retains every file with heaviest weights at the top for search
    assert.equal(result.allSorted.length, 11);
    assert.equal(result.allSorted[0]?.path, "model-00001-of-00004.safetensors");
    assert.equal(result.allSorted.at(-1)?.path, ".gitignore");
  });

  test("plugin compiled-CSS check helper parses Tailwind v4 selectors, catches dead classes, and passes on repo bundles", async () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const mod = (await import(
      pathToFileURL(resolve(repoRoot, "scripts/checks/plugin-ui-css.mjs")).href
    )) as {
      extractCompiledCssClasses: (css: string) => Set<string>;
      extractStaticClassTokens: (src: string) => Array<{ token: string; line: number }>;
      findCompiledThemeCss: (root: string) => string | null;
      checkPluginUiCss: (root: string) => {
        ok: boolean;
        missing: Array<{ file: string; line: number; token: string }>;
      };
    };

    const sampleCss = `
      @layer utilities {
        .bg-muted\\/60 { background: var(--muted); }
        .hover\\:bg-muted\\/60:hover { background: var(--muted); }
        .max-h-\\[380px\\] { max-height: 380px; }
        .shadow-\\[inset_2px_0_0_var\\(--brand-accent\\)\\] { box-shadow: inset 2px 0 0 var(--brand-accent); }
        .h-7\\.5 { height: 1.875rem; }
        .\\[\\&_select\\]\\:h-7\\.5 select { height: 1.875rem; }
      }
    `;
    const compiled = mod.extractCompiledCssClasses(sampleCss);
    assert.equal(compiled.has("bg-muted/60"), true);
    assert.equal(compiled.has("hover:bg-muted/60"), true);
    assert.equal(compiled.has("max-h-[380px]"), true);
    assert.equal(compiled.has("shadow-[inset_2px_0_0_var(--brand-accent)]"), true);
    assert.equal(compiled.has("h-7.5"), true);
    assert.equal(compiled.has("[&_select]:h-7.5"), true);

    const sampleJs = `
      const ROW_CLS = "hover:bg-muted/60";
      const div = (className, ...c) => h("div", { className }, ...c);
      const a = h("tr", { className: \`\${ROW_CLS} \${st === "verified" ? "bg-muted/60" : "text-ink"}\` });
      const b = div("max-h-[380px] bg-surface", "x");
    `;
    const tokens = mod.extractStaticClassTokens(sampleJs).map((t) => t.token);
    assert.equal(
      tokens.includes("verified"),
      false,
      "ternary condition must not be treated as CSS class",
    );
    assert.equal(tokens.includes("hover:bg-muted/60"), true);
    assert.equal(tokens.includes("bg-muted/60"), true);
    assert.equal(tokens.includes("max-h-[380px]"), true);
    assert.equal(tokens.includes("text-ink"), true);
    assert.equal(tokens.includes("bg-surface"), true);

    // When packages/ui/dist/assets/theme-*.css is present, all repo plugin bundles must have 0 missing classes
    if (mod.findCompiledThemeCss(repoRoot)) {
      const check = mod.checkPluginUiCss(repoRoot);
      assert.deepEqual(check.missing, []);
      assert.equal(check.ok, true);
    }
  });
});
