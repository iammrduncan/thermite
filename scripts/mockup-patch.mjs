#!/usr/bin/env node
/**
 * Author & verify commit-pinned real-app mockup patches without dirtying `v1`.
 *
 * Commands:
 *   node scripts/mockup-patch.mjs work <slug> [--base <rev>]
 *       Materialize a scratch editable workdir at `.internal/mockup-work/<slug>/`
 *       pinned to `baseCommit` (default HEAD) with existing `ui.patch` applied.
 *   node scripts/mockup-patch.mjs capture <slug>
 *       Diff real UI/DS edits from `.internal/mockup-work/<slug>/` into
 *       `docs/plan/v1/mockups/<slug>/ui.patch` and validate `git apply --check`.
 *   node scripts/mockup-patch.mjs check
 *       Verify every active and archived phase in `docs/plan/v1/mockups/` has a
 *       valid `mockup.json`, valid `baseCommit`, and cleanly applicable `ui.patch`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverMockupPhases,
  MOCKUPS_DIR_REL,
  resolveCommitSha,
  validatePhasePatch,
  WORK_ROOT_REL,
} from "./mockup-lib.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const PATCH_PATHS = [
  "packages/ui/src/App.tsx",
  "packages/ui/src/app",
  "packages/ui/src/brand",
  "packages/ui/src/index.css",
  "packages/design-system/src",
];

function runGit(cwd, args, opts = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function cmdWork(slug, baseRev) {
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    console.error("Usage: node scripts/mockup-patch.mjs work <kebab-slug> [--base <rev>]");
    process.exit(1);
  }
  const phaseDir = resolve(REPO_ROOT, MOCKUPS_DIR_REL, slug);
  const manifestPath = join(phaseDir, "mockup.json");
  const patchPath = join(phaseDir, "ui.patch");
  const existingManifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : null;
  const baseSha = resolveCommitSha(REPO_ROOT, baseRev || existingManifest?.baseCommit || "HEAD");
  const workDir = resolve(REPO_ROOT, WORK_ROOT_REL, slug);

  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });

  const archiveBuf = execFileSync(
    "git",
    [
      "archive",
      "--format=tar",
      baseSha,
      "package.json",
      "tsconfig.json",
      "tsconfig.base.json",
      "packages/core",
      "packages/design-system",
      "packages/ui",
    ],
    { cwd: REPO_ROOT, maxBuffer: 128 * 1024 * 1024 },
  );
  const tarRes = spawnSync("tar", ["-x", "-C", workDir], { input: archiveBuf, encoding: "utf8" });
  if (tarRes.status !== 0) {
    throw new Error(`tar extract failed: ${tarRes.stderr || tarRes.stdout}`);
  }

  runGit(workDir, ["init", "-q"]);
  runGit(workDir, ["config", "user.email", "mockup@thermite.local"]);
  runGit(workDir, ["config", "user.name", "Thermite Mockup"]);
  runGit(workDir, ["add", "-A"]);
  runGit(workDir, ["commit", "-q", "-m", `base ${baseSha}`]);
  writeFileSync(join(workDir, ".base-commit"), `${baseSha}\n`, "utf8");

  if (existsSync(patchPath)) {
    const content = readFileSync(patchPath, "utf8");
    if (content.trim()) {
      runGit(workDir, ["apply", patchPath]);
    }
  }

  console.log(`mockup-patch: ready at ${workDir}`);
  console.log(`  baseCommit: ${baseSha}`);
  console.log(`  Edit real files inside ${workDir}, then run:`);
  console.log(`  node scripts/mockup-patch.mjs capture ${slug}`);
}

function cmdCapture(slug) {
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    console.error("Usage: node scripts/mockup-patch.mjs capture <kebab-slug>");
    process.exit(1);
  }
  const workDir = resolve(REPO_ROOT, WORK_ROOT_REL, slug);
  const baseFile = join(workDir, ".base-commit");
  if (!existsSync(workDir) || !existsSync(baseFile)) {
    console.error(`No mockup workdir found at ${workDir}. Run "work ${slug}" first.`);
    process.exit(1);
  }
  const baseSha = readFileSync(baseFile, "utf8").trim();

  // Stage new files under allowed UI/DS paths so `git diff --cached` captures added files too.
  const existingPatchPaths = PATCH_PATHS.filter((p) => existsSync(join(workDir, p)));
  runGit(workDir, ["add", "-N", "--", ...existingPatchPaths]);
  const diff = runGit(workDir, ["diff", "--binary", "--", ...existingPatchPaths]);

  const phaseDir = resolve(REPO_ROOT, MOCKUPS_DIR_REL, slug);
  mkdirSync(phaseDir, { recursive: true });
  const patchPath = join(phaseDir, "ui.patch");
  writeFileSync(patchPath, diff, "utf8");

  const manifestPath = join(phaseDir, "mockup.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.baseCommit !== baseSha) {
      manifest.baseCommit = baseSha;
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    }
  } else {
    const starter = {
      id: slug,
      title: slug,
      summary: `Real-app patch mockup for ${slug}.`,
      phaseDoc: `docs/plan/v1/phases/${slug}.md`,
      baseCommit: baseSha,
      defaultScenario: "active-lab",
      tabs: [{ id: "main", label: "1. Main", hash: "#/" }],
      toggles: [],
      notes: [
        {
          tabId: "main",
          title: slug,
          surface: "packages/ui/src/App.tsx",
          slots: [],
          whatChanges: "Describe what this phase changes on this real screen.",
          why: "Describe why this belongs in this slot.",
          checks: ["Verify at 1440px and 390px in Light and Dark modes."],
        },
      ],
    };
    writeFileSync(manifestPath, `${JSON.stringify(starter, null, 2)}\n`, "utf8");
  }

  const stat = diff
    .split("\n")
    .filter((l) => l.startsWith("diff --git "))
    .map((l) => l.replace(/^diff --git a\/(\S+).*/, "$1"));
  console.log(
    `mockup-patch: wrote ${patchPath} (${(Buffer.byteLength(diff) / 1024).toFixed(1)} KiB, ${stat.length} file(s), base=${baseSha.slice(0, 8)})`,
  );
  for (const f of stat) console.log(`  - ${f}`);
}

function cmdCheck() {
  const discovered = discoverMockupPhases(REPO_ROOT);
  const errors = [];
  for (const phase of discovered.all) {
    errors.push(...validatePhasePatch(REPO_ROOT, phase));
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`mockup-patch check: ${e}`);
    process.exit(1);
  }
  console.log(
    `mockup-patch check: ok (${discovered.active.length} active, ${discovered.archived.length} archived)`,
  );
}

const [cmd, arg1, flag, flagVal] = process.argv.slice(2);
if (cmd === "work") {
  cmdWork(arg1, flag === "--base" ? flagVal : undefined);
} else if (cmd === "capture") {
  cmdCapture(arg1);
} else if (cmd === "check") {
  cmdCheck();
} else {
  console.error("Usage: node scripts/mockup-patch.mjs <work|capture|check> [slug] [--base <rev>]");
  process.exit(1);
}
