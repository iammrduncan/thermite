# Thermite `v1.0.0` Cleanroom Cutover Runbook

> **Owner-gated release runbook — do NOT execute cutover on `main` automatically.**
> Branch `v1` stays cleanly ready for owner hands-on verification and sign-off. `main` continues to hold `v0.2.x` until the owner explicitly runs the cutover commands below.

---

## 1. Pre-Cutover Verification Gates (Run on Branch `v1`)

Confirm every gate passes locally and in CI on the final commit of `v1` before touching `main`:

```sh
# 1. Fast workspace check pipeline (typecheck, Biome lint, check:public, check:design, check:boundaries, docs/registries/check:docs, all tests, build:ui, build:website)
npm run check -- --all

# 2. Verify auto-generated API/MCP/CLI reference and public JSON registries are exact
node --experimental-strip-types scripts/generate-api-docs.mjs --check
node --experimental-strip-types scripts/generate-registries.mjs --check

# 3. Verify shell syntax on install and lifecycle scripts
bash -n setup.sh deploy/thermite && sh -n join.sh

# 4. Validate production 3-service Compose manifest & container image build
THERMITE_PG_PASSWORD=cutover-check docker compose -f deploy/compose.yaml config -q
docker build -f deploy/Dockerfile -t thermite-control:cutover-check .

# 5. Public-content & full-history secret scan
npm run check:public
node scripts/checks/public.mjs --untracked
docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:v8.30.1 \
  git /repo --config /repo/.gitleaks.toml --redact --no-banner --log-opts="--full-history HEAD"
```

Checklist before running git cutover:
- [ ] All CI jobs (`checks`, `integration-services` on real PG 18 `pgvector` + NATS 2.15.1, and `gitleaks`) are green on `origin/v1`.
- [ ] Zero untracked files, zero `check:public` hits, zero gitleaks findings.
- [ ] `deploy/compose.yaml` pins exact SHA-256 digests for `nats:2.15.1-alpine` and `pgvector/pgvector:0.8.7-pg18-trixie` and mounts zero host Docker/Podman sockets.
- [ ] All 3 canonical `schemaVersion: 1` registry JSON files (`examples/registry.json`, `plugins/registry.json`, and root `releases.json`) exist as a `v1.0.0` pre-cutover gate, match `DEFAULT_SYSTEM_REGISTRIES` and **Setup › System › System Registries** (`settings.registries`) in code, pass `npm run registries:generate -- --check` (covering `plugins/*/plugin.json`, all 6 bundled `packages/control/src/plugins/*/plugin.json`, and `plugins/commercial.json`), and have `Content-Type: application/json; charset=utf-8`, `Cache-Control: public, max-age=300, stale-while-revalidate=3600`, and `Access-Control-Allow-Origin: *` headers validated in `packages/website/public/_headers`.
- [ ] Switch `THERMITE_REPO_REF` default from `v1` to `main` (in `scripts/build-website.mjs` and `packages/website/src/render.mjs`, or via `THERMITE_REPO_REF=main` in Cloudflare Pages), update hardcoded `v1` branch links in `CREDITS.md`, `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `docs/how-to/develop-from-source.md`, and confirm `npm run check:docs` and `npm run build:website` pass cleanly.
- [ ] Clean-VM smoke checklist (Section 4) signed off by the owner.

---

## 2. Exact Git Cutover Sequence (Owner Sign-Off Only)

This sequence preserves `v0.2.x` permanently on `release/v0.2`, records full lineage without rewriting history or force-pushing `main`, adopts 100% of `v1`'s cleanroom tree onto `main`, and tags `v1.0.0`.

```sh
# 1. Fetch latest refs and verify clean working tree
git fetch origin
git status --short

# 2. Preserve v0.2 permanently on release/v0.2
git branch release/v0.2 main
git push origin release/v0.2

# 3. Record main's lineage into v1 while keeping 100% of v1's cleanroom tree
git checkout v1
git merge -s ours main -m "Prepare v1.0.0 cleanroom cutover"

# 4. Fast-forward main to v1 (zero force-push, linear cutover)
git checkout main
git merge --ff-only v1

# 5. Tag and push v1.0.0
git tag -a v1.0.0 -m "Thermite v1.0.0"
git push origin main v1.0.0
```

**Why `-s ours`?**
- `main` history is never rewritten (`--ff-only` succeeds cleanly).
- Every `v0.2.x` commit and tag remains permanently accessible on `release/v0.2` and in git history.
- Every file on `main` after cutover matches `v1` byte-for-byte with zero legacy `src/`, `web/`, `tests/`, `kits/`, or ratchet files resurrected.

---

## 3. Honest `v1` LOC Footprint Breakdown

Measured directly with `wc -l` across branch `v1` (clearly separating **Core MVP Runtime**, **Interactive `/docs` Portal**, **Packaging & Host Lifecycle**, **Shared `@iammrduncan/magnesium` Design System**, and **Test Suites** — compared against `v0.2`'s ~220,000 LOC):

### 3.1 Core MVP Runtime Source (`packages/{core,control,runner,harness-libfx,cli,ui}`, plus `@thermite/website` excluded from Control images)

| Package / Layer | Code Files (`.ts`/`.tsx`/`.css`) | Code LOC (`wc -l`) | Total Incl. JSON | Role |
| --- | ---: | ---: | ---: | --- |
| `packages/core/src` | 35 | 2,936 | 2,940 *(36f)* | Pure Sans-I/O reducer & 7 breakers, NATS contract, `core/api` (`CORE_ACTIONS`), `PolicyGrant`, pure KB, `PluginHost` |
| `packages/control/src` | 46 | 8,928 | 9,137 *(48f)* | PG 18 single-writer Record, NATS bus + WSS proxy, Git-HTTP, Door (REST/MCP/Portal), secrets/auth, 3 walls, campaign modes + judge, PG 18 FTS KB, bundled plugins, production daemon runtime (`--init-nats-config`, live orchestrator) |
| `packages/runner/src` | 15 | 1,598 | 1,598 *(15f)* | Thin hardware-only NATS worker (`device-cpu`/`cuda`/`metal`, `wall-container`/`wall-host`, nonce-bound `self_test`, `-pgid` kills, `systemd`/`launchd`, daemon runtime) |
| `packages/harness-libfx/src` | 6 | 911 | 911 *(6f)* | Embedded `libfx@0.0.18` loop (`createFxEngine`), PG checkpoint fencing, Anthropic caching shim, SSE usage scanner, LAN HTTP + stall guards |
| `packages/cli/src` | 5 | 817 | 817 *(5f)* | Auto-generated `CORE_ACTIONS` CLI + dynamic `thermite plugin` dispatch + ergonomic `init`/`run`/`status`/`pull`/`machine token`/`join --wall`/`leave`/`runner`/Compose lifecycle |
| `packages/ui/src` *(Core Web UI `/`)* | 17 | 2,975 | 2,975 *(17f)* | Thin React 19 app (`App.tsx`, 3-step Onboarding, 5 screens, Run SSE workspace, `plugin-bridge.ts`, brand SVGs) |
| **Core MVP Runtime Subtotal** | **124** | **18,165** | **18,378 *(127f)*** | **~12x smaller than `v0.2` (~220k LOC)** (Goal 8 baseline snapshot; `packages/website` builds static `usethermite.com` separately and is excluded from Control images via `.dockerignore` and `deploy/Dockerfile`) |
| `packages/ui/src/portal` *(Interactive `/docs` Portal)* | 9 | 3,951 | 3,951 *(9f)* | Built-in live API & MCP explorer, OpenAPI/Try-It console, and PolicyGrant coverage matrix at `/docs` |
| **All Application Packages Subtotal** | **133** | **22,116** | **22,329 *(136f)*** | Core MVP runtime + interactive `/docs` portal |

### 3.2 Packaging, Installers & Doc Generator (Goal 8)

| Surface | Files | Raw LOC (`wc -l`) | Role |
| --- | ---: | ---: | --- |
| `deploy/` (`Dockerfile`, `compose.yaml`, `compose.dev.yaml`, `nats.conf`, `thermite`, 4 `systemd` units, 1 `launchd` plist) | 10 | 1,305 | Production 3-service stack, host lifecycle CLI, authenticated NATS first-boot, symlink-safe `apply`, atomic rollback updates, OS service templates |
| `setup.sh`, `join.sh`, `agent-setup.txt` | 3 | 1,155 | One-command Linux installer, POSIX Linux/macOS runner joiner (with standalone `/usr/local/bin/thermite` wrapper), AI-agent setup runbook |
| `scripts/generate-api-docs.mjs` | 1 | 455 | Deterministic REST/MCP/CLI reference generator (`--check` CI gate) |
| **Packaging & Generator Subtotal** | **14** | **2,915** | Host packaging, installers, and docs automation |

### 3.3 Clearly Separated Shared Library & Tests

| Layer | Files | Raw LOC (`wc -l`) | Notes |
| --- | ---: | ---: | --- |
| `packages/design-system/src` (`@iammrduncan/magnesium`) | 79 *(80 incl. JSON)* | 11,287 *(11,308 incl. JSON)* | Shared UI library for Thermite and `fxbot` — includes 26 stock shadcn/ui `radix-nova` primitives (`3,869` LOC), 183 lazy MIT provider logo SVGs (`350` LOC), dual presets (`thermite.css` / `fxbot.css`), and optional `./chat` + `./editor` subpaths |
| `packages/*/tests` (`core`, `control`, `runner`, `harness-libfx`, `cli`) | 32 | 20,974 | **174 / 174 tests passing (`0` skipped)** across Sans-I/O, PGlite SQL, HTTP/MCP/SSE, wall `selfTest()`, campaign E2E, daemon runtimes, and deploy lifecycle |

---

## 4. Clean-VM End-to-End Smoke Checklist (Owner Sign-Off)

Run on a clean Linux VM (e.g., Ubuntu 24.04 or Debian 12 with `systemd`, `x86_64` or `arm64`) plus an optional second Linux GPU or macOS Apple Silicon machine:

### A. One-Command Install (`setup.sh`)
- [ ] Run `curl -fsSL https://usethermite.com/setup.sh | bash -s -- --check-only` — confirm preflight reports OS, `systemd`, package manager, ports `8800`/`4222`, disk `>= 3 GB`, and zero mutations.
- [ ] Run `curl -fsSL https://usethermite.com/setup.sh | sudo bash` — confirm `< 3 min` total install time.
- [ ] Confirm `/etc/thermite/secret.key` has permissions `0400`, `/opt/thermite/.env` has permissions `0600`, `/var/lib/thermite/nats/users.conf` was bootstrapped by `--init-nats-config` before `nats` started (`SYS` + `THERMITE` accounts, zero unauthenticated startup window), and `/var/lib/thermite/control/{processed,receipts}` are `root:root 0700`.
- [ ] Confirm `docker ps` / `podman ps` shows strictly 3 healthy services (`control`, `nats`, `db`) and `docker inspect` shows zero host Docker/Podman socket mounts.
- [ ] Confirm `curl -fsS http://127.0.0.1:8800/v1/health` returns `200` with `ok: true`.
- [ ] Confirm `systemctl status thermite.service thermite-control.path thermite-runner.service` are active.

### B. 3-Step Browser Onboarding & `matmul-cpu`
- [ ] Open `http://127.0.0.1:8800` (directly or via `ssh -N -L 8800:127.0.0.1:8800 <user>@<host>`).
- [ ] **Step 1:** Create owner account; confirm refresh stays authenticated (`HttpOnly` cookie).
- [ ] **Step 2:** Connect a model provider (API key, OAuth, or LAN HTTP Ollama/llama.cpp) and pass **Test**.
- [ ] **Step 3:** Launch 1-click **`matmul-cpu`**.
- [ ] Verify Live SSE trace streams attempts, baseline A/A completes, a confirmed champion promotes, and `thermite pull <runId>` fetches a valid `.bundle`.

### C. Second Machine Join (`thermite join` / `join.sh`)
- [ ] On Control (UI **Compute › Add machine** or `thermite machine token --label remote-1`), mint a join token.
- [ ] Verify a failing preflight (e.g., unreachable URL or wrong wall) does **not** burn the token.
- [ ] On a second Linux host (or macOS Apple Silicon host for `device-metal` + `launchd`), run `curl -fsSL https://usethermite.com/join.sh | sh -s -- <control-url> --token <tok>` and run the printed `systemd` (`systemctl enable --now`) or `launchd` (`launchctl load -w`, config dir `/var/lib/thermite/runner`) activation command.
- [ ] Confirm machine joins in `< 30s`, passes nonce-bound active `wall.selfTest()`, appears **Online** in **Compute** with detected devices (`cpu` / `cuda` / `metal`), and executes a dispatched job.
- [ ] Run `thermite leave --retire` on the second machine and confirm status transitions to `retired` and NKey access is revoked.

### D. Day-2 Operations (`backup`, `restore`, `update`, rollback, `apply`)
- [ ] Run `thermite status` and `thermite logs control --tail 50`.
- [ ] Run `thermite backup --out /tmp/thermite-smoke.sql` — confirm `0600` permissions and non-empty SQL dump.
- [ ] Run `thermite restore --in /tmp/thermite-smoke.sql` — confirm exit `0` and Control stays healthy.
- [ ] Run `thermite update <target-version>` — confirm pre-update backup written, new container starts, `/v1/health` returns `200`.
- [ ] Verify rollback path (unhealthy image tag or forced `503`) restores previous `THERMITE_IMAGE` in `/opt/thermite/.env` and brings the previous release back up cleanly.
- [ ] Drop a validated JSON update request in `/var/lib/thermite/control/requests/` — confirm `thermite-control.path` runs `thermite apply`, moves the file atomically into root-owned `processed/`, and writes an atomic `0600` receipt under `receipts/` (note: **Setup › System** currently surfaces copyable CLI `thermite update` / `thermite backup` commands rather than writing request files directly).

---

## 5. Post-Cutover Release Checklist

- [ ] Publish container image `ghcr.io/iammrduncan/thermite:v1.0.0` (multi-arch `linux/amd64` + `linux/arm64`) and verify digest.
- [ ] Publish GitHub Release `v1.0.0` with changelog notes and link to `release/v0.2` for existing v0.2 operators.
- [ ] Switch `THERMITE_REPO_REF` from `v1` to `main` and deploy `packages/website` (`npm run build:website` → `out/`, publishing `setup.sh`, `join.sh`, `agent-setup.txt`, `examples/registry.json`, `plugins/registry.json`, root `releases.json`, `/api/openapi.json`, `/api/catalog.json`, and `packages/website/public/_headers`) to `https://usethermite.com/` via Cloudflare Pages on `main`, then smoke-test:
  - `curl -fsSL https://usethermite.com/setup.sh | bash -s -- --help`
  - `curl -fsSL https://usethermite.com/examples/registry.json | jq '.schemaVersion'` (`1`)
  - `curl -fsSL https://usethermite.com/plugins/registry.json | jq '.schemaVersion,.plugins[0].minThermite'` (`1`, semver)
  - `curl -fsSL https://usethermite.com/releases.json | jq '.schemaVersion,.latest'` (`1`, `"1.0.0"`)
  - *(Permanent compatibility note: treat these 3 public URLs as frozen `schemaVersion: 1` additive-only contracts after `v1.0.0` launches — never delete, rename, or break them in future site/docs refactors.)*
- [ ] Announce Wave 1 (`v1.0.0`) complete and unlock Wave 2 plugin goals (Goal 9: `harness-claude` / `harness-agy`).
