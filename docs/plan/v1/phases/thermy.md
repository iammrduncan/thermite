# Core `thermy` Plugin (In-Process `@iammrduncan/fxbot-sdk` + `plugins/permissions`) & Chat-First Home Redesign

**Track:** `Phase / Architecture` + `Feature / Plugin` *(core default bundled plugin `packages/control/src/plugins/thermy/` running `iammrduncan/fxbot` **in-process** via `@iammrduncan/fxbot-sdk` + `plugins/permissions`, paired with minimal additive Core UI slots and runtime bridge hooks, Morning Desk Home, and Gmail-style Inbox)*  
**Status:** `Built — Pending Human Checks`  
**Intake (Gate 1):** Issue `#21` / Goal `266` (`docs/plan/goals/266-thermy.goal`) & Goal `260` (`docs/plan/goals/260-fxbot-and-thermite.goal`) · Refines `REQ-042` & `REQ-040` and proposes **`REQ-140`–`REQ-143`** (for [`requirements.md`](../requirements.md) at Gate 6) · Wave / Goal **`v1.0.0-alpha.1` pre-release UX priority** *(pulled forward from `v1.3 / Goal 14` by owner directive)*  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/thermy/`](../mockups/thermy/) *(`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, pinned to `baseCommit = 6d974580` on the Cozy/Glass/Crisp + 3D Blue Flame Thermy UI, previewed via `npm run ui:mockup` at `1440px` & `390px`, Light & Dark, across `6` views [`1. Home (Morning Desk — locked)`, `2. Inbox (Gmail-style)`, `3. Thermy`, `4. Corner (⌘J)`, `5. Setup › Thermy`, `6. Plugins`] × `4` states [`Active + Ask`, `Auto Mode`, `Fresh / Empty`, `No Model / Degraded`] × `3` surfaces [`Cozy`, `Glass`, `Crisp`])*  
**Verified `v1` Baseline (`HEAD` `1e38dd9a`):** `CORE_ACTIONS = 89` · `PLUGIN_UI_SLOTS = 12` · `PLUGIN_CATEGORIES = 11` · `BUNDLED_PLUGINS = 5` (`dashboards` [`core: true`], `notebooks` [`core: true`], `git-sync`, `nats`, `web`) · Magnesium `Cozy` (default) / `Glass` / `Crisp` surfaces + 3D interactive Blue Flame Thermy (`@iammrduncan/magnesium/avatars`) · `AuthPlugin` extension point (`PluginApi.registerAuthProvider`)  
**LOC bound:** `<= 2,200` prod LOC (`Core UI/bridge/policy additive hooks <= 240`, `Bundled thermy plugin in-process @fxbot/sdk adapter + actions + Door tool bridge <= 720`, `Thermy Magnesium UI across Home / Inbox / Workbench / Corner / Setup <= 1,100`, `Deploy/backup/--no-thermy wiring <= 140`; est. `~1,850`) + `<= 1,000` test LOC (est. `~850`) *(plus `~120 LOC` upstream prep in `iammrduncan/fxbot@0.17.0` to publish `@iammrduncan/fxbot-sdk`)* · **Deployment impact:** **Control stack only** (`3` containers unchanged: `control`, `nats`, `db`; `0` new Dockerfiles/images; `0` runner or `join.sh` changes).

- **Real `fxbot` (`v0.17.0`) running IN-PROCESS — zero extra containers, zero re-implemented chat loop:** Thermy embeds `@iammrduncan/fxbot-sdk` (`createFxbot`) directly inside Control's bundled core plugin `packages/control/src/plugins/thermy/` (`core: true`, `defaultEnabled: true`), giving real durable multi-session threads, `/fresh` & `/compact`, `Library`, `Memories`, and `plugins/permissions` with **zero second Dockerfile, zero `:8787` reverse-proxy gate, zero `:8801` internal LLM proxy, and zero second Node V8 heap**.
- **Defense-in-depth tool execution & strict first-class plugin allowlist:** Thermy executes Thermite actions in-process through `door.execute(...)` with **`effectiveGrant = callerGrant ∩ thermyGrant`** (no `"plugin:*"` wildcard, hard `agent:thermy → 403` guard against self-approval, and zero confused-deputy privilege escalation), every non-read-only tool call is gated by `fxbot`'s **`plugins/permissions`** defaulting to **`ask`** (`auto` / `yolo` switchable), and only an **explicit allowlist of vetted first-class `fxbot` plugins** may be enabled (blocking arbitrary third-party Git/code installs as well as incompatible official plugins like `web-pairing`, `computer`, `herdr`, and `web`).
- **Chat-first Morning Desk Home + Gmail-style Inbox + 100% single-action-surface parity:** Core `HomeView.tsx` gains one domain-agnostic **`home.main`** slot (`12 → 13` slots, falling back verbatim to the built-in `HomeView` inside `PluginErrorBoundary` or when `--no-thermy` is set), `App.tsx` mounts the locked **`shell.corner`** slot (`⌘J` / `Ctrl+J`) using generic slot metadata (`0` Thermy-specific strings in Core UI), and every operational read/write is declared once via `PluginApi.registerActions` (`thermy.*`) — zero wildcard HTTP proxies.

**What prompted this:**
> Owner directive: *"I'd like to get thermy added as a core default plugin before shipping our alpha its a huge UX part. And I'd like to redesign the home page around first chat with thermy and sessions/active campaigns below etc..."*  
> Owner decisions locked through mockup & 3-model architecture review (`2026-12-22`):
> 1. **In-process `@iammrduncan/fxbot-sdk`** (no sidecar container) now that arbitrary third-party `fxbot` code plugins are banned — matching Goal `266` (*"It runs inside Thermite, on fxbot's agent core as a library. No fxbot needs to run."*).
> 2. **Morning Desk Home** + **Gmail-style Inbox** (main canvas only, no secondary folder/label rail) + dedicated **Thermy** workbench + **`⌘J` Corner** + **`Setup › Thermy`**.
> 3. **First-class `fxbot` plugins only** (explicit allowlist), **`--no-thermy`** opt-out in `setup.sh`, and **dual DB backup** (`thermite` + `thermy_fxbot`).

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core Bundled Plugin (`packages/control/src/plugins/thermy/`, `BUNDLED_PLUGINS`, `core: true`, `defaultEnabled: true`)** running **`@iammrduncan/fxbot-sdk` in-process**, paired with minimal 100% additive Core UI slots and policy boundaries (`0` breaking changes; `plugin-breaks.json` stays `[]`).

Why **In-Process `@iammrduncan/fxbot-sdk`** beats a sidecar container (unanimously validated by 3 independent source-level audits of `thermite` + `fxbot@0.17.0`):
1. **Eliminates ~600–850 prod LOC & 4 whole infrastructure layers:** No `deploy/Dockerfile.thermy`, no `thermy` Compose service, no `thermy-gate.mjs` (`:8787`), no unpublished `:8801` HTTP LLM proxy, no `THERMITE_FXBOT_API_SECRET` / `THERMITE_LLM_PROXY_SECRET` / `/etc/thermite/thermy-secret.key` / `thermite-thermy` UID, no 2-image `thermite update` rollback, and no `podman-compose 1.3.0` circular-dependency boot races.
2. **Direct in-memory LLM & Door integration (zero secret duplication, native Responses API):**
   - Control injects its own `ProviderAuthCoordinator` (`REQ-124`/`REQ-125`), `createAnthropicMessagesFetch` (prompt caching + extended thinking), and `thermite_llm_requests` logger directly into `createFxbot({ fetch })` — storing **`0` upstream API keys and `0` OAuth refresh tokens** in `thermy_fxbot` and supporting native `chatgpt_plan` / `grok_plan` Responses endpoints without a Chat-Completions translator.
   - `thermite-bridge` calls `door.execute(...)` directly in TypeScript with **`effectiveGrant = callerGrant ∩ thermyGrant`** — zero stored long-lived MCP bearer token, zero loopback JSON-RPC hop, and full `ActionDef` Zod + `thermite_audit` enforcement.
3. **1024 MB RAM floor & seamless local dev:** Shares Control's existing V8 process (`~30–45 MB` active heap vs `~160–280 MB` for two extra Node processes in a sidecar; **`0 MB`, `0` timers, `0` PG pools** when disabled or `--no-thermy`). Bare `npm run control` works natively in 1 process against `compose.dev.yaml`'s PG 18.
4. **Separate `thermy_fxbot` DB inside existing PG 18 container (mandatory even in-process):**
   - Both Thermite (`packages/control/src/plugins/web`) and `fxbot` (`plugins/web`) map to schema **`plugin_web`** (direct collision!), and `@workflow/world-postgres` hardcodes root `workflow`, `workflow_drizzle`, and `graphile_worker` schemas.
   - Keeping a dedicated database **`thermy_fxbot`** inside Thermite's existing `pgvector/pgvector:0.8.7-pg18-trixie` container keeps `thermite` DB 100% clean (`0` Core migrations, `0` schema collisions) and makes `--no-thermy` leave zero extra tables behind.
   - **Critical PG 18 detail:** `ensure_thermy_db()` MUST run **`CREATE EXTENSION IF NOT EXISTS vector;`** inside `thermy_fxbot` as superuser `thermite` before `fxbot` boots — otherwise `fxbot/packages/sdk/src/migrations/0005_memories.sql` crashes under a `NOSUPERUSER` role.
5. **Fast PGlite tests & `dev:portal` via `ThermyBackend` interface:** `@workflow/world-postgres` requires TCP `pg.Pool` + `LISTEN`/`NOTIFY` and `0005_memories.sql` requires `pgvector` (absent in PGlite). Putting a thin `ThermyBackend` interface behind `packages/control/src/plugins/thermy/` lets unit tests and `npm run dev:portal` run fast in-memory with a deterministic stub while real PG 18 CI tests exercise real `@iammrduncan/fxbot-sdk` + `plugins/permissions`.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement | Rationale (Gate 3) |
| --- | --- | --- |
| Add `"home.main"` to `PLUGIN_UI_SLOTS` (`12 → 13`) + `CORE_BUNDLED_PLUGIN_PREFIXES` (`"thermy"`) + exclude `CORE_BUNDLED_PLUGIN_PREFIXES` from `"plugin:*"` wildcard in `evaluate.ts` + default `POLICY_PROFILES` (`thermy:read` on `viewer`, `thermy:{read,chat,approve}` on `operator`, `thermy:*` on `owner`) | **Core (`packages/core/src/{plugin/manifest.ts,policy/{evaluate,profiles}.ts,api/door.ts}`)** | Closes the `"plugin:*"` self-approval loophole structurally and keeps `PolicyGrant` composable (`run_worker` / `run_advisor` stay structurally denied `403 FORBIDDEN`). |
| Mount `home.main` slot (`PluginErrorBoundary` + `renderDefault()`) in `HomeView.tsx`; mount `shell.corner` (`⌘J` / `Ctrl+J` + `routeContext`) in `App.tsx` driven strictly by generic tab/slot flags (`suppressesCorner`, `navSection`, `hidesHomeNeedsBadge`, `composerSelector`); expose `magnesium.loadChat()` & `brand.Thermy` on `plugin-bridge.ts` | **Core UI (`packages/ui/src/{App.tsx,app/HomeView.tsx,app/plugin-bridge.ts}`)** | `0` Thermy-specific identifiers or imports in `HomeView.tsx` or `App.tsx`; when `thermy` is absent, disabled (`--no-thermy`), or throws, `HomeView` renders identically to today and `shell.corner` renders `0` DOM nodes. |
| Bundled Core Plugin `packages/control/src/plugins/thermy/`: `plugin.json` (`core: true`, `defaultEnabled: true`), `plugin_thermy` metadata table (with `owner_principal_id DEFAULT 'owner'`), `ThermyBackend` (`FxbotInProcessBackend` on `@iammrduncan/fxbot-sdk` + stub for PGlite/tests), in-process `door.execute` tool bridge (`safe: mcp.readOnly`, `callerGrant ∩ thermyGrant`), explicit `thermy.*` actions, SSE stream route, and Magnesium ESM UI | **Bundled Core Plugin (`packages/control/src/plugins/thermy/`)** | All Thermy/`fxbot` orchestration, permission cards, Gmail-style Inbox, Morning Desk, corner popover, and `Setup › Thermy` live inside the plugin boundary behind `PluginApi`, `PluginSql`, and `/v1/plugins/thermy/*`. |
| `THERMITE_THERMY_DATABASE_URL` + `THERMITE_DISABLE_THERMY` env wiring in `deploy/compose.yaml`, `ensure_thermy_db()` (role + DB + `CREATE EXTENSION vector`), `--no-thermy` flag in `setup.sh`, dual-DB `thermite backup` / `restore` (`<name>.thermy.sql.gz`), and `thermy` CLI passthrough in `deploy/thermite` | **Deployment (`deploy/{compose.yaml,thermite}`, `setup.sh`)** | Keeps the 3-container stack (`control`, `nats`, `db`), `1024 MB` RAM floor, single-image atomic update/rollback, and full backup coverage of both DBs. |

### 0.2 Feature-Set Validation Across Tiers (Free OSS vs. Pro vs. Enterprise)

| Capability | Tier | Rationale & Boundary |
| --- | --- | --- |
| Full core Thermy copilot (in-process `@fxbot/sdk`, Morning Desk Home, Gmail-style Inbox, `#/plugins/thermy` workbench, `⌘J` corner, `Setup › Thermy`, `plugins/permissions` `Ask`/`Auto`/`Yolo`, `Library`, `Memories`, vetted first-class `fxbot` plugins, 3D Blue Flame avatar across Cozy/Glass/Crisp) | **Free (OSS — Apache-2.0, 1 owner user)** | Core UX differentiator for solo researchers; stays uncrippled in OSS alongside `Explorer`, `Notebooks`, and read-only `Dashboards`. |
| Per-user Thermy thread, inbox, and memory isolation when multi-user auth (`AuthPlugin` / `multiUserAuth: true`) is active | **Pro (`< $1M` revenue) + Enterprise** | Zero extra Gate 6 scope: `plugin_thermy` tags session/inbox metadata with `owner_principal_id TEXT NOT NULL DEFAULT 'owner'` so future multi-user auth plugins isolate users without forking `thermy`. |
| Org-wide permission ceilings (disable `yolo`, lock reviewer model), SIEM audit streaming of Thermy prompts/approvals, and team spend quotas | **Enterprise** | Enforced cleanly through `PolicyGrant`, `thermite_audit`, and Control's in-process LLM interceptor — zero commercial code in OSS `thermy`. *(Note: `effectiveGrant = callerGrant ∩ thermyGrant` is enforced in OSS Core day one to prevent operator privilege escalation.)* |

- **Idle cost when unconfigured / `--no-thermy`:** `0` LLM calls, `0` runner jobs, `0` NATS traffic, `0` background timers/PG pools (lazy-boot `createFxbot()` only when Thermy is enabled + real PG is configured; pass `syncRegistry: false`, `watchPluginDirs: false`, `releasesUrl: undefined`, and `embedder: "off"`).

---

## 1. Research & Upstream Prep (Gate 2)

### 1.1 Verified Upstream Prep in `iammrduncan/fxbot@0.17.0` (~120 LOC, zero breaking changes)
Audited directly against `/root/github/fxbot` (`v0.17.0`, `libfx@0.0.18` — exact match with `packages/harness-libfx`):

1. **P1 — Build & publish `@iammrduncan/fxbot-sdk` (`packages/sdk`):**
   - Today `packages/sdk/package.json` is `"private": true` and exports raw `./src/index.ts`. Node 22 refuses `--experimental-strip-types` inside `node_modules/` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), and Thermite's `boundaries.mjs` flags raw `.ts` `fx.route(...)` calls under `packages/control/src/`.
   - Add `tsconfig.build.json` (`rewriteRelativeImportExtensions: true`, `tsc` emit `dist/*.js` + `dist/*.d.ts`), copy `migrations/*.sql` + `*.json` registries into `dist/`, and include compiled `dist/plugins/permissions/` (`server.js`, `plugin.json`, `migrations/*.sql`).
   - *(Optional clean-up)* Upgrade `fxbot`'s `postgres` from `3.4.9` → `^4.1.1` (2-line removal of `tx.array(...)` in `store.ts:137,144` + `{ infer: true }`) to dedupe `postgres` in `node_modules` (otherwise npm nests `3.4.9` cleanly).
2. **P2 — Fix 1-line `libfxFetch` bypass (`packages/sdk/src/providers.ts:180`):**
   - `providers.ts:180` currently defines `const libfxFetch = (input, init) => globalThis.fetch(input, init)`, ignoring `FxbotOptions.fetch` for `custom`, `chatgpt`, `grok`, and `gateway` providers.
   - Threading `given` (`options.fetch`) through `libfxFetch` + allowing a `credentials` resolver lets Control intercept every LLM call in-memory (routing through `ProviderAuthCoordinator` + `createAnthropicMessagesFetch` + `thermite_llm_requests`, and using native `chatgpt`/`grok` Responses APIs with zero proxy port!).
3. **P3 — Host lifecycle options on `createFxbot(opts)`:**
   - `backupBeforeMigrate?: boolean` (default `true`; Thermite passes `false` because `deploy/thermite` runs `pg_dump` on `db` — no `postgresql-client-18` needed in Control's image).
   - `watchPluginDirs?: boolean` (default `true`; Thermite passes `false` to skip recursive `fs.watch`).
   - `allowPlugin?: (slug: string, repo?: string) => boolean` (enforces Thermite's explicit first-class plugin allowlist inside the SDK itself).
   - `close({ timeoutMs?: number })` aborting pending permission holds so `SIGTERM` on Control never hangs on an unanswered approval card.
   - `pluginDirs?: string[]` (used in `@iammrduncan/fxbot-sdk@0.18.0` to load both bundled `plugins/permissions` and Thermite's bundled `thermite` local Door bridge plugin in-process with zero HTTP loopback hop; the originally proposed `localPlugins` option was not added to `0.18.0`).
   - `maxConnections?: { store?: number; world?: number; plugin?: number }` so Thermy stays `<= 12` PG connections total (with `turnsAtOnce: 4`).
4. **P4 — Bootstrap hygiene:**
   - Initialize `embedder: "off"` (prevents `embeddings.ts:85` 60-second local-embedder error loop when `FXBOT_EMBED_URL` is unset).
   - Pass `syncRegistry: false` and `releasesUrl: undefined` (respects `offlineMode` and keeps idle outbound traffic at `0`).
   - Pass `secretKey: secrets.deriveSubkey("plugin:thermy:fxbot")` (HKDF-SHA256 32-byte `Buffer` from Control's existing `/etc/thermite/secret.key` — zero second key file, automatically covered by `thermite rotate-key`).

### 1.2 Verified Security & Runtime Findings
1. **Explicit first-class `fxbot` plugin allowlist (stricter than `repo === "iammrduncan/fxbot"`):**
   - `fxbot`'s own official registry includes **`web-pairing`** (opens an outbound WebRTC relay bypassing Thermite auth!), **`computer`** (manages host Docker/Podman containers outside runners/walls), **`herdr`** (types into local host terminals), **`chat-rooms`/`messages`** (multi-bot), and **`web`** (duplicates Thermite's bundled `web` plugin).
   - **Locked allowlist:** `permissions`, `thermite-bridge`, `guard`, `routines`, `pages`, `mermaid`, `soul`, `dreams`, `subagents`, `gateways`, `telegram`, `discord`, `console` — all others (and all arbitrary Git/code installs) are blocked at both SDK and Door boundaries.
   - Remote HTTP/SSE MCP servers added in Thermy are checked against Control's existing SSRF blocklist (`packages/control/src/providers/ssrf.ts`).
2. **Closing the self-approval & confused-deputy holes:**
   - **Self-approval:** `PolicyGrant` has no `"minus thermy:*"` negation syntax, and `autonomous_delegate` holds `"plugin:*"` which previously matched `thermy:approve`/`thermy:manage`. Fix: (a) exclude `CORE_BUNDLED_PLUGIN_PREFIXES` from `"plugin:*"` in `packages/core/src/policy/evaluate.ts`, (b) construct Thermy's tool-bridge grant with explicit non-`thermy` capabilities, and (c) reject `ctx.actor.principalId === "agent:thermy"` (`403 FORBIDDEN`) on every `thermy.*` action and route.
   - **Confused-deputy:** Intersect **`effectiveGrant = callerGrant ∩ thermyGrant`** on every tool call and permission approval so an `operator` can never use Thermy to approve promotions, mutate settings, or send terminal input beyond their own grant.
3. **Async fault containment:** Guard `fxbot` background promises and plugin callbacks inside `FxbotInProcessBackend` so an error in an optional channel plugin (e.g., `discord`/`telegram` reconnect) logs cleanly and never triggers an unhandled rejection that crashes `thermite-control`.

---

## 2. Contract, UX & Implementation (Gate 3 & Gate 4)

### 2.1 Single Action Surface (`PluginApi.registerActions` — Zero Wildcard Proxies)

All operational reads and writes are registered once via `PluginApi.registerActions` (`0` new `CORE_ACTIONS`, `0` wildcard `/fx/*` proxies), automatically gaining REST (`/v1/plugins/thermy/<subpath>`), policy-filtered MCP, `ThermiteClient.callPlugin`, CLI (`thermite plugin thermy <verb>`), `/v1/catalog.json`, OpenAPI, and `thermite_audit`:

| `ActionDef` name | Capability | Purpose |
| --- | --- | --- |
| `thermy.status` | `thermy:read` | Health, active model/effort, permission mode, unread inbox & pending ask counts |
| `thermy.briefing_get` | `thermy:read` | Deterministic zero-token morning brief from runs/promotions/inbox/breakers |
| `thermy.sessions_list` / `thermy.session_get` | `thermy:read` | List & inspect durable `fxbot` sessions (scoped by `owner_principal_id`) |
| `thermy.send` / `thermy.stop` / `thermy.new_session` | `thermy:chat` | Send turn (with optional `routeContext` via `{ shown, text }`), stop turn, start `/fresh` |
| `thermy.permissions_get` | `thermy:read` | Current `ask`/`auto`/`yolo` mode, reviewer model, open asks, always-allow rules |
| `thermy.permissions_resolve` | `thermy:approve` | Resolve ask card (`once` \| `always` \| `deny` \| `dismiss`) under `callerGrant ∩ thermyGrant` |
| `thermy.permissions_set_mode` / `thermy.permissions_rule_delete` | `thermy:manage` | Switch `ask`/`auto`/`yolo` mode, reviewer model/effort, delete saved allow rules |
| `thermy.config_get` / `thermy.config_update` | `thermy:read` / `thermy:manage` | Model, thinking effort, instructions, daily spend cap |
| `thermy.inbox_list` | `thermy:read` | List Gmail-style Inbox items (`inbox`/`starred`/`done`/`all`, search) |
| `thermy.inbox_update` / `thermy.inbox_reply` | `thermy:chat` | Batch mark read/unread, star/unstar, archive/done, or reply (spawns linked session) |
| `thermy.memories_list` / `thermy.memories_add` / `thermy.memories_delete` | `thermy:read` / `thermy:manage` | Search, add, and forget persistent Thermy memories |
| `thermy.library_list` / `thermy.library_delete` | `thermy:read` / `thermy:manage` | List and delete uploaded Library files |
| `thermy.bot_plugins_list` / `thermy.bot_plugins_set_enabled` | `thermy:read` / `thermy:manage` | List and toggle **allowlisted first-class `fxbot` plugins** & curated MCP/skills |

**Bounded auth-annotated `t.route(...)` endpoints (strictly non-JSON-RPC assets/streams/uploads):**
- `GET /v1/plugins/thermy/ui.js` (`auth: "public"`): Zero-bare-import Magnesium ESM bundle for all UI surfaces.
- `GET /v1/plugins/thermy/stream` (`auth: { capability: "thermy:read" }`): Live NDJSON/SSE chat stream merged with real-time `permissions.on(...)` card events (zero polling, clean `AbortSignal` teardown).
- `POST /v1/plugins/thermy/library/upload` (`auth: { capability: "thermy:chat" }`) & `GET /v1/plugins/thermy/library/:id` (`auth: { capability: "thermy:read" }`): Bounded binary file upload/download for Library attachments.

### 2.2 UX & IA (Gate 4 — Locked & Verified in `docs/plan/v1/mockups/thermy/`)

1. **`home.main` (`Morning Desk` — LOCKED):** Calm, always-fresh Home (falling back verbatim to built-in `HomeView` inside `PluginErrorBoundary` or when `--no-thermy`):
   - **Left 2/3:** Thermy's 2-sentence Morning Briefing (`thermy.briefing_get`) with clickable run/Inbox links, one Ignition Composer (`Paperclip` · `Shield` · `$skill` · `Send` — lifts cleanly into `#/plugins/thermy`), and 3 quiet recent threads below.
   - **Right 1/3 (stacks below on `390px`):** **Active runs** on top + compact hairline **Inbox** summary below.
2. **`nav.item` (`#/plugins/inbox`, Gmail-style Inbox — LOCKED):** Full-width Gmail-style Inbox main canvas (no secondary folder/label sidebar): inline `Inbox / Starred / Done / All` tabs + search bar, bulk selection toolbar (`Done`, `Read`, `Unread`, `List / Split` toggle), single-line rows with checkbox/star/hover quick actions, and Gmail-style thread view with 3D Blue Flame `<Thermy />`, evidence excerpt, 1-click decision actions (`needs.resolve`), stacked thread replies, `Open in Thermy`, and docked reply composer.
3. **`nav.item` (`#/plugins/thermy`):** Full Thermy workbench with single header bar, centered chat + `$skill` picker + Shield permissions dialog + neutral docked permission card, and collapsible right panel (`Details` · `Library` · `Memories`). *(Update `design-plan.md` & `process.md` explicitly for `home.main` [`12 → 13` slots] and bundled core `thermy`'s `Inbox` + `Thermy` nav items.)*
4. **`shell.corner` (`⌘J` / `Ctrl+J`):** Page-aware bottom-right popover (`400px` desktop, bottom sheet `390px` mobile); auto-closes and stays unmounted on any route whose slot declares `suppressesCorner: true` (Home, Inbox, Thermy).
5. **`setup.section` (`#/setup/thermy`):** Three Magnesium tabs (`General` | `Bot plugins` | `Memories`) — model, effort, instructions, `Ask / Auto / Yolo` + always-allow rules, **allowlisted first-class `fxbot` plugins** (`permissions`, `thermite-bridge`, `guard`, `routines`, `discord`, `telegram`, etc. — zero arbitrary third-party repo installs), and Memories.

### 2.3 Files, Schema & Cut Line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/{plugin/manifest.ts,policy/{evaluate,profiles}.ts,api/door.ts}` | Add `"home.main"` (`12 → 13`), `"thermy"` core prefix, exclude `CORE_BUNDLED_PLUGIN_PREFIXES` from `"plugin:*"`, default `thermy:*` profiles | `~35` |
| `packages/ui/src/{App.tsx,app/HomeView.tsx,app/plugin-bridge.ts}` | Generic `home.main` + `shell.corner` (`⌘J` + `routeContext` + generic `suppressesCorner` / `hidesHomeNeedsBadge` / `navSection` flags), expose `magnesium.loadChat()` & `brand.Thermy` | `~195` |
| `packages/control/src/plugins/thermy/{plugin.json,migrations/001_init.sql}` | Core plugin manifest (`core: true`, `defaultEnabled: true`) & `plugin_thermy` metadata table (`owner_principal_id`, `inbox_state`, `config`) | `~65` |
| `packages/control/src/plugins/thermy/src/{index.ts,backend.ts,fxbot-backend.ts,door-bridge.ts,llm-bridge.ts,actions.ts}` | `ThermyBackend` interface + `FxbotInProcessBackend` (`@iammrduncan/fxbot-sdk`), in-memory `ProviderAuthCoordinator` + `anthropic-shim` + `thermite_llm_requests` fetch bridge, in-memory `door.execute` tool bridge (`safe: mcp.readOnly`, `callerGrant ∩ thermyGrant`), explicit `thermy.*` actions, SSE stream merger, and stub backend for PGlite/tests | `~680` |
| `packages/control/src/plugins/thermy/ui/{src/*.tsx,client.mjs}` | Magnesium UI for Morning Desk Home, Gmail-style Inbox, Thermy Workbench, `⌘J` Corner, and `Setup › Thermy`, bundled to zero-bare-import `client.mjs` | `~1,050` |
| `packages/control/src/runtime.ts`, `deploy/{compose.yaml,thermite}`, `setup.sh`, `scripts/generate-registries.mjs` | Register `thermy` in `BUNDLED_PLUGINS`, `ensure_thermy_db()` (role + DB + `CREATE EXTENSION vector`), `--no-thermy` opt-out, dual-DB `thermite backup` / `restore`, `thermy` CLI passthrough | `~140` |
| `packages/control/tests/thermy-*.test.ts` & `packages/ui/tests/thermy-*.test.ts` | Security & contract tests (worker `403`, self-approval `403`, `operator` confused-deputy blocked via grant intersection, allowlist blocks `web-pairing`/`computer`/`herdr`, `ask`/`auto`/`yolo`, `home.main` fallback, real PG 18 integration test) | `~850` |

**Total est. prod LOC:** `~2,165` *(within `<= 2,200` bound; zero sidecar/proxy/Dockerfile bloat)*.

- **Not in this phase:** `sql-explorer` & `⌘K` global search (`REQ-042` follow-ups); multi-user profile switcher UI (handled by Pro `auth-users` later via `owner_principal_id`); arbitrary `@fxbot/app` CommonJS third-party plugin UI host (deferred until an allowlisted first-party plugin needs a custom settings sub-page).

---

## 3. Checklist (Gate 6)

**M0. Upstream `@iammrduncan/fxbot-sdk` prep (`~/github/fxbot`)**
- [x] Publish compiled `@iammrduncan/fxbot-sdk` (`0.18.0`: `dist/*.js`, `.d.ts`, `migrations/*.sql`, `*.json`, compiled `plugins/permissions`), fix `providers.ts:180` `libfxFetch` bypass, and add `backupBeforeMigrate`, `watchPluginDirs`, `allowPlugin`, `maxConnections`, and bounded `close({ timeoutMs })`. *(Note: `localPlugins` was not added to `@iammrduncan/fxbot-sdk@0.18.0`; Thermite's Door bridge loads via `pluginDirs` as the bundled `thermite` local plugin.)*

**M1. Core logic, contract & security**
- [x] `PLUGIN_UI_SLOTS` (`13`), `POLICY_PROFILES`, `"plugin:*"` exclusion of `CORE_BUNDLED_PLUGIN_PREFIXES`, and `PluginErrorBoundary` fallback tests pass in `< 1s`.
- [x] Full `thermy.*` action parity verified across REST (`/v1/plugins/thermy/<subpath>`), policy-filtered MCP, `ThermiteClient.callPlugin`, CLI (`thermite plugin thermy <verb>`), `/v1/catalog.json`, and `thermite_audit` (zero wildcard `/fx/*` routes).
- [x] Unit and Door security tests prove: `run_worker`/`run_advisor` get `403`; `agent:thermy` gets `403` on all `thermy.*` actions (zero self-approval); `operator` cannot escalate via `thermy:chat` + `thermy:approve` (`callerGrant ∩ thermyGrant` with `excludedCapabilities` enforced); `web-pairing`, `computer`, `herdr`, `web`, and arbitrary Git installs are blocked by allowlist; SSRF blocklist enforced on remote MCP servers. *(Live runtime enforcement through `@iammrduncan/fxbot-sdk@0.18.0`'s `pluginDirs` `thermite` local bridge is verified under M2 real-PG integration below.)*
- [x] `plugins/permissions` defaults strictly to `ask` on fresh bootstrap, persists `always` rules, supports `ask ↔ auto ↔ yolo`, sets `embedder: "off"`, and cleanly honors `--no-thermy` / disabled state (`0` timers, `0` PG pools).

**M2. Integration, UI, deployment & docs**
- [ ] Real PG 18 (`thermy_fxbot` DB with `CREATE EXTENSION vector` + `NOSUPERUSER` role) integration test passes end-to-end (chat turn → `pluginDirs` bundled `thermite` bridge `door.execute` tool call → `ask` card held → `Approve once` → action executes & audits → streamed reply + persisted session; bounded `close()` aborts open asks cleanly).
- [ ] Real Playwright Chromium check at `1440×900` and `390×844` in Light & Dark across Cozy, Glass, and Crisp on Home, Gmail-style Inbox, `#/plugins/thermy`, `⌘J` Corner, and `#/setup/thermy`: `0` console errors, `0` failed requests, `0px` horizontal overflow, `0` colored left borders on static cards/notices.
- [x] `< 2 min` checks pass: `npm run check -- --all`, `node --experimental-strip-types scripts/generate-api-docs.mjs --check`, `bash -n setup.sh deploy/thermite && sh -n join.sh`, `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Docs updated in the same commit: `AGENTS.md` (`12 → 13` slots), `docs/plan/v1/design-plan.md`, `docs/plan/v1/process.md`, `docs/plan/v1/requirements.md` (`REQ-042`, `REQ-140`–`REQ-143`), `docs/reference/api-mcp-cli.md`, `CREDITS.md` (credit `@iammrduncan/fxbot-sdk`, `plugins/permissions`, `@workflow/world-postgres`).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Fresh `setup.sh` install starts the 3-container stack (`control`, `nats`, `db` with `thermy_fxbot`) healthy; owner opens Morning Desk Home, asks Thermy to inspect runs & mutate a run, sees the `ask` permission card inline, clicks **Approve once**, and confirms audit + Gmail-style Inbox triage & reply.
- [ ] Owner verifies `thermite backup` produces both `<name>.sql.gz` and `<name>.thermy.sql.gz`, verifies `--no-thermy` degrades cleanly to built-in `HomeView`, and verifies `⌘J` corner popover on desktop and phone (`390px`).

---

## 4. Locked Decisions & Owner Sign-Off (Gate 5 — Hard Stop)

**All decisions locked (`2026-12-22`):**
- **Runtime:** **LOCKED — In-process `@iammrduncan/fxbot-sdk`** inside `packages/control/src/plugins/thermy/` (3-container stack unchanged, zero sidecar/proxy/gate, `ThermyBackend` interface for PGlite tests & `dev:portal`).
- **Database & Backups:** **LOCKED — Dedicated `thermy_fxbot` DB** inside existing PG 18 (`CREATE EXTENSION vector` by superuser in `ensure_thermy_db()`) + **dual-DB `thermite backup` / `restore`** (`<name>.sql.gz` + `<name>.thermy.sql.gz`).
- **Bot plugins policy:** **LOCKED — Explicit allowlist of vetted first-class `fxbot` plugins only** (`permissions`, `thermite-bridge`, `guard`, `routines`, `pages`, `mermaid`, `soul`, `dreams`, `subagents`, `gateways`, `telegram`, `discord`, `console`; blocks `web-pairing`, `computer`, `herdr`, `web`, and all third-party Git/code installs).
- **Host opt-out:** **LOCKED — `--no-thermy` supported in `setup.sh`** (zero timers, zero PG pools, clean fallback to built-in `HomeView`).
- **UX:** **LOCKED — Morning Desk Home** + **Gmail-style Inbox** (main canvas only, no secondary folder/label rail) + **`#/plugins/thermy` workbench** + **`⌘J` Corner** + **`Setup › Thermy`** across Cozy/Glass/Crisp with 3D Blue Flame Thermy.
- **Security & Multi-user boundary:** **LOCKED — `effectiveGrant = callerGrant ∩ thermyGrant`**, `agent:thermy → 403` self-approval guard, explicit `thermy.*` actions (zero wildcard `/fx/*`), and `owner_principal_id DEFAULT 'owner'` column for future multi-user auth plugins.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-22`.

---

## What the build changed

*Built on `v1` (`2026-12-22`); pending owner Human Checks before archiving to `docs/plan/v1/phases/_completed/thermy.md`.*
- **Plan vs. built deltas:**
  - Published and consumed `@iammrduncan/fxbot-sdk@0.18.0` (instead of `0.17.0`) with compiled `dist/`, bundled `plugins/permissions`, `libfxFetch` forwarding, `backupBeforeMigrate`, `watchPluginDirs`, `allowPlugin`, `maxConnections`, and bounded `close({ timeoutMs })`.
  - `@iammrduncan/fxbot-sdk@0.18.0` does **not** include a `localPlugins` option; Thermite loads its in-process Door tool bridge via `pluginDirs` as the bundled `thermite` local plugin (`packages/control/src/plugins/thermy/fxbot-bridge/`).
  - Added `excludedCapabilities` on `PolicyGrant` (`packages/core/src/policy/types.ts` & `evaluate.ts`) alongside `CORE_BUNDLED_PLUGIN_PREFIXES` (`"thermy"`) exclusion from `"plugin:*"` so delegated grants structurally cannot self-approve even with `"*"`. Explicitly added `"dashboards:*"` and `"notebooks:*"` to `autonomous_delegate` to preserve existing profile behavior.
  - Added `ReadableStream` SSE body support in `packages/control/src/door/rest.ts` for `GET /v1/plugins/thermy/stream`.
  - Authored `packages/control/src/plugins/thermy/ui/client.mjs` directly as a zero-bare-import Magnesium ESM module (no separate UI build step needed for the plugin) covering all 5 locked surfaces (Morning Desk Home, Gmail-style Inbox, Thermy Workbench, `⌘J` Corner, `Setup › Thermy`).
  - Hardened `deploy/compose.yaml`, `deploy/thermite`, and `setup.sh` so `THERMITE_THERMY_DATABASE_URL` never passes an invalid empty-password URI when disabled, upgrades auto-generate and persist `THERMY_PG_PASSWORD` (`chmod 0600`) in `ensure_thermy_db()`, SQL provisioning passes credentials via `psql -v` into a single-quoted `<<'SQL'` heredoc, and dual-DB `backup`/`restore` dumps `thermy_fxbot` with `--clean --if-exists` and provisions the `thermy_fxbot` role + DB + `vector` extension before restoring companion `.thermy.sql.gz` archives.
- **Actual LOC vs. bound (`053b4259..HEAD` pre-audit baseline `~8.8k` prod LOC vs. `<= 2,200` initial estimate — `~4.0×`):**
  - Bundled `thermy` Magnesium ESM UI (`packages/control/src/plugins/thermy/ui/client.mjs` + `client.d.mts`): **`~5.0k` LOC** (`4,983` lines; self-contained zero-bare-import ESM covering all 5 surfaces without a separate bundler, accounting for the bulk of the overrun against the `<= 1,100` UI estimate).
  - Backend, Core/UI hooks, deploy, and tests: **`~3.8k` prod LOC** across Core & Core UI hooks (`packages/core/src/*`: `30`, `packages/ui/src/*`: `291`), bundled `thermy` plugin backend & Control wiring (`packages/control/src/plugins/thermy/{plugin.json,migrations/*,src/*}` + `runtime.ts`/`loader.ts`/`rest.ts`: `~3,010`), deploy & `dev:portal` wiring (`deploy/{compose.yaml,thermite}`, `setup.sh`, `scripts/dev-portal.mjs`, registries: `~330`, plus post-audit fixes), alongside **`~1,020` test LOC** (`thermy-seams.test.ts`: `254`, `thermy-ui-seams.test.ts`: `204`, `thermy-plugin.test.ts`: `559`).
- **Not tested / follow-ups:**
  - Real PG 18 (`thermy_fxbot` + `pgvector` + `NOSUPERUSER`) end-to-end integration test (including `pluginDirs` bundled `thermite` local plugin bridge → `ask` card → `Approve once` → `door.execute` → streamed reply) and live Playwright Chromium visual verification across Cozy/Glass/Crisp (`1440×900` & `390×844`, Light & Dark) remain open prior to Gate 6 owner Human Checks and archiving.
