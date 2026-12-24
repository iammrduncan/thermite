---
title: Back up, update, and operate Thermite Control
description: Run day-2 host lifecycle commands, back up and restore PostgreSQL (including thermy_fxbot), perform rollback-safe updates, rotate sealed secret keys, and disable Thermy or uninstall cleanly.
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
- `/etc/thermite/thermite.env` and `/opt/thermite/.env`
- `/var/lib/thermite/data` (mirrored Git repositories, Judge snapshots, and local blobs)

### Verify and run a restore

Keep the companion `.thermy.sql.gz` file beside the main dump so `thermite restore` detects and restores both databases automatically:

```sh
# Restore on an isolated Control host of the same version with runners disconnected
sudo thermite restore --in /var/lib/thermite/backups/manual-backup.sql.gz
```

1. Confirm `thermite restore` exits with `0` and prints `restore complete from ... (and ...thermy.sql.gz)` when a companion dump was present.
2. Start Control (`sudo thermite up`), sign in, and compare a known run's baseline, verdicts, and Knowledge items against your inventory before reconnecting runners.

## Update Control with automatic rollback

`thermite update [version]` automates safe upgrades without leaving Control half-updated:

```sh
# Update to a pinned release tag (or omit the tag to re-pull the current THERMITE_IMAGE)
sudo thermite update v1.0.1
```

What `thermite update` does:

1. Runs an automatic pre-update backup to `/var/lib/thermite/backups/pre-update-<timestamp>.sql.gz` (plus `.thermy.sql.gz` if `thermy_fxbot` exists).
2. Atomically updates `THERMITE_IMAGE` in `/opt/thermite/.env`.
3. Pulls the new `control` image, verifies NATS auth config and `thermy_fxbot` DB readiness, and restarts Compose.
4. Polls `http://127.0.0.1:<port>/v1/health` (controlled by `THERMITE_HEALTH_TIMEOUT`, default `60s`). If Control does not return `200`, `thermite update` **automatically rolls back `/opt/thermite/.env` and restarts the previous image**.

Because the Control container never mounts the host Docker/Podman socket, host `systemd` (`thermite-control.path` → `thermite-control.service`) watches `/var/lib/thermite/control/requests/*.json` and runs `thermite apply` for allowlisted host actions (`update`, `backup`, `enroll-local-runner`), isolating each request into root-owned `0700` `processed/` before parsing with `O_NOFOLLOW` and writing `0600` JSON receipts to `/var/lib/thermite/control/receipts/`.

To check whether connected runners also need an upgrade after updating Control, run `thermite system updates --json` and follow any printed `join.sh --upgrade --version v<controlVersion>` command.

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

After restarting, re-save your model provider keys and Git credentials in **Setup › Providers** and **Setup › Git**, then verify each connection with **Test**.

## Run Control without Thermy (`--no-thermy`)

To omit the bundled Thermy assistant and skip `thermy_fxbot` database provisioning during initial install:

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash -s -- --no-thermy
```

To disable Thermy on an existing installation:

1. Set `THERMITE_DISABLE_THERMY=1` in `/opt/thermite/.env`.
2. Restart Control with `sudo thermite down && sudo thermite up`.

## Uninstall Thermite

```sh
# Remove systemd units, /usr/local/bin/thermite, and /opt/thermite while keeping data and config
sudo thermite uninstall

# Remove everything including /var/lib/thermite, /etc/thermite, and Compose volumes
sudo thermite uninstall --purge
```

`thermite uninstall` prints any distro packages recorded by `setup.sh` in `/etc/thermite/packages` so you can remove them manually if desired, and enforces canonical path guards so system directories cannot be deleted even if env overrides are misconfigured.

## Verify it worked

- Run `sudo thermite status` and confirm `control`, `nats`, and `db` are running and `control health: ok` is reported.
- Verify backup permissions with `ls -la /var/lib/thermite/backups/` (files must be mode `0600`, directory `0700`).
- Confirm `thermite system updates --json` reports the expected Control version and runner compatibility status.

For all host wrapper and Control environment variables and file paths, see [Configuration and environment reference](../reference/configuration-and-env.md).
