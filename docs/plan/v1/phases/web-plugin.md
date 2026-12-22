# Core Bundled Web Plugin, Teacher Research Loop & Lifecycle Hooks

**Track:** `Feature / Plugin` (bundled default-on `web` plugin + Core Teacher-loop triggers & `t.registerHook` seam)  
**Status:** `Built — Pending Human Checks`  
**Intake (Gate 1):** Owner request (`2026-12-20`) · Shipped as `REQ-134`–`REQ-139` in [`requirements.md`](../requirements.md) §5.31 (draft IDs `REQ-129`–`REQ-134`, sequenced immediately after `REQ-131`–`REQ-133` in [`teacher-visibility-session-isolation.md`](teacher-visibility-session-isolation.md); refines `REQ-011`, `REQ-014`, `REQ-015`, `REQ-103`) · Wave / Goal `v1.1 / Bundled Core Web Research & Teacher Loop`  
**UX Mockup (Gate 4):** `docs/plan/v1/mockups/web-plugin/` (`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, via `npm run ui:mockup` on `:5175` — verified in Chromium at `1440×900` & `390×844` Light & Dark; archived to `docs/plan/v1/mockups/_completed/web-plugin/` at Gate 6 close-out) · **LOC bound:** `<= 2,250` prod LOC + `<= 1,350` test LOC *(for this phase; [`teacher-visibility-session-isolation.md`](teacher-visibility-session-isolation.md) keeps its own `<= 780` prod LOC bound)*

- **Out-of-the-box external web research for `Teacher` and `Research` agents:** Ships `web` as a bundled default-on plugin (`packages/control/src/plugins/web/`, `bundled: true, defaultEnabled: true, core: false`) modeled on `fxbot`'s Web plugin, exposing `web_search`, `web_fetch` (clean Markdown), and `web_research` (multi-source cited dossier) with privacy-strict zero-key defaults (built-in SSRF-safe Direct Fetch always on; keyless Parallel Free MCP 1-click opt-in).
- **Unified 18-backend search & fetch catalog + `firecrawl-local` external sidecar:** Configures, seals keys for, tests, and prioritizes Keiro Labs (BrowserFoundry), Exa, Firecrawl Cloud, Firecrawl Local, Tavily, Brave, Perplexity, Parallel (API + Free MCP), Jina, Linkup, Serper, SerpApi, You.com, Kagi, Valyu, SearXNG, and built-in Direct Fetch in **Setup › Web** with automatic Search and Fetch fallback chains — keeping AGPL-3.0 `firecrawl-local` strictly as an optional external HTTP sidecar (`0` AGPL code in Thermite) behind Thermite's own pre-flight DNS SSRF check.
- **Event-driven Teacher research loop backed by Core plugin lifecycle hooks (`t.registerHook`):** Fires an asynchronous parallel `t=0` Teacher kickoff research pass on run start (zero worker startup blocking), adds a non-blocking worker `request_research` tool and manual `runs.trigger_teacher` Core action (`runs:write`), distills verified findings into curated `research/*.md` KB notes (`kb_write`), and routes all four Teacher-loop trigger points through Core `t.registerHook(...)` so future plugins can observe, enrich, suppress, or trigger Teacher rounds (with a dedicated [`plugin-lifecycle-hooks.md`](plugin-lifecycle-hooks.md) stub for full system-wide hook expansion).

**What prompted this:**
> *"I paused both campaigns last night because I think we need to fix the teacher loop. They need to be able to do external research to bring in knowledge otherwise models are flying blind."*  
> *"We want a web plugin that's default on the core set of plugins installed, modeled after the web plugin on fxbot. Plan that phase. The plugin adds new providers for web search like Exa, KeiroLabs, etc. (find all the common popular ones). Also research `firecrawl-local` (`github.com/firecrawl/firecrawl/tree/main/apps/local`)."*  
> *Locked via `/grill-me` (`2026-12-20`): build all three together in sequence — (1) Teacher session isolation + WIP/trace visibility, (2) Core bundled `web` plugin, and (3) Teacher loop triggers wired into Core `t.registerHook` lifecycle hooks (plus stub a future `plugin-lifecycle-hooks` phase).*

---

## 0. Core or plugin (Gate 3)

**Placement:** **Split cleanly between bundled default-on `Plugin (web)` + minimal `Core` hooks/action seam**, obeying [`README.md`](../README.md) §1 and [`decisions.md`](../decisions.md) §1:

1. **Bundled default-on plugin (`packages/control/src/plugins/web/`):** `bundled: true`, `defaultEnabled: true`, **`core: false`** (exact same lifecycle model as `nats` — seeded enabled once per fresh or upgraded DB via `bundledSeededSlugs`, yet still cleanly disableable in **Setup › Plugins** for strictly air-gapped deployments). Owns all 18 provider adapters, Direct Fetch HTML→Markdown, `web_research`, `plugin_web` Postgres tables, owner-session secret sealing, **Setup › Web** (`setup.section`), and **Campaign › Advanced › Web** (`campaign.advanced.section`).
2. **Deprecate & remove legacy `web_search` from `plugins/skills-mcp`:** `skills-mcp` remains default-OFF strictly for static `SKILL.md` packages and custom external `http_mcp`/`stdio_mcp` servers. Its barebones legacy `web_search` entry kind is deprecated and removed from active tool exposure/creation UI in favor of the bundled `web` plugin (existing stored `web_search` rows in `plugin_skills_mcp` are safely ignored with a clear migration notice rather than crashing DB load).
3. **Minimal `Core` seam (only what plugins plug into or what every run needs):**
   - **Core Trust-Wall (`packages/core/src/plugin/agent-extensions.ts`):**
     - Add `"web_fetch"` to `AGENT_EXTENSION_TOOL_TRANSPORTS` and enforce `offlineMode` blocking (`0` outbound calls) on both `"web_search"` and `"web_fetch"`.
     - Allow owner-configured bundled `web` search/fetch billing keys on both `teacher` (`advisor` + `bootstrap`) and `worker_research` by default (while keeping `skills-mcp` secret `http_mcp` and `stdio_mcp` strictly `teacher`-only + `agent_extension_approvals`-gated).
     - Support an explicit **two-key break-glass** for `worker_code` ONLY: requires (a) workspace owner opt-in toggle in **Setup › Web** (`auth: "owner"`, audited in `thermite_audit`, OFF by default) AND (b) explicit per-campaign opt-in in `manifest.extensions.web` (`roleOverrides.worker_code: true`), while **Judge-side `reviewer`, `auditor`, and `combiner` stay structurally air-gapped (`0` web tools ever)**.
   - **Core Lifecycle Hooks (`PluginApi.registerHook` in `packages/core/src/plugin/`):** First-class typed hook primitive starting with 4 Teacher-loop events (`run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`) with deterministic ordering, per-hook timeout (`5s`), error isolation (hook failure never crashes a run), and bounded payload modification — designed to expand cleanly across all lifecycle events in [`plugin-lifecycle-hooks.md`](plugin-lifecycle-hooks.md).
   - **Core Action & Worker Tool (`packages/core/src/api/actions.ts`, `packages/control/src/engine/`):**
     - One new Core action: `runs.trigger_teacher` (`POST /v1/runs/:runId/trigger-teacher`, `runs:write`, idempotent against active lease) for on-demand Teacher rounds with optional `topic` / `laneId`.
     - One new non-blocking worker host tool: `request_research({ question, context?, urgency? })` so air-gapped code workers can ask Teacher asynchronously to look up an external spec/paper/repo without breaking their air-gap.
     - Additive optional `focusTopic?: string` and `researchRequests?: readonly ResearchRequestItem[]` on `teacher.triggered` / `trigger_advisor` effect and `RunState` (zero Core SQL migrations — stored in existing event-sourced run state!).

- **Smallest `PluginApi` hook added:** `t.registerHook<E extends PluginHookEvent>(event: E, handler: PluginHookHandler<E>, opts?: { priority?: number; timeoutMs?: number }): () => void` (`minThermite` stays `"1.0.0"`, additive, `plugin-breaks.json` stays `[]`).
- **Idle cost when disabled / in `offlineMode`:** `0` background processes, `0` timers, `0` bundled Chromium/Rust binaries, `0` outbound network calls in `offlineMode`. Disabling `web` in **Setup › Plugins** unloads all routes, actions, agent tools, and UI bundle bytes (`0` `plugin_web` boot queries).

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite Today (Exact Files Inspected)

- **Existing bundled plugins:** [`packages/control/src/plugins/loader.ts:25-30`](../../../../packages/control/src/plugins/loader.ts#L25-L30) (`BUILTIN_BUNDLED_PLUGIN_SLUGS`: `git-sync`, `nats`, `dashboards`, `notebooks`), [`packages/control/src/runtime.ts:8693-8735,9365-9405`](../../../../packages/control/src/runtime.ts#L8693-L8735) (`BUNDLED_PLUGINS` + `bundledSeededSlugs` idempotent DB bootstrap), [`scripts/dev-portal.mjs:624-670`](../../../../scripts/dev-portal.mjs#L624-L670), and [`scripts/generate-registries.mjs:470-564`](../../../../scripts/generate-registries.mjs#L470-L564).
- **Existing Trust-Wall & `AgentRoleExtension` seam:** [`packages/core/src/plugin/agent-extensions.ts:14-98,982-1070,1260-1380`](../../../../packages/core/src/plugin/agent-extensions.ts#L14-L98) and [`packages/control/src/engine/agent-extensions.ts:1-225`](../../../../packages/control/src/engine/agent-extensions.ts#L1-L225). Already validates `writes: false`, `readOnly !== false`, `destructive !== true`, `<= 60 KiB` scrubbed tool output, `offlineMode` blocking, and `manifest.extensions.<slug>` Tier 2 overrides.
- **Existing SSRF & HTML-stripping primitives:** [`packages/control/src/walls/ssrf.ts:1-92`](../../../../packages/control/src/walls/ssrf.ts#L1-L92) (`assertPublicUrl`, `isPrivateOrReservedIp`, `createSsrfSafeFetch` with DNS resolution + redirect credential stripping + IPv4/IPv6/NAT64/link-local/RFC1918 blocking) and [`packages/control/src/engine/research.ts:179-294`](../../../../packages/control/src/engine/research.ts#L179-L294) (`stripHtmlToText`, bounded stream reading).
- **Existing Teacher trigger state machine:** [`packages/core/src/machine/reduce.ts:505-547,2734-2767`](../../../../packages/core/src/machine/reduce.ts#L505-L547) and [`packages/core/src/machine/events.ts:450-465`](../../../../packages/core/src/machine/events.ts#L450-L465). Currently `teacher.triggered` already exists, but periodic Teacher waits a full `teacherIntervalMs = 3_600_000` (1 hour) after `run.started` before firing for the first time, has no manual Door action, and has no worker `request_research` path.
- **Why existing `plugins/skills-mcp` wasn't enough:** [`plugins/skills-mcp/src/web-search.ts:1-265`](../../../../plugins/skills-mcp/src/web-search.ts#L1-L265) is default-OFF, ships `0` search providers out of the box, lacks `web_fetch` (returning only 600-char snippets), and lacks `web_research`.
- **Live field evidence (`2026-12-20`):** On two paused GPU Goal campaigns, Teacher burned `162k–173k` input tokens/call on colliding sessions while guessing at public Hugging Face quantization internals (`s_blk`, row scaling) without external search or page reading.

### 1.2 Prior Art: `fxbot` Web Plugin (`github.com/iammrduncan/fxbot`, Apache-2.0)

Modeled directly on `fxbot`'s Web plugin design (`fxbot.sh`, Apache-2.0 — already credited in [`CREDITS.md`](../../../../CREDITS.md)):
- **Three clean agent tools:**
  1. `web_search` — web search returning ranked titles, URLs, snippets, and optional dates/scores.
  2. `web_fetch` — fetches a target URL and returns clean LLM-ready Markdown.
  3. `web_research` — deeper multi-step web research combining query fan-out, top-result fetching, and cited evidence synthesis (or native provider deep-research endpoint such as Keiro `/api/v2/deep`).
- **Unified multi-provider catalog & priority chains:** Clean provider setup where users add API keys or self-hosted endpoints, test connectivity inline, and order Search and Fetch providers independently.
- **Intentional Thermite security adaptations (where Thermite diverges from `fxbot`):**
  1. **No logged-in host browser scraping (`browser: true` omitted):** Autonomous multi-day research runs on shared servers must never touch a user's authenticated Chromium cookies/sessions. Dynamic JS and PDF rendering are delegated cleanly to optional external `firecrawl-local` (clean headless Chromium) or cloud extractors.
  2. **Privacy-strict zero-key default (owner decision, `2026-12-20`):** Unlike `fxbot`'s default-ON Parallel Free tier, Thermite ships **Direct SSRF-safe Fetch always on** while keeping **Parallel Free MCP (`https://mcp.parallel.ai/mcp`) as a 1-click opt-in toggle** (OFF by default so fresh installs send zero search queries to any third party until the owner clicks Enable or seals an API key).
  3. **Core Trust-Wall & explicit air-gap break-glass:** `worker_code`, `reviewer`, `auditor`, and `combiner` stay air-gapped by default; only `worker_code` can ever opt out via explicit workspace-owner + per-campaign consent with prominent warning and run provenance.

### 1.3 Popular Web Search & Fetch Provider Audit (18 Backends)

Verified public API contracts, auth headers, endpoints, and capability matrices across the active 2026 AI-agent web search & extraction ecosystem:

| # | Provider | ID | Caps | Auth Header / Param | Verified Endpoint(s) | Notes & Strengths |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | **Direct Fetch (Built-in)** | `direct` | `fetch` | None (zero-key) | Direct SSRF-safe HTTPS (`createSsrfSafeFetch`) | **Always-on baseline fetcher**; HTML → clean Markdown, raw GitHub/HF/arXiv/JSON/plain text (`<= 2 MiB` bounded read) |
| 1 | **Parallel Free (Keyless MCP)** | `parallel-free` | `search`, `fetch` | None (anonymous) | `POST https://mcp.parallel.ai/mcp` *(Streamable HTTP MCP)* | **1-click opt-in toggle (OFF by default)**; anonymous IP rate limits; strictly blocked in `offlineMode` |
| 2 | **Keiro Labs (BrowserFoundry)** | `keiro` | `search`, `fetch`, `deep` | `Authorization: Bearer keiro_...` | `POST https://api.keirolabs.cloud/api/v2/search/lite`, `/v2/search/content`, `/v2/extract`, `/v2/deep` | Quality-filtered AI search (spam scoring), Markdown content, JSON-schema extract, native `/v2/deep` multi-step research, `zdr: true` zero-data-retention |
| 3 | **Exa** | `exa` | `search`, `fetch` | `x-api-key` | `POST https://api.exa.ai/search`, `/contents` | Neural/semantic + auto/keyword search; strong on technical blogs, papers, GitHub repos, highlights & full text |
| 4 | **Firecrawl Cloud** | `firecrawl` | `search`, `fetch`, `map` | `Authorization: Bearer fc-...` | `POST https://api.firecrawl.dev/v2/search`, `/v2/scrape`, `/v2/map` | Single-call search + Markdown, JS rendering, PDF/doc extraction, docs/GitHub indices |
| 5 | **Firecrawl Local (Sidecar)** | `firecrawl-local` | `fetch`, `map` *(+ opt. `search`)* | Optional `Authorization: Bearer <token>` | `http://127.0.0.1:3002/v2/scrape`, `/v2/map`, `GET /health` *(user-configurable loopback/LAN)* | Single Rust binary (`apps/local`, ~11 MB idle RAM, local Chromium + `pdf-inspector`/`anydoc`). **AGPL-3.0 external sidecar only — never bundled** (see §1.4) |
| 6 | **Tavily** | `tavily` | `search`, `fetch` | `Authorization: Bearer tvly-...` | `POST https://api.tavily.com/search`, `/extract` | Reliable agentic RAG search, domain include/exclude, batch URL extraction |
| 7 | **Brave Search** | `brave` | `search` | `X-Subscription-Token` | `GET https://api.search.brave.com/res/v1/web/search` | Independent non-Google index, privacy-first, predictable `$5/1k` pricing |
| 8 | **Perplexity Search** | `perplexity` | `search` | `Authorization: Bearer pplx-...` | `POST https://api.perplexity.ai/search` | Fast ranked web results from Perplexity's index with recency/domain filtering |
| 9 | **Parallel AI (API Key)** | `parallel` | `search`, `fetch` | `x-api-key` *(or `Bearer pak_`)* | `POST https://api.parallel.ai/v1/search`, `/v1/extract` | Token-dense objective-guided excerpts + extract; `$5/mo` free credits on funded accounts |
| 10 | **Jina AI** | `jina` | `search`, `fetch` | `Authorization: Bearer jina_...` *(opt. low-rate keyless)* | `GET https://s.jina.ai/<query>`, `GET https://r.jina.ai/<url>` (`Accept: application/json`) | Fast clean Markdown reader (`r.jina.ai`) and search (`s.jina.ai`) |
| 11 | **Linkup** | `linkup` | `search`, `fetch` | `Authorization: Bearer ...` | `POST https://api.linkup.so/v1/search`, `/v1/fetch` | Source-grounded search + JS-capable Markdown fetch (`renderJs`) |
| 12 | **Serper** | `serper` | `search` | `X-API-KEY` | `POST https://google.serper.dev/search` | Fast, low-cost Google organic SERP JSON |
| 13 | **SerpApi** | `serpapi` | `search` | `api_key` query param *(redacted in logs)* | `GET https://serpapi.com/search.json` | Multi-engine SERP (Google, Google Scholar, Bing) |
| 14 | **You.com** | `you` | `search` | `X-API-Key` | `GET https://api.ydc-index.io/search` | LLM-ready multi-snippet web & news results |
| 15 | **Kagi Search** | `kagi` | `search` | `Authorization: Bot ...` | `GET https://kagi.com/api/v0/search` | Ad-free, high-signal technical & independent web index |
| 16 | **Valyu** | `valyu` | `search`, `fetch` | `x-api-key` | `POST https://api.valyu.ai/v1/search`, `/v1/contents` | Unified open web + arXiv/PubMed/patents/financial datasets |
| 17 | **SearXNG (Self-Hosted)** | `searxng` | `search` | Optional Bearer / Basic / custom header | `GET <baseUrl>/search?q=...&format=json` | Open-source self-hosted metasearch (loopback/LAN opt-in, zero vendor lock-in; note public instances often disable `format=json`) |

*(Note: Microsoft retired Bing Web Search APIs in 2025 and Google restricted legacy Custom Search JSON; the 18 backends above reflect the active 2026 developer & AI-agent ecosystem.)*

### 1.4 Deep-Dive Research: `firecrawl-local` (`github.com/firecrawl/firecrawl/tree/main/apps/local`)

| Dimension | Verified Finding | Architectural Implication for Thermite |
| --- | --- | --- |
| **Runtime & Footprint** | Single standalone Rust binary (`cargo install firecrawl-local` or `cargo build --release` in `apps/local`). `~11 MB` idle RAM; **zero** Docker Compose, Postgres, Redis, RabbitMQ, or Playwright cluster required (unlike full self-hosted `apps/api`). | Ideal lightweight local fetcher for a Thermite Control host or lab server — dramatically lighter than deploying Firecrawl's 5-container stack. |
| **HTTP API Compatibility** | `firecrawl-local serve` exposes Firecrawl **v2 API** on `http://127.0.0.1:3002` (`GET /health`, `POST /v2/scrape`, `POST /v2/map`, `POST /v2/crawl`, `POST /v2/search`). Exact same `/v2/scrape` schema (`{ url, formats: ["markdown"], onlyMainContent: true }` → `{ success, data: { markdown, metadata } }`) as Firecrawl Cloud. | One shared Firecrawl v2 adapter handles **both** `firecrawl` (Cloud) and `firecrawl-local` (Local) cleanly with zero duplicated wire logic. |
| **JS Rendering & PDFs** | Hooks into an existing host Chrome/Chromium binary for JS-heavy SPAs (falling back gracefully to static HTML if Chromium is absent) and parses PDFs/Office docs natively in Rust via `pdf-inspector` and `anydoc`. | Solves the two biggest gaps of plain `fetch()` for technical research (JS-rendered docs sites and arXiv / vendor whitepaper PDFs) without adding Chromium or PDF dependencies to Thermite Control. |
| **Local vs. Cloud Routing (`FIRECRAWL_CLOUD`)** | `/v2/scrape`, `/v2/map`, and `/v2/crawl` execute locally with zero API key. By default (`FIRECRAWL_CLOUD=auto`), `/v2/search`, Alexandria providers, and blocked-page fallbacks route to Firecrawl Cloud (sending a random install ID + tool name). `FIRECRAWL_CLOUD=search` limits cloud calls to search; **`FIRECRAWL_CLOUD=off`** guarantees strictly local execution. | **Setup › Web › Firecrawl Local** recommends `FIRECRAWL_CLOUD=off firecrawl-local serve` by default (pure local fetch paired with any search provider or SearXNG), and clearly labels `search` on `firecrawl-local` as optional/off unless the user opts in. |
| **Bind Security & SSRF** | Binds `127.0.0.1:3002` by default; binding non-loopback (`--host 0.0.0.0`, needed when Thermite Control runs in a container reaching the host) **requires `--token <TOKEN>`** (`Authorization: Bearer <TOKEN>`). Blocks private/metadata IPs by default unless `--allow-private` is passed. | **Defense-in-depth:** Thermite's `web` plugin ALWAYS runs `assertPublicUrl()` (Thermite's own DNS-resolving SSRF guard) on the **target URL** *before* sending it to `firecrawl-local`, so even if a user accidentally runs `--allow-private`, an agent can never use `web_fetch` to hit `127.0.0.1:8800`, NATS `:4222`, Postgres, or link-local cloud metadata addresses. |
| **License (CRITICAL)** | **AGPL-3.0** (`github.com/firecrawl/firecrawl`). Thermite is **Apache-2.0** (Decision #2 explicitly bars embedding AGPL-3.0 components in Thermite). | **HARD BOUNDARY:** Never vendor, compile, or ship `firecrawl-local` in Thermite's repo or Docker images. Integrate strictly over HTTP as an optional user-installed external sidecar with 1-click `Detect localhost:3002` probe and automatic fallback to built-in Direct Fetch when unreachable. |

- **What was NOT tested yet:** Real latency, RSS under concurrent `web_research` fetches, and JS-heavy/PDF extraction accuracy of a live `firecrawl-local` binary (verified during Gate 6 Human Checks).

---

## 2. Key takeaways (All 8 Design Decisions Locked via `/grill-me`, `2026-12-20`)

1. **Sequenced 3-part rollout:** Build cleanly in order: **(1)** [`teacher-visibility-session-isolation.md`](teacher-visibility-session-isolation.md) (`REQ-126`–`REQ-128`: isolated ephemeral Teacher sessions, live WIP diff/preview inspection, persisted UI trace hydration) → **(2)** Core bundled `web` plugin (`REQ-129`–`REQ-131`) → **(3)** Teacher loop triggers & Core `t.registerHook(...)` lifecycle hooks (`REQ-132`–`REQ-134`), plus stub [`plugin-lifecycle-hooks.md`](plugin-lifecycle-hooks.md) for future system-wide hooks.
2. **Bundled default-on, disableable (`core: false, defaultEnabled: true`), deprecating `skills-mcp` `web_search`:** Auto-enabled on every fresh and upgraded DB via `bundledSeededSlugs` (like `nats`), still disableable in **Setup › Plugins** for air-gapped labs. Legacy `web_search` inside optional `plugins/skills-mcp` is deprecated and removed in favor of `web`.
3. **Privacy-strict zero-key defaults:** Built-in Direct SSRF-safe Fetch is always on; **Parallel Free MCP** (`https://mcp.parallel.ai/mcp`) is a **1-click opt-in toggle (OFF by default)** until enabled by the owner or superseded by an API-key / SearXNG provider.
4. **All 18 backends + `firecrawl-local` prioritized ahead of Direct Fetch:** Ship all 18 providers in one table-driven registry. Keep `firecrawl-local` strictly as an external HTTP sidecar (`0` AGPL code in Thermite); when enabled & healthy, run `firecrawl-local` ahead of Direct Fetch (with automatic fallback to Direct Fetch on error/unreachable) and always enforce Thermite's own pre-flight DNS `assertPublicUrl` check on target URLs.
5. **Default roles + two-key break-glass for `worker_code` only:** Default ON for `teacher` (`advisor` + `bootstrap`) and `worker_research` (both may use owner-sealed `web` billing keys). Breaking air-gap for `worker_code` requires (a) workspace owner opt-in in **Setup › Web** (`auth: "owner"`, `thermite_audit`) AND (b) per-campaign opt-in with an explicit campaign-creation warning banner (reproducibility, contamination, prompt injection, search credits) + a quiet non-air-gapped provenance indicator on the Run summary. Judge-side `reviewer`, `auditor`, and `combiner` **always stay air-gapped**.
6. **Async `t=0` Teacher kickoff + `request_research` + `runs.trigger_teacher` via Core `t.registerHook`:** Run Teacher kickoff asynchronously in parallel with epoch baseline / worker startup (zero blocking); let air-gapped workers invoke non-blocking `request_research`; let operators/orchestrators invoke `runs.trigger_teacher`; route all trigger points through Core `t.registerHook(...)`.
7. **Curated KB only:** Teacher distills verified findings + verbatim source URLs into concise `research/*.md` KB items via `kb_write` (auto-surfacing `research/*.md` summaries in worker KB briefs), while raw fetched pages stay in `agent_trace` / virtual buffers.
8. **Calm, slot-native UI:** **Setup › Web** (`setup.section`), **Campaign › Advanced › Web** (`campaign.advanced.section`), quiet **`Run Teacher`** button in Run Workspace `Teacher` view, and scannable `web_search`/`web_fetch`/`web_research`/`request_research` labels in `AgentThreadView` — `0` new Core nav items, `0` new plugin UI slots, `0` modals.

---

## 3. Contract, UX & implementation

### Proposed requirements rows (to append to [`docs/plan/v1/requirements.md`](../requirements.md) upon Gate 5 sign-off)

| ID | Wave · Phase · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-129` | `v1.1` · `Core Bundled Web Plugin` · `Proposed` | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want a bundled default-on (yet disableable) `web` plugin modeled on `fxbot` that gives `Teacher` and `Research` agents `web_search`, `web_fetch`, and `web_research` tools with privacy-strict zero-key defaults, retiring legacy `web_search` in `skills-mcp`. | **Accept:** `packages/control/src/plugins/web/` registers as a bundled plugin (`bundled: true, defaultEnabled: true, core: false`, seeded via `bundledSeededSlugs`, `plugin_web` schema, `0` core SQL migrations); exposes `web_search`, `web_fetch`, and `web_research` via `AgentRoleExtension` (`writes: false`, `readOnly: true`, `<= 60 KiB` scrubbed output with `WEB_DATA_NOTICE`, default `20` calls/turn budget); Direct SSRF-safe Fetch is always on while `parallel-free` MCP is 1-click opt-in (OFF by default); `offlineMode: true` blocks both `"web_search"` and `"web_fetch"` in Core Trust-Wall and plugin execution (`0` outbound fetches); legacy `web_search` in `plugins/skills-mcp` is deprecated/removed from active exposure and creation UI (existing DB rows ignored safely). **Parity:** `web.{status,providers_list,search,fetch,research}` plugin actions (REST, MCP, `ThermiteClient`, `thermite plugin web`, `/v1/catalog.json`), `AgentRoleExtension`, `Setup › Web`. | Owner `/grill-me` (`2026-12-20`), refines `REQ-011`, `REQ-014`, `REQ-103` |
| `REQ-130` | `v1.1` · `Core Bundled Web Plugin` · `Proposed` | As a **Solo Builder**, I want built-in support for all 18 major AI search & fetch providers (Keiro Labs, Exa, Firecrawl Cloud, Firecrawl Local, Tavily, Brave, Perplexity, Parallel API/Free, Jina, Linkup, Serper, SerpApi, You.com, Kagi, Valyu, SearXNG, Direct Fetch) with separate ordered Search/Fetch fallback chains and owner-only key sealing. | **Accept:** Table-driven registry implements all 18 adapters with verified endpoints/headers, seals API keys strictly via `auth: "owner"` routes (`t.secrets`, rejecting Bearer tokens, `viaWebPairing`, and internal agents `403`, emitting `thermite_audit`), redacts all secrets including query-param keys (`SerpApi`) from logs/errors, automatically fails over on `429`/`5xx`/timeout across separate Search and Fetch priority chains, and supports inline live `Test` per provider. **Parity:** `Setup › Web`, `Campaign › Advanced › Web`, `web.*` actions, CLI `thermite plugin web`. | Owner `/grill-me` (`2026-12-20`), refines `REQ-103` |
| `REQ-131` | `v1.1` · `Core Bundled Web Plugin` · `Proposed` | As a **Self-Hosted Operator**, I want first-class HTTP integration with an optional local `firecrawl-local` sidecar (`http://127.0.0.1:3002`) prioritized ahead of Direct Fetch when healthy, without bundling AGPL-3.0 code or creating local-network SSRF risks. | **Accept:** `firecrawl-local` shares the Firecrawl v2 adapter against a user-configured loopback/LAN URL (`default http://127.0.0.1:3002`) with optional sealed Bearer token, probes `GET /health` in `Test`/`Detect`, prioritizes ahead of Direct Fetch when enabled & healthy with automatic fallback to Direct Fetch when unreachable, ALWAYS runs Thermite's pre-flight DNS `assertPublicUrl` SSRF guard on agent-supplied target URLs *before* forwarding to `firecrawl-local`, and contains `0` AGPL-3.0 code/binaries in Thermite. **Parity:** `Setup › Web › Firecrawl Local`, `web.fetch`, `AgentRoleExtension`. | Owner `/grill-me` (`2026-12-20`), aligns with Decision #2 |
| `REQ-132` | `v1.1` · `Core Bundled Web Plugin` · `Proposed` | As a **Solo Builder**, I want explicit two-key air-gap break-glass controls so I can optionally grant `worker_code` web access on specific campaigns with clear warnings and provenance, while Judge-side `reviewer`, `auditor`, and `combiner` always stay air-gapped. | **Accept:** `teacher` (`advisor` + `bootstrap`) and `worker_research` receive `web` tools (and owner-sealed `web` billing keys) by default; `worker_code` stays air-gapped unless BOTH (a) workspace owner enables `"Allow non-air-gapped web access for code workers"` in **Setup › Web** (`auth: "owner"`, `thermite_audit`) AND (b) the campaign explicitly enables `worker_code` in `manifest.extensions.web`; campaign creation/edit displays a prominent flat-hairline warning listing reproducibility, contamination, prompt-injection, and search-credit effects; active runs with non-air-gapped workers display a quiet provenance badge in Run summary; `reviewer`, `auditor`, and `combiner` structurally receive `0` web tools regardless of config. **Parity:** Core Trust-Wall, `Setup › Web`, `Campaign › Advanced › Web`, `RunView`. | Owner `/grill-me` (`2026-12-20`), refines `REQ-103` |
| `REQ-133` | `v1.1` · `Core Bundled Web Plugin` · `Proposed` | As a **Solo Builder**, I want Teacher to automatically run an asynchronous parallel kickoff research round when a run starts, respond to non-blocking worker `request_research` questions, accept manual `runs.trigger_teacher` requests, and distill verified external findings into curated `research/*.md` KB notes. | **Accept:** On run start, Control fires an async parallel `teacher.triggered` (`reason: "kickoff"`) without blocking epoch baseline or worker lanes; air-gapped code workers receive non-blocking `request_research({ question, context?, urgency? })` (recording a pending request on run state and dispatching `teacher.triggered` with `reason: "worker_research_request"` if no Teacher lease is active); new Core action `runs.trigger_teacher` (`POST /v1/runs/:runId/trigger-teacher`, `runs:write`, REST/MCP/`ThermiteClient`/CLI/UI) triggers a Teacher round with optional `topic` and `laneId`; when `web_*` tools are active, `advisors.ts` instructs Teacher to verify unfamiliar specs/repos/papers against primary sources and write curated, URL-cited `research/*.md` notes via `kb_write` (auto-surfaced in worker KB briefs; raw pages never auto-dumped to KB). **Parity:** `CORE_ACTIONS` (`runs.trigger_teacher`), `advisors.ts`, `scheduler.ts`, `RunView`, `docs/reference/api-mcp-cli.md`. | Owner `/grill-me` (`2026-12-20`), refines `REQ-011`, `REQ-015` |
| `REQ-134` | `v1.1` · `Core Bundled Web Plugin` · `Proposed` | As a **Plugin Author**, I want Core lifecycle hooks (`t.registerHook`) covering the Teacher research loop (`run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`) so plugins can observe, enrich, suppress, or trigger Teacher rounds cleanly without patching Core. | **Accept:** `PluginApi.registerHook(event, handler, opts?)` registers typed, priority-ordered lifecycle hooks on `PluginHost` with per-hook timeout (`default 5s`), fail-open error isolation (logged, never crashing runs), and bounded return payloads (`extraPrompt` capped `<= 4 KiB` and scrubbed; `skip: boolean`; `triggerTeacher?: { reason, topic? }`); Teacher kickoff, worker `request_research` routing, and pre/post-round extension cues execute through this hook pipeline; unloading a plugin automatically unregisters all its hooks; future full-system hook review is stubbed at [`plugin-lifecycle-hooks.md`](plugin-lifecycle-hooks.md). **Parity:** `@thermite/core/plugin`, `PluginHost`, `packages/control/src/runtime.ts`. | Owner `/grill-me` (`2026-12-20`) |

---

### 3.1 Core & Plugin Actions, Owner Routes & `PolicyGrant` (Gate 3 — Surface Parity)

#### New Core Action (`1` additive `CORE_ACTIONS` entry — `docs/reference/api-mcp-cli.md` regenerated in same commit)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `runs.trigger_teacher` | `POST /v1/runs/:runId/trigger-teacher` · `runs_trigger_teacher` · `thermite runs trigger-teacher <runId> [--topic ...] [--lane ...]` | `runs:write` (+ `runIds`/`campaignIds` scope) | Yes *(returns `{ triggered: false, reason: "already_running" }` if a Teacher lease is active)* |

#### Bundled `web` Plugin Actions & Owner Routes (`0` changes to `REST_NON_ACTION_ALLOWLIST`)

| Action / Route | HTTP / MCP / CLI | `PolicyGrant` / Auth | Idempotent? |
| --- | --- | --- | --- |
| `web.status` | `GET /v1/plugins/web/status` · `web_status` · `thermite plugin web status` | `web:read` | Yes |
| `web.providers_list` | `GET /v1/plugins/web/providers` · `web_providers_list` · `thermite plugin web providers-list` | `web:read` | Yes |
| `web.search` | `POST /v1/plugins/web/search` · `web_search` · `thermite plugin web search` | `web:search` | Yes |
| `web.fetch` | `POST /v1/plugins/web/fetch` · `web_fetch` · `thermite plugin web fetch` | `web:search` | Yes |
| `web.research` | `POST /v1/plugins/web/research` · `web_research` · `thermite plugin web research` | `web:search` | Yes |
| *(Owner route)* `POST /v1/plugins/web/providers/:providerId/configure` | REST only (UI Setup) | `auth: "owner"` *(interactive owner session only; blocks Bearer & `viaWebPairing`; emits `thermite_audit`)* | Yes |
| *(Owner route)* `DELETE /v1/plugins/web/providers/:providerId/credentials` | REST only (UI Setup) | `auth: "owner"` + `thermite_audit` | Yes |
| *(Owner route)* `POST /v1/plugins/web/providers/:providerId/test` | REST only (UI Setup) | `auth: "owner"` | Yes |
| *(Owner route)* `PATCH /v1/plugins/web/settings` | REST only (UI Setup) | `auth: "owner"` + `thermite_audit` | Yes |
| *(Public UI asset)* `GET /v1/plugins/web/ui.js` | Browser ESM module | `auth: "public"` | Yes |

- **Agent wall check:**
  - Internal `run_worker` and `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) across all Door/REST/MCP/plugin endpoints regardless of grant (including `runs.trigger_teacher` and all `web.*` actions).
  - Judge-side `reviewer`, `auditor`, and `combiner` **always** receive `0` web tools regardless of workspace or campaign settings.
  - `worker_code` receives `0` web tools unless BOTH workspace owner enables `allowNonAirGappedWorkers` (`auth: "owner"`, `thermite_audit`) AND the campaign explicitly sets `manifest.extensions.web.roleOverrides.worker_code = true`.
  - Target-URL SSRF guard (`assertPublicUrl`) runs before **every** `web_fetch` call — including before forwarding to `firecrawl-local` or cloud extractors.

---

### 3.2 Core Lifecycle Hook Contract (`t.registerHook` — Foundation for `plugin-lifecycle-hooks.md`)

```ts
// packages/core/src/plugin/hooks.ts (pure Sans-I/O types + runner)
export type PluginHookEvent =
  | "run.started"
  | "teacher.before_round"
  | "teacher.after_round"
  | "worker.research_requested";

export type PluginHookPayloads = Readonly<{
  "run.started": {
    input: Readonly<{ runId: string; campaignId: string; mode: RunMode; objective?: string; hasActiveWebTools: boolean }>;
    output: Readonly<{ triggerTeacher?: { reason: string; topic?: string } } | void>;
  };
  "teacher.before_round": {
    input: Readonly<{ runId: string; mode: RunMode; reason: string; targetId?: string; focusTopic?: string; pendingRequests: readonly WorkerResearchRequest[] }>;
    output: Readonly<{ skip?: boolean; skipReason?: string; extraPrompt?: string } | void>;
  };
  "teacher.after_round": {
    input: Readonly<{ runId: string; mode: RunMode; reason: string; sessionId?: string; directiveCount: number; summary?: string }>;
    output: void;
  };
  "worker.research_requested": {
    input: Readonly<{ runId: string; laneId: string; attemptId?: string; request: WorkerResearchRequest }>;
    output: Readonly<{ suppressTrigger?: boolean; topicOverride?: string; extraPrompt?: string } | void>;
  };
}>;
```

- **Execution invariants:** Deterministic order (`priority ASC`, then registration order); each handler wrapped in `AbortSignal.timeout(timeoutMs ?? 5_000)` + `try/catch` (fail-open, logged); `extraPrompt` scrubbed and capped to `<= 4 KiB` UTF-8 across all hooks combined; Core registers its default `run.started` kickoff handler (firing `teacher.triggered` with `reason: "kickoff"` when `teacherIntervalMs > 0` and `!run.advisorsPaused`) and default `worker.research_requested` handler through the **exact same pipeline** so plugins can extend or override them cleanly!

---

### 3.3 Agent Tool Contracts (`web_search`, `web_fetch`, `web_research`, `request_research`)

1. **`web_search({ query, count?, domains?, excludeDomains?, recency?, topic?, provider? })`** (`transport: "web_search"`, `teacher` / `worker_research` / opt-in `worker_code`):
   - Exposed when at least one search provider is enabled (`parallel-free` toggled ON or an API-key / SearXNG provider configured). Runs through ordered Search fallback chain (`429`/`5xx`/timeout failover). Returns `{ notice, query, providerUsed, fallbackAttempts?, results: [{ title, url, snippet, publishedAt?, score? }] }`.
2. **`web_fetch({ url, maxChars?, format?, onlyMainContent?, provider? })`** (`transport: "web_fetch"`, always available when `web` plugin enabled & `!offlineMode`):
   - Runs `assertPublicUrl(url)` + domain policy first, then executes through ordered Fetch chain (`firecrawl-local` when enabled & healthy → configured cloud extractors → always-on built-in **Direct SSRF-safe Fetch**).
   - Direct Fetch handles `text/html` (semantic HTML-to-Markdown preserving headings, fenced `<pre><code>` blocks, lists, tables, links; stripping nav/footer/script/style), `text/markdown`, `text/plain`, `application/json`, with `<= 2 MiB` bounded read and `15s` timeout.
   - Returns `{ notice, url, finalUrl, title, providerUsed, contentType, truncated, sha256, markdown }`.
3. **`web_research({ question, queries?, maxSources?, maxCharsPerSource?, mode? })`** (`transport: "web_search"`):
   - Fast path: invokes Keiro `/api/v2/deep` (`zdr: true` when enabled) if Keiro is active and `mode !== "local_orchestration"`.
   - Provider-agnostic path: runs `<= 3` queries → dedupes canonical URLs → runs `assertPublicUrl` on each → fetches top `maxSources` (`default 4`, max `6`, concurrency `3`) via Fetch chain → returns a URL-cited dossier capped inside `60 KiB` for Teacher to distill into `research/*.md` via `kb_write`.
4. **`request_research({ question, context?, urgency? })`** *(Core worker host tool — non-blocking, air-gap safe)*:
   - Available to `worker_code` lanes when Teacher is enabled (`teacherIntervalMs > 0 && !advisorsPaused`).
   - Appends a deduplicated pending `WorkerResearchRequest` (`<= 5` open per run, `<= 1 KiB` each), invokes `worker.research_requested` hooks, and dispatches `teacher.triggered` (`reason: "worker_research_request"`) asynchronously if no Teacher lease is active. Immediately returns `{ queued: true, requestId, note: "Teacher will research this asynchronously and save findings to research/ in the KB. Continue working in the meantime." }` so the worker is never blocked!

---

### 3.4 UX & IA Check (Gate 4)

- **Nav / plugin slot:** Uses strictly existing locked slots — **`setup.section`** (`Setup › Web`), **`campaign.advanced.section`** (Campaign Create / Edit Advanced › Web), plus quiet inline affordances inside existing **Run Workspace** (`Run Teacher` action in `Teacher` trace view, non-air-gapped provenance cue in Run summary when active, and scannable `web_search`/`web_fetch`/`web_research`/`request_research` labels in `AgentThreadView`). **Zero** new Core nav items, **zero** new plugin UI slots, **zero** modals.
- **Clutter & subtraction:**
  - **Removes** legacy `web_search` option from `Skills & MCP` UI (`One home, one word`: all web providers live exclusively in **Setup › Web**).
  - Keeps **Setup › Providers** strictly for LLM model providers.
  - **Setup › Web** presents:
    1. **Routing & Defaults bar** (ordered Search chain + ordered Fetch chain, privacy-strict `Parallel Free MCP` 1-click opt-in switch, role defaults showing `Teacher` + `Research` active and `Reviewer`/`Auditor`/`Combiner` locked air-gapped, plus the explicit owner-only `"Allow non-air-gapped web access for code workers"` break-glass switch).
    2. **Configured Providers** (inline status dot, capability tags `Search`/`Fetch`/`Deep`, expandable inline `Configure / Update key` + `Test` + `Disable` matching `Setup › Providers`).
    3. **Firecrawl Local card** (inline `Detect localhost:3002` health probe, optional Bearer token input, copyable 2-line `FIRECRAWL_CLOUD=off firecrawl-local serve` snippet, transparent external AGPL-3.0 sidecar note).
    4. **Add Provider catalog** grouped cleanly into *AI-Native Search & Extract*, *Search Indices & SERP*, and *Self-Hosted / Local*.
  - **Campaign › Advanced › Web** shows per-campaign enable/provider/domain override and — whenever `worker_code` web access is toggled ON — renders a prominent flat `1px` `border-needs-edge` hairline warning banner (zero colored left border!) spelling out the reproducibility, contamination, prompt-injection, and credit-usage effects before saving/starting.
  - **Run Workspace › Live trace (`Teacher` tab):** Shows cohesive Teacher rounds (combining `REQ-127` with `web_search`/`web_fetch`/`web_research`/`kb_write` tool rows + summary prose + flat hairline Directives footer + `Load earlier history`) alongside a quiet **`Run Teacher`** hairline trigger (expanding inline optional research topic input).
- **Left-border = selected only:** Zero colored or thick left borders on provider cards, air-gap warnings, directives, or offline banners — flat `1px` hairlines (`border-border`, `border-needs-edge`, `border-wrong-edge`) and `6px` `M.Dot` status indicators throughout.
- **Real-app mockup (`docs/plan/v1/mockups/web-plugin/`):** Built via `npm run ui:mockup:patch` covering `Setup › Web`, `Campaign › Advanced › Web` (with non-air-gapped worker warning), and `Run Workspace › Teacher` (with `web_search`/`web_fetch`/`web_research` trace + `Run Teacher` trigger + non-air-gapped Run summary indicator) across `fresh-install`, `active-lab`, and `attention-needed` in Light & Dark at `1440×900` & `390×844`.

---

### 3.5 Files, Schema & Cut Line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/plugin/{hooks.ts,types.ts,host.ts,agent-extensions.ts}` | Pure Sans-I/O `PluginHookEvent`/`registerHook` runner; `"web_fetch"` transport + `offlineMode` enforcement; bundled `web` billing-key allowance on `teacher` + `worker_research` + explicit two-key break-glass for `worker_code` (Judges always locked) | `~180` |
| `packages/core/src/{api/actions.ts,machine/events.ts,machine/reduce.ts,machine/state.ts}` | Add `runs.trigger_teacher` `ActionDef`; additive `focusTopic` & `researchRequests` on `teacher.triggered`/`RunState` | `~95` |
| `packages/control/src/plugins/web/{plugin.json,src/catalog.ts,src/store.ts}` | Bundled manifest (`defaultEnabled: true, core: false`), 18-provider declarative catalog, `plugin_web` schema (`providers`, `settings`) on `PluginSql` | `~390` |
| `packages/control/src/plugins/web/src/{direct-fetch.ts,providers.ts,research.ts}` | Built-in Direct SSRF-safe HTML→Markdown fetcher, all 18 provider adapters (incl. shared Firecrawl v2 Cloud/Local + Parallel Free MCP Streamable HTTP + Keiro `/v2/{search/lite,search/content,extract,deep}`), `web_research` orchestrator | `~740` |
| `packages/control/src/plugins/web/src/{actions.ts,index.ts}` | 5 `t.registerActions` (`web.*`) + 4 `auth: "owner"` routes with `thermite_audit` + `AgentRoleExtension` (`web_search`, `web_fetch`, `web_research`, per-turn call budget) + `ui.js` route | `~380` |
| `packages/control/src/plugins/web/ui/client.mjs` | Zero-bare-import browser ESM UI for **Setup › Web** (`setup.section`) and **Campaign › Advanced › Web** (`campaign.advanced.section`) with non-air-gapped warning | `~440` |
| `packages/control/src/{plugins/loader.ts,runtime.ts,engine/advisors.ts,engine/scheduler.ts,door/handlers.ts}` + `scripts/{dev-portal,generate-registries}.mjs` | Wire bundled `"web"` plugin; wire `t.registerHook` (`run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`) + async `t=0` kickoff + worker `request_research` tool + `runs.trigger_teacher` handler + conditional external-research Teacher prompt | `~210` |
| `plugins/skills-mcp/src/{index.ts,actions.ts,catalog.ts}` + `ui/client.mjs` | Deprecate & remove legacy `web_search` tool exposure and creation UI in favor of bundled `web` (safely ignore pre-existing DB rows) | `-90 / +20` |
| `packages/ui/src/app/{AgentThreadView.tsx,LiveTracePanel.tsx,RunView.tsx}` | Add `web_search`/`web_fetch`/`web_research`/`request_research` tool labels, quiet `Run Teacher` trigger wired to `runs.trigger_teacher`, and non-air-gapped worker provenance indicator | `~90` |
| **Tests** (`packages/control/tests/web-plugin.test.ts`, `packages/core/tests/{agent-extensions,plugin-hooks}.test.ts`, `packages/control/tests/teacher-loop-triggers.test.ts`) | Unit/mock tests for all 18 adapters, Direct HTML→Markdown, Firecrawl Local pre-flight SSRF & `/health`, failover, two-key break-glass & Judge air-gap invariants, `offlineMode` (`0` fetches), owner-session-only auth, `t.registerHook` timeout/fail-open, async `t=0` kickoff, worker `request_research`, `runs.trigger_teacher`, and Teacher→KB E2E | `~1,200` |

- **Build sequence (3 clean commits/milestones):**
  1. **Phase A (prerequisite):** Build [`teacher-visibility-session-isolation.md`](teacher-visibility-session-isolation.md) (`REQ-126`–`REQ-128`) so Teacher runs in clean ephemeral sessions with live WIP visibility and persisted UI trace hydration.
  2. **Phase B:** Build bundled `web` plugin (`REQ-129`–`REQ-132`) + deprecate `skills-mcp` `web_search`.
  3. **Phase C:** Build Core `t.registerHook` + async `t=0` kickoff + worker `request_research` + `runs.trigger_teacher` (`REQ-133`–`REQ-134`) + UI `Run Teacher` button.
- **Schema / migrations:** Isolated in `plugin_web` schema (`plugin_web.providers`, `plugin_web.settings`) via `PluginSql` — `0` Core SQL migrations.
- **Not in this phase:**
  - Logged-in host Chromium scraping (`browser: true` from `fxbot`).
  - Bundling or auto-downloading AGPL-3.0 `firecrawl-local` binaries.
  - Full system-wide hook catalog beyond Teacher loop (stubbed in [`plugin-lifecycle-hooks.md`](plugin-lifecycle-hooks.md)).
- **Cut order if LOC bound is pressured:**
  1. Split Tier 2 search adapters (`serpapi`, `you`, `kagi`, `valyu`) into an immediate follow-up PR (`-160 LOC`).
  2. Drop the optional inline query preview box inside Setup › Web (keeping per-provider `Test`, `-80 LOC`).
  3. **Never cut:** Trust-Wall air-gap, two-key break-glass + campaign creation warning, pre-flight `assertPublicUrl` before `firecrawl-local`/cloud, `offlineMode` (`0` fetches), owner-session-only secret sealing, Direct Fetch fallback, `t.registerHook` Teacher seam, or `runs.trigger_teacher`.

---

## 4. Checklist (Gate 6)

**M1. Core seam, hooks, provider adapters & security walls**
- [x] Core Trust-Wall & hook tests prove `"web_fetch"` + `"web_search"` fail closed in `offlineMode` (`0` fetches), `reviewer`/`auditor`/`combiner` always receive `0` web tools, `worker_code` requires BOTH workspace break-glass and per-campaign opt-in, `skills-mcp` secret `http_mcp`/`stdio_mcp` walls remain unchanged, and `t.registerHook` enforces ordering, timeouts, and fail-open isolation.
- [x] Pure/mocked HTTP adapter tests cover all 18 providers (`direct`, `parallel-free`, `keiro`, `exa`, `firecrawl`, `firecrawl-local`, `tavily`, `brave`, `perplexity`, `parallel`, `jina`, `linkup`, `serper`, `serpapi`, `you`, `kagi`, `valyu`, `searxng`) including auth headers, secret redaction (incl. SerpApi query param), and automatic Search/Fetch failover.
- [x] Adversarial SSRF tests prove `web_fetch` and `web_research` reject `127.0.0.1`, `localhost`, link-local cloud metadata addresses, RFC1918, IPv6 ULA/NAT64, and DNS-rebinding redirects **before** hitting either Direct Fetch or `firecrawl-local`.
- [x] Owner-session security tests prove `configure`, `delete credentials`, `test`, and `settings` reject Bearer tokens (`autonomous_delegate`), `viaWebPairing`, and internal `run_worker`/`run_advisor` (`403 FORBIDDEN`) and emit `thermite_audit` rows.
- [x] Unified action parity verified for `runs.trigger_teacher` (`CORE_ACTIONS`) and `web.*` (REST, MCP, `ThermiteClient`, CLI `thermite runs trigger-teacher` / `thermite plugin web`, OpenAPI, `/v1/catalog.json`).

**M2. Teacher loop integration, UI & docs**
- [x] End-to-end Teacher loop tests prove: async `t=0` kickoff triggers without blocking workers, worker `request_research` queues & triggers Teacher asynchronously without breaking air-gap, `runs.trigger_teacher` triggers immediately with custom topic, and Teacher writes curated URL-cited `research/*.md` notes via `kb_write` that appear in worker KB briefs.
- [x] Real browser check (`npm run dev:portal`, live built `packages/ui/dist/`) at `1440×900` & `390×844` in Light & Dark for **Setup › Web**, **Campaign › Advanced › Web** (incl. non-air-gapped warning), **Run Workspace › Teacher** (`Run Teacher` + `web_*` tool labels), and Run summary `Workers: web` provenance indicator across all 16 surface × viewport × theme combinations: `0` console/page errors, `0` failed requests, `0px` horizontal overflow, `0` disallowed left borders.
- [x] Full repo checks verified on integrated `v1` (`733947b4`): `typecheck` (19/19), `lint` (724 files), `check:design`, `check:boundaries`, `build:ui`, `generate-api-docs --check`, `generate-registries --check`, `check:public --untracked` (1455 files, `0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`, and full `npm test` (with final clean re-run on HEAD after this doc update).
- [x] Updated `CREDITS.md` (`fxbot` Web plugin + external HTTP AGPL-3.0 `firecrawl-local` sidecar + `SearXNG`), `docs/reference/api-mcp-cli.md`, `plugins/registry.json` + `docs/_site/public/plugins/registry.json`, and `REQ-134`–`REQ-139` (draft IDs `REQ-129`–`REQ-134`) in [`docs/plan/v1/requirements.md`](../requirements.md) §5.31.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Configure at least one cloud search provider (e.g. Exa or Keiro) in **Setup › Web**, click `Test`, verify live results return and secret key never re-appears in UI or logs.
- [ ] Start `FIRECRAWL_CLOUD=off firecrawl-local serve` locally, click `Detect / Test` on **Firecrawl Local** in **Setup › Web**, and verify a JS-heavy docs page or arXiv PDF fetches cleanly as Markdown.
- [ ] Unpause a real Goal campaign and verify Teacher runs its `t=0` / manual research pass using `web_search`/`web_fetch`, writes a verified `research/*.md` note to KB, displays every web call cleanly in the `Teacher` tab, and workers consume the KB brief on the next turn.

---

## 5. Locked Decisions (`/grill-me`, `2026-12-20`) & Owner Sign-Off (Gate 5 — Hard Stop)

All 8 design branches resolved via `/grill-me` on `2026-12-20`:
1. **Sequenced scope:** Build all three together in sequence — (1) [`teacher-visibility-session-isolation.md`](teacher-visibility-session-isolation.md), (2) Core bundled `web` plugin, (3) Teacher loop triggers pulled into Core `t.registerHook(...)` hooks + stub [`plugin-lifecycle-hooks.md`](plugin-lifecycle-hooks.md).
2. **Lifecycle & `skills-mcp` cleanup:** `bundled: true, defaultEnabled: true, core: false` (like `nats`); keep `skills-mcp` for skills + MCP servers and deprecate/remove its legacy `web_search`.
3. **Zero-key defaults:** Privacy-strict — Direct SSRF-safe Fetch always on; Parallel Free MCP is a 1-click opt-in toggle (OFF by default).
4. **Catalog & `firecrawl-local`:** All 18 backends in one table-driven registry; `firecrawl-local` strictly as an optional external HTTP sidecar (`0` AGPL-3.0 code in Thermite), prioritized ahead of Direct Fetch when healthy (automatic fallback to Direct Fetch), with Thermite pre-flight DNS SSRF validation on target URLs.
5. **Roles & break-glass:** Default ON for `teacher` (`advisor` + `bootstrap`) and `worker_research` (both may use owner-sealed `web` billing keys). Explicit two-key break-glass (workspace owner toggle in **Setup › Web** + per-campaign opt-in with creation warning & Run summary provenance badge) for `worker_code` ONLY; Judge-side `reviewer`/`auditor`/`combiner` stay strictly air-gapped.
6. **Teacher triggers & hooks:** Async parallel `t=0` kickoff on run start (non-blocking) + non-blocking worker `request_research` tool + manual `runs.trigger_teacher` Core action, all routed through Core `t.registerHook(...)`.
7. **KB storage:** Curated `research/*.md` notes via `kb_write` only (auto-surfaced in worker KB briefs); raw fetched pages stay in `agent_trace` / turn buffers.
8. **UI placement:** `Setup › Web` (`setup.section`) + `Campaign › Advanced › Web` (`campaign.advanced.section`) + quiet `Run Teacher` trigger in Run Workspace `Teacher` view; build Gate 4 real-app mockup next before Gate 5 build sign-off.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: `All 8 /grill-me calls locked 2026-12-20; awaiting Gate 4 mockup review`.

---

## What the build changed

*Updated at Gate 6 build completion; move this doc and `docs/plan/v1/mockups/web-plugin/` to `_completed/` only after the owner verifies Human Checks.*
- **Commits on `v1`:** `6bb22087` (Core `PluginApi.registerHook`, `"web_fetch"` transport & two-key Trust-Wall, `runs.trigger_teacher` in `CORE_ACTIONS`), `aa8f8c07` (bundled `web` plugin 18-provider engine/Direct Fetch/`web_research`/`ui/client.mjs` + `skills-mcp` legacy `web_search` retirement), `347fa97f` (bundled `web` Control/scripts wiring, `runs.trigger_teacher` Door handler, async `t=0` kickoff, code-worker `request_research`, all 4 `t.registerHook` dispatches, regenerated `docs/reference/api-mcp-cli.md` & `plugins/registry.json`), `094c545d` (UI `Run Teacher` trigger, `Workers: web` provenance indicator, `AGENT_TOOL_LABELS`, `?advanced=1`, `requirements.md` §5.31, `CREDITS.md`), and `733947b4` (isolated 3 existing worker/auditor mock harnesses in `engine-e2e.test.ts`, `mockup-api.test.ts`, and `p2-control.test.ts` from the new async `t=0` Teacher kickoff).
- **Requirement ID mapping:** Shipped in [`docs/plan/v1/requirements.md`](../requirements.md) §5.31 as **`REQ-134`–`REQ-139`** (mapped from draft IDs `REQ-129`–`REQ-134` because `REQ-126`–`REQ-130` were already occupied by §5.29 and Rule 4 forbids renumbering).
- **Plan vs. built deltas:** All 8 `/grill-me` decisions implemented cleanly (`0` Core SQL migrations, `0` AGPL-3.0 code in Thermite, isolated `plugin_web` schema, privacy-strict Direct Fetch + 1-click opt-in Parallel Free MCP, all 18 adapters, pre-flight DNS & post-redirect SSRF guards, owner-session-only credential/settings routes with `thermite_audit`, two-key `worker_code` break-glass + structural Judge air-gap, `runs.trigger_teacher` across REST/MCP/CLI/`ThermiteClient`, `t.registerHook` with 5s timeout & fail-open isolation, async `t=0` kickoff, non-blocking `request_research` with `<= 5`/`<= 1 KiB`/dedup + curated URL-cited `research/*.md` KB prompt guidance). Hardening deltas added during build/verification: (1) added `TeacherRunLease.consumedResearchRequestIds` so `advisor.completed` clears consumed requests race-free without losing sub-millisecond concurrent requests; (2) replaced uncompiled `sm:w-56` with `sm:w-44` in `packages/control/src/plugins/web/ui/client.mjs` so compiled-CSS plugin verification passes cleanly; (3) isolated 3 pre-existing mock harnesses (`733947b4`) that assumed no `t=0` Teacher turn opened before worker/auditor turns.
- **Actual LOC vs. bound:** Web + hooks + integration (`6bb22087` + `aa8f8c07` + `347fa97f` + `094c545d` + `733947b4`): `+8,753 / -409` prod LOC (`+6,468 / -338` bundled `web` + `skills-mcp` cleanup, `+685 / -17` Core hooks & Trust-Wall, `+812 / -30` Control wiring/triggers, `+788 / -24` shared UI integration) + `+5,236 / -98` test LOC + `+79 / -17` docs/registry LOC vs. initial `<= 2,250` prod / `<= 1,350` test estimate — overage reflects implementing all 18 provider adapters in full rather than deferring Tier 2 adapters, zero-dep HTML→Markdown & browser ESM UI surfaces, and deep adversarial test suites (`web-plugin.test.ts`, `teacher-loop-triggers.test.ts`, `plugin-hooks-web-trust.test.ts`, `teacher-trace-web-ui.test.ts`).
- **Checks run & follow-ups:** Verified on integrated `v1` (`733947b4`) across `typecheck` (19/19), `lint` (724 files), `check:design`, `check:boundaries`, `build:ui`, `generate-api-docs --check`, `generate-registries --check`, `check:public --untracked` (1455 files), `bash -n setup.sh deploy/thermite && sh -n join.sh`, full `npm test`, and live headless Chromium inspection (`packages/ui/dist/` served by `scripts/dev-portal.mjs`) across all 16 surface × viewport (`1440×900`, `390×844`) × theme (`Light`, `Dark`) combinations (`0` console/page/network errors, `0px` horizontal overflow, `0` disallowed left borders). Remaining before archiving this doc and `docs/plan/v1/mockups/web-plugin/` to `_completed/`: owner Human Checks with live cloud search / `firecrawl-local` sidecar / active Goal campaign.
