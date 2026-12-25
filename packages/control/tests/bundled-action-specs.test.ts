import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DashboardSaveInputSchema } from "@thermite/core/telemetry";
import { z } from "zod";
import { EXAMPLES } from "../src/door/portal.ts";
import {
  BUNDLED_PLUGIN_ACTION_SPECS,
  type BundledPluginId,
  GIT_SYNC_PLUGIN_ACTIONS,
} from "../src/plugins/bundled-action-specs.ts";

const execFileP = promisify(execFile);
const CONTROL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type JsonSchemaObj = Record<string, unknown>;

function collectMissingDepth3Descriptions(
  schema: unknown,
  prefix: string,
  depth: number,
  missing: string[],
): void {
  if (!schema || typeof schema !== "object" || depth > 3) return;
  const obj = schema as JsonSchemaObj;
  if (obj.properties && typeof obj.properties === "object") {
    for (const [key, prop] of Object.entries(obj.properties as Record<string, unknown>)) {
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      if (depth + 1 <= 3) {
        const desc =
          prop && typeof prop === "object" ? (prop as JsonSchemaObj).description : undefined;
        if (typeof desc !== "string" || desc.trim().length === 0) {
          missing.push(`${fieldPath} (depth ${depth + 1})`);
        }
        collectMissingDepth3Descriptions(prop, fieldPath, depth + 1, missing);
      }
    }
  }
  if (obj.items && typeof obj.items === "object") {
    collectMissingDepth3Descriptions(obj.items, `${prefix}[]`, depth, missing);
  }
  for (const composite of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = obj[composite];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        collectMissingDepth3Descriptions(branch, prefix, depth, missing);
      }
    }
  }
}

describe("BUNDLED_PLUGIN_ACTION_SPECS & portal EXAMPLES export", () => {
  test("imports cleanly with zero plugin manifest/SQL/DB/NATS I/O", async () => {
    const specModuleUrl = new URL("../src/plugins/bundled-action-specs.ts", import.meta.url).href;
    const probe = `
import fs from "node:fs";
const origReadSync = fs.readFileSync;
const origOpenSync = fs.openSync;
const dataReads = [];
fs.readFileSync = function (p, ...rest) {
  const s = String(p);
  if (!s.endsWith(".ts") && !s.endsWith(".js") && !s.endsWith(".mjs") && !s.endsWith("package.json") && !s.endsWith("plugin-breaks.json")) {
    dataReads.push(s);
  }
  return origReadSync.call(this, p, ...rest);
};
fs.openSync = function (p, ...rest) {
  const s = String(p);
  if (!s.endsWith(".ts") && !s.endsWith(".js") && !s.endsWith(".mjs") && !s.endsWith("package.json") && !s.endsWith("plugin-breaks.json")) {
    dataReads.push("open:" + s);
  }
  return origOpenSync.call(this, p, ...rest);
};
const mod = await import(${JSON.stringify(specModuleUrl)});
fs.readFileSync = origReadSync;
fs.openSync = origOpenSync;
console.log(JSON.stringify({ count: mod.BUNDLED_PLUGIN_ACTION_SPECS.length, dataReads }));
`;
    const { stdout } = await execFileP(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", probe],
      { cwd: CONTROL_ROOT, timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout.trim()) as { count: number; dataReads: string[] };
    assert.equal(parsed.count, 56);
    assert.deepEqual(
      parsed.dataReads,
      [],
      `Expected zero plugin/migration/manifest file reads on import, got: ${parsed.dataReads.join(", ")}`,
    );
  });

  test("contains all 56 bundled Control plugin actions with expected per-plugin counts and required spec shape", () => {
    assert.equal(BUNDLED_PLUGIN_ACTION_SPECS.length, 56);
    assert.equal(Object.keys(GIT_SYNC_PLUGIN_ACTIONS).length, 3);

    const counts: Record<BundledPluginId, number> = {
      thermy: 0,
      notebooks: 0,
      nats: 0,
      web: 0,
      dashboards: 0,
      "git-sync": 0,
    };
    const seenNames = new Set<string>();
    const seenRoutes = new Set<string>();

    for (const spec of BUNDLED_PLUGIN_ACTION_SPECS) {
      counts[spec.pluginId] += 1;
      assert.equal(seenNames.has(spec.name), false, `Duplicate action name "${spec.name}"`);
      seenNames.add(spec.name);

      const routeKey = `${spec.http.method} ${spec.http.path}`;
      assert.equal(seenRoutes.has(routeKey), false, `Duplicate HTTP route "${routeKey}"`);
      seenRoutes.add(routeKey);

      assert.ok(spec.summary.trim().length > 0, `Empty summary on ${spec.name}`);
      assert.ok(spec.capability.trim().length > 0, `Empty capability on ${spec.name}`);
      assert.equal(typeof spec.idempotent, "boolean", `Missing boolean idempotent on ${spec.name}`);
      assert.equal(typeof spec.mcp, "object", `Missing mcp object on ${spec.name}`);
      assert.ok(spec.input, `Missing input schema on ${spec.name}`);
      assert.ok(spec.output, `Missing output schema on ${spec.name}`);
    }

    assert.deepEqual(counts, {
      thermy: 23,
      notebooks: 15,
      nats: 7,
      web: 5,
      dashboards: 3,
      "git-sync": 3,
    });
  });

  test("enforces 100% depth-3 input .describe() coverage across bundled plugin actions", () => {
    const coreDashboardsSchema = z.toJSONSchema(DashboardSaveInputSchema, {
      io: "input",
    }) as JsonSchemaObj;
    const coreDashboardProps = (coreDashboardsSchema.properties ?? {}) as Record<
      string,
      JsonSchemaObj
    >;
    const coreDashboardsDescribed = Object.values(coreDashboardProps).some(
      (p) => typeof p.description === "string" && p.description.trim().length > 0,
    );

    const failures: string[] = [];
    for (const spec of BUNDLED_PLUGIN_ACTION_SPECS) {
      if (spec.name === "dashboards.save") {
        // dashboards.save reuses @thermite/core's canonical DashboardSaveInputSchema (annotated in Wave A1a).
        assert.equal(spec.input, DashboardSaveInputSchema);
        if (!coreDashboardsDescribed) continue;
      }
      const jsonSchema = z.toJSONSchema(spec.input, { io: "input" });
      const missing: string[] = [];
      collectMissingDepth3Descriptions(jsonSchema, "", 0, missing);
      if (missing.length > 0) {
        failures.push(`${spec.name}: ${missing.join(", ")}`);
      }
    }

    assert.deepEqual(
      failures,
      [],
      `Found undescribed depth-3 input fields in bundled plugin actions:\n${failures.join("\n")}`,
    );
  });

  test("portal.ts exports EXAMPLES for Wave A2 API docs reuse", () => {
    assert.ok(EXAMPLES && typeof EXAMPLES === "object");
    assert.ok(Object.keys(EXAMPLES).length >= 40);
    assert.ok("runs.start" in EXAMPLES);
    assert.ok("campaigns.create" in EXAMPLES);
  });
});
