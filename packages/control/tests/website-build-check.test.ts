import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

interface BuildWebsiteModule {
  rewriteTargetUrl: (
    rawUrl: string,
    ctx: {
      sourceRepoPath: string;
      websiteRouteByRepoPath: ReadonlyMap<string, string>;
      repoRef?: string;
    },
  ) => string;
  rewriteSrcsetAttribute: (
    rawSrcset: string,
    ctx: {
      sourceRepoPath: string;
      websiteRouteByRepoPath: ReadonlyMap<string, string>;
      repoRef?: string;
    },
  ) => string;
  rewriteStagedMarkdown: (
    markdown: string,
    ctx: {
      sourceRepoPath: string;
      websiteRouteByRepoPath: ReadonlyMap<string, string>;
      repoRef?: string;
    },
  ) => string;
}

interface CheckWebsiteModule {
  parseSrcsetUrls: (raw: string) => string[];
  checkWebsite: (opts?: { repoDir?: string; outDir?: string }) => void;
}

interface ExpressiveCodeMermaidModule {
  expressiveCodeMermaid: () => {
    name: string;
    hooks: {
      postprocessRenderedBlock: (ctx: {
        codeBlock: { language: string; code: string };
        renderData: { blockAst: unknown };
      }) => void;
      postprocessRenderedBlockGroup: (ctx: {
        renderedGroupContents: ReadonlyArray<{ codeBlock: { language: string; code: string } }>;
        renderData: { groupAst: unknown };
      }) => void;
    };
  };
}

async function loadModules() {
  const buildMod = (await import(
    pathToFileURL(join(REPO_ROOT, "scripts/build-website.mjs")).href
  )) as BuildWebsiteModule;
  const checkMod = (await import(
    pathToFileURL(join(REPO_ROOT, "scripts/check-website.mjs")).href
  )) as CheckWebsiteModule;
  const mermaidMod = (await import(
    pathToFileURL(join(REPO_ROOT, "packages/website/src/expressive-code-mermaid.mjs")).href
  )) as ExpressiveCodeMermaidModule;
  return { buildMod, checkMod, mermaidMod };
}

describe("Website staging, rewriters, expressive-code-mermaid, and checkWebsite() failure guards", () => {
  it("rewrites relative docs, API, plugins, screenshots, srcset, inline-code link labels, and strips thermite-validate fences", async () => {
    const { buildMod, checkMod, mermaidMod } = await loadModules();
    const ctx = {
      sourceRepoPath: "docs/how-to/create-a-campaign.md",
      websiteRouteByRepoPath: new Map([
        ["docs/index.md", "/docs/"],
        ["docs/how-to/create-a-campaign.md", "/docs/how-to/create-a-campaign/"],
        ["docs/explanation/judging-and-statistics.md", "/docs/explanation/judging-and-statistics/"],
      ]),
      repoRef: "v1",
    };

    assert.equal(
      buildMod.rewriteTargetUrl("../explanation/judging-and-statistics.md#epochs", ctx),
      "/docs/explanation/judging-and-statistics/#epochs",
    );
    assert.equal(buildMod.rewriteTargetUrl("../reference/api-mcp-cli.md#runs", ctx), "/api/#runs");
    assert.equal(buildMod.rewriteTargetUrl("../../plugins/README.md", ctx), "/plugins/");
    assert.equal(
      buildMod.rewriteTargetUrl("../../plugins/p2p-webrtc/README.md", ctx),
      "/plugins/p2p-webrtc/",
    );
    assert.equal(
      buildMod.rewriteTargetUrl("../../packages/control/src/plugins/dashboards/README.md", ctx),
      "/plugins/dashboards/",
    );
    assert.equal(
      buildMod.rewriteTargetUrl("../../packages/control/src/plugins/thermy/README.md#skills", ctx),
      "/plugins/thermy/#skills",
    );
    assert.equal(
      buildMod.rewriteTargetUrl("../../plugins/commercial.json", ctx),
      "/plugins/commercial.json",
    );
    assert.equal(
      buildMod.rewriteTargetUrl("../assets/screenshots/home-light.webp", ctx),
      "/docs-assets/home-light.webp",
    );
    assert.equal(
      buildMod.rewriteTargetUrl("../../SECURITY.md", ctx),
      "https://github.com/iammrduncan/thermite/blob/v1/SECURITY.md",
    );
    assert.equal(buildMod.rewriteTargetUrl("../../agent-setup.txt", ctx), "/agent-setup.txt");
    assert.equal(
      buildMod.rewriteSrcsetAttribute(
        "../assets/screenshots/home-light-mobile.webp 1x, ../assets/screenshots/home-light.webp 2x",
        ctx,
      ),
      "/docs-assets/home-light-mobile.webp 1x, /docs-assets/home-light.webp 2x",
    );
    assert.deepEqual(
      checkMod.parseSrcsetUrls(
        "/docs-assets/a.webp 1x, /docs-assets/b.webp 640w, data:image/svg+xml;base64,AAA 2x",
      ),
      ["/docs-assets/a.webp", "/docs-assets/b.webp", "data:image/svg+xml;base64,AAA"],
    );

    const staged = buildMod.rewriteStagedMarkdown(
      [
        "See [`SECURITY.md`](../../SECURITY.md) and `[keep](../missing.md)`.",
        "",
        "```yaml thermite-validate",
        "name: demo",
        "# ../not-a-link.md",
        "```",
        "",
        '<picture><source srcset="../assets/screenshots/home-dark.webp" /><img src="../assets/screenshots/home-light.webp" alt="Home" /></picture>',
        "",
        "<picture>",
        '  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/home-dark-mobile.webp" />',
        '  <source media="(max-width: 640px)" srcset="../assets/screenshots/home-light-mobile.webp" />',
        '  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/home-dark.webp" />',
        '  <img src="../assets/screenshots/home-light.webp" alt="Home responsive" />',
        "</picture>",
      ].join("\n"),
      ctx,
    );
    assert.ok(
      staged.includes(
        "[`SECURITY.md`](https://github.com/iammrduncan/thermite/blob/v1/SECURITY.md)",
      ),
    );
    assert.ok(staged.includes("`[keep](../missing.md)`"));
    assert.ok(staged.includes("```yaml\nname: demo"));
    assert.equal(staged.includes("thermite-validate"), false);
    assert.ok(staged.includes("# ../not-a-link.md"));
    assert.ok(staged.includes('srcset="/docs-assets/home-dark.webp"'));
    assert.ok(staged.includes('src="/docs-assets/home-light.webp"'));
    // Decision #3A: dark media <source> stripped on non-theme docs while light mobile <source> remains
    assert.equal(staged.includes("prefers-color-scheme: dark"), false);
    assert.ok(
      staged.includes(
        '<source media="(max-width: 640px)" srcset="/docs-assets/home-light-mobile.webp" />',
      ),
    );

    // Decision #3A exception: manage-plugins-and-themes.md keeps dark <source> elements intact
    const themeStaged = buildMod.rewriteStagedMarkdown(
      '<picture>\n  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/setup-appearance-dark.webp" />\n  <img src="../assets/screenshots/setup-appearance-light.webp" alt="Themes" />\n</picture>',
      { ...ctx, sourceRepoPath: "docs/how-to/manage-plugins-and-themes.md" },
    );
    assert.ok(
      themeStaged.includes(
        '<source media="(prefers-color-scheme: dark)" srcset="/docs-assets/setup-appearance-dark.webp" />',
      ),
    );

    // expressiveCodeMermaid converts only ```mermaid code blocks into clean HAST containers
    const plugin = mermaidMod.expressiveCodeMermaid();
    const mermaidCtx = {
      codeBlock: { language: "mermaid", code: "flowchart LR\n  A[Control] --> B[<Runner>]" },
      renderData: { blockAst: { type: "element", tagName: "figure" } as unknown },
    };
    plugin.hooks.postprocessRenderedBlock(mermaidCtx);
    const mermaidAst = mermaidCtx.renderData.blockAst as {
      tagName: string;
      properties: Record<string, unknown>;
      children: Array<{
        tagName: string;
        children: Array<{ tagName: string; children: Array<{ value: string }> }>;
      }>;
    };
    assert.equal(mermaidAst.tagName, "div");
    assert.deepEqual(mermaidAst.properties.className, ["thermite-mermaid"]);
    assert.equal(mermaidAst.properties["data-mermaid"], "");
    assert.equal(
      mermaidAst.children[0]?.children[0]?.children[0]?.value,
      "flowchart LR\n  A[Control] --> B[<Runner>]",
    );

    const groupCtx = {
      renderedGroupContents: [{ codeBlock: mermaidCtx.codeBlock }],
      renderData: { groupAst: { type: "element", tagName: "div" } as unknown },
    };
    plugin.hooks.postprocessRenderedBlockGroup(groupCtx);
    assert.deepEqual(
      (groupCtx.renderData.groupAst as { properties: Record<string, unknown> }).properties
        .className,
      ["thermite-mermaid"],
    );

    const yamlAst = { type: "element", tagName: "figure" };
    const yamlCtx = {
      codeBlock: { language: "yaml", code: "name: keep" },
      renderData: { blockAst: yamlAst as unknown },
    };
    plugin.hooks.postprocessRenderedBlock(yamlCtx);
    assert.equal(yamlCtx.renderData.blockAst, yamlAst);
  });

  it("fails checkWebsite() on broken srcset, invalid registry Zod schema, catalog mismatch, _headers drift, and missing Thermy link target", async () => {
    const outSrc = join(REPO_ROOT, "out");
    if (!existsSync(join(outSrc, "index.html"))) return;

    const { checkMod } = await loadModules();
    const tmpOut = mkdtempSync(join(tmpdir(), "thermite-website-check-"));
    try {
      cpSync(outSrc, tmpOut, { recursive: true });
      // Baseline copy passes cleanly
      checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut });

      // 1. Broken srcset in HTML
      const docHtmlPath = join(tmpOut, "docs/index.html");
      const origDocHtml = readFileSync(docHtmlPath, "utf8");
      writeFileSync(
        docHtmlPath,
        origDocHtml.replace(
          "</body>",
          '<picture><source srcset="/docs-assets/missing.webp"></picture></body>',
        ),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /Broken website links[\s\S]*\/docs-assets\/missing\.webp/,
      );
      writeFileSync(docHtmlPath, origDocHtml);

      // 2. Invalid registry Zod schema
      const regPath = join(tmpOut, "releases.json");
      const origReg = readFileSync(regPath, "utf8");
      writeFileSync(regPath, JSON.stringify({ schemaVersion: 99, releases: [] }));
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /Schema validation failed for out\/releases\.json/,
      );
      writeFileSync(regPath, origReg);

      // 3. Static catalog action count mismatch
      const catPath = join(tmpOut, "api/catalog.json");
      const origCat = readFileSync(catPath, "utf8");
      writeFileSync(
        catPath,
        JSON.stringify({ actions: [], groups: [], summary: { totalActions: 0 } }),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /out\/api\/catalog\.json action count mismatch/,
      );
      writeFileSync(catPath, origCat);

      // 4. Cloudflare _headers drift
      const headersPath = join(tmpOut, "_headers");
      const origHeaders = readFileSync(headersPath, "utf8");
      writeFileSync(headersPath, `${origHeaders}\n# drift\n`);
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /out\/_headers does not match/,
      );
      writeFileSync(headersPath, origHeaders);

      // 5. Missing THERMY_EXTERNAL_DOCS_LINKS target (/examples/index.html)
      const exPath = join(tmpOut, "examples/index.html");
      const origEx = readFileSync(exPath, "utf8");
      rmSync(exPath);
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /Broken website links[\s\S]*\/examples\//,
      );
      writeFileSync(exPath, origEx);

      // 6. Oversized llms-small.txt (>= 150 KiB)
      const llmsSmallPath = join(tmpOut, "llms-small.txt");
      const origLlmsSmall = readFileSync(llmsSmallPath, "utf8");
      writeFileSync(llmsSmallPath, "x".repeat(150 * 1024 + 1));
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /out\/llms-small\.txt is too large/,
      );
      writeFileSync(llmsSmallPath, origLlmsSmall);

      // 7. Leaked readOnly:true inside catalog inputSchema
      const parsedCat = JSON.parse(origCat) as {
        actions: Array<{ inputSchema: Record<string, unknown> }>;
      };
      const firstAction = parsedCat.actions[0];
      assert.ok(firstAction);
      firstAction.inputSchema.readOnly = true;
      writeFileSync(catPath, JSON.stringify(parsedCat));
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /out\/api\/catalog\.json contains unsanitized schema noise[\s\S]*readOnly:true/,
      );
      writeFileSync(catPath, origCat);

      // 8. Broken aria-current on /api/index.html (hardcoded on Docs instead of API)
      const apiIndexPath = join(tmpOut, "api/index.html");
      const origApiIndex = readFileSync(apiIndexPath, "utf8");
      writeFileSync(
        apiIndexPath,
        origApiIndex.replace('href="/api/" aria-current="page"', 'href="/api/"'),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /Unexpected aria-current on out\/api\/index\.html/,
      );
      writeFileSync(apiIndexPath, origApiIndex);
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
