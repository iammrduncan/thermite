# Bundled `thermy` Plugin

Bundled core plugin (`core: true`, `packages/control/src/plugins/thermy/`) for **Thermy (Blue Flame)**, Thermite Control's embedded AI research copilot powered by in-process `@iammrduncan/fxbot-sdk`. Thermy inspects live lab state through Control's Door, surfaces open run escalations in a Gmail-style Inbox, authors versioned **Thermy Pages**, and guides Campaign Setup without ever bypassing `PolicyGrant` or Judge boundaries.

## Surfaces & UI slots

Serves zero-bare-import browser ESM from `GET /v1/plugins/thermy/ui.js` (`auth: "public"`) into five declared UI slots ([`plugin.json`](./plugin.json)):

| Slot | View / route | Purpose |
| --- | --- | --- |
| `home.main` | **Morning Desk Home** (`#/home`) | Deterministic zero-token briefing, active run summary, and inline Thermy composer. |
| `nav.item` | **Inbox** (`#/plugins/inbox`) & **Workbench** (`#/plugins/thermy`) | Gmail-style triage for open `needs` (approve/decline/resume/override/dismiss + linked threads) and full chat/pages/library/memory workbench. |
| `shell.corner` | **`⌘J` Contextual Overlay** | Route-aware side overlay with isolated per-campaign (`scope_kind = 'campaign'`) and per-page (`scope_kind = 'page'`) threads plus live `UiViewSnapshot` awareness (`thermite_screen_read`, read-only `thermite_screen_navigate`). |
| `campaign.guided` | **Campaign Setup Studio** (`#/campaigns/new`) | Guided repository inspection (`campaigns.inspect_repo`) and live YAML draft + dry-run updates (`thermite_campaign_draft_update`, zero DB writes until owner launch). |
| `setup.section` | **Setup › Thermy** (`#/setup/thermy`) | Model, thinking effort, Soul override, idle compaction, permission mode, `$skill` toggles, and allowlisted `fxbot` plugins. |

## Unified Actions (`PluginApi.registerActions`)

All actions are declared in [`src/actions.ts`](./src/actions.ts) (`THERMY_PLUGIN_ACTIONS`) and exposed over REST (`/v1/plugins/thermy/*`), policy-filtered MCP (`thermy_*`), `/v1/catalog.json`, and `thermite plugin thermy <subcommand>`:

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `thermy.status` | `GET /v1/plugins/thermy/status` | `thermy:read` | Backend health (`fxbot` / `stub`), active model, permission mode, unread counts, and slash commands. |
| `thermy.briefing_get` | `GET /v1/plugins/thermy/briefing` | `thermy:read` | Deterministic zero-token morning brief across active runs, open needs, inbox, and pending asks. |
| `thermy.sessions_list` | `GET /v1/plugins/thermy/sessions` | `thermy:read` | List caller-owned durable sessions (`scopeKind`: `general`, `campaign`, `inbox`, `page`). |
| `thermy.session_get` | `GET /v1/plugins/thermy/sessions/:sessionId` | `thermy:read` | Inspect one session and its turns. |
| `thermy.send` | `POST /v1/plugins/thermy/send` | `thermy:chat` | Send a turn with optional `routeContext`, attachments, or slash commands. |
| `thermy.stop` | `POST /v1/plugins/thermy/stop` | `thermy:chat` | Cancel an active Thermy turn. |
| `thermy.new_session` | `POST /v1/plugins/thermy/sessions/new` | `thermy:chat` | Start a new session with optional scope or handoff context. |
| `thermy.permissions_get` | `GET /v1/plugins/thermy/permissions` | `thermy:read` | Inspect permission mode, reviewer model, pending ask cards, and saved allow rules. |
| `thermy.permissions_resolve` | `POST /v1/plugins/thermy/permissions/asks/:askId/resolve` | `thermy:approve` | Resolve a pending ask card (`once`, `always`, `deny`, or `dismiss`). |
| `thermy.permissions_set_mode` | `PATCH /v1/plugins/thermy/permissions/mode` | `thermy:manage` | Set permission mode (`ask`, `auto`, `yolo`) and optional `auto` reviewer model/effort. |
| `thermy.permissions_rule_delete` | `DELETE /v1/plugins/thermy/permissions/rules/:ruleId` | `thermy:manage` | Remove a saved always-allow rule. |
| `thermy.config_get` | `GET /v1/plugins/thermy/config` | `thermy:read` | Read model, effort, instructions, Soul override, compaction settings, daily spend cap, and skill/docs counts. |
| `thermy.config_update` | `PATCH /v1/plugins/thermy/config` | `thermy:manage` | Update model, effort, instructions, Soul override, idle compaction, or daily spend cap. |
| `thermy.inbox_list` | `GET /v1/plugins/thermy/inbox` | `thermy:read` | List Inbox items (`inbox`, `starred`, `done`, `all`) with search filter. |
| `thermy.inbox_update` | `POST /v1/plugins/thermy/inbox/update` | `thermy:chat` | Batch mark Inbox items unread, starred, or archived. |
| `thermy.inbox_reply` | `POST /v1/plugins/thermy/inbox/:itemId/reply` | `thermy:chat` | Reply to an Inbox item inside a linked session. |
| `thermy.memories_list` | `GET /v1/plugins/thermy/memories` | `thermy:read` | List or search persistent Thermy memories. |
| `thermy.memories_add` | `POST /v1/plugins/thermy/memories` | `thermy:manage` | Add a persistent memory entry. |
| `thermy.memories_delete` | `DELETE /v1/plugins/thermy/memories/:memoryId` | `thermy:manage` | Delete a persistent memory entry. |
| `thermy.library_list` | `GET /v1/plugins/thermy/library` | `thermy:read` | List uploaded files in Thermy's Library. |
| `thermy.library_delete` | `DELETE /v1/plugins/thermy/library/:itemId` | `thermy:manage` | Delete a file from Thermy's Library. |
| `thermy.bot_plugins_list` | `GET /v1/plugins/thermy/bot-plugins` | `thermy:read` | List allowlisted first-class `fxbot` plugins and bundled `$skill` toggles. |
| `thermy.bot_plugins_set_enabled` | `POST /v1/plugins/thermy/bot-plugins/:pluginId/enabled` | `thermy:manage` | Enable or disable an allowlisted `fxbot` plugin or bundled `thermite-skill:<slug>` entry. |

### Streaming, UI Context & Thermy Pages routes

All custom routes live under `/v1/plugins/thermy/*`, reject `run_worker`, `run_advisor`, and `agent:thermy` callers, and declare explicit capability auth:

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /stream` | `thermy:read` | SSE stream for turn chunks, permission cards, `session_moved`, and `ui_command` events. |
| `POST /ui/context`, `POST /ui/command-result` | `thermy:chat` | Live browser `UiViewSnapshot` push (`<= 16 KiB`) and single-use `ui_command` acknowledgements. |
| `POST /library/upload`, `GET /library/:id` | `thermy:chat` / `thermy:read` | Bounded file upload (`<= 5 MiB`) and private download with `nosniff`. |
| `GET /pages/:id`, `/pages/:id/versions/:n/{shell,frame}`, `/pages/:id/data` | `thermy:read` | Read versioned **Thermy Pages** (Markdown notes and sandboxed HTML artifacts). |
| `POST /pages/:id/{allow,tick,restore,saved,say}` | `thermy:chat` | Grant page data snapshot access, toggle checklist items, restore prior versions, persist page KV state, or send bounded non-slash prompts (`<= 4000` chars). |

Sandboxed HTML pages render inside a strict `frame` CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`). Plain uploaded HTML files in Library are downgraded to `text/plain` and never executed.

## Playbooks (`$skill`), Slash Commands, Soul & Offline Docs

- **Bundled `$skill` playbooks ([`skills/`](./skills/), [`src/skills.ts`](./src/skills.ts)):**
  - `$campaign-setup` — inspect repos read-only, author, dry-run validate, and live-patch `thermite.yaml`.
  - `$inspect-run` — Turn-1 parallel read briefing for an active, paused, or completed run.
  - `$goal-diagnosis` — diagnose stalled or build-looping `goal` runs with Tier 2 vs Tier 3 edits or steering.
  - `$experiment-review` — audit candidate attempts, cumulative diffs, A/A noise floors, guards, and Inbox holds.
  - `$compute-triage` — troubleshoot runners, wall `selfTest()` proofs, GPU pools, P2P/NAT networking, and quarantine holds.
  - `$template-guide` — select a campaign mode and adapt starter templates to a repository and lab.
  - `$kb-research` — search Knowledge Base collections, inspect grants, and blend online web research when enabled.
  - Each playbook can be invoked as `$<slug>` or leading `/<slug>` and toggled via `thermy.bot_plugins_set_enabled` (`thermite-skill:<slug>`).
- **Slash commands ([`src/fxbot-backend.ts`](./src/fxbot-backend.ts)):** Parsed before route-context prepending across Home, Workbench, and `⌘J` overlay:
  - `/compact [keep]` — summarize the active thread into a compacted handoff session.
  - `/fresh [next]` — start a clean session without carrying prior turns.
  - `/clear [next]` / `/new [next]` — reset the active thread and optionally send a new prompt.
  - `/stop` — cancel an active turn immediately.
- **Soul & instructions ([`src/soul.ts`](./src/soul.ts)):** Composes Layer 1 (`DEFAULT_THERMY_SOUL`, custom `soulOverride` via `thermy.config_update`, or the optional allowlisted external `soul` plugin) + Layer 2 (`THERMY_V1_MENTAL_MODEL` with live `CORE_ACTIONS.length` and `PLUGIN_UI_SLOTS.length` + dynamic runtime tool status) strictly under `60,000` UTF-8 bytes (below `fxbot-sdk`'s `65,536`-byte ceiling).
- **Manifest-backed offline docs index ([`src/docs-index.ts`](./src/docs-index.ts)):** Lazily loads `docs/manifest.json` (`surfaces.includes("thermy")`) into an in-memory heading-aware BM25 index powering `thermite_docs_search` and `thermite_docs_read` with zero network access and legacy slug alias resolution.

## Security, Permissions & Dual-DB Operations

- **Confused-deputy protection (`callerGrant ∩ thermyGrant`):** [`src/door-bridge.ts`](./src/door-bridge.ts) intersects the caller's `PolicyGrant` with `THERMY_BASE_CAPABILITIES`, structurally excluding `*`, `plugin:*`, `thermy:*`, `tokens:manage`, `settings:write`, `plugins:manage`, and `terminal:input`. `agent:thermy`, `run_worker`, and `run_advisor` are barred (`403 FORBIDDEN`) from every `thermy.*` action and route so Thermy can never self-approve or escalate.
- **Permission modes (`ask` / `auto` / `yolo`):** Read-only Door tools execute immediately; state-mutating tools require owner approval in `ask` mode (default), reviewer-model evaluation in `auto` mode, or direct execution in `yolo` mode, always after `tool.before` Zod + policy preflight.
- **First-class `fxbot` plugin allowlist ([`src/backend.ts`](./src/backend.ts)):** Allows only `permissions`, `thermite-bridge`, `thermite-web` (core), default-on `routines`, `pages`, `mermaid`, and opt-in `soul`, `vault`, `dreams`, `subagents`. Explicitly blocks `web-pairing`, `computer`, `herdr`, `chat-rooms`, `messages`, `web`, and arbitrary Git repositories.
- **Zero raw model keys in `thermy_fxbot`:** [`src/llm-bridge.ts`](./src/llm-bridge.ts) routes all LLM traffic through Control's sealed provider store and `LlmExchangeStore`; zero real API keys or OAuth refresh tokens are stored in `thermy_fxbot`.
- **Dual-DB storage & backup:** Plugin state lives in `plugin_thermy` inside Control's `thermite` database (`migrations/001_init.sql`–`003_page_overlay_scope.sql`), while `fxbot-sdk` uses a dedicated least-privilege PostgreSQL database `thermy_fxbot` (`THERMITE_THERMY_DATABASE_URL`). `deploy/thermite backup` and `restore` dump and restore both `thermite` and `thermy_fxbot` together.
- **Disabling Thermy (`--no-thermy`):** Pass `--no-thermy` to [`setup.sh`](../../../../../setup.sh) or set `THERMITE_DISABLE_THERMY=1` to skip `thermy_fxbot` provisioning and boot Control with zero Thermy UI slots, routes, or background work.

## Testing

```sh
node scripts/test.mjs \
  packages/control/tests/thermy-plugin.test.ts \
  packages/control/tests/thermy-context-core-seams.test.ts \
  packages/control/tests/thermy-context-backend.test.ts \
  packages/control/tests/thermy-context-content.test.ts \
  packages/control/tests/thermy-campaign-setup.test.ts
```
