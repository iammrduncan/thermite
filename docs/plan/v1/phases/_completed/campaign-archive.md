# Campaign / Run Archiving (Left Nav & Overflow Menu)

**Track:** `Feature / Plugin`  
**Status:** `Built (2026-12-09)`  
**Intake (Gate 1):** Owner request (2026-12-09) · Requirement [`REQ-106`](../requirements.md#524-campaign--run-archiving-req-106)  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/campaign-archive/`](../mockups/campaign-archive/) (`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, previewed via `npm run ui:mockup` on `:5175`) · **LOC bound:** `<= 420`

- **One-click sidebar cleanup:** Archive any campaign run by right-clicking its entry in the left **Campaigns** rail or via the `...` overflow menu on its campaign page (`#/runs/:runId`).
- **Non-destructive visibility filter:** Archiving hides the run from the left sidebar rail (and Home's recent-runs fallback) without deleting history or mutating run execution status; clicking **Campaigns** (`#/campaigns`) always lists archived runs and lets operators restore (`Unarchive`) them at any time.
- **Zero migrations, zero runner updates:** Persisted via an event-sourced `run.archived_changed` domain event on `RunState.archivedAt` in `thermite_events` / `thermite_projections` (Control + UI update only; Runners unchanged).

**What prompted this:** *"Ok we need a quick feature to just build the ability to archive by right click campaign on left nav or in its `...` menu on its campaign page. Archive hides it from the left pane so it doesn't get junked up by closed out runs. Can always click campaigns to find a list of them."*

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — satisfies [`README.md`](../README.md) §1 rule 1 (every run lives in `RunState`, `CORE_ACTIONS`, the left Campaigns rail, and `#/campaigns`).
- **Smallest `PluginApi` hook needed:** `None`.
- **Idle cost when unused:** `0` processes, `0` timers, `0` new DB tables/migrations, `0` runner changes; adds one optional `archivedAt?: number` property on `RunState` and two lightweight `CORE_ACTIONS`.

## 1. Research & prior art (Gate 2)

- **Thermite today:**
  - Left nav ([`packages/ui/src/App.tsx`](../../../../packages/ui/src/App.tsx)) renders up to 8 `recentRuns` (`Api.RunSummary`) under `Campaigns`, each linking to `#/runs/:runId` via `M.NavItem` ([`packages/design-system/src/parts/frame.tsx`](../../../../packages/design-system/src/parts/frame.tsx)).
  - Campaign/run page ([`packages/ui/src/app/RunView.tsx`](../../../../packages/ui/src/app/RunView.tsx)) already owns both desktop/tablet (`runOverflowMenu`) and mobile (`mobileLiveOverflowMenu`) `...` menus using `@iammrduncan/magnesium/primitives` `DropdownMenu`.
  - Campaigns index ([`packages/ui/src/app/CampaignsView.tsx`](../../../../packages/ui/src/app/CampaignsView.tsx)) lists all runs from `runs.list`, grouped into `Active runs` and `Completed & closed` via `RunList` ([`packages/ui/src/app/ui.tsx`](../../../../packages/ui/src/app/ui.tsx)).
  - `@iammrduncan/magnesium/primitives` already exports full Radix-backed `ContextMenu` (`packages/design-system/src/primitives/context-menu.tsx`) — zero new UI dependencies needed.
  - Runs are event-sourced in `packages/core/src/machine/` (`RunState` persisted in `thermite_events` + JSONB `thermite_projections`), so `archivedAt?: number` requires **zero SQL migrations**.
- **Prior art:** Linear / Slack / GitHub archive UX — right-click item in sidebar OR page overflow menu toggles archive state immediately, hiding it from the navigation rail while keeping full searchability and one-click restore in the index view.
- **Spikes / measurements:** Verified real-app patch mockup against `@thermite/ui` (`npm run ui:mockup` + `npm run ui:mockup:patch -- check` + headless Chromium at `1440×900` and `390×844` in Light & Dark modes). Not tested yet: live Control `runs.archive` / `runs.unarchive` handlers (gated on Gate 5 approval).

## 2. Key takeaways

1. **Archive belongs on `RunState` (`runId`), not just `thermite_campaigns`:** Every row in the left nav rail, every `#/runs/:runId` page, and every row on `#/campaigns` is a run (`runId`), and a single campaign can have multiple runs (including cloned runs). Storing `archivedAt?: number` on `RunState` via `run.archived_changed` matches the UI 1:1 with zero schema migrations.
2. **Idempotent `runs.archive` + `runs.unarchive` verb pair (`runs:write`):** Matches existing `runs.pause` / `runs.resume` parity in `CORE_ACTIONS` across REST, policy-filtered MCP, typed client, CLI, OpenAPI, and `thermite_audit`. `runs.list` adds an optional `archived?: boolean` filter (omitted = all runs for 100% backward compatibility).
3. **Calm, zero-bloat UI using existing Magnesium primitives:** `M.NavItem` gains an optional generic `contextMenu?: ReactNode` prop (zero Thermite domain logic in `@iammrduncan/magnesium`), `M.HairlineRow` forwards `onContextMenu`, `RunView` adds `Archive` / `Unarchive` to both `...` menus plus a neutral `Archived` chip when viewing an archived run, and `#/campaigns` renders an `Archived` section (0 DOM when empty) with right-click and one-tap restore on mobile.

## 3. Contract, UX & implementation

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `runs.archive` | `POST /v1/runs/:runId/archive` · `runs_archive` · `thermite runs archive <runId>` | `runs:write` | Yes |
| `runs.unarchive` | `POST /v1/runs/:runId/unarchive` · `runs_unarchive` · `thermite runs unarchive <runId>` | `runs:write` | Yes |
| `runs.list` *(extended)* | `GET /v1/runs?archived=true\|false` · `runs_list` · `thermite runs list --archived ...` | `runs:read` | Yes |

- **Output shape:** `runs.archive` & `runs.unarchive` return `{ runId: string, archived: boolean, archivedAt: string | null }`. `RunSummary` (`runs.list`) and `RunDetail` (`runs.get`) include optional `archivedAt?: string` (ISO-8601 when archived, omitted otherwise).
- **Agent wall check:** Internal `run_worker` / `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) across all Door actions; `PolicyGrant` scope (`runIds` / `campaignIds`) and `runs:write` are enforced via standard Door scope extraction and recorded in `thermite_audit`.

### UX & IA check (Gate 4)

- **Nav / plugin slot:** Core **Campaigns** slot only (left sidebar rail, `#/runs/:runId` overflow menu, `#/campaigns` index). Zero new core nav items; zero new plugin slots.
- **Clutter & subtraction:** Subtracts archived closed runs from the left sidebar rail (and Home's recent-runs fallback). Adds zero always-visible chrome to the sidebar (right-click context menu only), one item in the existing `...` menu, and a collapsible-by-emptiness `Archived` section on `#/campaigns` (0 DOM when 0 archived).
- **One home, one word:** Consistently uses **Archive** / **Unarchive** (`Archived` chip) across sidebar context menu, run `...` menu, and `#/campaigns`.
- **Real-app mockup verification:** Verified via `npm run ui:mockup` (`campaign-archive` phase) in real headless Chromium at `1440×900` and `390×844`, Light & Dark modes, covering `active-lab`, `fresh-install`, and `archivedSeed: "none"` states (0 console errors, 0 failed requests, 0 horizontal overflow).

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/machine/{state,events,reduce}.ts` | `RunState.archivedAt`, `run.archived_changed` event & idempotent reducer | `~30` |
| `packages/core/src/api/actions.ts` | `archivedAt` on `Run`, `archived` filter on `runs.list`, `runs.archive` & `runs.unarchive` | `~25` |
| `packages/control/src/door/{handlers,portal}.ts` | Dispatch `run.archived_changed`, serialize `archivedAt`, filter `runs.list`, portal examples | `~45` |
| `packages/design-system/src/parts/{frame,hairline}.tsx` | Generic `contextMenu` prop on `M.NavItem`, `onContextMenu` on `M.HairlineRow` | `~30` |
| `packages/ui/src/{App,app/{api,RunView,CampaignsView,HomeView,ui}}.tsx` | Apply approved `ui.patch`, swap `setRunArchived` to `client.call("runs.archive" \| "runs.unarchive")` | `~210` |
| Tests + generated `docs/reference/api-mcp-cli.md` | Sans-I/O reducer, Door/MCP/CLI parity, UI `CampaignsView`/sidebar tests, `npm run docs:generate` | `~80` |

- **Schema / migrations:** None (stored in existing event-sourced `thermite_events` + `thermite_projections`).
- **Deployment impact (Gate 6):** **Control only** (Control + UI); **Runners do not need updating**.
- **Not in this phase:** Bulk multi-select archive, auto-archive-after-N-days policy, or permanent run deletion. **Cut order if LOC bound is pressured:** drop inline row `Archive` button on `#/campaigns` (keep right-click + `Unarchive` on archived rows); keep left-nav right-click, `...` menu, and `#/campaigns` `Archived` section.

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [x] Pure Sans-I/O reducer tests for `run.archived_changed` (archive, idempotent repeat, unarchive, missing run, status preservation).
- [x] Unified `core/api` parity across REST, policy-filtered MCP (`runs_archive` / `runs_unarchive`), `ThermiteClient`, CLI, `PolicyGrant` (`viewer` 403, scoped `operator` allowed/denied, `run_worker`/`run_advisor` 403), and `thermite_audit`.

**M2. Integration, UI & docs**
- [x] Apply `docs/plan/v1/mockups/campaign-archive/ui.patch` onto `v1` and wire `client.call("runs.archive" | "runs.unarchive")` in `packages/ui/src/app/api.ts`.
- [x] Real headless Chromium browser check against `npm run dev:portal` at `1440px` & `390px` in Light & Dark: right-click left-nav archive, `...` menu archive/unarchive, `#/campaigns` `Archived` list & restore, 0 console errors, 0 failed requests, 0 overflow.
- [x] `npm run check -- --all` + `npm run docs:generate -- --check` + `node scripts/checks/public.mjs --untracked` pass cleanly.
- [x] Update `docs/reference/api-mcp-cli.md` and `REQ-106` in [`requirements.md`](../requirements.md) in the same commit *(archive phase doc + mockup folder to `_completed/` after owner verifies Human checks below)*.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Right-click a closed run in the left nav on live Control, verify it disappears immediately from the left pane, then open **Campaigns** and verify you can still open and restore it.

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Allow archiving any run (including paused/running) or only completed/closed runs?** *Recommended default:* **Allow archiving any run** — archiving only hides it from the left nav rail (never stops or alters execution) and stays visible in `#/campaigns`, so paused or forgotten runs can also be tucked away cleanly without forcing a permanent `Close run`.
2. **Keep an inline `Archive` / `Unarchive` button on `#/campaigns` rows alongside right-click?** *Recommended default:* **Yes** — right-click works on desktop, while a quiet ghost button on `#/campaigns` rows makes archiving and restoring 1-tap on mobile (`390px`) too.
3. **API shape: `runs.archive` + `runs.unarchive` (`POST /v1/runs/:runId/archive` & `/unarchive`) vs single `runs.set_archived`?** *Recommended default:* **`runs.archive` + `runs.unarchive`** — matches `runs.pause` / `runs.resume` directly in REST, MCP, and `thermite runs archive|unarchive <runId>`.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-09` · Decisions locked: defaults approved ("lgtm, build it" — allow archiving any run without stopping execution, keep quiet inline `Archive`/`Unarchive` ghost button alongside right-click on `#/campaigns`, ship `runs.archive` + `runs.unarchive` + optional `runs.list` `archived` filter).

---

## What the build changed

- **Plan vs. built deltas:** Built cleanly to the Gate 5 contract and approved `ui.patch`, plus two small supporting additions discovered during integration: (1) wired `run.archived_changed` into `packages/ui/src/app/agentThreadReducer.ts` (`PERSISTED_DOMAIN_TYPES`, `RUN_REFRESH_EVENT_KINDS`, `domainSemKey`, `applyDomainEvent`) so live SSE clients refresh immediately and distinguish rapid archive/unarchive events; (2) added `runs.archive` / `runs.unarchive` and `runs.list({ archived })` filtering to `packages/ui/src/mockup/mock-control.ts` and updated `CORE_ACTIONS.length` (`84 → 86`) and `DOMAIN_EVENT_TYPES.length` (`49 → 50`) assertions in existing tests.
- **Actual LOC vs. bound:** `+390` net production source LOC (`+468 / -78` across `packages/{core,control,design-system,ui}/src/**`) — under the `<= 420` LOC bound. Tests added `+270` net LOC (`+285 / -15`), and generated `docs/reference/api-mcp-cli.md` changed `+17 / -13` (`+4` net).
- **Not tested / follow-ups:** Owner live-Control Human Check pending before archiving `docs/plan/v1/phases/campaign-archive.md` and `docs/plan/v1/mockups/campaign-archive/` into `_completed/`. Deployment impact: **Control only** (Runners do not need updating).
