---
title: Changelog
description: Release highlights for Thermite v1 and earlier releases.
diataxis: reference
---

## v1.0.0-alpha.1 · 26 December 2026

First public alpha release of Thermite v1 — a cleanroom architecture on Node.js, PostgreSQL 18, and NATS JetStream (`release/v0.2` preserves the earlier `v0.2.x` codebase permanently):

- **Control plane + thin hardware runners:** One central `thermite-control` service manages campaigns, runs, judging, Knowledge, and sealed secrets while stateless `thermite-runner` daemons connect over Ed25519 NKey-authenticated NATS JetStream, WSS `/nats`, WebRTC P2P, or Tailscale/WireGuard.
- **Single Action Surface:** Every core and bundled plugin operation is declared once and projected automatically to REST (`/v1/*`), policy-filtered MCP (`/mcp`), `ThermiteClient`, the unified `thermite` CLI, OpenAPI, `/v1/catalog.json`, `thermite_audit`, and the [API, MCP & CLI reference](./reference/api-mcp-cli.md).
- **Campaign modes and statistical judging:** Supports `hill_climb`, `goal`, and `research` modes, objective-first Teacher bootstrap, Campaign Setup v3, declarative two-phase `runtime:` containers, 4-tier in-place run edits (`⋯ → Config` / `thermite edit`), A/A noise calibration, and interleaved A/B + B/A judging.
- **Bundled core capabilities:** Ships with Thermy (Morning Desk Home, Inbox, `⌘J` contextual overlay, `$skill` playbooks, sandboxed Pages, offline docs index), Explorer + read-only starter Dashboards, remote Notebooks (Jupyter Notebook 7 + VS Code Existing Jupyter Server), `web` research backends with privacy-strict defaults, `git-sync`, and Magnesium surface styles (`Cozy`, `Glass`, `Crisp`) with CSS-only theme packs.
- **Unified packaging & installers:** Single multi-arch (`linux/amd64`, `linux/arm64`) `ghcr.io/iammrduncan/thermite:v1.0.0-alpha.1` container image, 3-service Compose stack (`control`, `nats`, PostgreSQL 18 `pgvector`), one-command `setup.sh` / `join.sh`, and dual-database `thermite backup` / `thermite restore`.

The [installation guide](./tutorials/install.md) is for a fresh v1 installation. Keep a separate backup of any earlier installation and review [published releases](https://github.com/iammrduncan/thermite/releases) before upgrading.

## v0.2.4 · 14 November 2026

Declining a change no longer prevents the next trial from starting. See the [v0.2.4 release notes](https://github.com/iammrduncan/thermite/releases/tag/v0.2.4) and the full historical [`CHANGELOG.md`](../CHANGELOG.md).
