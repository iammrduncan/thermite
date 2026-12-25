import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  actionInputJsonSchema,
  actionOutputJsonSchema,
  actionToJsonSchema,
  CORE_ACTIONS,
  compileMcpTools,
  createGrantFromProfile,
  DashboardSaveInputSchema,
  defineAction,
  extractPathParams,
  getCoreAction,
  type JsonSchema,
  StreamOverridePatchSchema,
  sanitizeJsonSchema,
} from "../src/index.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");

const ownerGrant = createGrantFromProfile({
  id: "g-owner-schema",
  label: "Owner",
  profile: "owner",
  grantedBy: "owner-1",
});

type NoiseHits = {
  readOnly: string[];
  maxSafe: string[];
  minSafe: string[];
  dollarSchema: string[];
};

function scanSchemaNoise(node: unknown, path: string, hits: NoiseHits): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      scanSchemaNoise(node[i], `${path}[${i}]`, hits);
    }
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "$schema") hits.dollarSchema.push(path);
    if (k === "readOnly" && v === true) hits.readOnly.push(path);
    if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) hits.maxSafe.push(path);
    if (k === "minimum" && v === Number.MIN_SAFE_INTEGER) hits.minSafe.push(path);

    if (
      (k === "properties" || k === "$defs" || k === "definitions" || k === "patternProperties") &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        scanSchemaNoise(pv, `${path}.${pk}`, hits);
      }
      continue;
    }
    if (k === "default" || k === "enum" || k === "const" || k === "required" || k === "examples") {
      continue;
    }
    scanSchemaNoise(v, `${path}.${k}`, hits);
  }
}

function collectUndescribedProperties(
  schema: unknown,
  depth: number,
  maxDepth: number,
  path: string,
  missing: string[],
): number {
  if (!schema || typeof schema !== "object" || depth > maxDepth) return 0;
  const obj = schema as Record<string, unknown>;
  let checked = 0;
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const [key, value] of Object.entries(obj.properties as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      checked += 1;
      const desc = (value as Record<string, unknown>).description;
      if (typeof desc !== "string" || desc.trim().length === 0) {
        missing.push(`${path}.${key} (depth ${depth})`);
      }
      checked += collectUndescribedProperties(
        value,
        depth + 1,
        maxDepth,
        `${path}.${key}`,
        missing,
      );
    }
  }
  if (obj.items && typeof obj.items === "object") {
    checked += collectUndescribedProperties(obj.items, depth, maxDepth, `${path}[]`, missing);
  }
  for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = obj[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        checked += collectUndescribedProperties(branch, depth, maxDepth, path, missing);
      }
    }
  }
  if (
    obj.additionalProperties &&
    typeof obj.additionalProperties === "object" &&
    !Array.isArray(obj.additionalProperties)
  ) {
    checked += collectUndescribedProperties(
      obj.additionalProperties,
      depth,
      maxDepth,
      `${path}.*`,
      missing,
    );
  }
  return checked;
}

describe("Shared JSON Schema sanitizer & Core action documentation contract", () => {
  it("strips readOnly:true and MAX/MIN_SAFE_INTEGER boilerplate across all 90 CORE_ACTIONS and MCP schemas", () => {
    // Prove the raw Zod output for runs.start still contains readOnly: true so this test can fail if sanitizer regresses.
    const rawRunsStart = z.toJSONSchema(getCoreAction("runs.start").input, {
      io: "input",
      unrepresentable: "any",
    });
    const rawHits: NoiseHits = { readOnly: [], maxSafe: [], minSafe: [], dollarSchema: [] };
    scanSchemaNoise(rawRunsStart, "raw:runs.start", rawHits);
    assert.ok(
      rawHits.readOnly.length > 0,
      "Expected raw Zod schema for runs.start to emit readOnly:true from .readonly()",
    );
    assert.ok(
      rawHits.maxSafe.length > 0,
      "Expected raw Zod schema for runs.start to emit Number.MAX_SAFE_INTEGER",
    );

    const coreHits: NoiseHits = { readOnly: [], maxSafe: [], minSafe: [], dollarSchema: [] };
    for (const def of CORE_ACTIONS) {
      const inputSchema = actionInputJsonSchema(def, { stripDollarSchema: true });
      scanSchemaNoise(inputSchema, `input:${def.name}`, coreHits);

      // Default actionToJsonSchema must also sanitize readOnly and safe-int bounds
      const aliasHits: NoiseHits = { readOnly: [], maxSafe: [], minSafe: [], dollarSchema: [] };
      scanSchemaNoise(actionToJsonSchema(def), `alias:${def.name}`, aliasHits);
      assert.deepEqual(
        aliasHits.readOnly,
        [],
        `Unexpected readOnly in actionToJsonSchema(${def.name})`,
      );
      assert.deepEqual(
        aliasHits.maxSafe,
        [],
        `Unexpected MAX_SAFE_INTEGER in actionToJsonSchema(${def.name})`,
      );
      assert.deepEqual(
        aliasHits.minSafe,
        [],
        `Unexpected MIN_SAFE_INTEGER in actionToJsonSchema(${def.name})`,
      );

      // Output schemas must also strip safe-int boilerplate and optional $schema
      const outHits: NoiseHits = { readOnly: [], maxSafe: [], minSafe: [], dollarSchema: [] };
      scanSchemaNoise(
        actionOutputJsonSchema(def, { stripDollarSchema: true }),
        `output:${def.name}`,
        outHits,
      );
      assert.deepEqual(outHits.maxSafe, [], `Unexpected MAX_SAFE_INTEGER in output(${def.name})`);
      assert.deepEqual(outHits.minSafe, [], `Unexpected MIN_SAFE_INTEGER in output(${def.name})`);
      assert.deepEqual(outHits.dollarSchema, [], `Unexpected $schema in output(${def.name})`);
    }
    assert.deepEqual(coreHits.readOnly, []);
    assert.deepEqual(coreHits.maxSafe, []);
    assert.deepEqual(coreHits.minSafe, []);
    assert.deepEqual(coreHits.dollarSchema, []);

    const mcpTools = compileMcpTools(CORE_ACTIONS, ownerGrant, NOW);
    assert.equal(mcpTools.length, CORE_ACTIONS.length);
    const mcpHits: NoiseHits = { readOnly: [], maxSafe: [], minSafe: [], dollarSchema: [] };
    for (const tool of mcpTools) {
      scanSchemaNoise(tool.inputSchema, `mcp:${tool.name}`, mcpHits);
    }
    assert.deepEqual(mcpHits.readOnly, []);
    assert.deepEqual(mcpHits.maxSafe, []);
    assert.deepEqual(mcpHits.minSafe, []);
  });

  it("preserves explicit domain numeric bounds, literal defaults, and input properties literally named readOnly", () => {
    const custom = z.object({
      readOnly: z.boolean().describe("Caller flag literally named readOnly."),
      bounded: z.number().int().min(1).max(64).describe("Explicitly bounded integer."),
      unboundedInt: z.number().int().describe("Unbounded integer."),
      tags: z.array(z.string()).readonly().describe("Readonly array of tags."),
      meta: z
        .object({ readOnly: z.boolean() })
        .default({ readOnly: true })
        .describe("Default object containing a literal readOnly field."),
    });
    const raw = z.toJSONSchema(custom, { io: "input", unrepresentable: "any" }) as JsonSchema;
    const rawSnapshot = structuredClone(raw);
    const sanitized = sanitizeJsonSchema(raw, { stripDollarSchema: true });

    // Input object was not mutated
    assert.deepEqual(raw, rawSnapshot);
    assert.equal("$schema" in sanitized, false);

    const props = sanitized.properties as Record<string, Record<string, unknown>>;
    assert.ok(props.readOnly, 'Property literally named "readOnly" must be preserved');
    assert.equal(props.readOnly.type, "boolean");
    assert.equal(props.bounded?.minimum, 1);
    assert.equal(props.bounded?.maximum, 64);
    assert.equal("minimum" in (props.unboundedInt ?? {}), false);
    assert.equal("maximum" in (props.unboundedInt ?? {}), false);
    assert.equal("readOnly" in (props.tags ?? {}), false);
    assert.deepEqual(props.meta?.default, { readOnly: true });
  });

  it("extracts :pathParams and strips them cleanly from request body properties and required", () => {
    assert.deepEqual(extractPathParams("/v1/campaigns/:campaignId/runs"), ["campaignId"]);
    assert.deepEqual(extractPathParams("/v1/runs/:runId/attempts/:attemptId/artifacts/:name"), [
      "runId",
      "attemptId",
      "name",
    ]);
    assert.deepEqual(extractPathParams("/v1/runs"), []);

    // runs.start: only :campaignId was required; stripping it removes campaignId and drops empty required[]
    const runsStartBody = actionInputJsonSchema(getCoreAction("runs.start"), {
      omitPathParams: true,
      stripDollarSchema: true,
    });
    const rsProps = runsStartBody.properties as Record<string, unknown>;
    assert.equal("campaignId" in rsProps, false);
    assert.equal("resources" in rsProps, true);
    assert.equal(runsStartBody.required, undefined);

    // attempts.rejudge: strips :runId and :attemptId, keeps strictly ["reason"]
    const rejudgeBody = actionInputJsonSchema(getCoreAction("attempts.rejudge"), {
      omitPathParams: true,
      stripDollarSchema: true,
    });
    const rjProps = rejudgeBody.properties as Record<string, unknown>;
    assert.equal("runId" in rjProps, false);
    assert.equal("attemptId" in rjProps, false);
    assert.equal("reason" in rjProps, true);
    assert.deepEqual(rejudgeBody.required, ["reason"]);

    // attempts.artifact_get: all three fields are path params
    const artBody = actionInputJsonSchema(getCoreAction("attempts.artifact_get"), {
      omitPathParams: true,
    });
    assert.deepEqual(artBody.properties, {});
    assert.equal(artBody.required, undefined);

    // Default (omitPathParams: false) keeps path params for MCP/CLI consumers
    const rejudgeFull = actionInputJsonSchema(getCoreAction("attempts.rejudge"));
    assert.deepEqual(rejudgeFull.required, ["runId", "attemptId", "reason"]);
  });

  it("populates ActionDef.description on key Core actions and surfaces it through compileMcpTools", () => {
    const keyActions = [
      "campaigns.create",
      "runs.start",
      "runs.update_config",
      "runs.update_campaign",
      "tokens.create",
      "needs.resolve",
      "promotions.approve",
      "attempts.rejudge",
      "attempts.invalidate",
      "machines.enroll",
    ] as const;

    const toolsByName = new Map(
      compileMcpTools(CORE_ACTIONS, ownerGrant, NOW).map((t) => [t.name, t]),
    );
    for (const name of keyActions) {
      const def = getCoreAction(name);
      assert.equal(
        typeof def.description === "string" && def.description.trim().length > 20,
        true,
        `Expected rich ActionDef.description on ${name}`,
      );
      assert.notEqual(def.description, def.summary);
      const mcp = toolsByName.get(name.replaceAll(".", "_"));
      assert.ok(mcp, `Missing MCP tool for ${name}`);
      assert.equal(mcp.description, `${def.summary} ${def.description}`);
    }

    // Actions without ActionDef.description keep summary verbatim
    const minimal = defineAction({
      name: "demo.ping",
      summary: "Ping service.",
      capability: "runs:read",
      http: { method: "GET", path: "/v1/demo/ping" },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
    });
    const [minimalTool] = compileMcpTools([minimal], ownerGrant, NOW);
    assert.equal(minimalTool?.description, "Ping service.");
  });

  it("enforces 100% non-empty plain-English descriptions on all 90 CORE_ACTIONS inputs down to depth 3 (and shared plugin schemas)", () => {
    const missingDepth3: string[] = [];
    let totalChecked = 0;
    for (const def of CORE_ACTIONS) {
      const schema = actionInputJsonSchema(def, { stripDollarSchema: true });
      totalChecked += collectUndescribedProperties(schema, 1, 3, def.name, missingDepth3);
    }
    assert.ok(
      totalChecked >= 800,
      `Expected >= 800 depth-3 input properties, checked ${totalChecked}`,
    );
    assert.deepEqual(
      missingDepth3,
      [],
      `Undescribed CORE_ACTIONS input properties (depth <= 3):\n${missingDepth3.join("\n")}`,
    );

    // Top-level output properties across all 90 CORE_ACTIONS are also described
    const missingOutputDepth1: string[] = [];
    for (const def of CORE_ACTIONS) {
      const outSchema = actionOutputJsonSchema(def, { stripDollarSchema: true });
      collectUndescribedProperties(outSchema, 1, 1, def.name, missingOutputDepth1);
    }
    assert.deepEqual(missingOutputDepth1, []);

    // Shared Core schemas imported by bundled Control plugins (dashboards, nats) also pass depth-3 coverage
    const sharedMissing: string[] = [];
    for (const [label, schema] of [
      ["DashboardSaveInputSchema", DashboardSaveInputSchema],
      ["StreamOverridePatchSchema", StreamOverridePatchSchema],
    ] as const) {
      const json = sanitizeJsonSchema(
        z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema,
        { stripDollarSchema: true },
      );
      collectUndescribedProperties(json, 1, 3, label, sharedMissing);
    }
    assert.deepEqual(sharedMissing, []);
  });
});
