---
title: Back up, update, and operate Thermite Control
description: Run day-2 host lifecycle commands, manage your owner profile and password, back up and restore PostgreSQL (including thermy_fxbot), perform updates with honest rollback and runner steps, rotate sealed secret keys, and disable Thermy or uninstall cleanly.
diataxis: how-to
---

Use the `/usr/local/bin/thermite` host wrapper (`deploy/thermite`) installed by `setup.sh` to start, stop, inspect, back up, restore, update, and uninstall a production Thermite Control stack.

**Prerequisites:** A Linux host installed via `setup.sh` ([install guide](../tutorials/install.md)) with `sudo` access on the Control host.

## Start, stop, check status, and tail logs

```sh
# Start the 3-service Compose stack (bootstraps NATS NKeys/users.conf and thermy_fxbot DB automatically)
sudo thermite up

# Stop services without deleting persistent volumes
sudo thermite down

# Check container status, Control /v1/health, and local runner systemd state
sudo thermite status

# Forward structured JSON status queries to the Node CLI
thermite status --json

# Tail Compose logs for control, nats, or db
sudo thermite logs control --follow --tail 100
```

> Note: `thermite logs query|facets|context|tail` passes straight through to Control's unified telemetry CLI, while `thermite logs [control|nats|db]` reads Compose container logs.

## Back up and restore PostgreSQL (dual-database)

`thermite backup` runs `pg_dump` against the `db` service and writes an atomic `0600` SQL dump (default `/var/lib/thermite/backups/thermite-<YYYYMMDDTHHMMSSZ>.sql.gz`). When Thermy is enabled and the `thermy_fxbot` database exists, `thermite backup` automatically writes a matching companion dump (`--clean --if-exists`) next to the main file (for example, `backup.sql.gz` and `backup.thermy.sql.gz`).

```sh
# Create an atomic compressed backup in /var/lib/thermite/backups/
sudo thermite backup

# Or write to an explicit path (.sql.gz or .sql)
sudo thermite backup --out /var/lib/thermite/backups/manual-backup.sql.gz
```

Store encrypted off-host copies of your backups, and back up your encryption key and host configuration **separately** from the SQL dump:

- `/etc/thermite/secret.key` (`0400` AES-256-GCM master key — required to decrypt sealed provider keys and Git credentials in `thermite_secrets`)
- `/etc/thermite/thermite.env` (`0640 root:thermite`), `/etc/thermite/runner.env` (`0600 root:root`, if created), and `/opt/thermite/.env` (`0600`)
- `/var/lib/thermite/data` (mirrored Git repositories, Judge snapshots, and local blobs) and `/var/lib/thermite-runner` (`0700 thermite-runner:thermite-runner`, local runner enrollment config and NKey)

### Verify and run a restore

Keep the companion `.thermy.sql.gz` file beside the main dump so `thermite restore` detects and restores both databases automatically:

```sh
# Restore on an isolated Control host of the same version with runners disconnected
sudo thermite restore --in /var/lib/thermite/backups/manual-backup.sql.gz
```

1. Confirm `thermite restore` exits with `0` and prints `restore complete from ... (and ...thermy.sql.gz)` when a companion dump was present.
2. Start Control (`sudo thermite up`), sign in, and compare a known run's baseline, verdicts, and Knowledge items against your inventory before reconnecting runners.

## Manage your owner profile and password (`#/profile`)

Open **Profile** (`#/profile`) from the bottom-left account menu in an interactive owner browser session (Bearer tokens cannot call `/v1/auth/profile` or `/v1/auth/password`):

- **Profile details:** Upload or remove an avatar photo (PNG, JPEG, or WebP up to `10 MiB`, center-cropped to `160×160`), change your display name (up to `80` chars), or update your sign-in username (`[A-Za-z0-9._-]+`, up to `64` chars).
- **Rotate owner password:** Enter your current password and a new password (`>= 8` characters), then click **Update password** (`POST /v1/auth/password`). Rotating the password automatically signs out all other active browser sessions and emits an `auth.password_change` entry in `thermite_audit`.

> **Forgotten owner password recovery:** Thermite v1 does not currently ship a self-service email reset flow or a built-in `thermite reset-password` CLI command. If you lose the owner password on a self-hosted Control host, either restore a known-good backup (`sudo thermite restore`) or use direct PostgreSQL admin access on the host (`db` service) to clear active sessions and reset the `thermite_owners` row so the onboarding bootstrap flow (`POST /v1/auth/bootstrap`) can create a fresh owner password without wiping campaigns or runs.

## Update Control and runners

### Check release status and update channels (`#/setup/system`)

Open **Setup › System** (`#/setup/system`) and inspect the **Control updates** card (or click **Check now**), or run from the CLI:

```sh
thermite system updates --json
```

Control selects its update channel automatically from its running semantic version (`packages/core/src/registries.ts`):

- **`prerelease` channel:** Installs running a prerelease (such as `1.0.0-alpha.0`) or `< 1.0.0` compare against `releases.latest` so the `1.0.0` cutover is detected automatically.
- **`stable` channel:** Installs on stable `>= 1.0.0` compare strictly against `releases.channels.stable`.

When `offlineMode: true` is active, external release checks pause (`0` outbound calls) while Control still resolves `minRunnerVersion` locally from its bundled `releases.json`.

### Prepare in-flight runs before restarting

Before running `thermite update` or `thermite down`:

1. Control persists evaluation continuations for active Judge, Clean-Room, Baseline, and Rejudge jobs and re-attaches to still-running runner jobs (and unread JetStream results) automatically once Control restarts — only ephemeral `worker_preview` jobs cancel on restart.
2. Pausing active runs (`thermite runs pause <runId>`) before upgrades remains good optional hygiene when you want a completely quiet maintenance window.
3. Runners stay running independently and automatically reconnect to NATS JetStream once Control restarts.

### Update a `setup.sh` host stack (`thermite update`)

```sh
# Update to a pinned release tag (or omit the tag to re-pull the current THERMITE_IMAGE)
sudo thermite update v1.0.1
```

What `thermite update` (`deploy/thermite`) does:

1. Runs an automatic pre-update backup to `/var/lib/thermite/backups/pre-update-<timestamp>.sql.gz` (plus `.thermy.sql.gz` if `thermy_fxbot` exists).
2. Atomically updates `THERMITE_IMAGE` in `/opt/thermite/.env`.
3. Pulls the new `control` image, verifies NATS auth config and `thermy_fxbot` DB readiness, and restarts Compose.
4. Polls `http://127.0.0.1:<port>/v1/health` (controlled by `THERMITE_HEALTH_TIMEOUT`, default `60s`). If Control does not return `200`, `thermite update` rolls back `THERMITE_IMAGE` in `/opt/thermite/.env` and restarts the previous image.

> **Warning — automatic rollback is image-only:** When a post-update health check fails (`deploy/thermite`), `thermite update` reverts **`THERMITE_IMAGE` only** — it does **not** automatically restore `/var/lib/thermite/backups/pre-update-<timestamp>.sql.gz`. If the newer Control image applied forward-only PostgreSQL migrations before failing health checks, you must manually restore that pre-update backup (`sudo thermite restore --in /var/lib/thermite/backups/pre-update-<timestamp>.sql.gz`) before starting the older image.

### Upgrade the host CLI (`/opt/thermite/app`), local runner, and remote runners

`thermite update` updates **only the `control` container image** — it does **not** overwrite `/opt/thermite/app`, create OS users, edit `/etc/subuid`/`/etc/subgid`, or rewrite `/etc/systemd/system/thermite-runner.service` (by design, `thermite-control.service` runs under `ProtectSystem=strict` so Control-triggered updates cannot mutate host accounts or systemd units).

> **Upgrading from pre-`v1.0.0-alpha.5` hosts:** Re-run `setup.sh` first so `/opt/thermite/thermite`, `/opt/thermite/app`, `thermite-control.service`, and `thermite-runner.service` are refreshed to `v1.0.0-alpha.5` (older `/opt/thermite/thermite` installs do not yet include `upgrade-local-runner` or the rootless-Podman-compatible `thermite-control.service` unit).

Once the host wrapper is on `v1.0.0-alpha.5` or newer, you can migrate an existing local `thermite-runner.service` unit off Control's legacy `thermite` user (or switch an existing `wall-host` unit to `wall-container` once rootless containers are reachable as `thermite-runner`) with:

```sh
sudo thermite upgrade-local-runner
# Or explicitly switch an existing wall-host unit to container wall:
sudo thermite upgrade-local-runner --wall container
```

`sudo thermite upgrade-local-runner` creates the `thermite-runner` user (never in groups `thermite` or `docker`), copies (`cp -p`) local runner state (`runner.json`, `runner.nk`, `bus-ca.pem`, `dedup.json`) from `/var/lib/thermite/runner` to `/var/lib/thermite-runner` (`0700`, leaving legacy files under `/var/lib/thermite/runner` intact unless you remove them after verifying), migrates runner-specific env overrides (`THERMITE_PLUGINS_DIR`, `THERMITE_NATS_PREFER_WS`, `THERMITE_WS_FALLBACK_URL`) into `/etc/thermite/runner.env` (`0600 root:root`), configures rootless Podman prerequisites (`/etc/subuid`, `/etc/subgid`, `loginctl enable-linger thermite-runner`, `video`/`render`, `TMPDIR=/var/lib/thermite-runner/tmp` so container bind mounts succeed while preserving `PrivateTmp=yes`, and systemd `Delegate=yes` when `--wall container` is active), rewrites `thermite-runner.service`, and restarts the local runner.

After updating Control, inspect `thermite system updates --json` for any `outdated` or `incompatible` runners (including the local host runner) and run the printed upgrade command on each runner machine:

```sh
curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade --version v<controlVersion>
```

For air-gapped runner hosts, set `THERMITE_SOURCE_DIR=/path/to/thermite` and run `join.sh --upgrade` locally ([operate NATS and air-gapped](operate-nats-and-airgapped.md)).

### Upgrade a custom Docker / Podman Compose stack (without `setup.sh`)

If you run `deploy/compose.yaml` directly without the `/usr/local/bin/thermite` host wrapper:

```sh
# 1. Back up both databases first (thermite and thermy_fxbot if enabled)
docker compose -f deploy/compose.yaml exec -T db pg_dump -U thermite thermite | gzip > pre-update.sql.gz
docker compose -f deploy/compose.yaml exec -T db pg_dump -U thermite --clean --if-exists thermy_fxbot | gzip > pre-update.thermy.sql.gz

# 2. Update THERMITE_IMAGE in .env to the target release tag or digest, then pull and recreate
docker compose -f deploy/compose.yaml pull control
docker compose -f deploy/compose.yaml up -d --no-build control

# 3. Verify health
curl -fsS http://127.0.0.1:8800/v1/health
```

### Performance, HTTP/2 Proxies, Upgrade Backfill & Audit Retention

- **HTTP/2 reverse proxy (recommended for multi-tab access):** Control negotiates `br` / `gzip` compression, serves immutable content-hashed plugin bundles, and pauses SSE streams on background tabs (`document.hidden`) so plain HTTP/1.1 stays well under the 6-connection browser cap. Placing Control behind an HTTP/2 TLS reverse proxy (such as Tailscale Serve, Caddy, or nginx) multiplexes all browser tabs over a single TCP connection and eliminates HTTP/1.1 connection-slot contention completely. Ensure your proxy disables buffering for SSE endpoints (`/v1/runs/*/live`, `/v1/logs/live`, `/v1/plugins/thermy/stream`).
- **Upgrading past migration `019_perf_indexes_and_cost_columns`:** On first boot after upgrading from `v1.0.0-alpha.3`, Control records applied migrations in `thermite_schema_migrations` (skipping redundant full-table `017` JSONB scans on future restarts) and runs a non-blocking, resumable batched background backfill (`1,000` rows/batch) to populate `modeled_cost_usd`, `stored_payload_bytes`, and `content_preview` on historical `thermite_llm_requests` rows. Live reads remain immediately available during backfill via zero-regex fallback pricing.
- **`thermite_audit` retention:** Telemetry GC automatically prunes `thermite_audit` rows older than the default 90-day retention window in bounded batches alongside log and LLM payload retention, preventing unbounded audit-table growth on long-lived Control hosts.

### Migrating from `v0.2.x` to `v1`

Thermite `v1` is a cleanroom architecture built on PostgreSQL 18 and NATS JetStream (retiring `v0.2` SQLite state and the `rig` model). There is **no in-place `v0.2.x → v1` database migration**: install `v1` on a fresh host or volumes, re-enroll runners with `join.sh`, and port existing campaign manifests to `v1` `thermite.yaml` ([Campaign YAML reference](../reference/campaign-yaml.md)).

Because the Control container never mounts the host Docker/Podman socket, host `systemd` (`thermite-control.path` → `thermite-control.service`) watches `/var/lib/thermite/control/requests/*.json` and runs `thermite apply` for allowlisted host actions (`update`, `backup`, `enroll-local-runner`), isolating each request into root-owned `0700` `processed/` before parsing with `O_NOFOLLOW` and writing `0600` JSON receipts to `/var/lib/thermite/control/receipts/`.

## Rotate the sealed secret master key

`/etc/thermite/secret.key` seals stored model provider keys, Git credentials, and plugin secrets via AES-256-GCM. Replacing it invalidates existing ciphertexts in `thermite_secrets`, so `thermite rotate-key` refuses to run while sealed rows exist unless you pass `--force`:

```sh
# 1. Take a fresh backup first
sudo thermite backup

# 2. Rotate /etc/thermite/secret.key (backs up old key to secret.key.bak.<timestamp>)
sudo thermite rotate-key --force

# 3. Restart Control
sudo thermite down && sudo thermite up
```

After restarting, re-save your model provider keys and Git credentials in **Setup › Providers** and **Setup › Git & Sync**, then verify each connection with **Test**.

## Run Control without Thermy (`--no-thermy`)

To omit the bundled Thermy assistant and skip `thermy_fxbot` database provisioning during initial install:

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash -s -- --no-thermy
```

To disable Thermy on an existing installation:

1. Set `THERMITE_DISABLE_THERMY=1` in `/opt/thermite/.env`.
2. Restart Control with `sudo thermite down && sudo thermite up`.

Running without Thermy restores the built-in Home readiness view, opens **Campaigns › New campaign** directly into Full Manual (skipping Step 1's guided picker), and enables the legacy Teacher bootstrap controls (**Let bootstrap choose runtime**, **Build setup with Teacher**, **Switch model**, and **Ask Teacher to revise**). See [Create a campaign](create-a-campaign.md).

## Uninstall Thermite

```sh
# Remove systemd units, /usr/local/bin/thermite, and /opt/thermite while keeping data and config
sudo thermite uninstall

# Remove everything including /var/lib/thermite, /var/lib/thermite-runner, /etc/thermite, and Compose volumes
sudo thermite uninstall --purge
```

`thermite uninstall` prints any distro packages recorded by `setup.sh` in `/etc/thermite/packages` so you can remove them manually if desired, and enforces canonical path guards so system directories cannot be deleted even if env overrides are misconfigured.

## Verify it worked

- Run `sudo thermite status` and confirm `control`, `nats`, and `db` are running and `control health: ok` is reported.
- Verify backup permissions with `ls -la /var/lib/thermite/backups/` (files must be mode `0600`, directory `0700`).
- Confirm `thermite system updates --json` reports the expected Control version and runner compatibility status.

For all host wrapper and Control environment variables and file paths, see [Configuration and environment reference](../reference/configuration-and-env.md).
