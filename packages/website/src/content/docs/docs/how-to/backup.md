---
title: Back up and restore
---

Plan how to recover campaign history before updating Control.

## Inventory the data

Identify the Control database, repositories and retained artifacts you need to recover.

## Create a backup

On the Control host, run `sudo thermite backup`. Record the path printed by the command. The SQL dump contains PostgreSQL data. If the Thermy database exists, the command also writes a companion dump. For example, `backup.sql.gz` and `backup.thermy.sql.gz` belong together. Store protected copies off the host. Back up the encryption key, configuration and any files held outside the database separately. Keep the recovery material apart from the dump.

## Verify the restore

Use an isolated Control installation of the same version with an empty database. Keep runners disconnected. Restore the protected configuration. Keep the companion file beside the main dump so the restore can find it. Run `sudo thermite restore --in backup.sql.gz` with the path to the saved dump. Check the command status, sign in and compare a known run’s baseline, verdicts and artifacts to your inventory. Resolve missing files or decryption errors before switching traffic.

**Next** · [Changelog](/docs/changelog/)
