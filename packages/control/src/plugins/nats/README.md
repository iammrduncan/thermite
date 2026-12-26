# NATS Bus

On-demand NATS and JetStream observability plus restart-persistent stream retention and scaling controls for Thermite's `EVENTS`, `JOBS`, and `LIVE` streams.

## Install & enable

`nats` is bundled with Thermite Control and enabled by default. Disable or re-enable it in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
# Disable the NATS Bus inspection/tuning plugin (Core NATS transport keeps running)
thermite plugins set-enabled nats --enabled false --json

# Re-enable the NATS Bus plugin
thermite plugins set-enabled nats --enabled true --json
```

When disabled on a fresh boot, `nats` creates zero `plugin_nats` tables, zero routes, zero actions, and zero UI assets.

## Configuration & secrets

`nats` has no `plugin.json` manifest settings or secrets. It uses Control's existing NATS connection and optional monitoring environment variables (see [Configuration, environment variables, ports, and paths](../../../../../docs/reference/configuration-and-env.md)):

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `THERMITE_NATS_URL` | `nats://127.0.0.1:4222` | NATS JetStream broker URL(s) used by Control and host-pinning for HTTP monitoring fallback. |
| `THERMITE_NATS_HTTP_URL` | *(derived `:8222`)* | Optional explicit NATS HTTP monitoring URL (for example `http://127.0.0.1:8222`) when `$SYS` account monitoring is unavailable. |

### Telemetry sources & modes

- **Live `$SYS` mode (`source: "sys"`):** Default on production installs with `users.conf` + `system_account: SYS`. Queries JetStream via `$JS.API` and server stats via `$SYS.REQ.SERVER.*`.
- **HTTP fallback (`source: "http"`):** Automatically falls back to pinned HTTP `:8222` monitoring if `$SYS` is unavailable (for example in local dev stacks).
- **JetStream-only (`source: "js_only"`):** Reports JetStream stream/account usage even if both `$SYS` and `:8222` are unreachable.
- **In-memory dev mode (`source: "in_memory"`):** In `dev:portal` without a live broker, reports canonical defaults read-only, permits `--dry-run` previews, and rejects live mutations with `503 SERVICE_UNAVAILABLE`.

## Usage

### Control UI

Open **Setup › NATS Bus** (`#/setup/nats`). Three inner tabs organize operations:

- **Overview:** Broker health, JetStream memory/file storage usage, on-demand throughput rates (`Auto-refresh (5s)` defaults to OFF), and connected account principals.
- **Streams & Consumers:** Live state, message/byte counts, durable runner consumers, and bounded subject breakdowns for `EVENTS`, `JOBS`, and `LIVE`.
- **Retention & Scaling:** Inspect, dry-run preview, apply, or reset stream retention (`maxAgeSec`, `maxBytes`, `maxMsgsPerSubject`, `maxMsgSizeBytes`, `duplicateWindowSec`, `compression`).

### CLI & API actions

Invoke actions via `thermite nats <subcommand>` (or `thermite plugin nats <subcommand>`), REST, or MCP:

```sh
# Inspect broker health, JetStream usage, and a 1-second throughput sample
thermite nats overview --sample-ms 1000 --json

# Inspect EVENTS, JOBS, and LIVE streams and durable consumers
thermite nats streams --json

# Preview a LIVE stream retention change with guardrail checks before applying
thermite nats update-stream-config LIVE \
  --patch '{"maxAgeSec":7200,"maxBytes":536870912}' \
  --dry-run --reason "Extend LIVE retention for multi-hour run" --json

# Reset a stream back to Thermite's canonical defaults
thermite nats reset-stream-config LIVE --reason "Restore default limits" --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`nats.overview`](/api/nats/overview/) | `GET /v1/plugins/nats/overview` | `nats:read` | Broker health, JetStream usage, principals, and on-demand throughput rates. |
| [`nats.streams`](/api/nats/streams/) | `GET /v1/plugins/nats/streams` | `nats:read` | Stream metrics, consumers, and optional bounded subject breakdown (`EVENTS`, `JOBS`, `LIVE`). |
| [`nats.connections`](/api/nats/connections/) | `GET /v1/plugins/nats/connections` | `nats:read` | Active broker connections sorted by message volume, pending bytes, or uptime. |
| [`nats.subscriptions`](/api/nats/subscriptions/) | `GET /v1/plugins/nats/subscriptions` | `nats:read` | Active `THERMITE`-account subject subscriptions (excluding `_INBOX.*`, `$SYS.*`, and `$JS.API.*`). |
| [`nats.get_stream_config`](/api/nats/get-stream-config/) | `GET /v1/plugins/nats/streams/:stream/config` | `nats:read` | Read effective configuration, defaults, and persisted override state for one stream. |
| [`nats.update_stream_config`](/api/nats/update-stream-config/) | `PATCH /v1/plugins/nats/streams/:stream/config` | `nats:configure` | Preview (`dryRun`) or apply validated stream retention and scaling overrides. |
| [`nats.reset_stream_config`](/api/nats/reset-stream-config/) | `POST /v1/plugins/nats/streams/:stream/reset` | `nats:configure` | Preview (`dryRun`) or reset a stream back to canonical Thermite defaults. |

### Canonical stream defaults & persistence

Immutable fields (`name`, `retention`, `storage`, `subjects`) cannot be altered. Applied overrides are written to NATS first and persisted in `plugin_nats.stream_overrides` so Control reconciles them automatically across restarts or recreated NATS volumes.

| Field | `EVENTS` | `JOBS` | `LIVE` |
| --- | --- | --- | --- |
| `retention` *(immutable)* | `limits` | `workqueue` | `limits` |
| `discard` | `new` | `new` *(locked)* | `old` *(locked)* |
| `compression` | `s2` | `none` | `none` |
| `maxAgeSec` | `0` *(unlimited)* | `604800` (`7d`) | `3600` (`1h`) |
| `maxBytes` | `-1` *(unlimited)* | `-1` *(unlimited)* | `268435456` (`256 MiB`) |
| `maxMsgsPerSubject` | `-1` *(unlimited)* | `256` | `1000` |
| `maxMsgSizeBytes` | `-1` *(server default)* | `1048576` (`1 MiB`) | `-1` *(server default)* |
| `duplicateWindowSec` | `0` *(NATS 2m default)* | `604800` (`7d`) | `0` *(NATS 2m default)* |

> **Note:** Switching `EVENTS` to `discard: "old"` or setting a finite `maxAgeSec > 0` requires explicit `--allow-history-discard` (`allowHistoryDiscard: true`) so event history is never discarded accidentally. Browser live-trace reconnects (`/v1/runs/:runId/live`) replay from Control's in-memory `RunLiveBuffer`, independent of JetStream `LIVE` retention.

## Security & isolation

- **Capabilities & structural denials:** `owner` and `autonomous_delegate` hold `nats:read` and `nats:configure`; `viewer` and `operator` require explicit extra capabilities. Internal `run_worker` and `run_advisor` principals and run/campaign-scoped tokens are denied (`403 FORBIDDEN`) across all actions. Mutating actions reject web-paired sessions (`403 FORBIDDEN`).
- **Allowlist projection & redaction:** Full NKey public keys, seeds, JWTs, TLS keys, and internal store paths are never returned. Principal keys are truncated to 8-character prefixes, and client IPs/ports in `nats.connections` are redacted unless the caller holds `nats:configure`.
- **Audit & PostgreSQL isolation:** Every call records a `thermite_audit` entry, and applied config changes also write diffs and operator reasons to `plugin_nats.override_audit` inside the isolated `plugin_nats` schema. Rate metrics compute lazily on request with zero background timers.
