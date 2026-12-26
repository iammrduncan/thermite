# SSH Compute

Discover, preflight, enroll, and remove Thermite compute runners on remote Linux or macOS hosts over OpenSSH with stdin-only token delivery and wall-proof verification.

## Install & enable

Install `compute-ssh` in **Setup › Plugins** (`#/setup/plugins`) or via the CLI with your SSH target inventory:

```sh
thermite plugins install --source compute-ssh \
  --settings '{"targets":"[{\"id\":\"gpu-alpha\",\"label\":\"GPU Alpha\",\"host\":\"203.0.113.10\",\"user\":\"runner\",\"identityFile\":\"/etc/thermite/ssh/id_ed25519\",\"strictHostKeyChecking\":\"yes\",\"wallMode\":\"container\"}]"}' \
  --json

thermite plugins set-enabled compute-ssh --enabled true --json
```

**Prerequisites:**

- OpenSSH client (`ssh`, or custom `sshBin`) installed on the Control host with non-interactive key authentication (`BatchMode=yes`) and trusted host keys in `known_hosts` when `strictHostKeyChecking` is `"yes"`.
- Node.js `>= 22.19` and the `thermite` CLI available on `PATH` on each remote host (see [Add a runner](../../docs/how-to/add-a-runner.md)).

## Configuration & secrets

Configure `compute-ssh` through `plugins.install` settings:

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `targets` | No | `"[]"` | JSON array of SSH target definitions. |
| `sshBin` | No | `"ssh"` | Path or binary name for the OpenSSH client on Control. |
| `connectTimeoutSeconds` | No | `"5"` | SSH `ConnectTimeout` in seconds (`1`–`120`). |

Each object inside the `targets` JSON array supports:

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `id` | Yes | — | Unique target identifier. |
| `label` | Yes | — | Human-readable label shown in target discovery. |
| `host` | Yes | — | Hostname, IPv4 address, or bracketed IPv6 address (for example `[::1]`). |
| `user` | Yes | — | Remote SSH username. |
| `port` | No | `22` | SSH port (`1`–`65535`). |
| `identityFile` | No | *(OpenSSH default)* | Path to an SSH private key file readable by the Control process. |
| `strictHostKeyChecking` | No | `"yes"` | Host key verification mode (`"yes"` or `"accept-new"`; `"no"` is rejected). |
| `wallMode` | No | `"container"` | Runner execution wall (`"container"` or `"host"`). |
| `runnerDir` | No | *(runner default)* | Custom remote runner config directory (supports `~` and `~/...`). |

SSH private keys stay on disk at `identityFile` (`0600`) on the Control host rather than inside plugin settings.

## Usage

Probe hosts, preflight targets, and decommission runners via `thermite compute-ssh <subcommand>` (or `thermite plugin compute-ssh <subcommand>`), REST, or MCP:

```sh
# Probe reachability of all configured SSH targets in parallel
thermite compute-ssh discover --json

# Preflight a target (verifies remote node and thermite CLI)
thermite compute-ssh provision --target-id gpu-alpha --json

# Run remote `thermite leave` to remove an enrolled runner
thermite compute-ssh terminate --instance-id ssh_gpu-alpha_1234abcd --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `compute-ssh.discover` | `GET /v1/plugins/compute-ssh/targets` | `compute-ssh:read` | Probe all configured SSH targets in parallel via non-interactive SSH. |
| `compute-ssh.provision` | `POST /v1/plugins/compute-ssh/provision` | `compute-ssh:manage` | Preflight `node` and `thermite` on a target host and allocate an instance ID. |
| `compute-ssh.terminate` | `POST /v1/plugins/compute-ssh/terminate` | `compute-ssh:manage` | Run remote `thermite leave` (passing `--config-dir` and `--machine-id` when recorded). |

## Security & isolation

- **Capabilities & agent denial:** Actions require `compute-ssh:read` or `compute-ssh:manage`. Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`).
- **Hardened OpenSSH invocation (zero local shell):** Spawns OpenSSH directly without a shell (`shell: false`), separates options from destination with `--`, caps output at `1 MiB`, and enforces `BatchMode=yes`, `StrictHostKeyChecking=yes|accept-new`, `ClearAllForwardings=yes`, `ForwardAgent=no`, and `ForwardX11=no`.
- **Stdin-only join token delivery:** Enrollment pipes `joinToken` over `stdin` into `THERMITE_JOIN_TOKEN` on the remote host so `--token` never appears in local or remote process arguments, and scrubs raw/URL-encoded tokens from error details before truncation.
- **Wall-proof gate & strict validation:** Enrollment parses `thermite join --json` and fails closed (`403 FORBIDDEN`) unless `wallProof.passed === true`. Leading-dash option injection, `..` traversal, `~user` paths, duplicate target IDs, and remote cleartext `http://` Control URLs are rejected.
- **Database isolation:** `compute-ssh` creates zero PostgreSQL tables and has zero idle cost when disabled.
