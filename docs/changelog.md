---
title: Changelog
description: Release highlights for Thermite v1 and earlier releases.
diataxis: reference
---

## v1.0.0-alpha.3 · 27 December 2026

Physical CPU core pinning, resumable Campaign Studio drafts, image attachments across Thermy, live-streamed Inbox guidance, and long-run Research & advisor reliability fixes.

**Before upgrading:** Migration `018_campaign_drafts` adds `thermite_campaign_drafts` (`thermite update` takes an automatic pre-update backup first; existing campaigns, runs, and settings carry on untouched). Existing `v1.0.0-alpha.2` runners remain compatible (`minRunnerVersion: "1.0.0-alpha.2"`), and upgrading runners (`join.sh --upgrade`) turns on physical CPU topology probing and `--cpuset-cpus` / `taskset` core pinning.

- **Physical CPU core pinning & topology probing:** `device-cpu` probes physical cores, SMT sibling pairs, hybrid P-core/E-core groups, and NUMA layout via Linux sysfs, with honest `selfTest()` cpuset checks on `wall-container` (`--cpuset-cpus`) and Linux `wall-host` (`taskset -c`). Partition a CPU host into separate Worker, Judge, Shared, and Lane-pinned pools in `ResourceAllocationPicker` or `thermite.yaml`, default to 1-thread-per-core SMT isolation when pinning, and export `THERMITE_CPUSET_CPUS` / `THERMITE_CPU_PINNED=1` with pinned thread counts into job runs. See [Allocate compute and GPU pools](./how-to/allocate-compute-and-gpu-pools.md).
- **Resumable Campaign Studio drafts:** Leaving **Campaigns › New campaign** across Guided, Template + Thermy, or Full Manual setup no longer loses your YAML, compute allocation, or linked Guided conversation. Control persists drafts (`campaigns.drafts_{list,get,save,delete}`), surfaces a compact **Continue a draft** list on Step 1 when drafts exist, deep-links `#/campaigns/new?draft=<draftId>`, marks launched drafts cleanly, and adds a 1-click **Resume in Campaign Studio** button on linked threads in Thermy Workbench. See [Create a campaign](./how-to/create-a-campaign.md).
- **Image paste & file attachments across all Thermy surfaces:** Paste screenshots from your clipboard, drag and drop files, or pick multiple files across Home, Workbench, `⌘J` / `Ctrl+J` overlay, Inbox (`thermy.inbox_reply`), and Guided Campaign Studio, with thumbnail previews and automatic JPEG MIME normalization. See [Use Thermy and Pages](./how-to/use-thermy-and-pages.md).
- **Live-streamed Inbox replies & clearer hold buttons:** Inline Inbox replies now stream live over SSE with **Stop** and error states, button-aware numbered recommendations, and explicit resolution labels (**Override hold & allow attempt**, **Allow attempt (skip audit)**, **Approve attempt**, **Decline attempt & continue**, and **Decline attempt**). See [Review attempts, Ideas Queue, and holds](./how-to/review-attempts-ideas-and-holds.md).
- **Isolated Guided Campaign Studio sessions:** Starting a Guided campaign now opens a dedicated `campaign_setup` session instead of dropping prompts into your main Thermy Workbench chat.
- **Bounded advisor directives & Research Reviewer citations:** Non-owner advisor directives now scope per lane/hypothesis and supersede prior rounds within a 64-entry bound and `<= 64 KiB` instruction safety cap (while keeping owner rules sticky), preventing long runs from overflowing model instruction limits. Research Reviewer now sees Control-verified citations and read-only `list_sources` / `read_source` access to archived primary sources while keeping worker notes excluded. See [Use Knowledge Base and web research](./how-to/use-knowledge-and-web-research.md).
- **Website & dependency updates:** Added Discord community links, per-page Open Graph social cards, and Fathom analytics on `usethermite.com`; updated `postgres` (`4.3.0`), `ws` (`8.23.4`), `radix-ui` (`1.9.1`), `streamdown` (`2.8.4`), and Starlight (`0.43.4`), with Dockerfile lockfile hardening.

## v1.0.0-alpha.2 · 26 December 2026

First public alpha release of Thermite v1 — a cleanroom architecture on Node.js, PostgreSQL 18, and NATS JetStream (`release/v0.2` preserves the earlier `v0.2.x` codebase permanently):

- **Control plane + thin hardware runners:** One central `thermite-control` service manages campaigns, runs, judging, Knowledge, and sealed secrets while stateless `thermite-runner` daemons connect over Ed25519 NKey-authenticated NATS JetStream, WSS `/nats`, WebRTC P2P, or Tailscale/WireGuard.
- **Single Action Surface:** Every core and bundled plugin operation is declared once and projected automatically to REST (`/v1/*`), policy-filtered MCP (`/mcp`), `ThermiteClient`, the unified `thermite` CLI, OpenAPI, `/v1/catalog.json`, `thermite_audit`, and the [API, MCP & CLI reference](./reference/api-mcp-cli.md).
- **Campaign modes and statistical judging:** Supports `hill_climb`, `goal`, and `research` modes, objective-first Teacher bootstrap, Campaign Setup v3, declarative two-phase `runtime:` containers, 4-tier in-place run edits (`⋯ → Config` / `thermite edit`), A/A noise calibration, and interleaved A/B + B/A judging.
- **Bundled core capabilities:** Ships with Thermy (Morning Desk Home, Inbox, `⌘J` contextual overlay, `$skill` playbooks, sandboxed Pages, offline docs index), Explorer + read-only starter Dashboards, remote Notebooks (Jupyter Notebook 7 + VS Code Existing Jupyter Server), `web` research backends with privacy-strict defaults, `git-sync`, and Magnesium surface styles (`Cozy`, `Glass`, `Crisp`) with CSS-only theme packs.
- **Unified packaging & installers:** Single multi-arch (`linux/amd64`, `linux/arm64`) `ghcr.io/iammrduncan/thermite:v1.0.0-alpha.2` container image, 3-service Compose stack (`control`, `nats`, PostgreSQL 18 `pgvector`), one-command `setup.sh` / `join.sh`, and dual-database `thermite backup` / `thermite restore`.

The [installation guide](./tutorials/install.md) is for a fresh v1 installation. Keep a separate backup of any earlier installation and review [published releases](https://github.com/iammrduncan/thermite/releases) before upgrading.

## v0.2.4 · 14 November 2026

Declining a change no longer prevents the next trial from starting. See the [v0.2.4 release notes](https://github.com/iammrduncan/thermite/releases/tag/v0.2.4) and the full historical [`CHANGELOG.md`](../CHANGELOG.md).
