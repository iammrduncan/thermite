---
title: Develop and run Thermite from source
description: Check out the v1 monorepo, run the zero-container dev playground or local Postgres + NATS stack, build UI/Notebooks/Website bundles, preview UI mockups, and run the verification suite.
diataxis: how-to
---

Run Thermite Control, thin hardware runners, the Web UI, and the public website directly from a Git checkout of the `v1` monorepo.

**Prerequisites:** Node.js `>= 22.19` (`22.22+` recommended; `22.23.4` pinned in CI), `git`, and Docker or Podman when running the full local PostgreSQL 18 + NATS JetStream stack.

## 1. Clone and build workspace bundles

Thermite runs ESM TypeScript directly with Node's `--experimental-strip-types`, while the React UI, Notebook 7 static frontend, and Astro website build ahead of time:

```sh
git clone -b v1 https://github.com/iammrduncan/thermite.git
cd thermite
npm ci
npm run build:ui
npm run build:notebooks-ui
```

## 2. Run the zero-container dev playground (fastest loop)

`npm run dev:portal` starts a real Control server backed by in-process PGlite (`pg_trgm` enabled), an in-process JetStream broker, a real bare Git mirror, and seeded demo data (`owner` / `thermite-dev`):

```sh
npm run dev:portal
# Web UI:     http://127.0.0.1:8800/
# API Portal: http://127.0.0.1:8800/docs
```

For hot-reloading UI or design-system work alongside `dev:portal`:

```sh
npm run ui:dev      # @thermite/ui Vite dev server (:5173)
npm run design:dev  # @iammrduncan/magnesium component gallery (:5174)
```

## 3. Run the full local stack (PostgreSQL 18 + NATS JetStream)

When testing real PostgreSQL 18 (`pgvector`), NATS JetStream, or runner container walls:

```sh
# 1. Start local backing services (PostgreSQL 18 + NATS 2.15.1 JetStream)
docker compose -f deploy/compose.dev.yaml up -d

# 2. Boot Control directly from TypeScript source
THERMITE_DATABASE_URL=postgres://thermite:thermite-dev@127.0.0.1:5432/thermite \
  THERMITE_NATS_URL=nats://127.0.0.1:4222 \
  THERMITE_DATA_DIR=./.dev/v1-data \
  THERMITE_NO_AUTH_LOOPBACK=1 \
  npm run control
```

In a second terminal, mint a join token, enroll a local runner, and start it from source:

```sh
node --experimental-strip-types packages/cli/src/bin.ts machine token --label dev-local --json
node --experimental-strip-types packages/cli/src/bin.ts join http://127.0.0.1:8800 --token <token> --skip-service
npm run runner
```

## 4. Build the website and preview commit-pinned UI mockups

- **Public website (`packages/website` → `out/`):**
  ```sh
  npm run build:website
  ```
  Stages canonical `docs/` and `docs/assets/screenshots/` from `docs/manifest.json`, generates `/api/*`, `/api/openapi.json`, and `/api/catalog.json`, builds Starlight, and runs `scripts/check-website.mjs`.

- **Commit-pinned UI patch mockups (Gate 4 design workflow):**
  ```sh
  npm run ui:mockup
  ```
  Starts the mockup server on `:5175`, auto-discovering active and archived phase mockups under `docs/plan/v1/mockups/` without mutating the live `v1` working tree. Author and validate patches with `npm run ui:mockup:patch -- work|capture|check` (see [`docs/plan/v1/process.md`](../plan/v1/process.md)).

## 5. Run the verification suite

Run the fast local check pipeline before opening a pull request:

```sh
# Full verification pipeline (always builds UI and website)
npm run check -- --all
```

Or run targeted checks individually:

```sh
npm run typecheck                       # tsc --noEmit across root, packages/*, and plugins/*
npm run lint                            # Biome lint & formatting (npm run format to fix)
npm run check:boundaries                # Sans-I/O Core, package deps, route/socket auth, Magnesium rules
npm run check:design                    # @iammrduncan/magnesium isolation & light/dark token parity
npm run check:docs                      # Manifest, relative links/anchors, READMEs, YAML examples, assets
npm run check:public                    # Public-content denylist check (add --untracked for new files)
npm test                                # All packages/*/tests and plugins/*/tests via PGlite
node scripts/test.mjs <path/to/test.ts> # Run a single test file
npm run docs:generate                   # Regenerate docs/reference/api-mcp-cli.md
npm run registries:generate             # Regenerate examples/registry.json, plugins/registry.json, releases.json
```

## 6. Install a pre-release `v1` VM directly from a checkout

Before container images or release tarballs are published, you can install a full `systemd` Control host or remote runner directly from your local clone:

```sh
# Control VM (builds deploy/Dockerfile locally and populates /opt/thermite/app)
THERMITE_SOURCE_DIR="$PWD" \
  THERMITE_INSTALL_URL=https://raw.githubusercontent.com/iammrduncan/thermite/v1 \
  THERMITE_APP_TARBALL_URL=https://github.com/iammrduncan/thermite/archive/refs/heads/v1.tar.gz \
  sudo -E bash setup.sh

# Remote runner VM (Linux or macOS Apple Silicon)
npm ci
THERMITE_SOURCE_DIR="$PWD" sh join.sh --pair <pairToken>
```

## Verify it worked

- `npm run check -- --all` exits with `0` across typecheck, lint, boundary/design/docs/public checks, unit tests, UI build, and website build.
- `npm run dev:portal` serves both `http://127.0.0.1:8800/` and `http://127.0.0.1:8800/docs` with zero console errors or failed requests.

Read [`CONTRIBUTING.md`](../../CONTRIBUTING.md), [`CONVENTIONS.md`](../../CONVENTIONS.md), and [`AGENTS.md`](../../AGENTS.md) before committing changes, and see [Writing documentation](../writing-docs.md) for documentation rules.
