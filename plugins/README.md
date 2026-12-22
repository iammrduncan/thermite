# Thermite Plugins

Optional plugins that extend Thermite Control and thin hardware runners without adding dependencies, database tables, or runtime overhead to Core when disabled.

## Plugin catalog

### Networking

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`p2p-webrtc`](./p2p-webrtc/README.md) | Control, Runner, UI (`setup.section`, `compute.add_machine`) | `plugin_p2p_webrtc` | Runner-only WebRTC DataChannel P2P transport (`node-datachannel`) with stateless zero-data-relay signaling and mutual Noise/Ed25519 authentication. |
| [`net-wireguard`](./net-wireguard/README.md) | Control, Runner, UI (`setup.section`, `compute.add_machine`) | `plugin_net_wireguard` | CLI-assisted Tailscale inspection and least-privilege `/32` WireGuard peer configuration with zero bundled VPN binaries. |

### Knowledge Base

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`knowledge-semantic`](./knowledge-semantic/README.md) | Control (`KbPluginHooks`) | `plugin_knowledge_semantic` | Optional `pgvector` `halfvec` HNSW semantic search lane (`off`, `local`, or `remote` OpenAI-compatible embeddings) fused into Core RRF. |
| [`knowledge-ingest-pdf`](./knowledge-ingest-pdf/README.md) | Control (`KbPluginHooks`) | *(none)* | Isolated `-pgid` child-process PDF, HTML, XHTML, and DOCX text extractor with path confinement and archive limits. |

### Compute Providers

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`compute-ssh`](./compute-ssh/README.md) | Control (`ComputePlugin`) | *(none)* | Provision and enroll compute runners over OpenSSH with stdin-only token delivery and wall-proof verification. |
| [`compute-runpod`](./compute-runpod/README.md) | Control (`ComputePlugin`) | *(none)* | Provision and enroll RunPod GPU compute runners via GraphQL with WSS fallback transport and wall-proof enforcement. |

### Hardware Devices

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`device-rocm`](./device-rocm/README.md) | Runner (`DevicePlugin`) | *(none)* | AMD ROCm GPU device discovery, allocation, drain checks, and `-pgid` measurement via `rocm-smi` and `/dev/kfd`. |
| [`device-vulkan`](./device-vulkan/README.md) | Runner (`DevicePlugin`) | *(none)* | Vulkan GPU device discovery, allocation, and measurement supporting Linux DRM/Mesa and macOS MoltenVK. |

### Themes (CSS-Only Packs)

All CSS-only theme plugins harmonize orthogonally with Magnesium's three built-in surface styles (`Crisp`, default `Cozy`, and opt-in `Glass`) via pure `--cozy-*`, `--glass-*`, and `--scrollbar-*` custom properties (zero JavaScript, zero CSS-validator relaxations).

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`theme-cobalt`](./theme-cobalt/plugin.json) | Control + UI (`theme.css`) | *(none)* | Cool Blue Flame oxy-cobalt palette (`#0c5db9` / `#38b2f6`) with separated indigo working status and cool slate/obsidian surfaces for Light and Dark modes. |
| [`theme-dracula`](./theme-dracula/plugin.json) | Control + UI (`theme.css`) | *(none)* | Dracula dark and Alucard light theme pack (`plugin.json` + `theme.css`). |
| [`theme-high-contrast`](./theme-high-contrast/plugin.json) | Control + UI (`theme.css`) | *(none)* | WCAG AAA high-contrast surfaces, borders, and semantic colors for Light and Dark modes (explicitly locks opaque AAA rendering even when `Glass` is active). |
| [`theme-slate`](./theme-slate/plugin.json) | Control + UI (`theme.css`) | *(none)* | Cool blue-slate surfaces with crisp indigo accents for Light and Dark modes. |

### Themes (CSS + browser module)

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`theme-black-glass`](./theme-black-glass/README.md) | Control + UI (`theme.css`, `ui.js`) | `plugin_theme_black_glass` (empty) | Dark-only see-through black glass with bolder text. On the `Glass` surface a WebGL2 thermite burn runs behind the app, on the GPU of the machine showing the page. |

## How plugins integrate with Core

- **Manifest contract (`plugin.json`):** Every plugin declares `name`, `version`, `description`, `license`, and `extensions["com.usethermite"]` (`minThermite`, optional `control`, `runner`, `page`, `uiEntry`, `migrations`, `uiSlots`, `settings`, `needs`), validated by `PluginManifestSchema` in [`packages/core/src/plugin/manifest.ts`](../packages/core/src/plugin/manifest.ts).
- **Zero idle cost when disabled:** Core boots and runs campaigns with zero plugin tables, background workers, or UI bundles loaded until a plugin is explicitly enabled.
- **Database isolation:** Plugins that store state receive a scoped `PluginSql` from `createPluginSql(sql, name)` whose `search_path` is confined to `plugin_<name>` (hyphens replaced with underscores).
- **Door & policy parity:** Plugin actions registered with `definePluginAction` are gated by `PolicyGrant` capabilities (`<plugin>:read`, `<plugin>:manage`, `<plugin>:pair`) and exposed over REST, MCP, and dynamic CLI (`thermite plugin` / `/v1/catalog.json`) automatically.
- **Explicit endpoint auth (default-deny):** Every raw HTTP route (`t.route(...)`) and WebSocket (`t.socket(...)`) must declare an explicit `auth` policy (`"public" | "authenticated" | "owner" | { capability }`). Unannotated registrations fail closed (`403`), non-public plugin WebSockets enforce same-origin `Origin` checks, and `npm run check:boundaries` verifies both endpoint `auth` declarations and `package.json` dependency hygiene.
- **Campaign progress (`CampaignPlugin`):** Register backend campaign progress via `PluginApi.registerCampaign(c)` ([`packages/core/src/plugin/types.ts`](../packages/core/src/plugin/types.ts)) with a `mode` matching `CAMPAIGN_MODE_RE` (unique across external plugins; auto-removed on unload). Read-only `summarizeRun(ctx)` returns a flat, bounded `CampaignProgress` (`summary` ≤ 160 chars, `metrics` ≤ 24 keys, `items` ≤ 50) that Control validates, clamps, and fault-isolates into `runs.get` (`campaignProgress`) and `runs.list` / `thermite status` (`progressSummary`) across REST, MCP, CLI, and UI; plugins shipping zero frontend JS render automatically via `<GenericRunSummaryFallback>`.
- **Bounded UI slots:** Plugins with `uiEntry` (`/v1/plugins/<name>/...`) serve browser ESM modules that mount into the 8 declared slots (`PLUGIN_UI_SLOTS`) via `window.__THERMITE_PLUGIN_RUNTIME__`. For campaign views, `run.summary.main` is a mode-scoped 1-of-1 slot in Run Workspace › `Summary`: external plugins register with `campaignMode` at default `order: 100` to override built-in `hill_climb` / `goal` / `research` views (`order: 1000`), and execute inside `PluginErrorBoundary` with automatic fallback to the built-in view or `<GenericRunSummaryFallback>` on render error or unload.
- **Runner resolution:** `loadRunnerPluginModule(slug)` loads `./runner` adapters from `THERMITE_PLUGINS_DIR` when set, or falls back to the repository `plugins/<slug>/` directory and `@thermite/plugin-<slug>/runner`.

## Testing plugins

Run all plugin unit tests and typecheck every plugin `tsconfig.json` from the repository root:

```sh
node scripts/test.mjs 'plugins/*/tests/*.test.ts'
npm run typecheck
npm run check:boundaries
```

To run an individual plugin's tests:

```sh
node scripts/test.mjs plugins/<name>/tests/*.test.ts
```
