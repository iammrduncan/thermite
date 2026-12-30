---
title: Manage policy tokens and connect MCP clients
description: Mint scoped PolicyGrant tokens in Setup › Policy & Grants, bootstrap THERMITE_TOKEN for the CLI, wire Claude Code, Cursor, Codex, and Antigravity to POST /mcp, audit and revoke grants, and respect the owner-session credential boundary.
diataxis: how-to
---

Mint scoped `PolicyGrant` bearer tokens so the `thermite` CLI, CI pipelines, and external MCP assistants (Claude Code, Cursor, Codex, Antigravity) can inspect or steer Thermite Control without sharing your interactive owner password or exposing sealed provider and Git credentials.

**Prerequisites:** A running Thermite Control instance ([install guide](../tutorials/install.md)) and an interactive owner browser session (needed to mint tokens under `tokens:manage`).

## 1. Choose the smallest `PolicyGrant` profile

Every REST (`/v1/*`), MCP (`POST /mcp`), and CLI request evaluates a single capability against the caller's `PolicyGrant` (`packages/core/src/policy/profiles.ts`). Pick the least-privileged preset that fits the client:

| Profile | Typical principal | Allowed capabilities | Notable exclusions |
| --- | --- | --- | --- |
| **`viewer`** | `operator_token` / `ci_token` | `runs:read`, `compute:read`, `settings:read`, `kb:read`, `dashboards:read`, `notebooks:read`, `thermy:read` | All mutating actions, NATS & web plugins. |
| **`operator`** | `operator_token` | All `viewer` capabilities plus `runs:write`, `attempts:rejudge`, `compute:manage`, `kb:write`, `dashboards:write`, `notebooks:{write,execute}`, `thermy:{chat,approve}` | `runs:edit_judge`, `runs:close`, `attempts:invalidate`, `promotions:approve`, `needs:resolve`, `settings:write`, `tokens:manage`, `plugins:manage`. |
| **`autonomous_delegate`** | `delegated_agent` | `runs:*`, `attempts:*`, `promotions:approve`, `needs:resolve`, `compute:*`, `kb:*`, `settings:*`, `terminal:input`, `dashboards:*`, `notebooks:*`, `thermy:read`, `plugin:*` | `tokens:manage`, `plugins:manage`, `thermy:{chat,approve,manage}`, and all owner-session credential routes. |
| **`owner`** | `owner_session` / `operator_token` | `*` (all Door actions) | Interactive owner-session credential routes still reject Bearer tokens (see [Understand the owner-session credential boundary](#understand-the-owner-session-credential-boundary)). |

Internal campaign agents (`run_worker` and `run_advisor`) are structurally denied (`403 FORBIDDEN`) across every Door, REST, MCP, and plugin endpoint regardless of grant.

## 2. Mint a scoped token in **Setup › Policy & Grants**

1. Sign in to Control in your browser and open **Setup › Policy & Grants** (`#/setup/tokens`).
2. Click **Create token** to open the **Create policy token** dialog.
3. Enter a **Label** (for example `cli-local`, `ci-postgres-opt`, or `claude-code-ops`) — this label appears in the active tokens table and in `thermite_audit`.
4. Select a **Principal kind**:
   - `operator_token` for your personal CLI or IDE sessions
   - `delegated_agent` for external MCP assistants or autonomous orchestrators
   - `ci_token` for CI/CD jobs
5. Select a **Capability profile** (`viewer`, `operator`, `autonomous_delegate`, or `owner`).
6. *(Recommended)* Pin **`PolicyScope`** so the token can only touch specific resources:
   - **Scope: campaignIds** — comma-separated campaign IDs (for example `cmp_01, cmp_02`).
   - **Scope: runIds** — comma-separated run IDs (leave blank to allow all runs inside scoped campaigns).
   - **Scope: KB collections (`PolicyScope.collectionIds`)** — check any shared, campaign, or private vaults the token may read or write. Private vaults (such as `thermy-memory`) are never reachable unless explicitly selected here; tokens scoped solely to `collectionIds` cannot invoke non-KB campaign or run actions.
7. Click **Create token**, then copy the `thm_tok_...` secret immediately. Tokens are immutable once minted and Control never displays the secret again after you close the dialog.

### Mint, list, or pin tokens from the CLI

Once you have a token holding `tokens:manage` (such as an `owner`-profile token), you can also manage grants via `thermite tokens`:

```sh
# Mint a campaign-scoped CI token that expires at a fixed timestamp
thermite tokens create \
  --label ci-nightly-bench \
  --principal-kind ci_token \
  --profile operator \
  --scope '{"campaignIds":["cmp_01"]}' \
  --expires-at 2027-01-01T00:00:00Z \
  --json

# Mint a read-only token restricted to one run and one KB collection
thermite tokens create \
  --label run-observer \
  --principal-kind operator_token \
  --profile viewer \
  --scope '{"runIds":["run_01"],"collectionIds":["kbc_shared"]}' \
  --json

# List active tokens (add --include-revoked to include revoked grants)
thermite tokens list --json
```

You can also pass explicit `--capabilities` (for example adding `"runs:edit_judge"` to an `operator` token) via `POST /v1/tokens` or `thermite tokens create`.

## 3. Bootstrap `THERMITE_TOKEN` for the `thermite` CLI

In production `deploy/compose.yaml`, `THERMITE_NO_AUTH_LOOPBACK` defaults to `0`, so unauthenticated CLI calls return `401 UNAUTHORIZED` even on `http://127.0.0.1:8800`. Export `THERMITE_URL` and `THERMITE_TOKEN` in your shell before running `thermite run`, `thermite edit`, `thermite pull`, or any API command:

```sh
export THERMITE_URL="http://127.0.0.1:8800"
export THERMITE_TOKEN="thm_tok_..."

# Verify your token identity, capabilities, and scope
curl -fsS -H "Authorization: Bearer $THERMITE_TOKEN" "$THERMITE_URL/v1/auth/me"

# Confirm the CLI reaches Control cleanly
thermite status --json
```

> Note: Pass `--url` and `--token` on individual commands when scripting against multiple Control instances, and avoid committing `THERMITE_TOKEN` into shell history or repository files.

## 4. Connect external MCP clients to `POST /mcp`

Thermite Control exposes a built-in **Streamable HTTP MCP** server at `POST /mcp` (JSON-RPC 2.0, `protocolVersion: "2025-03-26"`). Every `tools/list` response is **policy-filtered** for the caller's token: a `viewer` token only sees read-only tools, while an `autonomous_delegate` token sees campaign, attempt, need, promotion, compute, KB, read-only Thermy (including `thermy_briefing_get`, `thermy_inbox_list`, and `thermy_inbox_get`), and plugin tools (and never sees `tokens_*`, `plugins_install`, or mutating `thermy_*` chat/approval/manage actions). Because minted bearer tokens are immutable, pre-alpha.4 `autonomous_delegate` tokens must be rotated (or minted with `thermy:read`) to expose the read-only Thermy tools.

If Control runs on a remote Linux host bound to `127.0.0.1:8800`, either open an SSH tunnel (`ssh -N -L 8800:127.0.0.1:8800 <user>@<host>`) or connect through your HTTPS reverse proxy (`https://control.example.com/mcp`).

### Claude Code

Register Control as an HTTP MCP server using `claude mcp add --transport http`:

```sh
export THERMITE_TOKEN="thm_tok_..."

claude mcp add --transport http thermite http://127.0.0.1:8800/mcp \
  --header "Authorization: Bearer ${THERMITE_TOKEN}"
```

Verify the connection inside Claude Code with `/mcp` and confirm Thermite's tools match the token's profile.

### Cursor (`.cursor/mcp.json`)

Add Control to your project `.cursor/mcp.json` or global `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "thermite": {
      "url": "http://127.0.0.1:8800/mcp",
      "headers": {
        "Authorization": "Bearer ${env:THERMITE_TOKEN}"
      }
    }
  }
}
```

### Codex and Antigravity

For **Codex** (`~/.codex/config.toml`), configure a Streamable HTTP MCP server entry reading the bearer token from `THERMITE_TOKEN`:

```toml
[mcp_servers.thermite]
url = "http://127.0.0.1:8800/mcp"
bearer_token_env_var = "THERMITE_TOKEN"
```

For **Antigravity**, add a Streamable HTTP MCP server entry in your MCP configuration pointing to `http://127.0.0.1:8800/mcp` (or `https://control.example.com/mcp`) with the `Authorization: Bearer <token>` header.

### Test `POST /mcp` directly with `curl`

Confirm handshake, policy filtering, and tool invocation from any terminal:

```sh
# 1. Initialize MCP session
curl -fsS -X POST "$THERMITE_URL/mcp" \
  -H "Authorization: Bearer $THERMITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'

# 2. List tools permitted for this token's PolicyGrant
curl -fsS -X POST "$THERMITE_URL/mcp" \
  -H "Authorization: Bearer $THERMITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

# 3. Call a read-only tool
curl -fsS -X POST "$THERMITE_URL/mcp" \
  -H "Authorization: Bearer $THERMITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"runs_list","arguments":{"limit":10}}}'
```

## 5. Audit token activity and revoke grants

Every action executed through the Door — over REST, MCP, or CLI — writes an audit record (`thermite_audit`) containing actor principal, grant ID, capability, action, and timestamp.

- **Inspect token audit entries in Control:** Open **Explorer** (`#/explorer`) and filter by `stream:audit`, or run:
  ```sh
  thermite logs query --streams audit --limit 50 --json
  ```
- **Revoke a token immediately:**
  - **Web UI:** Open **Setup › Policy & Grants** (`#/setup/tokens`) and click **Revoke** beside the grant.
  - **CLI:**
    ```sh
    thermite tokens revoke <grantId> --json
    ```

Revocation takes effect immediately; subsequent calls with that token fail with `401 UNAUTHORIZED`.

## Understand the owner-session credential boundary

Even a Bearer token with `autonomous_delegate` (`settings:*`) or `owner` (`*`) receives `403 FORBIDDEN` on a strictly bounded set of secret-handling routes enforced by `isOwnerSessionAuth`:

- Owner account profile and password rotation (`/v1/auth/profile`, `/v1/auth/password`)
- Adding, rotating, testing, redirecting, or deleting model providers and OAuth sign-in (`/v1/providers`, `/v1/providers/test`, `/v1/providers/:providerId/{endpoint,credentials}`, `/v1/providers/signin/*`)
- Creating, rotating, testing, listing, or deleting sealed Git credentials (`/v1/git/credentials*`)
- Installing plugins from arbitrary Git URLs (`POST /v1/plugins/install` with a Git URL), updating installed plugins (`POST /v1/plugins/:name/update`), and mutating settings on plugins that declare `secret: true` manifest fields

This boundary prevents a compromised CI token or external MCP agent from exfiltrating or redirecting your LLM API keys, Git deploy keys, or sealed plugin secrets. Perform those operations from an interactive owner browser session in **Profile** (`#/profile`), **Setup › Providers**, **Setup › Git & Sync**, or **Setup › Plugins**.

## Verify it worked

- `curl -fsS -H "Authorization: Bearer $THERMITE_TOKEN" "$THERMITE_URL/v1/auth/me"` returns HTTP `200` with your expected `principalId`, `capabilities`, and `scope`.
- Calling `tools/list` on `POST /mcp` returns only actions permitted by your token's profile (for example, `tokens_create` is absent for `operator` and `autonomous_delegate`).
- Revoking a test token causes the next request with that token to return `401 UNAUTHORIZED`.

## Next steps

- [Create a campaign](create-a-campaign.md) — validate and launch a campaign with your bootstrapped CLI token.
- [Connect Git and deliver champions](connect-git-and-deliver-champions.md) — configure sealed SSH deploy keys and HTTPS PATs in an owner browser session.
- [Security and isolation](../explanation/security-and-isolation.md) — full `PolicyGrant`, Thermy privilege intersection, and isolation model.
- [API, MCP, and CLI reference](../reference/api-mcp-cli.md#tokens) — complete `tokens.*` schemas and policy coverage matrix.
