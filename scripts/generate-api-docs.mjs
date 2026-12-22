#!/usr/bin/env node
// @ts-check
// Generates docs/reference/api-mcp-cli.md deterministically from @thermite/core/api
// (CORE_ACTIONS) and @thermite/control (buildApiCatalog).
//
// Usage:
//   node --experimental-strip-types scripts/generate-api-docs.mjs
//   node --experimental-strip-types scripts/generate-api-docs.mjs --check

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApiCatalog } from "@thermite/control";
import { CORE_ACTIONS } from "@thermite/core/api";

/** @typedef {import("@thermite/control").CatalogActionEntry} CatalogActionEntry */
/** @typedef {import("@thermite/control").CoverageKey} CoverageKey */
/** @typedef {import("@thermite/control").SpecialEndpointEntry} SpecialEndpointEntry */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_PATH = resolve(REPO_ROOT, "docs/reference/api-mcp-cli.md");

const RESOURCE_ORDER = [
  "campaigns",
  "runs",
  "events",
  "attempts",
  "promotions",
  "needs",
  "machines",
  "kb",
  "settings",
  "providers",
  "tokens",
  "plugins",
  "terminal",
  "samples",
  "templates",
  "system",
  "explorer",
  "analytics",
];

/** @type {readonly { key: CoverageKey; label: string; scope: string; notes: string }[]} */
const PROFILE_META = [
  {
    key: "viewer",
    label: "`viewer`",
    scope: "Read-only token",
    notes:
      "Inspect campaigns, runs, attempts, needs, machines, KB, settings, providers, and plugins.",
  },
  {
    key: "operator",
    label: "`operator`",
    scope: "Day-to-day operator",
    notes:
      "Viewer capabilities plus starting/pausing runs, rejudging attempts, and managing compute.",
  },
  {
    key: "autonomous_delegate",
    label: "`autonomous_delegate`",
    scope: "Full campaign delegation",
    notes:
      "End-to-end campaign operations (including promotions, needs, settings, terminal, and plugins) excluding `tokens:manage` and `plugins:manage`.",
  },
  {
    key: "owner",
    label: "`owner`",
    scope: "Full control (`*`)",
    notes:
      "Unrestricted access including policy grant token lifecycle and plugin install/uninstall.",
  },
  {
    key: "run_worker",
    label: "`run_worker`",
    scope: "Internal agent (blocked)",
    notes:
      "Structurally denied all Control Door actions regardless of grant; interacts only through sandboxed tools.",
  },
  {
    key: "run_advisor",
    label: "`run_advisor`",
    scope: "Internal agent (blocked)",
    notes:
      "Structurally denied all Control Door actions regardless of grant; emits advisory directives only.",
  },
];

/** @type {readonly { command: string; usage: string; layer: string; summary: string }[]} */
const ERGONOMIC_CLI_COMMANDS = [
  {
    command: "init",
    usage:
      "thermite init [--template <id>] [--mode hill_climb|goal|research] [--name <name>] [--out <file>] [--force]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Scaffold a starter `thermite.yaml` campaign manifest from a curated template (`--template <id>`) or minimal mode scaffold.",
  },
  {
    command: "run",
    usage:
      "thermite run [file] [--dry-run] [--name <name>] [--repo-url <url>] [--no-live] [--machine-ids <ids>] [--provider <id>] [--model <id>] [--effort <level>]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Validate, dry-run, or create and start a campaign run from `thermite.yaml` (with optional per-run provider, model, and effort overrides).",
  },
  {
    command: "edit",
    usage:
      "thermite edit <runId> [--yaml <file|->] [--editable-paths <glob,...>] [--apply-mode next_attempt|apply_now] [--confirm-comparability-break] [--calibrate-aa] [--resume] [--resolve-blocking-needs] [--dry-run] [--reason <text>] [--json]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Inspect and edit a run's per-run campaign manifest in place (interactive `$VISUAL`/`$EDITOR` with `--dry-run` diff preview, or non-interactive flags/stdin with `expectedRevision` CAS and paused-run recovery).",
  },
  {
    command: "status",
    usage: "thermite status [--json] [--url <url>] [--token <tok>]",
    layer: "CLI / Host",
    summary:
      "Show Control health, active runs, open needs, and enrolled compute machines (host wrapper forwards `--json`/`--url`/`--token` to Node CLI).",
  },
  {
    command: "pull",
    usage: "thermite pull <runId> [--since <commit>] [--out <file.bundle>]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Fetch an incremental Git bundle of champion commits from Control's `git-sync` mirror.",
  },
  {
    command: "explorer export",
    usage:
      "thermite explorer export [--format jsonl|csv] [--query <q>] [--run <runId>] [--since <ms|iso>] [--until <ms|iso>] [--include-payloads] [--out <file>] [--json]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Stream scrubbed Explorer logs, LLM metadata, and events as JSONL or CSV (up to 50,000 rows / 100 MiB) to stdout or `--out`.",
  },
  {
    command: "machine token",
    usage: "thermite machine token --label <label> [--ttl <seconds>]",
    layer: "CLI (`packages/cli`)",
    summary: "Mint a single-use runner join token and print the copyable `thermite join` command.",
  },
  {
    command: "join",
    usage:
      "thermite join [<controlUrl> --token <tok> | --pair <tok>] [--name <label>] [--wall container|host] [--devices <id>] [--via auto|direct|tailscale|wireguard|webrtc] [--config-dir <dir>] [--skip-service]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Run preflight, probe hardware devices, mint a local Ed25519 NKey, enroll a runner (directly or via P2P pairing, respecting `--wall`, `--devices`, and `--via`), and write its OS service file.",
  },
  {
    command: "pair",
    usage:
      "thermite pair [<pairToken>] [--name <label>] [--wall container|host] [--devices <id>] [--via auto|direct|tailscale|wireguard|webrtc] [--config-dir <dir>] [--skip-service]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Pair a compute runner with Control via P2P (`p2p-webrtc` / `net-wireguard`) using a pairing token.",
  },
  {
    command: "detect-devices",
    usage: "thermite detect-devices [--json]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Probe local host hardware devices (`cpu`, `cuda`, `metal`) and wall mode without enrolling.",
  },
  {
    command: "plugin",
    usage: "thermite plugin [list | <action> [args] [flags]]",
    layer: "CLI (`packages/cli`)",
    summary:
      "Discover and invoke actions registered dynamically by loaded Control plugins via `/v1/catalog.json` (also supports `plugin-call` and direct `thermite <group> <subcommand>` dispatch).",
  },
  {
    command: "leave",
    usage: "thermite leave [--retire] [--machine-id <id>] [--config-dir <dir>]",
    layer: "CLI (`packages/cli`)",
    summary: "Remove local runner credentials and optionally retire the machine on Control.",
  },
  {
    command: "runner",
    usage:
      "thermite runner [--config-dir <dir>] [--work-dir <dir>] [--wall container|host] [--heartbeat-ms <ms>]",
    layer: "CLI / Daemon",
    summary:
      "Run the enrolled hardware runner daemon (reads `THERMITE_RUNNER_{CONFIG_DIR,WORK_DIR,WALL,HEARTBEAT_MS}`; invoked by `systemd` on Linux and `launchd` on macOS).",
  },
  {
    command: "up",
    usage: "thermite up [--compose-file <path>] [--runtime docker|podman] [--dry-run]",
    layer: "CLI / Host",
    summary:
      "Bootstrap authenticated NATS NKeys/`users.conf` (`thermite-control --init-nats-config`) on host installs and start the 3-service Compose stack (`control`, `nats`, `db`).",
  },
  {
    command: "down",
    usage: "thermite down [--volumes] [--compose-file <path>] [--runtime docker|podman]",
    layer: "CLI / Host",
    summary: "Stop the Thermite Compose stack (preserving volumes unless `--volumes` is passed).",
  },
  {
    command: "logs",
    usage: "thermite logs [service] [--follow] [--tail <n>]",
    layer: "CLI / Host",
    summary: "Inspect container logs for `control`, `nats`, or `db`.",
  },
  {
    command: "update",
    usage: "thermite update [version]",
    layer: "CLI / Host",
    summary:
      "Snapshot PostgreSQL, pull and start the target release, wait for `/v1/health`, and automatically roll back on failure.",
  },
  {
    command: "backup",
    usage: "thermite backup [--out <file.sql|file.sql.gz> | <file.sql|file.sql.gz>]",
    layer: "CLI / Host",
    summary:
      "Write an atomic `0600` PostgreSQL logical dump (`pg_dump`) of the Control database, plus a companion `<name>.thermy.sql.gz` (or `<name>.thermy.sql`) archive (`--clean --if-exists`) when Thermy's `thermy_fxbot` database is enabled.",
  },
  {
    command: "restore",
    usage: "thermite restore [--in <file.sql|file.sql.gz> | <file.sql|file.sql.gz>]",
    layer: "CLI / Host",
    summary:
      "Restore the Control PostgreSQL database from a SQL dump (`psql -v ON_ERROR_STOP=1`), automatically ensuring `thermy_fxbot` exists and restoring its companion `<name>.thermy.sql.gz` (or `<name>.thermy.sql`) archive when present.",
  },
  {
    command: "apply",
    usage: "thermite apply",
    layer: "Host (`deploy/thermite`)",
    summary:
      "Atomically move and process validated JSON control requests in `/var/lib/thermite/control/requests/` into root-owned `processed/` and `receipts/` (`O_NOFOLLOW`; triggered by `thermite-control.path` for automated or future UI-initiated updates).",
  },
];

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** @param {string} text */
function escCell(text) {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/**
 * @param {unknown} schema
 * @returns {string}
 */
function describeType(schema) {
  if (!isRecord(schema)) return "unknown";
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => `\`${String(v)}\``).join(" \\| ");
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union) && union.length > 0) {
    /** @type {string[]} */
    const parts = union
      .map((branch) => describeType(branch))
      .filter((part, idx, arr) => arr.indexOf(part) === idx);
    return parts.join(" \\| ");
  }
  if (schema.type === "array") {
    const itemType = isRecord(schema.items) ? describeType(schema.items) : "unknown";
    return `${itemType}[]`;
  }
  if (schema.type === "object") {
    if (isRecord(schema.additionalProperties)) {
      return `Record<string, ${describeType(schema.additionalProperties)}>`;
    }
    return "object";
  }
  if (typeof schema.type === "string") return schema.type;
  return "unknown";
}

/**
 * @param {Record<string, unknown>} inputSchema
 * @returns {string}
 */
function formatInputFields(inputSchema) {
  const props = isRecord(inputSchema.properties) ? inputSchema.properties : {};
  const required = new Set(
    Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [],
  );
  const entries = Object.entries(props);
  if (entries.length === 0) return "_None_";
  return entries
    .map(([name, propSchema]) => {
      const typeLabel = describeType(propSchema);
      const hasDefault = isRecord(propSchema) && propSchema.default !== undefined;
      const reqLabel = required.has(name) && !hasDefault ? "required" : "optional";
      const defVal = hasDefault ? `, default \`${JSON.stringify(propSchema.default)}\`` : "";
      return `\`${name}\` (${typeLabel}, ${reqLabel}${defVal})`;
    })
    .join("<br>");
}

/** @param {CatalogActionEntry} action */
function formatActionFlags(action) {
  /** @type {string[]} */
  const flags = [];
  if (action.mcp.readOnly) flags.push("read-only");
  if (action.idempotent && !action.mcp.readOnly) flags.push("idempotent");
  if (action.mcp.destructive) flags.push("destructive");
  return flags.length > 0 ? flags.join(", ") : "mutating";
}

/** @returns {string} */
export function generateApiDocsMarkdown() {
  const catalog = buildApiCatalog(CORE_ACTIONS);
  const { actions, specialEndpoints, summary } = catalog;
  const mcpPct =
    summary.totalActions === 0
      ? 0
      : Math.round((summary.mcpExposedCount / summary.totalActions) * 100);

  /** @type {string[]} */
  const out = [];

  out.push("# Thermite v1 — API, MCP & CLI Reference");
  out.push("");
  out.push(
    "> **Auto-generated file — do not edit by hand.** Regenerate with `npm run docs:generate` (`node --experimental-strip-types scripts/generate-api-docs.mjs`) and verify freshness in CI with `--check`.",
  );
  out.push("");
  out.push(
    "Thermite v1 defines one typed action registry in `packages/core/src/api/actions.ts` (`CORE_ACTIONS`). The same Zod input/output schemas and `PolicyGrant` capabilities automatically back REST (`/v1/*`), policy-filtered Streamable HTTP MCP (`POST /mcp`), the browser-safe client (`@thermite/core/client`), the unified CLI (`packages/cli`), the live Control Portal (`/docs`, `/v1/openapi.json`, `/v1/catalog.json`), and this reference.",
  );
  out.push("");

  // 1. Summary Metrics
  out.push("## Surface Summary");
  out.push("");
  out.push("| Metric | Value |");
  out.push("| --- | --- |");
  out.push(`| Schema / Core version | \`${catalog.version}\` |`);
  out.push(`| Core actions (\`CORE_ACTIONS\`) | **${summary.totalActions}** |`);
  out.push(
    `| MCP tool coverage | **${summary.mcpExposedCount} / ${summary.totalActions} (${mcpPct}%)** |`,
  );
  out.push(`| Special non-MCP endpoints | **${summary.nonMcpEndpoints}** |`);
  out.push(`| First-class ergonomic CLI commands | **${ERGONOMIC_CLI_COMMANDS.length}** |`);
  out.push("");

  // 2. Policy Profile Coverage Matrix
  out.push("## Policy Profile Coverage Matrix");
  out.push("");
  out.push(
    "Every Core action checks a single capability through `@thermite/core/policy` (`evaluatePolicy`). Built-in profiles compose cleanly without hardcoded `OWNER_ONLY_KINDS`, while internal run agents (`run_worker` and `run_advisor`) are structurally blocked from the Control Door regardless of grant.",
  );
  out.push("");
  out.push("| Profile / Principal | Kind | Allowed Core Actions | Coverage | Summary |");
  out.push("| --- | --- | --- | --- | --- |");
  for (const prof of PROFILE_META) {
    const count = summary.byProfile[prof.key] ?? 0;
    const pct = summary.totalActions === 0 ? 0 : Math.round((count / summary.totalActions) * 100);
    out.push(
      `| ${prof.label} | ${prof.scope} | **${count} / ${summary.totalActions}** | ${pct}% | ${escCell(prof.notes)} |`,
    );
  }
  out.push("");

  // Per-action policy matrix (compact)
  out.push("<details>");
  out.push(
    `<summary>Per-action PolicyGrant matrix (${actions.length} actions across 4 profiles + 2 blocked internal principals)</summary>`,
  );
  out.push("");
  out.push(
    "| Action | Capability | `viewer` | `operator` | `autonomous_delegate` | `owner` | `run_worker` | `run_advisor` |",
  );
  out.push("| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: |");
  for (const a of actions) {
    const c = a.policyCoverage;
    const mark = (/** @type {boolean} */ ok) => (ok ? "Yes" : "—");
    out.push(
      `| \`${a.name}\` | \`${a.capability}\` | ${mark(c.viewer)} | ${mark(c.operator)} | ${mark(c.autonomous_delegate)} | ${mark(c.owner)} | ${mark(c.run_worker)} | ${mark(c.run_advisor)} |`,
    );
  }
  out.push("");
  out.push("</details>");
  out.push("");

  // 3. Core Actions Grouped by Resource
  out.push(`## Core Actions (${summary.totalActions})`);
  out.push("");
  out.push(
    "All Core actions are exposed simultaneously via REST (`/v1/...`), MCP (`POST /mcp`, filtered per caller `PolicyGrant`), and CLI (`thermite <group> <subcommand>` with `--json` output and `--camelCase` / `--kebab-case` / `--snake_case` flags).",
  );
  out.push("");

  /** @type {Map<string, CatalogActionEntry[]>} */
  const grouped = new Map();
  for (const action of actions) {
    const bucket = grouped.get(action.group) ?? [];
    bucket.push(action);
    grouped.set(action.group, bucket);
  }

  const orderedGroups = [
    ...RESOURCE_ORDER.filter((g) => grouped.has(g)),
    ...[...grouped.keys()].filter((g) => !RESOURCE_ORDER.includes(g)).sort(),
  ];

  for (const group of orderedGroups) {
    const groupActions = grouped.get(group) ?? [];
    out.push(`### \`${group}\` (${groupActions.length})`);
    out.push("");
    out.push("| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |");
    out.push("| --- | --- | --- | --- | --- | --- |");
    for (const a of groupActions) {
      const httpCell = `\`${a.http.method} ${a.http.path}\``;
      const mcpCell = `\`${a.mcp.tool}\``;
      const cliCell = `\`${a.cli.command}\``;
      const capCell = `\`${a.capability}\`<br>${formatActionFlags(a)}`;
      const inputsCell = formatInputFields(a.inputSchema);
      out.push(
        `| **\`${a.name}\`**<br>${escCell(a.summary)} | ${httpCell} | ${mcpCell} | ${cliCell} | ${capCell} | ${inputsCell} |`,
      );
    }
    out.push("");
  }

  // 4. Special Non-MCP Endpoints
  out.push(`## Special Non-MCP Endpoints (${summary.nonMcpEndpoints})`);
  out.push("");
  out.push(
    `The Control server exposes ${summary.nonMcpEndpoints} non-MCP HTTP/WebSocket endpoints for unauthenticated health/bootstrap probes, browser cookie auth, Server-Sent Events (SSE), sealed provider credential management, interactive provider OAuth/device-code sign-in, the MCP transport itself, read-only Git Smart HTTP runner clones, and the NATS WebSocket tunnel. None are exposed as MCP tools by design.`,
  );
  out.push("");
  out.push("| Endpoint | Group | Auth | Summary | Why Non-MCP |");
  out.push("| --- | --- | --- | --- | --- |");
  for (const ep of specialEndpoints) {
    out.push(
      `| \`${ep.method} ${ep.path}\`<br>(\`${ep.id}\`) | \`${ep.group}\` | \`${ep.auth}\` | ${escCell(ep.summary)} | ${escCell(ep.reason)} |`,
    );
  }
  out.push("");

  // 5. First-Class Ergonomic CLI Commands
  out.push(`## First-Class Ergonomic CLI Commands (${ERGONOMIC_CLI_COMMANDS.length})`);
  out.push("");
  out.push(
    `In addition to auto-generating commands for all ${summary.totalActions} Core actions, the \`thermite\` CLI (\`packages/cli\`) and host lifecycle wrapper (\`deploy/thermite\`, installed to \`/usr/local/bin/thermite\` by \`setup.sh\`) ship first-class workflows for campaign authoring, runner enrollment, and day-2 host operations. Pass \`--json\` to CLI commands for machine-readable output.`,
  );
  out.push("");
  out.push("| Command | Usage | Layer | Purpose |");
  out.push("| --- | --- | --- | --- |");
  for (const row of ERGONOMIC_CLI_COMMANDS) {
    out.push(
      `| **\`thermite ${row.command}\`** | \`${escCell(row.usage)}\` | ${row.layer} | ${escCell(row.summary)} |`,
    );
  }
  out.push("");
  out.push(
    "Host installs provisioned by `setup.sh` also expose `thermite rotate-key` (secret key rotation guidance/checks) and `thermite uninstall [--purge]` (with canonical path safety guards) via `/usr/local/bin/thermite`, and use `thermite-control --init-nats-config` before first NATS startup so `nats` never starts unauthenticated.",
  );
  out.push("");

  return `${out.join("\n")}`;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const checkMode = process.argv.includes("--check");
  const generated = generateApiDocsMarkdown();

  if (checkMode) {
    if (!existsSync(OUTPUT_PATH)) {
      console.error(
        `docs/reference/api-mcp-cli.md is missing. Run \`npm run docs:generate\` to create it.`,
      );
      process.exit(1);
    }
    const existing = readFileSync(OUTPUT_PATH, "utf8");
    if (existing !== generated) {
      const oldLines = existing.split("\n");
      const newLines = generated.split("\n");
      let firstDiff = 0;
      const maxLen = Math.max(oldLines.length, newLines.length);
      while (firstDiff < maxLen && oldLines[firstDiff] === newLines[firstDiff]) {
        firstDiff += 1;
      }
      console.error(
        `docs/reference/api-mcp-cli.md is out of date (first difference at line ${firstDiff + 1}).`,
      );
      console.error(`  existing: ${JSON.stringify(oldLines[firstDiff] ?? "<EOF>")}`);
      console.error(`  expected: ${JSON.stringify(newLines[firstDiff] ?? "<EOF>")}`);
      console.error("Run npm run docs:generate");
      process.exit(1);
    }
    console.log("api-docs: ok (docs/reference/api-mcp-cli.md is up to date)");
  } else {
    mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
    writeFileSync(OUTPUT_PATH, generated, "utf8");
    console.log(`api-docs: wrote ${OUTPUT_PATH} (${generated.split("\n").length - 1} lines)`);
  }
}
