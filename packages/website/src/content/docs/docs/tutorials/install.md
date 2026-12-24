---
title: Install Thermite
---

One command sets up Control and a local runner on Linux. You can run your first campaign on the same machine.

## Install Control and the local runner

Use a Linux machine with an x86-64 or ARM64 CPU, **systemd** and apt, dnf, zypper or pacman. The installer targets `v1.0.0` by default. Check the [release registry](/releases.json) before installing. If the stable channel is empty, wait for the stable release or use the [development setup](https://github.com/iammrduncan/thermite/blob/v1/docs/v1-quickstart.md#5-running-from-source-checkout).

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash
```

Review the packages, services and files the installer lists. Enter `y` to proceed. Setup starts Control, PostgreSQL and NATS, then enrolls the local runner. Check the final messages for the Control address and any runner warnings.

## Optional preflight check

To check the host before installing anything, use this command instead. Keep ports `8800` and `4222` available and leave at least 3 GB free on the volume holding `/var/lib`.

```sh
curl -fsSL https://usethermite.com/setup.sh | bash -s -- --check-only
```

If a check fails, fix the reported issue and repeat the check. After **Preflight passed**, use the install command above.

## Open Control

Open `http://127.0.0.1:8800` in a browser on the Linux host. For a remote host, use the SSH tunnel shown by the installer and open that address locally.

Create your owner account. If the installer reported a runner warning, check `sudo systemctl status thermite-runner.service` and resolve it before launching a campaign.

Next, connect a local or hosted model for your first campaign. Hosted models may charge for usage. Adding another machine is optional.

For additional machines, [add a runner](/docs/how-to/add-a-runner/).

**Next** · [Your first campaign](/docs/tutorials/first-run/)
