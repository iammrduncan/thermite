---
title: Security and isolation model
description: How Control walls, Runner walls, composable PolicyGrant profiles, owner-session credential boundaries, structural agent denial, SSRF guards, and Thermy sandboxing defend Thermite v1.
diataxis: explanation
---

Thermite executes untrusted, model-authored code on real hardware while holding valuable model API keys, Git credentials, and authoritative experiment records. Its security model relies on **defense in depth with honest boundaries**: isolate execution where possible, keep secrets off compute hosts completely, verify isolation with live `selfTest()` probes, and never pretend an unisolated mode is sandboxed.

## Execution walls: Control vs. Runner

Thermite separates walls that confine Control-side agent tooling from walls that execute candidate builds and benchmarks on hardware runners. Every `WallPlugin` implements `selfTest()` to probe its actual boundary before accepting work.

### Control-side walls (`packages/control/src/walls/`)

| Wall | Boundary | Mechanism | What it isolates |
| --- | --- | --- | --- |
| **`wall-tools`** *(default)* | `app` | Jailed filesystem API, in-process virtual bash (`no_os_shell` verified), and SSRF-safe HTTP fetch | Blocks host shell execution, symlink escapes, sibling worktree reads, secret reads, state writes, and private/metadata IPs without needing OS privileges. |
| **`wall-os`** | `os` | Linux `bwrap` (`--unshare-net`, `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--clearenv`, `--die-with-parent`, optional seccomp/Landlock) or macOS `sandbox-exec` Seatbelt (`(deny default)` / `(deny network*)`) + egress allowlist proxy | Adds OS namespace/Seatbelt confinement for local shell/CLI workloads while enforcing SSRF checks on the allowlist proxy. |
| **`wall-microsandbox`** | `microvm` | `libkrun` microVMs (`msb`, `krunvm`, or `krunkit`) over Linux `/dev/kvm` or Apple Silicon HVF | Hardware-virtualized guest kernel isolation with `--network=none` or explicit proxy bridge and scrubbed env. |

### Runner-side walls (`packages/runner/src/wall/`)

- **`wall-container` (`boundary: "container"`, Linux default):** Runs candidate builds, checks, Judge measurements, and notebook kernels inside rootless Podman or Docker using a **two-phase boundary**:
  1. **Online `prepare_runtime`:** Pulls or builds the epoch's immutable Judge-snapshotted `Dockerfile` and stages pinned artifacts with **zero secrets and zero GPU devices attached**.
  2. **Offline execution:** Runs candidate code and Judge jobs with `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, bounded tmpfs (`512m` default) and process limits (`1024` pids default), vendor-neutral CDI device passthrough, and named `:ro` artifact mounts only (never arbitrary host paths).
- **`wall-host` (`boundary: "app"`, macOS Apple Silicon default / explicit Linux opt-in):** Executes directly on the host OS for bare-metal Metal/MLX or container-less machines. It scrubs host `process.env` (blocking secret-shaped variable names and forwarding `runtime.host_env_allowlist` only when intersected with runner-local `allowedHostEnv`) and enforces `-pgid` process-group termination (`orphan_kill`) so runaway grandchildren cannot linger. Crucially, `wall-host.selfTest()` **honestly reports `boundary: "app"` and `"unisolated_host"` probes** alongside a clear warning rather than claiming OS or network isolation.

Across both walls, runners hold **zero PostgreSQL credentials and zero model API keys**. They authenticate over Ed25519 NKeys (`runner:<machineId>` scoped NATS ACLs), fetch candidate commits via short-lived `thm_git_*` bearer tokens with hardened Git flags (`core.hooksPath=/dev/null`, `protocol.ext.allow=never`), and never mount the host container socket into the Control container.

## Authorization: composable `PolicyGrant` profiles

Control Door authorization flows through composable `PolicyGrant` tokens (`packages/core/src/policy/profiles.ts`) rather than ad-hoc per-route role tables:

| Profile | Typical principal | Scope of capabilities |
| --- | --- | --- |
| **`viewer`** | Read-only token | `runs:read`, `compute:read`, `settings:read`, `kb:read`, `dashboards:read`, `notebooks:read`, `thermy:read`. |
| **`operator`** | Day-to-day operator | `viewer` plus `runs:write`, `attempts:rejudge`, `compute:manage`, `kb:write`, `dashboards:write`, `notebooks:{write,execute}`, `thermy:{chat,approve}`. Excludes `runs:edit_judge` unless explicitly added. |
| **`autonomous_delegate`** | Delegated external agent | Full campaign autonomy (`runs:*`, `attempts:*`, `promotions:approve`, `needs:resolve`, `compute:*`, `kb:*`, `settings:*`, `terminal:input`, `dashboards:*`, `notebooks:*`, `plugin:*`), excluding `tokens:manage` and `plugins:manage`. |
| **`owner`** | Interactive owner / root grant | `*` (full control, including token and plugin lifecycle). |

Every grant can also be restricted by `PolicyScope` (`campaignIds`, `runIds`, `collectionIds`), expiration, revocation, and explicit `excludedCapabilities`. All mutating actions emit immutable rows in `thermite_audit`.

### Structural `403 FORBIDDEN` for internal agents

Campaign-internal **`run_worker`** and **`run_advisor`** principals are **structurally denied (`403 FORBIDDEN`)** across Door, REST, MCP, and every plugin route or WebSocket regardless of grant. Workers and advisors interact only through Control-mediated harness tools (such as `kb_search`, `kb_read`, `kb_write`, and `request_research`).

### Owner-session credential boundary (`isOwnerSessionAuth`)

Because `autonomous_delegate` holds `settings:*`, Control carves out a strictly bounded set of secret-handling routes that require an **interactive owner browser session** (rejecting Bearer tokens and emitting `thermite_audit` rows):

- Owner account profile and password rotation (`/v1/auth/profile`, `/v1/auth/password`)
- Sealing, rotating, testing, redirecting, or deleting model providers (`POST/DELETE /v1/providers`, `POST /v1/providers/test`, `PATCH /v1/providers/:providerId/{endpoint,credentials}`, `/v1/providers/signin/{start,:id,:id/finish}`)
- Listing, creating, rotating, testing, and deleting sealed Git credentials (`/v1/git/credentials*`)

Secrets at rest are encrypted in PostgreSQL (`thermite_secrets`) using AES-256-GCM with AAD keyed by `/etc/thermite/secret.key` (`0400`); owner passwords use `scrypt` with constant-time comparison (`timingSafeEqual`).

## Plugin isolation, SSRF defense, and the Core Trust-Wall

- **Fail-closed plugin endpoints:** Every `t.route()` and `t.socket()` must declare an explicit `auth` policy (`"public"`, `"authenticated"`, `"owner"`, or `{ capability }`). Unannotated endpoints fail closed with `403`, and non-public plugin WebSockets enforce same-origin `Origin` checks.
- **Pre-flight DNS SSRF guards:** Provider endpoint tests, the bundled `web` plugin (including target URLs forwarded to an optional `firecrawl-local` sidecar), and `knowledge-semantic` validate both literal hosts and DNS-resolved IPs to block loopback, RFC 1918 private LAN (unless explicitly allowed for local endpoints), unspecified `0.0.0.0`, and link-local cloud IMDS metadata endpoints (`metadata.google.internal`, `fd00:ec2::254`, IPv4 link-local IMDS).
- **Core Trust-Wall for agent extensions:** Judge-side roles (`reviewer`, `auditor`, `combiner`) are structurally air-gapped from external web/MCP tools and dynamic prompt sections regardless of configuration. `worker_code` stays air-gapped from web tools unless both keys of the two-key break-glass are enabled (owner-audited workspace flag + explicit `thermite.yaml` `extensions.web.role_overrides`). Static skill packages verify SHA-256 manifests and never execute scripts.

## Thermy privilege intersection and sandboxed Pages

Thermy runs in-process on Control to assist the operator, which creates two specific risks if left unconstrained: confused-deputy privilege escalation and XSS from LLM-generated HTML pages.

1. **`callerGrant ∩ thermyGrant` (`intersectPolicyGrants`):** Every Control tool call Thermy makes executes under the intersection of the caller's grant and Thermy's hard capability ceiling (`THERMY_BASE_CAPABILITIES`, which excludes `*`, `plugin:*`, `thermy:*`, `tokens:manage`, `settings:write`, `plugins:manage`, and `terminal:input`), merging `excludedCapabilities` and intersecting `PolicyScope`. An `operator` cannot use Thermy to escalate privileges, and `agent:thermy` is structurally blocked from calling `thermy.*` endpoints so it can never self-approve actions.
2. **Sandboxed Thermy Pages:** Interactive HTML pages generated by Thermy render inside a nested opaque-origin iframe (`<iframe sandbox="allow-scripts" src="frame">`) with a strict Content Security Policy (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`). Pages have zero access to Control cookies, DOM, or external network egress, and plain HTML files uploaded to the library render as escaped text rather than active HTML.

## Honest trade-offs and known limits

- **Container walls share the host kernel:** `wall-container` stops casual filesystem, capability, and network escapes, but a Linux kernel vulnerability inside a container can compromise the runner host. Run sensitive untrusted code on dedicated runner machines or microVM-backed hosts, keeping Control separate.
- **`--wall host` is unisolated by design:** Necessary on macOS Apple Silicon for native Metal/MLX performance, `--wall host` runs candidate code as the runner OS user. It protects against leaked env vars and orphan processes, not against malicious code reading files readable by that OS user.
- **No Thermite-hosted relays:** `p2p-webrtc` uses a stateless handshake-only signal server (`<= 4 KiB` frames, zero persistence, zero TURN relay). All traffic flows peer-to-peer under Noise/Ed25519 + DTLS fingerprint binding, at the cost of requiring Direct WSS, Tailscale, WireGuard, or a user-owned TURN server behind strict symmetric NATs.

To report a vulnerability privately, see [`SECURITY.md`](../../SECURITY.md).
