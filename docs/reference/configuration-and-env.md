---
title: Configuration, environment variables, ports, and paths
description: Reference for Control, Runner, CLI, NATS, P2P WebRTC, Docker Compose, and host wrapper environment variables, ports, and filesystem paths.
diataxis: reference
---

Complete reference for environment variables, network ports, and filesystem paths read by `thermite-control`, `thermite-runner`, the `thermite` CLI, the `p2p-webrtc` plugin, Docker/Podman Compose, and the `/usr/local/bin/thermite` host wrapper.

## Control service (`packages/control`)

| Variable | Default | Description |
| --- | --- | --- |
| `THERMITE_DATABASE_URL` | *(required in prod)* | PostgreSQL 18 connection URL (e.g. `postgres://thermite:<pw>@db:5432/thermite`). |
| `THERMITE_THERMY_DATABASE_URL` | *(unset)* | Dedicated PostgreSQL 18 URL for Thermy's `thermy_fxbot` database (provisioned automatically by `thermite up`). |
| `THERMITE_DISABLE_THERMY` | `0` | Set `1` / `true` / `yes` to disable the bundled Thermy plugin and skip `thermy_fxbot` provisioning. |
| `THERMITE_HOST` | `127.0.0.1` *(direct)* / `0.0.0.0` *(container)* | HTTP bind address for Control Door. |
| `THERMITE_PORT` | `8800` | HTTP port for Web UI (`/`), Portal (`/docs`), REST (`/v1/*`), MCP (`/mcp`), Git Smart HTTP (`/git/*`), and `/nats` WS proxy. |
| `THERMITE_PUBLIC_URL` | *(unset)* | External base URL advertised in join commands, OAuth callbacks, and P2P tokens. |
| `THERMITE_DATA_DIR` | `/var/lib/thermite/data` *(container)* | Directory for mirrored bare Git repositories, Judge snapshots, blobs, and local state. |
| `THERMITE_SECRET_KEY_PATH` | `<dataDir>/secret.key` (`/etc/thermite/secret.key` in Compose) | Path to the `0400` AES-256-GCM master key sealing `thermite_secrets`. |
| `THERMITE_NATS_URL` | `nats://127.0.0.1:4222` (`nats://nats:4222` in Compose) | NATS JetStream TCP URL. |
| `THERMITE_NATS_WS_URL` | *(unset)* (`ws://nats:9222` in Compose) | Internal NATS WebSocket upstream proxied behind Control's `/nats` endpoint. |
| `THERMITE_NATS_HTTP_URL` | *(unset)* | Optional NATS HTTP monitoring URL (`:8222`) read by the bundled `nats` monitor plugin. |
| `THERMITE_NATS_CONFIG_PATH` | `<dataDir>/../nats/users.conf` (`/var/lib/thermite/nats/users.conf`) | Dynamic NATS account and runner NKey authorization config written by Control. |
| `THERMITE_NATS_OMIT_JETSTREAM` | `0` (`1` in Compose) | Set `1` when JetStream is already declared in the static `nats.conf` to avoid duplicate blocks in `users.conf`. |
| `THERMITE_BUS_CA_PATH` | *(unset)* | Optional PEM path for custom NATS TLS CA verification. |
| `THERMITE_WALL` | *(auto-selected)* | Control-side agent wall override (`tools`, `os`, `microsandbox`). |
| `THERMITE_PLUGINS_DIR` | `/app/plugins` *(container)* | Directory scanned for available external plugins (`plugins/*`). |
| `THERMITE_ENABLE_PLUGINS` | `p2p-webrtc,net-wireguard` *(Compose)* | Comma-separated plugin slugs enabled by default on first boot. |
| `THERMITE_INSTALL_URL` | `https://usethermite.com` | Base URL used by `system.updates` and **Compute › Add machine** to generate `setup.sh` / `join.sh` commands. |
| `THERMITE_APP_TARBALL_URL` | *(unset)* | Optional custom release tarball URL override passed to air-gapped or pre-release `join.sh` commands. |
| `THERMITE_CONTROL_REQUESTS_DIR` | `/var/lib/thermite/control/requests` | Host dropbox directory watched by `thermite-control.path` for `thermite apply`. |
| `THERMITE_NO_AUTH_LOOPBACK` | `0` | Development-only (`1`): disables auth strictly on loopback requests. Keep `0` in production. |
| `THERMITE_HF_OAUTH_CLIENT_ID` | *(unset)* | Optional Hugging Face OAuth client ID enabling browser sign-in for Hugging Face providers. |

## P2P WebRTC (`plugins/p2p-webrtc`)

| Variable | Default | Description |
| --- | --- | --- |
| `THERMITE_P2P_UDP_BIND` | `0.0.0.0` *(Compose)* | Host bind address for Control's WebRTC ICE UDP port mapping. |
| `THERMITE_P2P_UDP_PORT` | `49160` | Local UDP port bound for WebRTC ICE candidates. |
| `THERMITE_P2P_UDP_PORT_RANGE` | *(unset)* | Optional UDP port range (overrides `THERMITE_P2P_UDP_PORT` when multiple ports are allocated). |
| `THERMITE_P2P_UDP_PUBLIC_PORT` | `${THERMITE_P2P_UDP_PORT:-49160}` | Publicly mapped UDP port advertised in ICE host/srflx candidates when behind port forwarding. |
| `THERMITE_HOST_LAN_IP` | *(unset)* | Optional explicit host LAN IPv4/IPv6 injected into Compose for LAN interface detection in **Setup › P2P Runners**. |

## Compute runner (`packages/runner`)

| Variable | Default | Description |
| --- | --- | --- |
| `THERMITE_RUNNER_CONFIG_DIR` (`THERMITE_RUNNER_DIR`) | `/var/lib/thermite-runner` *(`setup.sh` local runner)* / `/var/lib/thermite/runner` *(standalone `join.sh`)* | Directory storing `runner.json`, `runner.nk` (`0600` Ed25519 NKey seed), `bus-ca.pem` (`0600`), and local state. |
| `THERMITE_RUNNER_WORK_DIR` | *(temp/config work root)* | Root directory for per-job worktrees and scratch directories. |
| `THERMITE_RUNNER_WALL` | `container` *(Linux)* / `host` *(macOS)* | Runner execution wall (`container` or `host`). |
| `THERMITE_RUNNER_HEARTBEAT_MS` | *(runner default)* | Positive integer interval in milliseconds between runner heartbeats. |
| `THERMITE_PLUGINS_DIR` | *(bundled `plugins/`)* | Optional override directory scanned by `thermite-runner` and `thermite join` for runner-capable device, transport, and artifact provider plugins (`availableArtifactProviders`). |
| `THERMITE_NATS_PREFER_WS` | `0` | Set `1` to prefer `wss://<control>/nats` over direct NATS TCP `:4222`. |
| `THERMITE_WS_FALLBACK_URL` | *(from `runner.json`)* | Optional `ws://` or `wss://` NATS WebSocket fallback URL override (credentials in URL rejected). |
| `THERMITE_WALL_IMAGE` | `docker.io/library/alpine:3.20` | Container wall self-test image pre-pulled by `join.sh` when installing `--wall container`. |
| `THERMITE_LOCAL_HOST_JSON` | `/var/lib/thermite/data/local-host.json` | Optional path override used by `join.sh` when syncing an enrolled local runner's `machineId` and wall metadata back into Control's local-host descriptor. |
| `THERMITE_LOCAL_RUNNER_DIR` | `/var/lib/thermite-runner` | Local host runner config directory auto-detected by `join.sh --upgrade` when `--config-dir` is omitted and `/var/lib/thermite/runner/runner.json` is absent. |

> Note: Runner-local policy options live in `runner.json` under `runtimePolicy` (never campaign YAML), including `allowHostHiddenInputs` (`false` by default — must be set to `true` on the runner host to permit `judge.hidden.*` inputs on unsandboxed `wall-host`), `allowDockerfileBuild`, `requireDigestPin`, `imagePolicyMode`, `allowedImages`, `allowedHostEnv`, `artifactPlugins`, `lockArtifactPlugins`, and `allowNotebookEgress`. On `setup.sh` Control hosts, set runner-specific environment overrides (`THERMITE_PLUGINS_DIR`, `THERMITE_NATS_PREFER_WS`, `THERMITE_WS_FALLBACK_URL`) in `/etc/thermite/runner.env` (`0600 root:root`), not `/etc/thermite/thermite.env`.

> Note: When a runner executes a CPU-pinned job lease, `thermite-runner` also injects `THERMITE_CPUSET_CPUS` (assigned logical CPU list) and `THERMITE_CPU_PINNED=1` into the job container/process environment alongside pinned thread-count variables (`OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, `RAYON_NUM_THREADS`). See [Campaign YAML reference](campaign-yaml.md#metric-reporting-contract-build-run-check-and-goalsrun).

## Unified CLI (`packages/cli`)

| Variable | Default | Description |
| --- | --- | --- |
| `THERMITE_URL` | `http://127.0.0.1:8800` | Default Control base URL (overridden by `--url`). |
| `THERMITE_TOKEN` | *(unset)* | Default `PolicyGrant` Bearer token (overridden by `--token`). |
| `THERMITE_JOIN_TOKEN` | *(unset)* | Single-use `thm_join_*` token for `thermite join` (overridden by `--token`). |
| `THERMITE_PAIR_TOKEN` | *(unset)* | Single-use `thm_pair_v1_*` token for `thermite join --pair` / `thermite pair`. |
| `THERMITE_EXAMPLES_DIR` | *(repo `examples/`)* | Override local starter templates directory for `thermite init`. |
| `THERMITE_RUNTIME` | `docker` | Container runtime fallback (`docker` or `podman`) for CLI compose helpers. |
| `THERMITE_COMPOSE_FILE` | `/opt/thermite/compose.yaml` | Override path to Compose file. |

## Host wrapper (`deploy/thermite`) and Compose (`deploy/compose*.yaml`)

| Variable | Default | Description |
| --- | --- | --- |
| `THERMITE_HOME` | `/opt/thermite` | Stack install directory (`compose.yaml`, `nats.conf`, `.env`, `thermite`, `app/`). |
| `THERMITE_DATA` | `/var/lib/thermite` | Persistent Control host data root (`0750 root:thermite`: `data/`, `nats/`, `backups/`, `control/`). |
| `THERMITE_RUNNER_DATA` | `/var/lib/thermite-runner` | Persistent co-located local runner state root (`0700 thermite-runner:thermite-runner`: `runner.json`, `runner.nk`, `bus-ca.pem`, `dedup.json`, and `tmp/` at `0700` used as `TMPDIR` under `--wall container`). |
| `THERMITE_ETC` | `/etc/thermite` | Host config root (`0750 root:thermite`: `secret.key`, `thermite.env`, optional `runner.env`, `packages`). |
| `THERMITE_LOCAL_WALL` | *(auto-probed as `thermite-runner`)* | Optional wall override (`container` or `host`) for `setup.sh` local runner auto-enrollment; when unset, probes `podman info`/`docker info` as `thermite-runner` and falls back to `host`. |
| `THERMITE_IMAGE` | `ghcr.io/iammrduncan/thermite:v1.0.0` | Control container image tag managed by `thermite update`. |
| `THERMITE_PG_PASSWORD` | *(required in `.env`)* | Password for the `thermite` PostgreSQL role. |
| `THERMY_PG_PASSWORD` | *(auto-generated 48-hex)* | Password for the dedicated `thermy_fxbot` PostgreSQL role. |
| `THERMITE_UID` / `THERMITE_GID` | `1000` / `1000` | Unprivileged container user/group matching the host `thermite` system user. |
| `THERMITE_CONTROL_BIND` | `127.0.0.1` | Host interface bound for Control HTTP `:8800`. |
| `THERMITE_NATS_BIND` | `127.0.0.1:4222` | Host interface and port bound for NATS `:4222`. |
| `THERMITE_ENGINE` / `THERMITE_ENGINE_BIN` | *(auto: docker then podman)* | Preferred container engine (`docker` or `podman`) or explicit binary path. |
| `THERMITE_COMPOSE_BIN` | *(auto-detected)* | Explicit Compose command override. |
| `THERMITE_HEALTH_URL` | `http://127.0.0.1:<port>/v1/health` | Health endpoint polled by `thermite status` and `thermite update`. |
| `THERMITE_HEALTH_TIMEOUT` | `60` | Health poll timeout in seconds before `thermite update` rolls back. |
| `THERMITE_HEALTH_INTERVAL` | `1` | Health poll interval in seconds. |
| `THERMITE_HEALTH_RETRIES` | `0` *(unlimited until timeout)* | Optional max health check attempts. |
| `THERMITE_DB_WAIT_TIMEOUT` | `60` | Seconds to wait for PostgreSQL readiness during `thermy_fxbot` setup. |
| `THERMITE_DEV_PG_PORT` / `THERMITE_DEV_PG_PASSWORD` | `5432` / `thermite-dev` | `deploy/compose.dev.yaml` PostgreSQL overrides. |
| `THERMITE_DEV_NATS_PORT` / `THERMITE_DEV_NATS_HTTP_PORT` | `4222` / `8222` | `deploy/compose.dev.yaml` NATS client and monitoring port overrides. |

## Network ports

| Port | Protocol | Default bind | Service | Purpose |
| --- | --- | --- | --- | --- |
| `8800` | TCP (HTTP/WS) | `127.0.0.1` | `control` | Unified Door: Web UI (`/`), Portal (`/docs`), REST (`/v1/*`), MCP (`/mcp`), SSE, Git Smart HTTP (`/git/*`), `/nats` WS proxy. |
| `4222` | TCP | `127.0.0.1` | `nats` | Authenticated NATS JetStream client port (Ed25519 NKeys). |
| `9222` | TCP (WS) | Internal Compose network | `nats` | Internal NATS WebSocket listener proxied by Control `/nats`. |
| `8222` | TCP (HTTP) | Internal (`127.0.0.1` in `compose.dev.yaml`) | `nats` | NATS health and JetStream monitoring endpoint. |
| `5432` | TCP | Internal (`127.0.0.1` in `compose.dev.yaml`) | `db` | PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie`). Not published on host in production `compose.yaml`. |
| `49160` | UDP | `0.0.0.0` | `control` | WebRTC ICE UDP port for `p2p-webrtc` runner tunnels. |

## Standard Linux host filesystem layout (`setup.sh`)

| Path | Owner & Mode | Purpose |
| --- | --- | --- |
| `/etc/thermite/` | `root:thermite` `0750` | Control configuration root (unreadable by `thermite-runner`). |
| `/etc/thermite/secret.key` | `thermite:thermite` `0400` | AES-256-GCM master key for sealed secrets. |
| `/etc/thermite/thermite.env` | `root:thermite` `0640` | Non-secret Control host environment overrides (never loaded by `thermite-runner.service`). |
| `/etc/thermite/runner.env` | `root:root` `0600` | Optional runner-only environment overrides loaded by `thermite-runner.service` (migrated from `thermite.env` by `setup.sh` / `sudo thermite upgrade-local-runner`). |
| `/etc/thermite/packages` | `root:root` `0644` | Record of distro packages installed by `setup.sh`. |
| `/opt/thermite/{compose.yaml,nats.conf,.env,thermite,app/}` | `.env`: `0600` | Compose stack, host wrapper (symlinked to `/usr/local/bin/thermite`), and Node CLI/runner bundle. |
| `/var/lib/thermite/` | `root:thermite` `0750` | Persistent Control data root (unreadable by `thermite-runner`). |
| `/var/lib/thermite/data/` | `thermite:thermite` | Mirrored Git repositories, Judge snapshots, and local blobs (protected inside `0750` `/var/lib/thermite/`). |
| `/var/lib/thermite/nats/users.conf` | `thermite:thermite` `0644` | Generated NATS `SYS` and `THERMITE` account NKey authorization config. |
| `/var/lib/thermite/backups/` | `thermite:thermite` `0700` | Atomic `0600` PostgreSQL backups (`*.sql.gz` and `*.thermy.sql.gz`). |
| `/var/lib/thermite-runner/` | `thermite-runner:thermite-runner` `0700` | Dedicated co-located local runner state (`runner.json`, `runner.nk`, and `bus-ca.pem` at `0600`, plus `tmp/` at `0700` set as `TMPDIR=/var/lib/thermite-runner/tmp` under `--wall container` for `PrivateTmp=yes` bind mounts). |
| `/var/lib/thermite/control/{requests,processed,receipts}/` | `requests`: `0770 thermite:thermite`; `processed`/`receipts`: `0700 root:root` | Host-side dropbox for `thermite-control.path` → `thermite apply`. |
