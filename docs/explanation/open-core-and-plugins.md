---
title: Open-core model and plugin boundaries
description: Why Thermite puts optional capabilities in plugins with zero idle cost, how Community (Apache-2.0) compares with Pro and Enterprise tiers, and how plugins isolate state in PostgreSQL schemas.
diataxis: explanation
---

Research tools bloat quickly when every hardware vendor, cloud provider, identity system, and analytics workflow gets bolted into one core daemon. Thermite draws two clear architectural boundaries instead: **Core vs. Plugins** (engineering separation) and **Community vs. Pro / Enterprise** (licensing separation built on the exact same plugin seams).

## The Core vs. Plugin rule

Default placement for any optional capability in Thermite is a plugin rather than Core. Core holds strictly three things:

1. **What every campaign run needs:** the Sans-I/O state machine and circuit breakers, statistical judging, worktree/wall isolation, PostgreSQL 18 event record, NATS JetStream bus, single `CORE_ACTIONS` Door, and the Magnesium Web UI / Portal.
2. **What plugins plug into:** `PluginApi`, `PluginHost`, `PLUGIN_UI_SLOTS`, `KbPluginHooks`, `CampaignPlugin`, `JudgePlugin`, `DevicePlugin`, `ComputePlugin`, `WallPlugin`, `AuthPlugin`, `RuntimeArtifactProvider`, and `t.registerHook`.
3. **Bundled default-on core capabilities:** `git-sync`, `nats`, `dashboards`, `notebooks`, `thermy`, and `web` — all implemented on `PluginApi` themselves so plugin seams stay battle-tested by Thermite's own features.

### Zero idle cost when disabled

An unused or disabled plugin must cost:

- **`0` background processes**
- **`0` timers**
- **`0` PostgreSQL tables**
- **`0` initial UI bundle bytes**

When a plugin is enabled, any persistent state lives strictly inside its own isolated PostgreSQL schema (`plugin_<name>`, created via `createPluginSql` with confined `search_path`) rather than core migrations. Unloading or disabling a plugin tears down its hooks, routes, sockets, and background tasks cleanly without destabilizing Core.

**The trade-off:** Keeping optional features behind typed plugin seams requires maintaining stable manifest, SQL, UI-slot, and action contracts — slightly more design work upfront than calling internal Control helpers directly. In return, a single-user CPU installation pays zero runtime or memory overhead for RunPod, WireGuard, ROCm, or semantic vector embeddings it never enables.

## Community (Apache-2.0) vs. Pro and Enterprise

Thermite's entire autoresearch harness is open source under **Apache-2.0**. Commercial extensions are listed transparently in [`plugins/commercial.json`](../../plugins/commercial.json) (surfaced in **Setup › Plugins** with **Pro** or **Enterprise** badges); their implementation source lives outside the public repository, and they attach exclusively through the same public `PluginApi` seams available to open-source plugins.

| Tier | Target user | Included capabilities / plugins |
| --- | --- | --- |
| **Community (OSS Apache-2.0)** | Individual researchers, labs, and OSS teams | Full Control plane & unlimited hardware runners; `hill_climb`, `goal`, and `research` modes; statistical judging, A/A calibration, and held-out suites; all bundled core plugins (`thermy`, `notebooks`, `web`, `git-sync`, `nats`, read-only starter `dashboards`); all open-source `plugins/*` (P2P WebRTC, WireGuard/Tailscale, SSH, RunPod, ROCm, Vulkan, Semantic KB, PDF/DOCX ingest, ML Models, Skills/MCP, CSS themes); **Explorer** with saved views and JSONL/CSV export up to `1,000` rows per request (metadata without full LLM payload export). |
| **Pro** | Small teams & power users | **`auth-users`** — multi-user workspace accounts, team roles, and per-user Thermy thread, inbox, and memory isolation.<br>**`dashboards-pro`** — provides `dashboards.editable` to create, edit, duplicate, and share custom 12-column telemetry dashboards on top of Core Dashboards.<br>**`distill-sft`** — provides `explorer.bulk_export` and `distill.sft` for Judge-verified SFT trajectories and DPO preference pairs (JSONL and Parquet with secret/PII redaction) plus `50,000`-row Explorer exports with `--include-payloads`. |
| **Enterprise** | Organizations with compliance & cluster scale | **`audit-siem`** — SIEM audit log streaming for Door and Thermy actions, org-wide permission ceilings, and team spend quotas.<br>**`auth-sso`** — enterprise OIDC and SAML 2.0 single sign-on, SCIM directory sync, and org-wide RBAC.<br>**`compute-k8s`** — provision, autoscale, and manage GPU and CPU Thermite runners on Kubernetes clusters with isolated job pods. |

## Why the licensing boundary sits on team, compliance, and dataset-export seams

Every single-operator scientific capability — running experiments, judging honestly, steering runs, using any local or cloud model, connecting heterogeneous GPUs, running interactive remote notebooks, and reading all core telemetry — stays 100% Apache-2.0 with no artificial run caps or crippled judges.

The Pro and Enterprise seams sit strictly where organizational scale, multi-user isolation, custom team BI dashboards, bulk dataset distillation (`50,000`-row LLM payload exports and SFT/DPO Parquet pipelines), enterprise SSO/SIEM compliance, and Kubernetes fleet orchestration begin. Keeping those features as standard plugins — rather than maintaining a closed-source fork of Control — ensures OSS contributors and commercial deployments run on the same core engine and security boundaries.

To see the full plugin contract and every extension seam, see [Plugin API and UI slots](../reference/plugin-api-and-slots.md) and [`plugins/README.md`](../../plugins/README.md).
