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
import { THERMITE_VERSION } from "@thermite/core";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { PluginManifestSchema } from "@thermite/core/plugin";
import {
  compareSemver,
  DEFAULT_SYSTEM_REGISTRIES,
  PluginsRegistryV1Schema,
  ReleasesRegistryV1Schema,
  TemplatesRegistryV1Schema,
} from "@thermite/core/registries";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts/generate-registries.mjs");
const HEADERS_REL = "packages/website/public/_headers";
const VALID_TARBALL_SHA256 = "a".repeat(64);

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
  copyFile("releases.json");
  copyFile("packages/core/src/index.ts");
  copyFile("packages/core/src/plugin/plugin-breaks.json");
  for (const entry of readdirSync(join(REPO_ROOT, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgPath = join(REPO_ROOT, "packages", entry.name, "package.json");
    if (existsSync(pkgPath)) {
      copyFile(`packages/${entry.name}/package.json`);
    }
  }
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
  copyFile(HEADERS_REL);
  return tempRoot;
}

function setFixtureVersion(tempRoot: string, nextVersion: string): void {
  const rootPkgPath = join(tempRoot, "package.json");
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8")) as { version: string };
  rootPkg.version = nextVersion;
  writeFileSync(rootPkgPath, `${JSON.stringify(rootPkg, null, 2)}\n`, "utf8");

  const coreIndexPath = join(tempRoot, "packages/core/src/index.ts");
  const coreSrc = readFileSync(coreIndexPath, "utf8").replace(
    /export const THERMITE_VERSION = "[^"]+"/,
    `export const THERMITE_VERSION = "${nextVersion}"`,
  );
  writeFileSync(coreIndexPath, coreSrc, "utf8");

  for (const entry of readdirSync(join(tempRoot, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgPath = join(tempRoot, "packages", entry.name, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name: string; version: string };
    if (pkg.name === "@iammrduncan/magnesium") continue;
    pkg.version = nextVersion;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }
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
    assert.match(res.stdout, /8 templates/);
    assert.match(res.stdout, /26 plugins \[6 bundled\]/);
  });

  it("maps every DEFAULT_SYSTEM_REGISTRIES URL to a canonical repo-root registry file", () => {
    for (const [key, url] of Object.entries(DEFAULT_SYSTEM_REGISTRIES)) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://usethermite.com", `Unexpected origin for ${key}`);
      const repoPath = join(REPO_ROOT, parsed.pathname.slice(1));
      assert.equal(existsSync(repoPath), true, `Missing canonical file for ${key}: ${repoPath}`);
    }
    assert.equal(existsSync(join(REPO_ROOT, "examples/registry.json")), true);
    assert.equal(existsSync(join(REPO_ROOT, "plugins/registry.json")), true);
    assert.equal(existsSync(join(REPO_ROOT, "releases.json")), true);
  });

  it("validates all 8 canonical starter templates, YAML sha256, strict parseCampaignYaml, and zero static Git-mode tags", () => {
    const templatesReg = TemplatesRegistryV1Schema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "examples/registry.json"), "utf8")),
    );
    assert.equal(templatesReg.schemaVersion, 1);
    assert.equal(templatesReg.templates.length, 8);
    const expectedIds = [
      "cuda-fp8-gemm",
      "kv-cache-survey",
      "llvm-pass-goal",
      "matmul-cpu",
      "postgres-query-opt",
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

  it("includes all 26 plugins (14 external OSS + 6 bundled incl. thermy + 6 commercial Pro/Enterprise placeholders) sorted by name", () => {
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
  });

  it("validates root releases.json, version parity, and packages/website/public/_headers rules", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(rootPkg.version, THERMITE_VERSION);

    const releasesReg = ReleasesRegistryV1Schema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "releases.json"), "utf8")),
    );
    assert.equal(releasesReg.schemaVersion, 1);
    assert.equal(releasesReg.latest, rootPkg.version);
    assert.equal(releasesReg.channels.stable, null);
    assert.equal(releasesReg.channels.prerelease, rootPkg.version);
    assert.ok(releasesReg.releases.length >= 1);
    const headRelease = releasesReg.releases[0];
    assert.equal(headRelease?.tag, `v${rootPkg.version}`);
    assert.ok(headRelease?.minRunnerVersion);
    assert.ok(
      compareSemver(headRelease.minRunnerVersion, rootPkg.version) <= 0,
      `Expected minRunnerVersion (${headRelease.minRunnerVersion}) <= ${rootPkg.version}`,
    );

    const headersText = readFileSync(join(REPO_ROOT, HEADERS_REL), "utf8");
    assert.match(headersText, /^\/\*\s*$/m);
    assert.match(headersText, /Strict-Transport-Security:\s*max-age=31536000/);
    assert.match(headersText, /^\/_astro\/\*\s*$/m);
    assert.match(headersText, /^https:\/\/:project\.pages\.dev\/\*\s*$/m);

    for (const pathname of [
      "/examples/registry.json",
      "/plugins/registry.json",
      "/releases.json",
      "/api/openapi.json",
      "/api/catalog.json",
    ]) {
      const idx = headersText.indexOf(`\n${pathname}\n`);
      assert.ok(idx >= 0, `Missing _headers rule for ${pathname}`);
      const nextBlank = headersText.indexOf("\n\n", idx + 1);
      const block = nextBlank >= 0 ? headersText.slice(idx, nextBlank) : headersText.slice(idx);
      assert.match(block, /Content-Type:\s*application\/json;\s*charset=utf-8/);
      assert.match(block, /Cache-Control:\s*public,\s*max-age=300,\s*stale-while-revalidate=3600/);
      assert.match(block, /Access-Control-Allow-Origin:\s*\*/);
    }

    for (const pathname of ["/setup.sh", "/join.sh", "/agent-setup.txt"]) {
      const idx = headersText.indexOf(`\n${pathname}\n`);
      assert.ok(idx >= 0, `Missing _headers rule for ${pathname}`);
      const nextBlank = headersText.indexOf("\n\n", idx + 1);
      const block = nextBlank >= 0 ? headersText.slice(idx, nextBlank) : headersText.slice(idx);
      assert.match(block, /Content-Type:\s*text\/plain;\s*charset=utf-8/);
      assert.match(block, /Cache-Control:\s*no-cache/);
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
      const beforeReleases = readFileSync(join(tempRoot, "releases.json"), "utf8");

      const genRes = runGeneratorCli(["--root", tempRoot]);
      assert.equal(genRes.status, 0, genRes.stderr);
      assert.match(genRes.stdout, /generated 3 files/);

      assert.equal(readFileSync(join(tempRoot, "examples/registry.json"), "utf8"), beforeExamples);
      assert.equal(readFileSync(join(tempRoot, "plugins/registry.json"), "utf8"), beforePlugins);
      assert.equal(readFileSync(join(tempRoot, "releases.json"), "utf8"), beforeReleases);

      const checkRes = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.equal(checkRes.status, 0, checkRes.stderr);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails --check on drifted JSON, corrupted JSON, missing root releases.json, and missing/weak packages/website/public/_headers rules", () => {
    // 1. Drifted JSON
    let tempRoot = copyFixtureRepo();
    try {
      const examplesPath = join(tempRoot, "examples/registry.json");
      const mutated = JSON.parse(readFileSync(examplesPath, "utf8")) as {
        templates: Array<{ summary: string }>;
      };
      const firstTemplate = mutated.templates[0];
      assert.ok(firstTemplate);
      firstTemplate.summary = "Drifted summary out of sync with metadata.json";
      writeFileSync(examplesPath, `${JSON.stringify(mutated, null, 2)}\n`, "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Registry drift detected in examples\/registry\.json/);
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

    // 3. Missing root releases.json
    tempRoot = copyFixtureRepo();
    try {
      unlinkSync(join(tempRoot, "releases.json"));
      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(
        res.stderr,
        /Missing public registry file for DEFAULT_SYSTEM_REGISTRIES\.updates/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 4. Missing /api/openapi.json, HSTS, or stale-while-revalidate in packages/website/public/_headers
    tempRoot = copyFixtureRepo();
    try {
      const headersPath = join(tempRoot, HEADERS_REL);
      const weakened = readFileSync(headersPath, "utf8")
        .replace(/^\s*Strict-Transport-Security:.*\n/m, "")
        .replace(/,\s*stale-while-revalidate=3600/, "")
        .replace(/\/api\/openapi\.json[\s\S]*$/, "");
      writeFileSync(headersPath, weakened, "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Strict-Transport-Security/);
      assert.match(res.stderr, /stale-while-revalidate/);
      assert.match(res.stderr, /missing an explicit rule block for "\/api\/openapi\.json"/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces required bundled plugins (including thermy) and strict plugin-breaks.json validation", () => {
    // 1. Removing bundled thermy plugin fails
    let tempRoot = copyFixtureRepo();
    try {
      unlinkSync(join(tempRoot, "packages/control/src/plugins/thermy/plugin.json"));
      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Required bundled plugin "thermy" not found/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 2. Malformed plugin-breaks.json fails
    tempRoot = copyFixtureRepo();
    try {
      writeFileSync(
        join(tempRoot, "packages/core/src/plugin/plugin-breaks.json"),
        JSON.stringify({
          version: "1.0.0",
          breaks: [{ id: "b1", since: "not-semver", reason: "x" }],
        }),
        "utf8",
      );
      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /plugin-breaks\.json.*since/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces version parity across root package.json, THERMITE_VERSION, and workspace packages (excluding @iammrduncan/magnesium)", () => {
    // 1. Mismatched THERMITE_VERSION fails
    let tempRoot = copyFixtureRepo();
    try {
      const coreIndexPath = join(tempRoot, "packages/core/src/index.ts");
      writeFileSync(
        coreIndexPath,
        readFileSync(coreIndexPath, "utf8").replace(THERMITE_VERSION, "1.0.0-alpha.99"),
        "utf8",
      );
      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Version parity mismatch: packages\/core\/src\/index\.ts/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // 2. Mismatched workspace package.json fails (while independent @iammrduncan/magnesium stays allowed)
    tempRoot = copyFixtureRepo();
    try {
      const cliPkgPath = join(tempRoot, "packages/cli/package.json");
      const cliPkg = JSON.parse(readFileSync(cliPkgPath, "utf8")) as { version: string };
      cliPkg.version = "1.0.0-alpha.99";
      writeFileSync(cliPkgPath, `${JSON.stringify(cliPkg, null, 2)}\n`, "utf8");

      const res = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Version parity mismatch: packages\/cli\/package\.json/);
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

  it("preserves historical releases newest-first (incl. sourceTarballSha256) when promoting to 1.0.0 and subsequent prereleases", () => {
    const tempRoot = copyFixtureRepo();
    try {
      // Seed optional sourceTarballSha256 on the current prerelease entry to verify field preservation.
      const releasesPath = join(tempRoot, "releases.json");
      const initial = JSON.parse(readFileSync(releasesPath, "utf8")) as {
        releases: Array<Record<string, unknown>>;
      };
      const first = initial.releases[0];
      assert.ok(first);
      const initialVersions = initial.releases.map((r) => String(r.version));
      const initialMinRunnerVersion = String(first.minRunnerVersion);
      first.sourceTarballSha256 = VALID_TARBALL_SHA256;
      writeFileSync(releasesPath, `${JSON.stringify(initial, null, 2)}\n`, "utf8");

      // Promote to 1.0.0 across workspace
      setFixtureVersion(tempRoot, "1.0.0");
      const gen1 = runGeneratorCli(["--root", tempRoot]);
      assert.equal(gen1.status, 0, gen1.stderr);

      const rel1 = ReleasesRegistryV1Schema.parse(JSON.parse(readFileSync(releasesPath, "utf8")));
      assert.equal(rel1.latest, "1.0.0");
      assert.deepEqual(rel1.channels, { stable: "1.0.0", prerelease: null });
      assert.deepEqual(
        rel1.releases.map((r) => r.version),
        ["1.0.0", ...initialVersions],
      );
      assert.equal(rel1.releases[0]?.tag, "v1.0.0");
      assert.equal(rel1.releases[0]?.image, "ghcr.io/iammrduncan/thermite:v1.0.0");
      assert.equal(rel1.releases[0]?.minRunnerVersion, initialMinRunnerVersion);
      assert.equal(rel1.releases[1]?.sourceTarballSha256, VALID_TARBALL_SHA256);

      const check1 = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.equal(check1.status, 0, check1.stderr);

      // Next prerelease 1.1.0-rc.1 preserves 1.0.0 and all prior releases newest-first
      setFixtureVersion(tempRoot, "1.1.0-rc.1");
      const gen2 = runGeneratorCli(["--root", tempRoot]);
      assert.equal(gen2.status, 0, gen2.stderr);

      const rel2 = ReleasesRegistryV1Schema.parse(JSON.parse(readFileSync(releasesPath, "utf8")));
      assert.equal(rel2.latest, "1.1.0-rc.1");
      assert.deepEqual(rel2.channels, { stable: "1.0.0", prerelease: "1.1.0-rc.1" });
      assert.deepEqual(
        rel2.releases.map((r) => r.version),
        ["1.1.0-rc.1", "1.0.0", ...initialVersions],
      );
      assert.equal(rel2.releases[0]?.minRunnerVersion, initialMinRunnerVersion);

      const check2 = runGeneratorCli(["--check", "--root", tempRoot]);
      assert.equal(check2.status, 0, check2.stderr);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
