# `skills-mcp`

Optional default-OFF plugin (`@thermite/plugin-skills-mcp`) providing a managed catalog of static multi-file `SKILL.md` instruction packages and read-only external HTTP or stdio MCP servers with fail-closed per-tool allowlists and Core Trust-Wall role enforcement.

> **Web search lives in bundled `web`:** Web search, URL fetching, and multi-source research are handled by the bundled [`web`](../../packages/control/src/plugins/web/README.md) plugin (**Setup › Web**). Legacy `web_search` entries in `skills-mcp` are deprecated and rejected.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "skills-mcp"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `category: "extensions"`, `defaultEnabled: false`, Control entry `./src/index.ts`, UI page `./ui/client.mjs`, `uiEntry: "/v1/plugins/skills-mcp/ui.js"`, `uiSlots: ["setup.section", "campaign.advanced.section"]`, `provides: ["agent-extension:skills-mcp", "skills-mcp:read", "skills-mcp:write"]`.
- **UI slots (`uiSlots`):**
  - `setup.section` — **Setup › Skills & MCP** (upload/install static skill packages, configure external MCP servers, test/discover tools, manage per-tool allowlists and role bindings).
  - `campaign.advanced.section` — **Skills & MCP access** (per-campaign `manifest.extensions["skills-mcp"]` overrides and effective per-role matrix preview).
- **Agent extension (`t.registerAgentExtension`):** Injects verified static `SKILL.md` packages via `getPromptSkills` and allowlisted read-only MCP tools via `getTools` into Core's Trust-Wall across `AGENT_EXTENSION_CONFIGURABLE_ROLES`.
- **Bundled starter skill packs ([`src/catalog.ts`](./src/catalog.ts), [`packs/`](./packs/)):** Seeded once on first activation (never resurrected after deletion):
  - `cuda-ptx-checklist` — occupancy, shared-memory bank-conflict, coalescing, and warp-specialization checklist (`SKILL.md` + `references/hardware-bounds.md`).
  - `statistical-benchmark-rigor` — A/A baseline calibration, paired AB/BA variance checks, bootstrap CIs, and guard separation guidelines (`SKILL.md` + `references/paired-ab-ba.md`).
- **Postgres schema (`plugin_skills_mcp`):** [`src/store.ts`](./src/store.ts) creates `skills_mcp_entries`, `skills_mcp_role_defaults`, and `skills_mcp_catalog_cache`.

## Unified Actions & Owner Management Routes

All four actions are registered in [`src/actions.ts`](./src/actions.ts) and exposed across REST, policy-filtered MCP, `/v1/catalog.json`, and `thermite plugin`:

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `skills-mcp.list` | `GET /v1/plugins/skills-mcp/actions/list` | `skills-mcp:read` | List active static skill packages and MCP server entries plus offline state. |
| `skills-mcp.add` | `POST /v1/plugins/skills-mcp/actions/add` | `skills-mcp:write` | Install a `skill_package`, `http_mcp`, or `stdio_mcp` entry (`stdio_mcp` and secret-bearing entries require a direct interactive owner session). |
| `skills-mcp.toggle` | `POST /v1/plugins/skills-mcp/actions/toggle` | `skills-mcp:write` | Enable/disable an entry, update role bindings, or update its read-only `enabledTools` allowlist. |
| `skills-mcp.remove` | `DELETE /v1/plugins/skills-mcp/actions/remove/:id` | `skills-mcp:write` | Remove an entry and delete any associated sealed secret. |

Owner-session management routes (`auth: "owner"`, rejecting `viaWebPairing === true`):

- `GET /entries`, `POST /entries`, `PATCH /entries/:id`, `DELETE /entries/:id`
- `PATCH /entries/:id/tools` (`enabledTools`, `enable_all` read-only tools, or `disable_all`)
- `PATCH /entries/:id/roles`
- `POST /entries/:id/test` (verifies static SHA-256 manifest or runs live MCP `tools/list` discovery and reconciles allowlisted tools)
- `POST /skills/upload`, `GET /catalog`, `POST /resolve-effective`

## Static `SKILL.md` Packages & External MCP Servers

- **Static non-executable skill packages ([`src/zip.ts`](./src/zip.ts)):** Accepts JSON `files[]`, base64 `.zip` archives (`<= 1 MiB`, `<= 256` entries, IEEE CRC-32 checked, symlinks and traversal paths rejected), or remote HTTPS / `skills.sh` fetches (blocked when `offlineMode` is active). Every file — including `scripts/*` — is stored strictly as static UTF-8 reference text (`executable: false`) pinned by a canonical `manifestSha256`.
- **Fail-closed read-only MCP tool allowlists ([`src/mcp-client.ts`](./src/mcp-client.ts)):**
  - Newly discovered MCP tools always start disabled (`enabledTools: []`).
  - Changing an entry's `endpointUrl` or `command` resets `enabledTools: []` until re-discovered and re-approved.
  - Any tool with `writes: true`, `destructiveHint: true`, or `readOnlyHint: false` is blocked (`400 VALIDATION_ERROR`), and reserved Core tool names are rejected.
  - `toolsSchemaHash` fingerprints discovered tool definitions to detect unexpected schema changes.
- **HTTP MCP (`http_mcp`):** Requires public HTTPS validated via SSRF guard (`assertSafeHttpsUrl`), honors `offlineMode`, caps responses (`256 KiB` JSON-RPC envelope; `MAX_EXTENSION_TOOL_OUTPUT_BYTES` tool output), and seals optional bearer keys via `t.secrets`.
- **Stdio MCP (`stdio_mcp`, [`src/stdio-runner.ts`](./src/stdio-runner.ts)):** Executes explicit `argv` arrays (`shell: false`, `<= 32` args) with a strict `STDIO_ENV_ALLOWLIST` (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TERM`, `NODE_ENV` — scrubbing `DATABASE_URL`, `THERMITE_SECRET_KEY`, `NATS_*`, and provider keys), `15s` call timeout, and `60s` idle shutdown.

## Core Trust-Wall Role Boundaries

| Role | `skill_package` | Public `http_mcp` | Secret `http_mcp` / `stdio_mcp` |
| --- | --- | --- | --- |
| `teacher` | Allowed | Allowed | Allowed (owner-session add/enable only) |
| `worker_research` | Allowed | Allowed | Denied (`400 VALIDATION_ERROR`) |
| `worker_code`, `reviewer`, `auditor` | Allowed | Denied (air-gapped) | Denied (air-gapped) |
| `combiner` | Denied | Denied | Denied |

## Testing

```sh
node scripts/test.mjs 'plugins/skills-mcp/tests/*.test.ts'
npx tsc --noEmit -p plugins/skills-mcp/tsconfig.json
```
