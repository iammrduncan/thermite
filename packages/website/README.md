# Thermite website

This workspace builds the public site at [usethermite.com](https://usethermite.com). The interactive API Portal served by an installed Control lives in `packages/ui`.

## Build and preview

Use Node.js 22.23.4 (see the repository’s `.node-version`). From the repository root, run

```sh
npm ci
npm run build:website
npm run preview --workspace @thermite/website
```

Open the local URL Astro prints. The build generates static HTML, Markdown, search indexes, LLM exports and public downloads in the ignored `out/` directory at the repository root. Rebuild after editing content. Run `node scripts/check-website.mjs` to check an existing artifact.

## Cloudflare Pages

| Setting | Value |
| --- | --- |
| Branch | `v1` |
| Root directory | Repository root |
| Build command | `npm run build:website` |
| Build output directory | `out` |
| Node version | `22.23.4` |

Use a static Pages project with the workspace dependencies installed, including the root dev dependencies. The output contains `404.html`, `_headers` and `_redirects`. Preview the installation and join scripts as text before switching the public domain. Check response types, CORS, template checksums and the release channel on the preview origin. Keep the older release documentation accessible during cutover.

## Edit the site

- `src/pages` generates direct URLs. Edit the product pages in `src/render.mjs`, copy in `src/marketing.mjs`, project briefs in `src/briefs.mjs` and study records in `src/case-studies.mjs`. The portraits and plugin icons use Magnesium. Recordings in `public/media` show the app with sample data.
- Write Starlight guides under `src/content/docs/docs/`. Register the page in `astro.config.mjs`. Check the rendered page, Markdown action and Pagefind results after a build.
- `scripts/build-website.mjs` regenerates the ignored API collection from the action catalog. Edit the definitions in Core to change an action. The build publishes source copies of both shell scripts, agent instructions, the public registries and their YAML templates. Release metadata still comes from `docs/_site/public/releases.json`. The build reads the v0.2.4 page paths under `docs/_site/src/content/docs/` and points old URLs to the archived source when there is no equivalent in `public/_redirects`.
- The build checks links, fragment targets, Markdown, text exports, media, registries and template checksums. To test the user journey, start at **Get started**, follow the installation guide to the first campaign, then search for `runs.list`. Check the interactive case study, pricing comparison and Thermy recordings at desktop and phone widths.
