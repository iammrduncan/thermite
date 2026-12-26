import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts/checks/docs.mjs");
const MAX_DESKTOP_BYTES = 120 * 1024;
const MAX_MOBILE_BYTES = 60 * 1024;

interface DocsCheckResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly summary: {
    readonly manifestEntries: number;
    readonly checkedDocs: number;
    readonly checkedLinks: number;
    readonly checkedReadmes: number;
    readonly checkedYamlBlocks: number;
    readonly checkedScreenshots: number;
    readonly totalScreenshotBytes: number;
    readonly checkedApiActions: number;
    readonly checkedApiInputFields: number;
  };
  readonly elapsedMs: number;
}

function runDocsCheckCli(targetRoot: string): { status: number; result: DocsCheckResult } {
  const res = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      SCRIPT_PATH,
      "--repo-root",
      targetRoot,
      "--json",
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(res.error, undefined, `Failed to spawn docs check: ${String(res.error)}`);
  const parsed = JSON.parse(res.stdout.trim()) as DocsCheckResult;
  return { status: res.status ?? 1, result: parsed };
}

const VALID_CAMPAIGN_YAML = [
  "name: demo-cpu",
  "mode: hill_climb",
  "device: cpu",
  "editable_paths:",
  "  - src/matmul.c",
  "run: ./build/matmul --bench",
  "score:",
  "  metric: time_ms",
  "  direction: min",
].join("\n");

function createMinimalValidFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "thermite-docs-check-"));
  const write = (rel: string, content: string | Buffer) => {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };

  write(
    "README.md",
    [
      "# Thermite",
      "",
      "See [Guide](docs/guide.md#setup-steps).",
      "",
      "<picture>",
      '  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/home-dark.webp" />',
      '  <img src="docs/assets/screenshots/home-light.webp" alt="Home screen" />',
      "</picture>",
      "",
    ].join("\n"),
  );
  write(
    "docs/index.md",
    [
      "---",
      "title: Thermite Docs",
      "description: Docs hub",
      "---",
      "",
      "Start with [Guide](guide.md#setup-steps).",
      "",
    ].join("\n"),
  );
  write(
    "docs/guide.md",
    [
      "---",
      "title: Guide",
      "description: Demo guide",
      "---",
      "",
      "## Setup steps",
      "",
      '```yaml title="thermite.yaml"',
      VALID_CAMPAIGN_YAML,
      "```",
      "",
      "Back to [Overview](../README.md#thermite).",
      "",
    ].join("\n"),
  );
  write("docs/assets/screenshots/home-light.webp", Buffer.alloc(1024, 1));
  write("docs/assets/screenshots/home-dark.webp", Buffer.alloc(1024, 2));
  write(
    "docs/manifest.json",
    JSON.stringify(
      {
        schemaVersion: 1,
        entries: [
          {
            slug: "docs-index",
            aliases: ["overview"],
            title: "Thermite Docs",
            section: "Tutorials",
            repoPath: "docs/index.md",
            surfaces: ["website", "portal", "thermy"],
            websiteSlug: "",
          },
          {
            slug: "guide",
            title: "Guide",
            section: "How-to",
            repoPath: "docs/guide.md",
            surfaces: ["website", "portal", "thermy"],
            websiteSlug: "how-to/guide",
          },
          {
            slug: "plugin-demo",
            title: "Demo Plugin",
            section: "Plugins",
            repoPath: "plugins/demo/README.md",
            surfaces: ["portal", "thermy"],
            websitePath: "/plugins/demo/",
          },
          {
            slug: "plugin-nats",
            title: "NATS Bus",
            section: "Plugins",
            repoPath: "packages/control/src/plugins/nats/README.md",
            surfaces: ["portal", "thermy"],
            websitePath: "/plugins/nats/",
          },
        ],
      },
      null,
      2,
    ),
  );
  write(
    "packages/core/README.md",
    `# Core\n\n${"Documentation text for core package. ".repeat(10)}\n`,
  );
  write(
    "packages/control/README.md",
    `# Control\n\n${"Documentation text for control package. ".repeat(10)}\n`,
  );
  write(
    "plugins/demo/README.md",
    `# Demo\n\n${"Documentation text for demo plugin. ".repeat(10)}\n`,
  );
  write(
    "packages/control/src/plugins/nats/README.md",
    `# NATS\n\n${"Documentation text for bundled plugin. ".repeat(10)}\n`,
  );
  write(
    "deploy/Dockerfile",
    [
      "FROM node:22-trixie-slim AS builder",
      "COPY packages/control ./packages/control",
      "COPY plugins ./plugins",
      "COPY docs/manifest.json docs/index.md docs/guide.md ./docs/",
      "COPY docs/assets/screenshots ./docs/assets/screenshots",
      "FROM node:22-trixie-slim AS runtime",
      "COPY --from=builder /app/packages/control ./packages/control",
      "COPY --from=builder /app/plugins ./plugins",
      "COPY --from=builder /app/docs/manifest.json ./docs/manifest.json",
      "COPY --from=builder /app/docs/index.md ./docs/index.md",
      "COPY --from=builder /app/docs/guide.md ./docs/guide.md",
      "COPY --from=builder /app/docs/assets/screenshots ./docs/assets/screenshots",
    ].join("\n"),
  );
  write(
    ".dockerignore",
    [
      "packages/website",
      "docs/assets/*",
      "!docs/assets/screenshots",
      "docs/assets/screenshots/*",
      "!docs/assets/screenshots/*.webp",
      "",
    ].join("\n"),
  );
  return dir;
}

describe("Ratchet-free docs check (scripts/checks/docs.mjs)", () => {
  it("passes cleanly on the live Thermite v1 repository", () => {
    const { status, result } = runDocsCheckCli(REPO_ROOT);
    assert.equal(status, 0);
    assert.deepEqual(result.errors, []);
    assert.equal(result.ok, true);
    assert.ok(result.summary.manifestEntries >= 50);
    assert.ok(result.summary.checkedDocs >= 40);
    assert.ok(result.summary.checkedLinks >= 100);
    assert.ok(result.summary.checkedReadmes >= 28);
    assert.ok(result.summary.checkedYamlBlocks >= 5);
    assert.ok(result.summary.checkedScreenshots >= 40);
    assert.equal(result.summary.checkedApiActions, 146);
    assert.ok(result.summary.checkedApiInputFields >= 800);
  });

  it("passes on a minimal valid fixture and rejects broken links, anchors, missing READMEs, orphans, budgets, bad YAML, Dockerfile gaps, and stale legacy paths", () => {
    const dir = createMinimalValidFixture();
    try {
      const baseline = runDocsCheckCli(dir);
      assert.equal(baseline.status, 0);
      assert.deepEqual(baseline.result.errors, []);

      // 1. Broken relative link & anchor
      writeFileSync(
        join(dir, "docs/guide.md"),
        "---\ntitle: Guide\n---\n\nSee [Missing](missing.md) and [BadAnchor](../README.md#nope).\n",
      );
      let run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(run.result.errors.some((e) => e.includes("[2/links]") && e.includes("missing.md")));
      assert.ok(run.result.errors.some((e) => e.includes("[2/links]") && e.includes("#nope")));

      // 2. Invalid thermite.yaml example
      writeFileSync(
        join(dir, "docs/guide.md"),
        "---\ntitle: Guide\n---\n\n## Setup steps\n\n```yaml thermite-validate\nname: bad\nmode: invalid_mode\n```\n",
      );
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(run.result.errors.some((e) => e.includes("[5/yaml]")));

      // 3. Missing and short plugin READMEs
      writeFileSync(
        join(dir, "docs/guide.md"),
        `---\ntitle: Guide\n---\n\n## Setup steps\n\n\`\`\`yaml title="thermite.yaml"\n${VALID_CAMPAIGN_YAML}\n\`\`\`\n`,
      );
      mkdirSync(join(dir, "plugins/empty-plug"), { recursive: true });
      writeFileSync(join(dir, "plugins/demo/README.md"), "# Short\n");
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some((e) => e.includes("[3/readmes]") && e.includes("empty-plug")),
      );
      assert.ok(
        run.result.errors.some((e) => e.includes("[3/readmes]") && e.includes("plugins/demo")),
      );
      rmSync(join(dir, "plugins/empty-plug"), { recursive: true, force: true });
      writeFileSync(
        join(dir, "plugins/demo/README.md"),
        `# Demo\n\n${"Documentation text for demo plugin. ".repeat(10)}\n`,
      );

      // 4. Orphan screenshot, oversized mobile/desktop screenshots, empty alt, and > 3 MiB total budget
      writeFileSync(join(dir, "docs/assets/screenshots/orphan.webp"), Buffer.alloc(64, 3));
      writeFileSync(
        join(dir, "docs/assets/screenshots/home-light.webp"),
        Buffer.alloc(MAX_DESKTOP_BYTES + 1, 1),
      );
      writeFileSync(
        join(dir, "docs/assets/screenshots/home-dark-mobile.webp"),
        Buffer.alloc(MAX_MOBILE_BYTES + 1, 2),
      );
      const origReadme = [
        "# Thermite",
        "",
        "See [Guide](docs/guide.md#setup-steps).",
        "",
        "<picture>",
        '  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/home-dark.webp" />',
        '  <img src="docs/assets/screenshots/home-light.webp" alt="Home screen" />',
        "</picture>",
        "",
      ].join("\n");
      writeFileSync(
        join(dir, "README.md"),
        origReadme.replace('alt="Home screen"', 'alt=""') +
          "\n![Broken local](docs/missing-diagram.png)\n[BadPct](docs/%ZZ.md)\n",
      );
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some((e) => e.includes("[6/screenshots]") && e.includes("orphan.webp")),
      );
      assert.ok(
        run.result.errors.some((e) => e.includes("[6/screenshots]") && e.includes("120 KiB")),
      );
      assert.ok(
        run.result.errors.some((e) => e.includes("[6/screenshots]") && e.includes("60 KiB")),
      );
      assert.ok(
        run.result.errors.some((e) => e.includes("[6/screenshots]") && e.includes("empty alt")),
      );
      assert.ok(
        run.result.errors.some((e) => e.includes("[2/links]") && e.includes("missing-diagram.png")),
      );
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[2/links]") && e.includes("malformed percent-encoding"),
        ),
      );
      rmSync(join(dir, "docs/assets/screenshots/orphan.webp"));
      rmSync(join(dir, "docs/assets/screenshots/home-dark-mobile.webp"));
      writeFileSync(join(dir, "docs/assets/screenshots/home-light.webp"), Buffer.alloc(1024, 1));
      writeFileSync(join(dir, "README.md"), origReadme);

      // 4b. Total screenshot budget > 3 MiB across valid <= 120 KiB files
      const extraImgTags: string[] = [];
      for (let i = 0; i < 28; i += 1) {
        const fname = `shot-${i}.webp`;
        writeFileSync(join(dir, "docs/assets/screenshots", fname), Buffer.alloc(118 * 1024, 7));
        extraImgTags.push(`![Shot ${i}](docs/assets/screenshots/${fname})`);
      }
      writeFileSync(join(dir, "README.md"), `${origReadme}\n${extraImgTags.join("\n")}\n`);
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some((e) => e.includes("[6/screenshots]") && e.includes("3.00 MiB")),
      );
      for (let i = 0; i < 28; i += 1) {
        rmSync(join(dir, "docs/assets/screenshots", `shot-${i}.webp`));
      }
      writeFileSync(join(dir, "README.md"), origReadme);

      // 5. Dockerfile builder/runtime gaps, broad docs/assets COPY, .dockerignore omissions, unregistered quadrant doc, stale legacy site path
      mkdirSync(join(dir, "docs/how-to"), { recursive: true });
      writeFileSync(
        join(dir, "docs/how-to/unregistered.md"),
        "---\ntitle: Unregistered\n---\n\nForgotten from manifest.\n",
      );
      writeFileSync(
        join(dir, "deploy/Dockerfile"),
        [
          "FROM node:22-trixie-slim AS builder",
          "COPY docs/manifest.json ./docs/",
          "COPY docs/assets ./docs/assets",
          "FROM node:22-trixie-slim AS runtime",
          "COPY --from=builder /app/docs/manifest.json ./docs/manifest.json",
        ].join("\n"),
      );
      writeFileSync(join(dir, ".dockerignore"), "packages/website\n");
      const staleRef = ["docs", "_site", "old.md"].join("/");
      writeFileSync(join(dir, "AGENTS.md"), `# Agents\n\nOld link: ${staleRef}\n`);
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[1/manifest]") && e.includes("docs/how-to/unregistered.md"),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[4/docker]") && e.includes("builder stage missing portal"),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[4/docker]") && e.includes("runtime stage missing thermy"),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[4/docker]") && e.includes("non-screenshot docs/assets/"),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[4/docker]") &&
            e.includes("runtime stage must copy docs/assets/screenshots"),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[4/docker]") && e.includes('.dockerignore must contain "docs/assets/*"'),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[4/docker]") &&
            e.includes('.dockerignore must contain "!docs/assets/screenshots/*.webp"'),
        ),
      );
      assert.ok(
        run.result.errors.some((e) => e.includes("[7/legacy-site]") && e.includes("AGENTS.md")),
      );

      // 5b. Check #8: rejects Packages/Project entries, docs/plan/ & packages/ paths, Website <-> Portal guide drift, and missing plugin websitePath
      writeFileSync(
        join(dir, "docs/manifest.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            entries: [
              {
                slug: "docs-index",
                title: "Thermite Docs",
                section: "Tutorials",
                repoPath: "docs/index.md",
                surfaces: ["website", "thermy"],
                websiteSlug: "",
              },
              {
                slug: "guide",
                title: "Guide",
                section: "How-to",
                repoPath: "docs/guide.md",
                surfaces: ["portal", "thermy"],
              },
              {
                slug: "plugin-demo",
                title: "Demo Plugin",
                section: "Plugins",
                repoPath: "plugins/demo/README.md",
                surfaces: ["portal", "thermy"],
              },
            ],
          },
          null,
          2,
        ),
      );
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[8/parity]") &&
            e.includes('Website guide "docs-index" is missing from portal'),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[8/parity]") && e.includes('Portal guide "guide" is missing from website'),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[8/parity]") &&
            e.includes('Portal plugin entry "plugin-demo" is missing required websitePath'),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[8/parity]") && e.includes('OSS plugin "nats" on disk is missing'),
        ),
      );

      writeFileSync(
        join(dir, "docs/manifest.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            entries: [
              {
                slug: "pkg-core",
                title: "Core",
                section: "Packages",
                repoPath: "packages/core/README.md",
                surfaces: ["portal", "thermy"],
              },
              {
                slug: "overview",
                title: "Overview",
                section: "Tutorials",
                repoPath: "README.md",
                surfaces: ["portal", "thermy"],
              },
            ],
          },
          null,
          2,
        ),
      );
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[8/parity]") && e.includes('forbidden repo-internal section "Packages"'),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[8/parity]") && e.includes('mounts package doc "packages/core/README.md"'),
        ),
      );
      assert.ok(
        run.result.errors.some(
          (e) =>
            e.includes("[8/parity]") && e.includes('mounts excluded repo-level doc "README.md"'),
        ),
      );

      // 6. Malformed / missing docs/manifest.json
      writeFileSync(join(dir, "docs/manifest.json"), "{ not-json");
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(run.result.errors.some((e) => e.includes("[1/manifest]") && e.includes("Invalid")));
      rmSync(join(dir, "docs/manifest.json"));
      run = runDocsCheckCli(dir);
      assert.equal(run.status, 1);
      assert.ok(
        run.result.errors.some(
          (e) => e.includes("[1/manifest]") && e.includes("Missing docs/manifest.json"),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
