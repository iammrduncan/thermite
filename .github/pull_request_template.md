## What this changes, and why

<!-- Say what the change does and why. Link the issue or phase doc in docs/plan/v1/phases/ (and REQ-NNN IDs) that it belongs to. -->

## Checks you ran

<!-- Tick what you ran and passed. Report exact commands and any targeted test files. -->

- [ ] `npm run check` (or `npm run check -- --all` when UI or website surfaces are touched)
- [ ] `npm run typecheck` and `npm run lint`
- [ ] `node scripts/test.mjs` with the test files this change touches:
- [ ] `node scripts/checks/public.mjs --untracked`
- [ ] `npm run check:docs`, `npm run docs:generate -- --check`, and `npm run registries:generate -- --check` (when docs, actions, templates, or plugins change)
- [ ] `npm run build:website` (when `docs/`, `packages/website/`, actions, registries, or installers change)

## Documentation

- [ ] Canonical `docs/` pages, package/plugin `README.md` files, `docs/reference/api-mcp-cli.md`, and `CREDITS.md` are updated in this pull request, or nothing documented has changed.

## Before you send it

- [ ] Tracked files and commit messages hold no machine, host or cluster names, no private IP or MAC addresses or internal domains, no account or secret names, and no private repository paths.
- [ ] Any visual UI change has an approved commit-pinned mockup (`docs/plan/v1/mockups/<slug>/`, previewed with `npm run ui:mockup`) and real-browser verification at `1440px` and `390px` in Light and Dark modes. Link it here:
