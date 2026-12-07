import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import { z } from "zod";
import * as E from "./embedder.ts";
import * as P from "./pgvector.ts";

export * from "./embedder.ts";
export * from "./pgvector.ts";

type S = string;
type R<T> = Readonly<T>;
const NN = z.number().int().nonnegative();
const STATUS_OUT = z.object({
  mode: z.enum(E.SEMANTIC_MODES),
  backend: z.enum(["pgvector", "jsonb"]),
  model: z.string(),
  dims: z.number().int(),
  embeddedChunks: NN,
  pendingItems: NN,
  healthy: z.boolean(),
});
const REINDEX_IN = z.object({
  collectionId: z.string().min(1).optional(),
  batchSize: z.number().int().min(1).max(256).optional(),
});
const REINDEX_OUT = z.object({ scannedChunks: NN, embeddedChunks: NN, skippedChunks: NN });

type Extra = {
  minCosine?: number;
  batchSize?: number;
  efSearch?: number;
  maxPendingItems?: number;
  weight?: number;
};
export type SemanticKnowledgePluginOptions = R<
  Partial<E.EmbedderConfig> & Extra & { log?: (...p: unknown[]) => void }
>;
export type SemanticStatus = R<z.infer<typeof STATUS_OUT>>;
export type SemanticReindexInput = R<z.infer<typeof REINDEX_IN>>;
export type SemanticReindexResult = R<z.infer<typeof REINDEX_OUT>>;
export type SemanticProvidedApi = R<{
  status(): Promise<SemanticStatus>;
  flush(): Promise<void>;
  reindex(input?: SemanticReindexInput): Promise<SemanticReindexResult>;
}>;

export const KNOWLEDGE_SEMANTIC_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);
const UI_JS = readFileSync(new URL("../ui/client.mjs", import.meta.url), "utf8");
const UI_HDR = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const MAX_CACHE = 512;
const valE = (m: S) => new ThermiteError("VALIDATION_ERROR", m);
const intIn = (v: number, name: S, min: number, max: number) => {
  if (!Number.isInteger(v) || v < min || v > max) throw valE(`Invalid ${name} "${v}".`);
  return v;
};

export function createSemanticKnowledgePlugin(opts?: SemanticKnowledgePluginOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = async (t: PluginApi) => {
    const num = (k: S, fb: number) => (t.settings[k]?.trim() ? Number(t.settings[k].trim()) : fb);
    const mode = E.assertMode(opts?.mode ?? t.settings.mode ?? "off");
    const model = E.assertModel(opts?.model ?? (t.settings.model?.trim() || "embeddinggemma-300m"));
    const dims = E.assertDims(opts?.dims ?? num("dims", 768));
    const minCosine = opts?.minCosine ?? num("minCosine", 0.35);
    if (!Number.isFinite(minCosine) || minCosine < 0 || minCosine > 1)
      throw valE("Invalid minCosine.");
    const batchSize = intIn(opts?.batchSize ?? num("batchSize", 32), "batchSize", 1, 256);
    const efSearch = intIn(opts?.efSearch ?? num("efSearch", 80), "efSearch", 1, 1000);
    const timeoutMs = intIn(opts?.timeoutMs ?? num("timeoutMs", 5_000), "timeoutMs", 1, 300_000);
    const maxPending = intIn(opts?.maxPendingItems ?? 1024, "maxPendingItems", 1, 100_000);
    const baseUrl = opts?.baseUrl ?? (t.settings.baseUrl?.trim() || undefined);
    const [weight, log] = [opts?.weight ?? 1.0, opts?.log ?? t.log];
    const getApiKey =
      opts?.getApiKey ??
      (async () => (await t.secrets.get("embedder_api_key")) ?? opts?.apiKey ?? null);
    const embedder = E.createEmbedder({
      ...opts,
      mode,
      model,
      dims,
      timeoutMs,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      getApiKey,
    });
    const store = await P.createSemanticStore(t.sql, { model, dims, efSearch, minCosine });

    const life = new AbortController();
    const onAbort = () => life.abort(t.signal.reason);
    if (t.signal.aborted) life.abort(t.signal.reason);
    else t.signal.addEventListener("abort", onAbort, { once: true });

    const [vecCache, queue, queued] = [
      new Map<S, readonly number[]>(),
      [] as number[],
      new Set<number>(),
    ];
    let [activeItems, healthy] = [0, true];
    let drainPromise: Promise<void> | null = null;
    let timer: ReturnType<typeof setImmediate> | null = null;
    const clearTimer = () => {
      if (timer) {
        clearImmediate(timer);
        timer = null;
      }
    };
    const markErr = (tag: S, e: unknown) => {
      if (life.signal.aborted) return;
      healthy = false;
      log(`[knowledge-semantic] ${tag}:`, e instanceof Error ? e.message : String(e));
    };

    async function embedAndStore(chunks: readonly P.ChunkRow[], lim: number, sig: AbortSignal) {
      const step = intIn(lim, "batchSize", 1, 256);
      if (!chunks.length || sig.aborted) return { embedded: 0, skipped: 0 };
      const existing = await store.existingHashes(chunks.map((c) => c.chunkId));
      const pending = chunks.filter((c) => existing.get(c.chunkId) !== c.contentSha256);
      const skipped = chunks.length - pending.length;
      if (!pending.length) return { embedded: 0, skipped };
      const [batchVecs, missing] = [new Map<S, readonly number[]>(), new Map<S, S>()];
      for (const c of pending) {
        const cached = vecCache.get(c.contentSha256);
        if (cached) batchVecs.set(c.contentSha256, cached);
        else if (!missing.has(c.contentSha256)) missing.set(c.contentSha256, c.text);
      }
      const entries = [...missing.entries()];
      for (let i = 0; i < entries.length && !sig.aborted; i += step) {
        const slice = entries.slice(i, i + step);
        const vecs = await embedder.embed(
          slice.map(([, text]) => text),
          sig,
        );
        slice.forEach(([h], j) => {
          const v = vecs[j];
          if (!v) return;
          batchVecs.set(h, v);
          if (vecCache.size >= MAX_CACHE) vecCache.clear();
          vecCache.set(h, v);
        });
        healthy = true;
      }
      const ready = pending.flatMap((c) => {
        const vector = batchVecs.get(c.contentSha256);
        return vector ? [{ ...c, vector }] : [];
      });
      let embedded = 0;
      for (let i = 0; i < ready.length && !sig.aborted; i += step) {
        const slice = ready.slice(i, i + step);
        await store.upsertEmbeddings(slice);
        embedded += slice.length;
      }
      return { embedded, skipped };
    }

    const startDrain = () => {
      if (drainPromise || life.signal.aborted || !queue.length) return;
      drainPromise = (async () => {
        while (!life.signal.aborted && queue.length > 0) {
          const batch = queue.splice(0, 16);
          for (const id of batch) queued.delete(id);
          activeItems = batch.length;
          try {
            await embedAndStore(await store.loadChunksByItems(batch), batchSize, life.signal);
          } catch (e) {
            markErr("embed failed", e);
          } finally {
            activeItems = 0;
          }
        }
      })().finally(() => {
        drainPromise = null;
        if (!life.signal.aborted && queue.length > 0) scheduleDrain();
      });
    };
    const scheduleDrain = () => {
      if (mode === "off" || life.signal.aborted || drainPromise || timer) return;
      timer = setImmediate(() => {
        timer = null;
        startDrain();
      });
      timer.unref();
    };

    t.kb.onItemIndexed(async (ev) => {
      if (mode === "off" || life.signal.aborted || queued.has(ev.itemId)) return;
      if (queue.length >= maxPending) {
        const dropped = queue.shift();
        if (dropped !== undefined) queued.delete(dropped);
      }
      queue.push(ev.itemId);
      queued.add(ev.itemId);
      scheduleDrain();
    });

    t.kb.registerSearchLane({
      name: "semantic",
      weight,
      async search(q, scope, limit, sig) {
        const skip =
          mode === "off" ||
          life.signal.aborted ||
          sig.aborted ||
          limit <= 0 ||
          !scope.collectionIds.length;
        const queryText = skip ? "" : [...q.phrases, ...q.terms].join(" ").trim();
        if (!queryText) return [];
        const combined = AbortSignal.any([sig, life.signal]);
        try {
          const [vec] = await embedder.embed([queryText], combined);
          if (!vec || combined.aborted) return [];
          healthy = true;
          return await store.search(vec, q, scope, limit);
        } catch (e) {
          markErr("search failed", e);
          return [];
        }
      },
    });

    const status = async (): Promise<SemanticStatus> => ({
      mode,
      backend: store.backend,
      model,
      dims,
      embeddedChunks: await store.countEmbeddings(),
      pendingItems: queued.size + activeItems,
      healthy,
    });
    const flush = async () => {
      clearTimer();
      while (!life.signal.aborted && (drainPromise !== null || queue.length > 0)) {
        if (!drainPromise) startDrain();
        await drainPromise;
      }
    };
    const reindex = async (input?: SemanticReindexInput): Promise<SemanticReindexResult> => {
      const bSize = intIn(input?.batchSize ?? batchSize, "batchSize", 1, 256);
      if (input?.collectionId !== undefined && !input.collectionId.trim())
        throw valE('Invalid collectionId "".');
      if (mode === "off" || life.signal.aborted)
        return { scannedChunks: 0, embeddedChunks: 0, skippedChunks: 0 };
      const pageSize = Math.max(bSize * 2, 64);
      let [lastId, scannedChunks, embeddedChunks, skippedChunks] = [0, 0, 0, 0];
      while (!life.signal.aborted) {
        const page = await store.loadChunkPage(lastId, pageSize, input?.collectionId);
        if (!page.length) break;
        lastId = page[page.length - 1]?.chunkId ?? lastId;
        scannedChunks += page.length;
        try {
          const r = await embedAndStore(page, bSize, life.signal);
          embeddedChunks += r.embedded;
          skippedChunks += r.skipped;
        } catch (e) {
          if (!life.signal.aborted) healthy = false;
          throw e;
        }
      }
      return { scannedChunks, embeddedChunks, skippedChunks };
    };

    t.route("GET", "/ui.js", () => ({ status: 200, headers: UI_HDR, body: UI_JS }), {
      auth: "public",
    });
    t.registerActions([
      definePluginAction(
        {
          name: "knowledge-semantic.status",
          summary: "Report semantic KB status and health.",
          capability: "knowledge-semantic:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/plugins/knowledge-semantic/status" },
          input: z.object({}),
          output: STATUS_OUT,
        },
        status,
      ),
      definePluginAction(
        {
          name: "knowledge-semantic.reindex",
          summary: "Backfill missing or changed KB chunk embeddings.",
          capability: "knowledge-semantic:manage",
          http: { method: "POST", path: "/v1/plugins/knowledge-semantic/reindex" },
          input: REINDEX_IN,
          output: REINDEX_OUT,
        },
        reindex,
      ),
    ]);
    t.provide({ status, flush, reindex } satisfies SemanticProvidedApi);

    return async () => {
      t.signal.removeEventListener("abort", onAbort);
      life.abort("plugin unloaded");
      clearTimer();
      queue.length = 0;
      queued.clear();
      await drainPromise?.catch(() => {});
    };
  };
  return { manifest: KNOWLEDGE_SEMANTIC_MANIFEST, setup };
}
