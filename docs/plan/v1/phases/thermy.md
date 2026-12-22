# Core `thermy` Plugin (`fxbot` + `plugins/permissions`) & Chat-First Home Redesign

**Track:** `Phase / Architecture` + `Feature / Plugin` *(core default bundled plugin `packages/control/src/plugins/thermy/` backed by `iammrduncan/fxbot` + `fxbot/plugins/permissions`, paired with minimal additive Core UI slot/runtime bridge seams and a Thermy-first Home redesign)*  
**Status:** `In Review (Gate 5)`  
**Intake (Gate 1):** Issue `#21` / Goal `266` (`docs/plan/goals/266-thermy.goal`) & Goal `260` (`docs/plan/goals/260-fxbot-and-thermite.goal`) · Refines `REQ-042` & `REQ-040` and proposes **`REQ-126`–`REQ-129`** (for [`requirements.md`](../requirements.md) at Gate 6) · Wave / Goal **`v1.0.0-alpha.1` pre-release UX priority** *(pulled forward from `v1.3 / Goal 14` by owner directive)*  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/thermy/`](../mockups/thermy/) *(`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, re-pinned to `baseCommit = 6d974580` on the updated Cozy/Glass/Crisp + 3D Blue Flame Thermy UI, previewed via `npm run ui:mockup` at `1440px` & `390px`, Light & Dark, across `6` views [`1. Home (Morning Desk — locked)`, `2. Inbox`, `3. Thermy`, `4. Corner (⌘J)`, `5. Setup › Thermy`, `6. Plugins`] × `4` states [`Active + Ask`, `Auto Mode`, `Fresh / Empty`, `No Model / Degraded`] × `3` surfaces [`Cozy`, `Glass`, `Crisp`])*  
**Verified `v1` Baseline (`HEAD` `6d974580`):** `CORE_ACTIONS = 89` · `PLUGIN_UI_SLOTS = 12` · `PLUGIN_CATEGORIES = 11` · `BUNDLED_PLUGINS = 5` (`dashboards` [`core: true`], `notebooks` [`core: true`], `git-sync`, `nats`, `web`) · Magnesium `Cozy` (default) / `Glass` / `Crisp` surfaces + 3D interactive Blue Flame Thermy (`@iammrduncan/magnesium/avatars`) · `AuthPlugin` seam (`PluginApi.registerAuthProvider`)  
**LOC bound:** `<= 2,600` prod LOC (`Core UI/bridge/policy additive seams <= 260`, `Bundled thermy plugin Control bridge + provider/MCP/permissions adapters <= 1,040`, `Thermy Magnesium UI across 4 slots <= 1,150`, `Compose/lifecycle wiring <= 150`; est. `~2,150`) + `<= 1,100` test LOC (est. `~920`) *(excluding pinned `ghcr.io/iammrduncan/fxbot` runtime image, `CREDITS.md`, and governance docs)* · **Deployment impact:** **Control stack only** (`deploy/compose.yaml` + Control update; zero runner protocol or `join.sh` changes required).

- **Real `fxbot` (`v0.16.0`) runtime — not a re-implemented chat loop:** Thermy runs the actual `iammrduncan/fxbot` agent runtime (profiles, durable multi-session threads with auto-titles, `/fresh` & `/compact`, memory, streaming SSE/NDJSON, and `fxbot`'s `plugins/permissions@0.2.2`), bridged cleanly behind Thermite Control's bundled core plugin `packages/control/src/plugins/thermy/` (`core: true`, `defaultEnabled: true`).
- **Safety-first tool execution via `fxbot/plugins/permissions` + scoped `PolicyGrant`:** Thermy accesses Thermite exclusively through Control's own `POST /mcp` endpoint under a dedicated revocable `PolicyGrant` token (automatically inheriting all `88` `CORE_ACTIONS` + enabled plugin actions while structurally denied `judgeAndPromote` and owner-session credential routes), and every non-safe tool call is gated by `fxbot`'s **`plugins/permissions`** defaulting to **`ask`** mode (user-switchable to **`auto`** with reviewer model + thinking effort, or **`yolo`**) with inline `Approve once` / `Always allow` / `Deny` cards.
- **Chat-first Home + all 4 locked surfaces with zero Core coupling:** Core `HomeView.tsx` gains one domain-agnostic **`home.main`** slot (`12 → 13` slots, falling back verbatim to the existing `HomeView` whenever no `home.main` plugin renders) and `App.tsx` mounts the already-locked **`shell.corner`** slot (`⌘J` / `Ctrl+J` page-aware popover). Thermy plugs into all 4 surfaces — **Home (`home.main`)**, **dedicated sidebar screen (`nav.item` `#/plugins/thermy`)**, **page-aware corner (`shell.corner` `⌘J`)**, and **`Setup › Thermy` (`setup.section`)** — while keeping Core migrations (`16`) and `CORE_ACTIONS` (`88`) untouched.

**What prompted this:**
> Owner directive: *"I'd like to get thermy added as a core default plugin before shipping our alpha its a huge UX part. And I'd like to redesign the home page around first chat with thermy and sessions/active campaigns below etc..."*  
> Owner decisions locked during intake:
> 1. Compare **all 4 Home layout directions** side-by-side in the commit-pinned real-app mockup — including the owner-proposed **2/3 Chat + 1/3 Right Rail** (`KPIs + Needs you + Active campaigns/runs`, dropping cleanly below chat on `390px` mobile), **Chat-First Hero + Below**, **50/50 `ResizeGutter` Split**, and **Full-Viewport Chat Home**.
> 2. Scope **all 4 UI surfaces** (`Home`, dedicated sidebar `Thermy`, page-aware `shell.corner` `⌘J`, and `Setup › Thermy`).
> 3. Use **`iammrduncan/fxbot`** as the actual backend implementation of Thermy and **`fxbot`'s `plugins/permissions`** plugin defaulting to **`ask`** (switchable to `auto` or `yolo`).

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core Bundled Plugin (`packages/control/src/plugins/thermy/`, `BUNDLED_PLUGINS`, `core: true`, `defaultEnabled: true`)** backed by the real `iammrduncan/fxbot` engine + `fxbot/plugins/permissions`, paired with minimal 100% additive Core UI slot and bridge seams (`0` breaking changes; `plugin-breaks.json` stays `[]`).

Why this placement satisfies [`README.md`](../README.md) §1, [`decisions.md`](../decisions.md) §1 & Decision #9, and Core Tenets #1–#6:
1. **Why a bundled core plugin at `packages/control/src/plugins/thermy/` (matching `dashboards` and `notebooks`) rather than hardcoding Thermy into Core:** Core Control stays focused on deterministic campaign orchestration, judging, and compute scheduling (`0` Core migrations, `0` `CORE_ACTIONS` additions, `0` `@workflow/world-postgres` or `unpdf` dependencies in Control's `package.json`). Following `dashboards` and `notebooks`, registering `thermy` in `BUNDLED_PLUGINS` with `core: true` grants it narrow Control handles (provider sync reader, scoped `PolicyGrant` token mint/revoke for Thermy's MCP connection, and `plugin_thermy` SQL metadata) while keeping `HomeView.tsx`, `App.tsx`, and `SetupView.tsx` completely Thermy-agnostic.
2. **Why `fxbot` as an internal-network sidecar container (`ghcr.io/iammrduncan/fxbot`, zero host port) is recommended over embedding `@fxbot/sdk` in-process:** Audited directly from `iammrduncan/fxbot@0.16.0`:
   - `@fxbot/sdk` is marked `"private": true` (not published to npm) and depends on `@workflow/world-postgres@5.1.0` (which owns `workflow`, `workflow_drizzle`, and `graphile_worker` schemas plus background polling workers), `unpdf@1.9.1`, `postgres@3.4.9` (Thermite Control uses `postgres@4.1.1`), and its own `libfx` pin.
   - `fxbot` **already builds and publishes multi-arch (`amd64` + `arm64`) `ghcr.io/iammrduncan/fxbot:0.16.0`** via `.github/workflows/release.yml`, listening on `:8787` with a complete HTTP + NDJSON/SSE API for profiles, multi-session chats (`/api/profiles/:id/sessions`), provider management, MCP servers, and plugins (`/api/plugins/permissions/*`).
   - Running pinned `ghcr.io/iammrduncan/fxbot` as a private Compose sidecar (`http://thermy:8787`, no published host port) sharing Thermite's existing PostgreSQL 18 container via a **dedicated database (`thermy_fxbot`)** gives 100% real `fxbot` + `plugins/permissions` fidelity with zero dependency conflicts in Control, clean process/memory isolation, and a typed `ThermyBackend` interface so unit tests and `npm run dev:portal` run fast in-process with zero containers. *(Presented explicitly as Gate 5 Question #2 if the owner prefers in-process SDK embedding instead.)*
3. **Why one additive UI slot (`home.main`, `12 → 13`):** `PLUGIN_UI_SLOTS` already includes `nav.item`, `shell.corner`, and `setup.section`, and `run.summary.main` established the exact override + `renderDefault()` fallback pattern for main views (`REQ-119`). Adding a domain-agnostic `home.main` slot lets `HomeView.tsx` delegate its main canvas to a registered plugin (with `PluginErrorBoundary` + `renderDefault()` fallback to the built-in `HomeView`) without hardcoding a single line of Thermy logic inside Core UI.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement | Rationale (Gate 3) |
| --- | --- | --- |
| Add `"home.main"` to `PLUGIN_UI_SLOTS` (`12 → 13`) + `CORE_BUNDLED_PLUGIN_PREFIXES` (`"thermy"`) + default `POLICY_PROFILES` (`thermy:read` on `viewer`, `thermy:{read,chat,approve}` on `operator`, `thermy:*` on `owner`) | **Core (`packages/core/src/{plugin/manifest.ts,api/door.ts,policy/profiles.ts}`)** | Single declarative slot registry & composable `PolicyGrant` enforcement (`viewer` reads sessions/status without mutating; internal `run_worker`/`run_advisor` stay structurally denied `403 FORBIDDEN`). |
| Mount `home.main` slot with `PluginErrorBoundary` + `renderDefault()` in `HomeView.tsx`; mount `shell.corner` slot + `⌘J` / `Ctrl+J` shortcut + `routeContext` in `App.tsx`; expose `magnesium.loadChat()` & `brand.Thermy` on `window.__THERMITE_PLUGIN_RUNTIME__` (`plugin-bridge.ts`) | **Core UI (`packages/ui/src/{App.tsx,app/HomeView.tsx,app/plugin-bridge.ts}`)** | `0` Thermy imports in `HomeView.tsx` or `App.tsx`; when `thermy` is absent or throws, `HomeView` renders identically to today and `shell.corner` renders `0` DOM nodes. |
| Optional `thermy` sidecar service in `deploy/compose.yaml` (`http://thermy:8787`, internal network only) + `thermy_fxbot` DB init + `deploy/thermite` CLI passthrough (`thermite thermy ...`) | **Deployment (`deploy/compose.yaml`, `deploy/thermite`, `setup.sh`)** | Zero exposed host ports; shares existing `pgvector/pgvector:0.8.7-pg18-trixie` container (`0` extra DB containers); Control degrades gracefully if `THERMITE_FXBOT_URL` is unset (e.g., bare `npm run control`). |
| Bundled Core Plugin `packages/control/src/plugins/thermy/`: `plugin.json` (`core: true`, `defaultEnabled: true`), `plugin_thermy` metadata table, `ThermyBackend` (`fxbot` HTTP/SSE client), automatic bootstrap (Thermy profile + persona + Thermite MCP registration + `plugins/permissions` `ask` default + provider sync), `thermy.*` Door actions, SSE chat proxy route, and Magnesium ESM UI for all 4 slots | **Bundled Core Plugin (`packages/control/src/plugins/thermy/`)** | All Thermy/fxbot orchestration, permission cards, session rail, corner popover, and Home layout live inside the plugin boundary behind `PluginApi`, `PluginSql`, and `/v1/plugins/thermy/*`. |

- **Smallest Core / `PluginApi` seams needed (100% additive, `0` breaking changes):**
  1. `packages/core/src/plugin/manifest.ts` (`~4 LOC`): Add `"home.main"` to `PLUGIN_UI_SLOTS` (`12 → 13`).
  2. `packages/core/src/policy/profiles.ts` & `packages/core/src/api/door.ts` (`~12 LOC`): Add `"thermy"` to `CORE_BUNDLED_PLUGIN_PREFIXES`; grant `thermy:read` to `viewer` and `thermy:read`, `thermy:chat`, `thermy:approve` to `operator` (`thermy:manage` for changing permissions mode/rules/reviewer stays `owner` / `autonomous_delegate` unless explicitly granted).
  3. `packages/ui/src/app/plugin-bridge.ts` (`~65 LOC`): Add `PluginHomeSlotContext` & `PluginRouteContext` to `PluginSlotContext`; add lazy `loadChat: () => Promise<MagnesiumChatModule>` (`@iammrduncan/magnesium/chat`) and `brand: { Thermy }` to `ThermitePluginRuntime` (`0 KB` added to routes that don't invoke `loadChat()`).
  4. `packages/ui/src/app/HomeView.tsx` (`~75 LOC`): Check `usePluginSlots("home.main")`; if a plugin slot is registered, render it inside `PluginErrorBoundary` with `fallback={defaultHome}` and `homeContext` (including `needs`, `runs`, `activeRuns`, `shownRuns`, `machines`, `providers`, `events`, `totalUsage`, `resolveNeed`, `renderDefault`); otherwise render `defaultHome` unchanged.
  5. `packages/ui/src/App.tsx` (`~55 LOC`): Derive `routeContext` (`hash`, `kind`, `label`, `runId`, `machineId`, `pluginId`) and mount `usePluginSlots("shell.corner")` inside `<M.Frame>` with a global `⌘J` / `Ctrl+J` toggle listener (`0` DOM nodes when no `shell.corner` plugin is registered).
  6. `packages/control/src/runtime.ts`, `deploy/thermite`, `scripts/generate-registries.mjs` (`~45 LOC`): Register `thermy` in `BUNDLED_PLUGINS` (`core: true`, `defaultEnabled: true`), add `thermy` to `deploy/thermite` CLI passthrough, and update `plugins/registry.json`.
- **Idle cost when unconfigured / no chats active:** `0` LLM calls, `0` runner jobs, `0` NATS `EVENTS`/`JOBS`/`LIVE` traffic, `0` background timers in Control; when `THERMITE_FXBOT_URL` is unset (e.g., dev/unit tests), `0` child processes/containers and an honest setup banner in the Thermy surface.

### 0.2 Feature-Set Validation Across Tiers (Free OSS vs. Pro vs. Enterprise)

Re-validated against the 3-tier open-core model (`2026-12-22`):

| Capability | Tier | Rationale & Seam |
| --- | --- | --- |
| Full core Thermy copilot (`fxbot` sidecar, Morning Desk Home, Email-style Inbox, `#/plugins/thermy` workbench, `⌘J` corner, `Setup › Thermy`, `plugins/permissions` `Ask`/`Auto`/`Yolo`, `Library`, `Memories`, `fxbot` plugins/MCP/skills, 3D Blue Flame avatar across Cozy/Glass/Crisp) | **Free (OSS — Apache-2.0, 1 owner user)** | Core UX differentiator for solo researchers; matches `Explorer`, `Notebooks`, and built-in `Dashboards` staying uncrippled in OSS. |
| Per-user Thermy thread, inbox, and memory isolation when multi-user auth (`AuthPlugin` / `multiUserAuth: true`) is active | **Pro (`< $1M` revenue) + Enterprise** | Additive OSS seam: tag `plugin_thermy` session/inbox metadata with `owner_principal_id` (defaults to `"owner"` in single-user OSS, `0` overhead) so multi-user auth plugins isolate users without forking `thermy`. |
| Org-wide permission ceilings (disable `yolo` mode or third-party `fxbot` code plugins, lock reviewer model), per-user `PolicyGrant` intersection on Thermy's MCP tool calls (preventing cross-team campaign access), SIEM audit streaming of Thermy prompts/approvals, and team spend quotas | **Enterprise** | Enforced cleanly through `PolicyGrant` scoping, `thermite_audit`, and Control's internal `:8801` LLM proxy without putting commercial logic in OSS `thermy`. |

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite `v1` codebase audit (`HEAD` `c95803e7`)

Inspected directly on branch `v1`:
1. **Prior owner goals (`docs/plan/goals/266-thermy.goal`, `docs/plan/goals/260-fxbot-and-thermite.goal`):**
   - **Identity:** Thermy is *one scientist, many threads* (the clay-flame avatar already exists at `packages/ui/src/brand/thermy.tsx` in `small`/`medium`/`large` sizes).
   - **Hard boundaries:** Thermy **never judges** (verdicts stay inside `judgeAndPromote` on immutable snapshots), **never leaks its personal memory into campaign workers**, **never gets raw provider/Git secrets in tool results or prompts**, and every Thermite action it takes goes through the audited Door (`POST /mcp` + `thermite_audit`).
   - **Surfaces:** Home chat hero/workspace, dedicated sidebar screen (`Thermy`), page-aware corner (`⌘J`, carrying which run/machine/screen the owner is viewing without duplicating the full screen), and `Setup › Thermy`.
2. **Existing Magnesium & UI building blocks (`packages/design-system/src/`, `packages/ui/src/`):**
   - `@iammrduncan/magnesium/chat` (`packages/design-system/src/chat/index.ts`) **already ships** `Markdown` (`Streamdown`), `TraceSteps` (collapsible reasoning + 1-line tool rows with duration & status), `Message`, `MessageGroup`, `Bubble`, and `MessageScroller`.
   - `@iammrduncan/magnesium/parts` **already ships** `ThreadViewport`, `SteeringComposer`, `ResizeGutter` / `PaneGutter` / `usePaneWidth`, `KpiStrip` / `KpiCell`, `NeedCard`, `BesideHost` / `BesidePanel`, `HairlineList` / `HairlineRow`, `Callout`, `Dot`, `Status`, `Workbench`, `WorkbenchBar`.
   - `packages/ui/src/App.tsx` **does not mount `shell.corner` yet**, even though `"shell.corner"` is already declared in `PLUGIN_UI_SLOTS` (`packages/core/src/plugin/manifest.ts:4`) and [`design-plan.md`](../design-plan.md).
   - `packages/ui/src/app/HomeView.tsx` currently renders `WorkbenchBar` → 4-cell `KpiStrip` → `Finish setup` → `Needs you` → `Active runs` → `Recent events`, with no plugin override seam yet.
   - `packages/ui/src/app/plugin-bridge.ts` exposes `magnesium.{parts,primitives,loadCharts}` and explicitly noted in `REQ-056` that chat exposure waits for `thermy` (`REQ-042`).
3. **Bundled core plugin & auth invariants (`packages/control/src/runtime.ts`, `door/rest.ts`, `server.ts`):**
   - `dashboards` and `notebooks` (`packages/control/src/plugins/{dashboards,notebooks}/`) prove the `core: true` bundled plugin pattern: `plugin_<name>` schema isolation via `createPluginSql`, `PluginApi.registerActions` auto-wiring REST/MCP/CLI/`/v1/catalog.json`, `auth`-annotated `t.route(...)` streaming/asset routes, and zero-bare-import ESM UI bundles served at `/v1/plugins/<name>/ui.js`.
   - `isOwnerSessionAuth` (`AGENTS.md` Tenet #5) ensures even an `autonomous_delegate` Bearer token cannot call owner-session credential routes (`/v1/providers`, `/v1/auth/password`, Git credential mutations) — so giving Thermy's `fxbot` MCP connection a dedicated scoped `PolicyGrant` token structurally guarantees Thermy cannot exfiltrate or rotate owner credentials!

### 1.2 `iammrduncan/fxbot@0.16.0` & `plugins/permissions@0.2.2` deep-dive audit

Audited directly from `iammrduncan/fxbot` (`v0.16.0`) source (`packages/sdk/src/{index,providers,plugins,mcp,bot-tools,sessions,migrate,events,plugin-api,past,providers-registry.json}`, `packages/server/src/index.ts`, `plugins/permissions/fxbot/server.ts`, `Dockerfile`) and `node_modules/libfx/{chatgpt,grok,custom-provider}.js`:

1. **Built-in tools are safe and shell-free (`packages/sdk/src/index.ts:389-392`, `plugins.ts:27`):**
   - `fxbot` Core does **not** bundle `bash` or filesystem tools (those live only in optional `computer` plugins). Its only built-in tools are `chat_history`, `memories`, `library`, and `skills` — all wrapped with `safe = true`. There is zero risk of Thermy accidentally shelling into the `fxbot` container or confusing container files with campaign repos.
2. **CRITICAL — `fxbot` intentionally forces `event.safe = false` on ALL MCP tools (`packages/sdk/src/index.ts:389-392`):**
   - Exact code: `// fxbot's own tools are safe: they read, or write the bot's own notes. An MCP tool never is: a server's readOnlyHint is its own word, and a read can carry data out in its query.`
   - **Impact:** Wiring Thermite into `fxbot` as an ordinary external MCP server means **`ask` mode would pop a blocking approval card on EVERY single read-only lookup** (`runs_list`, `runs_get`, `attempts_list`, `machines_list`, `logs_query`), turning basic Q&A into approval-card fatigue.
   - **Verified fix via `FXBOT_PLUGIN_DIRS` (`plugins.ts:360-380,651-660,914`):** `fxbot` loads local folders in `FXBOT_PLUGIN_DIRS` automatically on first boot (`enabled: true`, `bots: "all"`, topological `needs` order), and **plugin-registered tools honor `tool.safe === true`**!
   - Auditing Thermite's `88` `CORE_ACTIONS` confirmed: **`36/36` `GET` actions AND `4` read-only `POST` actions** (`campaigns_validate`, `campaigns_dry_run`, `analytics_query`, `kb_search`) — `40` actions total — already declare `mcp.readOnly: true` → `annotations.readOnlyHint: true` in `compileMcpTools`, while all `48` mutating actions leave it `false/undefined`. Longest tool name is `machines_local_host_configure` (`29` chars; with `thermite_` prefix = `38` chars, well under `fxbot`'s `64`-char cap at `plugins.ts:653`).
   - Therefore, a lean `~180 LOC` **`thermite-bridge`** `fxbot` plugin in `FXBOT_PLUGIN_DIRS` (with `needs: { permissions: { optional: true } }`) can discover Thermy's allowed tools from Control's `POST /mcp` (`tools/list`), register them via `fx.tool(...)` with **`safe: tool.annotations?.readOnlyHint === true`**, AND:
     - Subscribe to `fx.need("permissions").on((ask) => ...)` (`plugins/permissions/fxbot/server.ts:321`) to push **real-time permission card open/resolve events over SSE with zero polling**;
     - Pass **per-turn page context (`⌘J` corner)** cleanly using `fx.chats.send(..., { shown, text })` (`plugin-api.ts:179`), so the model sees `[Context: viewing run_goal_cuda]` while the chat transcript displays only the user's own message!
3. **Exact `fxbot/plugins/permissions@0.2.2` contract (`plugins/permissions/fxbot/server.ts`):**
   - **Default mode:** `defaultMode()` returns `"auto"` unless configured (`fx.settings.mode = "ask"` or `PUT /api/plugins/permissions/bots/:bot { mode: "ask" }`) — so Thermy bootstrap must explicitly set `mode: "ask"`.
   - **Exact answer enum:** `POST /api/plugins/permissions/asks/:id` accepts `{ answer: "once" | "always" | "deny" | "dismiss", note?: string }` (note `"once"`, not `"allow"`).
   - **Rule scoping:** Only tools in `fx.settings.exact` (`computer_shell, computer_terminal, computer_desktop`) store exact input JSON (`stable(input)`). All other tools save `input = ""`, so clicking **Always allow** saves a per-tool allow rule (`Always allow <tool>`) for Thermy.
   - **Auto reviewer safety (`server.ts:41-55,150-172`):** The `auto` reviewer sees only the owner's last 10 messages + the proposed tool call (never tool results, preventing indirect prompt injection) and caps reviewable input at `16 KiB` (escalating larger payloads to the owner).
   - **Multi-session threads already built (`packages/server/src/index.ts`, `packages/sdk/src/past.ts`):** `GET /api/profiles/:id/sessions`, `GET .../sessions/:sid`, `GET .../sessions/:sid/stream` (NDJSON + `x-fxbot-end` cursor), `POST .../sessions/:sid/messages` (`/fresh`, `/compact`), and `POST .../sessions/:sid/stop`.
4. **CRITICAL — OAuth refresh-token collision & Anthropic caching/thinking (`providers.ts:264-375`, `libfx/{chatgpt,grok,custom-provider}.js`):**
   - **The landmine:** Both Thermite (`packages/control/src/providers/refresh.ts`) and `fxbot` (`providers.ts:264-306`) run their own OAuth token refresh loops (`chatgpt`, `grok`, `vercel`, `huggingface`). Copying rotating single-use refresh tokens into `fxbot` WILL cause **`refresh_token_reused` races that revoke the owner's OAuth session for both Control and Thermy!**
   - **Anthropic gap in `fxbot` (`providers-registry.json:63`):** `fxbot`'s built-in `anthropic` provider calls Anthropic's OpenAI-compat endpoint, which *"has no prompt caching, and returns no thinking"*. Thermite Control **already ships** `packages/harness-libfx/src/anthropic-shim.ts` (233 LOC), which translates OpenAI Chat Completions ↔ native Anthropic Messages with `cache_control: ephemeral` prompt caching and extended thinking (`effort`).
   - **Spend & observability gap (`REQ-015`, `REQ-088`):** Direct `fxbot` → provider calls bypass `thermite_llm_requests` (Explorer) and shared provider spend ceilings.
   - **The clean architectural fix — Dedicated Unpublished Control LLM Proxy (`http://control:8801/p/:providerId/v1`, bound strictly on the internal container network, NEVER published on host `:8800` or Tailscale, authenticated strictly by a separate 256-bit `THERMITE_LLM_PROXY_SECRET`):**
     - `fxbot` registers each enabled Thermite provider as a `custom` provider (`providers.ts:36-78` natively allows private-network `http://control:8801/...` via `nearby()` + `standIn()` + `nearOnly`) pointing at Control's unpublished internal proxy — **`thermy_fxbot` stores ZERO real API keys, ZERO OAuth refresh tokens, and ZERO service accounts!**
     - Control's single-flight `ProviderAuthCoordinator` (`REQ-124`/`REQ-125`) remains the sole owner of OAuth refresh; Anthropic gets full prompt caching + thinking via `createAnthropicMessagesFetch`; and every Thermy turn logs to `thermite_llm_requests` (`role: "thermy"`) and honors Thermy's spend ceiling (`REQ-015`).
     - **Verified nuance for `chatgpt_plan` & `grok_plan`:** Both `libfx/chatgpt.js` (`/backend-api/codex/responses`) and `libfx/grok.js` (`/v1/responses`) speak the **OpenAI Responses API**, not Chat Completions. Control's internal proxy handles `openai_chat`, `openai_responses`, `anthropic_messages`, and `chatgpt_plan`/`grok_plan` Responses endpoints using Control's `ProviderAuthCoordinator` without modifying upstream `fxbot`.
5. **Security, deployment & database catches (`packages/server/src/index.ts`, `migrate.ts:20-58`, `Dockerfile:18-20`):**
   - **Catch A — `fxbot` has zero API authentication and serves its own web UI unconditionally (`packages/server/src/index.ts:465-506`):** Upstream `fxbot` relies solely on `127.0.0.1` binding + browser `Origin` checks and serves `/app/packages/ui/dist` on non-`/api/*` `GET` requests. `deploy/Dockerfile.thermy` therefore **physically deletes `/app/packages/ui/dist`** and runs a thin `~90 LOC` Node auth gate (`thermy-gate.mjs`) on `0.0.0.0:8787` that enforces timing-safe `THERMITE_FXBOT_API_SECRET` on every HTTP + WebSocket request, allowlists strictly `/api/*`, strips `Authorization` before proxying to `fxbot` bound on container loopback `127.0.0.1:8788`, and deletes `THERMITE_FXBOT_API_SECRET` from `fxbot`'s `process.env` so third-party `fxbot` plugins never see it.
   - **Catch B — `postgresql-client-17` vs. PostgreSQL 18:** `migrate.ts:34-38` runs `pg_dump` only when `profiles` already exists (`used = true`) and a migration is pending. That means a **fresh install succeeds**, but the **first `fxbot` upgrade crashes on startup** with `pg_dump: server version mismatch` against Thermite's PG 18 container. `deploy/Dockerfile.thermy` swaps `postgresql-client-17` for `postgresql-client-18` (PGDG Trixie, `amd64` + `arm64`).
   - **Catch C — `plugins/permissions` is not baked into `ghcr.io/iammrduncan/fxbot:0.16.0`:** `Dockerfile` copies only `packages/`. Baking pinned `plugins/permissions@0.2.2` + `thermite-bridge` into `FXBOT_PLUGIN_DIRS` guarantees deterministic offline `ask`-mode startup with zero GitHub fetches on first boot.
   - **Catch D — Database & role isolation (fresh + existing-volume upgrades):** `fxbot` writes tables into `public` + `workflow`, `workflow_drizzle`, and `graphile_worker` schemas. Never pass Control's `POSTGRES_USER=thermite` credentials to `thermy`: provision a dedicated least-privilege PostgreSQL role **`thermy_fxbot`** (`NOSUPERUSER NOCREATEDB NOCREATEROLE`) owning ONLY database **`thermy_fxbot`**, with `REVOKE ALL ON DATABASE thermite FROM PUBLIC`, idempotently inside `deploy/thermite` (`ensure_thermy_db()` in `cmd_up` + `cmd_update`, since `docker-entrypoint-initdb.d` never runs on existing PG volumes).

### 1.3 What was NOT tested yet (honest Gate 2 accounting)
- Live end-to-end container startup of `ghcr.io/iammrduncan/fxbot:0.16.0` + `FXBOT_PLUGIN_DIRS` (`permissions` + `thermite-bridge`) against Thermite's PG 18 container and internal LLM proxy has **not** been executed yet (deferred to Gate 6 M2 integration verification after Gate 5 design & architecture sign-off). Every finding in §1.1–§1.2 was verified directly from source in `thermite@c95803e7`, `iammrduncan/fxbot@0.16.0`, and `libfx@0.0.18`.

---

## 2. Key takeaways

1. **Real `fxbot` sidecar + dedicated `thermy_fxbot` DB beats a forked chat loop:** We reuse `fxbot`'s durable threads, past sessions with auto-titles, `/fresh` & `/compact`, memory, and `plugins/permissions@0.2.2` without duplicating thousands of lines or conflicting with Control's `postgres@4.1.1` / `@workflow/world-postgres` dependency graph.
2. **A thin `thermite-bridge` plugin inside `FXBOT_PLUGIN_DIRS` unlocks clean `ask` UX, zero-polling cards, and `⌘J` context:** Because `fxbot` intentionally marks all external MCP tools `safe = false`, bridging Control's `POST /mcp` through a tiny bundled `thermite-bridge` `fxbot` plugin preserves `safe: tool.annotations.readOnlyHint` across all `40` verified read-only actions (only the `48` mutating actions prompt in `ask` mode), subscribes directly to `permissions.on(...)` for zero-polling real-time card events, and injects `⌘J` page context via `{ shown, text }`.
3. **Never copy OAuth refresh tokens into `fxbot` — proxy LLM calls through Control internally:** Routing `fxbot`'s `custom` providers through an internal-only Control LLM bridge (`THERMITE_THERMY_INTERNAL_TOKEN`) keeps `0` API keys and `0` OAuth refresh tokens in `thermy_fxbot`, eliminates `refresh_token_reused` races against Thermite's single-flight OAuth coordinator (`REQ-124`/`REQ-125`), unlocks native Anthropic prompt caching + extended thinking via Control's existing `anthropic-shim.ts`, and logs every Thermy call into `thermite_llm_requests` + spend ceilings (`REQ-015`).
4. **All 4 Home layout directions live side-by-side in the real-app mockup before committing to one:** `docs/plan/v1/mockups/thermy/` renders all 4 Home directions (`2/3 Chat + 1/3 Right Rail`, `Chat Hero + Below`, `50/50 ResizeGutter`, `Full-Viewport Chat`) inside the real `<App />` shell at `1440px` and `390px` in Light & Dark so we can iterate visually before writing production code.

---

## 3. Contract, UX & implementation

### 3.1 `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

All operational reads and writes are registered once via `PluginApi.registerActions` (`0` new `CORE_ACTIONS` in `packages/core/src/api/actions.ts`), automatically appearing across REST (`/v1/plugins/thermy/actions/*`), policy-filtered MCP, `ThermiteClient.callPlugin`, CLI (`thermite thermy <verb>` / `thermite plugin thermy.<verb>`), `/v1/catalog.json`, and `thermite_audit`:

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `thermy.status` | `GET /v1/plugins/thermy/actions/status` · `thermy_status` · `thermite thermy status` | `thermy:read` | Yes |
| `thermy.sessions_list` | `GET /v1/plugins/thermy/actions/sessions_list` · `thermy_sessions_list` · `thermite thermy sessions-list` | `thermy:read` | Yes |
| `thermy.session_get` | `GET /v1/plugins/thermy/actions/session_get` · `thermy_session_get` · `thermite thermy session-get` | `thermy:read` | Yes |
| `thermy.send` | `POST /v1/plugins/thermy/actions/send` · `thermy_send` · `thermite thermy send` | `thermy:chat` | Via `idempotencyKey` |
| `thermy.stop` | `POST /v1/plugins/thermy/actions/stop` · `thermy_stop` · `thermite thermy stop` | `thermy:chat` | Yes |
| `thermy.new_session` | `POST /v1/plugins/thermy/actions/new_session` · `thermy_new_session` · `thermite thermy new-session` | `thermy:chat` | No |
| `thermy.permissions_get` | `GET /v1/plugins/thermy/actions/permissions_get` · `thermy_permissions_get` · `thermite thermy permissions-get` | `thermy:read` | Yes |
| `thermy.permissions_set_mode` | `POST /v1/plugins/thermy/actions/permissions_set_mode` · `thermy_permissions_set_mode` · `thermite thermy permissions-set-mode` | `thermy:manage` | Yes |
| `thermy.permissions_resolve` | `POST /v1/plugins/thermy/actions/permissions_resolve` · `thermy_permissions_resolve` · `thermite thermy permissions-resolve` | `thermy:approve` | Yes |
| `thermy.permissions_rule_delete` | `POST /v1/plugins/thermy/actions/permissions_rule_delete` · `thermy_permissions_rule_delete` · `thermite thermy permissions-rule-delete` | `thermy:manage` | Yes |
| `thermy.config_get` | `GET /v1/plugins/thermy/actions/config_get` · `thermy_config_get` · `thermite thermy config-get` | `thermy:read` | Yes |
| `thermy.config_update` | `POST /v1/plugins/thermy/actions/config_update` · `thermy_config_update` · `thermite thermy config-update` | `thermy:manage` | Yes |
| `thermy.inbox_list` | `GET /v1/plugins/thermy/actions/inbox_list` · `thermy_inbox_list` · `thermite thermy inbox-list` | `thermy:read` | Yes |
| `thermy.inbox_mark_read` | `POST /v1/plugins/thermy/actions/inbox_mark_read` · `thermy_inbox_mark_read` · `thermite thermy inbox-mark-read` | `thermy:chat` | Yes |
| `thermy.inbox_reply` | `POST /v1/plugins/thermy/actions/inbox_reply` · `thermy_inbox_reply` · `thermite thermy inbox-reply` | `thermy:chat` | Via `idempotencyKey` |
| `thermy.briefing_get` | `GET /v1/plugins/thermy/actions/briefing_get` · `thermy_briefing_get` · `thermite thermy briefing-get` | `thermy:read` | Yes |

**Auth-annotated plugin routes (`t.route` — explicit `auth` policy on every route):**
- `GET /v1/plugins/thermy/ui.js` (`auth: "public"`): Zero-bare-import ESM bundle for all UI slots + the thin `@fxbot/app` host shim backed by Magnesium primitives so any installed `fxbot` plugin's `page.js` renders natively inside Thermy (`places.chat`, `places.composer`, `places.header`, `places.botPanel`, `places.botSettings`, `places.settings`, `places.toolViews`, `places.codeBlocks`, `places.routes`).
- `GET /v1/plugins/thermy/stream` (`auth: { capability: "thermy:read" }`): Proxies `fxbot`'s live NDJSON chat stream (active chat, past session, or Inbox blocker session) merged with real-time `permissions` card updates pushed by `thermite-bridge` (`permissions.on(...)`, zero polling) with clean `AbortSignal` teardown.
- `ALL /v1/plugins/thermy/fx/*` (`auth: { capability: "thermy:read" }` on `GET` / `HEAD`, `auth: { capability: "thermy:manage" }` on mutating plugin/settings/memory/library routes, `auth: { capability: "thermy:approve" }` on `POST /plugins/permissions/asks/:id`, always denying internal `run_worker` / `run_advisor` with `403`): Authenticated proxy to `fxbot`'s allowlisted bot API (profiles, sessions, memories, library uploads/items, skills, `fxbot` plugin registry browse/install/toggle/OAuth, and `plugins/:name/files/*`), explicitly blocking `/api/providers*`, `/api/sign-ins*`, `/api/update`, and `/api/moves*`, giving Thermy **100% native `fxbot` bot & plugin ecosystem support** without ever exposing `fxbot` or serving `fxbot`'s UI.
- **Dedicated unpublished internal-only LLM proxy (`http://control:8801/p/:providerId/...`, NOT mounted on public Door `:8800` and NEVER published in `ports:` or behind `tailscale serve`):** Bound strictly inside the container network (or `127.0.0.1` in local dev), requiring a separate 256-bit `THERMITE_LLM_PROXY_SECRET` (`Authorization: Bearer` or `x-api-key`, timing-safe compare), rejecting any browser `Origin`, session cookie, or `PolicyGrant` token (`401`/`403`), allowlisting only exact inference paths for that provider's `apiShape`, resolving real credentials through Control's single-flight `ProviderAuthCoordinator` (`REQ-124`/`REQ-125`) + `createAnthropicMessagesFetch`, enforcing Thermy's spend ceiling + rate limit, and logging every request to `thermite_llm_requests` (`role: "thermy"`).

**Agent wall & security checks (Non-Negotiable):**
- Internal `run_worker` and `run_advisor` principals are structurally denied `403 FORBIDDEN` across all `thermy.*` actions and `/v1/plugins/thermy/stream` (`assertNotInternalCaller`).
- Thermy's own MCP token (`principalKind: "delegated_agent"`, profile configurable — default `autonomous_delegate` minus `thermy:*` to prevent recursive self-approval!) is minted and stored sealed in `plugin_thermy`. Because it is a Bearer token (not an interactive owner browser session), Thermite's `isOwnerSessionAuth` carve-out **structurally blocks** Thermy from reading, adding, rotating, or deleting provider keys, Git credentials, or owner passwords — AND Thermy cannot approve its own `plugins/permissions` ask cards (`thermy:approve` is excluded from Thermy's MCP grant!).
- Thermy **never** executes or mutates Judge code (`judgeAndPromote` & read-only judge snapshots remain inaccessible over MCP), and Thermy's `fxbot` memory database (`thermy_fxbot`) is completely separate from campaign worker workspaces and Knowledge collections unless the owner explicitly asks Thermy to save a Knowledge item.

### 3.2 UX & IA check (Gate 4)

- **Nav & plugin slots used (locked IA + 1 additive Home slot — Morning Desk + Email-Style Inbox + Full `fxbot` Bot):**
  1. **`home.main` (`Morning Desk` — LOCKED by owner):** Replaces stacked dashboards and stale chat logs on `#/` with a calm, always-fresh Morning Desk (falling back verbatim to built-in `HomeView` inside `PluginErrorBoundary` if Thermy fails):
     - **Left 2/3:** Thermy's crisp 2-sentence **Morning Briefing** (`thermy.briefing_get` — deterministic zero-token synthesis from real runs/promotions/Inbox/breakers since last visit, optionally enriched by Thermy's `cron` digest, with clickable run & Inbox links), one **`fxbot` Ignition Composer** (`Paperclip` · `Shield` · `$skill` · `Send` — submitting lifts seamlessly into `#/plugins/thermy`), and **3 quiet Recent threads** directly underneath.
     - **Right 1/3 (drops cleanly below on `390px`):** **`Active runs`** on top, followed by the compact hairline **`Inbox`** summary (`unread` count + subject rows — clicking opens that exact item in `#/plugins/inbox`). Zero stacked amber `NeedCard` walls, zero 4-tile KPI grid, zero `Recent events` feed.
  2. **`nav.item` (`layout: "workbench"`, `#/plugins/inbox`)**: Gmail-style **Inbox** main canvas from Thermy with live unread badge in the main sidebar (no secondary folder/label sidebar): inline `Inbox / Starred / Done / All` tabs + search bar, bulk selection toolbar (`Done`, `Read`, `Unread`), full-width single-line message rows with checkboxes, stars, and hover quick actions (plus optional `List` / `Split` toggle), and a Gmail-style thread view with Thermy avatar, evidence excerpt, 1-click resolution buttons (`needs.resolve`), AND a direct **Reply composer** that calls `fx.chats.newSession(...)` on first reply to turn any Inbox blocker into a durable `fxbot` Thermy session linked back to `Thermy › Details › Sessions`.
  3. **`nav.item` (`layout: "workbench"`, `#/plugins/thermy`)**: Full `fxbot` Thermy workbench — single header bar, centered chat with attachments + `$skill` picker + `places.chat` / `places.composer` host for any installed `fxbot` plugin, and `fxbot`'s collapsible right panel (`Details` [provider, model, permissions, active bot plugins, Sessions including linked Inbox blocker threads] · `Library` [files & previews] · `Memories` [search, add, forget]).
  4. **`shell.corner` (`⌘J` / `Ctrl+J`)**: Quiet bottom-right floating launcher opening a single-header page-aware popover (`400px` wide desktop, bottom sheet on `390px` mobile) with zero decorative dot. Automatically closes and stays unmounted on `#/` (Home), `#/plugins/inbox` (Inbox), and `#/plugins/thermy` (Thermy) so two chat boxes can never overlap.
  5. **`setup.section` (`#/setup/thermy`)**: Three clean Magnesium tabs (`General` | `Bot plugins` | `Memories`) — model, thinking effort, instructions, `Ask / Auto / Yolo` permissions + Always-allowed rules, **first-class `fxbot` Bot plugins management** (`Installed` switches for `permissions`, `thermite-bridge`, `guard`, `cron`, official `fxbot` channel/integration plugins, MCP servers, and skills + `Browse` official first-party `fxbot` plugins — arbitrary third-party Git/code plugin installs disabled), and Thermy's persistent memories.

- **Clutter & subtraction (Magnesium + Anti-Slop compliance):**
  - **Subtracted from Home:** Dropped the redundant 4-tile KPI grid (stats stay once in `WorkbenchBar`), dropped stacked amber `NeedCard` walls (replaced by compact hairline `Inbox` summary → full Inbox), dropped raw `Recent events` (belongs in Explorer), dropped double stacked headers and stale chat scroll on Home, and reused `fxbot`'s quiet Shield icon button + neutral above-composer `CallCard` + collapsed 1-line traces.
  - **Left-border = selected only (`AGENTS.md` Tenet #6):** Colored left borders appear **strictly** on the selected session/inbox row and active nav/tab states — **zero** colored left stripes on permission cards, `NeedCard`s, or notices, and **zero** decorative dots beside static labels or mode controls.
  - **Restrained primary accent (`look="main"` / `variant="default"`):** Reserved strictly for the single primary moment (`Approve once` / `Approve promotion` when waiting, `Send` when typing, or `Open Providers` in `no-model`).
  - **Real-app mockup verification:** Verified via `npm run ui:mockup` (real `<App />` + `@iammrduncan/magnesium`) in Light & Dark at `1440×900` and `390×844` across Home (Morning Desk), Inbox (including reply → live Thermy session), Thermy workbench (Details / Library / Memories / `$skill`), Corner (`⌘J` auto-close), and Setup › Thermy (`General` / `Bot plugins` / `Memories`).

### 3.3 Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/{plugin/manifest.ts,policy/profiles.ts,api/door.ts}` | Add `"home.main"` slot (`12 → 13`), `"thermy"` core prefix, default `thermy:*` grant profiles | `~20` |
| `packages/ui/src/{App.tsx,app/HomeView.tsx,app/plugin-bridge.ts}` | Mount `home.main` + `shell.corner` (`⌘J` + `routeContext`), expose `magnesium.loadChat()` & `brand.Thermy` (captured in `ui.patch`) | `~195` |
| `packages/control/src/plugins/thermy/{plugin.json,migrations/001_init.sql}` | Core plugin manifest (`core: true`, `defaultEnabled: true`) & `plugin_thermy` metadata table (`mcp_grant_id`, `fxbot_profile_id`, `default_home_layout`, `provider_sync_hash`) | `~65` |
| `packages/control/src/plugins/thermy/src/{index.ts,fxbot-client.ts,bootstrap.ts,llm-proxy.ts,actions.ts}` | `ThermyBackend` HTTP/SSE client to `fxbot`, idempotent bootstrap (Thermy profile, persona, `plugins/permissions` `ask` default, `custom` provider sync pointing at internal Control LLM proxy), `12` `thermy.*` actions, SSE stream merger, and internal LLM proxy (`ProviderAuthCoordinator` + `anthropic-shim` + `thermite_llm_requests`) | `~1,040` |
| `packages/control/src/plugins/thermy/fxbot-bridge/{plugin.json,server.ts}` | Lean `FXBOT_PLUGIN_DIRS` bridge plugin (`needs: { permissions: { optional: true } }`): exposes Thermite's MCP tools with exact `safe: readOnlyHint`, streams real-time `permissions.on(...)` card events (zero polling), and injects `⌘J` page context via `chats.send({ shown, text })` | `~180` |
| `packages/control/src/plugins/thermy/ui/{src/*.tsx,client.mjs}` | Magnesium UI for all 4 slots (`HomeThermy`, `ThermyWorkbench`, `ThermyCorner`, `ThermySetup`), bundled to zero-bare-import `client.mjs` | `~1,150` |
| `packages/control/src/runtime.ts`, `deploy/{compose.yaml,Dockerfile.thermy,thermite}`, `setup.sh`, `scripts/generate-registries.mjs` | Register `thermy` in `BUNDLED_PLUGINS`, add internal `thermy` (`fxbot`) Compose service + `thermy_fxbot` DB bootstrap + `postgresql-client-18` & bundled `plugins/permissions` | `~185` |
| `packages/control/tests/thermy-*.test.ts` & `packages/ui/tests/thermy-*.test.ts` | Contract/security tests (worker `403`, self-approval blocked, `viewer` read-only, `ask`/`auto`/`yolo` mode flow, provider sync scrubbing, `home.main` error-boundary fallback) | `~920` |

- **Schema / migrations:**
  - Thermite Control: `plugin_thermy` schema (`001_init.sql`, `0` Core migrations).
  - `fxbot`: dedicated database `thermy_fxbot` inside the existing PostgreSQL 18 container (owned exclusively by `fxbot`'s own migrations + `plugin_permissions`).
- **Not in this phase:**
  - `sql-explorer` and `⌘K` global search (remaining items in `REQ-042` stay tracked separately so alpha ships fast).
  - Multi-user / multi-bot profile picker (Thermy is deliberately *one scientist, many threads* per Goal `266`, while still exposing full `fxbot` bot plugins including Discord/Telegram/Slack/cron/guard/MCP/skills for Thermy itself!).
- **Cut order if LOC bound is pressured:** Keep real `fxbot` + `plugins/permissions` (`ask` default), hardened `thermy-gate.mjs` + unpublished `:8801` LLM proxy + least-privilege `thermy_fxbot` DB role, Morning Desk Home, Email-style Inbox, `#/plugins/thermy`, `shell.corner` (`⌘J`), and `Setup › Thermy`; defer secondary Home layout variants and `/compact` quick-button first.

### 3.4 Sidecar Hardening, `setup.sh`, & Cross-Platform Deployment

1. **Zero `fxbot` UI & Mutual Auth Isolation:**
   - `deploy/Dockerfile.thermy` (`FROM ghcr.io/iammrduncan/fxbot:0.16.0@sha256:...`): `rm -rf /app/packages/ui/dist`, swap `postgresql-client-17 → postgresql-client-18`, bundle `thermite-bridge` + `permissions@0.2.2` in `FXBOT_PLUGIN_DIRS`, leave `FXBOT_CONTROL` unset and `FXBOT_UPDATE_CHECK=off`, and run `thermy-gate.mjs` as the container entrypoint.
   - `thermy-gate.mjs` binds `0.0.0.0:8787` (unpublished), enforces timing-safe `Authorization: Bearer <THERMITE_FXBOT_API_SECRET>` on all HTTP + WS requests, allowlists strictly `/api/*` (returning `404` on `/`, `/assets/*`, `/callback`, `/api/update`, `/api/moves*`, `/api/sign-ins*`), strips `Authorization`, and forwards to `fxbot` bound on container loopback `127.0.0.1:8788` with `THERMITE_FXBOT_API_SECRET` scrubbed from `fxbot`'s `process.env`.
   - Container hardening: zero published host ports, zero host socket mounts, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, dedicated host UID/GID (`thermite-thermy`), separate base64 `/etc/thermite/thermy-secret.key` (`0400`), separate `/var/lib/thermite/thermy` (`0700`), zero NATS NKeys, and dedicated PG role `thermy_fxbot` (`REVOKE ALL ON DATABASE thermite FROM PUBLIC`).
   - **Honest residual risk:** Only first-class official `fxbot` plugins are allowed (arbitrary third-party `fxbot` Git/code plugin installs are blocked at the proxy/UI boundary), eliminating untrusted third-party code execution inside `fxbot`'s Node process while keeping default Thermy daily spend caps and `fxbot`'s `plugins/permissions` `ask` gate in place.
2. **Cross-Platform, Docker/Podman, & `setup.sh` Impact:**
   - **Runners (`join.sh`, Linux `systemd`, macOS Apple Silicon `launchd`):** **Zero changes.** Runners never run `thermy` or hold LLM keys.
   - **Control hosts (`setup.sh`, Linux `x86_64` & `aarch64`):** `ghcr.io/iammrduncan/fxbot:0.16.0` and PGDG `postgresql-client-18` both support `linux/amd64` + `linux/arm64`.
   - **`podman-compose 1.3.0` + Docker Compose v2 parity:** Keep 4 services (`control`, `thermy`, `nats`, `db`) on the default Compose network with standard bind mounts and explicit `.env` variables (no Compose `secrets:`, no `profiles:`, no self-referential `${VAR:-default}` env vars — avoiding known `podman-compose 1.3.0` bugs while retaining cryptographic isolation on every hop and outbound HTTPS for `fxbot` plugins/skills/MCP).
   - **Fresh installs & existing-volume upgrades:** `setup.sh` idempotently generates `THERMY_PG_PASSWORD`, `THERMITE_FXBOT_API_SECRET`, `THERMITE_LLM_PROXY_SECRET` in `/opt/thermite/.env` (`0600`) and 32-byte base64 `/etc/thermite/thermy-secret.key` (`0400`), and builds both `deploy/Dockerfile` and `deploy/Dockerfile.thermy` when `THERMITE_SOURCE_DIR` is set (or pulls prebuilt multi-arch `ghcr.io/iammrduncan/thermite-thermy:${VERSION}`). `deploy/thermite` runs idempotent `ensure_thermy_db()` in both `cmd_up` and `cmd_update` (so existing PG volumes upgrade cleanly without relying on `docker-entrypoint-initdb.d`).
   - **Lifecycle & preflight:** `thermite update` pulls and atomically rolls back both `control` and `thermy`; `thermite uninstall --purge` removes both; `setup.sh` preflight updates disk floor `3 GB → 4 GB` and RAM warning `1024 MB → 2048 MB`; bare `npm run control` / `dev:portal` degrades gracefully when `THERMITE_FXBOT_URL` is unset, and `deploy/compose.dev.yaml` adds `thermy` for local macOS/Linux development.

---

## 4. Checklist (Gate 6)

**M1. Core logic, contract & security**
- [ ] `PLUGIN_UI_SLOTS` (`13`), `POLICY_PROFILES`, `CORE_BUNDLED_PLUGIN_PREFIXES`, and `PluginErrorBoundary` fallback tests pass in `< 1s`.
- [ ] `thermy.*` action parity verified across REST, policy-filtered MCP, `ThermiteClient.callPlugin`, CLI (`thermite thermy ...`), and `/v1/catalog.json`.
- [ ] Security tests prove: internal `run_worker` / `run_advisor` receive `403 FORBIDDEN` on every `thermy.*` action and `/v1/plugins/thermy/stream`; Thermy's own MCP grant cannot approve its own permission asks (`403`) or access owner-session credential routes (`isOwnerSessionAuth`); `viewer` cannot chat, approve, or mutate config.
- [ ] `plugins/permissions` defaults strictly to `ask` on fresh bootstrap, persists `always` rules, supports switching `ask ↔ auto ↔ yolo`, and handles `fxbot` offline / unconfigured cleanly without crashing Control.

**M2. Integration, UI, deployment & docs**
- [ ] Real PostgreSQL 18 + `thermy_fxbot` DB + pinned `fxbot` container + `plugins/permissions` smoke test passes (chat turn → MCP tool call → `ask` card held → `Approve once` → tool executes → streamed response + session persisted in `sessions_list`).
- [ ] Real headless Chromium check at `1440×900` and `390×844` in Light & Dark across Home, `#/plugins/thermy`, `shell.corner` (`⌘J`), and `#/setup/thermy`: `0` console errors, `0` failed requests, `0px` horizontal overflow, `0` colored left borders on static cards/notices.
- [ ] `< 2 min` checks pass: `npm run check -- --all`, `node --experimental-strip-types scripts/generate-api-docs.mjs --check`, `bash -n setup.sh deploy/thermite && sh -n join.sh`, `node scripts/checks/public.mjs --untracked` (`0` hits).
- [ ] Docs updated in the same commit: `AGENTS.md` (slot count `12 → 13`), `docs/plan/v1/design-plan.md`, `docs/plan/v1/process.md`, `docs/plan/v1/requirements.md` (`REQ-042`, `REQ-126`–`REQ-129`), `docs/reference/api-mcp-cli.md`, `CREDITS.md` (credit `fxbot` runtime + `plugins/permissions` + `@workflow/world-postgres`).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Fresh `setup.sh` install starts `control`, `nats`, `db` (with `thermy_fxbot`), and `thermy` (`fxbot`) healthy; owner opens Home, asks Thermy to inspect runs & start a campaign, sees the `ask` permission card inline, clicks **Approve once**, and confirms the action executes and audits cleanly.
- [ ] Owner switches Thermy to `auto` mode in `Setup › Thermy`, runs a safe read-only prompt vs. a mutating prompt, and verifies `⌘J` corner popover carries current Run/Machine context on both desktop and phone (`390px`).

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

**Locked UX decisions from mockup iteration (`docs/plan/v1/mockups/thermy/`):**
- **Home layout:** **LOCKED — Morning Desk** (Left 2/3: overnight brief + ignition composer + recent threads lifting seamlessly into `#/plugins/thermy`; Right 1/3: **Active runs** on top + compact **Inbox** summary below; stacks cleanly on `390px`).
- **Sidebar IA:** **LOCKED — `Inbox` directly under `Home`** (`Home` → `Inbox (unread)` → `Compute` → `Knowledge` → `Explorer` | `Campaigns` | `Thermy`).
- **Needs you triage:** **LOCKED — Full email-style Inbox (`#/plugins/inbox`)** with subject/body, read/unread state, 1-click resolution buttons, and direct reply spawning a linked `fxbot` Thermy session (`fx.chats.newSession`) over that blocker.
- **`fxbot` depth:** **LOCKED — True full `fxbot` bot integration** (authenticated `/v1/plugins/thermy/fx/*` proxy + Magnesium-backed `@fxbot/app` UI plugin host so installed `fxbot` plugins, MCP servers, `skills.sh` skills, `Library`, and `Memories` all work natively on Thermy).

**Locked architecture & security decisions (2026-12-22):**
- **Sidecar runtime:** Pinned `deploy/Dockerfile.thermy` `FROM ghcr.io/iammrduncan/fxbot:0.16.0` (zero `fxbot` UI on disk, `thermy-gate.mjs` API-only mutual bearer gate with scrubbed env, `postgresql-client-18`, bundled `permissions@0.2.2` + `thermite-bridge`, least-privilege `thermy_fxbot` PG role, `ensure_thermy_db()` for fresh + upgrade installs).
- **LLM Proxy isolation:** Dedicated unpublished internal-only Control port (`control:8801`, separate `THERMITE_LLM_PROXY_SECRET`, zero host/Tailscale/runner exposure, single `ProviderAuthCoordinator` OAuth refresh, Anthropic prompt caching + thinking, `thermite_llm_requests` audit, zero upstream keys in `thermy`).
- **Bare `npm run control` / macOS dev:** Graceful degraded Morning Desk when `THERMITE_FXBOT_URL` is unset + optional `thermy` service in `deploy/compose.dev.yaml`.
- **Backups (`thermite backup` / `restore`):** **LOCKED — Back up both `thermite` and `thermy_fxbot`** (companion `<name>.thermy.sql.gz` alongside `<name>.sql.gz` so existing SQL dumps stay 100% compatible).
- **Bot plugins policy:** **LOCKED — First-class `fxbot` plugins only** (bundled + official first-party `fxbot` plugins; block arbitrary third-party Git/code plugin installs).
- **Host `--no-thermy` flag in `setup.sh`:** **LOCKED — Allow `--no-thermy` installs** (for tiny 1 GB VPS hosts; Control degrades gracefully to the built-in `HomeView` when `THERMITE_FXBOT_URL` is unset).
- **Multi-user forward compatibility (zero extra scope):** Tag `plugin_thermy` session/inbox metadata with `owner_principal_id TEXT NOT NULL DEFAULT 'owner'` so future Pro/Enterprise auth plugins isolate per-user threads without forking `thermy`.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: `Morning Desk Home, Inbox under Home, first-class fxbot plugins only, --no-thermy supported, dual DB backup`.

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/thermy.md`.*
- **Plan vs. built deltas:** `<pending Gate 5 sign-off>`
- **Actual LOC vs. bound:** `<pending>`
- **Not tested / follow-ups:** `<pending>`
