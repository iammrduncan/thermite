# Web Research

SSRF-safe web search, HTML-to-Markdown URL fetching, and cited multi-source research across built-in, AI-native, SERP, and self-hosted backends with privacy-strict zero-key defaults.

## Install & enable

`web` is bundled with Thermite Control and enabled by default. Disable or re-enable it in **Setup › Plugins** (`#/setup/plugins`) or from the CLI:

```sh
# Disable Web Research completely (removes outbound web tools and routes)
thermite plugins set-enabled web --enabled false --json

# Re-enable Web Research
thermite plugins set-enabled web --enabled true --json
```

## Configuration & secrets

Configure search and fetch backends in **Setup › Web** (`#/setup/web`). All backend API keys are encrypted with AES-256-GCM into Control's sealed secrets store (never returned in plaintext).

### Privacy-strict zero-key default

On a fresh install, only built-in **`direct`** URL fetching is active — Thermite sends **zero** unsolicited traffic to third-party search providers. **`parallel-free`** (anonymous MCP search + fetch via `https://mcp.parallel.ai/mcp`) stays **OFF** until an owner explicitly enables it in **Setup › Web**.

### Supported backends

| Category | Provider IDs | Notes |
| --- | --- | --- |
| **Built-in** | `direct`, `parallel-free` | `direct`: fetch-only, always available, zero keys. `parallel-free`: zero-key search + fetch, OFF by default until opted in. |
| **AI-Native** | `keiro`, `exa`, `firecrawl`, `tavily`, `perplexity`, `parallel`, `jina`, `linkup`, `valyu` | API-key search and/or fetch backends (`keiro` also supports native deep research; `jina` works with or without an API key). |
| **SERP** | `brave`, `serper`, `serpapi`, `you`, `kagi` | API-key web, news, and academic search engines. |
| **Self-Hosted** | `firecrawl-local`, `searxng` | Loopback/LAN HTTP endpoints (`firecrawl-local` defaults to `http://127.0.0.1:3002`; `searxng` defaults to `http://127.0.0.1:8888`, optional bearer token). |

> **Self-hosted Firecrawl sidecar:** Thermite bundles no AGPL code. You can run an external Firecrawl v2 sidecar locally and click **Detect localhost:3002** in **Setup › Web** to prioritize it ahead of `direct` for JS-rendered pages and PDFs.

### Workspace settings (**Setup › Web**)

- **Failover order:** Ordered `searchOrder` and `fetchOrder` chains automatically fall back to the next healthy backend on errors.
- **Budgets & size bounds:** `maxCallsPerTurn` (`1..200`, default `20`), `requestTimeoutMs` (`1000..60000`, default `15000`), and `maxBodyBytes` (`16 KiB..2 MiB`, default `2 MiB`).
- **Domain controls:** Workspace `allowDomains` and `blockDomains` policies apply across every fetch and search call.
- **Worker break-glass (`allowNonAirGappedWorkers`):** Defaults to `false` so code workers remain air-gapped.

## Usage

### Control UI & campaign overrides (`thermite.yaml`)

- Configure global providers, test connectivity, and edit failover chains in **Setup › Web** (`#/setup/web`).
- Override per-campaign web behavior in the campaign wizard's **Web search & fetch** section or directly in `thermite.yaml`:

```yaml
extensions:
  web:
    allowDomains:
      - docs.python.org
      - arxiv.org
    roleOverrides:
      teacher:
        enabled: true
      worker_code:
        enabled: false
```

By default, **`teacher`** and **`worker_research`** roles receive `web_fetch` (and `web_search`/`web_research` once a search backend is configured), while **`reviewer`**, **`auditor`**, and **`combiner`** never receive web tools. In `research` mode, pages fetched by `worker_research` or `teacher` via `web_fetch` or `web_research` are automatically admitted into Control's research source archive (returning `archivedSourceId`) so workers can cite them via `record_citation` and air-gapped `reviewer` can inspect them read-only via `list_sources`/`read_source`. Air-gapped code workers (`worker_code`) can still ask Teacher for external verification asynchronously via `request_research`, or receive direct web tools only when **both** workspace `allowNonAirGappedWorkers: true` and a campaign `roleOverrides.worker_code` opt-in are enabled.

See [Use Knowledge Base and web research](../../../../../docs/how-to/use-knowledge-and-web-research.md) for research workflows.

### CLI & API actions

Invoke actions via `thermite web <subcommand>` (or `thermite plugin web <subcommand>`), REST, or MCP:

```sh
# Check active failover chains, offline state, and domain policy
thermite web status --json

# Search across the configured search failover chain
thermite web search --query "SIMD matrix multiplication cache blocking" --count 5 --json

# Fetch a public URL as clean Markdown
thermite web fetch --url https://docs.python.org/3/library/timeit.html --format markdown --json

# Run cited multi-source research
thermite web research --question "Trade-offs of INT4 vs FP8 KV-cache quantization" --max-sources 4 --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`web.status`](/api/web/status/) | `GET /v1/plugins/web/status` | `web:read` | Inspect active search/fetch failover chains, offline state, budgets, and domain policies. |
| [`web.providers_list`](/api/web/providers-list/) | `GET /v1/plugins/web/providers` | `web:read` | List all configured and available backends with health and masked secret hints. |
| [`web.search`](/api/web/search/) | `POST /v1/plugins/web/search` | `web:search` | Search across the ordered Search failover chain with domain, recency, and topic filters. |
| [`web.fetch`](/api/web/fetch/) | `POST /v1/plugins/web/fetch` | `web:search` | Fetch a public HTTP/HTTPS URL as clean Markdown (`maxChars` `500..55000`, default `24000`). |
| [`web.research`](/api/web/research/) | `POST /v1/plugins/web/research` | `web:search` | Produce a cited Markdown dossier via native deep research or bounded search + fetch fan-out. |

## Security & isolation

- **Pre-flight DNS SSRF protection:** Before *every* fetch — including before forwarding a URL to `firecrawl-local` or cloud extractors — Thermite validates the target URL, rejects embedded credentials and private/loopback/link-local/IMDS IP ranges after DNS resolution, and intersects workspace, campaign, and caller domain policies.
- **Owner-only credential management:** Provider API key configuration, testing, and settings updates require an owner session (`auth: "owner"`), reject web-paired sessions (`403 FORBIDDEN`), and emit `thermite_audit` rows.
- **Offline mode & agent walls:** When `settings.offlineMode` is enabled, all outbound web actions return `403 FORBIDDEN` (`OFFLINE_MODE`) and zero web tools are offered to agents. Tool outputs are capped, secret-redacted, and tagged as untrusted external data.
- **Database isolation:** Provider configuration and workspace settings live strictly in the isolated `plugin_web` PostgreSQL schema.
