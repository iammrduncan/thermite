# `@thermite/cli`

Unified command-line client for Thermite Control and compute runners (`thermite` binary in [`src/bin.ts`](src/bin.ts), programmatic `runCli` entrypoint in [`src/index.ts`](src/index.ts)). It auto-registers every action in `@thermite/core/api` (`CORE_ACTIONS`), dynamically discovers enabled Control plugin actions from `/v1/catalog.json` (`thermite plugin`), ships ergonomic campaign/telemetry/runner/Compose workflows, emits plain ASCII tables by default (zero ANSI escape codes), and supports `--json` everywhere for scripting.

See the auto-generated [API, MCP & CLI Reference](../../docs/reference/api-mcp-cli.md) for the live count and full specification of every Core action, ergonomic workflow, and host lifecycle command.

## Usage and global flags

```sh
# Installed binary
thermite <command> [args] [flags]

# Directly from a source checkout (Node.js >= 22.19)
node --experimental-strip-types packages/cli/src/bin.ts <command> [args] [flags]
```

| Flag | Description |
| --- | --- |
| `--url <url>` | Control base URL (overrides `THERMITE_URL`; default `http://127.0.0.1:8800`) |
| `--token <token>` | Bearer token (overrides `THERMITE_TOKEN`) or join token for `join` |
| `--json` / `--no-json` | Print pure JSON to stdout (machine-readable) |
| `-h`, `--help` | Show root, resource group, or per-command help |
| `-v`, `--version` | Print the Thermite version |

**Exit codes and redaction:** Exit `0` on success, `1` on runtime or API errors, and `2` on usage errors or `VALIDATION_ERROR` responses. `redactAuth` scrubs Bearer tokens, embedded URL credentials, join/pairing tokens, and TURN credentials before writing errors to stderr.

## Auto-generated `CORE_ACTIONS` commands

[`src/generated.ts`](src/generated.ts) builds subcommands directly from `CORE_ACTIONS` across every core resource group (`API_RESOURCE_GROUPS` in `@thermite/core/api`), keeping CLI flags in lockstep with REST and MCP schemas.

- Route parameters (`:runId`, `:laneId`, `:machineId`, `:collectionId`, `:grantId`, etc.) can be passed positionally or as named flags.
- Flags accept `--camelCase`, `--kebab-case`, or `--snake_case`. Booleans also accept `--no-<flag>`.
- Array flags accept repeated flags, comma-separated values, or JSON arrays. String and JSON object flags read file contents from `@<path>` (escape a literal leading `@` with `\@`).

```sh
thermite runs list --limit 10 --json
thermite runs reset-lane run_01 lane-1 --mode fresh_session --note "Focus on src/kernel.c" --json
thermite campaigns validate --yaml @thermite.yaml --json
thermite campaigns inspect-repo --repo-url https://github.com/org/repo.git --json
thermite kb search --query "cache blocking" --include-transcripts --json
thermite logs query --run-id run_01 --levels error --json
```

Run `thermite <group> --help` or `thermite <group> <subcommand> --help` for exact flags, types, defaults, and routes.

## Dynamic plugin action dispatch (`thermite plugin`)

[`src/plugins.ts`](src/plugins.ts) queries Control's `GET /v1/catalog.json` at runtime to discover every action registered by enabled bundled and optional plugins (`thermy.*`, `web.*`, `dashboards.*`, `notebooks.*`, `nats.*`, `git-sync.*`, `ml.models.*`, `skills-mcp.*`, etc.) with automatic Zod-schema flag parsing and help output:

```sh
thermite plugin list --json
thermite plugin nats overview --json
thermite plugin thermy status --json
thermite plugin web search --query "nvidia cdi podman" --json
```

## Ergonomic CLI & host commands

[`src/ergonomic.ts`](src/ergonomic.ts) exports `ERGONOMIC_CLI_COMMANDS` over the API client, `@thermite/runner`, and Docker/Podman Compose:

| Command | Purpose and key flags |
| --- | --- |
| `init` | Scaffold `thermite.yaml` (`--mode hill_climb\|goal\|research`, `--template <slug>`, `--name`, `--out`, `--force`). |
| `run [file]` | Validate/dry-run or create a campaign and start a run (`--dry-run`, `--name`, `--repo-url`, `--live`/`--no-live`, `--machine-ids`, `--provider`, `--model`, `--effort`). Defaults to `thermite.yaml`. |
| `edit <runId>` | Edit a run's campaign manifest in place with 4-tier mutability checks (`--yaml`, `--editable-paths`, `--image`, `--apply-mode next_attempt\|apply_now`, `--confirm-comparability-break`, `--calibrate-aa`, `--resume`, `--resolve-blocking-needs`, `--dry-run`, `--reason`). |
| `status` | Aggregate `/v1/health`, runs, open needs, and enrolled machines. |
| `pull <runId>` | Fetch or clone run commits over Control's read-only Git Smart HTTP mirror (`--frontier`, `--attempt`, `--clone`, `--out`, `--since`, `--since-commit`). |
| `logs tail` | Stream live unified logs, agent traces, LLM metadata, and domain events over SSE (`/v1/logs/live`). |
| `explorer export` | Stream scrubbed Explorer logs, LLM metadata, and events as JSONL or CSV (`POST /v1/explorer/export`). **Honest Open-Core bounds:** up to `1,000` rows (metadata only) in OSS; up to `50,000` rows / `100 MiB` and `--include-payloads` when the Pro `distill-sft` plugin is installed. |
| `machine token` | Mint a one-time join token (`--label <name>`, `--ttl <seconds>`) and print the `thermite join` command. |
| `detect-devices` | Probe local host hardware devices (`device-cpu`, `device-cuda` + CDI, `device-metal`) without enrolling. |
| `join` | Enroll a compute runner directly (`join <url> --token <tok>`) or via P2P (`join --pair <tok>`). Flags: `--name`, `--config-dir`, `--wall container\|host`, `--devices`, `--device-plugin`, `--artifact-plugin`, `--no-artifact-plugins`, `--skip-service`, `--pair`, `--via auto\|direct\|tailscale\|wireguard\|webrtc`, `--signal-url`, `--turn`, `--tailscale-auth-key-file`. |
| `pair [<tok>]` | Alias for P2P pairing via `p2p-webrtc` using `--pair` or `THERMITE_PAIR_TOKEN` and the same transport flags as `join`. |
| `runner` | Run the compute runner daemon until `SIGINT`/`SIGTERM` (`--config-dir`, `--work-dir`, `--wall container\|host`, `--heartbeat-ms`). |
| `leave` | Remove local `runner.json` and `runner.nk` (`--config-dir`, `--machine-id`, `--retire`). |
| `plugin` | Discover and invoke actions registered by loaded Control plugins via `/v1/catalog.json` (`list`, `<group> <action>`). |
| `up` / `down` | Start (`--no-detach`) or stop (`--volumes`) the Compose stack. |
| `logs [service]` | Show Compose service logs (`--follow`, `--tail <n>`); use `logs query\|facets\|context\|tail` for Control telemetry. |
| `update` | Pull and recreate the Compose stack (`compose up -d --pull always`). |
| `backup` / `restore` | Dump (`--out <file>`) or restore (`--in <file>`) PostgreSQL via `pg_dump` / `psql` (`--db-service`, `--db-user`, `--db-name`). |

All Compose lifecycle commands (`up`, `down`, `logs`, `update`, `backup`, `restore`) accept `--runtime docker|podman`, `--compose-file <path>`, and `--dry-run`.

### Host lifecycle wrapper (`deploy/thermite`)

On Linux hosts installed with `setup.sh`, `/usr/local/bin/thermite` wraps `@thermite/cli` and adds host-only maintenance commands:

- **`thermite apply`** — Atomically processes validated JSON control requests (`update`, `backup`, `enroll-local-runner`) queued in `/var/lib/thermite/control/requests/` into root-owned `processed/` and `receipts/` (triggered by `thermite-control.path`).
- **`thermite mint-local-token`** — Mints a short-lived local runner join token via Control.
- **`thermite upgrade-local-runner [--wall container|host] [--no-start]`** — Privileged host migration creating the dedicated `thermite-runner` user, `/var/lib/thermite-runner` (`0700`), `/etc/thermite/runner.env` (`0600 root:root`), rootless Podman prerequisites, and hardened `thermite-runner.service` (`--wall` overrides an existing unit's wall mode).
- **`thermite rotate-key [--force]`** — Safely rotates `/etc/thermite/secret.key`.
- **`thermite uninstall [--purge]`** — Stops Thermite services and removes service units with canonical path guards (preserving `/var/lib/thermite`, `/var/lib/thermite-runner`, and `/etc/thermite` unless `--purge` is passed).

Host installs also back up and restore both the `thermite` Control database and the companion `thermy_fxbot` database when bundled Thermy is enabled.

```sh
thermite init --template matmul-cpu
thermite run thermite.yaml --dry-run --json
thermite edit run_01 --editable-paths src/kernel.cu --apply-mode next_attempt --resume
thermite explorer export --format jsonl --run-id run_01 --max-rows 500 > logs.jsonl
thermite detect-devices --json
thermite join https://control.example --token thm_join_example --wall container
```

## Environment variables

See [Configuration and environment variables](../../docs/reference/configuration-and-env.md) for the complete reference.

| Variable | Used by | Default / notes |
| --- | --- | --- |
| `THERMITE_URL` | All API commands | `http://127.0.0.1:8800`; overridden by `--url`. |
| `THERMITE_TOKEN` | All API commands | Bearer token; overridden by `--token`. |
| `THERMITE_JOIN_TOKEN` | `join` | Fallback join token when `--token` is omitted (avoids exposing tokens in process argv). |
| `THERMITE_PAIR_TOKEN` | `pair`, `join` | Fallback P2P pairing token when `--pair` / positional token is omitted. |
| `THERMITE_RUNNER_CONFIG_DIR` | `join`, `pair`, `runner`, `leave` | Fallback: `THERMITE_RUNNER_DIR`, then `~/.config/thermite/runner`. |
| `THERMITE_RUNNER_WORK_DIR` | `runner` | Work root directory; overridden by `--work-dir`. |
| `THERMITE_RUNNER_WALL` | `join`, `pair`, `runner` | `container` or `host`; overridden by `--wall`. |
| `THERMITE_RUNNER_HEARTBEAT_MS` | `runner` | Positive integer heartbeat interval; overridden by `--heartbeat-ms`. |
| `THERMITE_RUNTIME` | Compose commands | `docker` (or `podman`); overridden by `--runtime`. |
| `THERMITE_COMPOSE_FILE` | Compose commands | `deploy/compose.yaml` if present, else `deploy/compose.dev.yaml`; overridden by `--compose-file`. |

## Testing and typechecking

```sh
node scripts/test.mjs packages/cli/tests/*.test.ts
npm run typecheck
```
