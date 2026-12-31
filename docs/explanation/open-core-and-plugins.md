---
title: Open-core model and plugin boundaries
description: Why Thermite puts optional capabilities in plugins with zero idle cost, how Community (Apache-2.0) compares with self-hosted Pro and Enterprise plugins, and how licensing, upgrades, and schema isolation work.
diataxis: explanation
---

Research tools bloat quickly when every hardware vendor, cloud provider, identity system, and analytics workflow gets bolted into one core daemon. Thermite draws two clear architectural boundaries instead: **Core vs. Plugins** (engineering separation) and **Community vs. Pro / Enterprise** (licensing separation built on the exact same self-hosted plugin seams).

## The Core vs. Plugin rule

Default placement for any optional capability in Thermite is a plugin rather than Core. Core holds strictly three things:

1. **What every campaign run needs:** the Sans-I/O state machine and circuit breakers, statistical judging, worktree/wall isolation, PostgreSQL 18 event record, NATS JetStream bus, single `CORE_ACTIONS` Door, and the Magnesium Web UI / Portal.
2. **What plugins plug into:** `PluginApi`, `PluginHost`, `PLUGIN_UI_SLOTS`, `KbPluginHooks`, `CampaignPlugin`, `JudgePlugin`, `DevicePlugin`, `ComputePlugin`, `WallPlugin`, `AuthPlugin`, `RuntimeArtifactProvider`, `t.registerHook`, and `t.registerEventReactor`.
3. **Bundled default-on core capabilities:** `git-sync`, `nats`, `dashboards`, `notebooks`, `thermy`, and `web` — all implemented on `PluginApi` themselves so plugin seams stay battle-tested by Thermite's own features.

### Zero idle cost when disabled

An unused or disabled plugin must cost:

- **`0` background processes**
- **`0` timers**
- **`0` PostgreSQL tables**
- **`0` initial UI bundle bytes**

When a plugin is enabled, any persistent state lives strictly inside its own isolated PostgreSQL schema (`plugin_<name>`, created via `createPluginSql` with confined `search_path`) rather than core migrations — and stateless plugins can declare `"database": false` in `plugin.json` so Control creates no schema and rejects `t.sql`. Unloading or disabling a plugin tears down its hooks, routes, sockets, background tasks, and registered browser cleanups (`registerCleanup`) cleanly without destabilizing Core.

**The trade-off:** Keeping optional features behind typed plugin seams requires maintaining stable manifest, SQL, UI-slot, and action contracts — slightly more design work upfront than calling internal Control helpers directly. In return, a single-user CPU installation pays zero runtime or memory overhead for RunPod, WireGuard, ROCm, or semantic vector embeddings it never enables.

## Community (Apache-2.0) vs. Pro and Enterprise

Thermite's entire autoresearch harness is open source under **Apache-2.0** and is **free to self-host at any company size or annual revenue**. Commercial extensions are **100% self-hosted plugins** running on your own Control plane — there is no Thermite-hosted SaaS requirement, and zero experiment data, code, prompts, or credentials ever leave your VPC to Thermite servers.

Commercial extensions are cataloged transparently in [`plugins/commercial.json`](../../plugins/commercial.json) (surfaced in **Setup › Plugins** with **Pro** or **Enterprise** badges); their implementation source lives outside the public repository, and they attach exclusively through the same public `PluginApi` seams available to open-source plugins.

| Tier | Eligibility & target user | Included capabilities / plugins |
| --- | --- | --- |
| **Community (Apache-2.0)** | Free at any company revenue — individual researchers, labs, startups, and enterprises | Full Control plane & unlimited hardware runners; `hill_climb`, `goal`, and `research` modes; statistical judging, A/A noise calibration, interleaved A/B + B/A timing, and held-out suites; all bundled core plugins (`thermy`, `notebooks`, `web`, `git-sync`, `nats`, read-only starter `dashboards`); all open-source `plugins/*` (P2P WebRTC, WireGuard/Tailscale, SSH, RunPod, ROCm, Vulkan, Semantic KB, PDF/DOCX ingest, ML Models, Skills/MCP, CSS themes); **Explorer** with saved views and JSONL/CSV export up to `1,000` rows per request (metadata without full LLM payload export). |
| **Pro** | Teams with **under $10M annual revenue** | **`auth-users`** — multi-user workspace accounts, team roles, and per-user Thermy thread, inbox, and memory isolation.<br>**`dashboards-pro`** — provides `dashboards.editable` to create, edit, duplicate, and share custom 12-column telemetry dashboards on top of Core Dashboards.<br>**`distill-sft`** — provides `explorer.bulk_export` and `distill.sft` for Judge-verified SFT trajectories and DPO preference pairs (JSONL and Parquet with secret/PII redaction) plus `50,000`-row Explorer exports with `--include-payloads`. |
| **Enterprise** | Organizations at `$10M+` annual revenue, or teams requiring compliance & cluster scale | Everything in Pro, plus:<br>**`audit-siem`** — SIEM audit log streaming (Splunk HEC, Datadog, HMAC-signed webhooks) for Door and Thermy actions, org-wide permission ceilings, and team spend quotas.<br>**`auth-sso`** — enterprise OIDC and SAML 2.0 single sign-on, SCIM 2.0 directory sync, and org-wide RBAC.<br>**`compute-k8s`** — provision, autoscale, and manage GPU and CPU Thermite runners on Kubernetes clusters with hardened, isolated job pods. |

## Self-hosted commercial lifecycle: install, air-gapped licensing, upgrades, and lapse

Because Pro and Enterprise features ship as standard self-hosted plugins rather than a separate closed-source fork of Control, operational boundaries stay predictable across upgrades and restricted networks:

- **100% self-hosted inside your VPC:** Commercial plugins execute inside your own `thermite-control` process and store plugin metadata in their own confined PostgreSQL schema (`plugin_<name>`). Your repositories, model calls, audit streams, and exported training sets never traverse Thermite infrastructure. See [Security and isolation model](./security-and-isolation.md) for how Control walls, runner walls, and sealed secrets enforce isolation.
- **Installation & persistence across Compose updates:** Commercial plugins are delivered as signed, versioned plugin packages mounted into Control's persistent plugins directory (or a persistent Docker Compose volume alongside `/opt/thermite`) and enabled in **Setup › Plugins**. Because the plugin packages live on persistent storage outside the Control container image, they stay intact across `thermite update` and Compose image rollouts (checked against `minThermite` compatibility on startup; see [Backup, update, and operate](../how-to/backup-update-and-operate.md)).
- **License activation & air-gapped / offline compatibility:** Commercial licenses use cryptographically signed license files verified locally by Control with **zero required outbound phone-home calls**. Pro and Enterprise deployments operate cleanly in fully air-gapped VPCs with `offlineMode: true`.
- **Upgrading Community to Pro preserves all existing state:** Attaching Pro plugins (`auth-users`, `dashboards-pro`, `distill-sft`) to an existing Community Control instance operates directly on your existing PostgreSQL 18 database. Your existing owner account, campaigns, runs, attempts, verdicts, Knowledge Base collections, sealed credentials, and enrolled runners remain intact in place with no data export or re-import required.
- **Non-destructive behavior if a license lapses:** If a commercial license expires, commercial write and management capabilities pause cleanly (for example, new team account creation, dashboard edits, SIEM dispatch, or `50,000`-row payload exports), while each plugin's isolated PostgreSQL schema (`plugin_<name>`) is **preserved read-only** — zero data is deleted, saved dashboards and historical records remain intact, and core Apache-2.0 Community operation continues uninterrupted.

## Why the licensing boundary sits on team, compliance, and dataset-export seams

Every single-operator scientific capability — running experiments, judging honestly, steering runs, using any local or cloud model, connecting heterogeneous GPUs, running interactive remote notebooks, and reading all core telemetry — stays 100% Apache-2.0 with no artificial run caps or crippled judges.

The Pro and Enterprise seams sit strictly where organizational scale, multi-user isolation, custom team BI dashboards, bulk dataset distillation (`50,000`-row LLM payload exports and SFT/DPO Parquet pipelines), enterprise SSO/SIEM compliance, and Kubernetes fleet orchestration begin. Keeping those features as standard self-hosted plugins — rather than maintaining a closed-source fork of Control — ensures OSS contributors and commercial deployments run on the same core engine and security boundaries.

To see the full plugin contract and every extension seam, see [Plugin API and UI slots](../reference/plugin-api-and-slots.md), [Security and isolation model](./security-and-isolation.md), and [`plugins/README.md`](../../plugins/README.md).
