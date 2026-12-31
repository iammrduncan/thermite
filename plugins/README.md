# Thermite Plugins

Plugins extend Thermite Control and thin hardware runners with zero idle overhead when disabled: unused plugins create zero background processes, zero timers, zero database tables, and zero UI bundle bytes.

- **Install & manage plugins:** See [Manage plugins, surface styles, themes, and avatars](../docs/how-to/manage-plugins-and-themes.md).
- **Licensing & open-core boundaries:** See [Open-core model and plugin boundaries](../docs/explanation/open-core-and-plugins.md).
- **Build your own plugin or theme:** See [Author a Thermite plugin](../docs/how-to/author-a-plugin.md) and the [Plugin API, manifest schema, and UI slots reference](../docs/reference/plugin-api-and-slots.md).

## Managing plugins

Manage installed and available plugins from **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
# List installed plugins and enabled state
thermite plugins list --json

# Install an optional plugin (manifest secret:true settings are sealed automatically)
thermite plugins install --source <slug> --json

# Enable or disable a bundled or optional plugin
thermite plugins set-enabled <slug> --enabled true --json

# Discover actions exposed by currently enabled plugins
thermite plugin list
```

## Bundled Control plugins (enabled by default)

These Apache-2.0 plugins ship with Thermite Control on the same plugin contract and isolated PostgreSQL schemas as external plugins, and can be disabled individually in **Setup › Plugins**:

| Plugin | Surfaces | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`thermy`](../packages/control/src/plugins/thermy/README.md) | Control UI (`Morning Desk Home`, `Inbox`, `Workbench`, `⌘J` overlay, `Campaign Setup Studio`, `Setup › Thermy`), REST, MCP, CLI | `plugin_thermy` (+ `thermy_fxbot` DB) | Embedded Blue Flame AI research copilot with autonomous ASD-STE100 Inbox and Morning Desk briefings (with deterministic fallback), escalation triage, `$skill` playbooks, Thermy Pages, and offline docs search. |
| [`web`](../packages/control/src/plugins/web/README.md) | Control UI (`Setup › Web`, campaign overrides), Agent tools, REST, MCP, CLI | `plugin_web` | SSRF-safe web search, Markdown URL fetching, and multi-source research across built-in, AI-native, SERP, and self-hosted backends with privacy-strict zero-key defaults. |
| [`dashboards`](../packages/control/src/plugins/dashboards/README.md) | Control UI (`Dashboards`), REST, MCP, CLI | `plugin_dashboards` | Protected starter telemetry dashboards (LLM spend, run reliability, GPU utilization), lazy-loaded charts, and Explorer drill-down. |
| [`nats`](../packages/control/src/plugins/nats/README.md) | Control UI (`Setup › NATS Bus`), REST, MCP, CLI | `plugin_nats` | On-demand NATS & JetStream observability (`EVENTS`, `JOBS`, `LIVE`) and restart-persistent stream retention and scaling controls. |
| [`notebooks`](../packages/control/src/plugins/notebooks/README.md) | Control UI (`Notebooks`, Run/Machine hooks), Runner, Jupyter Server API, REST, MCP, CLI | `plugin_notebooks` | Interactive Jupyter Notebook 7 workbench and VS Code-compatible Jupyter Server API running isolated Python kernels on remote runners over NATS. |
| [`git-sync`](../packages/control/src/plugins/git-sync/README.md) | Control, REST, MCP, CLI | *(none)* | Champion Git delivery (`push`, `tag`, GitHub/GitLab/Gitea `pr`, `none`), on-demand remote pushes, and incremental `thermite pull` bundles. |

## Optional community plugins (Apache-2.0 / MIT)

Install optional plugins from **Setup › Plugins** or `thermite plugins install --source <slug>`, or enable runner-side device plugins via `thermite join --device-plugin <slug>`. Runner-side artifact provider plugins (such as `machinelearning-models`) auto-enable on fresh joins via `machines.enroll` `recommendedArtifactPlugins` when staged on disk (override with `--artifact-plugin <slug>` or `--no-artifact-plugins`) and toggle live on enrolled machines in **Compute › Machine Detail** or `thermite machines set-artifact-plugins` ([Configure runtimes and artifacts](../docs/how-to/configure-runtimes-and-artifacts.md)).

### Networking

| Plugin | Where it runs | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`p2p-webrtc`](./p2p-webrtc/README.md) | Control + Runner + UI (`Setup › P2P Runners`, `Add machine`) | `plugin_p2p_webrtc` | Runner-only WebRTC DataChannel P2P transport with stateless zero-data-relay signaling and mutual Noise/Ed25519 auth. |
| [`net-wireguard`](./net-wireguard/README.md) | Control + Runner + UI (`Setup › WireGuard & Tailscale`, `Add machine`) | `plugin_net_wireguard` | CLI-assisted Tailscale inspection and least-privilege `/32` WireGuard peer configuration with zero bundled VPN binaries. |

### Knowledge Base

| Plugin | Where it runs | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`knowledge-semantic`](./knowledge-semantic/README.md) | Control + UI (`Knowledge` toolbar), REST, MCP, CLI | `plugin_knowledge_semantic` | Optional `pgvector` `halfvec` HNSW semantic search lane (`off`, `local`, or `remote` OpenAI-compatible embeddings) fused into Core search. |
| [`knowledge-ingest-pdf`](./knowledge-ingest-pdf/README.md) | Control + UI (`Knowledge` toolbar) | *(none)* | Isolated `-pgid` child-process PDF, HTML, XHTML, and DOCX text extractor with path confinement and archive limits. |

### Compute providers

| Plugin | Where it runs | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`compute-ssh`](./compute-ssh/README.md) | Control, REST, MCP, CLI | *(none)* | Discover, preflight, enroll, and remove compute runners over OpenSSH with stdin-only token delivery and wall-proof verification. |
| [`compute-runpod`](./compute-runpod/README.md) | Control, REST, MCP, CLI | *(none)* | Provision, enroll, and terminate on-demand RunPod GPU runner pods via GraphQL with WebSocket NATS transport and automatic wall-proof enforcement. |

### Hardware devices

| Plugin | Where it runs | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`device-rocm`](./device-rocm/README.md) | Runner | *(none)* | AMD ROCm GPU discovery, exclusive allocation, drain checks, telemetry, and `-pgid` measurement via `/dev/kfd` and `rocm-smi`. |
| [`device-vulkan`](./device-vulkan/README.md) | Runner | *(none)* | Vulkan GPU discovery, exclusive allocation, drain checks, and `-pgid` measurement for Linux DRM/Mesa and macOS MoltenVK. |

### Artifacts & ML models

| Plugin | Where it runs | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`machinelearning-models`](./machinelearning-models/README.md) | Control + Runner + UI (`Models`, `Setup › ML Models`, Machine & Campaign pickers), REST, MCP, CLI | `plugin_machinelearning_models` | Pinned Hugging Face and URL model provisioning with SHA-256 verification, gated token brokering, and read-only `:ro` weight mounts for offline containers. |

### Agent extensions

| Plugin | Where it runs | Postgres schema | Summary |
| --- | --- | --- | --- |
| [`skills-mcp`](./skills-mcp/README.md) | Control + UI (`Setup › Skills & MCP`, campaign overrides), REST, MCP, CLI | `plugin_skills_mcp` | Default-OFF catalog of static non-executable `SKILL.md` packages and read-only external HTTP/stdio MCP servers with fail-closed per-tool allowlists. |

### CSS-only theme packs

All theme packs here compose cleanly across Magnesium's three surface styles (`Cozy`, `Glass`, and `Crisp`) with zero JavaScript, zero database tables, and strict CSS sanitization (`<= 64 KiB`, token-only custom properties):

| Plugin | License | Summary |
| --- | --- | --- |
| [`theme-cobalt`](./theme-cobalt/README.md) | Apache-2.0 | Cool Blue Flame oxy-cobalt palette with indigo working status and cool slate/obsidian surfaces (Light & Dark). |
| [`theme-dracula`](./theme-dracula/README.md) | MIT | Dracula dark and Alucard light theme pack built on the official Dracula palette. |
| [`theme-high-contrast`](./theme-high-contrast/README.md) | Apache-2.0 | WCAG AAA high-contrast surfaces, borders, thicker icons, and locked opaque rendering (Light & Dark). |
| [`theme-slate`](./theme-slate/README.md) | Apache-2.0 | Cool blue-slate surfaces with crisp indigo accents (Light & Dark). |

A theme plugin may instead draw behind the app with browser JavaScript. It declares `"gpuEffect": true`, so **Setup › Appearance** marks it **Canvas / GPU effect**, and hands its teardown to `registerCleanup()`; see [Author a plugin](../docs/how-to/author-a-plugin.md).

## Pro & Enterprise plugins (commercial catalog)

Commercial self-hosted plugins are listed in [`plugins/commercial.json`](./commercial.json) so **Setup › Plugins** displays them with **Pro** or **Enterprise** badges. Their source is distributed separately from this open-source repository; see [Open-core model and plugin boundaries](../docs/explanation/open-core-and-plugins.md).

| Plugin | Tier | Summary |
| --- | --- | --- |
| `auth-users` | Pro | Multi-user workspace accounts, team roles, and per-user Thermy thread, inbox, and memory isolation. |
| `dashboards-pro` | Pro | Create, edit, and share custom 12-column telemetry dashboards on top of bundled Dashboards. |
| `distill-sft` | Pro | Export Judge-verified SFT trajectories and DPO preference pairs (JSONL/Parquet with secret/PII redaction) plus 50k-row Explorer exports. |
| `audit-siem` | Enterprise | SIEM audit log streaming for Door and Thermy actions, org-wide permission ceilings, and team spend quotas. |
| `auth-sso` | Enterprise | Enterprise OIDC and SAML 2.0 single sign-on, SCIM directory sync, and org-wide role-based access control. |
| `compute-k8s` | Enterprise | Provision, autoscale, and manage GPU and CPU Thermite runners on Kubernetes clusters with isolated job pods. |

## Security & isolation guarantees

- **Isolated PostgreSQL schemas:** Stateful plugins receive a confined `plugin_<name>` PostgreSQL schema (`search_path` restricted) and never modify Core tables. A plugin that declares `"database": false` gets no schema and no SQL access.
- **Automatic secret sealing:** Manifest settings marked `secret: true` are encrypted with AES-256-GCM into Control's sealed secrets store and stripped from plaintext plugin settings automatically.
- **Unified `PolicyGrant`, Thermy opt-in, & default-deny endpoints:** Plugin actions appear automatically across REST, policy-filtered MCP, and `thermite plugin` (see the [API, MCP & CLI reference](../docs/reference/api-mcp-cli.md)). Interactive Thermy sessions auto-expose optional plugin read-only actions (`mcp.readOnly: true`, unless `thermy.exposed: false`) and expose mutating plugin actions only on explicit `ActionDef.thermy.exposed: true` opt-in (default-deny), intersected with `callerGrant` and hot-synced live without restarting Control ([Plugin API reference](../docs/reference/plugin-api-and-slots.md#action-metadata-for-thermy-actiondefthermy)). Every plugin HTTP route and WebSocket requires an explicit auth policy, and internal `run_worker`/`run_advisor` agents are structurally denied (`403 FORBIDDEN`).
