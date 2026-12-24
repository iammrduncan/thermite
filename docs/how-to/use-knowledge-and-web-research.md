---
title: Use Knowledge Base and web research
description: Share campaign knowledge collections, enable semantic search or document ingestion, and configure bundled web research backends with SSRF protection.
diataxis: how-to
---

Use Thermite's Knowledge Base (KB) to carry verified lessons, plans, and primary-source research across runs, and use the bundled `web` plugin to let Teacher and research workers consult public documentation or papers without exposing coding workers to the open internet.

**Prerequisites:** A running Thermite Control instance ([install guide](../tutorials/install.md)), an interactive owner session for configuring web provider credentials, and at least one campaign or shared collection.

## Share collections and briefings with a campaign

Every campaign created via `campaigns.create` automatically receives its own PostgreSQL-backed KB collection. Authoritative records — judged verdicts, advisor findings, directives, and archived research reports — are written to that collection (`slot: "records"`) and appear live on the Run Workspace **Journal** tab.

To let a new run read additional collections or start with curated notes, add a `knowledge` block to `thermite.yaml` (or configure **Knowledge & briefing** in **Campaigns › New campaign**):

```yaml thermite-validate
name: matmul-kb-example
mode: hill_climb
device: cpu
editable_paths:
  - src/matmul.c
build: cc -O3 -march=native src/matmul.c -o build/matmul
check: ./build/matmul --verify
run: ./build/matmul --bench
score:
  metric: time_ms
  direction: min
knowledge:
  readable_collections:
    - col_shared_kernels
  briefing_text: "Prior runs showed loop unrolling past 4x regresses L1 I-cache hit rate."
```

Manage collections, items, and read grants directly from **Knowledge** (`#/knowledge`) or the CLI:

```sh
# Create a shared collection and add a reusable note
thermite kb collections-create --name shared-kernels --kind shared --json
thermite kb item-create --collection-id <collectionId> --kind lesson \
  --title "Cache blocking bounds" --content "Keep tile size <= 64 KB per core."

# Grant an existing campaign collection read access to the shared collection
thermite kb grant-create --source-collection-id <campaignCollectionId> \
  --target-collection-id <sharedCollectionId>

# Search across authorized collections (PostgreSQL 18 full-text search + pg_trgm)
thermite kb search --query "cache blocking" --json
```

Control mediates the agent-facing `kb_search`, `kb_read`, and `kb_write` tools in-process with server-bound `collectionId`, `runId`, and `slot`. The `auditor` and `reviewer` roles remain read-only and never see worker self-justification notes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/knowledge-search-dark.webp" />
  <img src="../assets/screenshots/knowledge-search-light.webp" alt="Knowledge Base view showing campaign and shared collections, expanded lessons and plans folder tree, full-text search results, and document reader" />
</picture>

## Add optional semantic search or PDF/DOCX ingestion

Core KB search uses PostgreSQL 18 full-text search and `pg_trgm` with zero external services. When you need vector retrieval or binary document extraction, install the optional plugins under **Setup › Plugins** (or via CLI):

- **Semantic search (`knowledge-semantic`):** Adds a `pgvector` `halfvec` HNSW search lane fused into Core Reciprocal Rank Fusion (RRF), using either a local OpenAI-compatible `/v1/embeddings` endpoint (`mode: "local"`, default `http://127.0.0.1:8080`) or a remote HTTPS endpoint (`mode: "remote"` + `embedder_api_key`). It defaults to `mode: "off"` so enabling it without configuring an embedder incurs zero background traffic. After setting `mode`, backfill existing chunks:

  ```sh
  thermite plugin knowledge-semantic.reindex --json
  thermite plugin knowledge-semantic.status --json
  ```

- **PDF, HTML, and DOCX ingestion (`knowledge-ingest-pdf`):** Extracts text from uploaded `.pdf`, `.html`, `.htm`, `.xhtml`, and `.docx` files inside a detached worker process with `-pgid` cleanup (using `pdftotext` when present on `PATH`, falling back to a built-in pure-Node parser). Both plugins also add controls in the **Knowledge** toolbar (`knowledge.toolbar`).

See [`plugins/knowledge-semantic/README.md`](../../plugins/knowledge-semantic/README.md) and [`plugins/knowledge-ingest-pdf/README.md`](../../plugins/knowledge-ingest-pdf/README.md) for full plugin settings.

## Configure the bundled `web` plugin

The bundled `web` plugin (`packages/control/src/plugins/web/`) is enabled by default with a privacy-strict baseline:

- **Direct Fetch (Built-in)** is always ON for SSRF-safe URL-to-Markdown fetches (`2 MiB` body cap, `15s` default timeout, pre-flight DNS validation blocking loopback, private LAN, and cloud metadata IPs).
- **Parallel Free MCP** (`https://mcp.parallel.ai/mcp`) is **OFF by default** so Thermite makes zero third-party search calls until you explicitly opt in.
- **Offline mode:** When Control runs in offline mode, all web tools and endpoints refuse outbound requests immediately.

To enable search or add a paid/self-hosted provider:

1. Open **Setup › Web** in an interactive owner browser session.
2. Choose one or more search/fetch backends:
   - Toggle **Parallel Free MCP** ON for zero-key anonymous search and fetch.
   - Configure an API-key backend (for example Keiro Labs, Exa, Firecrawl Cloud, Tavily, Brave Search, Perplexity, Parallel AI, Jina AI, Linkup, Serper, SerpApi, You.com, Kagi, or Valyu) — keys are sealed with AES-256-GCM.
   - Configure a self-hosted endpoint such as **SearXNG** (`http://127.0.0.1:8888`) or **Firecrawl Local** (`http://127.0.0.1:3002`).
3. Click **Test** on each configured backend to verify connectivity, then order the **Search** and **Fetch** fallback chains and optionally set workspace `allowDomains` / `blockDomains`.

Inspect status or run a test search/fetch from the CLI:

```sh
thermite plugin web.status --json
thermite plugin web.search --query "CUDA cooperative groups warp sync" --count 5 --json
thermite plugin web.fetch --url "https://docs.nvidia.com/cuda/" --json
```

### Use an optional Firecrawl Local sidecar

Firecrawl Local is an external **AGPL-3.0** HTTP sidecar (zero AGPL code is bundled in Thermite) useful when you need JavaScript-rendered pages or PDF scraping locally:

1. Run your Firecrawl Local sidecar on loopback or private LAN (default `http://127.0.0.1:3002`).
2. In **Setup › Web**, enable **Firecrawl Local (Sidecar)**, set its base URL, and click **Test**.
3. Place `firecrawl-local` ahead of `direct` in the Fetch chain so healthy sidecar scrapes take precedence while Direct Fetch remains the fallback.

Before Thermite forwards any target URL to `firecrawl-local`, Control runs its own pre-flight DNS SSRF guard on the target URL so private LAN and cloud metadata targets cannot be proxied through the sidecar. Local search stays off unless you explicitly enable `enableSearch: true` in the provider's options.

## Run the Teacher research loop (and keep coding workers air-gapped)

By default, only `teacher` and `worker_research` receive `web_search`, `web_fetch`, and `web_research` tools. Judge roles (`reviewer`, `auditor`, `combiner`) are structurally air-gapped from external web tools, and `worker_code` stays air-gapped by default.

When coding workers need external specs or papers:

1. Workers call the built-in `request_research` tool with a technical question and optional urgency.
2. Control queues the request without blocking the worker lane and triggers Teacher (or you can trigger Teacher on demand with `runs.trigger_teacher`).
3. The `web` plugin's `teacher.before_round` hook injects active search/fetch capabilities into Teacher's prompt. Teacher verifies primary sources and distills concise URL-cited notes into `research/*.md` inside the campaign KB via `kb_write`.
4. Workers read those verified KB notes on subsequent turns via `kb_search` and `kb_read`.

If a specific coding campaign genuinely requires direct web access for `worker_code`, Thermite requires an explicit **two-key break-glass**:

1. **Workspace key (owner session):** Enable **Allow non-air-gapped coding workers** (`allowNonAirGappedWorkers`) in **Setup › Web** (recorded in `thermite_audit`).
2. **Campaign key (`thermite.yaml`):** Opt in under `extensions.web.role_overrides`:

```yaml
extensions:
  web:
    enabled: true
    role_overrides:
      worker_code:
        web_search: true
        web_fetch: true
```

## Verify it worked

- Open **Knowledge** (`#/knowledge`) and confirm your shared collection lists recent items and shows the read grant under **Read by**.
- Run `thermite plugin web.status --json` and verify `activeSearchProviders` and `activeFetchProviders` match your configured chain and `offlineMode` is `false`.
- On an active run, open **Journal** to confirm authoritative records and Teacher `research/*.md` notes appear with source URLs.

For all KB actions and `extensions:` schema details, see the [API, MCP & CLI reference](../reference/api-mcp-cli.md) and the [Campaign YAML reference](../reference/campaign-yaml.md).
