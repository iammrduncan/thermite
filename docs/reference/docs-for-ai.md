---
title: Docs and specs for AI tools
description: Machine-readable Markdown exports, llms.txt bundles, agent-setup.txt, static and live OpenAPI/Catalog JSONs, and Thermy's offline documentation index.
diataxis: reference
---

Thermite publishes every guide and API declaration in plain-text and JSON formats for coding agents, MCP clients, external assistants, and Thermy's built-in offline documentation search.

## Website Markdown and `llms.txt` exports

Every guide and API page on [usethermite.com](https://usethermite.com/docs/) exposes a **Copy Markdown** control (plus optional **Open in ChatGPT** and **Open in Claude** links, which pass only the public page URL — never paste private tokens, keys, or experiment results into external chats) and a sibling `.md` URL alongside its HTML route.

| Endpoint | Contents |
| --- | --- |
| [`https://usethermite.com/llms.txt`](https://usethermite.com/llms.txt) | Index of documentation and API pages with one-line descriptions. |
| [`https://usethermite.com/llms-small.txt`](https://usethermite.com/llms-small.txt) | Compact index (`< 150 KiB`, excluding verbose per-endpoint JSON schemas) sized for small context windows. |
| [`https://usethermite.com/_llms-txt/docs.txt`](https://usethermite.com/_llms-txt/docs.txt) | Concatenated Markdown of all Tutorials, How-to guides, Reference pages, and Explanations. |
| [`https://usethermite.com/_llms-txt/api.txt`](https://usethermite.com/_llms-txt/api.txt) | Concatenated Markdown of all default-on Core and bundled plugin actions, input/output schemas, HTTP routes, MCP tool names, CLI invocations, and required capabilities. |
| [`https://usethermite.com/llms-full.txt`](https://usethermite.com/llms-full.txt) | Complete combined text of Docs, API, and rendered `## Plugins` documentation (**Copy all docs**). |
| [`agent-setup.txt`](../../agent-setup.txt) | Plain-text installation and verification runbook for coding agents (`https://usethermite.com/agent-setup.txt`; `/llm-setup.txt` redirects `301`). |

## Machine-readable API and registry JSON

| Endpoint | Surface | Contents |
| --- | --- | --- |
| [`https://usethermite.com/api/openapi.json`](https://usethermite.com/api/openapi.json) | Static website | OpenAPI 3.1 specification generated directly from Core and bundled plugin actions (`buildOpenApiSpec`). |
| [`https://usethermite.com/api/catalog.json`](https://usethermite.com/api/catalog.json) | Static website | Machine-readable action, resource-group, MCP tool, CLI, and capability catalog (`buildApiCatalog`). |
| `GET /v1/openapi.json` | Live Control | OpenAPI spec including all currently loaded plugin actions on that Control instance. |
| `GET /v1/catalog.json` | Live Control | Live action catalog consumed by `thermite plugin` dynamic CLI dispatch and the embedded `/docs` Portal. |
| [`https://usethermite.com/examples/registry.json`](https://usethermite.com/examples/registry.json) | Static website | Starter campaign templates registry (`schemaVersion: 1`) with SHA-256 checksums. |
| [`https://usethermite.com/plugins/registry.json`](https://usethermite.com/plugins/registry.json) | Static website | External, bundled, and commercial plugin catalog (`schemaVersion: 1`). |
| [`https://usethermite.com/releases.json`](https://usethermite.com/releases.json) | Static website | Release history and `minRunnerVersion` compatibility table (`schemaVersion: 1`, also bundled offline inside Control). |

For the human-readable single-file API, MCP, and CLI specification, see [API, MCP & CLI reference](api-mcp-cli.md).

## Thermy offline documentation index

Inside Control, Thermy queries canonical documentation locally with **zero network calls** (works identically when `offlineMode: true`) via two built-in read-only tools backed by `docs/manifest.json` (`surfaces.includes("thermy")`) and `packages/control/src/plugins/thermy/src/docs-index.ts`:

| Tool | Inputs | Behavior and limits |
| --- | --- | --- |
| `thermite_docs_search` | `{ query, section?, limit? }` | BM25 search across title, slug, heading path, code identifiers, and chunked body text. `section` filters to `core`, `plugins`, or `templates`. `limit` defaults to `5` (max `10`); snippets capped at `350` chars. |
| `thermite_docs_read` | `{ slug, heading?, offset?, maxChars? }` | Reads a manifest entry by canonical `slug` or backwards-compatible `alias` (e.g. `quickstart`, `architecture`, `api-mcp-cli`, `template-matmul-cpu`), optionally jumping to a heading. Returns `headings[]`, `content`, `nextOffset`, and `truncated`. `maxChars` defaults to `6,000` (clamped `200..12,000`). |

The index builds lazily on first tool invocation (zero boot-time file reads) and strips YAML frontmatter before heading extraction and chunking.
