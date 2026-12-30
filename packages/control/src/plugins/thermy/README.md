# Thermy Assistant

Thermite Control's embedded AI research copilot (**Blue Flame**) providing Morning Desk briefings, Gmail-style escalation triage in **Inbox**, a contextual `⌘J` side overlay, guided Campaign Setup, versioned **Thermy Pages**, and offline documentation search — always inside `PolicyGrant` and Judge boundaries.

## Install & enable

`thermy` is bundled with Thermite Control and enabled by default.

- **Toggle at runtime:** Enable or disable in **Setup › Plugins** (`#/setup/plugins`) or via CLI:
  ```sh
  thermite plugins set-enabled thermy --enabled false --json
  thermite plugins set-enabled thermy --enabled true --json
  ```
- **Skip at install time:** Pass `--no-thermy` to `setup.sh` or set `THERMITE_DISABLE_THERMY=1` to skip `thermy_fxbot` database provisioning and boot Control without Thermy UI slots, routes, or background work. See [Back up, update, and operate Thermite Control](../../../../../docs/how-to/backup-update-and-operate.md).

## Configuration & secrets

`thermy` has no `plugin.json` manifest settings or separate model API keys — it reuses Control's sealed model providers configured in **Setup › Providers** (`#/setup/providers`), so zero raw provider API keys or OAuth refresh tokens are ever written to Thermy's database.

Configure Thermy interactively in **Setup › Thermy** (`#/setup/thermy`) or via `thermy.config_update` and `thermy.permissions_set_mode`:

- **Model & thinking effort:** Select any connected provider/model and effort level (`low`, `medium`, `high`).
- **Permission mode (`ask` | `auto` | `yolo`):** Read-only Control tools run immediately; state-mutating tools ask for interactive approval in `ask` mode (default), route through a reviewer model in `auto` mode, or execute directly in `yolo` mode (always within the caller's intersected grant).
- **Soul & custom instructions:** Override the default Blue Flame persona, append lab instructions, configure idle thread compaction (`idleCompactMinutes`, `idleCompactTokens`), and set a daily spend cap.
- **Playbooks & extensions:** Toggle the seven bundled `$skill` playbooks and allowlisted assistant extensions (`routines`, `pages`, `mermaid`, and opt-in `soul`, `vault`, `dreams`, `subagents`).

## Usage

### Control UI surfaces

- **Morning Desk Home (`#/home`):** Zero-token deterministic lab briefing across active runs, open needs, and pending asks, paired with an inline Thermy composer.
- **Inbox (`#/plugins/inbox`):** Gmail-style triage for open run escalations (`needs`) with explicit resolution actions, live-streamed inline replies (including image/file attachments), and button-aware decision guidance.
- **Workbench (`#/plugins/thermy`):** Full chat workspace with clipboard image paste and drag-and-drop attachments across all chat surfaces, **Thermy Pages** (Markdown notes and sandboxed interactive HTML artifacts), persistent **Memories**, uploaded **Library** files, and a 1-click **Resume in Campaign Studio** header button on linked campaign setup threads.
- **`⌘J` Contextual Overlay:** Route-aware side panel that keeps separate threads per campaign and per screen while reading the active screen snapshot.
- **Campaign Setup Studio (`#/campaigns/new`):** Guided repository inspection and live `thermite.yaml` draft/dry-run authoring inside an isolated `campaign_setup` page session. When Thermy is enabled, it acts as the active setup builder — finishing incomplete drafts (**Ask Thermy to finish setup** / **Finish setup with Thermy**), rejecting `runtime.bootstrap: true`, forwarding optional `parentRunId`/`parentHandoffRef` lineage from parent runs, and serving as the primary **Fix setup with Thermy** recovery flow if a setup run fails. Browsing creates zero database rows; once you edit or send a message, Control persists the draft (`thermite_campaign_drafts`) so you can leave and resume from Step 1 or Workbench.

See [Use Thermy and Pages](../../../../../docs/how-to/use-thermy-and-pages.md) for a complete walkthrough.

### Bundled `$skill` playbooks & slash commands

Invoke playbooks directly in any Thermy composer using `$<slug>` or leading `/<slug>`:

- `$campaign-setup` — inspect a repo read-only (honoring `base_ref`), author concrete `run:` / `goals:` and explicit runtimes, dry-run validate, and repair incomplete or failed campaign setups.
- `$inspect-run` — parallel read briefing for an active, paused, or completed run.
- `$goal-diagnosis` — diagnose stalled or build-looping `goal` runs with steering or tiered edits.
- `$experiment-review` — audit candidate diffs, A/A noise floors, guards, and promotion holds.
- `$compute-triage` — troubleshoot runners, wall `selfTest()` proofs, GPU pools, and networking.
- `$template-guide` — select a campaign mode and adapt starter templates to your repo.
- `$kb-research` — search Knowledge Base collections and blend web research when enabled.

Built-in thread slash commands: `/compact [keep]`, `/fresh [next]`, `/clear [next]`, `/new [next]`, and `/stop`.

### CLI & API actions

Invoke actions with `thermite thermy <subcommand>` (or `thermite plugin thermy <subcommand>`), REST, or MCP:

```sh
# Check Thermy backend health, active model, and unread counts
thermite thermy status --json

# Send a scoped prompt for a campaign
thermite thermy send --text "Summarize the latest promoted attempt" \
  --scope-kind campaign --scope-id cmp_demo --json

# List open Inbox items
thermite thermy inbox-list --filter inbox --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`thermy.status`](/api/thermy/status/) | `GET /v1/plugins/thermy/status` | `thermy:read` | Backend health, active model, permission mode, unread counts, and slash commands. |
| [`thermy.briefing_get`](/api/thermy/briefing-get/) | `GET /v1/plugins/thermy/briefing` | `thermy:read` | Zero-token morning brief across active runs, open needs, inbox, and pending asks. |
| [`thermy.sessions_list`](/api/thermy/sessions-list/) | `GET /v1/plugins/thermy/sessions` | `thermy:read` | List caller-owned durable sessions (`general`, `campaign`, `inbox`, `page`). |
| [`thermy.session_get`](/api/thermy/session-get/) | `GET /v1/plugins/thermy/sessions/:sessionId` | `thermy:read` | Inspect one session and its turns. |
| [`thermy.send`](/api/thermy/send/) | `POST /v1/plugins/thermy/send` | `thermy:chat` | Send a turn with optional route context, attachments, or slash commands. |
| [`thermy.stop`](/api/thermy/stop/) | `POST /v1/plugins/thermy/stop` | `thermy:chat` | Cancel an active turn. |
| [`thermy.new_session`](/api/thermy/new-session/) | `POST /v1/plugins/thermy/sessions/new` | `thermy:chat` | Start a new scoped session. |
| [`thermy.permissions_get`](/api/thermy/permissions-get/) | `GET /v1/plugins/thermy/permissions` | `thermy:read` | Inspect permission mode, reviewer model, pending asks, and saved allow rules. |
| [`thermy.permissions_resolve`](/api/thermy/permissions-resolve/) | `POST /v1/plugins/thermy/permissions/asks/:askId/resolve` | `thermy:approve` | Resolve a pending ask (`once`, `always`, `deny`, or `dismiss`). |
| [`thermy.permissions_set_mode`](/api/thermy/permissions-set-mode/) | `PATCH /v1/plugins/thermy/permissions/mode` | `thermy:manage` | Set permission mode (`ask`, `auto`, `yolo`) and optional `auto` reviewer model. |
| [`thermy.permissions_rule_delete`](/api/thermy/permissions-rule-delete/) | `DELETE /v1/plugins/thermy/permissions/rules/:ruleId` | `thermy:manage` | Remove a saved always-allow rule. |
| [`thermy.config_get`](/api/thermy/config-get/) | `GET /v1/plugins/thermy/config` | `thermy:read` | Read model, effort, instructions, Soul override, compaction, and spend cap. |
| [`thermy.config_update`](/api/thermy/config-update/) | `PATCH /v1/plugins/thermy/config` | `thermy:manage` | Update model, effort, instructions, Soul override, compaction, or daily spend cap. |
| [`thermy.inbox_list`](/api/thermy/inbox-list/) | `GET /v1/plugins/thermy/inbox` | `thermy:read` | List Inbox items (`inbox`, `starred`, `done`, `all`) with search filter. |
| [`thermy.inbox_update`](/api/thermy/inbox-update/) | `POST /v1/plugins/thermy/inbox/update` | `thermy:chat` | Batch mark Inbox items unread, starred, or archived. |
| [`thermy.inbox_reply`](/api/thermy/inbox-reply/) | `POST /v1/plugins/thermy/inbox/:itemId/reply` | `thermy:chat` | Reply to an Inbox item inside a linked session. |
| [`thermy.memories_list`](/api/thermy/memories-list/) | `GET /v1/plugins/thermy/memories` | `thermy:read` | List or search persistent memories. |
| [`thermy.memories_add`](/api/thermy/memories-add/) | `POST /v1/plugins/thermy/memories` | `thermy:manage` | Add a persistent memory entry. |
| [`thermy.memories_delete`](/api/thermy/memories-delete/) | `DELETE /v1/plugins/thermy/memories/:memoryId` | `thermy:manage` | Delete a persistent memory entry. |
| [`thermy.library_list`](/api/thermy/library-list/) | `GET /v1/plugins/thermy/library` | `thermy:read` | List uploaded files in Library. |
| [`thermy.library_delete`](/api/thermy/library-delete/) | `DELETE /v1/plugins/thermy/library/:itemId` | `thermy:manage` | Delete a file from Library. |
| [`thermy.bot_plugins_list`](/api/thermy/bot-plugins-list/) | `GET /v1/plugins/thermy/bot-plugins` | `thermy:read` | List allowlisted assistant extensions and bundled `$skill` toggles. |
| [`thermy.bot_plugins_set_enabled`](/api/thermy/bot-plugins-set-enabled/) | `POST /v1/plugins/thermy/bot-plugins/:pluginId/enabled` | `thermy:manage` | Enable or disable an allowlisted extension or `thermite-skill:<slug>`. |

## Security & isolation

- **Confused-deputy protection (`callerGrant ∩ thermyGrant`):** Every tool Thermy invokes through Control's Door is intersected with the caller's grant and strictly excludes `*`, `plugin:*`, `thermy:*`, `tokens:manage`, `settings:write`, `plugins:manage`, and `terminal:input`. `agent:thermy`, `run_worker`, and `run_advisor` are barred (`403 FORBIDDEN`) from every `thermy.*` action and route so Thermy can never self-approve or escalate privileges.
- **Sandboxed Pages & safe Library uploads:** Interactive HTML Thermy Pages render inside a strict `sandbox allow-scripts` frame with `default-src 'none'` CSP (`frame-ancestors 'self'`, zero outbound network requests). Uploaded HTML files in Library are served as `text/plain` with `nosniff`.
- **Offline documentation & zero-network mode:** Thermy's documentation tools (`thermite_docs_search` / `thermite_docs_read`) search a local in-memory BM25 index built from Thermite's shipped product docs with zero network calls. When `offlineMode` is active, outbound web tools are disabled automatically.
- **Database isolation & backup:** Plugin tables live in the isolated `plugin_thermy` schema inside Control's database, while the assistant runtime uses a separate least-privilege `thermy_fxbot` database (`THERMITE_THERMY_DATABASE_URL`). `thermite backup` and `thermite restore` back up and restore both databases together.
