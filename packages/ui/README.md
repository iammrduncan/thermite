# `@thermite/ui`

Thin React 19, Vite 8, and Tailwind CSS 4 web application for Thermite Control, built on `@iammrduncan/magnesium` ([`packages/design-system`](../design-system/README.md)). It consumes only the browser-safe `@thermite/core/client` client, same-origin Control HTTP routes, and Server-Sent Events (`/v1/runs/:runId/live`), with WebSocket proxying for `/nats` in dev mode and zero UI-only backdoors.

Theme CSS imports `@iammrduncan/magnesium/theme/base.css` and `@iammrduncan/magnesium/theme/thermite.css` ([`src/index.css`](src/index.css)). Thermite brand marks (`Mark`, `Thermy`) live in [`src/brand/`](src/brand/index.ts), and CSP nonces are initialized via `takePageNonce()` in both HTML entrypoints.

## Client and transport boundary

- [`src/app/api.ts`](src/app/api.ts) creates a single `ThermiteClient` (`@thermite/core/client`) configured with `credentials: "same-origin"` for every `CORE_ACTIONS` call.
- Session, owner profile, provider, local host, and sample routes (`/v1/health`, `/v1/auth/*`, `/v1/providers/*`, `/v1/machines/local-host*`, `/v1/samples/matmul-cpu`) use same-origin JSON `fetch`.
- Live run traces open an `EventSource` on `/v1/runs/:runId/live` (`subscribeRunLive`); operator terminal input is sent through the `terminal.input` action.
- In dev mode ([`vite.config.ts`](vite.config.ts)), Vite proxies `/v1`, `/mcp`, and WebSocket `/nats` (`ws: true`) to `THERMITE_CONTROL_URL` (default `http://127.0.0.1:8800`).

## Navigation and screens

After authentication, [`src/App.tsx`](src/App.tsx) renders either the resumable 3-step **Onboarding** flow (`#/onboarding`: owner account bootstrap/sign-in, provider catalog + connectivity test, and 1-click `matmul-cpu` or custom YAML launch) or the main `Frame` with `5` core navigation areas plus the **Owner Profile** screen:

| View | Hash route | Source | Responsibility |
| --- | --- | --- | --- |
| **Home** | `#/home` | [`HomeView.tsx`](src/app/HomeView.tsx) | Setup readiness strip, open owner approval cards (`needs.list` / `needs.resolve`), and active runs. |
| **Compute** | `#/compute` | [`ComputeView.tsx`](src/app/ComputeView.tsx) | Enrolled machines, wall verification status, probed devices, local runner configuration, drain/retire actions, and the **Add machine** dialog (`compute.add_machine` slot). |
| **Knowledge** | `#/knowledge` | [`KnowledgeView.tsx`](src/app/KnowledgeView.tsx) | Shared and campaign collections, note/finding creation, and ranked full-text search (`kb.search`, transcripts excluded by default with an opt-in switch). |
| **Campaigns** | `#/campaigns`, `#/runs/:runId` | [`CampaignsView.tsx`](src/app/CampaignsView.tsx), [`RunView.tsx`](src/app/RunView.tsx) | Campaign YAML creation, `matmul-cpu` loader, `campaigns.dry_run`, and run tabs (`Summary`, `Live trace` SSE + `terminal.input`, `Attempts`, `Results` with `thermite pull`). |
| **Setup** | `#/setup`, `#/setup/:section` | [`SetupView.tsx`](src/app/SetupView.tsx) | `SettingsShell` with `Providers`, `Git`, `Policy tokens`, `Plugins`, and `System` tabs (`setup.section` slot). |
| **Profile** | `#/profile` | [`ProfileView.tsx`](src/app/ProfileView.tsx) | Owner profile photo (`160x160` cropped WebP/PNG avatar), display name, sign-in username (`GET` / `PATCH /v1/auth/profile`), password rotation (`POST /v1/auth/password`), and session sign-out. |

The sidebar footer provides light/dark theme switching, an external link to `/docs` (`Docs & API`), and the owner account bar (`NavAccount`) linking to `#/profile` with a dedicated sign-out button.

## Plugin UI bridge

[`src/app/plugin-bridge.ts`](src/app/plugin-bridge.ts) installs a frozen, non-writable, non-configurable `window.__THERMITE_PLUGIN_RUNTIME__` object sharing `version`, `React`, `ReactDOM`, `magnesium` (`parts`, `primitives`), and `client`:

- **Tabs:** `registerTab(spec)` / `unregisterTab(id)` / `getTabs()` add sidebar navigation items rendered at `#/plugins/:pluginId` inside a `PluginErrorBoundary`.
- **Slots:** `registerSlot(spec)` / `unregisterSlot(id)` / `getSlots(slot?)` / `usePluginSlots(slot)` extend `"setup.section"` (additional `SetupView` tabs) and `"compute.add_machine"` (custom content in the `ComputeView` **Add machine** dialog).
- **Dynamic loading:** Once authenticated, `App.tsx` calls `plugins.list` and loads each enabled plugin's `uiEntry` (starting with `/v1/plugins/`) via `loadModule(url)`. `loadModule` enforces same-origin `http:` / `https:` URLs under `/v1/plugins/` or `/assets/` and blocks path traversal (`..`, backslashes, malformed percent-encoding).

```js
const rt = window.__THERMITE_PLUGIN_RUNTIME__;
rt?.registerSlot({
  id: "example-panel",
  slot: "setup.section", // or "compute.add_machine"
  label: "Example",
  pluginName: "example-plugin",
  render: ({ client }) => rt.React.createElement("div", null, "Connected"),
});
```

## Docs, API & MCP Portal (`/docs`)

[`vite.config.ts`](vite.config.ts) builds two HTML entrypoints into `packages/ui/dist/`:

- `index.html` ([`src/main.tsx`](src/main.tsx)) — main web UI, served by Control at `/`.
- `docs.html` ([`src/portal/main.tsx`](src/portal/main.tsx)) — full **Docs, API & MCP** portal, served by Control at `/docs` with zero external CDN requests.

[`PortalApp.tsx`](src/portal/PortalApp.tsx) syncs with URL hashes (`#/docs`, `#/docs/<slug>`, `#/api`, `#/api/<itemKey>`, `#/mcp`), renders bundled repository docs immediately without waiting on Control's catalog, and loads `/v1/catalog.json` (plus `/v1/openapi.json` links) in the background to power three tabs:

1. **Docs** ([`DocsView.tsx`](src/portal/DocsView.tsx), [`MarkdownDoc.tsx`](src/portal/MarkdownDoc.tsx), [`docs-catalog.ts`](src/portal/docs-catalog.ts)) — full v1 repository documentation site (`Start Here`, `Architecture & Reference`, `Packages`, `Plugins`, `Project`) bundled via Vite `?raw` imports, with instant full-text search, safe pure-React Markdown rendering with copyable code blocks, in-portal relative link resolution, right-hand `"On this page"` TOC, and previous/next pagination.
2. **API Reference** ([`ApiReference.tsx`](src/portal/ApiReference.tsx)) — endpoint navigator, parameter/body Try-It runner, auth mode selector, and generated request snippets.
3. **MCP Tools & Coverage** ([`McpMatrix.tsx`](src/portal/McpMatrix.tsx)) — live JSON-RPC 2.0 tester against `POST /mcp` (`initialize`, `tools/list`, `tools/call`) with profile coverage summary.

Active bearer tokens are never rendered in the UI; custom tokens use masked inputs, and pre-seeded profile tokens load automatically only when Control exposes `/v1/dev/demo-tokens` in playground mode.

## Scripts and development

Run from the repository root:

```sh
npm run ui:dev        # Vite dev server on http://127.0.0.1:5173
npm run build:ui      # Build dist/index.html and dist/docs.html for Control
npm run dev:portal    # In-process PGlite + JetStream playground on http://127.0.0.1:8800
npm run check:design  # Verify Magnesium boundaries and light/dark CSS token parity
npm run typecheck     # Typecheck @thermite/ui alongside all workspace packages
```

Run `npm run build:ui` before `npm run dev:portal` so Control serves both `/` and `/docs` from `packages/ui/dist/`.
