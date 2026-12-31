# `@thermite/ui`

Thin React 19, Vite 8, and Tailwind CSS 4 web application for Thermite Control, built on `@iammrduncan/magnesium` ([`packages/design-system`](../design-system/README.md)). It consumes only the browser-safe `@thermite/core/client` client, same-origin Control HTTP routes, and Server-Sent Events (`/v1/runs/:runId/live`, `/v1/logs/live`), with WebSocket proxying for `/nats` in dev mode and zero UI-only backdoors.

Theme CSS imports `@iammrduncan/magnesium/theme/base.css` and `@iammrduncan/magnesium/theme/thermite.css` ([`src/index.css`](src/index.css)), supporting Light and Dark modes, Magnesium's three composable surface materialities (**Cozy** default, **Glass**, and **Crisp**), bundled CSS-only theme packs, and optional JavaScript/canvas theme plugins (`theme.gpuEffect: true`). Thermite brand marks (`Mark`, `Thermy`) live in [`src/brand/`](src/brand/index.ts), and CSP nonces are initialized via `takePageNonce()` in both HTML entrypoints.

## Client and transport boundary

- [`src/app/api.ts`](src/app/api.ts) (backed by [`src/app/shell-api.ts`](src/app/shell-api.ts) and [`src/app/query-cache.ts`](src/app/query-cache.ts)) wraps a singleton `ThermiteClient` (`@thermite/core/client`, default 30 s `AbortSignal.timeout`) with SWR caching, in-flight promise deduplication, per-caller `AbortController` isolation, and transient `502`/`503`/`504` GET retry backoff for every `CORE_ACTIONS` call.
- Non-action owner-session, health, provider credential/OAuth, Git credential, and streaming Explorer export routes use same-origin JSON/stream `fetch`.
- Live run traces open an `EventSource` on `/v1/runs/:runId/live` (`useRunLiveStream.ts`), and Explorer live tail connects to `/v1/logs/live`; hidden tabs pause SSE after a 25 s grace window and resume incrementally via `?sinceSeq=` / `Last-Event-ID`.
- In dev mode ([`vite.config.ts`](vite.config.ts)), Vite proxies `/v1`, `/mcp`, and WebSocket `/nats` (`ws: true`) to `THERMITE_CONTROL_URL` (default `http://127.0.0.1:8800`).

## Navigation and screens

After an atomic shell bootstrap wave settles (`auth/status` → `auth/me`, onboarding, theme, batched enabled plugin UI modules, filtered non-archived sidebar runs, and open needs — preventing sidebar/plugin/theme/badge flicker on fresh load), [`src/App.tsx`](src/App.tsx) mounts either the resumable 3-step **Onboarding** flow (`#/onboarding`) or the main `Frame` with selectively `React.lazy`-split heavy views wrapped in `React.startTransition` and Core screens plus plugin-registered views:

| View | Hash route | Source | Responsibility |
| --- | --- | --- | --- |
| **Home** | `#/home` | [`HomeView.tsx`](src/app/HomeView.tsx) | Hosts the `home.main` slot (bundled `thermy` Morning Desk when enabled) and falls back cleanly inside `PluginErrorBoundary` to the built-in readiness strip, open needs cards, and active runs. |
| **Compute** & **Machine detail** | `#/compute`, `#/compute/:machineId` | [`ComputeView.tsx`](src/app/ComputeView.tsx), [`MachineDetailView.tsx`](src/app/MachineDetailView.tsx) | Enrolled machines, wall verification proofs, probed devices, quiet local runner configuration (`LocalRunnerCard.tsx` with `wall-container` default, explicit `wall-host` `UNISOLATED_HOST` notice, **Add machine › This machine** once a pool exists, and wall-preserving **Local limits**), artifact storage, live artifact provider toggles, runtime cache pruning, drain/retire/delete actions for retired machines (`machines.delete`), and `compute.add_machine` / `compute.machine.summary` / `compute.machine.detail` slots. |
| **Knowledge** | `#/knowledge` | [`KnowledgeView.tsx`](src/app/KnowledgeView.tsx) | Shared, campaign, and private collections, folder tree, note/finding creation, ranked FTS search (`kb.search`), and `knowledge.toolbar` slot. |
| **Campaigns** & **Campaign Setup v3** | `#/campaigns`, `#/campaigns/new` | [`CampaignsView.tsx`](src/app/CampaignsView.tsx), [`NewCampaignTemplateModal.tsx`](src/app/NewCampaignTemplateModal.tsx) | Two-step `#/campaigns/new` workflow with 3-path picker (**Thermy Guided Setup** via `campaign.guided` slot, **Template + Thermy Setup**, or **Template / Full Manual Setup**, routing incomplete drafts back to the guided assistant when mounted and preserving `runtime.bootstrap: false` + Teacher bootstrap on `--no-thermy`), live draft & preflight dry-run, `runtime.artifacts`, and `campaign.advanced.section` slots. |
| **Run** | `#/runs/:runId` | [`RunView.tsx`](src/app/RunView.tsx), [`BootstrapView.tsx`](src/app/BootstrapView.tsx), [`RunSummaryViews.tsx`](src/app/RunSummaryViews.tsx), [`LiveTracePanel.tsx`](src/app/LiveTracePanel.tsx), [`AgentThreadView.tsx`](src/app/AgentThreadView.tsx), [`RunConfigSheet.tsx`](src/app/RunConfigSheet.tsx) | Mode-native `Summary` (`run.summary.main` slot), setup/bootstrap confirmation & failure recovery (`BootstrapView.tsx`), viewport-locked `Live trace` (`Agent \| Events` toggle with bottom steering composer), `Attempts`, `Results`, `Journal`, Inspector (`run.inspector.tab`), `run.header.action`, and in-place `⋯ → Config` 4-tier campaign editor. |
| **Explorer** | `#/explorer` | [`ExplorerView.tsx`](src/app/ExplorerView.tsx) | Unified multi-chip search and timeline over scrubbed attempt logs, agent traces, domain events, and LLM request/response exchanges, with saved views and streaming JSONL/CSV export. |
| **Setup** | `#/setup`, `#/setup/:section` | [`SetupView.tsx`](src/app/SetupView.tsx) | `SettingsShell` with `Providers`, `Git & Sync`, `Policy & Grants`, `User accounts`, `Plugins`, `Appearance` (Light/Dark, Magnesium `Cozy` / `Glass` / `Crisp`, bundled CSS-only theme packs and optional `Canvas / GPU effect` themes, Avatar Studio), and `System`, plus `setup.section` plugin tabs. |
| **Profile** | `#/profile` | [`ProfileView.tsx`](src/app/ProfileView.tsx) | Owner avatar, display name, sign-in username (`GET`/`PATCH /v1/auth/profile`), password rotation (`POST /v1/auth/password`), and session sign-out. |
| **Plugin views** | `#/plugins/:pluginId` | Mounted via `nav.item` | Bundled Control plugins mount **Inbox** (`#/plugins/inbox`), **Thermy** (`#/plugins/thermy`), **Dashboards** (`#/plugins/dashboards`), and **Notebooks** (`#/plugins/notebooks`) inside `PluginErrorBoundary`, plus the `⌘J` / `Ctrl+J` floating overlay via `shell.corner`. |

## Plugin UI bridge & `UiViewSnapshot` seam

[`src/app/plugin-bridge.ts`](src/app/plugin-bridge.ts) installs a frozen, non-writable, non-configurable `window.__THERMITE_PLUGIN_RUNTIME__` object sharing `version`, `React`, `ReactDOM`, `magnesium` (`parts`, `primitives`, lazy `loadCharts()`, lazy `loadChat()`), `brand` (`Thermy`), and `client` — keeping zero hardcoded plugin-specific identifiers in `packages/ui/src/`:

- **Tabs (`nav.item`):** `registerTab(spec)` / `unregisterTab(id)` / `getTabs()` add navigation items rendered at `#/plugins/:pluginId` inside a `PluginErrorBoundary`.
- **Named UI slots (`PLUGIN_UI_SLOTS`):** `registerSlot(spec)` / `unregisterSlot(id)` / `getSlots(slot?)` / `usePluginSlots(slot)` mount extensions across every declared slot in `@thermite/core/plugin` (`home.main`, `nav.item`, `shell.corner`, `run.header.action`, `run.inspector.tab`, `run.summary.main`, `runtime.artifacts`, `knowledge.toolbar`, `setup.section`, `compute.add_machine`, `compute.machine.summary`, `compute.machine.detail`, `campaign.advanced.section`, `campaign.guided`). See [Plugin API and UI slots](../../docs/reference/plugin-api-and-slots.md).
- **Cleanup:** `registerCleanup(pluginName, cleanup)` runs `cleanup` once when `unregisterPlugin(pluginName)` is called (disable, update, uninstall, failed load, or sign-out), for whatever a browser module added outside a slot.
- **Read-only view observation & `ui_command` navigation:** `getUiView()`, `subscribeUiView(listener)`, and `dispatchUiNavigation(command)` publish structured `UiViewSnapshot` state (active route, run tab, inspector state, selected attempt, campaign setup draft summary) and execute strictly allowlisted read-only view commands (`run.select_tab`, `run.set_inspector`, `run.select_attempt`, `run.set_filter`, `run.open_config_preview`) without ever exposing mutating DOM clicks.
- **Dynamic loading:** Once authenticated, `App.tsx` calls `plugins.list` and loads each enabled plugin's `uiEntry` via `loadModule(url)`, enforcing same-origin `http:` / `https:` URLs under `/v1/plugins/` or `/assets/` and blocking path traversal.

```js
const rt = window.__THERMITE_PLUGIN_RUNTIME__;
rt?.registerSlot({
  id: "example-panel",
  slot: "setup.section",
  label: "Example",
  pluginName: "example-plugin",
  render: ({ client }) => rt.React.createElement("div", null, "Connected"),
});
```

## Docs, API & MCP Portal (`/docs`)

[`vite.config.ts`](vite.config.ts) builds two HTML entrypoints into `packages/ui/dist/`:

- `index.html` ([`src/main.tsx`](src/main.tsx)) — main web UI, served by Control at `/`.
- `docs.html` ([`src/portal/main.tsx`](src/portal/main.tsx)) — embedded **Docs, API & MCP** portal, served by Control at `/docs` with zero external network requests.

### Manifest-driven virtual module loader

- [`vite.config.ts`](vite.config.ts) registers the `thermitePortalDocs()` Vite plugin exposing `virtual:thermite-portal-docs` (with ambient types in [`src/portal/virtual-portal-docs.d.ts`](src/portal/virtual-portal-docs.d.ts)). It reads `docs/manifest.json` (`surfaces.includes("portal")`), loads each `repoPath` from disk, strips YAML frontmatter, watches every file for HMR in `ui:dev`, and bundles the offline doc pages into `docs.html`. This plugin is intentionally omitted from [`vite.mockup.config.ts`](vite.mockup.config.ts) so commit-pinned UI mockups materialize without `docs/`.
- Pure Vite-free helpers (`parseFrontmatter`, `slugifyHeading`, `buildDocHash`, `createDocLinkResolver`, `extractPictureBadge`, `resolvePortalGroupMeta`, `parseMarkdownBlocks`) live in [`src/portal/docs-helpers.ts`](src/portal/docs-helpers.ts) so Node unit tests import them directly without hitting Vite's `virtual:` module scheme, while [`src/portal/docs-catalog.ts`](src/portal/docs-catalog.ts) binds `PORTAL_DOCS` from `virtual:thermite-portal-docs`.

[`PortalApp.tsx`](src/portal/PortalApp.tsx) syncs with URL hashes (`#/docs`, `#/docs/<slug>`, `#/api`, `#/api/<itemKey>`, `#/mcp`), renders bundled repository docs immediately, and loads `/v1/catalog.json` (plus `/v1/openapi.json` links) to power three tabs:

1. **Docs** ([`DocsView.tsx`](src/portal/DocsView.tsx), [`MarkdownDoc.tsx`](src/portal/MarkdownDoc.tsx)) — renders manifest-driven Diátaxis guides, package/plugin READMEs, and reference docs, displaying frontmatter `title` as `<h1>`, collapsing `<picture>` / image tags into zero-network caption badges, resolving relative `.md`, alias slugs, and `/api/` links in-app, with instant full-text search, copyable code blocks, and `"On this page"` TOC.
2. **API Reference** ([`ApiReference.tsx`](src/portal/ApiReference.tsx)) — groups endpoints using catalog `API_RESOURCE_GROUPS` metadata (labeling only true plugin namespaces with `(Plugin)`), with an interactive Try-It runner, auth mode selector, and request snippets.
3. **MCP Tools & Coverage** ([`McpMatrix.tsx`](src/portal/McpMatrix.tsx)) — live JSON-RPC 2.0 tester against `POST /mcp` (`initialize`, `tools/list`, `tools/call`) with `PolicyGrant` profile coverage.

## Scripts and development

Run from the repository root (see [Develop from source](../../docs/how-to/develop-from-source.md)):

```sh
npm run ui:dev        # Vite dev server on http://127.0.0.1:5173
npm run build:ui      # Build dist/index.html and dist/docs.html for Control
npm run ui:mockup     # Commit-pinned real-app patch mockup server on http://127.0.0.1:5175
npm run dev:portal    # In-process PGlite + JetStream playground on http://127.0.0.1:8800
npm run check:design  # Verify Magnesium boundaries and light/dark CSS token parity
npm run check:boundaries # Enforce Magnesium UI rules and virtual module allowlist
npm run typecheck     # Typecheck @thermite/ui alongside all workspace packages
```

Run `npm run build:ui` before `npm run dev:portal` so Control serves both `/` and `/docs` from `packages/ui/dist/`.
