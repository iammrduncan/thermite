# Release checks

Run these checks from a **clean clone** of the committed release branch so nothing uncommitted or
local-only masks a failure. Record every check as **passed**, **failed** (with the failing output),
or **not run** (with the reason). Run in order — later checks reuse what earlier checks built.

## Set up

```sh
V=<version>                                       # e.g. 1.0.0-alpha.3
P=<previous-tag>                                  # e.g. v1.0.0-alpha.2
B=$(git branch --show-current)                    # e.g. v1/alpha.3
R=$(git rev-parse --show-toplevel)
T=$(mktemp -d /tmp/thermite-prep-XXXXXX)
git clone -q --branch "$B" "$R" "$T/new"          # committed release branch only
git clone -q --branch "$P" "$R" "$T/old"          # previous shipped release
```

Choose free localhost ports via `ss -ltn` (`PG_PORT`, `NATS_PORT`, `NATS_HTTP_PORT`, `OLD_PORT`,
`NEW_PORT`). Prefer rootless `podman` if installed, else `docker`. Prefix every disposable container
name with `thermite-prep-`.

**Never run disposable test servers against live services or from the main tree's `.env`.** Always
run Control from `$T/old` or `$T/new` with explicit environment variables pointing at `$T/*`.

## 1. Full workspace check pipeline from a clean clone

In `$T/new` (matching `.github/workflows/ci.yml`):

```sh
npm ci
npm run build:notebooks-ui
npm run check -- --all
bash -n setup.sh deploy/thermite && sh -n join.sh
git diff --check "$P"..HEAD
```

`npm run check -- --all` runs `typecheck`, `lint`, `check:public`, `check:design`,
`check:boundaries`, `docs:generate -- --check`, `registries:generate -- --check`, `check:docs`,
full unit/PGlite `test`, `build:ui`, `check:plugin-css`, and `build:website` (`check-website.mjs`).

Also run the private-denylist public check from `$R` (since `.internal/` is not cloned into `$T`):

```sh
npm run check:public
node scripts/checks/public.mjs --untracked
```

## 2. Shipped migrations never changed

In `$T/new`:

- Confirm `node .agents/skills/prep-release/scripts/scope.mjs "$V" "$P"` reports **zero** modified or
  removed core migrations in `packages/control/src/record/migrations.ts`.
- Confirm zero modified or removed shipped plugin migrations:
  ```sh
  git diff --name-status "$P"..HEAD -- \
    ':(glob)packages/control/src/plugins/*/migrations/**' \
    ':(glob)plugins/*/migrations/**' | grep -v '^A' || echo none
  ```

Any modified or deleted shipped migration is a **blocker**.

## 3. Real PostgreSQL 18 + NATS 2.15.1 upgrade from `<previous-tag>` (and fresh install)

Read the pinned `db` (`pgvector/pgvector:...pg18...`) and `nats` (`nats:2.15.1-alpine@...`) image
references directly from `deploy/compose.yaml`.

1. **Start disposable backing services:**
   ```sh
   podman run -d --name thermite-prep-pg -p 127.0.0.1:$PG_PORT:5432 \
     --tmpfs /var/lib/postgresql/data --shm-size=512m \
     -e POSTGRES_USER=thermite -e POSTGRES_PASSWORD=prep -e POSTGRES_DB=thermite \
     <pinned pgvector image from deploy/compose.yaml>

   podman run -d --name thermite-prep-nats \
     -p 127.0.0.1:$NATS_PORT:4222 -p 127.0.0.1:$NATS_HTTP_PORT:8222 \
     <pinned nats image from deploy/compose.yaml> -js -sd /tmp/nats-js -m 8222

   openssl rand -hex 32 > "$T/secret.key" && chmod 400 "$T/secret.key"
   mkdir -p "$T/data" "$T/nats"
   ```
   Wait for `pg_isready` inside `thermite-prep-pg` and `http://127.0.0.1:$NATS_HTTP_PORT/healthz?js-enabled-only=true`.

2. **Boot the previous release (`$T/old`):**
   - Run `npm ci && npm run build:ui` in `$T/old`.
   - Start `$T/old` Control directly (recording `node`'s own PID, not a subshell's) against
     `THERMITE_DATABASE_URL=postgres://thermite:prep@127.0.0.1:$PG_PORT/thermite`,
     `THERMITE_NATS_URL=nats://127.0.0.1:$NATS_PORT`,
     `THERMITE_SECRET_KEY_PATH=$T/secret.key`,
     `THERMITE_DATA_DIR=$T/data`,
     `THERMITE_NATS_CONFIG_PATH=$T/nats/users.conf`,
     `THERMITE_HOST=127.0.0.1`,
     `THERMITE_PORT=$OLD_PORT`,
     `THERMITE_NO_AUTH_LOOPBACK=1`,
     `THERMITE_DISABLE_THERMY=1` (or also provision a disposable `thermy_fxbot` DB if Thermy
     migrations or `@iammrduncan/fxbot-sdk` changed).
   - Wait for `GET http://127.0.0.1:$OLD_PORT/v1/health` → `200`.
   - Seed realistic records touched by this release's changes (owner/settings, a campaign, a mock
     provider pointing at a loopback/non-routable stub, etc. via `/v1/*`). Note the IDs created.
   - Stop `$T/old` cleanly (`kill "$OLD_PID"` and wait until it exits).

3. **Upgrade in place to the release branch (`$T/new`):**
   - Start `$T/new` Control on the **same** PostgreSQL 18 database, NATS, `$T/data`, and
     `$T/secret.key` (on `$NEW_PORT`).
   - Verify:
     - Startup logs show zero migration or schema errors.
     - Every table in `CONTROL_TABLES` exists in `information_schema.tables` (and plugin schema
       isolation `createPluginSql` works).
     - All records seeded on `$P` read back intact through `/v1/*` with sensible defaults.
     - New endpoints / actions introduced in this release respond properly against the upgraded DB.
     - Stop `$T/new` cleanly by saved PID.

4. **Fresh install on an empty database:**
   - Create a fresh DB (`CREATE DATABASE thermite_fresh OWNER thermite;`), start `$T/new` Control
     against it, confirm `/v1/health`, `/`, `/docs`, `/v1/openapi.json`, and `/v1/catalog.json` all
     return `200`, then stop `$T/new` by saved PID.

5. **Optional KB benchmark (if KB or PG queries changed):**
   ```sh
   node scripts/bench/kb-benchmark.mjs \
     --pg-url "postgres://thermite:prep@127.0.0.1:$PG_PORT/thermite_fresh" \
     --scales 600 --pgvector --max-concurrent-p95-ms 250
   ```

## 4. Runner, plugin & mockup compatibility

- **Runner compatibility:** If `packages/runner/src/` or `packages/core/src/{bus,machine}/` changed,
  verify whether a runner on `$P` can heartbeat/enroll/receive jobs against `$T/new` Control without
  failing schema validation, and record whether `releases.json` `minRunnerVersion` can stay at `$P`
  or must bump to `$V`.
- **Plugins & `plugin-breaks.json`:** Confirm `npm run registries:generate -- --check` passed in
  step 1 and verify any changed plugin's `minThermite` against `$P`.
- **Commit-pinned mockups:** In `$T/new` (or `$R`), run `npm run ui:mockup:patch -- check`.

## 5. Production container image & Compose validation

In `$T/new`:

1. Validate Compose syntax:
   ```sh
   THERMITE_PG_PASSWORD=prep-check podman compose -f deploy/compose.yaml config -q
   ```
   (Use `docker compose` if `docker` is the host engine.)
2. Build the production image for the host architecture (`.github/workflows/release.yml` builds both
   `linux/amd64` and `linux/arm64` on tag push):
   ```sh
   podman build -f deploy/Dockerfile -t "localhost/thermite-prep:$V" .
   ```
3. Run the exact container smoke checks from `.github/workflows/release.yml`:
   ```sh
   EXPECTED_VERSION="$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json","utf8")).version')"
   podman run --rm -e EXPECTED_VERSION="$EXPECTED_VERSION" --entrypoint /bin/sh "localhost/thermite-prep:$V" -c '
     set -eu
     [ "$(id -un)" = "thermite" ]
     [ "$(id -u)" -ne 0 ]
     test -f /app/packages/ui/dist/index.html
     test -f /app/packages/ui/dist/docs.html
     test -d /app/packages/control/src/plugins/notebooks/jupyter-ui/dist
     test -f /app/releases.json
     test -f /app/examples/registry.json
     test -f /app/plugins/registry.json
     test ! -e /app/.git
     test ! -e /app/.internal
     test ! -e /app/packages/website
     test ! -e /app/out
     cli_ver="$(node --experimental-strip-types --disable-warning=ExperimentalWarning /app/packages/cli/src/bin.ts --version)"
     [ "$cli_ver" = "$EXPECTED_VERSION" ]
     node --experimental-strip-types --disable-warning=ExperimentalWarning -e "
       import { parseRunnerBinArgs } from \"./packages/runner/src/bootstrap.ts\";
       const a = parseRunnerBinArgs([\"--auto-join\", \"--wall\", \"host\"], {});
       if (!a.autoJoin || a.wallMode !== \"host\") process.exit(1);
       const libfx = await import(\"libfx\");
       if (!libfx || typeof libfx !== \"object\") process.exit(1);
     "
     echo "container smoke check passed (user=$(id -un), version=$cli_ver)"
   '
   ```
4. If `packages/ui/` changed substantially, compare built asset sizes in `$T/new/packages/ui/dist/`
   against `$T/old/packages/ui/dist/`.

## 6. Browser verification (Playwright Chromium)

When UI or bundled plugin UI files changed and Playwright Chromium is available:

- Run headless Chromium against `dev:portal` (launched from `$T/new` on a free port) or the
  disposable `$T/new` Control.
- Verify every view touched by this release at `1440×900` and `390×844` in both Light and Dark modes:
  - `0` console errors, `0` uncaught page errors, `0` HTTP `>= 400` responses
  - `0px` horizontal overflow (`scrollWidth <= innerWidth`)
  - `0` static colored/thick left borders
- Save screenshots under `$T/shots/` and visually inspect them.
- List everything that still requires a real person (real GPUs/hybrid CPUs, real model providers,
  real mobile devices, real `setup.sh` / `thermite update` / `join.sh --upgrade` hosts).

## 7. Full-history secret scan (`gitleaks`)

Run the pinned CI `gitleaks` check against `$R`:

```sh
podman run --rm -v "$R:/repo:ro" ghcr.io/gitleaks/gitleaks:v8.30.1 \
  git /repo --config /repo/.gitleaks.toml --redact --no-banner --log-opts="--full-history HEAD"
```

## 8. Clean up

- Stop every `node` server you started by its saved PID.
- Remove every `thermite-prep-*` container and the `localhost/thermite-prep:$V` image.
- Remove `$T`.
- Confirm all used ports are free (`ss -ltn`) and `git status` in `$R` has no stray files.
- Never stop or disturb unrelated processes the owner had running before you started.

## Results table format

Include this table in the hand-off:

| Check | Result | Detail |
| --- | --- | --- |
| Clean-clone `npm run check -- --all` | passed | typecheck, lint, checks, N tests, build:ui, build:website |
| Public denylist + `gitleaks` | passed | N files / N patterns; 0 gitleaks findings |
| Shipped migrations intact | passed | +1 core (`018_campaign_drafts`), 0 modified |
| PG 18 + NATS upgrade from `<P>` | passed | seeded rows preserved; fresh DB ok |
| Container image + smoke check | passed | non-root `thermite`, UI/Notebooks/registries, CLI `--version` |
| Browser checks (`1440px` / `390px`, L/D) | passed | 0 console/page/HTTP errors, 0px overflow |
