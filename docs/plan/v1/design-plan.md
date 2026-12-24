# Thermite v1 — UI/UX Design Plan & Magnesium Direction

**Status:** Gate 5 baseline approved by owner (2026-11-28) to start `v1` implementation, paired with the interactive prototype at [`mockups/_completed/v1-baseline-7-screens.html`](mockups/_completed/v1-baseline-7-screens.html) and the component sync audit at [`goal-0/design-system-sync.md`](goal-0/design-system-sync.md). Screen 7 (Observability Explorer) is approved as a starting point and flagged for iterative revisions once live run data flows.  
**Package:** `@iammrduncan/magnesium` (`packages/design-system/`, shared with `fxbot`).

---

## 1. Honest Postmortem: Why Claude's v0.3.0 UI Fell Short

Claude's v0.3.0 refresh got three things right initially—keeping the **restrained flame accent** (while its warm-paper/warm-stone surfaces were explicitly retired on 2026-11-28 in favor of clean white & black `fxbot.sh` OKLCH neutrals), keeping the **Knowledge folder/file tree**, and adding **icons to sidebar items**. Everything around those choices went wrong because process rules replaced visual and interaction craft.

### Concrete Failures Observed in v0.3.0 (`web/src/`, `packages/design-system/`, and Canvas Boards)

1. **Governance-driven "cookie-cutter" layouts:** Every screen was forced through one rigid `<Screen>` wrapper (`max-w-[960px]`, single column, `gap-10` vertical stack) policed by numeric board budgets (`Height / Words / Blocks / Buttons`) and automated tests (`tests/web/design-system.test.ts` regex-banning `className=` and `style=` in `web/src/`). The result was mechanical: a 22px summary sentence, a row of four equal `<Stat>` tiles (`web/src/screens/home.tsx:34-45`), and identical bordered boxes stacked down the page regardless of what decision the operator actually came to make.
2. **Sterile, rigid execution and broken flow ("fung shui"):** Across four review rounds, boards swung between two bad extremes—first burying pages in checkboxes, multi-step confirmation dialogs, and 15–45 field forms ("needs a 1,000-page manual"), then stripping them so hard that screens turned stark black-and-white with zero hierarchy or character ("too plain, no harmony or flow").
3. **Tab-hopping hid the real work:** Banning side panels outside Explore/Knowledge while splitting a run across 5 tabs (`Summary`, `Explore`, `Usage`, `Results`, `Setup`) plus separate `Watch`, `Steer`, and `Attempt` pages meant an operator could never see **the speedup curve, the candidate diff, and live worker tool calls at the same time**. Diagnosing a stalled lane or inspecting a borderline promotion required bouncing across 3–4 routes and losing scroll state each time.
4. **Non-tactile, rigid primitives:** `Split` (`packages/design-system/src/parts/tree.tsx:92-115`) was a static `flex-wrap` container with zero drag resizing; `NeedRows` (`web/src/parts/rows.tsx:22-54`) forced page navigation before showing evidence or letting you resolve a hold; `field.tsx` re-implemented raw `<input>`/`<select>` instead of wrapping stock primitives; and 8 shared parts hardcoded `text-flame`, `bg-flame-tint`, `Mark`, and `Thermy`, blocking reuse by `fxbot`.
5. **High-friction onboarding and campaign setup:** `web/` landed without onboarding, provider catalogue setup, or campaign creation. v0.2's real entry path stayed a multi-area obstacle course (add provider → configure rig → clone source → tar kit → 6-step form that reset blank on error), and `design-system.test.ts` locked every tiny layout tweak behind a mandatory gallery-example and symlink ceremony (`link.mjs`).

**v1 Lesson:** Clarity comes from **spatial hierarchy, direct manipulation, and progressive disclosure**—never from regex-policing `className` or forcing every screen into the same one-column template.

---

## 2. Elevated Magnesium (`@iammrduncan/magnesium`) Design Direction

Thermite v1 pairs **Magnesium's 3-style surface materiality engine** (`Crisp` tight hairline baseline, **`Cozy` default** airy alabaster / charcoal-slate tonal elevation with pure elevated cards and softer corners, and opt-in **`Glass`** neutral frosted panes over an atmospheric canvas) with **Warm Orange default accents** (`#b83c0a` light / `#f0712a` + `#fb923c` dark), **Blue Flame Thermy** powered by `@iammrduncan/magnesium/avatars`, orthogonal CSS-only theme plugins (`theme-cobalt`, `theme-dracula`, `theme-slate`, `theme-high-contrast`), global floating-pill scrollbars, and the **calm, tactile, container-responsive engineering ergonomics** of `fxbot`.

### Token, Materiality & Theme Architecture (Light + Dark × Crisp / Cozy / Glass)

- **Two-layer CSS + 3-style surface engine:** `@iammrduncan/magnesium/theme/base.css` owns Tailwind 4, semantic state tokens (`--good`, `--working`, `--needs`, `--wrong`, `--idle` + tints/edges), global floating-pill scrollbars (`--scrollbar-thumb*`, transparent track, zero OS arrow buttons, `.no-scrollbar overflow-y-hidden` on horizontal tab bars), structural rules (`.gutter`, `[data-beside]` print, `.plugin-icon`, `.blob-body`), and the three built-in surface styles driven by `data-ui-style="crisp" | "cozy" | "glass"` (`settings.theme.surface`, defaulting to `"cozy"`, pre-paint hydrated across `/` and `/docs`):
  - **`Crisp` (tight hairline baseline):** Flat white & obsidian OKLCH neutrals (`oklch(1 0 0)` light, `oklch(0.145 0 0)` dark), tight `4px / 6px / 8px` corners (`presets/thermite.css`), `1px` hairlines, zero card elevation shadows, and `--surface-blur: 0px`.
  - **`Cozy` (Thermite default):** Airy alabaster Light canvas (`oklch(0.962 0.004 250)`) and lifted charcoal-slate Dark canvas (`oklch(0.228 0.011 255)`) with pure elevated cards (`--cozy-card`), recessed sidebar (`--cozy-sidebar`), `--cozy-surface-header` bands, diffused `--elev-card` shadows, softer tactile corners (`6px / 10px / 14px / 16px`), and strictly zero `backdrop-filter` blur (`--surface-blur: 0px`).
  - **`Glass` (opt-in neutral frosted panes):** Neutral crystal Light (`rgb(255 255 255 / 0.64–0.80)`) and neutral smoked-graphite Dark (`rgb(24–40 … / 0.62–0.76)`) floating panes with specular top rims over theme-overridable `--glass-canvas-bg` (zero baked-in blue cast). Applies `-webkit-backdrop-filter` **before** standard `backdrop-filter` (LightningCSS guardrail enforced by `npm run check:design`) strictly on top-level shell/bar/card/pane/popover slots — **never per-row inside scrolling tables or log streams** — with automatic opaque fallbacks under `@media (prefers-reduced-transparency: reduce)` and `@supports not (backdrop-filter: blur(1px))`.
- **Warm Orange default + Blue Flame Thermy & orthogonal CSS-only theme plugins:** Thin presets (`presets/thermite.css` synced verbatim with `packages/ui/src/portal/theme.css`; `presets/fxbot.css`) set brand neutrals, Warm Orange accents (`#b83c0a` light, `#f0712a` primary / `#fb923c` accent dark, cleanly separated from blue `--working`), and control scale (`--font-weight-medium: 600`, `36px`/`h-9` hit targets on Thermite; `500` and `32px`/`h-8` on `fxbot`). Optional CSS-only theme plugins compose orthogonally across Crisp, Cozy, and Glass via pure `--cozy-*`, `--glass-*`, and `--scrollbar-*` custom properties (zero JS, zero relaxations to `theme-css.ts`): **`plugins/theme-cobalt`** (Cool Blue Flame oxy-cobalt `#0c5db9`/`#38b2f6` with separated indigo `--working` `#4f46e5`/`#818cf8`), **`plugins/theme-dracula`**, **`plugins/theme-slate`**, and **`plugins/theme-high-contrast`** (explicit WCAG AAA opaque lock setting `--glass-blur: 0px` and opaque surfaces even when `Glass` is selected).
- **Shared `@iammrduncan/magnesium/avatars` & Blue Flame Thermy:** Ported from `iammrduncan/fxbot` into `packages/design-system/src/avatars/`, providing pure-SVG `<Blob />`, `drawBlob`, `<LookEditor />`, and `<LookDialog />` across `34` smooth SDF outlines (including `flame` and `flame_sleek`, `hatless: true`) × `12` OKLCH soft-color ramps (including `cobalt`), optical small-size redraw (`<= 28px`), pointer-following gaze, natural blinking, and click-to-poke squish (`prefers-reduced-motion` respected). Thermite defaults to **Blue Flame Thermy** (`shape: "flame"`, `color: "blue"`, `mood: "bright"`, `40px` live sidebar `<Mark />`, `128px` Login `<Thermy />`), customizable in **Setup › Appearance** and persisted in `settings.theme.avatar`.
- **Semantic color carries real state only:** Green = promoted/healthy, Blue/Indigo = active/measuring, Amber = needs human decision / hold, Red = broken/invalid/destructive, Neutral grey = idle/archived. Every status readout pairs color with a crisp label (and a solid non-pulsing `6px` circular dot only when marking real state).

### Magnesium Token Contract (`presets/thermite.css` + Materiality Tokens)

| Role | CSS Token | Light Value | Dark Value | Usage Boundary |
| --- | --- | --- | --- | --- |
| **Canvas (`Crisp` / `Cozy` / `Glass`)** | `--background` / `--canvas-bg` | `oklch(1 0 0)` (`Cozy`: `oklch(0.962 0.004 250)`) | `oklch(0.145 0 0)` (`Cozy`: `oklch(0.228 0.011 255)`) | Primary workspace canvas (`--glass-canvas-bg` atmospheric mist under opt-in `Glass`) |
| **Sidebar / Panel / Header** | `--sidebar` / `--card` / `--surface-header` | `oklch(0.972 0 0)` / `oklch(1 0 0)` / `oklch(0.96 0 0)` | `oklch(0.175 0 0)` / `oklch(0.205 0 0)` / `oklch(0.245 0 0)` | Left rail, cards, and column/section header bands (`--cozy-*` & `--glass-*` composable overrides) |
| **Surface / Hover** | `--muted` / `--secondary` / `--accent` | `oklch(0.948 0 0)` | `oklch(0.28 0 0)` | Hover rows, active neutral segments, subtle callouts |
| **Hairline / Control** | `--border` / `--input` | `oklch(0.885 0 0)` / `oklch(0.835 0 0)` | `oklch(1 0 0 / 14%)` / `oklch(1 0 0 / 20%)` | 1px flat structural borders (`--surface-edge` specular rim in `Glass`) |
| **Corner Geometry** | `--radius` / `--r-sm`..`--r-4xl` | `Crisp`: `4px / 6px / 8px`; `Cozy`: `6px / 10px / 14px / 16px` | Same | Token-driven radii across surface styles (never pastel `999px` badge soup or `0px` brutalism) |
| **Scrollbars** | `--scrollbar-thumb` / `*-hover` / `*-active` | `rgb(15 23 42 / 0.16..0.44)` | `rgb(255 255 255 / 0.18..0.48)` | Global transparent-track floating pill thumbs (zero OS arrows; `.no-scrollbar` on tab bars) |
| **Ink Hierarchy** | `--foreground` / `--soft` / `--muted-foreground` | `oklch(0.145 0 0)` / `oklch(0.36 0 0)` / `oklch(0.5 0 0)` | `oklch(0.985 0 0)` / `oklch(0.83 0 0)` / `oklch(0.73 0 0)` | Names/numbers, secondary prose, timestamps/labels |
| **Warm Orange Accent (Default)** | `--primary` / `--brand-accent` / `--brand-accent-tint` | `#b83c0a` / `#b83c0a` / `#fff1e2` | `#f0712a` / `#fb923c` / `#351d0e` | Primary CTA, active nav/tab, links only (`plugins/theme-cobalt` swaps to `#0c5db9` / `#38b2f6` + indigo `--working`) |
| **Semantic Good** | `--good` / `--good-tint` | `#147538` / `#e8f7ee` | `#4ade80` / `#132e1d` | Promoted champions, passing checks, ready devices |
| **Semantic Working** | `--working` / `--working-tint` | `#1d4ed8` / `#e8effe` | `#60a5fa` / `#172744` | Active trials, judge measuring, running lanes (`#4f46e5`/`#818cf8` in `theme-cobalt`) |
| **Semantic Needs** | `--needs` / `--needs-card` / `--needs-edge` | `#a64b08` / `#fff8eb` / `#e5c37e` | `#fbbf24` / `#2c200e` / `#6b5220` | Non-blocking operator holds & warnings |
| **Semantic Wrong** | `--wrong` / `--wrong-tint` | `#b91c1c` / `#fdecec` | `#f87171` / `#381919` | Crashes, invalid builds, destructive confirmations |

### Tactile Patterns Adopted from `fxbot` (`v0.12.0`)

| Pattern | Magnesium Export | Why It Elevates Thermite v1 |
| --- | --- | --- |
| **Resizable split panes** | `ResizeGutter`, `SidebarGutter`, `PaneGutter` | Smooth pointer-captured pane resizing with snap-to-default, double-click reset, WAI-ARIA keyboard arrows, drag-to-close, and `localStorage` width memory. |
| **Slide-over / beside inspectors (`@container`)** | `BesideHost`, `BesidePanel` (`?beside=`) | Main column defines `@container` so inner grids (`G_GOAL`, `AttemptsGridCard`, `RunJournalTab`, Explorer stream) respond to actual pane width rather than viewport width; Inspector defaults open at `>= 1280px` and overlays cleanly as a sheet below `1080px` / on `390px` phones. |
| **Expressive SVG avatars** | `./avatars` (`Blob`, `drawBlob`, `LookEditor`, `LookDialog`) | Pure-SVG pointer-following character engine (`34` SDF shapes incl. `flame`/`flame_sleek` × `12` OKLCH colors) shared by Thermite (Blue Flame Thermy) and `fxbot` with zero raster assets or medallions. |
| **Responsive dialogs & settings** | `ResponsiveDialog`, `SettingsShell` | Dialogs on desktop become clean full-height sheets on `390px` phones; Setup uses a `w-48` left rail on desktop and a horizontally scrolling pill strip on mobile. |
| **Catalogue provider setup** | `./providers` (`ProviderCatalog`, `ModelCombobox`, lazy `./provider-logos`) | Categorized Sign-in / API Key / **Local & LAN HTTP** (Ollama, vLLM, llama.cpp) tiles with live test-before-save and searchable model metadata (context window, tools, vision). |
| **Live agent traces & steering** | `./parts` (`ThreadViewport`, `SteeringComposer`) + `./chat` (`TraceSteps`, `Markdown`, `MessageScroller`) | Viewport-locked `Live trace` (`Agent \| Events` toggle): single-lane CLI agent stream with streaming Markdown, compact 1-line `ToolCall` rows with durations, folded reasoning, chronological coalesced Events view, and a bottom-docked steering composer (`session.steer()` + opt-in `Keep as active rule`) with `M.KpiStrip` hidden and `Diff`-only Inspector deduplication on `Live trace`. |
| **Typography & data density** | `Geist` + `Geist Mono`, `tabular-nums` | Aligned numeric columns for speedups, latencies, VRAM, and token counts; 36px dense rows for attempt/log tables; 16px mobile input floor preventing iOS Safari auto-zoom. |
| **Two-tier consumption** | `./parts` + `./primitives` | Screens compose Magnesium parts and stock `radix-nova` primitives using standard Tailwind layout utilities (`flex`, `grid`, `gap-*`). No regex `className` bans; boundaries guarded by workspace `exports` + `tsc` + one ~25-LOC token-parity check. |

---

## 3. Information Architecture, Screen Budget & Plugin Slot Rules

### Five Top-Level Navigation Areas

Honoring the owner's standing layout order—static operational views at top, ever-expanding campaigns below, setup at the foot—and **deleting the `rig` concept completely**:

1. **Home** *(with live `Needs You` count badge)* — Command center: auto-clearing Readiness Strip (only when incomplete), non-blocking `Needs You` queue with inline Resolve + `BesidePanel` inspection (other lanes never freeze), Active Runs with inline sparklines and concise `{workers, judge}` status, and recent promotions.
2. **Compute** — Shared `machine › device` pool (Linux CUDA, macOS Apple Silicon MLX native via `launchd`, local CPU) with a clean Machine List (`#/compute`, at most a 1-line `compute.machine.summary` per plugin) routing to a dedicated **Machine Detail** page (`#/compute/:machineId`, hosting full wall self-test proofs, device allocations, OCI image cache, per-machine `artifactStorage` mode, and the `compute.machine.detail` plugin slot), plus a 1-command **`+ Add Machine`** (`thermite join`) modal with preflight-before-token-burn.
3. **Knowledge** — Hierarchical Collection → Run → Slot → Item tree (supporting both `campaign` and `shared` collections) beside instant PG 18 FTS + `pg_trgm` search (`< 20 ms`, `< 1 ms` empty-scope, compaction transcripts excluded by default) and a 1-click `knowledge-semantic` (`pgvector`) hybrid toggle.
4. **Campaigns** *(with `+` shortcut beside label)* — Flat campaign list (no nested campaign folders; optional group tag filter) showing live status dot, mode, and latest gain. Clicking a campaign opens its active **Run Workspace** directly; `+` opens the 1-page **New Campaign** sticky wizard with live `thermite.yaml` preview and `Dry Run` preflight.
5. **Setup** *(pinned to sidebar footer above Owner account)* — `SettingsShell` housing **Providers** (catalogue + LAN HTTP + live test), **Git** (mirror & forge credentials), **Delegation & Policy** (`PolicyGrant` profiles including 100% `autonomous_delegate` vs. structurally walled `run_worker`), **Plugins** (enable/disable & slot map), and **System** (health, backups, atomic UI updates).

### Anti-Clutter Screen Budget (Craft Rules, Not Regex Police)

- **Name the screen's decision first:** Build hierarchy around the single primary job (e.g., on Home: resolve holds and scan active runs—*not* four decorative stat tiles).
- **One home per fact:** A run's metrics live on the Run Workspace; a machine's health lives on Compute; Setup holds credentials and policies. Cross-references stay one line plus a link.
- **Charts always answer a question:** Every chart carries an explicit metric/direction title (`"Best prefill throughput vs. baseline (tok/s, higher is better)"`), real baseline reference, and interactive inspection—never decorative sparklines.
- **Simple first, then advanced:** Campaign creation exposes the 6–7 fields people actually vary (`mode`, `repo`, `build/run/check`, `score`, `device`, `git.onChampion`) alongside a live 10-line `thermite.yaml`; host-proportional defaults live in one collapsed `Advanced` disclosure stated in plain words.
- **390px mobile parity:** Sidebar collapses into a slide-over drawer; `BesidePanel` becomes a full-height sheet; `SettingsShell` becomes a horizontal pill rail; tables show deciding columns first with zero horizontal page overflow.

### Responsive Breakpoint Contract (`1440px` / `820px` / `390px`)

| Surface | Desktop (`>= 1100px`, tested at `1440px`) | Tablet (`768px–1099px`, tested at `820px`) | Mobile (`< 768px`, tested at `390px`) |
| --- | --- | --- | --- |
| **Navigation Sidebar** | Persistent `236px` neutral rail (`#fafafa` light / `#171717` dark, `SidebarGutter` resizable) | Collapsible slide-over drawer toggled from top bar | Slide-over sheet under `52px` safe-area top bar |
| **Run Workspace (Dir A)** | Main `@container` canvas + draggable `ResizeGutter` + `BesidePanel` (`390–410px`, defaults open at `>= 1280px`, overlays `< 1080px`) | Main `@container` canvas (`G_GOAL` / `AttemptsGridCard` stack cleanly below `680px` pane width) + toggleable `BesidePanel` overlay sheet | Main canvas; inspector opens as full-height `Sheet` |
| **Run Workspace (Dir B)** | Centered `880px` command stream + slide-over detail drawer | Full-width stream + slide-over detail drawer | Full-width stream; drawer becomes full-height `Sheet` |
| **New Campaign** | Step 1: 3-column Path Picker (`lg:grid-cols-3`, on-demand `NewCampaignTemplateModal`); Step 2A/2B: 58/42 Split Studio (`campaign.guided` left + Live Draft/YAML/Preflight right); Step 2C: 2-column sticky split at `xl:` (`>= 1280px`) | Step 1 stacks cleanly; Step 2A/2B switches via `[Chat \| Draft]` segmented bar; Step 2C single column (form above live YAML + Dry Run) | Single column / `[Chat \| Draft]` toggle; 16px input font prevents iOS zoom |
| **Knowledge & Setup** | 2-column tree/rail (`lg:` KB tree dock, `196px` Settings rail with `lg:border-r`) beside active pane | Collapsible KB tree sheet drawer (`< lg`) / compact rail | Horizontal scrollable pill strip (`SettingsShell`) / stacked tree |
| **Observability Explorer** | 3-pane workbench (`224px` facet rail auto-collapsing `< 1440px` when Inspector opens + `@container` stream/SQL + `ResizeGutter` + `BesidePanel`) | Facets collapse to slide-over filter drawer; `BesidePanel` opens as full-width sheet | Filter drawer + full-height `BesidePanel` sheet; 2-col KPI ribbon; secondary row tags hidden (`0px` overflow) |

### Bounded Plugin UI Slot Contract

Core renders zero chrome for uninstalled plugins (`0` DOM nodes, `0 KB` client bundle). Installed plugins share the host's single `React` + `@iammrduncan/magnesium` runtime bridge and mount **only** into fourteen explicit domain-agnostic slots so extensions never shove clutter into arbitrary screens:

| Slot ID | Location | Cap / Layout Rule | Reference Plugins |
| --- | --- | --- | --- |
| `home.main` | Home main canvas (`#/home`) | 1-of-1 exclusive override inside `PluginErrorBoundary`, falling back verbatim to built-in `HomeView` (`renderDefault()`) when absent, disabled (`--no-thermy`), or errored | `thermy` (Morning Desk Home) |
| `nav.item` | Main sidebar above Campaigns | At most 1 `NavLine` per optional plugin (bundled core `thermy` registers `Inbox` and `Thermy`), icon + label only (supports `layout?: "screen" \| "workbench"`, `navSection`, and dynamic `showInNav`/`visible` toggling without unloading the plugin) | `thermy` (`Inbox`, `Thermy`), `sql-explorer`, `machinelearning-models` (`Models`, hideable via `showNavItem`) |
| `shell.corner` | Bottom-right floating launcher (`⌘J` / `Ctrl+J`) | Single compact button opening contextual popover; auto-suppressed on routes whose slot/tab declares `suppressesCorner: true` | `thermy` (copilot over current page) |
| `run.header.action` | Run header right cluster (left of primary CTA) | Compact switch or single plain action button | `live-publish` (`Live` toggle), `distill-jsonl` (`Export JSONL`) |
| `run.inspector.tab` | Run `BesidePanel` tab bar | One tab inside existing inspector; never adds a second side panel | `sql-explorer` (scoped SQL), `distill-jsonl` (trajectory preview) |
| `run.summary.main` | Run Workspace › `Summary` main area | 1-of-1 exclusive per `campaignMode`, replacing `<M.StepChart>` inside shared `PluginErrorBoundary`; never stacks or adds a second side panel | Built-in `hill_climb` / `goal` / `research` (`order: 1000`), external `CampaignPlugin` overrides (`order: 100`) |
| `runtime.artifacts` | Campaign creation (`M.Fold` collapsed by default), Bootstrap Confirm (`Proposed runtime`), and Run Config Sheet (Tier 3 Section 2) | Domain-agnostic artifact mount editor bound to `runtime.mounts[]`; `0` DOM nodes when no artifact plugin is enabled | `machinelearning-models`, future `artifact-s3` / `artifact-gcs` / `artifact-oci` / `artifact-wasm` |
| `knowledge.toolbar` | Knowledge search bar trailing edge | Compact toggle or filter chip | `knowledge-semantic` (`Semantic HNSW` toggle), `knowledge-ingest-pdf` |
| `setup.section` | `SettingsShell` navigation rail | One tab + dedicated pane inside Setup | `thermy`, `p2p-webrtc`, `net-wireguard`, `web-pairing` (QR + 6-digit SAS), `live-publish`, `distill-jsonl`, `machinelearning-models`, `skills-mcp` |
| `compute.add_machine` | `Compute › Add machine` dialog | Enrollment transport option inside existing dialog; never adds a separate machine screen | `p2p-webrtc`, `net-wireguard` |
| `compute.machine.summary` | `Compute` Machine List (`#/compute`) cards | Compact 1-line summary readout per active plugin (zero multi-row tables on list cards) | `machinelearning-models`, future `artifact-s3` / `artifact-oci` |
| `compute.machine.detail` | `Compute` Machine Detail (`#/compute/:machineId`) | Full per-machine plugin inventory table, scan status, and verify/prune/rescan controls inside the dedicated detail page | `machinelearning-models`, future `artifact-s3` / `artifact-oci` / `device-*` |
| `campaign.advanced.section` | New Campaign `Advanced` fold (all 3 modes: Hill-Climb, Goal, Research) & Run Config Sheet `Advanced` fold | Domain-agnostic per-campaign plugin extension overrides bound to Tier 2 `CampaignManifest.extensions`; `0` DOM nodes when no plugin registers on this slot | `skills-mcp`, future agent-extension plugins |
| `campaign.guided` | New Campaign Step 2A/2B left-hand guided setup pane (`#/campaigns/new?path=guided` & `?path=template-guided`) | Domain-agnostic conversational setup pane inside `PluginErrorBoundary` paired with Core's right-hand Live Draft / YAML / Preflight / Launch pane; declares `suppressesCorner: true`, `label`, `iconNode`, `ready`, and `statusNote`; collapses cleanly to Template/Manual flow when empty (`0` DOM nodes) | `thermy` (Guided Campaign Studio) |

### Seven-Screen Interaction Grammar (`mockups/_completed/v1-baseline-7-screens.html`)

Every screen in the v1 prototype has one named operator decision, zero dead controls, and clear progressive disclosure from glance to evidence:

1. **Onboarding & Returning Login (Lone Frame):** First-run onboarding (`!auth.hasOwner`) guides 3 resumable steps (owner account cookie → searchable `ProviderCatalog` with live test-before-save → 1-click `matmul-cpu` or repository wizard). Normal returning login (`auth.hasOwner && !auth.authenticated`) hides the 3-step `<M.StepFlow>` cleanly and centers live `128px` Blue Flame `<Thermy size="large" />`.
2. **Home (Command Center):** Drops v0.3.0's four identical stat tiles. Opens with an auto-clearing Readiness Strip (persisted dismissal when setup steps were skipped), followed immediately by the **non-blocking `Needs You` queue** (`Other lanes keep running`) with inline `Inspect` (`BesidePanel` diff + A/B+B/A table + consequence summary), `Approve`, and `Reject` backed by an `Undo` toast, then Active Runs showing concise `{workers, judge}` state, `machine › device`, inline sparkline/goal bar, and latest gain.
3. **Run Workspace (Single-Line Top Bar + Goal `Calm+5`):** Houses the primary daily loop under a **single-line campaign top bar** across all modes (`[Summary | Live trace | Attempts N | Results | Journal]` left · `[Queue (N) | Inspector | Pause/Resume | ...]` right), with **Model**, **Live stream**, **Open in Explorer**, **Config**, and **Git & Mirror** inside the `...` overflow menu and a dedicated **`Git & Mirror`** section inside `RunConfigSheet`. A slim single-line `run-ops-rail` right below the top bar carries run identity + status + compact runtime digest. Fresh runs render one unified 5-stage `RunInitializingView` (`StepFlow`) strictly while `startup.stage !== "ready"` (never flipping mid-run on worker previews or Trial #1). Goal `Summary` uses the decluttered **`Calm+5`** `@container` layout (Goal progress with inline Frontier controls + 1-line `ActiveLanesLabStrip` + 2-line clamped details + compact Latest-5 attempts preview with `View all N` link to `Attempts`; zero redundant pipeline-fold, always-on green live callout, or standalone provenance strip). Viewport-locked `Live trace` (`Agent | Events` toggle wrapped in `[data-mg-surface="pane"]`) keeps the bottom-docked `SteeringComposer` and `Diff`-only Inspector deduplication.
4. **New Campaign (Two-Step Path Picker & Split Studio / Manual Workbench):** Step 1 presents 3 explicit setup paths (Guided Setup, Template + Assistant, Template / Full Manual) with zero unprompted auto-popup modal; Paths 2 & 3 open the path-aware `NewCampaignTemplateModal` (`Start blank` above `Starter templates`) on demand. Paths 1 & 2 open a 58/42 Split Studio (`campaign.guided` slot left + Core Live Draft, YAML, Compute/Models, Preflight Dry Run, `Edit manually`, and `Launch campaign` right, suppressing `shell.corner`). Path 3 opens the full manual sticky workbench with honest `runtime.bootstrap: false` default (`Launch campaign` CTA) and an `Ask <assistant>` button opening the floating `shell.corner` hover without leaving Manual; collapses straight to Template/Manual when no `campaign.guided` plugin is active (`--no-thermy`).
5. **Compute (`machine › device` Pool):** Completely eliminates "rigs." Lists enrolled Linux (`systemd`), macOS Apple Silicon MLX (`launchd`), and local machines inside a floating `[data-mg-surface="pane"]` table with hardware utilization, honest active wall proofs (relabeling `--wall host` honestly as `"host (unsandboxed — app-level only)"`), `Wall self-test` / `Drain` controls, and a **`+ Add Machine`** `ResponsiveDialog` generating the 1-command `thermite join` / `join.sh` snippet with preflight-before-token-burn.
6. **Knowledge & Setup:** Knowledge pairs the Collection → Run → Slot → Item tree (docked at `lg:` inside `[data-mg-surface="pane"]`, Sheet drawer below `lg`) with scoped PG 18 FTS + `pg_trgm` search (compaction transcripts excluded by default) and the 1-click `knowledge-semantic` (`pgvector` HNSW) toolbar switch. Setup renders inside `SettingsShell` (`lg:border-r` desktop rail) with **Appearance** (2-axis Surface Style `Cozy | Glass | Crisp` × Color Theme `Default Warm Orange | Cobalt | Dracula | Slate | High Contrast` + live Magnesium `<LookEditor />` Avatar Studio), connected Providers, the **`PolicyGrant` Delegation Matrix**, and the **Plugin Manager** showing exact UI slot claims.
7. **Observability Explorer (`sql-explorer` + `distill-jsonl`):** Mounts via the `nav.item` plugin slot above Campaigns and directly from Run Workspace (`Open in Explorer`). Unifies NATS `EVENTS`, judge verdicts, `libfx` model calls, circuit breakers, and `git-sync` records across runs into one cross-campaign workbench.

### Observability Explorer Architecture (Screen 7)

The Explorer extends Magnesium's split-pane grammar into a 3-pane observability surface modeled after Datadog Logs and Grafana Explore without violating core nav slot caps:

- **Top Index, Query Mode & Time Controls:** Six record index tabs (`All`, `Attempts`, `Champions`, `Metrics`, `Model Calls`, `Breakers & Needs`) update their counts dynamically under active filters. A segmented mode switch toggles **`Visual Filter`** (free-text search + clickable `key:value` and `-key:value` exclude chips, click-to-invert polarity, `Clear all`) against **`SQL`** (read-only PostgreSQL 18 editor with 5 saved views—`Promoted Champions`, `Model Yield & Cache Scoreboard`, `Infra & Breaker Forensics`, `Slowest / Highest-Token Trials`, `All Raw Events`—executing live into a sortable result table with inline proportional bars for numeric columns). Time window controls (`Last 1h`, `Last 6h`, `Last 24h`, `Full Run`) sit beside a **`Live Tail`** switch (streaming incoming NATS events every `2.5s` with a static `--good` status dot, zero looping pulse) and an **`Export JSONL`** button opening a redacted fine-tuning preview modal (`distill-jsonl`).
- **Filtered Telemetry Ribbon & Stacked Timeline Histogram:** Five dynamically recomputed summary metrics (`Matched Events`, `Promoted Champions`, `Trial Duration p50/p95`, `Tokens & Avg Cache`, `Crash / Invalid Rate`) sit above a 24-bucket inline SVG stacked histogram colored strictly with Magnesium semantic tokens (`--good`, `--working`, `--needs`, `--wrong`, `--idle-bar`). Hovering a bucket opens a category breakdown tooltip; clicking any bucket slices the stream and facets to that time interval with a removable `time:` chip.
- **Left Facet Rail + Center Dense Stream + Right `BesidePanel` Inspector:** A collapsible `224px` facet sidebar (`Run`, `Kind`, `Verdict / State`, `Model`, `Machine / Device`, `Wall`) shows live checkboxes, per-group counts, and proportional micro-bars. The center stream renders rows with a `6px` circular status dot (reserving left accent bars strictly for selected rows), `tabular-nums` `HH:MM:SS.mmm` timestamps, kind badges, inline metrics, `Compact` / `Detailed` density toggle, column sort (`Time`, `Delta`, `Tokens`, `Duration`), and `↑`/`↓` keyboard row navigation. A draggable `ResizeGutter` separates the stream from a `396px` `BesidePanel` showing NATS subject, JetStream sequence number, quick actions (`Filter #attempt`, `Open Run`, `Rejudge`), and four tabs: **`Fields`** (clickable `+` include / `-` exclude filter buttons per field), **`Metrics & Diff`** (before/after throughput, 95% CI, A/B+B/A block timings, held-out status, unified diff), **`Raw JSON`** (full JetStream envelope + Copy), and **`Context (±5)`** (surrounding events on the same run).
- **Responsive Collapse (`820px` & `390px`):** Below `960px` (and in simulated `820px` / `390px` frames), the `224px` facet rail collapses into a left slide-over filter drawer toggled from the stream toolbar (`Facets (N)`), the `BesidePanel` promotes to a full-width/full-height slide-over sheet triggered by row tap or `Inspect`, the telemetry ribbon wraps to 3 columns at `820px` and 2 columns at `390px`, secondary machine/model row tags hide at `390px`, and the Export JSONL modal docks as a bottom sheet with `0px` horizontal overflow.

### Anti-Slop Visual Craft Gates

Before any v1 screen ships in Goal 7, it must clear these concrete visual and UX gates:

- **Zero template decoration & governed surface styles:** Token-driven geometry (`Crisp` `4px / 6px / 8px` hairline baseline, default `Cozy` airy tonal elevation, opt-in `Glass` neutral frosted panes with zero per-row blur, `-webkit-backdrop-filter` before `backdrop-filter`, `prefers-reduced-transparency: reduce` + `@supports` opaque fallbacks, and `theme-high-contrast` opaque AAA lock), sleek floating-pill scrollbars (`no-scrollbar overflow-y-hidden` on tab bars), and typographic inline status (circular `6px` dot + semantic text, zero pastel capsule pill soup). No neon purple-pink blobs, no ambient glows, no background dot grids, no eyebrow pills repeating H1s, no generic AI icons (`SparklesIcon`), no decorative emoji, and no infinite pulsing dots.
- **Left-border = selected only:** Colored or thick left borders (`shadow-[inset_2px_0_0_var(--brand-accent)]`, or `border-l-2 border-brand-accent` on active vertical TOC links) are reserved strictly for interactive **selected / active** items. Never use colored or thick left borders on static cards, banners, callouts, `NeedCard`, notices, or milestone rows — signal state with a circular `6px` `Dot`/`Status`, a uniform `1px` semantic hairline (`border-needs-edge`, `border-wrong-edge`), or a neutral `bg-surface-header` band. Neutral `1px` structural dividers (`border-l border-border`) and neutral typographic `blockquote` rules remain allowed (enforced automatically by `npm run check:boundaries` and `npm run check:design`).
- **Zero invented filler:** Every figure, axis, and diff represents real domain data (or clearly labelled sample data in prototypes); empty states name the cause and single next action; empty inputs use honest placeholders.
- **Direct manipulation & keyboard parity:** Every tab, filter, disclosure, splitter (`ResizeGutter`), modal, and drawer operates via keyboard (`Tab`, `Enter`, `Escape`, splitter arrow keys) and collapses cleanly at `820px` and `390px` with zero horizontal overflow.

### Goal 1 `@iammrduncan/magnesium` Sync Blueprint

To build the 6 screens in Goal 7 without reinventing primitives, Goal 1 completes these concrete sync steps in `packages/design-system/` (per [`goal-0/design-system-sync.md`](goal-0/design-system-sync.md)):

| Subpath | Additions / Changes for Thermite v1 | Primary Screens Served |
| --- | --- | --- |
| `./theme/*` | `base.css` (3-style Crisp/Cozy/Glass materiality engine, floating-pill scrollbars, `@container` StepFlow, `.blob-body`) + `presets/{thermite,fxbot}.css` | All screens (Light + Dark × Crisp/Cozy/Glass) |
| `./avatars` | Pure-SVG character engine ported from `fxbot` (`Blob`, `drawBlob`, `LookEditor`, `LookDialog`, `34` SDF shapes incl. `flame`/`flame_sleek` × `12` OKLCH colors) | Sidebar `Mark`, Login `Thermy`, Empty states, Setup › Appearance |
| `./charts` | Lazy `Chart.js` visualizations synced to Magnesium OKLCH tokens | Core `dashboards` plugin |
| `./primitives` | Sync 12 core `radix-nova` primitives from `fxbot` (`badge`, `checkbox`, `collapsible`, `context-menu`, `empty`, `input-group`, `native-select`, `popover`, `switch`, `tabs`, `textarea`, `avatar`) | Run controls, New Campaign, Compute, Setup |
| `./parts` | De-brand 8 existing parts (`brand`/`art` props); port `ResizeGutter`/`PaneGutter`, `BesideHost`/`BesidePanel`, `SettingsShell`, `ResponsiveDialog`; add viewport-locked `ThreadViewport` & `SteeringComposer` (zero optional-peer imports) | Home inspector, Run Dir A/B, Live trace, Compute modal, Setup |
| `./providers` | Extract API-agnostic `ProviderCatalog`, `ModelCombobox`, `DeviceCodePanel` + lazy `./provider-logos` (183 MIT SVGs) | Onboarding Step 2, Setup › Providers |
| `./chat` | Sync 5 trace/chat primitives (`trace`, `message-scroller`, `message`, `bubble`, `attachment`) + `TraceSteps` (`inputPreview` gist, `durationMs`, stable rows across `turn_end`) & streaming `Markdown` | Run Live Trace (`Agent \| Events`), future `thermy` plugin |
| Checks & dev | Delete `tests/web/design-system.test.ts` CSS-ban regexes & `link.mjs`; keep root npm workspaces, Vite `lucideIcons()`, `tsc`, and ~25-LOC token-parity check | Whole UI workspace |

---

## 4. Two Layout Directions for the Run Workspace (A/B in Mockup)

Because the **Run Workspace** is where operators spend 80% of their daily loop—watching progress, inspecting candidate diffs, judging anomalies, and steering workers—the interactive prototype at [`mockups/_completed/v1-baseline-7-screens.html`](mockups/_completed/v1-baseline-7-screens.html) lets the owner toggle live between **two genuinely distinct layout directions** using identical data and actions before Goal 7 locks the implementation.

### Direction A — Split Workbench (`fxbot`-Inspired)

- **Structure:** Persistent app sidebar + **Main Canvas** (interactive SVG speedup step chart with clickable champion nodes, compact Champion Lineage & Attempts table, and Circuit-Breaker / A/A noise health strip) + **Resizable Right-Hand `BesidePanel`** separated by a live draggable `ResizeGutter`.
- **Right Inspector Tabs:** `Live Trace` (streaming `libfx` `Thinking` + `ToolCall` rows filterable by `lane-1`/`lane-2`/`judge`) · `Attempt Diff` (syntax-tinted unified diff + interleaved A/B & B/A judge breakdown + `Rejudge`/`Promote`) · `Steer & Rules` (direct message box + active scoped `AVOID` directives).
- **Interaction Grammar:** Zero tab-hopping. Clicking any champion node on the chart or any row in the attempts table loads its diff and judge timings into the right pane while the speedup curve remains visible. Dragging the gutter lets the operator widen the diff or trace for deep code review, or drag-close it for full-width chart reading.

### Direction B — Focused Stream & Command Rail

- **Structure:** Single-column workspace anchored by a **Compact Telemetry Ribbon** (headline speedup, live `{workers, judge}` pills, collapsible inline step chart, breaker status) above a **Filterable Chronological Experiment Feed** (`All`, `Champions`, `Needs review`, `In flight`, `Invalid`), with a pinned **Steer Command Bar** at the bottom.
- **Feed Cards & Drawer:** Each attempt/trial renders as a calm, scannable collapsible card showing plain-English planner summary, semantic outcome chip, proportional gain bar, 3-line key diff hunk preview, and 1-click `Inspect` / `Rejudge` / `Promote`. Clicking `Inspect` opens a **Slide-Over Detail Drawer** over the feed for full diff + trace reading without leaving the stream.
- **Interaction Grammar:** Optimized for calm narrative scanning and rapid triage ("what happened while I was away?"). Keeps the viewport visually uncluttered by default while keeping deep evidence one click away.

### Comparison Matrix

| Dimension | Direction A — Split Workbench | Direction B — Focused Stream |
| --- | --- | --- |
| **Simultaneous visibility** | Chart + attempts + live worker trace/diff visible at once | Feed + telemetry ribbon visible; full trace/diff opens in drawer |
| **Visual density & calm** | Higher density; IDE / workbench feel (`fxbot` beside-pane) | Calmer, magazine-like chronological scan; lower visual load |
| **Live-watching ergonomics** | Best—live `TraceSteps` stream beside chart continuously | Good—in-flight cards update live, full trace is one click into drawer |
| **Diff & verdict review speed** | Instant click-through across rows (master-detail in place) | Fast inline hunk preview; full diff requires opening/closing drawer |
| **13" laptop & tablet (`820px`)** | Gutter narrows or collapses inspector to toggleable sheet | Naturally comfortable at every width without resizing |
| **Mobile (`390px`) translation** | Inspector becomes full-height `Sheet` triggered by row/tab | Identical stream layout; drawer becomes full-height `Sheet` |

*(Recommendation to evaluate hands-on: **Direction A** excels as the desktop power workbench while sharing the exact `BesidePanel` + `Sheet` mechanism `fxbot` already perfected—and Direction A's right panel can start closed on narrow screens, giving a near-B feel on laptops while letting desktop operators keep Live Trace docked.)*

---

## 5. Owner Design Review Checklist (Sign-Off Gate Before Goal 1 / Goal 7 UI)

**Owner Sign-Off (2026-11-28):** Baseline mockups in [`mockups/_completed/v1-baseline-7-screens.html`](mockups/_completed/v1-baseline-7-screens.html) approved to start `v1` implementation (Goal 1). Two items stay explicitly open for Goal 7 UI implementation:

- **Observability Explorer (Screen 7):** Approved as the starting direction; expected to go through multiple revisions once live NATS/PostgreSQL run data is flowing.
- **Run Workspace Direction (A vs. B):** Final pick between Direction A (Split Workbench), Direction B (Focused Stream), or collapsible hybrid will be locked before Goal 7 builds the Run Workspace screen.

Open [`mockups/_completed/v1-baseline-7-screens.html`](mockups/_completed/v1-baseline-7-screens.html) (works directly via `file://` or local HTTP) to re-verify these checks during Goal 7 UI reviews:

- [ ] **Run Workspace Direction:** Lock **Direction A (Split Workbench)** vs. **Direction B (Focused Stream)** (or collapsible A hybrid) before Goal 7 builds the Run Workspace.
- [x] **Magnesium Palette, Tight `4px / 6px / 8px` Geometry & Contrast:** Locked (2026-11-28) — clean white & black `fxbot.sh` OKLCH neutral surfaces (`#ffffff`/`#fafafa` light, `#0a0a0a`/`#171717` dark; warm-paper/warm-stone explicitly retired), tight refined `4px / 6px / 8px` radii (zero `16px` bubble cards, zero `999px` pill/badge soup), restrained Thermite flame accents (`#c2410c` / `#fb923c`), and semantic state readability across Light / Dark.
- [x] **Onboarding Flow (Screen 1):** Baseline approved (2026-11-28) — 3-step resumable flow with Local/LAN HTTP provider test and `matmul-cpu` launch.
- [x] **Home & Non-Blocking `Needs You` (Screen 2):** Baseline approved (2026-11-28) — Readiness Strip, non-blocking `Needs You` with `BesidePanel` + Undo toast, and Active Runs.
- [x] **New Campaign DX (Screen 4):** Baseline approved (2026-11-28) — mode selector, `git.onChampion` modes, 10-line live `thermite.yaml`, and Dry Run Preflight.
- [x] **Compute & `thermite join` (Screen 5):** Baseline approved (2026-11-28) — `machine › device` pool (zero "rigs"), wall proofs, and `+ Add Machine` modal.
- [x] **Knowledge, `PolicyGrant` & Plugin Slots (Screen 6):** Baseline approved (2026-11-28) — Knowledge tree + PG 18 FTS / `knowledge-semantic`, `PolicyGrant` matrix, and bounded plugin slots.
- [ ] **Observability Explorer (Screen 7 — Iterative):** Starting baseline approved (2026-11-28); plan hands-on revision passes on facets, histogram, Visual Filter ↔ SQL, Live Tail, `BesidePanel`, and JSONL export once live run data is available.
- [x] **Responsive Breakpoints:** Baseline verified at `1440px` / `820px` / `390px` (zero overflow, drawer/sheet collapse, touch targets); re-check on real screens in Goal 7.
