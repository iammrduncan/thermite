# `@thermite/cli`

Unified command-line client for Thermite Control and compute runners (`thermite` binary in [`src/bin.ts`](src/bin.ts), programmatic `runCli` entrypoint in [`src/index.ts`](src/index.ts)). It auto-registers every action in `@thermite/core/api` (`CORE_ACTIONS`, `35` actions) alongside `15` ergonomic workflow commands, emits plain ASCII tables by default (zero ANSI escape codes), and supports `--json` everywhere for scripting.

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

[`src/generated.ts`](src/generated.ts) builds subcommands directly from `CORE_ACTIONS` across `11` resource groups (`campaigns`, `runs`, `attempts`, `promotions`, `needs`, `machines`, `kb`, `settings`, `tokens`, `plugins`, `terminal`), keeping CLI flags in lockstep with REST and MCP schemas.

- Route parameters (`:runId`, `:machineId`, `:collectionId`, `:grantId`) can be passed positionally or as named flags.
- Flags accept `--camelCase`, `--kebab-case`, or `--snake_case`. Booleans also accept `--no-<flag>`.
- Array flags accept repeated flags, comma-separated values, or JSON arrays. String and JSON object flags read file contents from `@<path>` (escape a literal leading `@` with `\@`).

```sh
thermite runs list --limit 10 --json
thermite campaigns validate --yaml @thermite.yaml --json
thermite kb search --query "cache blocking" --include-transcripts --json
thermite runs update-config run_01 --patch '{"live":false}' --json
```

Run `thermite <group> --help` or `thermite <group> <subcommand> --help` for exact flags, types, defaults, and routes.

## Ergonomic commands

[`src/ergonomic.ts`](src/ergonomic.ts) defines `15` workflow commands over the API client, `@thermite/runner`, and Docker/Podman Compose:

| Command | Purpose and key flags |
| --- | --- |
| `init` | Scaffold `thermite.yaml` (`--mode hill_climb\|goal\|research`, `--name`, `--out`, `--force`). |
| `run [file]` | Validate/dry-run or create a campaign and start a run (`--dry-run`, `--name`, `--repo-url`, `--no-live`, `--machine-ids`). Defaults to `thermite.yaml`. |
| `status` | Aggregate `/v1/health`, runs, open needs, and enrolled machines. |
| `pull <runId>` | Create a Git bundle via `git-sync` (`--since` / `--since-commit`, `--out` copies the local `.bundle` file only against loopback Control URLs). |
| `machine token` | Mint a one-time join token (`--label <name>`, `--ttl <seconds>`) and print the `thermite join` command. |
| `join` | Enroll a compute runner directly (`join <url> --token <tok>`) or via P2P (`join --pair <tok>`). Flags: `--name`, `--config-dir`, `--wall container\|host`, `--skip-service`, `--pair`, `--via auto\|direct\|tailscale\|wireguard\|webrtc`, `--signal-url`, `--turn`, `--tailscale-auth-key-file`. |
| `pair [<tok>]` | Alias for P2P pairing via the `p2p-webrtc` runner plugin using `--pair` or `THERMITE_PAIR_TOKEN` and the same transport flags as `join`. |
| `runner` | Run the compute runner daemon until `SIGINT`/`SIGTERM` (`--config-dir`, `--work-dir`, `--wall container\|host`, `--heartbeat-ms`). |
| `leave` | Remove local `runner.json` and `runner.nk` (`--config-dir`, `--machine-id`, `--retire`). |
| `up` / `down` | Start (`--no-detach`) or stop (`--volumes`) the Compose stack. |
| `logs [service]` | Tail Compose logs (`--follow`, `--tail <n>`). |
| `update` | Run `compose up -d --pull always` to refresh the stack. |
| `backup` / `restore` | Dump (`--out <file>`) or restore (`--in <file>`) PostgreSQL via `pg_dump` / `psql` (`--db-service`, `--db-user`, `--db-name`). |

All Compose lifecycle commands (`up`, `down`, `logs`, `update`, `backup`, `restore`) accept `--runtime docker|podman`, `--compose-file <path>`, and `--dry-run`.

```sh
thermite init --mode hill_climb --name matmul-cpu
thermite run thermite.yaml --dry-run --json
thermite join https://control.example --token thm_join_example --wall container
thermite pair thm_pair_v1_example --via auto --signal-url wss://signal.example/signal --turn turns://turn.example:5349
```

## Environment variables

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
