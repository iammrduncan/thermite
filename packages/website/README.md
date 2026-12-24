# `@thermite/website`

Public product site and documentation hub for [usethermite.com](https://usethermite.com), built with Astro and Starlight. The interactive API Portal served by an installed Control instance lives separately in [`packages/ui`](../ui/README.md).

## Single-source architecture (no legacy site tree)

`packages/website` has **zero** hand-duplicated documentation copies and **zero** dependency on the retired v0.2 site tree. Running `npm run build:website` (`scripts/build-website.mjs`) assembles every generated input from repository sources before invoking Astro:

1. **Canonical Diátaxis docs (`docs/` + [`docs/manifest.json`](../../docs/manifest.json)):** Stages every manifest entry with `surfaces.includes("website")` into git-ignored `packages/website/src/content/docs/docs/`, rewriting relative repo `.md` links to `/docs/<slug>/`, `/api/`, `/plugins/<slug>/`, or GitHub URLs (via `THERMITE_REPO_REF`, defaulting to `v1`) and rewriting relative screenshot paths (`../assets/screenshots/...`) in Markdown images and HTML `<picture>` / `<source srcset>` tags to `/docs-assets/...`.
2. **Generated API, MCP & CLI pages:** Generates git-ignored `packages/website/src/content/docs/api/` (overview with PolicyGrant coverage matrix, per-action pages, and `/api/cli/` from `@thermite/cli`'s `ERGONOMIC_CLI_COMMANDS` + host wrapper commands) directly from `CORE_ACTIONS`, `API_RESOURCE_GROUPS`, and `buildApiCatalog()` / `buildOpenApiSpec()`.
3. **Static machine-readable artifacts & registries in `out/`:** Emits `out/api/openapi.json` and `out/api/catalog.json`, copies root [`releases.json`](../../releases.json), `examples/registry.json` (plus SHA-256-verified template YAMLs), `plugins/registry.json`, `setup.sh`, `join.sh`, `agent-setup.txt`, and `docs/assets/screenshots/` into `out/docs-assets/`, and emits `llms.txt`, `llms-small.txt`, `llms-full.txt`, `_llms-txt/{docs,api}.txt`, and sibling `.md` exports.
4. **Frozen v0.2.4 legacy archive redirects ([`src/v0-legacy-routes.json`](src/v0-legacy-routes.json)):** Appends `302` fallback redirects to `out/_redirects` pointing archived v0.2.4 deep links (not already mapped in [`public/_redirects`](public/_redirects)) to the `v0.2.4` Git tag without reading any retired v0.2 site directory on disk.
5. **Post-build verification (`scripts/check-website.mjs`):** Validates HTML links, fragment targets, `<source srcset>`, Markdown exports, `llms*.txt`, Zod schemas for all published JSON registries, SHA-256 template checksums, Cloudflare [`public/_headers`](public/_headers) against `DEFAULT_SYSTEM_REGISTRIES`, and every external URL in `THERMY_EXTERNAL_DOCS_LINKS`.

## Build and preview

Use Node.js `22.23.4` (see the repository's `.node-version`). From the repository root:

```sh
npm ci
npm run build:website
npm run preview --workspace @thermite/website
```

Open the local URL Astro prints. The build writes the static artifact to the git-ignored `out/` directory at the repository root. Run `node scripts/check-website.mjs` to re-verify an existing `out/` artifact.

## Cloudflare Pages

| Setting | Value |
| --- | --- |
| Branch | `v1` |
| Root directory | Repository root |
| Build command | `npm run build:website` |
| Build output directory | `out` |
| Node version | `22.23.4` |

Use a static Pages project with root workspace dependencies (including devDependencies) installed. The `out/` artifact includes `404.html`, `_headers`, `_redirects`, `/api/openapi.json`, `/api/catalog.json`, `/releases.json`, `/examples/registry.json`, `/plugins/registry.json`, `/setup.sh`, `/join.sh`, and `/agent-setup.txt`.

## Editing the site

- **Product pages & copy:** `src/pages/[...path].astro` generates direct URLs from `src/render.mjs`, `src/marketing.mjs`, `src/briefs.mjs`, and `src/case-studies.mjs`. Portraits and plugin icons use `@iammrduncan/magnesium`.
- **Documentation pages:** Edit canonical Diátaxis Markdown under [`docs/`](../../docs/index.md) and register pages in [`docs/manifest.json`](../../docs/manifest.json) and [`astro.config.mjs`](astro.config.mjs) — never edit git-ignored `src/content/docs/docs/` or `src/content/docs/api/` directly. See [Writing documentation](../../docs/writing-docs.md).
- **API & CLI pages:** Edit `CORE_ACTIONS` in `@thermite/core/api` or `ERGONOMIC_CLI_COMMANDS` in `@thermite/cli`, then run `npm run docs:generate` and `npm run build:website`.
- **Registries & headers:** Run `npm run registries:generate` after changing `examples/`, `plugins/*/plugin.json`, `packages/control/src/plugins/*/plugin.json`, `plugins/commercial.json`, or version numbers in `package.json` / `releases.json`.
