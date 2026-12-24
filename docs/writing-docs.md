---
title: Writing Thermite documentation
description: Author, organize, link, screenshot, and validate Thermite v1 documentation using Diátaxis, docs/manifest.json, npm run check:docs, and npm run docs:screenshots.
diataxis: how-to
---

Write and maintain Thermite v1 documentation in one canonical repository tree (`docs/` + `docs/manifest.json`) that automatically feeds **four surfaces**: `usethermite.com`, the embedded Control `/docs` Portal, Thermy's offline BM25 documentation index, and GitHub.

**Prerequisites:** A local source checkout with Node.js `>= 22.19` and `npm ci` completed ([develop from source](./how-to/develop-from-source.md)).

## 1. Pick one Diátaxis quadrant first

Every user-facing guide in `docs/` has **one primary [Diátaxis](https://diataxis.fr/) type**, matching its folder:

| Folder | `diataxis` value | Reader need | Failure mode to avoid |
| --- | --- | --- | --- |
| `docs/tutorials/` | `tutorial` | Learn by completing one concrete, working path | Branching choices or long rationale paragraphs |
| `docs/how-to/` | `how-to` | Finish one specific real task now | Teaching basics before the first action, or turning into an exhaustive reference |
| `docs/reference/` | `reference` | Look up exact fields, defaults, limits, routes, or env vars | Narrative prose or opinionated advice |
| `docs/explanation/` | `explanation` | Understand why the architecture is shaped this way and its trade-offs | Numbered procedural steps, or omitting real costs/trade-offs |

When a draft tries to do two jobs (for example, a how-to that grows a full schema reference), split it into two pages and link them.

## 2. Use the single GFM Markdown dialect

All guides under `docs/` use standard GitHub-Flavored Markdown (GFM) so the same source file renders identically on GitHub, in Control's zero-network `/docs` Portal, in Thermy's offline index, and on Starlight (`packages/website`):

- **YAML frontmatter (required in `docs/**/*.md`):** Include `title`, one-sentence `description`, and `diataxis`:
  ```yaml
  ---
  title: Add a compute runner
  description: Enroll a Linux or macOS Apple Silicon machine over direct NATS, WebRTC P2P, or Tailscale.
  diataxis: how-to
  ---
  ```
- **No duplicate `# H1` in the body:** Both Starlight and the embedded `/docs` Portal render frontmatter `title` as `<h1>`; start body headings at `##`. (Root repository files such as `README.md`, `SECURITY.md`, and package/plugin `README.md` files use a plain `# H1` with **no** YAML frontmatter.)
- **Zero Starlight-only MDX tags:** Never use MDX imports, Starlight aside components, `:::` directives, or JSX components in shared `docs/`. Use standard GFM blockquotes (`> Note: ...`), tables, fenced code blocks, and Mermaid blocks (` ```mermaid `).
- **Avoid volatile hardcoded counts in prose:** Do not repeat volatile counts (such as action, slot, package, or plugin totals) in hand-written prose; link the generated reference or registry table instead (`./reference/api-mcp-cli.md`, `./reference/plugin-api-and-slots.md`, `../plugins/README.md`). State concrete technical limits (such as the `1,000`-row OSS export limit or `64 KiB` theme CSS limit) directly.

## 3. Use portable relative links and validated YAML blocks

- **Cross-doc links:** Always link to canonical repository `.md` paths using relative paths:
  - Sibling/quadrant guides: `../tutorials/install.md`, `../explanation/judging-and-statistics.md`
  - Auto-generated API reference: `../reference/api-mcp-cli.md`
  - Plugin/package READMEs: `../../plugins/README.md`, `../../packages/control/src/plugins/notebooks/README.md`
  - During `npm run build:website`, `scripts/build-website.mjs` deterministically rewrites relative `.md` links to `/docs/<websiteSlug>/`, `/api/`, `/plugins/`, or GitHub blob URLs, while Control `/docs` resolves them in-app and GitHub resolves them natively.
- **Validated `thermite.yaml` examples:** Tag complete campaign manifests with ```` ```yaml thermite-validate ```` (or `title="thermite.yaml"`). `npm run check:docs` parses every tagged block against `@thermite/core/campaign` `parseCampaignYaml(..., { strict: true })`. Use plain ```` ```yaml ```` for short partial snippets.
- **Public-safe examples only:** Use made-up hostnames (`control.example.com`, `gpu-workstation`), loopback (`127.0.0.1`), or RFC 5737 documentation IPs (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`). Never include private hostnames, internal IPs, or real secrets.

## 4. Register pages in `docs/manifest.json`

Every page surfaced on `usethermite.com`, Control `/docs`, or Thermy's offline docs index is declared once in [`docs/manifest.json`](./manifest.json) (validated by `DocsManifestSchema` in `packages/core/src/docs-manifest.ts`):

```json
{
  "slug": "run-notebooks",
  "title": "Run interactive Notebooks",
  "description": "Launch isolated remote Jupyter kernels on enrolled runners and connect VS Code.",
  "section": "How-to",
  "repoPath": "docs/how-to/run-notebooks.md",
  "format": "markdown",
  "surfaces": ["website", "portal", "thermy"],
  "websiteSlug": "how-to/run-notebooks",
  "order": 28
}
```

- `surfaces` controls editorial visibility: internal planning docs (`docs/plan/v1/{README,decisions}.md`), package/plugin READMEs, and `examples/*` templates feed `"portal"` and/or `"thermy"` without cluttering public website navigation.
- `thermySection` (`"core" | "packages" | "plugins" | "templates"`) defaults deterministically from `section` (`Packages` → `"packages"`, `Plugins` → `"plugins"`, `Templates` → `"templates"`, all other sections → `"core"`).
- `aliases` keeps backwards-compatible Portal and Thermy slugs resolving after renames.
- If you add a new root directory under `docs/` that includes `"thermy"` in `surfaces`, make sure `deploy/Dockerfile` copies it into the `runtime` stage (`npm run check:docs` verifies this automatically).

## 5. Regenerate derived docs, registries, and screenshots

Do not hand-edit auto-generated files. Run the generators whenever their source changes and commit the outputs together:

- **API, MCP & CLI reference (`docs/reference/api-mcp-cli.md`):**
  ```sh
  npm run docs:generate
  ```
  Derives directly from `CORE_ACTIONS` (`packages/core/src/api/actions.ts`), `API_RESOURCE_GROUPS`, `packages/control/src/door/portal.ts`, and `ERGONOMIC_CLI_COMMANDS` (`packages/cli/src/ergonomic.ts`).
- **Public JSON registries (`examples/registry.json`, `plugins/registry.json`, root `releases.json`):**
  ```sh
  npm run registries:generate
  ```
- **Deterministic UI screenshots (`docs/assets/screenshots/*.webp`):**
  ```sh
  # Capture all documented views against seeded dev:portal (or pass --filter <target-id>)
  npm run docs:screenshots
  npm run docs:screenshots -- --filter home-morning-desk
  ```
  Captures deterministic Light/Dark desktop (`1440×900`) and mobile (`390×844`) WebP screenshots from 100% synthetic `dev:portal` fixtures, scans the DOM for accidental token/secret strings, and enforces per-file (`<= 120 KiB` desktop, `<= 60 KiB` mobile) and total (`<= 3 MiB`) budgets. Screenshots stay excluded from `packages/ui/dist/` and the Control Docker image (`deploy/Dockerfile` + `.dockerignore`), while `scripts/build-website.mjs` stages them into `out/docs-assets/`.

## 6. Run documentation and website checks

Run these checks before committing any documentation or feature change:

```sh
# Ratchet-free structural docs check (< 1s): manifest, relative links/anchors, READMEs,
# Thermy/Dockerfile parity, strict thermite.yaml validation, and screenshot budgets/orphans
npm run check:docs

# Verify generated API reference and registries are up to date
npm run docs:generate -- --check
npm run registries:generate -- --check

# Stage canonical docs into packages/website, build Starlight, and run link/header/Zod checks
npm run build:website

# Public-content check including newly added untracked files
node scripts/checks/public.mjs --untracked
```

For the full contribution and phase workflow, see [`CONTRIBUTING.md`](../CONTRIBUTING.md) and [`docs/plan/v1/process.md`](./plan/v1/process.md).
