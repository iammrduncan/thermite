---
title: Thermite documentation
description: Install Thermite Control, run your first autoresearch campaign, steer active runs, enroll runners, and automate through REST, MCP, or CLI.
diataxis: hub
---

Thermite is an autoresearch harness with a strict split of authority: agents propose changes, separate code they cannot modify measures and judges them, and one central **Control** service coordinates campaigns across thin hardware **runners**.

Start on a single Linux machine — Control runs your local runner automatically — then add Linux GPUs or Apple Silicon Macs as your campaigns grow.

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="assets/screenshots/home-morning-desk-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="assets/screenshots/home-morning-desk-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/home-morning-desk-dark.webp" />
  <img src="assets/screenshots/home-morning-desk-light.webp" alt="Thermite Morning Desk Home showing the Blue Flame Thermy composer, active runs, and Inbox decisions" />
</picture>

## Tutorials

Learn by completing a working setup and campaign end to end.

1. [Install Thermite](tutorials/install.md) — provision Control and a local runner on Linux with `setup.sh`, create your owner account, and test a model provider.
2. [Your first campaign](tutorials/first-campaign.md) — launch the bundled `matmul-cpu` sample, inspect baseline `time_ms`, watch a judged attempt, and pause or resume cleanly.

## How-to guides

Task-focused guides for running campaigns, working with Thermy, and operating your lab.

### Campaigns and runs

- [Create a campaign](how-to/create-a-campaign.md) — use Campaign Setup v3 (Thermy guided, Template + Thermy, or Full Manual), dry-run validation, and your own Git repository.
- [Use Thermy and Pages](how-to/use-thermy-and-pages.md) — work from Morning Desk Home, Gmail-style Inbox, the `⌘J` contextual overlay, bundled `$skill` playbooks, slash commands, and versioned Thermy Pages.
- [Steer and edit a run](how-to/steer-and-edit-a-run.md) — monitor `Live trace`, steer lanes live or with persistent rules, apply tiered in-place config edits, switch models mid-run, and recover paused runs.
- [Configure models and providers](how-to/configure-models-and-providers.md) — connect hosted or local LAN providers, set defaults, split roles and teachers, refresh live `/models`, and track token spend.
- [Configure runtimes and artifacts](how-to/configure-runtimes-and-artifacts.md) — declare container runtimes, run two-phase online prepare and offline execution, pass through GPUs via CDI, and mount read-only host or ML weight artifacts.

### Compute, knowledge, and observability

- [Add a runner](how-to/add-a-runner.md) — join Linux or macOS Apple Silicon machines directly, over WebRTC P2P (`--pair`), or over Tailscale/WireGuard (`--via`), verify wall proofs, and drain or retire hardware.
- [Use Knowledge Base and web research](how-to/use-knowledge-and-web-research.md) — manage campaign collections, briefings, cross-collection grants, optional semantic/PDF plugins, and the bundled `web` plugin.
- [Explore logs and dashboards](how-to/explore-logs-and-dashboards.md) — filter unified logs and LLM requests in Explorer, save views, export JSONL/CSV, and drill down from Core Dashboards.
- [Run Notebooks](how-to/run-notebooks.md) — launch isolated Jupyter kernels on enrolled GPU or Apple Silicon runners and connect from VS Code.

### Extensions and operations

- [Manage plugins and themes](how-to/manage-plugins-and-themes.md) — install and toggle plugins, pick Magnesium surface styles (`Cozy`, `Glass`, `Crisp`), apply CSS-only theme packs, and customize Thermy's avatar.
- [Author a plugin](how-to/author-a-plugin.md) — build OSS extensions or CSS-only themes against `PluginApi`, `PluginSql`, explicit route auth, and UI slots.
- [Back up, update, and operate](how-to/backup-update-and-operate.md) — run `thermite up`/`down`/`logs`/`status`, dual-database backups and restores, rollback-safe updates, key rotation, and uninstall.
- [Troubleshoot](how-to/troubleshoot.md) — diagnose runner joins, wall self-tests, build loops, `model_not_found`, version drift, and offline mode.
- [Develop from source](how-to/develop-from-source.md) — run the zero-container `dev:portal` playground or full local stack from a source checkout.

## Reference

Exact schemas, endpoints, environment variables, and machine-readable contracts.

- [API, MCP, and CLI reference](reference/api-mcp-cli.md) — generated registry of every Core action, `PolicyGrant` coverage matrix, special endpoints, and ergonomic CLI commands.
- [Campaign YAML reference](reference/campaign-yaml.md) — complete `thermite.yaml` fields, modes, runtime options, and mutability tiers.
- [Configuration and environment](reference/configuration-and-env.md) — Control, runner, CLI, NATS, P2P, and Compose environment variables, ports, and paths.
- [Plugin API and UI slots](reference/plugin-api-and-slots.md) — `plugin.json` manifest contract, `PluginApi` hooks, auth annotations, CSS sanitizer rules, and named UI slots.
- [Docs for AI assistants](reference/docs-for-ai.md) — `/llms.txt`, `/llms-full.txt`, static OpenAPI and catalog JSONs, `agent-setup.txt`, and Thermy's offline docs index.
- [Plugins directory](../plugins/README.md) · [Worked examples catalog](../examples/registry.json) · [Changelog](changelog.md)

## Explanation

Design trade-offs and mental models behind Thermite v1.

- [Architecture](explanation/architecture.md) — Control plane vs. thin hardware runners, Sans-I/O core, PostgreSQL 18 + NATS JetStream, and the single action surface.
- [Campaign modes](explanation/campaign-modes.md) — when to use `hill_climb`, `goal`, or `research`, and how the worker-verified submission loop works.
- [Judging and statistics](explanation/judging-and-statistics.md) — why agents never judge, read-only snapshots, held-out cases, A/A calibration, interleaved A/B+B/A timing, and Judge epochs.
- [Security and isolation](explanation/security-and-isolation.md) — Control and runner walls, honest `--wall host` boundaries, `PolicyGrant`, owner-session credential routes, and prompt-injection defenses.
- [Open-core and plugins](explanation/open-core-and-plugins.md) — Apache-2.0 Community vs. Pro and Enterprise plugins, plus the zero-idle-cost plugin rule.
