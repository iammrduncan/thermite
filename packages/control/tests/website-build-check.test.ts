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
  renderPluginReadmeHtml: (markdown: string) => string;
  stagePluginDocs: (
    repoDir: string,
    opts?: { outFile?: string; repoRef?: string },
  ) => {
    schemaVersion: 1;
    plugins: Record<
      string,
      {
        slug: string;
        readmeRepoPath: string | null;
        readmeHtml: string;
        readmeMarkdown: string;
        apiActions: Array<{
          name: string;
          method: string;
          path: string;
          summary: string;
          url: string;
        }>;
        commercialSpec: {
          schemaName: string;
          deployment: string;
          capabilities: Array<{ area: string; details: string }>;
          configLabel: string;
          configSnippet: string;
          securityNotes: string[];
        } | null;
      }
    >;
  };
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

  it("renders plugin README Markdown to sanitized semantic HTML with heading IDs, scrollable tables, code escaping, and stages all 26 plugins", async () => {
    const { buildMod } = await loadModules();

    const sampleMd = [
      "# Duplicate Title H1",
      "",
      "Intro with [Guide](/docs/tutorials/install/) and [External](https://example.com) and [Bad](javascript:alert(1)).",
      "",
      "## Install & Enable",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| `a` | Line 1<br>Line 2 |",
      "",
      "```sh",
      "echo '<script>alert(1)</script>' && true",
      "```",
      "",
      "<script>window.pwned = true;</script>",
      '<picture><source srcset="javascript:alert(1)"><img src="/docs-assets/ok.webp" alt="ok"></picture>',
      '<div id="hamburger"><a id="links" href="/docs/">Safe link</a></div>',
    ].join("\n");

    const rendered = buildMod.renderPluginReadmeHtml(sampleMd);
    assert.equal(rendered.includes("<h1"), false, "Leading H1 must be dropped");
    assert.ok(
      rendered.includes('<h2 id="install--enable">Install &#x26; Enable</h2>') ||
        rendered.includes('<h2 id="install--enable">Install &amp; Enable</h2>'),
    );
    assert.ok(rendered.includes('<div class="tableScroll"><table>'));
    assert.ok(rendered.includes("<br>"));
    assert.ok(rendered.includes('<pre tabindex="0"><code class="language-sh">'));
    assert.ok(
      rendered.includes("&#x3C;script>alert(1)&#x3C;/script>") ||
        rendered.includes("&lt;script&gt;alert(1)&lt;/script&gt;"),
      "Code block angle brackets must be HTML-escaped",
    );
    assert.equal(rendered.includes("<script>"), false, "Raw <script> tags must be stripped");
    assert.equal(rendered.includes("window.pwned"), false, "Raw <script> body must be stripped");
    assert.equal(
      rendered.includes("javascript:alert"),
      false,
      "javascript: hrefs and source srcsets must be stripped",
    );
    assert.equal(
      rendered.includes('id="hamburger"'),
      false,
      "Non-heading raw HTML ids must be stripped to prevent DOM clobbering",
    );
    assert.equal(
      rendered.includes('id="links"'),
      false,
      "Non-heading raw anchor ids must be stripped to prevent DOM clobbering",
    );
    assert.ok(rendered.includes('rel="noopener noreferrer"'));

    const tmpStageDir = mkdtempSync(join(tmpdir(), "thermite-plugin-stage-"));
    try {
      const stagedPath = join(tmpStageDir, "plugins-staged.json");
      const staged = buildMod.stagePluginDocs(REPO_ROOT, { outFile: stagedPath, repoRef: "v1" });
      assert.equal(Object.keys(staged.plugins).length, 26);

      // Verify OSS external and bundled plugins render real README HTML and bundled API action links.
      const ml = staged.plugins["machinelearning-models"];
      assert.ok(ml);
      assert.ok(ml.readmeHtml.includes("<h2") && ml.readmeHtml.length > 500);
      assert.equal(ml.commercialSpec, null);

      const thermy = staged.plugins.thermy;
      assert.ok(thermy);
      assert.ok(thermy.readmeHtml.includes("<h2") && thermy.readmeHtml.length > 500);
      assert.ok(thermy.apiActions.length >= 20);
      assert.ok(
        thermy.apiActions.some((a) => a.name === "thermy.send" && a.url === "/api/thermy/send/"),
      );

      // Verify all 6 commercial plugins carry rich structured technical specs.
      for (const slug of [
        "auth-users",
        "dashboards-pro",
        "distill-sft",
        "auth-sso",
        "audit-siem",
        "compute-k8s",
      ]) {
        const entry = staged.plugins[slug];
        assert.ok(entry?.commercialSpec, `Missing commercialSpec for ${slug}`);
        assert.ok(entry.commercialSpec.capabilities.length >= 3);
        assert.ok(entry.commercialSpec.configSnippet.length > 40);
        assert.ok(entry.commercialSpec.securityNotes.length >= 2);
      }
    } finally {
      rmSync(tmpStageDir, { recursive: true, force: true });
    }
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

      // 9. Stubbed OSS plugin detail page (/plugins/machinelearning-models/ & /plugins/thermy/)
      const mlPagePath = join(tmpOut, "plugins/machinelearning-models/index.html");
      const origMlPage = readFileSync(mlPagePath, "utf8");
      assert.ok(origMlPage.includes('class="pluginReadme"'));
      assert.ok(origMlPage.includes("<h2"));
      assert.equal(origMlPage.includes("<p>Provides artifacts.</p>"), false);
      const thermyPagePath = join(tmpOut, "plugins/thermy/index.html");
      const origThermyPage = readFileSync(thermyPagePath, "utf8");
      assert.ok(origThermyPage.includes('class="pluginReadme"'));
      assert.ok(origThermyPage.includes('href="/api/thermy/send/"'));

      writeFileSync(
        mlPagePath,
        origMlPage.replace(
          /<div class="pluginReadme">[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/,
          '<div class="pluginReadme"><p>Provides artifacts.</p></div></div></div>',
        ),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /appears to render a stub instead of full operator README HTML/,
      );
      writeFileSync(mlPagePath, origMlPage);

      // 10. Broken internal link inside /plugins/<slug>/ fails checkWebsite()
      writeFileSync(
        thermyPagePath,
        origThermyPage.replace(
          "</body>",
          '<a href="/docs/does-not-exist-plugin-link/">Broken</a></body>',
        ),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /Broken website links[\s\S]*plugins\/thermy\/index\.html → \/docs\/does-not-exist-plugin-link\//,
      );
      writeFileSync(thermyPagePath, origThermyPage);

      // 11. /plugins/ directory ordering regression (commercial card placed before OSS card)
      const pluginsIndexPath = join(tmpOut, "plugins/index.html");
      const origPluginsIndex = readFileSync(pluginsIndexPath, "utf8");
      assert.ok(origPluginsIndex.includes('data-filter="community"'));
      assert.ok(origPluginsIndex.includes('data-filter="pro"'));
      assert.ok(origPluginsIndex.includes('data-filter="enterprise"'));
      assert.ok(
        origPluginsIndex.indexOf('href="/plugins/thermy/"') <
          origPluginsIndex.indexOf('href="/plugins/audit-siem/"'),
      );
      writeFileSync(
        pluginsIndexPath,
        origPluginsIndex.replace('data-tier="bundled"', 'data-tier="enterprise"'),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /not sorted OSS-first/,
      );
      writeFileSync(pluginsIndexPath, origPluginsIndex);

      // 12. /pricing/ missing commercial plugin link or security-and-isolation link fails
      const pricingPath = join(tmpOut, "pricing/index.html");
      const origPricing = readFileSync(pricingPath, "utf8");
      writeFileSync(
        pricingPath,
        origPricing.replaceAll('href="/docs/explanation/security-and-isolation/"', 'href="/docs/"'),
      );
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /pricing\/index\.html is missing link to "\/docs\/explanation\/security-and-isolation\/"/,
      );
      writeFileSync(pricingPath, origPricing);

      // 13. out/llms-full.txt missing ## Plugins section fails
      const llmsFullPath = join(tmpOut, "llms-full.txt");
      const origLlmsFull = readFileSync(llmsFullPath, "utf8");
      assert.ok(origLlmsFull.includes("\n## Plugins\n"));
      assert.ok(origLlmsFull.includes("### machinelearning-models ("));
      assert.ok(origLlmsFull.includes("### compute-k8s ("));
      writeFileSync(llmsFullPath, origLlmsFull.slice(0, origLlmsFull.indexOf("\n## Plugins\n")));
      assert.throws(
        () => checkMod.checkWebsite({ repoDir: REPO_ROOT, outDir: tmpOut }),
        /out\/llms-full\.txt is missing the rendered "## Plugins" section/,
      );
      writeFileSync(llmsFullPath, origLlmsFull);
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
