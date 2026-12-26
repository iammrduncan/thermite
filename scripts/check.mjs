#!/usr/bin/env node
// @ts-check
// Fast local check pipeline (< 60s): typecheck, lint, public check, design-system check,
// architectural boundary guardrails, API/MCP/CLI docs freshness, public registries freshness,
// ratchet-free docs structural checks, unit tests, and conditional UI/website builds (when
// touched, or always when --all is passed).
import { execFileSync, spawnSync } from "node:child_process";

const forceAll = process.argv.includes("--all");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

/** @param {string[]} pathspecs @returns {string[]} */
function changedPaths(pathspecs) {
  const out = execFileSync("git", ["status", "--porcelain", "--", ...pathspecs], {
    encoding: "utf8",
  });
  return out
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .map((entry) => {
      const arrow = entry.indexOf(" -> ");
      return arrow >= 0 ? entry.slice(arrow + 4) : entry;
    });
}

/** @returns {boolean} */
function uiTouched() {
  if (forceAll) return true;
  try {
    return changedPaths([
      "packages/ui",
      "packages/design-system",
      "packages",
      "plugins",
      "docs",
      "README.md",
      "SECURITY.md",
      "CONTRIBUTING.md",
      "agent-setup.txt",
    ]).some(
      (p) =>
        p.startsWith("packages/ui/") ||
        p.startsWith("packages/design-system/") ||
        /\/ui\/.*\.mjs$/.test(p) ||
        p === "docs/manifest.json" ||
        p.startsWith("docs/") ||
        p === "README.md" ||
        p === "SECURITY.md" ||
        p === "CONTRIBUTING.md" ||
        p === "agent-setup.txt" ||
        p.endsWith("/README.md"),
    );
  } catch {
    return true;
  }
}

/** @returns {boolean} */
function websiteTouched() {
  if (forceAll) return true;
  try {
    return changedPaths([
      "packages/website",
      "docs",
      "packages/core/src/api",
      "packages/core/src/docs-manifest.ts",
      "packages/core/src/plugin/plugin-breaks.json",
      "packages/control/src/door/portal.ts",
      "packages/cli/src/ergonomic.ts",
      "scripts/build-website.mjs",
      "scripts/check-website.mjs",
      "examples",
      "plugins",
      "packages/control/src/plugins",
      "releases.json",
      "setup.sh",
      "join.sh",
      "agent-setup.txt",
    ]).some(
      (p) =>
        p.startsWith("packages/website/") ||
        p.startsWith("docs/") ||
        p.startsWith("packages/core/src/api/") ||
        p === "packages/core/src/docs-manifest.ts" ||
        p === "packages/core/src/plugin/plugin-breaks.json" ||
        p === "packages/control/src/door/portal.ts" ||
        p === "packages/cli/src/ergonomic.ts" ||
        p === "scripts/build-website.mjs" ||
        p === "scripts/check-website.mjs" ||
        p.startsWith("examples/") ||
        p === "plugins/registry.json" ||
        /^plugins\/[^/]+\/(plugin\.json|README\.md)$/.test(p) ||
        /^packages\/control\/src\/plugins\/[^/]+\/(plugin\.json|README\.md)$/.test(p) ||
        p === "plugins/README.md" ||
        p === "plugins/commercial.json" ||
        p === "releases.json" ||
        p === "setup.sh" ||
        p === "join.sh" ||
        p === "agent-setup.txt",
    );
  } catch {
    return true;
  }
}

/** @type {Array<{ name: string; cmd?: string; args: string[] }>} */
const steps = [
  { name: "typecheck", args: ["run", "typecheck"] },
  { name: "lint", args: ["run", "lint"] },
  { name: "check:public", args: ["run", "check:public"] },
  { name: "check:design", args: ["run", "check:design"] },
  { name: "check:boundaries", args: ["run", "check:boundaries"] },
  { name: "docs:check", args: ["run", "docs:generate", "--", "--check"] },
  { name: "registries:check", args: ["run", "registries:generate", "--", "--check"] },
  { name: "check:docs", args: ["run", "check:docs"] },
  { name: "test", args: ["test"] },
];

const runUiBuild = uiTouched();
if (runUiBuild) {
  steps.push({ name: "build:ui", args: ["run", "build:ui"] });
  steps.push({
    name: "check:plugin-css",
    cmd: process.execPath,
    args: ["scripts/checks/plugin-ui-css.mjs"],
  });
}

const runWebsiteBuild = websiteTouched();
if (runWebsiteBuild) {
  steps.push({ name: "build:website", args: ["run", "build:website"] });
}

const totalStart = performance.now();
/** @type {Array<{ name: string; seconds: string }>} */
const timings = [];

for (const step of steps) {
  console.log(`\n==> ${step.name}`);
  const start = performance.now();
  const res = spawnSync(step.cmd ?? npmCmd, step.args, { stdio: "inherit" });
  const seconds = ((performance.now() - start) / 1000).toFixed(2);
  if (res.status !== 0) {
    console.error(`\ncheck: ${step.name} failed after ${seconds}s`);
    process.exit(res.status ?? 1);
  }
  timings.push({ name: step.name, seconds });
}

if (!runUiBuild) {
  console.log(
    "\n==> build:ui (skipped: no changes in packages/ui or packages/design-system; pass --all to run)",
  );
}
if (!runWebsiteBuild) {
  console.log(
    "\n==> build:website (skipped: no changes in docs/website/API/registries/installers; pass --all to run)",
  );
}

const total = ((performance.now() - totalStart) / 1000).toFixed(2);
const breakdown = timings.map((t) => `${t.name}=${t.seconds}s`).join(", ");
console.log(`\ncheck: ok in ${total}s (${breakdown})`);
