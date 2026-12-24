# New Campaign v3: Two-Step Path Picker & Thermy Guided Setup

**Track:** `Feature / Plugin` *(Core two-step `#/campaigns/new` workflow, read-only `campaigns.inspect_repo` action, and additive 14th domain-agnostic UI slot `campaign.guided` + bundled `thermy` plugin conversational Campaign Studio)*  
**Status:** `Completed (Archived — Gate 6 Closed)` *(Gate 5 approved `2026-12-24`; archived to `phases/_completed/` and `mockups/_completed/` on `2026-12-24`)*  
**Intake (Gate 1):** Owner product direction (`2026-12-23`) · Refines `REQ-040`, `REQ-101`, `REQ-142`, `REQ-143` and proposes **`REQ-150`–`REQ-153`** (for [`requirements.md`](../../requirements.md) at Gate 6; next free IDs after `thermy-context.md`'s `REQ-144`–`REQ-149`) · Wave / Goal **`v1.0.0-alpha.1` Campaign Creation UX**  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/new-campaign-v3/`](../../mockups/_completed/new-campaign-v3/) *(`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx` pinned to `baseCommit = 9d965dfd`, previewed via `npm run ui:mockup` at `1440px` & `390px`, Light & Dark, Cozy/Glass/Crisp)*  
**Verified `v1` Baseline (`HEAD` `9d965dfd`):** `CORE_ACTIONS = 89` · `PLUGIN_UI_SLOTS = 13` · `BUNDLED_PLUGINS = 6` (`dashboards`, `notebooks`, `thermy`, `git-sync`, `nats`, `web`) · `thermy-context` (`REQ-144`–`REQ-149`: Soul, 7 skills, bundled docs index, `UiViewSnapshot`, `ui_command` SSE, `THERMY_UNTRUSTED_DATA_NOTICE`, campaign overlay & compaction) shipped · `examples/registry.json = 7` starter templates across `4` categories · **LOC bound:** `<= 1,650` prod LOC (`Core API/Control campaigns.inspect_repo <= 320`, `Core UI two-step wizard + path-aware NewCampaignTemplateModal + Live Draft pane + campaign.guided slot <= 780`, `Bundled thermy plugin campaign.guided chat studio + live draft tool + skill/soul updates <= 550`) + `<= 750` test LOC · **Deployment impact:** **Control stack only** (`0` Core SQL migrations, `0` new containers, `0` new runtime npm deps, `0` runner changes).

- **Two-step `#/campaigns/new` workflow with 3 explicit paths (zero auto-popup modal on initial arrival):** Clicking `+ New campaign` opens a calm **Step 1 — Pick your path** screen presenting **1. Thermy Guided Setup**, **2. Template + Thermy Setup** (replacing the old hidden Teacher-bootstrap flow), and **3. Template / Full Manual Setup**. Clicking Path 2 or Path 3 opens the familiar `<NewCampaignTemplateModal />` dialog on demand with path-specific actions and advances cleanly into **Step 2 — Set it up**.
- **Live split-screen Thermy Campaign Studio with read-only repo inspection & zero zombie runs:** In Paths 1 & 2, Thermy inspects the user's Git repository (`campaigns.inspect_repo`, read-only against Control's bare mirror cache — zero hooks, zero worktree checkout), inspects available machines/providers/templates/KB, validates YAML on the fly, and updates a **live side-by-side Draft + Preflight Dry-Run pane** without creating any campaign or `bootstrapping` run in PostgreSQL until the user clicks **Launch campaign** (or seamlessly switches to **Edit manually** with 0 state loss).
- **Honest Manual default & zero-cost `--no-thermy` degradation:** Path 3 opens the full manual workbench with `runtime.bootstrap: false` by default so **Launch campaign** never silently flips into `"Build setup with Teacher"`. Core UI keeps zero hardcoded `"thermy"` strings behind the 14th domain-agnostic plugin slot `campaign.guided`: when `--no-thermy` is set or `thermy` is disabled, `#/campaigns/new` gracefully collapses straight to the Template & Blank Manual flow with `0` dead buttons and `0` extra bytes.

**What prompted this:**
> Owner directive (`2026-12-23`): *"planning a new phase `new-campaign-v3` ... What happens when someone clicks new campaign. They should be presented essentially with 3 options. 1. Thermy guided setup. 2. Pick Template + Thermy setup (replaces the old teacher suggested run setup) 3. Pick Template, go it alone, full manual setup. We need to research user flow for this, write the phase doc. I see this as a two step workflow (pick your path, then set it up)."*

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/control`, `packages/ui`) + Bundled Core Plugin (`packages/control/src/plugins/thermy/`)** — adhering strictly to [`README.md`](../../README.md) §1, [`decisions.md`](../../decisions.md) §1, and `AGENTS.md` Tenets #1–#3.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement | Rationale (Gate 3) |
| --- | --- | --- |
| Read-only `campaigns.inspect_repo` `ActionDef` (`POST /v1/campaigns/inspect-repo`, `runs:read`, `mcp.readOnly: true`, `thermite campaigns inspect-repo`) backed by Control's existing `WorktreeManager.syncUpstreamCache` + `git ls-tree` / `git show` | **Core (`packages/core/src/api/actions.ts`, `packages/control/src/walls/worktree.ts`, `packages/control/src/door/handlers.ts`)** | Control owns `WorktreeManager` and sealed Git credentials — plugins are intentionally barred from raw Git secrets. Placing `campaigns.inspect_repo` on the single action surface serves Thermy (in-process via Door bridge), external MCP agents (`autonomous_delegate`), CLI, and UI preflight alike under `PolicyGrant` + `thermite_audit`. |
| Add `"campaign.guided"` to `PLUGIN_UI_SLOTS` (`13 → 14`, additive, `plugin-breaks.json: []`) + `PluginGuidedCampaignContext` on `plugin-bridge.ts` | **Core (`packages/core/src/plugin/manifest.ts`, `packages/ui/src/app/plugin-bridge.ts`)** | Smallest domain-agnostic hook so any assistant plugin (default bundled `thermy` or future third-party assistant) can render the left-hand guided chat pane while Core retains canonical draft state, preflight, and Launch — `0` `"thermy"` identifiers in `packages/ui/src/`. |
| Two-step `#/campaigns/new` UI: Step 1 (3-Path selector opening path-aware `NewCampaignTemplateModal` with Start blank at top + Starter templates), Step 2A/2B Split Studio shell (Left: `campaign.guided` slot in `PluginErrorBoundary`; Right: Core Live Draft + YAML + Compute/Models + Preflight + Launch), Step 2C Full Manual Workbench (`runtime.bootstrap: false` default; `Ask Thermy` opens floating `shell.corner` hover without leaving Manual), and `#/campaigns/new?path=thermy&prompt=...` handoff from main Thermy chat | **Core UI (`packages/ui/src/app/{CampaignsView.tsx,NewCampaignTemplateModal.tsx,campaign-draft.ts,App.tsx}`)** | Every campaign starts in Core Campaigns nav; keeping canonical draft state, YAML rendering, compute validation, preflight dry-run, and `campaigns.create` / `runs.start` in Core eliminates ~600 LOC of UI duplication inside `thermy` and guarantees instant zero-loss switching between Thermy Guided and Manual modes. |
| `campaign.guided` slot registration in `thermy/ui/client.mjs` (zero-token opening prompt, repo quick-input bar, reusable `ThermyChatPane` + `FxbotComposer`, `ui_command` draft-patch receiver), additive `surface: "campaign_setup"` in `ThermyRouteContextSchema` & `soul.ts`, updated `skills/{campaign-setup,template-guide}/SKILL.md`, setup-guarded `thermite_campaign_draft_update` bridge tool (`safe: true`, validates via `parseCampaignYaml` + `campaigns.dry_run`, dispatches over existing `clientId`-scoped `ui_command` SSE), and 1-line `campaigns.inspect_repo` addition to `door-bridge.ts`'s `THERMY_UNTRUSTED_DATA_NOTICE` set | **Bundled Core Plugin (`packages/control/src/plugins/thermy/{src/{actions,door-bridge,fxbot-backend,soul}.ts,fxbot-bridge/server.js,skills/{campaign-setup,template-guide}/SKILL.md,ui/client.mjs}`)** | All conversational agent orchestration, Soul/skills, session lifecycle, `ui_command` delivery, and Thermy persona stay strictly inside `packages/control/src/plugins/thermy/`. |

- **Smallest `PluginApi` hook needed:** Additive `"campaign.guided"` entry in `PLUGIN_UI_SLOTS` (`13 → 14`) and `PluginGuidedCampaignContext` on `PluginSlotContext`. Zero breaking changes (`packages/core/src/plugin/plugin-breaks.json` stays `[]`).
- **Idle cost when disabled / `--no-thermy` (`THERMITE_DISABLE_THERMY=1`):** `0` processes, `0` timers, `0` DB tables, `0` LLM calls, `0` `thermy` UI bytes. `usePluginSlots("campaign.guided")` returns `[]`, and `#/campaigns/new` opens directly into the Template & Blank Manual flow cleanly. Even when `thermy` IS enabled, entering Path 1 or Path 2 makes **`0` LLM calls** until the user submits their first message or clicks `"Inspect repo & adapt template"`.

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite Today — Exact Codebase Audit (`HEAD 9d965dfd`)

Inspected directly against `packages/ui/src/app/{CampaignsView.tsx,NewCampaignTemplateModal.tsx,campaign-draft.ts,BootstrapView.tsx,plugin-bridge.ts}`, `packages/ui/src/App.tsx`, `packages/control/src/{engine/bootstrap.ts,walls/worktree.ts,door/handlers.ts,plugins/thermy/**}`, and `examples/registry.json`:

1. **Auto-popup modal collision on `#/campaigns/new` (`CampaignsView.tsx:1421-1431,2118-2124`):**
   - Navigating to `#/campaigns/new` mounts the full 2-column `NewCampaignWorkbench` (`~1,900` lines of form fields, model picker, multi-machine compute picker, KB fold, Advanced fold, YAML preview, and Dry Run) and immediately pops `NewCampaignTemplateModal` (`960px` dialog) over top of it.
   - Pressing `Escape` or clicking `Cancel` drops the user onto an uninitialized blank Hill-Climb form with no guided entry point. There is **no path to start with Thermy** anywhere on `#/campaigns/new`.
2. **Hidden Teacher-bootstrap hijacking (`campaign-draft.ts:314,1512-1523`; `CampaignsView.tsx:1779,3322-3332`):**
   - `INITIAL_RUNTIME_DRAFT.bootstrap` defaults to `true`, and `willDraftBootstrap(draft)` returns `true` whenever `modeReqs.supportsBootstrapRuntime && d.runtime.bootstrap` — **even when the user picked a complete curated template** (`matmul-cpu`, `cuda-fp8-gemm`) or filled every manual command field!
   - As a result, the primary CTA silently reads **`"Build setup with Teacher"`** instead of **`"Launch campaign"`**, routing the user into a separate `bootstrapping` run screen (`BootstrapView.tsx`) after already persisting a campaign and run in PostgreSQL.
3. **One-shot non-conversational Teacher vs. live Thermy (`engine/bootstrap.ts:1043-1545`):**
   - Old Teacher bootstrap runs inside a newly created `bootstrapping` run (`runs.start`), mirrors the repo, inspects files read-only via `list_files`/`read_file`, calls a single `propose_campaign_config` tool, and parks the run in `awaiting_confirmation` (`BootstrapView.tsx`). Tweaking anything requires a full restart loop (`runs.retry_bootstrap` with a plain feedback textarea).
   - Meanwhile, **Thermy** (`packages/control/src/plugins/thermy/`) is now a real in-process multi-turn assistant (`@iammrduncan/fxbot-sdk@0.18.0`) with live Door tools (`templates_{list,get}`, `machines_list`, `providers_list`, `kb_{collections_list,search}`, `campaigns_{validate,dry_run,create}`, `runs_start`), durable threads, file uploads (`Library`), memories, and (via approved companion phase [`thermy-context.md`](thermy-context.md)) `$campaign-setup` + `thermite_docs_{search,read}`.
4. **Two concrete capability gaps blocking Thermy from replacing Teacher setup today:**
   - **Gap A — No pre-campaign Git repo inspection tool:** Thermy can call `campaigns.dry_run` (which checks Git readability/pushability via `git ls-remote`), `templates.get`, `machines.list`, and `kb.search`, **but cannot list or read files inside a target Git repo URL** (`CMakeLists.txt`, `Cargo.toml`, `pyproject.toml`, `Dockerfile`, existing tests/benchmarks). Control's `WorktreeManager` (`packages/control/src/walls/worktree.ts:1239`) *already* implements `syncUpstreamCache(src, { gitCredentialId })` with sealed Git credential matching and SSRF validation — meaning a pure read-only `git ls-tree` + `git show` inspector against the bare mirror cache needs zero worktree checkout and zero hook execution!
   - **Gap B — No live side-by-side Draft Workbench:** Today, chatting with Thermy on Home or `#/plugins/thermy` outputs prose or raw YAML code fences with no structured Draft preview, live `campaigns.dry_run` status, compute/model reconciliation, or 1-click **Edit manually** / **Launch campaign** panel.
5. **Existing test & contract invariants to preserve:**
   - `packages/ui/tests/mockup-harness.test.ts:16,383-490` imports pure filter/status helpers directly from `NewCampaignTemplateModal.tsx` (`filterCuratedTemplates`, `filterBlankStarters`, `formatTemplateSourceStatus`, `templateMatchesSearch`) and verifies zero raw `fetch()`.
   - `packages/ui/tests/wave-e-views1.test.ts:644` checks `data-testid="campaigns-change-template-btn"`.
   - `packages/ui/tests/thermy-ui-seams.test.ts:51-53,195-207` asserts exact `PLUGIN_UI_SLOTS.length` and zero hardcoded `"thermy"`/`"inbox"` strings in `packages/ui/src/`.
   - `packages/ui/tests/{campaign-runtime-ui,p1-setup-campaigns-ui,editable-paths-breakers}.test.ts` test `willDraftBootstrap()` — keeping explicit `runtime.bootstrap: true` working for CLI/MCP/opt-in `--no-thermy` Teacher bootstrap preserves full backwards compatibility.

### 1.2 Reconciliation with Shipped `thermy-context` (`bbf42245..9d965dfd`, `REQ-144`–`REQ-149`)

Auditing the full `thermy-context` rollout (`42` files, `+14,965` LOC) revealed **2 direct conflicts to fix** and **5 shipped seams to reuse** instead of duplicating:

1. **Conflict #1 — `skills/campaign-setup/SKILL.md:18` still teaches old Teacher bootstrap:** Line 18 instructs Thermy to *"supply `name`, `mode`, `repo`, `device`, and `objective` so Teacher bootstraps commands and `runtime:` for confirmation"* and omits `campaigns.inspect_repo` / live draft patching. **Resolution:** Update `packages/control/src/plugins/thermy/skills/campaign-setup/SKILL.md` and `skills/template-guide/SKILL.md` in Gate 6 so Thermy inspects repos with `thermite_campaigns_inspect_repo` and updates the live draft with `thermite_campaign_draft_update`.
2. **Conflict #2 — `fxbot-sdk@0.18.0` `tool.offered(chat, bot, turn)` signature (`node_modules/@iammrduncan/fxbot-sdk/dist/plugins.js:87`):** `offered()` receives `(chat, bot, turn)` (where `chat` is `"own" | "past" | pluginName`) and does **not** receive per-turn `routeContext.surface`. Furthermore, `fx.on("tool.before")` (`fxbot-bridge/server.js:323`) runs `doorBridge.preflightTool` on all `thermite_*` tools. **Resolution:** Register `thermite_campaign_draft_update` alongside `screen_navigate` (tiny `~450 B` schema, exempt from Door-action lookup in `preflightTool`), and guard `routeContext.surface === "campaign_setup"` + active `clientId` directly inside `execute()` (fast-failing cleanly if ever called outside `campaign_setup`).
3. **Reuse #1 — `ThermyRouteContextSchema.clientId` + `view` & `UiViewSnapshot` (`actions.ts:20-21`, `plugin-bridge.ts`):** Already shipped! No custom `draftSummary` field is needed on `ThermyRouteContextSchema` — Step 2A/2B publishes a structured `UiViewSnapshot` (`kind: "campaign_setup"`, path, template, live draft & dry-run summary) so `thermite_screen_read` and `authorizeScreenRead` (`9d965dfd`, `door-bridge.ts:1529-1565`) work out of the box under `PolicyScope`.
4. **Reuse #2 — `clientId`-scoped `ui_command` SSE pipeline (`door-bridge.ts:1570`, `fxbot-backend.ts`, `client.mjs`):** Instead of inventing a second SSE event protocol, `thermite_campaign_draft_update` delivers validated draft patches over the existing `clientId`-scoped `ui_command` SSE bridge (fast-failing cleanly if the browser tab disconnects!).
5. **Reuse #3 — `THERMY_UNTRUSTED_DATA_NOTICE` & `<= 20 KiB` output cap (`door-bridge.ts:32-33,996-1039`):** Adding `"campaigns.inspect_repo"` to `door-bridge.ts`'s existing untrusted-action list automatically wraps repo file snippets against prompt injection and enforces the `20 KiB` bridge response cap in `~1` line.
6. **Reuse #4 — `DEFAULT_THERMY_SOUL` & `THERMY_V1_MENTAL_MODEL` (`soul.ts:24-58`):** Add `surface=campaign_setup` posture right into `DEFAULT_THERMY_SOUL`, update `THERMY_V1_MENTAL_MODEL` (`89 → 90 CORE_ACTIONS`), and document `thermite_campaign_draft_update` in `buildRuntimeToolSection`, staying within the enforced `60,000`-byte instruction ceiling.
7. **Reuse #5 — `002_context_overlay.sql` `session_owners`:** Existing `session_owners` already carries `scope_kind`/`scope_id`/`superseded_at`/`compacted_from`, with the active unique index scoped strictly to `('campaign', 'inbox')` — so campaign setup sessions need **`0` SQL migrations**!

### 1.3 Prior Art & UX Research

| Pattern Studied | Source / Precedent | What Works Well (Adopted) | What Fails (Explicitly Rejected) |
| --- | --- | --- | --- |
| **Explicit path fork before complex authoring** | GitHub Codespaces / Linear New Issue / Notion Template Entry / Raycast | Giving users a crisp 3-way intent choice up front (*guided* vs *template + AI* vs *manual*) eliminates cognitive overload and stops power users and novices from fighting the same cluttered form. | Multi-page 5–7 step linear wizards that trap users behind `Next → Next → Next` buttons and hide the final artifact until the last step. |
| **Chat-left / Live-Artifact-right Split Studio** | Vercel v0, Claude Artifacts, Replit Agent, `fxbot` BesidePanel (`packages/design-system/src/parts/beside.tsx`) | Users see the concrete `thermite.yaml`, matched machines, Git check, and Preflight Dry-Run update live beside every Thermy turn — building immediate trust and allowing 1-click **Edit manually** or **Launch campaign** at any moment. | Pure chat black boxes where the AI secretly submits `campaigns.create` + `runs.start` before the human inspects compute/metrics, OR one-shot loading spinners (`BootstrapView`) where you can't converse. |
| **On-demand Template Picker Modal on Path 2 / Path 3 click** *(owner-confirmed UX)* | Thermite v1 `NewCampaignTemplateModal` / Linear / Raycast | Clicking Path 2 or Path 3 opens the familiar full-size `<NewCampaignTemplateModal />` dialog immediately with path-aware title & button labels (`"Customize with Thermy"` vs `"Configure manually"` + `"Paste raw YAML"`). Keeps Step 1 ultra-clean (3 balanced cards only), Path 1 at **1 click**, Paths 2 & 3 at **2 clicks**, and lets Esc/Cancel return straight to the 3 paths. | Auto-popping a modal unprompted on initial `#/campaigns/new` arrival, OR expanding an unexpected accordion box below the 3 path cards (tested in Gate 4 and rejected by owner). |
| **Zero-token deterministic opening state** | Thermite Morning Desk Home ([`thermy.md`](thermy.md) §0) | Opening Step 2A or Step 2B renders immediately (`0 ms`, `$0` tokens) with a tailored prompt, optional Repo URL quick-field, and starter prompt chips; LLM spend starts only when the user actually sends a message. | Auto-firing an LLM greeting turn on mount (burns money and latency on accidental clicks or path browsing). |

### 1.4 Spikes / Measurements & What Was Not Tested Yet
- **Verified locally (code & contract audit on `HEAD 9d965dfd`):** Verified `examples/registry.json` (`7` templates across `4` categories), `WorktreeManager.syncUpstreamCache` (`worktree.ts:1239`), `ThermyRouteContextSchema` (`actions.ts:10-22`), `fxbot-sdk@0.18.0` `tool.offered(chat, bot, turn)` (`plugins.js:87`), `door-bridge.ts` (`authorizeScreenRead`, `dispatchUiCommand`, `THERMY_UNTRUSTED_DATA_NOTICE`), `soul.ts`, `skills/{campaign-setup,template-guide}/SKILL.md`, and existing UI tests (`mockup-harness.test.ts`, `thermy-ui-seams.test.ts`, `thermy-nav-seam.test.ts`, `wave-e-views1.test.ts`).
- **Not yet measured (deferred to Gate 6 benchmarks):**
  - Real `git ls-tree` + `git cat-file -p` latency of `campaigns.inspect_repo` on large public/private repos (`> 5,000` files) and cache hit latency on repeat calls.
- **Verified in Gate 4 interactive mockup:** Real Chromium `1440×900` & `390×844` layout, Light/Dark & Cozy/Glass rendering, and interactive 2-step state transitions verified in [`docs/plan/v1/mockups/_completed/new-campaign-v3/`](../../mockups/_completed/new-campaign-v3/).

---

## 2. Key takeaways & researched user flow

### 2.1 End-to-End Two-Step Flow Diagram

```mermaid
flowchart TD
  Entry["+ New campaign (#/campaigns/new)<br/>from Home · Sidebar + · Campaigns list"]
  MainChat["Main Thermy Chat (#/plugins/thermy)<br/>thermite_open_campaign_setup (ui_command)"]
  Clone["Clone as new run / ?advanced=1"]

  Entry --> CheckThermy{"campaign.guided slot<br/>registered?"}
  CheckThermy -- "Yes (default with Thermy)" --> Step1["STEP 1: Choose how to set up<br/>3 Path Cards on clean canvas"]
  CheckThermy -- "No (--no-thermy)" --> Modal3

  Step1 --> P1["Path 1: Thermy Guided Setup<br/>(1 click → Step 2A)"]
  Step1 --> P2["Path 2: Template + Thermy<br/>(opens Template Picker Modal)"]
  Step1 --> P3["Path 3: Template / Full Manual<br/>(opens Template Picker Modal)"]

  P1 --> Step2A["STEP 2A: Thermy Guided Studio<br/>Left: Thermy chat · Right: Live Draft + Preflight"]
  MainChat -- "?path=thermy&prompt=..." --> Step2A
  MainChat -- "?path=template-thermy&template=..." --> Step2B
  P2 --> Modal2["NewCampaignTemplateModal (Path 2)<br/>Start blank at top + Starter templates"]
  Modal2 --> Step2B["STEP 2B: Template + Thermy Studio<br/>Predefined zero-token template briefing + Live Draft"]

  P3 --> Modal3["NewCampaignTemplateModal (Path 3)<br/>Start blank at top + Templates + Paste YAML"]
  Modal3 --> Step2C["STEP 2C: Full Manual Workbench<br/>runtime.bootstrap = false (honest Launch)"]
  Clone --> Step2C

  Step2A -- "Edit manually (0 state loss)" --> Step2C
  Step2B -- "Edit manually (0 state loss)" --> Step2C
  Step2C -- "Ask Thermy" --> CornerHover["Floating Thermy Hover (shell.corner)<br/>stays over manual form"]
  Step2A -- "← Change path" --> Step1
  Step2B -- "← Change path" --> Step1
  Step2C -- "← Change path" --> Step1

  Step2A -- "Launch campaign" --> Run["campaigns.create + runs.start<br/>→ #/runs/:runId"]
  Step2B -- "Launch campaign" --> Run
  Step2C -- "Launch campaign" --> Run
```

### 2.2 Step 1 — Pick Your Path (Design Details)

**Locked layout (owner-confirmed — 3 Clean Path Cards + On-Demand Template Picker Modal on Path 2 / Path 3 click):**

1. **Header (`M.WorkbenchBar`):**
   - Breadcrumb: `Campaigns` (`#/campaigns`) · Title: `New campaign` · Meta: `Step 1 of 2 · Choose setup path`
   - Zero auto-popup modal on initial arrival, zero clutter buttons in the header on Step 1.
2. **Three balanced Path Cards (3-column grid on desktop `lg:grid-cols-3`, single column on `390px` mobile):**
   - **Card 1 — Thermy guided setup** *(Guided · 1 click)*
     - Visual: Small live Blue Flame `<Thermy />` glyph (supplied generically via `guidedSlot.iconNode`, zero hardcoded Thermy import in Core UI!).
     - Copy: *"Describe your goal, repo, or paper. Thermy inspects your repository and lab hardware, picks the right mode, drafts `thermite.yaml`, and verifies preflight."*
     - Action footer: **`Start with Thermy →`** (immediately enters **Step 2A** in 1 click!).
   - **Card 2 — Template + Thermy setup** *(Replaces Teacher suggested setup)*
     - Visual: Template + `<Thermy />` icon pairing.
     - Copy: *"Start from a proven starter template and let Thermy tailor build commands, goals or metrics, container runtime, and compute allocation to your repo."*
     - Behavior: Clicking **`Choose a template →`** immediately opens the familiar **`<NewCampaignTemplateModal />`** dialog titled *"Pick a template to customize with Thermy"* with every template CTA labeled **`Customize with Thermy`** (and blank modes labeled **`Start with Thermy`**). Picking a template closes the modal and enters **Step 2B**; clicking Cancel/Esc returns cleanly to the 3 cards.
   - **Card 3 — Template · full manual setup** *(Go it alone)*
     - Visual: Clean Lucide `SlidersHorizontalIcon`.
     - Copy: *"Pick a starter template, start blank, or paste `thermite.yaml` directly. Full control over commands, compute pools, and models with no AI setup step."*
     - Behavior: Clicking **`Choose template or blank →`** immediately opens **`<NewCampaignTemplateModal />`** titled *"Pick a template or start blank"* with every template CTA labeled **`Configure manually`**, blank modes labeled **`Start blank`**, and a **`Paste raw YAML`** button in the modal footer (entering **Step 2C** directly in raw YAML mode).
3. **Path-Aware `<NewCampaignTemplateModal />`:**
   - Reuses all existing filter/search/category logic from `NewCampaignTemplateModal.tsx` (`All templates`, `GPU & Kernels`, `CPU & Systems`, `ML & Research`, `Compilers`; `All modes`, `Hill-Climb`, `Goal`, `Research`; instant search; `Remote`/`Cache`/`Bundled`/`Offline` badge).
   - Displays **Start blank** (`Hill-Climb`, `Goal`, `Research`) **right at the top** above **Starter templates** (matching existing `v1` modal layout so blank campaigns are immediately visible without scrolling!).

### 2.3 Step 2 — Set It Up (Paths 1, 2, and 3)

#### Step 2A (Path 1: Thermy Guided Setup) & Step 2B (Path 2: Template + Thermy Setup)
Both render the **exact same Core + Plugin Split Studio** (`58%` left chat / `42%` right live draft on `>= 1024px`; crisp `[Chat | Draft (Status)]` segmented tab bar on `< 1024px` & `390px` mobile):

- **Top `M.WorkbenchBar` (`Step 2 of 2`):**
  - Left: `Campaigns / New campaign` · Meta: `Guided with Thermy` *(Path 1)* or `Template + Thermy · <Template Name>` *(Path 2)*
  - Right actions:
    - `← Change path` (returns to Step 1; confirms only if draft/chat has user input)
    - `Change template…` *(Path 2 only — opens lightweight template switcher without leaving Step 2B)*
    - `Edit manually` *(1-click zero-loss handoff into Step 2C with the exact live draft!)*
- **Left Pane (`campaign.guided` plugin slot inside `PluginErrorBoundary`, with `suppressesCorner: true` so the bottom-right `Ctrl+J`/`⌘J` overlay never duplicates Thermy!):**
  - **Zero-token opening state (before Turn 1):**
    - *Path 1 (Guided):* Thermy greeting (*"What are we building or investigating?"*), an optional inline **Repository URL** input (wired to Core's existing `CampaignGitAuthRow` credential auto-matcher so private repos work on Turn 1!), and 3 concise one-click intent starters (`Port FP8 CUDA GEMM`, `Optimize C matmul latency`, `KV-cache quantization survey`). When triggered from Main Thermy Chat with `?prompt=...`, auto-runs that handed-off request immediately!
    - *Path 2 (Template + Thermy):* **Predefined deterministic template briefing** (`0` LLM tokens, identical every time for that template, derived straight from `TemplateDetail` + parsed YAML): explains **what the template is**, **what it's used for**, **how it's currently set up** (device pool, editable paths, build/check/run commands, metric/guards or goal milestones or research questions), and **asks what the user would like to do next** — paired with an inline **Repository URL (optional)** input + **`Inspect repo & adapt`** button and quick follow-up chips. (Blank-mode selections show a matching predefined skeleton briefing.)
  - **During conversation:**
    - Reuses `ThermyChatPane` + `FxbotComposer` (including Library file uploads for attaching papers/specs/benchmarks, Shield permissions indicator, live streaming reasoning + tool calls, and inline permission ask cards if Thermy ever invokes a mutating tool).
    - Thermy uses read-only tools (`campaigns_inspect_repo`, `machines_list`, `providers_list`, `templates_get`, `kb_collections_list`, `campaigns_dry_run`, plus `thermite_docs_search` when `thermy-context` is built) **without popping `ask` cards** (`safe: true`).
    - Whenever Thermy proposes or refines the setup, it calls **`thermite_campaign_draft_update`** (`safe: true`, validates YAML strictly via `parseCampaignYaml` + runs `campaigns.dry_run` inside the tool, and pushes the validated draft to the Right Pane via SSE `campaign_draft_update`!).
- **Right Pane (Core-owned Live Draft, Compute/Models, YAML & Preflight):**
  - **Compact Draft Summary Card:** Name, Mode (`Hill-Climb` / `Goal` / `Research`), Target device pool, Repository & Git preflight badge (`Ready · Auto Internal Repo`, `Pushable`, or `Read-only → Auto Internal Mirror`), concise Goal/Metric summary.
  - **Quick Compute & Model Overrides (collapsed `<M.Fold>` by default once auto-matched, expanded with warning if unmatched):** Shows auto-matched online machines (`defaultMultiMachineAllocation`) and workspace default model config (`ModelPicker` summary), so the human can tweak compute/model right in the studio OR click **`Edit manually`** for full Advanced knobs.
  - **Live `thermite.yaml` Preview:** Syntax-clean mono preview with 1-click **Copy**, highlighted softly when Thermy updates it (`"Updated by Thermy · just now"` + 1-line changelog summary).
  - **Preflight Dry Run & Primary Launch Footer:**
    - Automatically runs `campaigns.dry_run` whenever Thermy pushes a draft patch (or on manual **`Dry-run check`** click).
    - Single primary CTA (`look="main"`): **`Launch campaign`** — enabled as soon as the draft has a valid name, valid YAML, valid Git auth, and satisfied compute pool. Clicking **`Launch campaign`** calls `campaigns.create` + `runs.start` (`runtime.bootstrap: false` unless explicitly set) and navigates straight to `#/runs/:runId`!

#### Step 2C (Path 3: Template / Full Manual Setup — "Go It Alone")
- Keeps the existing battle-tested `NewCampaignWorkbench` structured form + raw YAML editor + `ModelPicker` + `ResourceAllocationPicker` + `Knowledge & briefing` + `runtime.artifacts` + `Advanced` (`campaign.advanced.section`, runtime, System-1, Git sync, editable paths) + right sticky `thermite.yaml` & `Preflight Dry Run`.
- **Key cleanups in Step 2C:**
  1. **`runtime.bootstrap` defaults to `false`** (`INITIAL_RUNTIME_DRAFT.bootstrap = false` on manual entry) so the submit button honestly reads **`Launch campaign`** — never silently hijacked into `"Build setup with Teacher"`.
  2. If the user clears `run` (Hill-Climb) or `goals` (Goal) manually, show a calm inline validation hint: *"Add a measure/run command (or goals) to launch manually, or ask Thermy for help."* — and when `--no-thermy` is set, keep an explicit opt-in checkbox inside `Advanced` (`"Let Teacher infer missing commands & runtime on launch"`) so non-Thermy setups retain 100% capability.
  3. Header actions: `← Change path` · `Ask Thermy` *(opens the floating `shell.corner` hover overlay right over the manual editor without navigating away!)* · `Template…` (`data-testid="campaigns-change-template-btn"`) · `Raw YAML` / `Form`.

### 2.4 Edge-Case & Degradation Matrix

| Scenario | Exact Behavior |
| --- | --- |
| **`--no-thermy` / `thermy` plugin disabled** | `usePluginSlots("campaign.guided")` is empty → skips Step 1's 3-path cards cleanly and opens the familiar `<NewCampaignTemplateModal />` directly over Step 2C (Full Manual Workbench). `0` `"thermy"` strings in Core UI; explicit Teacher-bootstrap opt-in checkbox remains available in `Advanced`. |
| **Thermy enabled, 0 enabled LLM providers (`isNoModel`)** | Step 1 still shows all 3 cards so users discover Thermy, with a quiet inline status note (`"Connect a provider in Setup › Providers"`) on Paths 1 & 2; clicking Path 1 or 2 displays the clean No-Provider callout with `Open Providers` + `Switch to manual setup`. Path 3 (Manual) remains 100% open. |
| **Fully `offlineMode`** | `<NewCampaignTemplateModal />` shows `Offline` badge and serves all 7 bundled templates + 3 blank starters (`0` outbound fetches). `campaigns.inspect_repo` rejects remote HTTPS/SSH URLs cleanly with an actionable offline message while allowing configured local/LAN repos per policy. Thermy works against local LAN LLM providers (`llama.cpp`, Ollama, vLLM). |
| **Private Git repository** | Step 2A/2B inline Repo URL input reuses Core's `CampaignGitAuthRow` (auto-match by host, pin credential, or link to `Setup › Git & Sync`). `campaigns.inspect_repo` uses the matched/pinned `gitCredentialId` server-side via `WorktreeManager` — credentials are never exposed to Thermy or the browser. |
| **Read-only upstream repo** | `campaigns.inspect_repo` reads it normally; `campaigns.dry_run` shows `Read-only upstream → Auto Internal Mirror` so the user can launch without forking. |
| **0 online machines matching template device (e.g. CUDA template on CPU-only lab)** | In Path 2, Thermy immediately sees `machines_list` has no CUDA node, flags the mismatch conversationally, and offers to switch `device: cpu` or guide enrolling a GPU runner. In Path 3, `ResourceAllocationPicker` shows the existing clear pool-mismatch validation error before Launch. |
| **`Clone as new run` or `#/campaigns/new?advanced=1`** | Bypasses Step 1 directly into Step 2C (Manual Workbench) with cloned draft / open `Advanced` fold intact. |
| **Plugin crash inside `campaign.guided`** | Caught by `PluginErrorBoundary` with an immediate **`Continue in manual editor`** button preserving the current draft. |
| **Mobile (`390×844`)** | Step 1 stacks the 3 Path cards vertically (`0px` overflow); clicking Path 2 or Path 3 opens the responsive `<NewCampaignTemplateModal />` (`>= 16px` search input floor). Step 2A/2B renders a sticky `[Chat | Draft · <Status>]` segmented bar switching cleanly between the full-height Thermy conversation and the Draft/YAML/Preflight/Launch panel. |

---

## 3. Contract, UX & implementation

### 3.1 `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | :---: |
| `campaigns.inspect_repo` *(NEW — `CORE_ACTIONS` `89 → 90`)* | `POST /v1/campaigns/inspect-repo` · `campaigns_inspect_repo` · `thermite campaigns inspect-repo` | `runs:read` *(read-only, `mcp: { readOnly: true }`)* | Yes |

**`campaigns.inspect_repo` Zod Contract (`packages/core/src/api/actions.ts`):**
- **Input:**
  - `repoUrl: z.string().min(1).max(2048)` — validated by `validateSafeRepoUrl` (blocks embedded credentials, SSRF/unsafe schemes, respects `offlineMode` on remote URLs).
  - `gitCredentialId?: string` — optional pinned Git credential ID (otherwise auto-matched by host via `matchGitCredential`).
  - `ref?: string` — optional branch/tag/SHA (defaults to remote default branch `HEAD`).
  - `paths?: z.array(z.string().min(1).max(512)).max(10)` — optional repo-relative file paths to read (strictly rejecting leading `/`, `..`, NUL, and non-blob/symlink escapes).
  - `maxFiles?: z.number().int().min(1).max(200)` *(default `100`)* — cap on listed tree entries.
  - `maxBytesPerFile?: z.number().int().min(256).max(16384)` *(default `8192`)* — per-file UTF-8 truncation cap (`<= 32 KiB` total payload across all snippets).
- **Output:**
  - `ok: boolean`, `resolvedBranch?: string`, `commitSha?: string`, `totalFiles: number`, `treeTruncated: boolean`, `files: string[]`, `snippets: Array<{ path: string; content?: string; truncated?: boolean; binary?: boolean; sizeBytes?: number; error?: string }>`, `warnings: string[]`.
- **Implementation security invariant (`packages/control/src/walls/worktree.ts`):**
  - Reuses `syncUpstreamCache(repoUrl, { gitCredentialId })` and reads strictly via `git --git-dir=<cacheDir> ls-tree -r --name-only <sha>` and `git --git-dir=<cacheDir> cat-file -p <sha>:<path>` (zero working tree checkout, zero git smudge/filter/hook execution, zero symlink dereferencing outside the git object tree, `30s` subprocess timeout, binary null-byte detection).

**Additive `thermy` Plugin Surface (`0` new `thermy.*` HTTP endpoints, `0` new SQL migrations):**
- Widen `ThermyRouteContextSchema.surface` (`packages/control/src/plugins/thermy/src/actions.ts:13`) from `["corner", "workbench", "home", "inbox"]` → `["corner", "workbench", "home", "inbox", "campaign_setup"]` (reusing already-shipped `clientId` and `view` for structured `UiViewSnapshot` draft state!).
- Update `DEFAULT_THERMY_SOUL` (`soul.ts:28-32`) with `surface=campaign_setup` posture, update `THERMY_V1_MENTAL_MODEL` (`89 → 90 CORE_ACTIONS`), and update `skills/{campaign-setup,template-guide}/SKILL.md` to use `thermite_campaigns_inspect_repo` + `thermite_campaign_draft_update` instead of legacy Teacher bootstrap.
- Register two lightweight built-in bridge tools in `packages/control/src/plugins/thermy/fxbot-bridge/server.js` (alongside `screen_navigate`, exempt from Door lookup in `preflightTool`, both `safe: true`, `idempotent: true` — zero DB mutations):
  1. **`thermite_campaign_draft_update`:** Inside `execute()`, verifies active `routeContext.surface === "campaign_setup"` and bound `clientId`, validates `input.yaml` strictly via Core's `parseCampaignYaml(input.yaml, { strict: true })` + runs `campaigns.dry_run` via `doorBridge`, and pushes the validated draft over the existing `clientId`-scoped `ui_command` SSE pipeline (`kind: "campaign_setup.apply_draft"`).
  2. **`thermite_open_campaign_setup`:** Available from main Thermy chat (`home`, `workbench`, `corner`) so when a user asks Thermy to build or set up a campaign from chat, Thermy emits a `clientId`-scoped `ui_command` (`kind: "campaign_setup.open"`, carrying `{ path: "thermy" | "template-thermy", templateId?, prompt?, repoUrl? }`) that navigates the browser cleanly into `#/campaigns/new?path=thermy&prompt=...` (or `?path=template-thermy&template=...`) inside the Split Studio!
- **Agent wall & prompt-injection check:**
  - Internal `run_worker` / `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) on `campaigns.inspect_repo` and all `thermy.*` routes/actions.
  - `agent:thermy` remains barred (`403 FORBIDDEN`) from invoking `thermy.*` actions (zero self-approval), and `campaigns.create` / `runs.start` remain `safe: false` under `callerGrant ∩ thermyGrant` + `plugins/permissions`.
  - Add `"campaigns.inspect_repo"` to `door-bridge.ts`'s existing `UNTRUSTED_ACTIONS` set so file contents automatically receive `THERMY_UNTRUSTED_DATA_NOTICE` + `<= 20 KiB` truncation (blocking prompt injection from hostile `README.md` / `Makefile` files in cloned repos!).

### 3.2 UX & IA check (Gate 4)

1. **Placement (Nav / Plugin Slot):**
   - Owns **Core `Campaigns` › `#/campaigns/new`** (`0` new top-level Core nav items — stays at locked 5 core nav slots).
   - Adds **1 additive domain-agnostic plugin slot**: **`campaign.guided`** (`PLUGIN_UI_SLOTS` `13 → 14`), mounted strictly inside Step 2A/2B's left pane wrapped in `PluginErrorBoundary`, with `suppressesCorner: true` so `shell.corner` (`Ctrl+J`/`⌘J`) auto-hides while inside Guided Setup.
2. **Clutter & Subtraction:**
   - **Removed / retired:**
     - Removes the jarring unprompted auto-open of `NewCampaignTemplateModal` on initial `#/campaigns/new` load (keeps the modal strictly on-demand when the user clicks Path 2, Path 3, or `Template…` — or when `--no-thermy` skips Step 1).
     - Removes the silent `runtime.bootstrap: true` default in Manual Setup (`INITIAL_RUNTIME_DRAFT.bootstrap = false`) and removes the confusing auto-flip of `"Launch campaign"` → `"Build setup with Teacher"` on Manual forms.
   - **Added (strictly budgeted):**
     - Calm full-page Step 1 with **3 Path Cards** opening the familiar path-aware **`<NewCampaignTemplateModal />`** on Path 2 / Path 3 click (no accordion box below the cards, flat `1px` hairlines, zero static colored left borders, zero generic `SparklesIcon`).
     - Split Studio for Step 2A/2B with **one** primary CTA (`Launch campaign` in the right pane) and clean single-line header controls (`← Change path`, `Edit manually`).
3. **One Home, One Word:**
   - Single primary home for creating campaigns: `#/campaigns/new`.
   - Consistent v1 vocabulary throughout: `Campaign`, `Mode` (`Hill-Climb`, `Goal`, `Research`), `Template`, `Machine › Device`, `Preflight Dry Run`, `Launch campaign`. Zero `"rig"` terms, zero mixed `"Teacher setup"` vs `"Thermy setup"` confusion on the primary create screen.
4. **Empty, Dense, and Error States:**
   - *First-time / empty (`fresh-install`, 0 providers, 0 remote machines):* Step 1 clearly signals if no provider is connected yet (guiding to `Setup › Providers` for Thermy paths while keeping Manual usable); Step 2A/2B renders a calm 0-token welcome prompt; offline mode serves all 7 bundled templates cleanly.
   - *Dense (`active-lab`, 7+ templates, 6+ machines, multi-goal YAML):* `<NewCampaignTemplateModal />` filters instantaneously by category/mode/search; Step 2 right pane stays viewport-locked (`overflow-y-auto` independent scrolling per pane on desktop, clean `[Chat | Draft]` toggle on `390px` mobile).
   - *Error (`attention-needed`):* Invalid repo URL, missing Git credential, unreachable remote, `offlineMode` remote inspect refusal, unmatched GPU device pool, or plugin crash each render an exact actionable sentence with a single recovery control (`Setup › Git & Sync`, `Use internal repo`, `Continue in manual editor`, or `Retry`).

#### Wireframe Sketches (Pre-Mockup Gate 4 Reference)

```text
STEP 1 — Pick Your Path (#/campaigns/new, 1440px Desktop)
┌────────────────────────────────────────────────────────────────────────────┐
│ Campaigns / New campaign   Step 1 of 2 · Choose setup path                 │
├────────────────────────────────────────────────────────────────────────────┤
│                                                                            │
│  How would you like to set up this campaign?                               │
│                                                                            │
│  ┌─────────────────────┐ ┌─────────────────────┐ ┌─────────────────────┐   │
│  │ [Thermy]            │ │ [Layout + Thermy]   │ │ [Sliders]           │   │
│  │ Thermy guided setup │ │ Template + Thermy   │ │ Template · manual   │   │
│  │                     │ │                     │ │                     │   │
│  │ Describe goal, repo,│ │ Pick a starter      │ │ Pick a template,    │   │
│  │ or paper to draft   │ │ template and tailor │ │ start blank, or     │   │
│  │ & verify            │ │ commands, goals &   │ │ paste thermite.yaml │   │
│  │ thermite.yaml.      │ │ runtime with Thermy.│ │ directly.           │   │
│  │                     │ │                     │ │                     │   │
│  │ Start with Thermy → │ │ Choose a template → │ │ Template or blank → │   │
│  └─────────────────────┘ └─────────────────────┘ └─────────────────────┘   │
│                                   │                       │                │
│                   (opens NewCampaignTemplateModal on click —               │
│                    Path 2: "Customize with Thermy" → Step 2B;              │
│                    Path 3: "Configure manually" + "Paste raw YAML" → 2C)   │
└────────────────────────────────────────────────────────────────────────────┘

STEP 2A / 2B — Thermy Guided / Template + Thermy Studio (390px Mobile)
┌─────────────────────────────────┐
│ ≡  [Thermy] Thermite            │
├─────────────────────────────────┤
│ New campaign   [← Paths] [Edit] │
│ [ Chat ]  [ Draft · Verified ]  │
├─────────────────────────────────┤
│ (Active tab occupies full       │
│  remaining dvh with 0px         │
│  horizontal overflow;           │
│  Draft tab shows Summary,       │
│  thermite.yaml, Dry Run &       │
│  sticky Launch campaign CTA)    │
└─────────────────────────────────┘
```

- **Real-app mockup plan (required before Gate 5 sign-off):**
  - Materialize `docs/plan/v1/mockups/new-campaign-v3/{mockup.json,ui.patch,mock.tsx}` via `npm run ui:mockup:patch -- work new-campaign-v3` against real `CampaignsView.tsx` + `NewCampaignTemplateModal.tsx` + `thermy` mock slot in `mock.tsx`.
  - Expose phase tabs & state toggles in `mockup.json`: `1. Paths`, `2. Template Modal`, `3. Guided`, `4. Split`, `5. Manual` × states (`Ready`, `No Key`, `Off`) × surface styles (`Cozy`, `Glass`, `Crisp`) across `1440px` & `390px`, Light & Dark.

### 3.3 Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/api/actions.ts` | Add `campaigns.inspect_repo` `ActionDef` (`CORE_ACTIONS` `89 → 90`) with bounded Zod input/output schemas | `~70` |
| `packages/core/src/plugin/manifest.ts` | Add `"campaign.guided"` to `PLUGIN_UI_SLOTS` (`13 → 14`) | `~5` |
| `packages/control/src/walls/worktree.ts` & `packages/control/src/door/handlers.ts` | Implement pure bare-mirror read-only `inspectRepositoryTreeAndFiles` (`git ls-tree` + `git cat-file -p`, strict path/size/binary/offline guards) + wire `campaigns.inspect_repo` handler | `~220` |
| `packages/ui/src/app/plugin-bridge.ts` & `packages/ui/src/App.tsx` | Add `PluginGuidedCampaignContext` + `GuidedCampaignDraftPatch`, wire route query parsing (`?path=...&template=...`) and `campaign.guided` corner-suppression resolution | `~95` |
| `packages/ui/src/app/NewCampaignTemplateModal.tsx` | Add path-aware `title`, `description`, `actionLabel`, `blankActionLabel`, and optional `Paste raw YAML` footer action to `NewCampaignTemplateModal` while retaining all exported filter helpers | `~45` |
| `packages/ui/src/app/campaign-draft.ts` | Flip manual default `INITIAL_RUNTIME_DRAFT.bootstrap = false` (keeping explicit `runtime.bootstrap: true` support intact for opt-in/CLI/`--no-thermy`) + add `applyGuidedDraftPatch` helper | `~65` |
| `packages/ui/src/app/CampaignsView.tsx` | Implement two-step `NewCampaignWorkbench`: Step 1 3-Path picker launching path-aware `NewCampaignTemplateModal` on Path 2/3 click, Step 2A/2B Split Studio (Left `campaign.guided` slot + Right Live Draft/YAML/Compute/Models/Preflight/Launch + mobile `[Chat \| Draft]` toggle), Step 2C Manual cleanup + bidirectional `Edit manually` ↔ `Ask Thermy` | `~400` |
| `packages/control/src/plugins/thermy/{src/{actions,door-bridge,fxbot-backend,soul}.ts,fxbot-bridge/server.js,skills/{campaign-setup,template-guide}/SKILL.md}` | Add `"campaign_setup"` surface & Soul posture, update `$campaign-setup`/`$template-guide` skills, add `"campaigns.inspect_repo"` to `UNTRUSTED_ACTIONS`, and register `thermite_campaign_draft_update` delivering validated drafts over existing `ui_command` SSE | `~230` |
| `packages/control/src/plugins/thermy/ui/{client.mjs,client.d.mts}` | Register `campaign.guided` slot (zero-token Path 1/2 openers, inline Repo URL + `CampaignGitAuthRow` handoff, `ThermyChatPane`, live SSE `campaign_draft_update` listener pushing patches to Core) | `~310` |
| `packages/control/tests/campaign-inspect-repo.test.ts`, `packages/ui/tests/new-campaign-v3.test.ts` & existing test updates | Security/boundary tests for `campaigns.inspect_repo` (traversal/binary/offline/worker-403), `thermite_campaign_draft_update` validation/framing, two-step Step 1/Step 2A/2B/2C UI contracts, `--no-thermy` degradation, and `PLUGIN_UI_SLOTS` count (`14`) | `~700` |

**Total est. prod LOC:** `~1,595` *(within `<= 1,650` bound)* · **Test LOC:** `~700` *(within `<= 750` bound)*.

- **Schema / migrations:** **`None`** (`0` Core SQL migrations, `0` plugin SQL migrations — unsaved setup drafts stay ephemeral in browser state + standard Thermy session history until Launch!).
- **Not in this phase:**
  - Deleting `packages/control/src/engine/bootstrap.ts`, `BootstrapView.tsx`, or `runs.{confirm,retry}_bootstrap` (retained for CLI, MCP/`autonomous_delegate`, existing `bootstrapping` runs, and `--no-thermy` opt-in).
  - Persisting unlaunched campaign drafts in PostgreSQL across different browsers/devices (local in-tab state + Thermy's durable session transcript are sufficient for v3; multi-device draft sync can be a future follow-up if needed).
  - Adding new curated templates beyond the existing 7 in `examples/registry.json` (tracked separately).
  - Interactive live terminal/container dry-run execution inside the setup chat (preflight uses existing `campaigns.dry_run` + `campaigns.inspect_repo` only — zero arbitrary code execution before Launch).
- **Cut order if LOC bound is pressured:**
  1. Drop `"Paste raw YAML"` quick shortcut in the Path 3 modal footer first (users still have 1-click `"Raw YAML"` inside Step 2C).
  2. Drop bidirectional `"Ask Thermy"` jump from Step 2C → Step 2B second (keep Step 2A/2B → Step 2C `"Edit manually"`, which is the high-value escape hatch).
  3. Keep: 3-path Step 1, on-demand path-aware `NewCampaignTemplateModal`, `campaigns.inspect_repo`, Split Studio with `thermite_campaign_draft_update` live preview, honest `runtime.bootstrap: false` Manual default, and `--no-thermy` clean fallback.

---

## 4. Checklist (Gate 6)

**M0. Gate 4 Real-App Interactive Mockup (before Gate 5 sign-off)**
- [x] Author commit-pinned real-app patch mockup in `docs/plan/v1/mockups/new-campaign-v3/{mockup.json,ui.patch,mock.tsx}` via `npm run ui:mockup:patch -- work|capture|check`.
- [x] Preview via `npm run ui:mockup` in real Chromium at `1440px` & `390px`, Light & Dark, Cozy & Glass across all 3 paths + `No Provider` + `--no-thermy` states (`0` console errors, `0px` horizontal overflow).

**M1. Core logic, API & security contracts**
- [x] `campaigns.inspect_repo` passes unit, Door parity (REST, policy-filtered MCP, `ThermiteClient`, CLI), and security tests: rejects `run_worker`/`run_advisor` (`403`), rejects `..`/absolute paths/NUL/embedded creds/SSRF, enforces `maxFiles`/`maxBytesPerFile`/`32 KiB` caps, skips binaries safely, honors `offlineMode`, executes zero git hooks (bare mirror `ls-tree` + `cat-file -p` only), and emits `thermite_audit`.
- [x] `PLUGIN_UI_SLOTS` (`14`) and `thermite_campaign_draft_update` tests prove: setup-only tool exposure (`0` tokens outside `campaign_setup`), strict `parseCampaignYaml` rejection & self-correction loop before emitting SSE updates, `0` DB mutation on draft updates, untrusted-data framing on `campaigns.inspect_repo` output, and zero `agent:thermy` self-approval regressions.

**M2. UI, integration, browser check & docs**
- [x] Two-step `#/campaigns/new` UI tests prove: Step 1 3-path flow opening path-aware `NewCampaignTemplateModal` on Path 2/3 click, Step 2A/2B Split Studio live draft patching + zero-loss `Edit manually` handoff, Step 2C honest `Launch campaign` (`runtime.bootstrap: false`), `Clone as new run` & `?advanced=1` bypass, `0` `"thermy"` identifiers in `packages/ui/src/`, and clean `--no-thermy` + `PluginErrorBoundary` degradation.
- [x] Real Playwright Chromium verification against `scripts/dev-portal.mjs` at `1440×900` and `390×844` in Light & Dark (Cozy & Glass): Step 1 all 3 paths, Path 2 template selection → live draft update → `Edit manually` → `Launch campaign`, `Ctrl+J`/`⌘J` corner suppression on Step 2A/2B, `0` console errors, `0` failed HTTP requests, `0px` horizontal overflow.
- [x] Full local verification passes: `npm run check -- --all`, `node scripts/generate-api-docs.mjs --check`, `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Docs updated in the same commit: regenerate `docs/reference/api-mcp-cli.md` (`90` `CORE_ACTIONS`), update `AGENTS.md`, `docs/plan/v1/design-plan.md`, `docs/plan/v1/process.md` (`13 → 14` plugin slots), and `docs/plan/v1/requirements.md` (`REQ-150`–`REQ-153`).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Click `+ New campaign` from Home, sidebar `+`, and Campaigns list — verify Step 1 presents the 3 options calmly with zero auto-popup modal.
- [ ] Run Path 1 (*Thermy Guided*) with a real Git repo URL: watch Thermy inspect the repo, propose a verified draft on the right pane, adjust one metric/goal conversationally, click **Edit manually** to inspect, and launch cleanly.
- [ ] Run Path 2 (*Template + Thermy*) with a starter template (e.g. `FP8 CUDA GEMM` or `Matrix Multiply`), confirm Thermy adapts it without creating a `bootstrapping` run, and launch directly.
- [ ] Run Path 3 (*Full Manual*) with a starter template and confirm the submit button says **Launch campaign** (not `"Build setup with Teacher"`) and launches directly into the run.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Template picker presentation on Path 2 & Path 3 click — LOCKED (Owner feedback, 2026-12-24):**  
   *Decision:* **Open the familiar `<NewCampaignTemplateModal />` dialog directly when clicking Path 2 or Path 3** (no inline gallery box expanding below the 3 cards), with **`Start blank` (`Hill-Climb`, `Goal`, `Research`) kept at the top above `Starter templates`** just like the existing modal.
2. **Path 2 (*Template + Thermy*) opening message — LOCKED (Owner feedback, 2026-12-24):**  
   *Decision:* **Predefined deterministic zero-token template briefing** on open — describes what the template is, what it's used for, how it's currently set up (from its YAML), and asks what the user would like to do next, with `$0` LLM spend until the user replies.
3. **Manual ("Go it alone") `Ask Thermy` button & Main Chat trigger — LOCKED (Owner feedback, 2026-12-24):**  
   *Decision:* On Step 2C (Full Manual), clicking **`Ask Thermy`** opens the **floating hover overlay (`shell.corner`)** over the manual form instead of navigating away to Build with Thermy. Separately, from **Main Thermy Chat** (`#/plugins/thermy` / Home / Corner), Thermy can trigger **Build with Thermy** directly via `thermite_open_campaign_setup` (`ui_command`) into `#/campaigns/new?path=thermy&prompt=...`.
4. **Fate of legacy Teacher Bootstrap (`engine/bootstrap.ts`, `BootstrapView.tsx`, `runs.{confirm,retry}_bootstrap`)?**  
   *Recommended default:* **Retire automatic Teacher bootstrap from the New Campaign UI (`runtime.bootstrap: false` default in Path 3), while keeping the backend engine & `BootstrapView.tsx` intact** for CLI/MCP callers, any existing `bootstrapping` runs, and explicit opt-in inside `Advanced` when `--no-thermy` is set.
5. **Can Thermy launch the campaign directly via chat (`campaigns.create` + `runs.start` behind `plugins/permissions` `ask`), or should Launch in Step 2A/2B ONLY happen via the right-pane `Launch campaign` button?**  
   *Recommended default:* **Primary path is the right-pane `Launch campaign` button** (explicit human review of YAML + compute + preflight, zero extra approval modal); Thermy's `campaign_setup` prompt instructs it to update the live draft via `thermite_campaign_draft_update` and invite the user to review & click Launch rather than calling `campaigns_create` / `runs_start` unprompted (while still allowing explicit `"go ahead and launch it"` in chat gated by `plugins/permissions`).
6. **Ready to build the Gate 4 commit-pinned interactive real-app mockup (`docs/plan/v1/mockups/new-campaign-v3/`) once these 5 calls are confirmed?**  
   *Recommended default:* **Yes** — materialize `docs/plan/v1/mockups/new-campaign-v3/` via `npm run ui:mockup:patch` so you can click through Step 1 + Step 2A/2B/2C live on `:5175` at `1440px` & `390px` (Light/Dark, Cozy/Glass) before locking Gate 5 sign-off.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-24` · Decisions locked: `Q1–Q6 locked above (3-path Step 1 + on-demand NewCampaignTemplateModal with Start blank at top, predefined zero-token Path 2 template briefing, Step 2C Ask Thermy floating corner hover + Main Chat open_campaign_setup handoff, runtime.bootstrap=false manual default, explicit Launch CTA)`.

---

## What the build changed

*Archived to `docs/plan/v1/phases/_completed/new-campaign-v3.md` and `docs/plan/v1/mockups/_completed/new-campaign-v3/` on `2026-12-24`.*
- **Plan vs. built deltas:**
  - **Domain-agnostic route query parameters:** Used `?path=guided`, `?path=template-guided`, `?path=manual` (plus `&template=<id>&prompt=<enc>&repo=<enc>` / `&repoUrl=<enc>`, `?modal=template-guided|manual`, `?raw=1`, `?advanced=1`) in `App.tsx` and `CampaignsView.tsx` instead of `?path=thermy` so Core UI preserves `0` `/thermy/i` matches (`thermy-nav-seam.test.ts` & `thermy-ui-seams.test.ts`); `thermite_open_campaign_setup` normalizes `"thermy"`/`"template-thermy"` → `"guided"`/`"template-guided"` inside the `thermy` plugin.
  - **Owner-locked UX refinements incorporated directly:** Path 2 & Path 3 open the path-aware `<NewCampaignTemplateModal />` dialog on demand with **`Start blank` kept above `Starter templates`**; Step 2B renders a **deterministic zero-token predefined template briefing** (strict column-0 YAML parsing so indented goal `run:` lines are never misread, with matching blank-mode briefings and zero debug badges); Step 2C's `Ask Thermy` opens the floating `shell.corner` hover overlay over Manual without navigating away; Main Thermy Chat (`#/plugins/thermy`) exposes both `thermite_open_campaign_setup` (`ui_command` `campaign_setup.open`) and a `Build campaign` shortcut.
  - **Hardening & verification fixes:** `campaigns.inspect_repo` uses `git ls-tree -r -l -z <sha>` + bounded streaming `git cat-file -p` (`spawn`, 30s timeout, ancestor/cycle symlink-escape rejection, LAN IPv4/IPv6 `offlineMode` guard, per-`mirrorKey` sync serialization); `CampaignsView.tsx` unified template cache keys (`buildTemplateLoadKey`) + `hydratedCloneRef` to guarantee zero-loss `Edit manually` handoff and template+prompt hydration without races; mobile Step 2B uses compact `Chat | Draft` segmented labels + `Template…` header button; `npm run registries:generate` synced `plugins/registry.json` and `docs/_site/public/plugins/registry.json` for `thermy`'s `campaign.guided` slot.
- **Actual LOC vs. bound:**
  - **Prod LOC:** `+4,240 / -409` (`+3,831` net) vs. initial `<= 1,650` estimate — Core API/Control (`manifest.ts`, `actions.ts`, `worktree.ts`, `handlers.ts`): `+763 / -31` (net `+732` vs. `320` est., driven by bounded streaming blob reader, full symlink ancestor/cycle/escape resolution, LAN `offlineMode` IPv4/IPv6 guards, and per-mirror sync mutex); Core UI (`App.tsx`, `CampaignsView.tsx`, `NewCampaignTemplateModal.tsx`, `campaign-draft.ts`, `plugin-bridge.ts`): `+1,762 / -331` (net `+1,431` vs. `780` est., driven by Step 1 3-path cards, Step 2A/2B Split Studio + Live Draft/Compute/Models/Preflight + responsive switcher, and path-aware modal refactor); Bundled `thermy` plugin (`plugin.json`, `src/*`, `fxbot-bridge/server.js`, `skills/*`, `ui/{client.mjs,client.d.mts}`): `+1,715 / -47` (net `+1,668` vs. `550` est., driven by `thermite_campaign_draft_update` + `thermite_open_campaign_setup` bridge tools, full deterministic template/blank briefings, hydration-race guards, and inline repo/credential UI).
  - **Test LOC:** `+2,655 / -30` (`+2,625` net) vs. initial `<= 750` estimate — new suites `packages/control/tests/campaign-inspect-repo.test.ts` (`+632`), `packages/control/tests/thermy-campaign-setup.test.ts` (`+1,346`), `packages/ui/tests/new-campaign-v3.test.ts` (`+630`), plus count/parity updates across `21` existing test files (`+47 / -30`).
- **Not tested / follow-ups:**
  - Real internet HTTPS/SSH GitHub/GitLab clone latency and cache-hit benchmarks for `campaigns.inspect_repo` on large (`> 5,000`-file) repositories (tested locally with bare mirrors, loopback HTTP Basic-Auth probe server, hooks/smudge traps, symlinks, binaries, truncation, and `offlineMode`).
  - Live LLM end-to-end Path 1 / Path 2 multi-turn authoring & launch sessions remain operator-verifiable on live provider credentials; archived to `docs/plan/v1/phases/_completed/new-campaign-v3.md` and `docs/plan/v1/mockups/_completed/new-campaign-v3/` on `2026-12-24`.
