#!/usr/bin/env node
/**
 * Exports a single-file, 100% offline real-app mockup HTML bundle from either
 * a commit-pinned phase (`--phase <slug>`) or baseline live `v1`.
 *
 * Usage:
 *   npm run ui:mockup:export -- [--phase <slug>] [output-path.html]
 */
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPhaseBundle, discoverMockupPhases } from "./mockup-lib.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const args = process.argv.slice(2);
let phaseArg = null;
let outArg = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--phase" && args[i + 1]) {
    phaseArg = args[i + 1];
    i += 1;
  } else if (!args[i].startsWith("--") && !outArg) {
    outArg = args[i];
  }
}

const discovered = discoverMockupPhases(REPO_ROOT);
const targetId = phaseArg || discovered.defaultPhaseId || "baseline";
const phase = targetId === "baseline" ? null : discovered.all.find((p) => p.id === targetId);
if (targetId !== "baseline" && !phase) {
  console.error(
    `export-mockup: unknown phase "${targetId}" (available: ${["baseline", ...discovered.all.map((p) => p.id)].join(", ")})`,
  );
  process.exit(1);
}

const outPath = resolve(REPO_ROOT, outArg || `.internal/mockups/${targetId}.html`);
const built = await buildPhaseBundle(REPO_ROOT, phase, {
  base: "./",
  singleFile: true,
  force: true,
});

mkdirSync(dirname(outPath), { recursive: true });
copyFileSync(join(built.distDir, "mockup.html"), outPath);
const kib = (statSync(outPath).size / 1024).toFixed(1);
console.log(
  `export-mockup: wrote real-app offline mockup (${targetId}) to ${outPath} (${kib} KiB)`,
);
