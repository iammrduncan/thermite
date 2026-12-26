# Skills & External MCP

Managed catalog of static, non-executable `SKILL.md` instruction packages and read-only external HTTP or stdio MCP servers with fail-closed per-tool allowlists and Core Trust-Wall role gating.

> **Looking for web search or URL fetching?** Web search, HTML-to-Markdown fetching, and multi-source research live in the bundled [Web Research](../../packages/control/src/plugins/web/README.md) plugin (**Setup › Web**).

## Install & enable

`skills-mcp` is an optional plugin (disabled by default). Install and enable it in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
thermite plugins install --source skills-mcp --json
thermite plugins set-enabled skills-mcp --enabled true --json
```

On first activation, `skills-mcp` seeds two starter static skill packs once (never re-added if deleted):

- **`cuda-ptx-checklist`** — GPU occupancy, shared-memory bank-conflict, coalescing, and warp-specialization checklist.
- **`statistical-benchmark-rigor`** — A/A baseline calibration, paired AB/BA variance checks, bootstrap confidence intervals, and guard separation rules.

## Configuration & secrets

`skills-mcp` has no `plugin.json` manifest settings; entries, tool allowlists, and role defaults are managed in **Setup › Skills & MCP** (`#/setup/skills-mcp`) or via the `skills-mcp.*` actions.

- **Sealed MCP secrets:** Optional bearer tokens for external `http_mcp` servers are encrypted with AES-256-GCM in Control's sealed secrets store and never returned in plaintext.
- **Owner-session boundary:** Installing `stdio_mcp` commands or secret-bearing `http_mcp` entries requires an interactive owner browser session cookie (Bearer tokens and web-paired sessions receive `403 FORBIDDEN`).
- **Offline mode:** When workspace `offlineMode` is active, remote `https://` skill fetches and `http_mcp` calls are blocked automatically.

## Usage

### Control UI & campaign overrides (`thermite.yaml`)

1. Open **Setup › Skills & MCP** (`#/setup/skills-mcp`) to upload a `.zip` or JSON `SKILL.md` package, or register an `http_mcp` or `stdio_mcp` server.
2. For any MCP server, click **Test / Discover** to run `tools/list` and explicitly enable individual read-only tools — newly discovered tools always start disabled (`enabledTools: []`).
3. Bind workspace role defaults, or override access per campaign in the campaign wizard's **Skills & MCP access** section or `thermite.yaml`:

```yaml
extensions:
  skills-mcp:
    entries:
      cuda-ptx-checklist:
        enabled: true
      my-docs-mcp:
        enabled: true
        roles:
          - teacher
```

### CLI & API actions

Manage catalog entries via `thermite skills-mcp <subcommand>` (or `thermite plugin skills-mcp <subcommand>`), REST, or MCP:

```sh
# List installed static skill packs and MCP servers
thermite skills-mcp list --json

# Enable or disable an entry or update its read-only tool allowlist
thermite skills-mcp toggle --id cuda-ptx-checklist --enabled true --json

# Remove an entry and delete any associated sealed secret
thermite skills-mcp remove <entryId> --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `skills-mcp.list` | `GET /v1/plugins/skills-mcp/actions/list` | `skills-mcp:read` | List active static skill packages, MCP servers, and offline status. |
| `skills-mcp.add` | `POST /v1/plugins/skills-mcp/actions/add` | `skills-mcp:write` | Install a `skill_package`, `http_mcp`, or `stdio_mcp` entry. |
| `skills-mcp.toggle` | `POST /v1/plugins/skills-mcp/actions/toggle` | `skills-mcp:write` | Toggle an entry, update role bindings, or update its read-only `enabledTools` allowlist. |
| `skills-mcp.remove` | `DELETE /v1/plugins/skills-mcp/actions/remove/:id` | `skills-mcp:write` | Remove an entry and delete any associated sealed secret. |

## Security & isolation

- **Core Trust-Wall role boundaries:**

| Agent role | Static `skill_package` | Public `http_mcp` | Secret `http_mcp` / `stdio_mcp` |
| --- | --- | --- | --- |
| `teacher` | Allowed | Allowed | Allowed *(owner-session setup only)* |
| `worker_research` | Allowed | Allowed | Denied (`400 VALIDATION_ERROR`) |
| `worker_code`, `reviewer`, `auditor` | Allowed | Denied *(air-gapped)* | Denied *(air-gapped)* |
| `combiner` | Denied | Denied | Denied |

- **Non-executable static skill packs:** Every uploaded file — including files under `scripts/*` — is stored strictly as static UTF-8 reference text (`executable: false`) pinned by `manifestSha256`. ZIP uploads are capped at `1 MiB` and `256` entries with CRC-32 verification and symlink/traversal rejection.
- **Fail-closed read-only MCP allowlists:** Any tool declaring `writes: true`, `destructiveHint: true`, or `readOnlyHint: false` is rejected, reserved Core tool names are blocked, and changing an entry's `endpointUrl` or `command` immediately clears `enabledTools: []` until re-verified.
- **SSRF & scrubbed stdio isolation:** `http_mcp` requires SSRF-validated public `https://` URLs (`256 KiB` JSON-RPC cap). `stdio_mcp` invokes explicit `argv` arrays (`shell: false`, `<= 32` args) with a strict environment allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TERM`, `NODE_ENV` — scrubbing `DATABASE_URL`, `THERMITE_SECRET_KEY`, `NATS_*`, and model provider keys), a `15s` per-call timeout, and a `60s` idle shutdown.
- **Database isolation:** Entries, role defaults, and catalog caches live strictly in the isolated `plugin_skills_mcp` PostgreSQL schema with zero idle cost when disabled.
