# Bundled `web` Plugin

Bundled optional plugin (`core: false`, `defaultEnabled: true`, `packages/control/src/plugins/web/`) providing SSRF-safe web search, HTML-to-Markdown URL fetching, and cited multi-source research for Teacher advisors, `research`-mode workers, Thermy, and Door API/CLI callers.

## Unified Actions & Owner Management Routes

All five operational actions are declared in [`src/actions.ts`](./src/actions.ts) (`WEB_PLUGIN_ACTIONS`) and exposed over REST, policy-filtered MCP (`web_*`), `/v1/catalog.json`, and `thermite plugin web <subcommand>`:

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `web.status` | `GET /v1/plugins/web/status` | `web:read` | Inspect active search/fetch failover chains, offline state, turn budgets, and domain policies. |
| `web.providers_list` | `GET /v1/plugins/web/providers` | `web:read` | List every backend from [`src/catalog.ts`](./src/catalog.ts) with capabilities, configuration state, masked secret hint, and health. |
| `web.search` | `POST /v1/plugins/web/search` | `web:search` | Run a web search across the ordered Search failover chain (`count` `1..20`, domain filters, `recency`, `topic`). |
| `web.fetch` | `POST /v1/plugins/web/fetch` | `web:search` | Fetch a public HTTP/HTTPS URL as clean Markdown (`maxChars` `500..55000`, default `24000`) with pre-flight DNS SSRF validation. |
| `web.research` | `POST /v1/plugins/web/research` | `web:search` | Produce a cited Markdown dossier via native deep research (`keiro` `/api/v2/deep`) or fan-out search + fetch (`<= 3` queries, `<= 6` sources). |

Owner-only configuration routes (`auth: "owner"`, rejecting `viaWebPairing === true` and audited in `thermite_audit`):

- `POST /v1/plugins/web/providers/:providerId/configure` — save API keys (sealed in `t.secrets` as `provider:<id>`), endpoints, options, and enabled flags.
- `DELETE /v1/plugins/web/providers/:providerId/credentials` — clear stored credentials (`?remove=true` also deletes the provider row).
- `POST /v1/plugins/web/providers/:providerId/test` — run a live connectivity probe and record health status.
- `PATCH /v1/plugins/web/settings` — update `searchOrder`, `fetchOrder`, `parallelFreeEnabled`, `allowNonAirGappedWorkers`, `maxCallsPerTurn` (`1..200`, default `20`), `requestTimeoutMs` (`1000..60000`, default `15000`), `maxBodyBytes` (`16 KiB..2 MiB`, default `2 MiB`), `allowDomains`, and `blockDomains`.

## Search & Fetch Backends (`src/catalog.ts`)

Backends are grouped into four categories with ordered failover chains stored in `plugin_web.web_settings` and `plugin_web.web_providers` ([`migrations/001_init.sql`](./migrations/001_init.sql)):

| Category | Provider IDs | Capabilities & Auth |
| --- | --- | --- |
| **Built-in** | `direct`, `parallel-free` | `direct` (fetch-only, always ON, zero keys); `parallel-free` (search + fetch via `https://mcp.parallel.ai/mcp`, **OFF by default** until explicitly opted in). |
| **AI-Native** | `keiro`, `exa`, `firecrawl`, `tavily`, `perplexity`, `parallel`, `jina`, `linkup`, `valyu` | API-key search and/or fetch backends (`keiro` also supports native multi-step `research`; `jina` works with or without an API key). |
| **SERP** | `brave`, `serper`, `serpapi`, `you`, `kagi` | API-key search engines (general, news, academic/Scholar, independent web indexes). |
| **Self-Hosted** | `firecrawl-local`, `searxng` | Loopback/LAN HTTP endpoints (`allowHttpLan: true`, optional bearer auth). `firecrawl-local` defaults to `http://127.0.0.1:3002` (fetch-first; search requires `options.enableSearch: true`); `searxng` defaults to `http://127.0.0.1:8888`. |

### Privacy-Strict Zero-Key Default & Optional `firecrawl-local` Sidecar

- **Zero unsolicited third-party traffic:** On a fresh install, only built-in **`direct`** fetch is active. **`parallel-free`** (anonymous Streamable HTTP MCP) stays **OFF** until an owner enables it in **Setup › Web** (`#/setup/web`).
- **External AGPL `firecrawl-local` sidecar:** Thermite bundles zero AGPL code. Operators may run an external Firecrawl v2 sidecar (e.g. `http://127.0.0.1:3002`) and click **Detect localhost:3002** in **Setup › Web** to prioritize it ahead of `direct` for JS-rendered pages and PDFs.
- **Pre-flight DNS SSRF guard ([`src/direct-fetch.ts`](./src/direct-fetch.ts)):** Before *every* fetch — including before forwarding any target URL to `firecrawl-local` or cloud extractors — Thermite validates the URL with `assertSafeTargetUrl` (rejects credentials, private/loopback/link-local/IMDS IPs after DNS resolution, and enforces workspace/campaign/caller domain allowlist intersections and `blockDomains`).

## Teacher Research Loop & Two-Key `worker_code` Break-Glass

- **Agent roles (`AgentRoleExtension`):** Registers read-only `web_fetch` (always when online) plus `web_search` and `web_research` (when at least one search backend is active), capped per turn by `maxCallsPerTurn` and truncated to `MAX_EXTENSION_TOOL_OUTPUT_BYTES` with secret redaction and an untrusted-data notice (`WEB_DATA_NOTICE`).
  - **`teacher` & `worker_research`:** Enabled by default when online (unless disabled in `manifest.extensions.web`).
  - **`reviewer`, `auditor`, `combiner`:** Structurally denied (`[]`).
  - **`worker_code` (two-key break-glass):** Air-gapped by default. Code workers receive web tools only when **both** keys are explicitly enabled: (1) workspace setting `allowNonAirGappedWorkers: true` in **Setup › Web**, **and** (2) per-campaign `manifest.extensions.web.roleOverrides` opting `worker_code` into `web_search`, `web_fetch`, or `web_research`.
- **Teacher research loop:**
  - At run start (`t=0`), Core's `run.started` hook triggers a `kickoff` Teacher pass when `teacherIntervalMs > 0`.
  - Air-gapped code workers can request external verification asynchronously via Core's `request_research({ question, context?, urgency? })` tool, and operators or Thermy can trigger a targeted pass on demand with `runs.trigger_teacher`.
  - This plugin registers a `teacher.before_round` hook (`priority: 50`) that advertises active search/fetch failover chains and instructs Teacher to distill verified primary-source findings with URLs into concise `research/*.md` Knowledge Base notes via `kb_write`.
- **UI slots ([`plugin.json`](./plugin.json)):** Serves `GET /v1/plugins/web/ui.js` (`auth: "public"`) into `setup.section` (**Setup › Web**) and `campaign.advanced.section` (**Web search & fetch** per-campaign overrides).
- **Offline mode:** When `settings.offlineMode` is active, all outbound web actions return `403 FORBIDDEN` (`OFFLINE_MODE`) and zero web tools are offered to agents.

## Testing

```sh
node scripts/test.mjs packages/control/tests/web-plugin.test.ts
```
