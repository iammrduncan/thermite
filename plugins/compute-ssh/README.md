# `@thermite/plugin-compute-ssh`

Control-plane compute plugin (`compute-ssh`) that discovers, preflights, enrolls, and removes Thermite runners on configured SSH hosts with stdin-only token delivery and wall-proof verification.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "compute-ssh"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `control: "./src/index.ts"` (no `runner` entrypoint, UI slots, migrations, or `needs`).
- **Compute hook:** registers a `ComputePlugin` (`id: "compute-ssh"`) via `t.registerCompute(compute)` and exposes `{ compute }` (`SshComputeProvidedApi`) via `t.provide(...)`.
- **Door actions (REST + MCP):**
  - `compute-ssh.discover` (`GET /v1/plugins/compute-ssh/targets`, capability `compute-ssh:read`, idempotent, MCP `readOnly`): probes all configured hosts in parallel via SSH `true`.
  - `compute-ssh.provision` (`POST /v1/plugins/compute-ssh/provision`, capability `compute-ssh:manage`): runs remote `node -v && thermite --version` preflight for `{ targetId, label?, image? }` and assigns an `ssh_<targetId>_<hex>` instance ID.
  - `compute-ssh.terminate` (`POST /v1/plugins/compute-ssh/terminate`, capability `compute-ssh:manage`, idempotent, MCP `destructive`): runs remote `thermite leave` (passing `--config-dir` and `--machine-id` when set).
- **Zero core edits / zero idle cost:** when disabled, the plugin registers no routes, timers, tables, or UI assets.

## Requirements

- Node.js `>= 22.19` and Thermite Control `>= 1.0.0`.
- OpenSSH client (`ssh`, or custom `sshBin`) on the Control host with non-interactive key auth (`BatchMode=yes`) and trusted host keys in `known_hosts` when `strictHostKeyChecking` is `"yes"`.
- `node` and the `thermite` CLI installed on `PATH` on every target host.

## Configuration & usage

**Plugin settings (`plugin.json`):**

| Setting | Default | Description |
| --- | --- | --- |
| `targets` | `"[]"` | JSON array of `SshTargetConfig` entries |
| `sshBin` | `"ssh"` | Path or binary name for the OpenSSH client |
| `connectTimeoutSeconds` | `"5"` | SSH `ConnectTimeout` in seconds (`1`–`120`) |

Each `SshTargetConfig` accepts: `id`, `label`, `host` (hostname, IPv4, or bracketed IPv6 such as `[::1]`), `user`, and optional `port` (default `22`), `identityFile`, `strictHostKeyChecking` (`"yes"` default, or `"accept-new"`), `wallMode` (`"container"` or `"host"`), and `runnerDir` (supports `~` and `~/...`, expanded remotely via `"$HOME"/...`).

**Exports ([`src/index.ts`](./src/index.ts)):**

- `COMPUTE_SSH_MANIFEST` — parsed `PluginManifest`
- `createSshComputePlugin(opts?: SshComputePluginOptions)` — returns `{ manifest, setup }` for `PluginHost.load(...)`
- `createSshComputeDriver(opts?: SshComputeDriverOptions)` — creates the standalone `ComputePlugin`

`SshComputeDriverOptions` supports `targets`, `sshBin`, `connectTimeoutSeconds`, `commandTimeoutMs` (`1`–`600000`, default `30000`), `signal`, `exec` (`SshExecFn`), and `log`.

```ts
import { createSshComputePlugin } from "@thermite/plugin-compute-ssh";

const plugin = createSshComputePlugin();
await host.load({
  manifest: plugin.manifest,
  setup: plugin.setup,
  settings: {
    targets: JSON.stringify([
      {
        id: "gpu-alpha",
        label: "GPU Alpha Node",
        host: "203.0.113.10",
        port: 2222,
        user: "runner",
        identityFile: "/etc/thermite/ssh/id_ed25519",
        strictHostKeyChecking: "yes",
        wallMode: "container",
        runnerDir: "/var/lib/thermite/runner",
      },
    ]),
  },
});
```

## Security & operational notes

- **No local shell:** invokes OpenSSH directly with `spawn(file, args, { shell: false })`, separates flags from destination with `--`, strips IPv6 brackets for `<user>@<host>`, and caps stdout/stderr at `1 MiB`.
- **Hardened OpenSSH flags:** every invocation passes `BatchMode=yes`, `ConnectTimeout`, `StrictHostKeyChecking=yes|accept-new` (rejects `"no"`), `ClearAllForwardings=yes`, `ForwardAgent=no`, and `ForwardX11=no`.
- **Stdin-only join token delivery:** `enroll()` pipes `joinToken` over `stdin` into `IFS= read -r THERMITE_JOIN_TOKEN && [ -n "$THERMITE_JOIN_TOKEN" ] && export THERMITE_JOIN_TOKEN && exec thermite join <url> --json ...`; `--token` is never placed in local or remote argv.
- **Wall-proof gate:** parses `thermite join --json` output and throws `FORBIDDEN` unless `wallProof.passed === true` (and rejects missing or malformed `machineId` values).
- **Input & URL validation:** rejects leading-dash option injection, control chars, whitespace, `..` path traversal, `~user` paths, duplicate target IDs, remote cleartext `http://` `controlUrl` (loopback only), URL credentials, query strings, and fragments.
- **Secret scrubbing & timeouts:** scrubs `joinToken` (and URL-encoded forms) from stdout/stderr/error details before 200/240-char truncation; timeouts and `AbortSignal` send `SIGTERM` then `SIGKILL` after `1000ms`.

## Testing

```sh
node scripts/test.mjs plugins/compute-ssh/tests/compute-ssh.test.ts
npm run typecheck
```
