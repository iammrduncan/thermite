---
title: Install Thermite
description: Install Thermite Control and a local runner on Linux with setup.sh, finish 3-step onboarding, and verify that Control is healthy.
diataxis: tutorial
---

In this tutorial you install **Thermite Control** and a local compute runner on one Linux machine, create your owner account, connect and test a model provider, and confirm the stack is healthy.

You finish with a running Control instance at `http://127.0.0.1:8800`, ready to launch your first campaign.

## Prerequisites

- A Linux machine (`x86_64` or `arm64`) running `systemd` with `apt-get`, `dnf`, `zypper`, or `pacman` (on WSL2, enable `systemd=true` in `/etc/wsl.conf` first).
- Ports `8800` (Control HTTP) and `4222` (NATS) available, and at least `3 GB` free on `/var/lib`.
- No snap-installed Docker (`setup.sh` rejects `/snap/bin/docker`; it reuses Docker CE or Podman, or installs distro Podman + Compose v2).
- Credentials for one model provider — an API key (such as Anthropic, OpenAI, or OpenRouter), an OAuth-supported provider account, or a local server such as Ollama on `http://127.0.0.1:11434/v1`.

Check the [changelog](../changelog.md) for current release highlights.

> **Evaluating on macOS or without `sudo` / `systemd`?** The production `setup.sh` installer below requires Linux with `systemd`. If you are evaluating on a MacBook or a host where `curl | sudo bash` is restricted, you have two alternatives without modifying host services:
> - **Zero-container live preview (`npm run dev:portal`):** Clone the repository with Node.js `>= 22.19` and run `npm ci && npm run dev:portal` to launch an in-process PGlite + JetStream playground on `http://127.0.0.1:8800` ([Develop from source](../how-to/develop-from-source.md)).
> - **Direct Compose stack:** Run `deploy/compose.yaml` (or `deploy/compose.dev.yaml`) directly with Docker Desktop, OrbStack, or Podman — no `setup.sh` or `systemd` required ([Operate NATS and air-gapped](../how-to/operate-nats-and-airgapped.md)).

## 1. Run the preflight check and installer

To inspect host readiness without modifying anything or using `sudo`, run `--check-only` first:

```sh
curl -fsSL https://usethermite.com/setup.sh | bash -s -- --check-only
```

When you are ready to install on your Linux host, run the interactive installer:

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash
```

Before downloading images or writing host files, `setup.sh` prints the exact install plan: system packages (if Podman needs installation), Node.js (`>= 22.19`, installed under `/opt/thermite/node` if absent), the host CLI/runner bundle (`/opt/thermite/app`), Compose images (`control`, `nats`, `db`), directories (`/etc/thermite`, `/opt/thermite`, `/var/lib/thermite`, `/var/lib/thermite-runner`), `/usr/local/bin/thermite`, and `systemd` units (`thermite.service`, `thermite-control.path`, `thermite-control.service`, and `thermite-runner.service` running under the dedicated `thermite-runner` user).

Enter `y` to confirm the plan.

> **Tip:** For unattended installs, pass `-y` (`bash -s -- --yes`). To customize ports, container engine, or optional components, pass `--port <port>`, `--engine docker|podman`, `--no-runner`, or `--no-thermy`. If you prefer letting an AI coding agent run setup, point it at [`agent-setup.txt`](../../agent-setup.txt).

When `setup.sh` finishes, it prints the local Control URL and the enrollment status of your local host runner.

## 2. Verify Control and the local runner are healthy

From the Linux host, confirm Control responds on `/v1/health` and the CLI sees both Control and your local runner:

```sh
curl -fsS http://127.0.0.1:8800/v1/health
thermite status
```

`GET /v1/health` returns HTTP `200` with JSON containing the Control version and NATS connection details. `thermite status` reports Control healthy and your local machine enrolled.

If `setup.sh` printed a runner warning or your local runner is not online yet, check its service unit:

```sh
sudo systemctl status thermite-runner.service
```

If any check fails, see [Troubleshoot](../how-to/troubleshoot.md) before continuing.

## 3. Open the Web UI

- **On the Linux host:** open `http://127.0.0.1:8800` in your browser.
- **From another workstation over SSH:** forward port `8800` first, then open `http://127.0.0.1:8800` locally:

  ```sh
  ssh -N -L 8800:127.0.0.1:8800 <user>@<host>
  ```

Control binds to `127.0.0.1:8800` by default so the unbootstrapped setup flow is never exposed on a public interface.

## 4. Complete the 3-step onboarding

Onboarding state persists in PostgreSQL, so refreshing your browser resumes on the current step.

### Step 1: Account

1. Keep the default username (`owner`) or enter the username you want for the initial owner account.
2. Enter a password of at least 8 characters.
3. Click **Create account**.

Control creates the owner account (`POST /v1/auth/bootstrap`) and signs your browser in with an `HttpOnly` session cookie.

### Step 2: Provider

1. Select a provider from the catalog — for example **Anthropic**, **OpenAI**, **OpenRouter**, or a local server such as **Ollama** or **llama.cpp**.
2. Enter your API key, complete OAuth/device-code sign-in, or confirm the local endpoint URL.
3. Click **Test** to verify live connectivity from Control, then connect the provider.

Control seals API keys and OAuth tokens at rest using `/etc/thermite/secret.key` (AES-256-GCM). Once the green provider chip appears at the top of Step 2, click **Continue** to advance to Step 3 (**Campaign**).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/onboarding-provider-dark.webp" />
  <img src="../assets/screenshots/onboarding-provider-light.webp" alt="Thermite onboarding Step 2 showing the model provider catalog for OAuth sign-in, API keys, and local endpoints" />
</picture>

*(You can click **Skip for now** if you only want to inspect Control first, then add a provider later under **Setup › Providers**.)*

### Step 3: Campaign (ready to launch)

You should now see **Start your first campaign** with your local machine listed as online and the **Launch matmul-cpu sample** button enabled. Leave this page open for the next tutorial.

## What you have built

- A running 3-service Compose stack (`control`, authenticated NATS JetStream, and PostgreSQL 18) managed by `systemd`.
- An enrolled local host runner (`thermite-runner.service`) running under its dedicated `thermite-runner` system user (`/var/lib/thermite-runner`, isolated from Control's secrets and data), defaulting to `wall-container` when a container engine is reachable by `thermite-runner` and falling back honestly to `wall-host` otherwise.
- An authenticated owner account and a verified model provider connected to Control.

## Next steps

- **Continue the walkthrough:** [Your first campaign](first-campaign.md) launches the bundled `matmul-cpu` sample from Step 3.
- **Add another machine later:** [Add a runner](../how-to/add-a-runner.md).
- **Understand the stack layout and day-2 commands:** [Architecture](../explanation/architecture.md) and [Back up, update, and operate](../how-to/backup-update-and-operate.md).
