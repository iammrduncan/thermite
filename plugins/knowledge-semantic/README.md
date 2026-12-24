# `knowledge-semantic`

Optional `pgvector` `halfvec` HNSW semantic search lane for the Thermite Knowledge Base with `off`, `local`, and `remote` OpenAI-compatible embeddings (`@thermite/plugin-knowledge-semantic`).

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "knowledge-semantic"`, `version: "1.0.0"`, `minThermite: "1.0.0"`, Control entry `./src/index.ts`, UI page `./ui/client.mjs`, `uiEntry: "/v1/plugins/knowledge-semantic/ui.js"`, UI slot `knowledge.toolbar`.
- **UI slot (`knowledge.toolbar`):** Serves `/v1/plugins/knowledge-semantic/ui.js` (`registerKnowledgeSemanticUi`), rendering live semantic-lane health, embedded chunk count, and a one-click **Reindex** button in the Knowledge Base toolbar.
- **Knowledge Base hooks (`KbPluginHooks`):**
  - `t.kb.registerSearchLane({ name: "semantic", weight, search })` — feeds cosine-ranked candidates into Core Reciprocal Rank Fusion (RRF) alongside Core FTS and `pg_trgm`.
  - `t.kb.onItemIndexed(...)` — queues newly indexed `itemId`s into a bounded async background queue (`maxPendingItems`, default `1024`, drained in batches of `16` items via unref'd `setImmediate`) with SHA-256 content-hash skip and a 512-entry vector cache.
- **Control actions (`ActionDef`) & capabilities:**
  - `knowledge-semantic.status` (`GET /v1/plugins/knowledge-semantic/status`, capability `knowledge-semantic:read`, idempotent, MCP `readOnly: true`) — reports `{ mode, backend, model, dims, embeddedChunks, pendingItems, healthy }`.
  - `knowledge-semantic.reindex` (`POST /v1/plugins/knowledge-semantic/reindex`, capability `knowledge-semantic:manage`) — backfills missing or changed chunk embeddings (`{ collectionId?, batchSize? }` -> `{ scannedChunks, embeddedChunks, skippedChunks }`).
- **Provided API (`t.provide`):** `{ status(), flush(), reindex(input?) }` (`SemanticProvidedApi`).
- **Postgres schema (`plugin_knowledge_semantic`):**
  - Isolated via `createPluginSql(sql, "knowledge-semantic")`. Creates `plugin_knowledge_semantic.chunk_embeddings` keyed on `(chunk_id, model, dims)` with `ON DELETE CASCADE` foreign keys to `public.kb_chunks(id)` and `public.kb_items(id)`, plus `idx_kb_sem_scope (model, dims, collection_id, run_id)`.
  - Probes `pg_extension` for `vector` / `public.halfvec` (running `CREATE EXTENSION IF NOT EXISTS vector SCHEMA public` when permitted). On `backend: "pgvector"`, stores `embedding public.halfvec` and builds a partial expression HNSW index (`USING hnsw ((embedding::public.halfvec(<dims>)) public.halfvec_cosine_ops) WITH (m = 16, ef_construction = 64) WHERE model = '<model>' AND dims = <dims>`), queried inside a transaction with `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` and `SET LOCAL hnsw.ef_search = <efSearch>`. When `pgvector` is absent, falls back to `backend: "jsonb"` (`embedding_json JSONB`) with in-process dot-product scoring over L2-normalized vectors.
- **Zero idle cost when disabled or `mode=off`:** Uninstalled, Core KB runs FTS + `pg_trgm` with no extra tables. Loaded with default `mode: "off"`, zero embedder requests or background drains run and `reindex` returns zeroes.

## Requirements

- Node.js `>= 22.19` and PostgreSQL 18 (with the `pgvector` extension in `public` for `halfvec` HNSW indexing; otherwise falls back to `jsonb`).
- `mode=local`: an OpenAI-compatible `/v1/embeddings` HTTP endpoint (for example `llama-server`, Ollama, or vLLM) reachable on `127.0.0.1` or LAN.
- `mode=remote`: an HTTPS OpenAI-compatible embeddings endpoint and `embedder_api_key` stored in plugin secrets.

## Configuration & usage

### Plugin settings (`plugin.json`)

| Setting | Default | Description |
| --- | --- | --- |
| `mode` | `"off"` | `"off"`, `"local"` (HTTP/HTTPS, defaults `baseUrl` to `http://127.0.0.1:8080`), or `"remote"` (requires `https://` `baseUrl` and `embedder_api_key`). |
| `model` | `"embeddinggemma-300m"` | Model identifier matching `/^[A-Za-z0-9._:/-]{1,128}$/`. |
| `dims` | `"768"` | Embedding vector dimensionality (`1..4096`). |
| `baseUrl` | *(unset)* | Endpoint base URL (`local` appends `/v1/embeddings` unless ending in `/v1` or `/embeddings`; `remote` appends `/embeddings` unless already ending in `/embeddings`). |
| `minCosine` | `"0.35"` | Minimum cosine similarity (`0..1`) required for semantic hits. |
| `batchSize` | `"32"` | Maximum chunks per embedder request (`1..256`). |
| `efSearch` | `"80"` | `hnsw.ef_search` query setting (`1..1000`) on `pgvector`. |
| `timeoutMs` | `"5000"` | Per-request embedder timeout in ms (`1..300000`). |
| `embedder_api_key` | *(secret)* | Bearer token read via `t.secrets.get("embedder_api_key")`; required for `remote`, optional for `local`. |

### Exports & programmatic setup (`src/index.ts`)

- `createSemanticKnowledgePlugin(opts?: SemanticKnowledgePluginOptions)` -> `{ manifest: KNOWLEDGE_SEMANTIC_MANIFEST, setup }`.
- Re-exports from `embedder.ts` (`createEmbedder`, `normalizeEmbeddingsUrl`, `normalizeVector`, `isBlockedEmbedderIp`, `scrubSecrets`, `SEMANTIC_MODES`, `DEFAULT_LOCAL_BASE_URL`) and `pgvector.ts` (`createSemanticStore`, `buildHalfvecHnswIndexSql`, `buildHalfvecSearchSql`, `formatHalfvecLiteral`, `hnswIndexName`).

```ts
import { createPluginSql } from "@thermite/control";
import { createSemanticKnowledgePlugin } from "./plugins/knowledge-semantic/src/index.ts";

const pluginSql = await createPluginSql(sql, "knowledge-semantic");
const plugin = createSemanticKnowledgePlugin({
  mode: "local",
  model: "embeddinggemma-300m",
  dims: 768,
  baseUrl: "http://127.0.0.1:8080",
});
await pluginHost.load({ ...plugin, sql: pluginSql });
```

Backfill existing chunks via REST (`POST /v1/plugins/knowledge-semantic/reindex`) or MCP/Door action `knowledge-semantic.reindex`; inspect state via `GET /v1/plugins/knowledge-semantic/status`.

## Security & operational notes

- **Fail-open fallback to Core FTS:** HTTP errors, timeouts, DNS failures, or malformed embedder responses mark `healthy: false`, log scrubbed diagnostics, and return `[]` from the semantic lane without failing Core FTS search.
- **SSRF & transport guards:** `mode=remote` requires `https://`. Both `local` and `remote` reject URL credentials, query strings, and fragments; block cloud metadata hostnames (`metadata.google.internal`, `metadata.goog`, `instance-data`, etc.) and unspecified, link-local, cloud-IMDS, IPv4-mapped IPv6, NAT64, 6to4, `fe80::/10`, and `fd00:ec2::254` addresses both on the literal host and after timed DNS resolution; disable redirects (`redirect: "manual"`); cap response bodies (`16 MiB` OK, `64 KiB` error); and scrub `Authorization: Bearer` tokens and API keys before truncating error text.
- **Scope & transcript isolation:** Semantic queries enforce `collectionIds`, `runId` (`ownRunOnly` defaults to `true`), default exclusion of `kind = 'transcript'` (unless `includeTranscripts: true` or explicit `kind:transcript`), facets (`kinds`, `outcomes`, `slots`), `-excluded` terms, `minCosine`, and finite L2-normalized vectors.
- **Clean unload:** `host.unload("knowledge-semantic")` aborts in-flight embedder requests, clears queued items/timers, awaits the active batch, and unregisters the search lane and actions.

## Testing

```sh
node scripts/test.mjs plugins/knowledge-semantic/tests/knowledge-semantic.test.ts
npx tsc --noEmit -p plugins/knowledge-semantic/tsconfig.json
```

To also run the live PostgreSQL 18 `pgvector` integration check inside the test suite, set `THERMITE_PGVECTOR_URL` to a PostgreSQL URL with the `vector` extension installed.
