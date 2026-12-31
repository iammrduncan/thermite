---
title: Use Thermy and Pages
description: Work with Thermy across Morning Desk Home written summaries, autonomous STE Inbox briefings, the ⌘J contextual overlay, bundled $skill playbooks, slash commands, Thermy Pages, Event reactions, Soul override, and permission modes.
diataxis: how-to
---

**Thermy** is Thermite Control's bundled AI assistant (`packages/control/src/plugins/thermy/`). Use it to review morning run status, resolve escalated holds from the Inbox, investigate active runs in place with `⌘J` / `Ctrl+J`, draft campaigns, and inspect versioned **Thermy Pages** (Markdown notes and sandboxed HTML artifacts).

*(If Control was installed with `setup.sh --no-thermy` or `THERMITE_DISABLE_THERMY=1`, re-enable Thermy without that flag before following this guide.)*

## Work from Morning Desk Home and the Workbench

- **Morning Desk Home (`#/home`):** Opens with a plain-English ASD-STE100 written lab summary maintained automatically by Thermy (`thermy:home-briefing` event reactor, `thermy.briefing_get`) directly above the Blue Flame Ignition Composer, alongside the right-hand **Active runs** and plain-English **Inbox** panels. When the lab is quiet (`0` active runs, open Needs, recent 24h runs, or offline machines), Morning Desk skips model calls (`0` tokens) and displays `"All quiet across your lab."`. When **Auto-write Morning Desk summary** is off or no provider is configured, it renders a factual deterministic overview. Click **Refresh** (`thermy.briefing_refresh`) to regenerate the written summary immediately. Submitting a prompt from Morning Desk forwards the active summary in `routeContext.screenSummary` when lifting into `#/plugins/thermy`.
- **Full-screen Workbench (`#/plugins/thermy`):** Use the Workbench for multi-turn campaign authoring, cross-run reviews, KB searches, and managing Thermy's **Library** and **Memories** tabs. For guided campaign creation, open **Campaigns › New campaign** (`#/campaigns/new?path=guided`) to work in an isolated `campaign_setup` session paired with a live Draft and Preflight pane — Thermy acts as the setup builder (rejecting `runtime.bootstrap: true`, finishing incomplete drafts via **Ask Thermy to finish setup** / **Finish setup with Thermy**, carrying `parentRunId`/`parentHandoffRef` lineage from parent runs, and serving as the primary **Fix setup with Thermy** recovery path if a setup run fails) — and use **Resume in Campaign Studio** in the Workbench header to jump back to any linked draft.
- **Image paste and file attachments:** Across Home, Workbench, the `⌘J` / `Ctrl+J` overlay, Inbox, and Guided Campaign Studio, paste screenshots from your clipboard, drag and drop files, or click the attach button to include images and text files (up to `5 MiB` per upload, up to 16 files per turn; JPEG aliases normalize automatically).

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/home-morning-desk-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/home-morning-desk-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/home-morning-desk-dark.webp" />
  <img src="../assets/screenshots/home-morning-desk-light.webp" alt="Morning Desk Home featuring the Blue Flame Thermy composer, active runs summary, and unread Inbox items" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/campaign-new-v3-studio-dark.webp" />
  <img src="../assets/screenshots/campaign-new-v3-studio-light.webp" alt="Thermy Guided Split Studio pairing campaign chat on the left with Live Draft and Preflight Dry Run on the right" />
</picture>

## Triage holds in the Gmail-style Inbox

Open **Inbox** (`#/plugins/inbox`) to handle `needs` escalations, promotion approvals, audit holds, and breaker pauses in one queue:

1. **Read Thermy's autonomous STE briefing:** When Control opens a new `need.opened` hold or pause and a provider is configured with **Auto-explain Inbox items** enabled, Thermy automatically investigates the affected run read-only in Turn 1 of that item's linked `inbox` session (`thermy:inbox-briefing` event reactor). Each ready briefing uses Simplified Technical English (ASD-STE100 rules) in a fixed structure: a plain-English headline and summary, **What is wrong** (or **What happened**), **What each button does** explaining every exact button label, and a **Recommendation**.
2. **Inspect underlying evidence without losing raw truth:** Expand **Investigation steps (N)** to inspect Turn-1 read-only tool calls, or expand **Original technical alert** to view the untouched verbatim `rawSummary`, `evidenceCode`, `footnote`, and selectable monospace item ID. Right-hand Home **Inbox** rows show plain-English briefing headlines (or inline **Explaining…**) and open directly to `#/plugins/inbox?item=<id>`.
3. **Share, bookmark, or reference any Inbox message:** Opening a message syncs the browser URL to `#/plugins/inbox?item=<id>` so reloading the page reopens that exact message (including archived or resolved items) and clicking **Inbox** clears the selection cleanly. Use **Copy link** or **Copy ID** in the thread toolbar to copy a shareable deep-link or raw item ID into any Thermy chat (Workbench, Home, or `⌘J` overlay — Thermy reads Inbox items outside the thread with read-only `thermite_inbox_list` and `thermite_inbox_get`) or into an external MCP client.
4. **Decide immediately or refresh manually:** Resolution buttons (for example **Override hold & allow attempt** or **Decline attempt & continue** on an `audit_hold`, **Allow attempt (skip audit)** on an `audit_timeout`, **Approve attempt** / **Decline attempt** on an `approval`, or **Resume** / **Dismiss**) stay enabled in every state, including while a briefing is **Investigating** or **Failed**. Resolving or replying cancels any in-flight Turn-1 briefing cleanly. Click **Explain** (on pre-existing items or when auto-explain is off), **Re-explain** (on ready briefings), or **Retry briefing** (on failed briefings) — backed by `thermy.inbox_briefing_refresh` — or click **Stop** while investigating (`thermy.stop`).
5. **Continue in linked Thread replies:** Turn 1 is filtered out of **Thread replies** so follow-up Q&A stays clean. Replying inline (`thermy.inbox_reply`, with optional image/file attachments) continues the same linked session so Thermy retains full memory of the diffs, logs, and events it already inspected.
6. **Filter, organize, and query over API/MCP/CLI:** Filter items with **Inbox**, **Starred**, **Done**, or **All**, search by item ID, run ID, or campaign, and batch-archive, star, or mark items read/unread from the list toolbar. External automation and MCP clients holding `thermy:read` (including `viewer`, `operator`, `autonomous_delegate`, and `owner` tokens) can read the same Morning Desk summary, full STE Inbox briefings, verbatim alerts, and Turn-1 `investigationSteps` via `thermy.briefing_get`, `thermy.inbox_list`, and `thermy.inbox_get` (accepting either a raw ID or a pasted `#/plugins/inbox?item=...` URL; private cross-principal threads remain isolated). Callers holding only `runs:read` can also pass a raw ID or pasted Inbox URL to `needs.list` via `needId`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/thermy-inbox-dark.webp" />
  <img src="../assets/screenshots/thermy-inbox-light.webp" alt="Thermy Gmail-style Inbox in split view showing queued approvals and question proposals with inline resolution actions and reply composer" />
</picture>

## Use the `⌘J` / `Ctrl+J` contextual overlay

Press **`⌘J`** (macOS) or **`Ctrl+J`** (Linux/Windows) on any Control page to open Thermy alongside your current view:

- **Isolated per-campaign and per-page sessions:** Opening `⌘J` on a run loads that campaign's dedicated overlay thread (`scopeKind: "campaign"`). Non-run views use page-scoped threads (`scopeKind: "page"`). Browsing creates zero empty threads — a session is persisted only when you send your first message.
- **Pinned streaming across navigation:** If you navigate to another campaign while Thermy is mid-reply, the active stream stays pinned until it finishes and shows an inline **Switch to `<campaign>` thread** button so you never lose an in-flight answer.
- **Start a clean overlay thread:** Click the **Start fresh thread** button in the overlay header to reset only the active scope without clearing other campaigns or Workbench sessions.
- **Read-only screen inspection and navigation:** Thermy reads structured view state (`thermite_screen_read`) on Turn 1 and can switch allowlisted read-only Run Workspace tabs (`Summary`, `Live trace`, `Attempts`, `Results`, `Journal`), toggle the Inspector, open an Attempt diff, adjust Attempts/Journal filters, or preview Config sections (`thermite_screen_navigate`) without clicking mutating buttons.

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/thermy-corner-overlay-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/thermy-corner-overlay-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/thermy-corner-overlay-dark.webp" />
  <img src="../assets/screenshots/thermy-corner-overlay-light.webp" alt="Thermy contextual corner overlay open alongside an active matmul-cpu-demo run with campaign-scoped chat composer" />
</picture>

## Invoke bundled `$skill` playbooks

Type `$` (or a leading `/`) in any Thermy composer to autocomplete and load a bundled zero-network `SKILL.md` playbook:

| Playbook | Purpose |
| --- | --- |
| `$campaign-setup` | Author, validate, and dry-run `thermite.yaml` campaigns (including Phase-1 `runtime.dockerfile_inline` toolchain packaging vs. `runtime.mounts[]`) |
| `$inspect-run` | Fast health and status briefing on active, paused, or finished runs (including `allLanesPaused`, lane `pauseReason`/`sessionGen`, and `thermite_runs_reset_lane` recovery) |
| `$goal-diagnosis` | Triage stalled, build-looping, compacted, or non-converging `goal` runs (including `thermite_runs_reset_lane` lane recovery) |
| `$experiment-review` | Scientific audit of candidate diffs, A/A noise, guards, and Inbox holds |
| `$compute-triage` | Debug runner joins, wall proofs, GPU pools, P2P/overlay links, and quarantine |
| `$template-guide` | Choose a campaign mode (`hill_climb`, `goal`, `research`) and adapt starter templates |
| `$kb-research` | Search across Knowledge Base collections, inspect grants, and blend optional web results |

Leading `/<slug>` (for example `/experiment-review`) automatically normalizes into `$<slug>` unless the command is a reserved slash command (`/compact`, `/fresh`). Enable or disable individual bundled playbooks per owner under **Setup › Thermy › Bot plugins**.

## Manage thread context with slash commands and compaction

Type `/` in any Thermy composer (Home, Workbench, or `⌘J` overlay; move with `↑`/`↓`, accept with `Tab` or `Enter`, dismiss with `Esc`):

| Command | Behavior |
| --- | --- |
| `/clear [next]` | Start a clean thread with no prior summary in the current scope (optional immediate next message). |
| `/new [next]` | Alias for `/clear [next]`. |
| `/fresh [next]` | Roll over into a new thread seeded with a targeted summary of the current conversation. |
| `/compact [keep]` | Summarize the current thread into a fresh compacted session (the UI rebinds automatically via `session_moved` SSE). |
| `/stop` | Cancel the active Thermy turn immediately. |

To tune automatic idle compaction, open **Setup › Thermy › General › Compaction** (or call `thermite plugin thermy config-update`):

- **Idle timeout:** defaults to `30` minutes (`0` disables idle compaction; valid range `5`–`1440` minutes).
- **Minimum tokens:** defaults to `30,000` tokens (`1,000`–`1,000,000`).
- **Compaction model:** optional `compactProvider` and `compactModel` override via `thermy.config_update`.

## Open and manage Thermy Pages

When Thermy saves a report, comparison table, or interactive visualization, it renders an inline **Saved Page Card** directly in the chat turn and stores it under **Workbench › Library**:

1. Click any inline page card or library item to open the in-app **Page Viewer** dialog.
2. **Versioned Markdown and sandboxed HTML:**
   - **Markdown pages (`text/markdown`)** render cleanly in-app with **Copy**, **Download**, and **Delete** controls.
   - **Interactive HTML pages (`text/html`)** render inside a double-framed sandboxed iframe connected over a bounded `MessageChannel` (`fxpage` protocol) so untrusted page scripts never share Control's origin or cookies.
3. **Switch or restore versions:** Use the version selector (`v1`, `v2 (latest)`, …) in the viewer toolbar to inspect earlier revisions, and click **Restore v`<n>`** to promote an older version back to latest.
4. **Approve updated page data:** When Thermy pushes updated structured data to an interactive HTML page, the viewer shows a banner (**"Thermy sent updated data for this page. Allow this version to read it?"**). Click **Allow** to release the snapshot to that specific page version.

## Configure Event reactions

Open **Setup › Thermy › General › Event reactions** (or call `thermite plugin thermy config-update`) to control how Thermy reacts automatically to persisted Control events:

- **Auto-explain Inbox items** (`autoBriefInbox`, default on): automatically investigate new open Needs read-only and write ASD-STE100 Inbox briefings.
- **Auto-write Morning Desk summary** (`autoBriefHome`, default on): automatically keep the Morning Desk Home summary updated as runs, promotions, and Needs change (debounced and cooldown-bounded; `0` tokens when quiet).
- **Briefing effort** (`autoBriefEffort`, default **`Low (recommended)`**): shared reasoning effort (`Low (recommended)`, `Same as Thermy`, `Medium`, or `High`) used for both Inbox and Morning Desk briefings. Briefings reuse Thermy's configured provider and model so Inbox follow-up replies stay in the same session without a second model picker.
- **Trigger rules & limits** *(collapsed disclosure)*: filter which Inbox Need kinds auto-explain (`autoBriefKinds`; leave empty for all actionable kinds) and inspect active concurrency, timeout, cooldown, and spend-guard limits.

When no model provider is configured, or when `dailySpendCapUsd` is reached, Event reactions skip model calls cleanly (`0` tokens) and show deterministic/raw views. Under `offlineMode`, local `local_http` providers remain eligible for briefings while cloud providers are skipped automatically.

## Customize Thermy Soul and instructions

Open **Setup › Thermy › General** to configure Thermy's model, thinking effort, optional daily spend cap, and persona:

1. Expand the collapsed **Thermy Soul** fold.
2. Enter custom persona instructions (`soulOverride`, preserved across Thermite upgrades) and save.
3. Click **Reset to default** (or clear the override) at any time to return to Thermite's auto-updating default Blue Flame Soul.

Thermy's bundled offline documentation search (`thermite_docs_search` / `thermite_docs_read`) works with zero network calls, including when Control runs in `offlineMode`.

## Choose a permission mode (`Ask`, `Auto`, `Yolo`)

Thermy runs inside the intersection of your `PolicyGrant` and Thermy's own grant (`callerGrant ∩ thermyGrant`). Read-only lookups run automatically; mutating actions follow the permission mode shown in the composer toolbar or **Setup › Thermy**:

| Mode | Behavior |
| --- | --- |
| **`Ask`** *(default)* | Prompts with an inline approval card (**Allow once**, **Always allow `<tool>`**, or **Deny**) before any mutating tool call. |
| **`Auto`** | A separate reviewer model checks proposed mutations against your request and asks you only when uncertain. |
| **`Yolo`** | Executes routine actions permitted by `callerGrant ∩ thermyGrant` without interactive confirmation, except mandatory per-call holds listed below. |

Routine `runs:write` operator recovery tools — including **`thermite_runs_reset_lane`** (`runs.reset_lane` to rotate a wedged worker session, shelve WIP, or manually pause/resume a lane) — follow this standard tier: they ask for approval in **`Ask`** mode, route through the reviewer model in **`Auto`** mode, and run automatically in **`Yolo`** mode (always within `callerGrant ∩ thermyGrant`). They are not in the always-mandatory-hold set below, remain blocked in strictly read-only autonomous briefings (`thermy:inbox-briefing` / `thermy:home-briefing`), and still respect Control's `409 CONFLICT` Need wall so lane resets can never overwrite or bypass open `audit_hold` or breaker Needs.

### Optional plugin tools

When you enable an optional plugin on Control, Thermy updates its live tool catalog immediately with zero Control restart:

- **Read-only actions (`mcp.readOnly: true`):** Auto-exposed in interactive chats (subject to `callerGrant ∩ thermyGrant`) unless the plugin explicitly sets `thermy: { exposed: false }`.
- **Mutating actions:** Hidden by default (default-deny). Only plugin actions that explicitly opt in with `thermy: { exposed: true }` (such as `ml.models.{pin,unpin,prewarm,verify,prune,scan}` in `machinelearning-models`) appear in interactive chats, where they still require caller capability authorization and follow your permission mode (`Ask`, `Auto`, or `Yolo`). Disabling a plugin removes its tools from Thermy immediately.

### Mandatory per-call human holds

Interactive Thermy sessions (Workbench, `⌘J` overlay, Home, and Inbox replies) enforce a **mandatory per-call human approval hold** on high-impact operations:

- **Tier 3 judge/evaluation edits** (`runs.update_campaign` changing `goals`, `build`/`run`/`check`, `score`, `guards`, `cases`, `runtime.*`, or `judge.*`, which also require `runs:edit_judge` on the caller's grant — allowed for `owner` or custom grants combining `runs:edit_judge` with `thermy:{chat,approve}`, denied `403` for default `operator`)
- **Hidden judge contracts at creation or bootstrap** (`campaigns.create` and `runs.confirm_bootstrap` whenever the manifest YAML declares `judge.hidden.repo`, `judge.hidden.mounts`, or `judge.hidden.dynamic`, failing closed if the YAML cannot be read or parsed)
- **Runner join token minting** (`machines.token_create`)
- **Local host runner configuration** (`machines.local_host_configure`)
- **Runner artifact provider changes** (`machines.set_artifact_plugins`), plus any opted-in plugin action declaring `thermy: { exposed: true, mandatoryHold: true }`
- **Retired machine deletion** (`machines.delete`)

These calls always display an inline approval card offering only **Allow once** and **Deny** (**Always allow** is never offered and cannot be saved), even when permission mode is **`Auto`** or **`Yolo`**. Autonomous background event reactions are strictly read-only and never invoke mutating tools or open approval cards.

Review or delete saved **Always** allow rules under **Setup › Thermy** or via the CLI:

```sh
thermite plugin thermy permissions --json
thermite plugin thermy permissions-mode --mode ask
thermite plugin thermy permissions-rule-delete --rule-id <ruleId>
```

You are ready when Thermy responds in `⌘J` with live evidence from your active page and your chosen permission mode is active.

## Next steps

- [Create a campaign](create-a-campaign.md) — draft and dry-run campaigns interactively in Guided Studio.
- [Steer and edit a run](steer-and-edit-a-run.md) — act on Thermy's findings with live steers or in-place config edits.
- [Security and isolation](../explanation/security-and-isolation.md) — how `callerGrant ∩ thermyGrant`, owner-session routes, and the Pages sandbox work.
- [Thermy plugin README](../../packages/control/src/plugins/thermy/README.md) — full action list and configuration details.
