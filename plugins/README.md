# Thermite Plugins

Plugins extend Thermite Control and thin hardware runners through the shared `PluginApi` contract without adding dependencies, database tables, or runtime overhead to Core when disabled. For the complete manifest schema, UI slot registry, and hook contracts, see [`docs/reference/plugin-api-and-slots.md`](../docs/reference/plugin-api-and-slots.md); to build a new plugin or CSS theme, see [`docs/how-to/author-a-plugin.md`](../docs/how-to/author-a-plugin.md).

## Bundled Control Plugins (`packages/control/src/plugins/`)

These plugins ship inside `@thermite/control` on the same `PluginApi` contract and isolated `plugin_<name>` schemas as external plugins:

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`thermy`](../packages/control/src/plugins/thermy/README.md) | Control (`core: true`), UI (`home.main`, `nav.item`, `shell.corner`, `setup.section`, `campaign.guided`) | `plugin_thermy` (+ `thermy_fxbot` DB) | Embedded Blue Flame AI research copilot (`@iammrduncan/fxbot-sdk`) with Morning Desk Home, Gmail-style Inbox, Workbench, `⌘J` overlay, Thermy Pages, `$skill` playbooks, and offline docs search. |
| [`web`](../packages/control/src/plugins/web/README.md) | Control (`AgentRoleExtension`, `teacher.before_round` hook), UI (`setup.section`, `campaign.advanced.section`) | `plugin_web` | SSRF-safe web search, Markdown URL fetch, and cited multi-source research across built-in, AI-native, SERP, and self-hosted backends with privacy-strict zero-key defaults. |
| [`dashboards`](../packages/control/src/plugins/dashboards/README.md) | Control (`core: true`), UI (`nav.item`) | `plugin_dashboards` | Telemetry dashboards with protected built-in starters, lazy Chart.js charts (`@iammrduncan/magnesium/charts`), Explorer drill-down, and Pro `dashboards.editable` extension seam. |
| [`nats`](../packages/control/src/plugins/nats/README.md) | Control, UI (`setup.section`) | `plugin_nats` | On-demand NATS & JetStream observability (`EVENTS`, `JOBS`, `LIVE`) and restart-persistent stream retention and scaling controls. |
| [`notebooks`](../packages/control/src/plugins/notebooks/README.md) | Control (`core: true`), Runner, UI (`nav.item`, `compute.machine.detail`, `run.header.action`) | `plugin_notebooks` | Interactive Jupyter Notebook 7 workbench and VS Code-compatible Jupyter Server API executing remote kernels over NATS JetStream. |
| [`git-sync`](../packages/control/src/plugins/git-sync/README.md) | Control | *(none)* | Champion Git auto-sync (`push`, `tag`, GitHub/GitLab/Gitea `pr`, `none`), on-demand remote pushes, and incremental `thermite pull` bundles. |

## External OSS Plugins (`plugins/`)

### Networking

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`p2p-webrtc`](./p2p-webrtc/README.md) | Control, Runner, UI (`setup.section`, `compute.add_machine`) | `plugin_p2p_webrtc` | Runner-only WebRTC DataChannel P2P transport (`node-datachannel`) with stateless zero-data-relay signaling and mutual Noise/Ed25519 authentication. |
| [`net-wireguard`](./net-wireguard/README.md) | Control, Runner, UI (`setup.section`, `compute.add_machine`) | `plugin_net_wireguard` | CLI-assisted Tailscale inspection and least-privilege `/32` WireGuard peer configuration with zero bundled VPN binaries. |

### Knowledge Base

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`knowledge-semantic`](./knowledge-semantic/README.md) | Control (`KbPluginHooks`), UI (`knowledge.toolbar`) | `plugin_knowledge_semantic` | Optional `pgvector` `halfvec` HNSW semantic search lane (`off`, `local`, or `remote` OpenAI-compatible embeddings) fused into Core RRF. |
| [`knowledge-ingest-pdf`](./knowledge-ingest-pdf/README.md) | Control (`KbPluginHooks`), UI (`knowledge.toolbar`) | *(none)* | Isolated `-pgid` child-process PDF, HTML, XHTML, and DOCX text extractor with path confinement and archive limits. |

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

### Artifacts & ML Models

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`machinelearning-models`](./machinelearning-models/README.md) | Control (`BootstrapExtension`, `ArtifactPrepTokenProvider`), Runner (`RuntimeArtifactProvider`), UI (`nav.item`, `runtime.artifacts`, `compute.machine.summary`, `compute.machine.detail`, `setup.section`) | `plugin_machinelearning_models` | Pinned Hugging Face and URL model provisioning with SHA-256 verification, gated token brokering, and `container_volume` / `runner_host` local discovery (`$HF_HOME`, Ollama, safetensors/GGUF). |

### Agent Extensions

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`skills-mcp`](./skills-mcp/README.md) | Control (`AgentRoleExtension`), UI (`setup.section`, `campaign.advanced.section`) | `plugin_skills_mcp` | Default-OFF catalog of static non-executable `SKILL.md` ZIP packages and read-only external HTTP/stdio MCP servers with fail-closed per-tool allowlists and Core Trust-Wall role gating. |

### Themes (CSS-Only Packs)

All CSS-only theme plugins harmonize orthogonally with Magnesium's three built-in surface styles (`Crisp`, default `Cozy`, and opt-in `Glass`) via pure `--cozy-*`, `--glass-*`, and `--scrollbar-*` custom properties (zero JavaScript, zero CSS-validator relaxations).

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`theme-cobalt`](./theme-cobalt/README.md) | Control + UI (`theme.css`) | *(none)* | Cool Blue Flame oxy-cobalt palette (`#0c5db9` / `#38b2f6`) with separated indigo working status and cool slate/obsidian surfaces for Light and Dark modes. |
| [`theme-dracula`](./theme-dracula/README.md) | Control + UI (`theme.css`) | *(none)* | Dracula dark and Alucard light theme pack (`plugin.json` + `theme.css`). |
| [`theme-high-contrast`](./theme-high-contrast/README.md) | Control + UI (`theme.css`) | *(none)* | WCAG AAA high-contrast surfaces, borders, and semantic colors for Light and Dark modes (explicitly locks opaque AAA rendering even when `Glass` is active). |
| [`theme-slate`](./theme-slate/README.md) | Control + UI (`theme.css`) | *(none)* | Cool blue-slate surfaces with crisp indigo accents for Light and Dark modes. |

### Pro & Enterprise Plugins (Commercial Catalog)

Commercial plugin entries are declared in [`plugins/commercial.json`](./commercial.json) (merged into `plugins/registry.json`) so **Setup › Plugins** surfaces them with **Pro** or **Enterprise** badges and no direct OSS install button. No commercial plugin source lives in this open-source repository.

| Plugin | Tier | Extension seam / provides | Summary |
| --- | --- | --- | --- |
| `auth-users` | Pro | `AuthPlugin` (`auth.provider`, `auth.multi_user`) | Multi-user workspace accounts, team roles, and per-user Thermy thread, inbox, and memory isolation. |
| `dashboards-pro` | Pro | `dashboards.editable` | Create, edit, and share custom 12-column telemetry dashboards and widgets on top of core Dashboards. |
| `distill-sft` | Pro | `explorer.bulk_export`, `distill.sft` | Export Judge-verified SFT trajectories and DPO preference pairs (JSONL/Parquet with secret and PII redaction) plus 50k-row Explorer exports with LLM payloads. |
| `audit-siem` | Enterprise | `audit.siem`, `policy.org_ceilings`, `spend.quotas` | SIEM audit log streaming for Door and Thermy actions, org-wide permission ceilings, and team spend quotas. |
| `auth-sso` | Enterprise | `AuthPlugin` (`auth.provider`, `auth.sso`, `auth.rbac`) | Enterprise OIDC and SAML 2.0 single sign-on, SCIM directory sync, and org-wide role-based access control. |
| `compute-k8s` | Enterprise | `ComputePlugin` (`compute.k8s`) | Provision, autoscale, and manage GPU and CPU Thermite runners on Kubernetes clusters with isolated job pods. |

## How plugins integrate with Core

- **Manifest contract (`plugin.json`):** Every plugin declares `name`, `version`, `description`, `license`, and `extensions["com.usethermite"]` (`minThermite`, optional `control`, `runner`, `page`, `css`, `theme`, `ui`, `uiEntry`, `migrations`, `uiSlots`, `settings`, `needs`, `provides`), validated by `PluginManifestSchema` in [`packages/core/src/plugin/manifest.ts`](../packages/core/src/plugin/manifest.ts).
- **Zero idle cost when disabled:** Core boots and runs campaigns with zero plugin tables, background workers, or UI bundles loaded until a plugin is explicitly enabled.
- **Database isolation:** Plugins that store state receive a scoped `PluginSql` from `createPluginSql(sql, name)` whose `search_path` is confined to `plugin_<name>` (hyphens replaced with underscores).
- **Door & policy parity:** Plugin actions registered with `definePluginAction` are gated by `PolicyGrant` capabilities (such as `<plugin>:read`, `<plugin>:write`, `<plugin>:manage`, or `<plugin>:pair`) and exposed over REST, MCP, and dynamic CLI (`thermite plugin` / `/v1/catalog.json`; see [`docs/reference/api-mcp-cli.md`](../docs/reference/api-mcp-cli.md)) automatically.
- **Mandatory endpoint `auth` annotations (default-deny):** Every raw HTTP route (`t.route(...)`) and WebSocket (`t.socket(...)`) must declare an explicit `auth` policy (`"public" | "authenticated" | "owner" | { capability }`). Unannotated registrations fail closed (`403`), non-public plugin WebSockets enforce same-origin `Origin` checks, and `npm run check:boundaries` verifies both endpoint `auth` declarations and `package.json` dependency hygiene.
- **Lifecycle hooks (`t.registerHook`):** Plugins can subscribe to bounded, fail-open lifecycle hooks (`run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`; see [`packages/core/src/plugin/hooks.ts`](../packages/core/src/plugin/hooks.ts)) with deterministic priority ordering (`priority` ASC, registration order ASC), per-hook timeouts (`1..60000 ms`, default `5000 ms`), and scrubbed prompt injection capped at `4 KiB` UTF-8. Hooks are unregistered automatically on plugin unload.
- **Campaign progress (`CampaignPlugin`):** Register backend campaign progress via `PluginApi.registerCampaign(c)` ([`packages/core/src/plugin/types.ts`](../packages/core/src/plugin/types.ts)) with a `mode` matching `CAMPAIGN_MODE_RE` (unique across external plugins; auto-removed on unload). Read-only `summarizeRun(ctx)` returns a flat, bounded `CampaignProgress` (`summary` ≤ 160 chars, `metrics` ≤ 24 keys, `items` ≤ 50) that Control validates, clamps, and fault-isolates into `runs.get` (`campaignProgress`) and `runs.list` / `thermite status` (`progressSummary`) across REST, MCP, CLI, and UI; plugins shipping zero frontend JS render automatically via `<GenericRunSummaryFallback>`.
- **Bounded UI slots (`PLUGIN_UI_SLOTS`):** Plugins with `uiEntry` (`/v1/plugins/<name>/...`) serve browser ESM modules that mount into the declared UI slots (documented in [`docs/reference/plugin-api-and-slots.md`](../docs/reference/plugin-api-and-slots.md)) via `window.__THERMITE_PLUGIN_RUNTIME__`. For campaign views, `run.summary.main` is a mode-scoped 1-of-1 slot in Run Workspace › `Summary`: external plugins register with `campaignMode` at default `order: 100` to override built-in `hill_climb` / `goal` / `research` views (`order: 1000`), and execute inside `PluginErrorBoundary` with automatic fallback to the built-in view or `<GenericRunSummaryFallback>` on render error or unload.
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
