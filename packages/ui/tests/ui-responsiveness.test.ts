import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { build as buildVite, createServer, type ViteDevServer } from "vite";
import { computeVirtualRange } from "../../design-system/src/hooks/use-virtual-list.ts";
import type * as AppMod from "../src/App.tsx";
import {
  classifyRunRefreshDomain,
  createInitialThreadState,
  createThreadDedupStore,
  MAX_DEDUP_KEYS,
  reduceLiveBatch,
  reduceLiveMessage,
} from "../src/app/agentThreadReducer.ts";
import type * as Api from "../src/app/api.ts";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import {
  createQueryCache,
  getClientQueryCache,
  isAbortError,
  stableQueryKey,
} from "../src/app/query-cache.ts";
import { createRunLiveStore } from "../src/app/useRunLiveStream.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeRunSummary(
  overrides: Partial<Api.RunSummary> & { runId: string; status: Api.RunStatus },
): Api.RunSummary {
  return {
    campaignId: `camp_${overrides.runId}`,
    campaignName: `Campaign ${overrides.runId}`,
    mode: "hill_climb",
    live: true,
    createdAt: "2026-12-29T00:00:00.000Z",
    attemptsCount: 0,
    promotedCount: 0,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 0,
    ...overrides,
  };
}

describe("M3 UI responsiveness invariants", () => {
  let vite: ViteDevServer;
  let appMod: typeof AppMod;
  let bridgeMod: typeof PluginBridgeMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    bridgeMod = (await vite.ssrLoadModule("/src/app/plugin-bridge.ts")) as typeof PluginBridgeMod;
    const partsMod = (await vite.ssrLoadModule("@iammrduncan/magnesium/parts")) as {
      useVirtualList?: unknown;
      computeVirtualRange?: unknown;
    };
    assert.equal(typeof partsMod.useVirtualList, "function");
    assert.equal(typeof partsMod.computeVirtualRange, "function");
  });

  after(async () => {
    await vite?.close();
  });

  it("selectSidebarRuns filters archived runs (0 archived leak), sorts active-first, and caps at 8", () => {
    const runs: Api.RunSummary[] = [
      makeRunSummary({
        runId: "r_arch_1",
        status: "running",
        archivedAt: "2026-12-28T10:00:00.000Z",
      }),
      makeRunSummary({
        runId: "r_arch_2",
        status: "completed",
        archivedAt: "2026-12-28T11:00:00.000Z",
      }),
      makeRunSummary({ runId: "r_closed_1", status: "closed" }),
      makeRunSummary({ runId: "r_comp_1", status: "completed" }),
      makeRunSummary({ runId: "r_run_1", status: "running" }),
      makeRunSummary({ runId: "r_pause_1", status: "paused" }),
      makeRunSummary({ runId: "r_run_2", status: "running" }),
      makeRunSummary({ runId: "r_comp_2", status: "completed" }),
      makeRunSummary({ runId: "r_comp_3", status: "completed" }),
      makeRunSummary({ runId: "r_comp_4", status: "completed" }),
      makeRunSummary({ runId: "r_comp_5", status: "completed" }),
      makeRunSummary({ runId: "r_comp_6", status: "completed" }),
    ];

    const selected = appMod.selectSidebarRuns(runs);
    assert.equal(selected.length, 8);
    assert.equal(
      selected.some((r) => Boolean(r.archivedAt)),
      false,
      "selectSidebarRuns must never leak archived runs",
    );
    // Active runs (running / paused) come before terminal runs
    const firstThreeStatuses = selected.slice(0, 3).map((r) => r.status);
    assert.ok(
      firstThreeStatuses.every((st) => st === "running" || st === "paused"),
      `expected active runs first, got ${firstThreeStatuses.join(", ")}`,
    );
  });

  it("beginPluginBatch / endPluginBatch coalesces parallel tab and slot registrations into a single emit", () => {
    let emits = 0;
    const unsub = bridgeMod.subscribe(() => {
      emits += 1;
    });

    const disposers: Array<() => void> = [];
    try {
      bridgeMod.beginPluginBatch();
      // Nested batch must also defer until outermost endPluginBatch
      bridgeMod.beginPluginBatch();
      disposers.push(
        bridgeMod.registerTab({
          id: "test-batch-tab-1",
          label: "Batch 1",
          pluginName: "test-batch-plugin",
          render: () => null,
        }),
      );
      disposers.push(
        bridgeMod.registerTab({
          id: "test-batch-tab-2",
          label: "Batch 2",
          pluginName: "test-batch-plugin",
          render: () => null,
        }),
      );
      disposers.push(
        bridgeMod.registerSlot({
          id: "test-batch-slot-1",
          slot: "home.main",
          pluginName: "test-batch-plugin",
          render: () => null,
        }),
      );
      assert.equal(emits, 0, "no emit while batch is open");
      bridgeMod.endPluginBatch();
      assert.equal(emits, 0, "inner endPluginBatch must not flush while outer batch is open");
      bridgeMod.endPluginBatch();
      assert.equal(emits, 1, "outer endPluginBatch must emit exactly once");

      assert.ok(bridgeMod.getTabs().some((t) => t.id === "test-batch-tab-1"));
      assert.ok(bridgeMod.getTabs().some((t) => t.id === "test-batch-tab-2"));
      assert.ok(bridgeMod.getSlots("home.main").some((s) => s.id === "test-batch-slot-1"));
    } finally {
      bridgeMod.beginPluginBatch();
      for (const dispose of disposers) dispose();
      bridgeMod.endPluginBatch();
      unsub();
    }
  });

  it("computeVirtualRange computes exact window indices, spacers, overscan, and clamping", () => {
    // Empty list
    assert.deepEqual(
      computeVirtualRange({
        itemCount: 0,
        itemHeight: 40,
        scrollTop: 0,
        viewportHeight: 400,
        overscan: 5,
      }),
      { startIndex: 0, endIndex: -1, offsetTop: 0, totalHeight: 0 },
    );

    // Top of 1,000-row list (viewport 400px -> 10 visible rows + 5 overscan below)
    const top = computeVirtualRange({
      itemCount: 1000,
      itemHeight: 40,
      scrollTop: 0,
      viewportHeight: 400,
      overscan: 5,
    });
    assert.equal(top.totalHeight, 40_000);
    assert.equal(top.startIndex, 0);
    assert.equal(top.endIndex, 15);
    assert.equal(top.offsetTop, 0);

    // Mid-scroll at 20,000px (row 500..510 visible, overscan 5 -> 495..515)
    const mid = computeVirtualRange({
      itemCount: 1000,
      itemHeight: 40,
      scrollTop: 20_000,
      viewportHeight: 400,
      overscan: 5,
    });
    assert.equal(mid.startIndex, 495);
    assert.equal(mid.endIndex, 515);
    assert.equal(mid.offsetTop, 495 * 40);
    const midRenderedHeight = (mid.endIndex - mid.startIndex + 1) * 40;
    const midOffsetBottom = mid.totalHeight - mid.offsetTop - midRenderedHeight;
    assert.equal(mid.offsetTop + midRenderedHeight + midOffsetBottom, mid.totalHeight);

    // Clamped past end
    const end = computeVirtualRange({
      itemCount: 100,
      itemHeight: 30,
      scrollTop: 99_999,
      viewportHeight: 300,
      overscan: 4,
    });
    assert.equal(end.endIndex, 99);
    assert.equal(end.totalHeight, 3_000);
  });

  it("agentThreadReducer bounds dedup sets (<= MAX_DEDUP_KEYS), avoids Set clones with ThreadDedupStore, and classifies refresh domains", () => {
    // 1. External ThreadDedupStore avoids Set cloning across batches and bounds seenLive
    let state = createInitialThreadState();
    const initialSeenLiveRef = state.seenLiveKeys;
    const dedup = createThreadDedupStore();
    const totalFrames = MAX_DEDUP_KEYS + 350;
    const msgs = Array.from({ length: totalFrames }, (_, i) => ({
      seq: i + 1,
      subject: "t.live.r1.lane.lane-1.harness",
      data: { type: "text_delta", sessionId: "s1", laneId: "lane-1", delta: "a" },
      at: 1_700_000_000_000 + i,
    }));

    state = reduceLiveBatch(state, msgs, 1_700_000_000_000, dedup);
    assert.equal(
      state.seenLiveKeys,
      initialSeenLiveRef,
      "with ThreadDedupStore, state.seenLiveKeys must never be cloned",
    );
    assert.equal(dedup.seenLive.size, MAX_DEDUP_KEYS);
    assert.equal(dedup.lastLiveSeq, totalFrames);

    // Duplicate message still deduplicated
    const prevNextSeq = state.nextSeq;
    const dupState = reduceLiveMessage(
      state,
      {
        seq: totalFrames,
        subject: "t.live.r1.lane.lane-1.harness",
        data: { type: "text_delta", sessionId: "s1", laneId: "lane-1", delta: "DUP" },
        at: 1_700_000_000_000 + totalFrames,
      },
      1_700_000_000_000 + totalFrames,
      dedup,
    );
    assert.equal(dupState.nextSeq, prevNextSeq);

    // 2. Pure reducer mode (no external dedup) also caps seenLiveKeys
    const pureState = reduceLiveBatch(
      createInitialThreadState(),
      msgs.slice(0, MAX_DEDUP_KEYS + 100),
      1_700_000_000_000,
    );
    assert.equal(pureState.seenLiveKeys.size, MAX_DEDUP_KEYS);

    // 3. Incremental UTF-8 capping handles multi-byte emoji cleanly at boundary
    let utfState = createInitialThreadState({ maxTextBytes: 80 });
    for (let i = 0; i < 30; i += 1) {
      utfState = reduceLiveMessage(
        utfState,
        {
          seq: i + 1,
          subject: "t.live.r1.lane.lane-1.harness",
          data: { type: "text_delta", sessionId: "s-utf", laneId: "lane-1", delta: "🚀ab" },
          at: 1_700_000_000_000 + i,
        },
        1_700_000_000_000 + i,
      );
    }
    const turn = utfState.turns.find((t) => t.sessionId === "s-utf");
    assert.ok(turn);
    assert.equal(turn.textTruncated, true);
    assert.ok(Buffer.byteLength(turn.text, "utf8") <= 80);

    // 4. createRunLiveStore never clones seenLiveKeys across flushes
    const store = createRunLiveStore({ initialRunId: "r_live_1" });
    const initialStoreSeen = store.getSnapshot().seenLiveKeys;
    store.appendLocal({
      seq: 1,
      subject: "t.live.r_live_1.lane.lane-1.harness",
      data: { type: "text_delta", sessionId: "s1", laneId: "lane-1", delta: "hello" },
      at: 1_700_000_000_000,
    });
    assert.equal(store.getSnapshot().seenLiveKeys, initialStoreSeen);

    // 5. classifyRunRefreshDomain drops idea.renewed and scopes other domains cleanly
    assert.equal(
      classifyRunRefreshDomain({ kind: "idea.renewed", subject: "t.live.r1.control" }),
      "none",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "need.opened", subject: "t.live.r1.control" }),
      "needs",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "need.resolved", subject: "t.live.r1.control" }),
      "needs",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "idea.enqueued", subject: "t.live.r1.control" }),
      "ideas",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "attempt.judged", subject: "t.live.r1.control" }),
      "attempts",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "attempt.promoted", subject: "t.live.r1.control" }),
      "attempts",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "run.status_changed", subject: "t.live.r1.control" }),
      "run",
    );
    assert.equal(
      classifyRunRefreshDomain({
        kind: "research.wrap_up_requested",
        subject: "t.live.r1.control",
      }),
      "run",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "attempt.judged", subject: "domain.attempt.judged" }),
      "none",
    );
    assert.equal(
      classifyRunRefreshDomain({ kind: "attempt.judged", subject: "t.live.r1.job" }),
      "none",
    );
  });

  it("query-cache deduplicates in-flight calls, isolates per-caller AbortSignals, invalidates by tag, and retries transient 503s", async () => {
    // Stable key normalization regardless of property insertion order
    assert.equal(
      stableQueryKey("runs.list", { archived: false, includeCost: false }),
      stableQueryKey("runs.list", { includeCost: false, archived: false }),
    );

    const cache = createQueryCache();

    // 1. In-flight promise deduplication + per-caller AbortSignal isolation
    let fetchCount = 0;
    let sharedSignalAborted = false;
    let resolveFetch!: (value: { ok: number }) => void;

    const fetcher = (signal: AbortSignal) => {
      fetchCount += 1;
      signal.addEventListener("abort", () => {
        sharedSignalAborted = true;
      });
      return new Promise<{ ok: number }>((resolve) => {
        resolveFetch = resolve;
      });
    };

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = cache.fetch("runs:key", fetcher, {
      staleTimeMs: 5_000,
      tags: ["runs"],
      signal: ctrlA.signal,
    });
    const pB = cache.fetch("runs:key", fetcher, {
      staleTimeMs: 5_000,
      tags: ["runs"],
      signal: ctrlB.signal,
    });

    assert.equal(fetchCount, 1, "concurrent callers must share one in-flight request");

    // Aborting caller A must NOT abort the shared request while caller B still listens
    ctrlA.abort();
    await assert.rejects(pA, (err) => isAbortError(err));
    assert.equal(sharedSignalAborted, false, "shared request must stay alive for caller B");

    resolveFetch({ ok: 42 });
    assert.deepEqual(await pB, { ok: 42 });

    // 2. SWR cache hit serves immediately without refetching
    const hit = await cache.fetch(
      "runs:key",
      async () => {
        fetchCount += 1;
        return { ok: 99 };
      },
      { staleTimeMs: 5_000, tags: ["runs"] },
    );
    assert.deepEqual(hit, { ok: 42 });
    assert.equal(fetchCount, 1);

    // 3. Tag invalidation forces refetch on matching tag while leaving other tags cached
    await cache.fetch("other:key", async () => ({ other: 1 }), {
      staleTimeMs: 60_000,
      tags: ["other"],
    });
    cache.invalidateTags(["runs"]);
    const afterInv = await cache.fetch(
      "runs:key",
      async () => {
        fetchCount += 1;
        return { ok: 100 };
      },
      { staleTimeMs: 5_000, tags: ["runs"] },
    );
    assert.deepEqual(afterInv, { ok: 100 });
    assert.equal(fetchCount, 2);

    let otherRefetched = false;
    const otherHit = await cache.fetch(
      "other:key",
      async () => {
        otherRefetched = true;
        return { other: 2 };
      },
      { staleTimeMs: 60_000, tags: ["other"] },
    );
    assert.deepEqual(otherHit, { other: 1 });
    assert.equal(otherRefetched, false);

    // 4. Aborting ALL subscribers aborts the underlying fetcher signal
    let allAborted = false;
    const ctrlOnly = new AbortController();
    const pOnly = cache.fetch(
      "abort:all",
      (signal) =>
        new Promise<string>((_res, rej) => {
          signal.addEventListener("abort", () => {
            allAborted = true;
            rej(signal.reason ?? new DOMException("Aborted", "AbortError"));
          });
        }),
      { staleTimeMs: 0, signal: ctrlOnly.signal },
    );
    ctrlOnly.abort();
    await assert.rejects(pOnly, (err) => isAbortError(err));
    assert.equal(allAborted, true);

    // 5. Transient 503 retry succeeds automatically
    let attempts = 0;
    const retried = await cache.fetch(
      "retry:503",
      async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("Service Unavailable") as Error & { status: number };
          err.status = 503;
          throw err;
        }
        return { recovered: true };
      },
      { staleTimeMs: 0, retries: 2 },
    );
    assert.deepEqual(retried, { recovered: true });
    assert.equal(attempts, 2);

    // 4. force: true bypasses in-flight coalescing and older flight cannot clobber newer forced result
    let resolveSlow!: (v: { v: number }) => void;
    let resolveFast!: (v: { v: number }) => void;
    const slowP = cache.fetch(
      "force:race",
      () =>
        new Promise<{ v: number }>((r) => {
          resolveSlow = r;
        }),
      { staleTimeMs: 5_000, tags: ["machines"] },
    );
    const fastP = cache.fetch(
      "force:race",
      () =>
        new Promise<{ v: number }>((r) => {
          resolveFast = r;
        }),
      { staleTimeMs: 5_000, tags: ["machines"], force: true },
    );
    resolveFast({ v: 2 });
    assert.deepEqual(await fastP, { v: 2 });
    resolveSlow({ v: 1 });
    assert.deepEqual(await slowP, { v: 1 });
    assert.deepEqual(
      cache.peek("force:race"),
      { v: 2 },
      "stale in-flight read must NOT overwrite newer forced result",
    );

    // 5. invalidateTag while a read is in-flight prevents stale writeback & starts a fresh read immediately
    let resolvePreMut!: (v: { state: string }) => void;
    let freshCalls = 0;
    const preMutP = cache.fetch(
      "machines.list",
      () =>
        new Promise<{ state: string }>((r) => {
          resolvePreMut = r;
        }),
      { staleTimeMs: 5_000, tags: ["machines"] },
    );
    cache.invalidateTag("machines");
    const postMutP = cache.fetch(
      "machines.list",
      async () => {
        freshCalls += 1;
        return { state: "draining" };
      },
      { staleTimeMs: 5_000, tags: ["machines"] },
    );
    assert.deepEqual(await postMutP, { state: "draining" });
    assert.equal(
      freshCalls,
      1,
      "post-invalidation fetch must not coalesce onto pre-invalidation flight",
    );
    resolvePreMut({ state: "online" });
    assert.deepEqual(await preMutP, { state: "online" });
    assert.deepEqual(
      cache.peek("machines.list"),
      { state: "draining" },
      "pre-invalidation in-flight read must NOT overwrite invalidated entry as fresh",
    );
  });

  it("machine mutations invalidate the machines SWR cache and campaign launch uses notifyRunsChanged", async () => {
    const apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof Api;
    let listCalls = 0;
    const fakeClient = {
      call: async (action: string) => {
        if (action === "machines.list") {
          listCalls += 1;
          return { machines: [], version: listCalls };
        }
        if (action === "machines.set_artifact_plugins") {
          return {
            machineId: "m-1",
            previousArtifactPlugins: [],
            artifactPlugins: ["machinelearning-models"],
            availableArtifactProviders: ["machinelearning-models"],
          };
        }
        return {};
      },
    } as unknown as Parameters<typeof apiMod.listMachines>[0];

    await apiMod.listMachines(fakeClient);
    await apiMod.listMachines(fakeClient);
    assert.equal(listCalls, 1, "second machines.list within SWR window should hit cache");

    await apiMod.setMachineArtifactPlugins("m-1", ["machinelearning-models"], fakeClient);
    assert.equal(
      getClientQueryCache(fakeClient).peek(stableQueryKey("machines.list", {})),
      undefined,
      "setMachineArtifactPlugins must invalidate machines SWR cache",
    );
    await apiMod.listMachines(fakeClient);
    assert.equal(listCalls, 2, "machines.list after mutation must re-fetch immediately");
  });

  it("production Vite bundle has zero static import cycles, keeps streamdown/mermaid off eager boot, and keeps mermaid lazy", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    let built: Awaited<ReturnType<typeof buildVite>>;
    try {
      built = await buildVite({
        root: UI_ROOT,
        mode: "production",
        logLevel: "silent",
        build: { write: false },
      });
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
    const outputs = Array.isArray(built)
      ? built.flatMap((b) => ("output" in b ? b.output : []))
      : "output" in built
        ? built.output
        : [];
    const chunks = outputs.filter((o) => o.type === "chunk");
    assert.ok(chunks.length > 0, "expected emitted JS chunks");

    const byName = new Map(chunks.map((c) => [c.fileName, c]));

    // 1. Every emitted chunk graph must be 100% acyclic across static ESM imports
    //    (cycles like chat <-> markdown-vendor break dynamic import evaluation at runtime).
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const cycles: string[][] = [];
    const dfs = (name: string) => {
      visited.add(name);
      onStack.add(name);
      stack.push(name);
      for (const dep of byName.get(name)?.imports ?? []) {
        if (!byName.has(dep)) continue;
        if (!visited.has(dep)) {
          dfs(dep);
        } else if (onStack.has(dep)) {
          cycles.push([...stack.slice(stack.indexOf(dep)), dep]);
        }
      }
      stack.pop();
      onStack.delete(name);
    };
    for (const chunk of chunks) {
      if (!visited.has(chunk.fileName)) dfs(chunk.fileName);
    }
    assert.deepEqual(
      cycles,
      [],
      `static ESM import cycle(s) detected in production UI bundle: ${JSON.stringify(cycles)}`,
    );

    const collectStaticClosure = (entryName: string): Set<string> => {
      const seen = new Set<string>();
      const queue = [entryName];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const dep of byName.get(cur)?.imports ?? []) {
          if (byName.has(dep) && !seen.has(dep)) queue.push(dep);
        }
      }
      return seen;
    };

    // 2. Chat chunk loads streamdown lazily and keeps @streamdown/mermaid strictly dynamic
    const chatChunk = chunks.find((c) => c.fileName.startsWith("assets/chat-"));
    assert.ok(chatChunk, "expected async assets/chat-*.js chunk");
    const chatClosure = collectStaticClosure(chatChunk.fileName);
    const chatModuleIds = [...chatClosure].flatMap((n) => byName.get(n)?.moduleIds ?? []);
    assert.ok(
      chatModuleIds.some((id) => id.includes("/node_modules/streamdown/")),
      "chat chunk closure should include streamdown",
    );
    assert.equal(
      chatModuleIds.some(
        (id) =>
          id.includes("/node_modules/@streamdown/mermaid/") ||
          id.includes("/node_modules/mermaid/"),
      ),
      false,
      "chat chunk must not statically pull in @streamdown/mermaid or mermaid",
    );

    // 3. Eager SPA entry stays free of streamdown/chat/mermaid and within 250 KiB gzip budget
    const indexChunk = chunks.find((c) => c.isEntry && c.fileName.startsWith("assets/index-"));
    assert.ok(indexChunk, "expected assets/index-*.js entry chunk");
    const eagerClosure = collectStaticClosure(indexChunk.fileName);
    const eagerModuleIds = [...eagerClosure].flatMap((n) => byName.get(n)?.moduleIds ?? []);
    assert.equal(
      eagerModuleIds.some(
        (id) => id.includes("/node_modules/streamdown/") || id.includes("/node_modules/mermaid/"),
      ),
      false,
      "eager SPA entry must not statically import streamdown or mermaid",
    );
    const eagerGzipBytes = [...eagerClosure].reduce(
      (sum, name) => sum + gzipSync(Buffer.from(byName.get(name)?.code ?? "", "utf8")).length,
      0,
    );
    assert.ok(
      eagerGzipBytes <= 250 * 1024,
      `eager SPA JS gzipped size (${(eagerGzipBytes / 1024).toFixed(1)} KiB) exceeded 250 KiB budget`,
    );
  });
});
