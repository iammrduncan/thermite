import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ERGONOMIC_COMMANDS } from "@thermite/cli";
import { type ActionDef, CORE_ACTIONS } from "@thermite/core/api";
import { ERROR_HTTP_STATUS } from "@thermite/core/errors";
import {
  buildApiCatalog,
  buildOpenApiSpec,
  type CatalogActionEntry,
  EXAMPLES,
} from "../src/door/portal.ts";
import { BUNDLED_PLUGIN_ACTION_SPECS } from "../src/plugins/bundled-action-specs.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

interface BuildWebsiteRendererModule {
  ALL_WEBSITE_API_ACTIONS: readonly ActionDef[];
  resolveActionExampleInput: (def: ActionDef) => Record<string, unknown>;
  synthesizeExampleOutput: (def: ActionDef) => Record<string, unknown>;
  flattenSchemaFields: (
    schema: unknown,
    opts: { maxDepth: number },
  ) => Array<{
    path: string;
    type: string;
    required: boolean;
    constraints: string;
    description: string;
  }>;
  renderActionPageMarkdown: (
    entry: CatalogActionEntry,
    def: ActionDef,
    bundledPluginId?: string,
  ) => { title: string; description: string; body: string };
  renderCliPageSections: (
    catalog: ReturnType<typeof buildApiCatalog>,
    coreCount?: number,
    bundledCount?: number,
  ) => string[];
  buildSanitizedWebsiteCatalog: (
    rawCatalog: ReturnType<typeof buildApiCatalog>,
  ) => ReturnType<typeof buildApiCatalog>;
  buildSanitizedWebsiteOpenApi: (rawSpec: Record<string, unknown>) => Record<string, unknown>;
}

interface GenerateApiDocsModule {
  generateApiDocsMarkdown: () => string;
}

async function loadModules() {
  const buildMod = (await import(
    pathToFileURL(join(REPO_ROOT, "scripts/build-website.mjs")).href
  )) as BuildWebsiteRendererModule;
  const genDocsMod = (await import(
    pathToFileURL(join(REPO_ROOT, "scripts/generate-api-docs.mjs")).href
  )) as GenerateApiDocsModule;
  return { buildMod, genDocsMod };
}

describe("Website /api/ human-grade renderer, schema-validated examples & CLI/API docs generator", () => {
  it("covers all 146 default-on actions (90 Core + 56 Bundled Plugins) and validates every generated example against Zod", async () => {
    const { buildMod } = await loadModules();
    assert.equal(CORE_ACTIONS.length, 90);
    assert.equal(BUNDLED_PLUGIN_ACTION_SPECS.length, 56);
    assert.equal(buildMod.ALL_WEBSITE_API_ACTIONS.length, 146);

    const defByName = new Map(buildMod.ALL_WEBSITE_API_ACTIONS.map((d) => [d.name, d]));

    // Every preset in portal.ts EXAMPLES must be reused verbatim.
    for (const [name, preset] of Object.entries(EXAMPLES)) {
      const def = defByName.get(name);
      assert.ok(def, `portal.ts EXAMPLES key "${name}" not found in ALL_WEBSITE_API_ACTIONS`);
      assert.deepEqual(buildMod.resolveActionExampleInput(def), preset);
    }

    // Every single one of all 146 actions must produce a Zod-valid example input.
    const failures: string[] = [];
    for (const def of buildMod.ALL_WEBSITE_API_ACTIONS) {
      const example = buildMod.resolveActionExampleInput(def);
      const parsed = def.input.safeParse(example);
      if (!parsed.success) {
        failures.push(
          `${def.name}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      }
    }
    assert.deepEqual(failures, [], `Invalid generated action examples:\n${failures.join("\n")}`);
  });

  it("renders human-grade per-endpoint Markdown with depth-3 fields, path-param separation, real error codes, and pagefind-ignored schemas", async () => {
    const { buildMod } = await loadModules();
    const rawCatalog = buildApiCatalog(buildMod.ALL_WEBSITE_API_ACTIONS);
    const catalog = buildMod.buildSanitizedWebsiteCatalog(rawCatalog);
    const openApi = buildMod.buildSanitizedWebsiteOpenApi(
      buildOpenApiSpec(buildMod.ALL_WEBSITE_API_ACTIONS),
    );

    // Zero readOnly: true on input schemas and zero MAX_SAFE_INTEGER anywhere in catalog/openapi.
    assert.equal(JSON.stringify(catalog).includes("9007199254740991"), false);
    assert.equal(JSON.stringify(openApi).includes("9007199254740991"), false);
    for (const entry of catalog.actions) {
      assert.equal(
        JSON.stringify(entry.inputSchema).includes('"readOnly":true'),
        false,
        `Leaked readOnly:true in catalog inputSchema for ${entry.name}`,
      );
    }

    const defByName = new Map(buildMod.ALL_WEBSITE_API_ACTIONS.map((d) => [d.name, d]));
    const entryByName = new Map(catalog.actions.map((a) => [a.name, a]));
    const bundledByName = new Map(BUNDLED_PLUGIN_ACTION_SPECS.map((s) => [s.name, s.pluginId]));

    // 1. Core complex endpoint with path param + depth-3 nested object inputs: runs.start
    const runsStartDef = defByName.get("runs.start");
    const runsStartEntry = entryByName.get("runs.start");
    assert.ok(runsStartDef && runsStartEntry);
    const runsStartMd = buildMod.renderActionPageMarkdown(runsStartEntry, runsStartDef, undefined);
    assert.equal(runsStartMd.title, "runs.start");
    assert.equal(runsStartMd.description, runsStartEntry.summary);
    assert.ok(runsStartMd.body.includes("## Path parameters"));
    assert.ok(runsStartMd.body.includes("| `campaignId` |"));
    assert.ok(runsStartMd.body.includes("## Request body"));
    // campaignId must NOT leak into the Request body table or raw body JSON Schema
    const reqBodySection = runsStartMd.body.slice(
      runsStartMd.body.indexOf("## Request body"),
      runsStartMd.body.indexOf("## Response fields"),
    );
    assert.equal(reqBodySection.includes("| `campaignId` |"), false);
    // Depth-3 nested fields expanded cleanly
    assert.ok(reqBodySection.includes("`resources.machines[].machineId`"));
    assert.ok(reqBodySection.includes("`parallelism.workerLanes`"));
    assert.ok(reqBodySection.includes("`parallelism.experimentDemand.cpuCores`"));
    // Copy-paste examples present
    assert.ok(runsStartMd.body.includes("Authorization: Bearer $THERMITE_TOKEN"));
    assert.ok(runsStartMd.body.includes("/v1/campaigns/cmp_demo/runs"));
    assert.ok(runsStartMd.body.includes("thermite runs start"));
    assert.ok(runsStartMd.body.includes('"method": "tools/call"'));
    assert.ok(runsStartMd.body.includes('"name": "runs_start"'));
    // Real ERROR_HTTP_STATUS codes only — zero fake 422
    assert.ok(
      runsStartMd.body.includes(
        `| \`${ERROR_HTTP_STATUS.VALIDATION_ERROR}\` | \`VALIDATION_ERROR\` |`,
      ),
    );
    assert.ok(runsStartMd.body.includes(`| \`${ERROR_HTTP_STATUS.FORBIDDEN}\` | \`FORBIDDEN\` |`));
    assert.equal(runsStartMd.body.includes("| `422` |"), false);
    // Collapsible schema excluded from Pagefind and sanitized
    assert.ok(runsStartMd.body.includes("<details data-pagefind-ignore>"));
    assert.equal(runsStartMd.body.includes('"readOnly": true'), false);
    assert.equal(runsStartMd.body.includes("9007199254740991"), false);

    // 2. Bundled plugin endpoint with depth-3 nested fields: thermy.send
    const thermySendDef = defByName.get("thermy.send");
    const thermySendEntry = entryByName.get("thermy.send");
    assert.ok(thermySendDef && thermySendEntry);
    const thermySendMd = buildMod.renderActionPageMarkdown(
      thermySendEntry,
      thermySendDef,
      bundledByName.get("thermy.send"),
    );
    assert.ok(thermySendMd.body.includes("Bundled plugin ([`thermy`](/plugins/thermy/))"));
    assert.ok(thermySendMd.body.includes("`routeContext.campaignSetup.draftMode`"));
    assert.ok(thermySendMd.body.includes("thermite plugin thermy send"));
    assert.ok(thermySendMd.body.includes("<details data-pagefind-ignore>"));

    // 3. Owner-session-only action (plugins.update) documents cookie boundary without misleading Bearer/MCP examples
    const plugUpdateDef = defByName.get("plugins.update");
    const plugUpdateEntry = entryByName.get("plugins.update");
    assert.ok(plugUpdateDef && plugUpdateEntry);
    const plugUpdateMd = buildMod.renderActionPageMarkdown(
      plugUpdateEntry,
      plugUpdateDef,
      undefined,
    );
    assert.ok(plugUpdateMd.body.includes("isOwnerSessionAuth"));
    assert.ok(plugUpdateMd.body.includes("-b cookies.txt"));
    assert.equal(plugUpdateMd.body.includes("Authorization: Bearer $THERMITE_TOKEN"), false);
    assert.equal(plugUpdateMd.body.includes('"method": "tools/call"'), false);

    // 4. Success 200 OK response synthesis omits optional error/warning fields
    const gitSyncNowDef = defByName.get("git-sync.sync_now");
    assert.ok(gitSyncNowDef);
    const gitSyncOut = buildMod.synthesizeExampleOutput(gitSyncNowDef);
    assert.equal("error" in gitSyncOut, false);
  });

  it("includes concise field descriptions and all 56 bundled plugin actions in generateApiDocsMarkdown()", async () => {
    const { genDocsMod } = await loadModules();
    const md = genDocsMod.generateApiDocsMarkdown();
    assert.ok(md.includes("## Core Actions (90)"));
    assert.ok(md.includes("## Bundled Plugin Actions (56)"));
    for (const plugin of ["thermy", "notebooks", "nats", "web", "dashboards", "git-sync"]) {
      assert.ok(
        md.includes(`### \`${plugin}\``),
        `Missing bundled plugin section ### \`${plugin}\``,
      );
    }
    // Spot-check that field descriptions are rendered alongside field names
    assert.ok(md.includes("`campaignId` (string, required) — "));
    assert.ok(md.includes("thermy.send"));
    assert.ok(md.includes("git-sync.push_to_remote"));
    assert.ok(md.includes("thermite join"));
    assert.ok(md.includes("thermite mint-local-token"));
    assert.ok(md.includes("join.sh"));
    assert.ok(md.includes("thermite-runner"));
  });

  it("documents thermite join (with every live flag), thermite pair, join.sh, setup.sh, thermite-runner, and mint-local-token on /api/cli/", async () => {
    const { buildMod } = await loadModules();
    const catalog = buildMod.buildSanitizedWebsiteCatalog(
      buildApiCatalog(buildMod.ALL_WEBSITE_API_ACTIONS),
    );
    const cliMd = buildMod.renderCliPageSections(catalog).join("\n\n");

    assert.ok(cliMd.includes("## Runner join & enrollment CLI"));
    assert.ok(cliMd.includes("thermite join https://control.example.com --token thm_join_example"));
    assert.ok(cliMd.includes("THERMITE_JOIN_TOKEN"));
    assert.ok(cliMd.includes("thermite pair"));
    assert.ok(cliMd.includes("https://usethermite.com/join.sh"));
    assert.ok(cliMd.includes("--upgrade --version v1.0.0-alpha.1"));
    assert.ok(cliMd.includes("thermite-runner"));
    assert.ok(cliMd.includes("--auto-join"));
    assert.ok(cliMd.includes("thermite mint-local-token"));
    assert.ok(cliMd.includes("setup.sh"));
    assert.ok(cliMd.includes("--no-thermy"));

    const joinCmd = ERGONOMIC_COMMANDS.find((c) => c.path.join(" ") === "join");
    assert.ok(joinCmd, "ERGONOMIC_COMMANDS must define join");
    for (const key of Object.keys(joinCmd.flags)) {
      const kebab = key
        .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
        .replaceAll("_", "-")
        .toLowerCase();
      assert.ok(
        cliMd.includes(`\`--${kebab}\``),
        `/api/cli/ must document thermite join flag --${kebab}`,
      );
    }
  });
});
