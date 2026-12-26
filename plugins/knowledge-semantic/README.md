# Semantic Knowledge

Optional `pgvector` `halfvec` HNSW semantic search lane for the Thermite Knowledge Base using local (Ollama, llama.cpp, vLLM) or remote HTTPS OpenAI-compatible embedding endpoints, fused into Core search via Reciprocal Rank Fusion (RRF).

## Install & enable

Install `knowledge-semantic` in **Setup › Plugins** (`#/setup/plugins`) or via the CLI. The default mode is `off` (zero outbound embedding calls until you select `local` or `remote`):

```sh
# Local embeddings example (Ollama / llama-server / vLLM on loopback or LAN)
thermite plugins install --source knowledge-semantic \
  --settings '{"mode":"local","baseUrl":"http://127.0.0.1:8080","model":"embeddinggemma-300m","dims":"768"}' \
  --json

# Remote HTTPS embeddings example (embedder_api_key is automatically sealed with AES-256-GCM)
thermite plugins install --source knowledge-semantic \
  --settings '{"mode":"remote","baseUrl":"https://api.openai.com/v1","model":"text-embedding-3-small","dims":"1536","embedder_api_key":"<your-api-key>"}' \
  --json

thermite plugins set-enabled knowledge-semantic --enabled true --json
```

**PostgreSQL backend:** Uses PostgreSQL 18 `pgvector` (`public.halfvec` HNSW index, included in Control's default `pgvector/pgvector:0.8.7-pg18-trixie` image) and automatically falls back to `jsonb` vector scoring if `pgvector` is not installed.

## Configuration & secrets

Configure `knowledge-semantic` via `plugins.install` settings (`--settings '<json>'` or **Setup › Plugins**):

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `mode` | No | `"off"` | `"off"`, `"local"` (HTTP/HTTPS loopback or LAN; defaults `baseUrl` to `http://127.0.0.1:8080`), or `"remote"` (requires `https://` `baseUrl` and `embedder_api_key`). |
| `model` | No | `"embeddinggemma-300m"` | Embedding model identifier (for example `embeddinggemma-300m` or `text-embedding-3-small`). |
| `dims` | No | `"768"` | Expected embedding vector dimensionality (`1`–`4096`). |
| `baseUrl` | No | *(unset)* | Embedding endpoint base URL (local HTTP for `mode=local`; HTTPS required for `mode=remote`). |
| `minCosine` | No | `"0.35"` | Minimum cosine similarity threshold (`0`–`1`) for a semantic candidate to enter RRF fusion. |
| `batchSize` | No | `"32"` | Maximum chunks sent per embedder request (`1`–`256`). |
| `efSearch` | No | `"80"` | `pgvector` HNSW `hnsw.ef_search` query parameter (`1`–`1000`). |
| `timeoutMs` | No | `"5000"` | Per-request embedder timeout in milliseconds (`1`–`300000`). |
| `embedder_api_key` | Yes | *(unset)* | Bearer API key required for `mode=remote` (optional for `mode=local`). |

### Automatic secret sealing

`embedder_api_key` is marked `secret: true` in the plugin manifest. When passed to `plugins.install`:

- Control encrypts `embedder_api_key` with AES-256-GCM into Control's sealed secrets store and strips it from plaintext plugin settings.
- Updating public settings (such as `minCosine`, `batchSize`, or `efSearch`) without resending `embedder_api_key` preserves the existing sealed key.
- Re-sending `embedder_api_key` rotates it; uninstalling removes it; `plugins.list` never exposes secret values.

## Usage

### Control UI

When enabled, the **Knowledge** (`#/knowledge`) toolbar shows live semantic-lane health, backend type (`pgvector` or `jsonb`), embedded chunk count, and a one-click **Reindex** button to backfill existing Knowledge Base documents.

New items indexed into the Knowledge Base (including documents extracted by [PDF Ingestion](../knowledge-ingest-pdf/README.md)) are embedded asynchronously with SHA-256 content-hash deduplication and automatically blended into `kb.search` alongside Core full-text search. See [Use Knowledge Base and web research](../../docs/how-to/use-knowledge-and-web-research.md).

### CLI & API actions

Inspect lane health or backfill embeddings via `thermite knowledge-semantic <subcommand>` (or `thermite plugin knowledge-semantic <subcommand>`), REST, or MCP:

```sh
# Check semantic backend, model, embedded chunk count, and health
thermite knowledge-semantic status --json

# Backfill missing or updated chunk embeddings across all collections (or one collection)
thermite knowledge-semantic reindex --json
thermite knowledge-semantic reindex --collection-id kbc_demo --batch-size 32 --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `knowledge-semantic.status` | `GET /v1/plugins/knowledge-semantic/status` | `knowledge-semantic:read` | Report mode, backend (`pgvector` / `jsonb`), model, dims, embedded chunk count, pending queue, and health. |
| `knowledge-semantic.reindex` | `POST /v1/plugins/knowledge-semantic/reindex` | `knowledge-semantic:manage` | Backfill embeddings for missing or modified Knowledge Base chunks (optionally scoped to one `collectionId`). |

## Security & isolation

- **Capabilities & secret boundary:** Actions require `knowledge-semantic:read` or `knowledge-semantic:manage`. Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`). Non-owner grants and web-paired sessions cannot ingest `embedder_api_key` or alter settings once a secret is sealed.
- **Fail-open search reliability:** If the embedder endpoint is unreachable, slow, or returns malformed vectors, the semantic lane marks `healthy: false` and returns `[]` cleanly so Core PostgreSQL full-text search keeps working without disruption.
- **SSRF & transport guards:** `mode=remote` enforces `https://`; both `local` and `remote` reject embedded credentials, query strings, fragments, HTTP redirects (`redirect: "manual"`), and cloud metadata / link-local / IMDS IP ranges after DNS resolution, cap response sizes, and redact bearer keys from logs.
- **Scope, transcript & schema isolation:** Semantic queries enforce the same `collectionIds`, `ownRunOnly`, facet, and default `kind != 'transcript'` isolation rules as Core KB search. Embeddings live strictly in the isolated `plugin_knowledge_semantic` PostgreSQL schema (`ON DELETE CASCADE` on Core `kb_chunks`), with zero idle traffic when disabled or set to `mode=off`.
