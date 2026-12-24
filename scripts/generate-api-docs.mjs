#!/usr/bin/env node
// @ts-check
// Generates docs/reference/api-mcp-cli.md deterministically from @thermite/core/api
// (CORE_ACTIONS, API_RESOURCE_GROUPS), @thermite/control (buildApiCatalog), and
// @thermite/cli (ERGONOMIC_CLI_COMMANDS).
//
// Usage:
//   node --experimental-strip-types scripts/generate-api-docs.mjs
//   node --experimental-strip-types scripts/generate-api-docs.mjs --check

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ERGONOMIC_CLI_COMMANDS } from "@thermite/cli";
import { buildApiCatalog } from "@thermite/control";
import { API_RESOURCE_GROUPS, CORE_ACTIONS } from "@thermite/core/api";

/** @typedef {import("@thermite/control").CatalogActionEntry} CatalogActionEntry */
/** @typedef {import("@thermite/control").CoverageKey} CoverageKey */
/** @typedef {import("@thermite/control").SpecialEndpointEntry} SpecialEndpointEntry */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_PATH = resolve(REPO_ROOT, "docs/reference/api-mcp-cli.md");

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

const HOST_BRIDGE_CLI_COMMANDS = new Set([
  "status",
  "up",
  "down",
  "logs",
  "update",
  "backup",
  "restore",
]);

/**
 * Host-only lifecycle commands provided exclusively by the `deploy/thermite` wrapper
 * installed to `/usr/local/bin/thermite` by `setup.sh`.
 * @type {readonly { command: string; usage: string; layer: string; summary: string }[]}
 */
export const HOST_WRAPPER_COMMANDS = [
  {
    command: "apply",
    usage: "thermite apply",
    layer: "Host (`deploy/thermite`)",
    summary:
      "Atomically process validated JSON control requests (`update`, `backup`, `enroll-local-runner`) in `/var/lib/thermite/control/requests/` into root-owned `processed/` and `receipts/` (`O_NOFOLLOW`; triggered by `thermite-control.path`).",
  },
  {
    command: "rotate-key",
    usage: "thermite rotate-key [--force]",
    layer: "Host (`deploy/thermite`)",
    summary:
      "Safely rotate `/etc/thermite/secret.key` (pass `--force` when encrypted secrets already exist).",
  },
  {
    command: "uninstall",
    usage: "thermite uninstall [--purge]",
    layer: "Host (`deploy/thermite`)",
    summary:
      "Stop Thermite services and remove service units safely with canonical path guards (pass `--purge` to also remove data and config directories).",
  },
];

/**
 * Resolves the display layer label for an ergonomic command exported from `@thermite/cli`.
 * @param {string} command
 * @returns {string}
 */
function resolveCliLayer(command) {
  if (command === "runner") return "CLI / Daemon";
  if (HOST_BRIDGE_CLI_COMMANDS.has(command)) return "CLI / Host";
  return "CLI (`packages/cli`)";
}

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
  const cliCommandRows = [
    ...ERGONOMIC_CLI_COMMANDS.map((row) => ({
      command: row.command,
      usage: row.usage,
      layer: resolveCliLayer(row.command),
      summary: row.summary,
    })),
    ...HOST_WRAPPER_COMMANDS,
  ];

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
  out.push(`| Host wrapper lifecycle commands | **${HOST_WRAPPER_COMMANDS.length}** |`);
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

  /** @type {string[]} */
  const canonicalOrder = API_RESOURCE_GROUPS.map((g) => g.id);
  /** @type {Set<string>} */
  const canonicalSet = new Set(canonicalOrder);
  const orderedGroups = [
    ...canonicalOrder.filter((g) => grouped.has(g)),
    ...[...grouped.keys()].filter((g) => !canonicalSet.has(g)).sort(),
  ];

  for (const group of orderedGroups) {
    const groupActions = grouped.get(group) ?? [];
    out.push(`### \`${group}\``);
    out.push("");
    out.push(`*${groupActions.length} ${groupActions.length === 1 ? "action" : "actions"}.*`);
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

  // 5. First-Class Ergonomic CLI & Host Wrapper Commands
  out.push(
    `## First-Class Ergonomic CLI & Host Commands (${ERGONOMIC_CLI_COMMANDS.length} CLI + ${HOST_WRAPPER_COMMANDS.length} Host)`,
  );
  out.push("");
  out.push(
    `In addition to auto-generating commands for all ${summary.totalActions} Core actions, the \`thermite\` CLI (\`packages/cli\`) and host lifecycle wrapper (\`deploy/thermite\`, installed to \`/usr/local/bin/thermite\` by \`setup.sh\`) ship first-class workflows for campaign authoring, runner enrollment, and day-2 host operations. Pass \`--json\` to CLI commands for machine-readable output.`,
  );
  out.push("");
  out.push("| Command | Usage | Layer | Purpose |");
  out.push("| --- | --- | --- | --- |");
  for (const row of cliCommandRows) {
    out.push(
      `| **\`thermite ${row.command}\`** | \`${escCell(row.usage)}\` | ${row.layer} | ${escCell(row.summary)} |`,
    );
  }
  out.push("");
  out.push(
    "Host installs provisioned by `setup.sh` bootstrap authenticated NATS credentials via `thermite-control --init-nats-config` before first NATS startup so `nats` never starts unauthenticated, and back up/restore both the Control PostgreSQL database and companion Thermy `thermy_fxbot` database when enabled.",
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
