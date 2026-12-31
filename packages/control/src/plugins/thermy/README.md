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
- **Permission mode (`ask` | `auto` | `yolo`):** Read-only Control tools run immediately; state-mutating tools — including standard `runs:write` recovery tools such as `thermite_runs_reset_lane` (`runs.reset_lane`) — ask for interactive approval in `ask` mode (default), route through a reviewer model in `auto` mode, or execute directly in `yolo` mode (always within `callerGrant ∩ thermyGrant`, blocked in strictly read-only autonomous briefings, and subject to Control's `409` Need wall). Tier 3 `runs.update_campaign` judge edits (`runs:edit_judge`), `campaigns.create` and `runs.confirm_bootstrap` declaring `judge.hidden.*`, `machines.token_create`, `machines.local_host_configure`, `machines.set_artifact_plugins`, `machines.delete`, and any opted-in plugin action declaring `thermy: { exposed: true, mandatoryHold: true }` always enforce a mandatory per-call human hold (**Allow once** / **Deny** only — never bypassed by `yolo`, `auto`, or **Always allow**).
- **Event reactions (`Setup › Thermy › General › Event reactions`):** Toggle **Auto-explain Inbox items** (`autoBriefInbox`, default `true`), **Auto-write Morning Desk summary** (`autoBriefHome`, default `true`), shared **Briefing effort** (`autoBriefEffort`, default `low`, reusing Thermy's configured provider and model), and optional per-Need-kind trigger filters (`autoBriefKinds`). When no provider is configured or the lab is quiet, reactions skip model calls (`0` tokens).
- **Soul & custom instructions:** Override the default Blue Flame persona, append lab instructions, configure idle thread compaction (`idleCompactMinutes`, `idleCompactTokens`), and set a daily spend cap.
- **Playbooks & extensions:** Toggle the bundled `$skill` playbooks and allowlisted assistant extensions (`routines`, `pages`, `mermaid`, and opt-in `soul`, `vault`, `dreams`, `subagents`).

## Usage

### Control UI surfaces

- **Morning Desk Home (`#/home`):** Thermy-written ASD-STE100 plain-English lab summary maintained automatically by the `thermy:home-briefing` event reactor (debounced/cooldown-bounded with a quiet-lab `0`-token bypass and deterministic fallback when off or unconfigured), paired with a ghost **Refresh** button (`thermy.briefing_refresh`), inline Ignition Composer (passing the active summary in `routeContext.screenSummary`), and right-hand **Active runs** and plain-English **Inbox** panels.
- **Inbox (`#/plugins/inbox`):** Gmail-style triage for open run escalations (`needs`) with URL-synced deep-links (`#/plugins/inbox?item=<id>` persisting across browser reloads), **Copy link** / **Copy ID** toolbar actions, autonomous Turn-1 ASD-STE100 briefings (`thermy:inbox-briefing` event reactor), **Explain** / **Re-explain** / **Retry briefing** controls (`thermy.inbox_briefing_refresh`), collapsed **Investigation steps** and verbatim **Original technical alert** disclosures (including selectable item ID), always-enabled resolution buttons, and linked follow-up replies (Turn 1 filtered out of **Thread replies** so Turn 2+ reuses the exact investigation memory). Outside an Inbox thread, Thermy can inspect Inbox items read-only from any chat via `thermite_inbox_list` and `thermite_inbox_get` (accepting either a raw ID or a pasted `#/plugins/inbox?item=...` URL).
- **Workbench (`#/plugins/thermy`):** Full chat workspace with clipboard image paste and drag-and-drop attachments across all chat surfaces, **Thermy Pages** (Markdown notes and sandboxed interactive HTML artifacts), persistent **Memories**, uploaded **Library** files, and a 1-click **Resume in Campaign Studio** header button on linked campaign setup threads.
- **`⌘J` Contextual Overlay:** Route-aware side panel that keeps separate threads per campaign and per screen while reading the active screen snapshot.
- **Campaign Setup Studio (`#/campaigns/new`):** Guided repository inspection and live `thermite.yaml` draft/dry-run authoring inside an isolated `campaign_setup` page session. When Thermy is enabled, it acts as the active setup builder — finishing incomplete drafts (**Ask Thermy to finish setup** / **Finish setup with Thermy**), rejecting `runtime.bootstrap: true`, forwarding optional `parentRunId`/`parentHandoffRef` lineage from parent runs, and serving as the primary **Fix setup with Thermy** recovery flow if a setup run fails. Browsing creates zero database rows; once you edit or send a message, Control persists the draft (`thermite_campaign_drafts`) so you can leave and resume from Step 1 or Workbench.

See [Use Thermy and Pages](../../../../../docs/how-to/use-thermy-and-pages.md) for a complete walkthrough.

### Bundled `$skill` playbooks & slash commands

Invoke playbooks directly in any Thermy composer using `$<slug>` or leading `/<slug>`:

- `$campaign-setup` — inspect a repo read-only (honoring `base_ref`), author concrete `run:` / `goals:` and explicit runtimes (packaging toolchains via Phase 1 `runtime.dockerfile_inline` and reserving `runtime.mounts[]` for reusable assets), dry-run validate, and repair incomplete or failed campaign setups.
- `$inspect-run` — parallel read briefing for an active, paused, or completed run (including `allLanesPaused`, lane `pauseReason`/`sessionGen`, and `thermite_runs_reset_lane` recovery).
- `$goal-diagnosis` — diagnose stalled, compacted, or build-looping `goal` runs with steering, `thermite_runs_reset_lane` recovery, or tiered edits.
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

# List open Inbox items (and inspect one full STE briefing + investigation steps)
thermite thermy inbox-list --filter inbox --json
thermite thermy inbox-get --item-id <needId> --json
```

External REST, CLI, and MCP agents using `viewer`, `operator`, `autonomous_delegate` (which includes explicit `thermy:read` while keeping `thermy:{chat,approve,manage}` excluded; pre-alpha.4 tokens are immutable and need rotation or `thermy:read` added), or `owner` grants can read Morning Desk summaries (`thermy.briefing_get`) and full Inbox briefings (`thermy.inbox_list`, `thermy.inbox_get`) on equal footing with Thermy.

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`thermy.status`](/api/thermy/status/) | `GET /v1/plugins/thermy/status` | `thermy:read` | Backend health, active model, permission mode, unread counts, and slash commands. |
| [`thermy.briefing_get`](/api/thermy/briefing-get/) | `GET /v1/plugins/thermy/briefing` | `thermy:read` | Morning Desk lab summary (Thermy-written ASD-STE100 narrative for unscoped callers; scope-filtered deterministic overview for scoped grants). |
| [`thermy.briefing_refresh`](/api/thermy/briefing-refresh/) | `POST /v1/plugins/thermy/briefing/refresh` | `thermy:chat` | Regenerate Thermy's Morning Desk written lab summary immediately (unscoped callers only). |
| [`thermy.sessions_list`](/api/thermy/sessions-list/) | `GET /v1/plugins/thermy/sessions` | `thermy:read` | List caller-owned durable sessions (`general`, `campaign`, `inbox`, `page`). |
| [`thermy.session_get`](/api/thermy/session-get/) | `GET /v1/plugins/thermy/sessions/:sessionId` | `thermy:read` | Inspect one session and its turns. |
| [`thermy.send`](/api/thermy/send/) | `POST /v1/plugins/thermy/send` | `thermy:chat` | Send a turn with optional route context, attachments, or slash commands. |
| [`thermy.stop`](/api/thermy/stop/) | `POST /v1/plugins/thermy/stop` | `thermy:chat` | Cancel an active turn. |
| [`thermy.new_session`](/api/thermy/new-session/) | `POST /v1/plugins/thermy/sessions/new` | `thermy:chat` | Start a new scoped session. |
| [`thermy.permissions_get`](/api/thermy/permissions-get/) | `GET /v1/plugins/thermy/permissions` | `thermy:read` | Inspect permission mode, reviewer model, pending asks, and saved allow rules. |
| [`thermy.permissions_resolve`](/api/thermy/permissions-resolve/) | `POST /v1/plugins/thermy/permissions/asks/:askId/resolve` | `thermy:approve` | Resolve a pending ask (`once`, `always`, `deny`, or `dismiss`; mandatory-hold asks downgrade `always` to `once`). |
| [`thermy.permissions_set_mode`](/api/thermy/permissions-set-mode/) | `PATCH /v1/plugins/thermy/permissions/mode` | `thermy:manage` | Set permission mode (`ask`, `auto`, `yolo`) and optional `auto` reviewer model. |
| [`thermy.permissions_rule_delete`](/api/thermy/permissions-rule-delete/) | `DELETE /v1/plugins/thermy/permissions/rules/:ruleId` | `thermy:manage` | Remove a saved always-allow rule. |
| [`thermy.config_get`](/api/thermy/config-get/) | `GET /v1/plugins/thermy/config` | `thermy:read` | Read model, effort, instructions, Soul override, compaction, event reactions, and spend cap. |
| [`thermy.config_update`](/api/thermy/config-update/) | `PATCH /v1/plugins/thermy/config` | `thermy:manage` | Update model, effort, instructions, Soul override, compaction, event reactions, or daily spend cap. |
| [`thermy.inbox_list`](/api/thermy/inbox-list/) | `GET /v1/plugins/thermy/inbox` | `thermy:read` | List Inbox items (`inbox`, `starred`, `done`, `all`) with STE briefings, verbatim `rawSummary`, and search filter. |
| [`thermy.inbox_get`](/api/thermy/inbox-get/) | `GET /v1/plugins/thermy/inbox/:itemId` | `thermy:read` | Retrieve one Inbox item in full (by raw ID or pasted `#/plugins/inbox?item=...` URL) with STE briefing, verbatim alert, Turn-1 `investigationSteps`, and caller-owned replies. |
| [`thermy.inbox_briefing_refresh`](/api/thermy/inbox-briefing-refresh/) | `POST /v1/plugins/thermy/inbox/:itemId/briefing/refresh` | `thermy:chat` | Generate or re-run Thermy's autonomous STE briefing for an Inbox item. |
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

- **Two-tier capability boundary (`callerGrant ∩ thermyGrant` & read-only background wall):**
  - *Autonomous background reactions:* Inbox briefings execute under a synthesized `messageId`-bound, `runId`-scoped read-only grant with a strict positive tool allowlist across all tool names (`thermite_docs_{search,read}` and read-only non-`web.*`, non-`thermy.*`, non-`tokens:manage` Door actions; zero writes, zero `memory_*`/`library_*`/`chat_history`/`skill`/`thermite_screen_*`/`fxbot`-plugin/MCP/`web_*` calls, zero `ask` cards even in `yolo`/`ask` mode) and `<untrusted_event_data>` framing. Morning Desk synthesis runs strictly tool-free (`models.ask`).
  - *Interactive chats:* Every interactive tool call executes under `callerGrant ∩ thermyGrant` (excluding `*`, `plugin:*`, `thermy:*`, `tokens:manage`, `settings:write`, `plugins:manage`, `terminal:input`, and owner-session credential routes). Read-only Inbox lookup (`thermite_inbox_list`, `thermite_inbox_get`) is exposed strictly through the internal `ThermyInboxReader` bridge gated on `callerGrant` holding `thermy:read` + `runs:read` `PolicyScope` (blocked during autonomous background briefings) while keeping every `thermy.*` Door action and mutation structurally barred (`403 FORBIDDEN`) from `agent:thermy`. Enabled optional plugins auto-expose read-only (`mcp.readOnly: true`) actions unless opted out (`thermy.exposed: false`) and expose mutating actions only on explicit `ActionDef.thermy.exposed: true` opt-in (default-deny; hot-synced live on plugin enable/disable with zero Control restart). Tier 3 `runs.update_campaign` judge edits (`runs:edit_judge`), `campaigns.create` and `runs.confirm_bootstrap` declaring `judge.hidden.*` (failing closed if YAML cannot be read or parsed), `machines.token_create`, `machines.local_host_configure`, `machines.set_artifact_plugins`, `machines.delete`, and any plugin action declaring `thermy.mandatoryHold: true` enforce a fail-closed mandatory per-call human `perms.hold()` (**Allow once** / **Deny** only). `agent:thermy`, `run_worker`, and `run_advisor` are barred (`403 FORBIDDEN`) from every `thermy.*` action and route so Thermy can never self-approve or escalate privileges.
- **Sandboxed Pages & safe Library uploads:** Interactive HTML Thermy Pages render inside a strict `sandbox allow-scripts` frame with `default-src 'none'` CSP (`frame-ancestors 'self'`, zero outbound network requests). Uploaded HTML files in Library are served as `text/plain` with `nosniff`.
- **Offline documentation & zero-network mode:** Thermy's documentation tools (`thermite_docs_search` / `thermite_docs_read`) search a local in-memory BM25 index built from Thermite's shipped product docs with zero network calls. When `offlineMode` is active, outbound web tools are disabled automatically.
- **Database isolation & backup:** Plugin tables live in the isolated `plugin_thermy` schema inside Control's database, while the assistant runtime uses a separate least-privilege `thermy_fxbot` database (`THERMITE_THERMY_DATABASE_URL`). `thermite backup` and `thermite restore` back up and restore both databases together.
