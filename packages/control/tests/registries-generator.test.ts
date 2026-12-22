import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { PluginManifestSchema } from "@thermite/core/plugin";
import {
  DEFAULT_SYSTEM_REGISTRIES,
  PluginsRegistryV1Schema,
  ReleasesRegistryV1Schema,
  TemplatesRegistryV1Schema,
} from "@thermite/core/registries";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts/generate-registries.mjs");

function runGeneratorCli(args: readonly string[]): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", SCRIPT_PATH, ...args],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function copyFixtureRepo(): string {
  const tempRoot = mkdtempSync(join(tmpdir(), "thermite-registries-test-"));
  const copyFile = (rel: string) => {
    const dest = join(tempRoot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, rel), dest);
  };
  const copyDir = (rel: string) => {
    const dest = join(tempRoot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, rel), dest, { recursive: true });
  };

  copyFile("package.json");
  copyFile("packages/core/src/plugin/plugin-breaks.json");
  copyFile("packages/control/src/plugins/dashboards/plugin.json");
  copyFile("packages/control/src/plugins/git-sync/plugin.json");
  copyFile("packages/control/src/plugins/nats/plugin.json");
  copyFile("packages/control/src/plugins/notebooks/plugin.json");
  copyFile("packages/control/src/plugins/thermy/plugin.json");
  copyFile("packages/control/src/plugins/web/plugin.json");
  copyDir("examples");
  copyFile("plugins/commercial.json");
  copyFile("plugins/registry.json");
  for (const entry of readdirSync(join(REPO_ROOT, "plugins"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    copyFile(`plugins/${entry.name}/plugin.json`);
    const pkgPath = join(REPO_ROOT, "plugins", entry.name, "package.json");
    if (existsSync(pkgPath)) {
      copyFile(`plugins/${entry.name}/package.json`);
    }
  }
  copyFile("docs/_site/public/_headers");
  copyDir("docs/_site/public/examples");
  copyDir("docs/_site/public/plugins");
  copyFile("docs/_site/public/releases.json");
  return tempRoot;
}

describe("Public system registries generator & CI anti-break gate", () => {
  it("passes --check on the live repository with zero drift across all 3 registries", () => {
    const res = runGeneratorCli(["--check"]);
    assert.equal(
      res.status,
      0,
      `Expected --check to pass.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
    assert.match(res.stdout, /generate-registries: up to date/);
    assert.match(res.stdout, /7 templates/);
    assert.match(res.stdout, /26 plugins \[6 bundled\]/);
  });

  it("maps every DEFAULT_SYSTEM_REGISTRIES URL to an existing docs/_site/public file and matches repo fallbacks byte-for-byte", () => {
    for (const [key, url] of Object.entries(DEFAULT_SYSTEM_REGISTRIES)) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://usethermite.com", `Unexpected origin for ${key}`);
      const sitePath = join(REPO_ROOT, "docs/_site/public", parsed.pathname.slice(1));
      assert.equal(existsSync(sitePath), true, `Missing site file for ${key}: ${sitePath}`);
    }

    const repoExamplesBytes = readFileSync(join(REPO_ROOT, "examples/registry.json"));
    const siteExamplesBytes = readFileSync(
      join(REPO_ROOT, "docs/_site/public/examples/registry.json"),
    );
    assert.equal(
      repoExamplesBytes.equals(siteExamplesBytes),
      true,
      "examples/registry.json must match docs/_site/public/examples/registry.json byte-for-byte",
    );

    const repoPluginsBytes = readFileSync(join(REPO_ROOT, "plugins/registry.json"));
    const sitePluginsBytes = readFileSync(
      join(REPO_ROOT, "docs/_site/public/plugins/registry.json"),
    );
    assert.equal(
      repoPluginsBytes.equals(sitePluginsBytes),
      true,
      "plugins/registry.json must match docs/_site/public/plugins/registry.json byte-for-byte",
    );
  });

  it("validates all 7 canonical starter templates, synced YAML sha256, strict parseCampaignYaml, and zero static Git-mode tags", () => {
    const templatesReg = TemplatesRegistryV1Schema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "examples/registry.json"), "utf8")),
    );
    assert.equal(templatesReg.schemaVersion, 1);
    assert.equal(templatesReg.templates.length, 7);
    const expectedIds = [
      "cuda-fp8-gemm",
      "kv-cache-survey",
      "llvm-pass-goal",
      "matmul-cpu",
      "rag-eval-synthesis",
      "rust-json-parser",
      "triton-flash-attn",
    ];
    assert.deepEqual(
      templatesReg.templates.map((t) => t.id),
      expectedIds,
    );
    const matmul = templatesReg.templates.find((t) => t.id === "matmul-cpu");
    assert.ok(matmul, "Expected matmul-cpu starter template in examples/registry.json");
    assert.equal(matmul.mode, "hill_climb");
    assert.deepEqual(matmul.categories, ["cpu-systems"]);
    assert.deepEqual(matmul.tags, ["cpu", "c", "simd"]);
    assert.equal(
      matmul.yamlUrl,
      "https://usethermite.com/examples/cpu-systems/matmul-cpu/thermite.yaml",
    );

    for (const tpl of templatesReg.templates) {
      const cat = tpl.categories[0];
      assert.ok(cat, `Expected at least one category for template "${tpl.id}"`);
      const relYaml = `examples/${cat}/${tpl.id}/thermite.yaml`;
      const srcYamlBytes = readFileSync(join(REPO_ROOT, relYaml));
      const siteYamlBytes = readFileSync(join(REPO_ROOT, "docs/_site/public", relYaml));
      assert.equal(
        srcYamlBytes.equals(siteYamlBytes),
        true,
        `Site YAML mirror must match source bytes for ${tpl.id}`,
      );
      const expectedSha = createHash("sha256").update(srcYamlBytes).digest("hex");
      assert.equal(tpl.sha256, expectedSha, `SHA-256 mismatch for ${tpl.id}`);
      const parsedYaml = parseCampaignYaml(srcYamlBytes.toString("utf8"), { strict: true });
      assert.equal(parsedYaml.valid, true, `${tpl.id}: ${parsedYaml.errors.join("; ")}`);
      assert.equal(parsedYaml.mode, tpl.mode, `Mode mismatch for ${tpl.id}`);
      assert.deepEqual(parsedYaml.errors, []);
    }

    const forbiddenTags = new Set([
      "remote_push",
      "internal_mirror",
      "internal_managed",
      "requires-fork",
      "read-only-mirror",
    ]);
    for (const tpl of templatesReg.templates) {
      for (const tag of tpl.tags) {
        assert.equal(
          forbiddenTags.has(tag.toLowerCase()),
          false,
          `Static Git-mode tag "${tag}" must not appear on template "${tpl.id}"`,
        );
      }
    }
  });

  it("includes all 26 plugins (14 external OSS + 6 bundled + 6 commercial Pro/Enterprise placeholders) preserving live minThermite and sorted by name", () => {
    const pluginsReg = PluginsRegistryV1Schema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "plugins/registry.json"), "utf8")),
    );
    assert.equal(pluginsReg.schemaVersion, 1);
    assert.equal(pluginsReg.plugins.length, 26);

    const bundled = pluginsReg.plugins.filter((p) => p.bundled);
    const commercial = pluginsReg.plugins.filter(
      (p) => p.tier === "pro" || p.tier === "enterprise",
    );
    const externalOss = pluginsReg.plugins.filter(
      (p) => !p.bundled && p.tier !== "pro" && p.tier !== "enterprise",
    );
    assert.equal(externalOss.length, 14);
    assert.equal(commercial.length, 6);
    assert.deepEqual(
      commercial.filter((p) => p.tier === "pro").map((p) => p.name),
      ["auth-users", "dashboards-pro", "distill-sft"],
    );
    assert.deepEqual(
      commercial.filter((p) => p.tier === "enterprise").map((p) => p.name),
      ["audit-siem", "auth-sso", "compute-k8s"],
    );
    for (const c of commercial) {
      assert.equal(c.installable, false);
      assert.equal(c.bundled, false);
      assert.equal(c.defaultEnabled, false);
      assert.equal(c.repoPath, undefined);
    }
    assert.deepEqual(
      bundled.map((p) => p.name),
      ["dashboards", "git-sync", "nats", "notebooks", "thermy", "web"],
    );

    const sortedNames = [...pluginsReg.plugins.map((p) => p.name)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    assert.deepEqual(
      pluginsReg.plugins.map((p) => p.name),
      sortedNames,
    );

    for (const entry of [...externalOss, ...bundled]) {
      assert.ok(entry.repoPath, `Expected repoPath for OSS plugin ${entry.name}`);
      const manifestPath = join(REPO_ROOT, entry.repoPath, "plugin.json");
      assert.equal(existsSync(manifestPath), true, `Missing manifest at ${manifestPath}`);
      const manifest = PluginManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
      assert.equal(
        entry.minThermite,
        manifest.extensions["com.usethermite"].minThermite,
        `Expected live minThermite preserved for ${entry.name}`,
      );
    }

    const mlModels = pluginsReg.plugins.find((p) => p.name === "machinelearning-models");
    assert.ok(mlModels);
    assert.equal(mlModels.defaultEnabled, false);
    assert.equal(mlModels.bundled, false);
    assert.deepEqual(mlModels.uiSlots, [
      "nav.item",
      "runtime.artifacts",
      "compute.machine.summary",
      "compute.machine.detail",
      "setup.section",
    ]);

    const nats = pluginsReg.plugins.find((p) => p.name === "nats");
    assert.ok(nats);
    assert.equal(nats.bundled, true);
    assert.equal(nats.defaultEnabled, true);
    assert.deepEqual(nats.uiSlots, ["setup.section"]);

    const dashboards = pluginsReg.plugins.find((p) => p.name === "dashboards");
    assert.ok(dashboards);
    assert.equal(dashboards.bundled, true);
    assert.equal(dashboards.core, true);
    assert.equal(dashboards.defaultEnabled, true);
    assert.deepEqual(dashboards.uiSlots, ["nav.item"]);

    const themeCobalt = pluginsReg.plugins.find((p) => p.name === "theme-cobalt");
    assert.ok(themeCobalt);
    assert.equal(themeCobalt.bundled, false);
    assert.equal(themeCobalt.defaultEnabled, false);
    assert.equal(themeCobalt.category, "theme");
    assert.equal(themeCobalt.repoPath, "plugins/theme-cobalt");

    const notebooks = pluginsReg.plugins.find((p) => p.name === "notebooks");
    assert.ok(notebooks);
    assert.equal(notebooks.bundled, true);
    assert.equal(notebooks.core, true);
    assert.equal(notebooks.defaultEnabled, true);
    assert.deepEqual(notebooks.uiSlots, [
      "nav.item",
      "compute.machine.detail",
      "run.header.action",
    ]);
  });

  it("validates releases.json against root package.json and checks Cloudflare Pages _headers for all 3 paths", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    const releasesReg = ReleasesRegistryV1Schema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "docs/_site/public/releases.json"), "utf8")),
    );
    assert.equal(releasesReg.schemaVersion, 1);
    assert.equal(releasesReg.latest, rootPkg.version);
    assert.equal(releasesReg.channels.stable, null);
    assert.equal(releasesReg.channels.prerelease, rootPkg.version);
    assert.equal(releasesReg.releases.length, 1);
    assert.equal(releasesReg.releases[0]?.tag, `v${rootPkg.version}`);
    assert.equal(releasesReg.releases[0]?.minRunnerVersion, rootPkg.version);

    const headersText = readFileSync(join(REPO_ROOT, "docs/_site/public/_headers"), "utf8");
    // Preserves existing Cloudflare Pages rules
    assert.match(headersText, /^\/\*\s*$/m);
    assert.match(headersText, /^\/_astro\/\*\s*$/m);
    assert.match(headersText, /^https:\/\/:project\.pages\.dev\/\*\s*$/m);

    for (const pathname of [
      "/examples/registry.json",
      "/plugins/registry.json",
      "/releases.json",
    ]) {
      const idx = headersText.indexOf(`\n${pathname}\n`);
      assert.ok(idx >= 0, `Missing _headers rule for ${pathname}`);
      const block = headersText.slice(idx, headersText.indexOf("\n\n", idx + 1) >>> 0);
      assert.match(block, /Content-Type:\s*application\/json;\s*charset=utf-8/);
      assert.match(block, /Cache-Control:\s*public,\s*max-age=300,\s*stale-while-revalidate=3600/);
      assert.match(block, /Access-Control-Allow-Origin:\s*\*/);
    }
  });
});

describe("Public system registries generator failure & determinism guards (isolated temp repo)", () => {
  it("preserves timestamps deterministically across repeated generate runs without drift", () => {
    const tempRoot = copyFixtureRepo();
    try {
      const beforeExamples = readFileSync(join(tempRoot, "examples/registry.json"), "utf8");
      const beforePlugins = readFileSync(join(tempRoot, "plugins/registry.json"), "utf8");
      const beforeReleases = readFileSync(
        join(tempRoot, "docs/_site/public/releases.json"),
        "utf8",
      );

      const genRes = runGeneratorCli(["--root", tempRoot]);
      assert.equal(genRes.status, 0, genRes.stderr);

      assert.equal(readFileSync(join(tempRoot, "examples/registry.json"), "utf8"), beforeExamples);
      assert.equal(readFileSync(join(tempRoot, "plugins/registry.json"), "utf8"), beforePlugins);
      assert.equal(
        readFileSync(join(tempRoot, "docs/_site/public/releases.json"), "utf8"),
        beforeReleases,
      );

      const checkRes = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.equal(checkRes.status, 0, checkRes.stderr);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails --check on drifted JSON, corrupted JSON, missing public file, YAML drift, and missing _headers rule", () => {
    // 1. Drifted JSON
    let tempRoot = copyFixtureRepo();
    try {
      const siteExamplesPath = join(tempRoot, "docs/_site/public/examples/registry.json");
      const mutated = JSON.parse(readFileSync(siteExamplesPath, "utf8")) as {
        templates: Array<{ summary: string }>;
      };
      const firstTemplate = mutated.templates[0];
      assert.ok(firstTemplate);
      firstTemplate.summary = "Drifted summary out of sync with metadata.json";
      writeFileSync(siteExamplesPath, `${JSON.stringify(mutated, null, 2)}\n`, "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(
        res.stderr,
        /Registry drift detected in docs\/_site\/public\/examples\/registry\.json/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 2. Corrupted JSON
    tempRoot = copyFixtureRepo();
    try {
      writeFileSync(join(tempRoot, "plugins/registry.json"), "{not-valid-json", "utf8");
      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Corrupted JSON in plugins\/registry\.json/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 3. Missing public registry file
    tempRoot = copyFixtureRepo();
    try {
      unlinkSync(join(tempRoot, "docs/_site/public/releases.json"));
      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(
        res.stderr,
        /Missing public registry file for DEFAULT_SYSTEM_REGISTRIES\.updates/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 4. Synced YAML drift and orphaned site YAML
    tempRoot = copyFixtureRepo();
    try {
      writeFileSync(
        join(tempRoot, "docs/_site/public/examples/cpu-systems/matmul-cpu/thermite.yaml"),
        "name: drifted\nmode: hill_climb\nrun: echo 1\n",
        "utf8",
      );
      const orphanDir = join(tempRoot, "docs/_site/public/examples/stale/orphan");
      mkdirSync(orphanDir, { recursive: true });
      writeFileSync(join(orphanDir, "thermite.yaml"), "name: orphan\n", "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Synced template YAML drift/);
      assert.match(res.stderr, /Orphaned template YAML on site/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 5. Missing Cloudflare Pages _headers rule
    tempRoot = copyFixtureRepo();
    try {
      const headersPath = join(tempRoot, "docs/_site/public/_headers");
      const stripped = readFileSync(headersPath, "utf8").replace(/\/releases\.json[\s\S]*$/, "");
      writeFileSync(headersPath, stripped, "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /missing an explicit rule block for "\/releases\.json"/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects static Git-mode tags and invalid campaign YAML during generation", () => {
    // 1. Static Git-mode tag rejected (Decision #7)
    let tempRoot = copyFixtureRepo();
    try {
      const metaPath = join(tempRoot, "examples/cpu-systems/matmul-cpu/metadata.json");
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { tags: string[] };
      meta.tags.push("requires-fork");
      writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /forbidden static Git-mode tag "requires-fork"/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 2. Strict parseCampaignYaml rejection (goal mode missing goals)
    tempRoot = copyFixtureRepo();
    try {
      const yamlPath = join(tempRoot, "examples/cpu-systems/matmul-cpu/thermite.yaml");
      writeFileSync(yamlPath, "name: broken-goal\nmode: goal\n", "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Invalid campaign YAML/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("promotes stable channel cleanly when root package.json moves from prerelease to 1.0.0", () => {
    const tempRoot = copyFixtureRepo();
    try {
      const pkgPath = join(tempRoot, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
      pkg.version = "1.0.0";
      writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

      const genRes = runGeneratorCli(["--root", tempRoot]);
      assert.equal(genRes.status, 0, genRes.stderr);

      const releasesReg = ReleasesRegistryV1Schema.parse(
        JSON.parse(readFileSync(join(tempRoot, "docs/_site/public/releases.json"), "utf8")),
      );
      assert.equal(releasesReg.latest, "1.0.0");
      assert.deepEqual(releasesReg.channels, { stable: "1.0.0", prerelease: null });
      assert.equal(releasesReg.releases[0]?.tag, "v1.0.0");
      assert.equal(releasesReg.releases[0]?.image, "ghcr.io/iammrduncan/thermite:v1.0.0");

      const checkRes = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.equal(checkRes.status, 0, checkRes.stderr);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
