import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { createDoorExecutor } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import { createPluginHost, type PluginSql } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { createMachineLearningModelsPlugin } from "../src/index.ts";
import { organizeModelFiles, registerMachineLearningModelsUi } from "../ui/index.ts";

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

  test("compute.machine.summary and compute.machine.detail handle disabled provider, 0 MiB formatting, 1-click enable, and merged 409 upgrade callout", async () => {
    // Minimal deterministic VNode + hooks harness so we can inspect rendered elements AND trigger onClick
    // without pulling browser/DOM dependencies into plugin tests.
    type VNode = {
      type: unknown;
      props: Record<string, unknown>;
      children: unknown[];
    };
    const isVNode = (v: unknown): v is VNode =>
      Boolean(v && typeof v === "object" && "type" in v && "props" in v && "children" in v);

    let hookCursor = 0;
    const hookStates: unknown[] = [];
    const prevDeps: Array<readonly unknown[] | undefined> = [];
    const pendingEffects: Array<() => void> = [];

    const FakeReact = {
      Fragment: Symbol("Fragment"),
      createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
        return { type, props: props ?? {}, children: children.flat(Infinity) };
      },
      useState<T>(init: T | (() => T)) {
        const idx = hookCursor++;
        if (!(idx in hookStates)) {
          hookStates[idx] = typeof init === "function" ? (init as () => T)() : init;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          hookStates[idx] =
            typeof next === "function" ? (next as (prev: T) => T)(hookStates[idx] as T) : next;
        };
        return [hookStates[idx] as T, setState] as const;
      },
      useEffect(fn: () => void, deps?: readonly unknown[]) {
        const idx = hookCursor++;
        const old = prevDeps[idx];
        const changed =
          !deps || !old || deps.length !== old.length || deps.some((d, i) => !Object.is(d, old[i]));
        if (changed) {
          prevDeps[idx] = deps;
          pendingEffects.push(fn);
        }
      },
    };

    const CalloutSym = Symbol("M.Callout");
    const CopyIdSym = Symbol("M.CopyId");
    const ButtonSym = Symbol("P.Button");
    const slots = new Map<string, (ctx: unknown) => VNode>();

    const dispose = registerMachineLearningModelsUi({
      React: FakeReact,
      magnesium: {
        parts: { Callout: CalloutSym, CopyId: CopyIdSym },
        primitives: { Button: ButtonSym },
      },
      registerTab: () => () => {},
      registerSlot: (s: { slot: string; render: (ctx: unknown) => VNode }) => {
        slots.set(s.slot, s.render);
        return () => {};
      },
    });

    const renderComp = (slotName: string, ctx: unknown): VNode => {
      const render = slots.get(slotName);
      assert.ok(render, `Missing registered slot ${slotName}`);
      const el = render(ctx);
      assert.equal(typeof el.type, "function");
      hookCursor = 0;
      pendingEffects.length = 0;
      const out = (el.type as (p: unknown) => VNode)(el.props);
      for (const eff of pendingEffects.splice(0)) eff();
      return out;
    };

    const resetHooks = () => {
      hookStates.length = 0;
      prevDeps.length = 0;
      pendingEffects.length = 0;
    };

    const collectAll = (node: unknown, out: VNode[] = []): VNode[] => {
      if (Array.isArray(node)) {
        for (const item of node) collectAll(item, out);
        return out;
      }
      if (!isVNode(node)) return out;
      out.push(node);
      if (node.props.action) collectAll(node.props.action, out);
      for (const c of node.children) collectAll(c, out);
      return out;
    };

    const textOf = (node: unknown): string => {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(textOf).join("");
      if (isVNode(node)) return node.children.map(textOf).join("");
      return "";
    };

    const origFetch = globalThis.fetch;
    try {
      // 1. compute.machine.summary: Provider off when disabled & 0 artifacts
      const summaryOff = renderComp("compute.machine.summary", {
        machine: {
          machineId: "m_cpu_01",
          name: "cpu-runner-01",
          status: "online",
          runtimeCapabilities: {
            artifactProviders: [],
            artifactCacheUsedBytes: 0,
            artifactCacheLimitBytes: 200 * 1024 ** 3,
          },
          artifacts: [],
        },
      });
      assert.equal(summaryOff.type, "span");
      assert.equal(summaryOff.props.className, "block truncate text-needs");
      assert.equal(textOf(summaryOff), "Provider off");

      // 2. compute.machine.summary: enabled + 0 B used avoids blank "· / 200 GiB" bug
      const summaryZeroUsed = renderComp("compute.machine.summary", {
        machine: {
          machineId: "m_cpu_01",
          name: "cpu-runner-01",
          status: "online",
          runtimeCapabilities: {
            artifactProviders: ["machinelearning-models"],
            artifactCacheUsedBytes: 0,
            artifactCacheLimitBytes: 200 * 1024 ** 3,
          },
          artifacts: [],
        },
      });
      assert.equal(summaryZeroUsed.props.className, "block truncate");
      assert.equal(textOf(summaryZeroUsed), "0 ML models · 0 MiB / 200 GiB");
      assert.doesNotMatch(textOf(summaryZeroUsed), /·\s*\//);

      // 3. compute.machine.detail: disabled provider disables Rescan/Prune and shows single Callout (not misleading empty div)
      resetHooks();
      let refreshed = 0;
      const disabledMachine = {
        machineId: "m_cpu_01",
        name: "cpu-runner-01",
        status: "online",
        runtimeCapabilities: {
          artifactStorage: "container_volume",
          artifactProviders: ["other-provider"],
          artifactPluginsLocked: false,
          artifactCacheUsedBytes: 0,
          artifactCacheLimitBytes: 200 * 1024 ** 3,
        },
        artifacts: [],
      };
      const detailOff = renderComp("compute.machine.detail", {
        machine: disabledMachine,
        onRefresh: () => {
          refreshed += 1;
        },
      });
      const offNodes = collectAll(detailOff);
      const offText = textOf(detailOff);
      assert.match(offText, /Provider off on runner/);
      assert.doesNotMatch(offText, /No ML models cached on/);

      const rescanBtn = offNodes.find((n) => n.type === ButtonSym && textOf(n) === "Rescan");
      const pruneBtn = offNodes.find((n) => n.type === ButtonSym && textOf(n) === "Prune unused");
      assert.equal(rescanBtn?.props.disabled, true);
      assert.equal(pruneBtn?.props.disabled, true);

      const offCallouts = offNodes.filter((n) => n.type === CalloutSym);
      assert.equal(offCallouts.length, 1, "Must render exactly one disabled-provider callout");
      assert.equal(offCallouts[0]?.props.tone, "needs");
      assert.equal(offCallouts[0]?.props.eyebrow, "Runner artifact provider disabled");
      assert.equal(offCallouts[0]?.props["data-testid"], "ml-provider-disabled-callout");

      const enableBtn = offNodes.find((n) => n.props["data-testid"] === "ml-enable-provider-btn");
      assert.ok(enableBtn);
      assert.equal(textOf(enableBtn), "Enable on cpu-runner-01");
      assert.equal(enableBtn.props.disabled, false);

      // 4. Clicking Enable sends PATCH with union of existing providers + machinelearning-models
      const requests: Array<{ url: string; method: string; body: unknown }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requests.push({
          url,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return new Response(
          JSON.stringify({
            machineId: "m_cpu_01",
            artifactPlugins: ["other-provider", "machinelearning-models"],
            updatedAt: "2026-12-30T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const flushAsync = () => new Promise<void>((r) => setImmediate(r));

      (enableBtn.props.onClick as () => void)();
      await flushAsync();
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.method, "PATCH");
      assert.equal(requests[0]?.url, "/v1/machines/m_cpu_01/artifact-plugins");
      assert.deepEqual(requests[0]?.body, {
        artifactPlugins: ["other-provider", "machinelearning-models"],
      });
      assert.equal(refreshed, 1);

      // 5. 409 upgrade required fetches /v1/system/updates when absent from error payload and merges into ONE callout with M.CopyId
      resetHooks();
      const upgradeCmd =
        "curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- --upgrade --version v1.0.0-alpha.4";
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/artifact-plugins")) {
          return new Response(
            JSON.stringify({
              error: {
                code: "CONFLICT",
                message:
                  'Runner "cpu-runner-01" is an older version; upgrade with join.sh --upgrade.',
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/v1/system/updates") {
          return new Response(JSON.stringify({ upgradeCommand: upgradeCmd }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      const beforeUpgrade = renderComp("compute.machine.detail", { machine: disabledMachine });
      const upBtn = collectAll(beforeUpgrade).find(
        (n) => n.props["data-testid"] === "ml-enable-provider-btn",
      );
      assert.ok(upBtn);
      (upBtn.props.onClick as () => void)();
      await flushAsync();

      const afterUpgrade = renderComp("compute.machine.detail", { machine: disabledMachine });
      const afterUpgradeNodes = collectAll(afterUpgrade);
      const upgradeCallouts = afterUpgradeNodes.filter((n) => n.type === CalloutSym);
      assert.equal(
        upgradeCallouts.length,
        1,
        "409 upgrade error must merge into ONE callout (zero duplicate stacked callouts)",
      );
      assert.equal(upgradeCallouts[0]?.props.tone, "needs");
      assert.equal(upgradeCallouts[0]?.props.eyebrow, "Runner upgrade required (409)");
      assert.equal(upgradeCallouts[0]?.props["data-testid"], "ml-provider-enable-error");
      assert.equal(upgradeCallouts[0]?.props.action, undefined);
      const copyNode = afterUpgradeNodes.find((n) => n.type === CopyIdSym);
      assert.ok(copyNode, "Upgrade callout must render M.CopyId for upgradeCommand");
      assert.equal(copyNode.props.id, upgradeCmd);

      // 5b. 409 upgrade error returning upgradeCommand in details skips extra /v1/system/updates fetch
      resetHooks();
      let updatesCalls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/v1/system/updates") updatesCalls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: "CONFLICT",
              message: "Runner requires join.sh --upgrade.",
              details: { upgradeCommand: upgradeCmd },
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      const beforeInlineUpgrade = renderComp("compute.machine.detail", {
        machine: disabledMachine,
      });
      const inlineUpBtn = collectAll(beforeInlineUpgrade).find(
        (n) => n.props["data-testid"] === "ml-enable-provider-btn",
      );
      assert.ok(inlineUpBtn);
      (inlineUpBtn.props.onClick as () => void)();
      await flushAsync();
      assert.equal(updatesCalls, 0);
      const afterInlineUpgrade = renderComp("compute.machine.detail", { machine: disabledMachine });
      assert.equal(collectAll(afterInlineUpgrade).filter((n) => n.type === CalloutSym).length, 1);
      assert.equal(
        collectAll(afterInlineUpgrade).find((n) => n.type === CopyIdSym)?.props.id,
        upgradeCmd,
      );

      // 5c. Non-upgrade enable error (e.g. 409 active jobs) merges into ONE wrong callout and keeps retry button
      resetHooks();
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: { code: "CONFLICT", message: "Active jobs hold mounts." },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        )) as typeof fetch;
      const beforeBusyErr = renderComp("compute.machine.detail", { machine: disabledMachine });
      const busyErrBtn = collectAll(beforeBusyErr).find(
        (n) => n.props["data-testid"] === "ml-enable-provider-btn",
      );
      assert.ok(busyErrBtn);
      (busyErrBtn.props.onClick as () => void)();
      await flushAsync();
      const afterBusyErr = renderComp("compute.machine.detail", { machine: disabledMachine });
      const busyErrCallouts = collectAll(afterBusyErr).filter((n) => n.type === CalloutSym);
      assert.equal(busyErrCallouts.length, 1);
      assert.equal(busyErrCallouts[0]?.props.tone, "wrong");
      assert.equal(busyErrCallouts[0]?.props.eyebrow, "Could not enable provider");
      assert.ok(busyErrCallouts[0]?.props.action, "Retry Enable button stays available");

      // 6. Locked host disables Enable button cleanly
      resetHooks();
      const lockedDetail = renderComp("compute.machine.detail", {
        machine: {
          ...disabledMachine,
          runtimeCapabilities: {
            ...disabledMachine.runtimeCapabilities,
            artifactPluginsLocked: true,
          },
        },
      });
      const lockedBtn = collectAll(lockedDetail).find(
        (n) => n.props["data-testid"] === "ml-enable-provider-btn",
      );
      assert.equal(lockedBtn?.props.disabled, true);
      assert.equal(textOf(lockedBtn), "Locked by host");

      // 7. Enabled provider hides disabled callout, enables Rescan, and shows 0 MiB / 200 GiB readout
      resetHooks();
      const detailOn = renderComp("compute.machine.detail", {
        machine: {
          ...disabledMachine,
          runtimeCapabilities: {
            ...disabledMachine.runtimeCapabilities,
            artifactProviders: ["machinelearning-models"],
          },
        },
      });
      const onNodes = collectAll(detailOn);
      assert.equal(
        onNodes.filter((n) => n.type === CalloutSym).length,
        0,
        "Healthy enabled state must render zero callouts",
      );
      assert.match(textOf(detailOn), /0 cached · 0 MiB \/ 200 GiB/);
      assert.match(textOf(detailOn), /No ML models cached on cpu-runner-01 yet/);
      assert.equal(
        onNodes.find((n) => n.type === ButtonSym && textOf(n) === "Rescan")?.props.disabled,
        false,
      );

      // 8. Source hygiene: zero colored left borders or raw Tailwind palette colors in ui/client.mjs
      const uiSrc = readFileSync(resolve(import.meta.dirname, "../ui/client.mjs"), "utf8");
      assert.doesNotMatch(uiSrc, /\bborder-[ls]-(?:needs|wrong|good|working|primary|brand-accent)/);
    } finally {
      globalThis.fetch = origFetch;
      dispose();
    }
  });

  test("machine.deleted event removes orphaned machine_models presence rows without touching other machines or pinned models", async () => {
    const sql = await createTestPgSql();
    try {
      const door = createDoorExecutor({
        handlers: {},
        installedPluginPrefixes: ["machinelearning-models"],
      });
      const host = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async (name) => {
          if (name === "machines.list") return { machines: [] } as never;
          throw new Error(`Unexpected action ${name}`);
        },
        registerPluginActions: (name, bindings) => door.registerPluginActions(name, bindings),
        unregisterPluginActions: (name) => door.unregisterPluginActions(name),
      });

      const plugin = createMachineLearningModelsPlugin({
        fetch: createFakeHfFetch(),
        resolveHost: PUBLIC_RESOLVE,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });
      const provided =
        host.getProvidedApi<import("../src/index.ts").MachineLearningModelsProvidedApi>(
          "machinelearning-models",
        );
      assert.ok(provided);

      await provided.store.upsertModel(
        {
          slug: "ml/qwen/qwen2-5-7b-gguf",
          sourceKind: "huggingface",
          repoId: "Qwen/Qwen2.5-7B-GGUF",
          revision: COMMIT_A,
          manifestDigest: `sha256:${SHA_A}`,
          format: "gguf",
          hasPickleWeights: false,
          gated: false,
          totalBytes: 5_025_112_064,
          defaultTarget: "/models/qwen",
          pinned: true,
        },
        [{ path: "qwen2.5-7b-q4_k_m.gguf", sizeBytes: 5_025_112_064, sha256: SHA_A, isLfs: true }],
      );
      await provided.store.upsertMachinePresence({
        machineId: "m-retired-1",
        slug: "ml/qwen/qwen2-5-7b-gguf",
        source: "cached",
        storageTarget: "container_volume",
        status: "verified",
        sizeBytes: 5_025_112_064,
      });
      await provided.store.upsertMachinePresence({
        machineId: "m-retired-1",
        slug: "ml/local/local-only",
        source: "local",
        storageTarget: "runner_host",
        status: "verified",
        sizeBytes: 123_456,
      });
      await provided.store.upsertMachinePresence({
        machineId: "m-keep-2",
        slug: "ml/qwen/qwen2-5-7b-gguf",
        source: "cached",
        storageTarget: "container_volume",
        status: "verified",
        sizeBytes: 5_025_112_064,
      });

      assert.equal((await provided.store.listMachinePresence("m-retired-1")).length, 2);
      assert.equal((await provided.store.listMachinePresence("m-keep-2")).length, 1);

      await host.emitEvent({
        type: "machine.deleted",
        machineId: "m-retired-1",
        reason: "decommissioned",
      });

      assert.equal((await provided.store.listMachinePresence("m-retired-1")).length, 0);
      assert.equal((await provided.store.listMachinePresence("m-keep-2")).length, 1);

      const listed = (await door.execute(
        "ml.models.list",
        {},
        { principalId: "owner", grant: OWNER_GRANT, nowMs: Date.now() },
      )) as {
        items: Array<{ slug: string; machines: Array<{ machineId: string }> }>;
      };
      assert.equal(
        listed.items.some((i) => i.slug === "ml/local/local-only"),
        false,
        "local-only ghost model from deleted machine must vanish from ml.models.list",
      );
      const pinned = listed.items.find((i) => i.slug === "ml/qwen/qwen2-5-7b-gguf");
      assert.ok(pinned, "pinned model record must survive machine deletion");
      assert.deepEqual(
        pinned.machines.map((m) => m.machineId),
        ["m-keep-2"],
      );
    } finally {
      await sql.end();
    }
  });
});
