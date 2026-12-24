import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { API_RESOURCE_GROUPS } from "@thermite/core/api";
import { DOCS_MANIFEST_SECTIONS, DocsManifestSchema } from "@thermite/core/registries";
import {
  buildDocHash,
  type CatalogGroupEntry,
  createDocLinkResolver,
  type DocPage,
  extractHeadings,
  extractPictureBadge,
  indexDocPages,
  parseFrontmatter,
  parseMarkdownBlocks,
  resolvePortalApiItemKey,
  resolvePortalGroupMeta,
  slugifyHeading,
} from "../src/portal/docs-helpers.ts";
import { type ApiCatalog, allCatalogItems } from "../src/portal/types.ts";

const UI_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = resolve(UI_DIR, "../..");

describe("Portal docs-helpers: parseFrontmatter", () => {
  it("parses leading YAML frontmatter with quoted, folded, and plain scalars and strips it from body", () => {
    const raw = [
      "\uFEFF---",
      'title: "Install Thermite"',
      "description: >",
      "  One command sets up Control",
      "  and a local runner on Linux.",
      "diataxis: tutorial",
      "sidebar:",
      "  order: 1",
      "---",
      "",
      "One command sets up Control.",
      "",
      "## Next steps",
    ].join("\r\n");

    const parsed = parseFrontmatter(raw);
    assert.equal(parsed.hasFrontmatter, true);
    assert.equal(parsed.title, "Install Thermite");
    assert.equal(parsed.description, "One command sets up Control and a local runner on Linux.");
    assert.equal(parsed.data.diataxis, "tutorial");
    assert.equal(parsed.body, "One command sets up Control.\n\n## Next steps");
  });

  it("handles single-quoted scalars with escaped apostrophes", () => {
    const raw = "---\ntitle: 'Operator''s Guide'\n---\n\nBody text\n";
    const parsed = parseFrontmatter(raw);
    assert.equal(parsed.hasFrontmatter, true);
    assert.equal(parsed.title, "Operator's Guide");
    assert.equal(parsed.body, "Body text\n");
  });

  it("leaves plain Markdown without frontmatter untouched", () => {
    const raw = "# Thermite\n\nAgents propose changes.\n";
    const parsed = parseFrontmatter(raw);
    assert.equal(parsed.hasFrontmatter, false);
    assert.equal(parsed.title, undefined);
    assert.equal(parsed.body, raw);
  });

  it("does not misparse two Markdown horizontal rules separated by prose as frontmatter", () => {
    const raw = "---\n\nSome prose paragraph without YAML keys.\n\n---\n\n## After rule\n";
    const parsed = parseFrontmatter(raw);
    assert.equal(parsed.hasFrontmatter, false);
    assert.equal(parsed.body, raw);
  });

  it("does not strip content when a leading --- has no closing delimiter", () => {
    const raw = "---\ntitle: Unclosed\n\nStill body\n";
    const parsed = parseFrontmatter(raw);
    assert.equal(parsed.hasFrontmatter, false);
    assert.equal(parsed.body, raw);
  });
});

describe("Portal docs-helpers: frontmatter H1 and zero-network <picture> parsing", () => {
  it("strips frontmatter and synthesizes H1 when body omits # H1 (zero <hr> leakage)", () => {
    const raw = [
      "---",
      "title: Install Thermite",
      "description: Fresh Linux install",
      "---",
      "",
      "One command sets up Control.",
      "",
      "## Optional preflight check",
    ].join("\n");

    const blocks = parseMarkdownBlocks(raw);
    assert.equal(blocks.filter((b) => b.kind === "hr").length, 0);
    assert.equal(blocks[0]?.kind, "heading");
    if (blocks[0]?.kind === "heading") {
      assert.equal(blocks[0].level, 1);
      assert.equal(blocks[0].text, "Install Thermite");
      assert.equal(blocks[0].id, "install-thermite");
    }
    assert.equal(blocks[1]?.kind, "paragraph");
    assert.equal(blocks[2]?.kind, "heading");

    const headings = extractHeadings(raw);
    assert.deepEqual(
      headings.map((h) => [h.level, h.id, h.text]),
      [
        [1, "install-thermite", "Install Thermite"],
        [2, "optional-preflight-check", "Optional preflight check"],
      ],
    );
  });

  it("does not duplicate H1 when body already contains # H1", () => {
    const withFm = "---\ntitle: Thermite\n---\n\n# Thermite\n\nIntro paragraph.\n";
    const withFmBlocks = parseMarkdownBlocks(withFm);
    assert.equal(withFmBlocks.filter((b) => b.kind === "heading" && b.level === 1).length, 1);

    const plainReadme = "# Thermite\n\nIntro paragraph.\n";
    const plainBlocks = parseMarkdownBlocks(plainReadme, { fallbackTitle: "Thermite" });
    assert.equal(plainBlocks.filter((b) => b.kind === "heading" && b.level === 1).length, 1);
  });

  it("synthesizes H1 from fallbackTitle when content was pre-stripped by virtual module", () => {
    const preStripped = "One command sets up Control.\n\n## Open Control\n";
    const blocks = parseMarkdownBlocks(preStripped, { fallbackTitle: "Install Thermite" });
    assert.equal(blocks[0]?.kind, "heading");
    if (blocks[0]?.kind === "heading") {
      assert.equal(blocks[0].level, 1);
      assert.equal(blocks[0].text, "Install Thermite");
    }
  });

  it("parses multi-line and single-line <picture> blocks into zero-network picture blocks", () => {
    const md = [
      "# Overview",
      "",
      "Intro paragraph before picture.",
      "<picture>",
      '  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/home-dark.webp" />',
      '  <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/home-light.webp" />',
      '  <img alt="Thermite Morning Desk &amp; Home" src="docs/assets/screenshots/home-light.webp" />',
      "</picture>",
      "",
      '<picture><source media="(prefers-color-scheme: dark)" srcset="../assets/a-dark.webp"><img src="../assets/a-light.webp" alt=\'Single line "Cobalt" theme\'></picture>',
      "",
      "After picture.",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const pictures = blocks.filter((b) => b.kind === "picture");
    assert.equal(pictures.length, 2);
    assert.deepEqual(
      pictures.map((p) => ({ alt: p.alt, src: p.src })),
      [
        {
          alt: "Thermite Morning Desk & Home",
          src: "docs/assets/screenshots/home-light.webp",
        },
        {
          alt: 'Single line "Cobalt" theme',
          src: "../assets/a-light.webp",
        },
      ],
    );

    // Ensure no literal <picture> or <source> HTML leaked into paragraph blocks.
    for (const block of blocks) {
      if (block.kind === "paragraph") {
        assert.doesNotMatch(block.raw, /<\/?(?:picture|source|img)\b/i);
      }
    }
  });

  it("falls back to 'Image' when <picture> omits alt and returns null for non-picture HTML", () => {
    assert.deepEqual(extractPictureBadge('<picture><img src="shot.webp" /></picture>'), {
      alt: "Image",
      src: "shot.webp",
    });
    assert.equal(extractPictureBadge("<div>not a picture</div>"), null);
  });
});

describe("Portal docs-helpers: createDocLinkResolver, aliases, and manifest ordering", () => {
  const samplePages: readonly DocPage[] = [
    {
      slug: "overview",
      title: "Overview",
      section: "Tutorials",
      repoPath: "README.md",
      format: "markdown",
      content: "# Thermite",
    },
    {
      slug: "quickstart",
      aliases: ["install"],
      title: "Quickstart & Operator Guide",
      section: "Tutorials",
      repoPath: "docs/v1-quickstart.md",
      format: "markdown",
      content: "# Quickstart",
    },
    {
      slug: "create-a-campaign",
      title: "Create a Campaign",
      section: "How-to",
      repoPath: "docs/how-to/create-a-campaign.md",
      websiteSlug: "how-to/create-a-campaign",
      format: "markdown",
      content: "Campaign guide",
    },
    {
      slug: "api-mcp-cli",
      title: "API, MCP & CLI Reference",
      section: "Reference",
      repoPath: "docs/reference/api-mcp-cli.md",
      format: "markdown",
      content: "# API Reference",
    },
    {
      slug: "judging",
      title: "Judging & Statistics",
      section: "Explanation",
      repoPath: "docs/explanation/judging-and-statistics.md",
      websiteSlug: "explanation/judging-and-statistics",
      format: "markdown",
      content: "Judge stats",
    },
    {
      slug: "plugin-knowledge-pdf",
      aliases: ["plugin-knowledge-ingest-pdf"],
      title: "PDF Ingestion",
      section: "Plugins",
      repoPath: "plugins/knowledge-ingest-pdf/README.md",
      format: "markdown",
      content: "# PDF",
    },
  ];

  const resolveLink = createDocLinkResolver(samplePages);

  it("resolves relative .md repo paths and directory READMEs while preserving anchors", () => {
    assert.deepEqual(
      resolveLink(
        "docs/how-to/create-a-campaign.md",
        "../explanation/judging-and-statistics.md#held-out",
      ),
      { kind: "doc", slug: "judging", hash: "held-out" },
    );
    assert.deepEqual(resolveLink("README.md", "docs/reference/api-mcp-cli.md#runs"), {
      kind: "doc",
      slug: "api-mcp-cli",
      hash: "runs",
    });
    assert.deepEqual(resolveLink("README.md", "plugins/knowledge-ingest-pdf"), {
      kind: "doc",
      slug: "plugin-knowledge-pdf",
    });
  });

  it("resolves /docs/<slug>, aliases, websiteSlug, and #/docs/<alias> to canonical slugs", () => {
    assert.deepEqual(resolveLink("README.md", "/docs/install"), {
      kind: "doc",
      slug: "quickstart",
    });
    assert.deepEqual(resolveLink("README.md", "/docs/install#preflight"), {
      kind: "doc",
      slug: "quickstart",
      hash: "preflight",
    });
    assert.deepEqual(resolveLink("README.md", "/docs/tutorials/install/#open-control"), {
      kind: "doc",
      slug: "quickstart",
      hash: "open-control",
    });
    assert.deepEqual(resolveLink("README.md", "/docs/how-to/create-a-campaign/"), {
      kind: "doc",
      slug: "create-a-campaign",
    });
    assert.deepEqual(resolveLink("README.md", "#/docs/plugin-knowledge-ingest-pdf#usage"), {
      kind: "doc",
      slug: "plugin-knowledge-pdf",
      hash: "usage",
    });
    assert.deepEqual(resolveLink("README.md", "/docs/"), {
      kind: "doc",
      slug: "overview",
    });
  });

  it("resolves /api/<group>/<action> and #/api/... straight to the interactive API tester", () => {
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/runs/list"), {
      kind: "portal",
      view: "api",
      target: "runs.list",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/runs/update-campaign/"), {
      kind: "portal",
      view: "api",
      target: "runs.update_campaign",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/llm-requests/list/"), {
      kind: "portal",
      view: "api",
      target: "llm_requests.list",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/ml/models/list/"), {
      kind: "portal",
      view: "api",
      target: "ml.models.list",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/runs/runs.list"), {
      kind: "portal",
      view: "api",
      target: "runs.list",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/#runs"), {
      kind: "portal",
      view: "api",
      target: "runs",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/"), {
      kind: "portal",
      view: "api",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "#/api/action:runs.list"), {
      kind: "portal",
      view: "api",
      target: "action:runs.list",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/cli/"), {
      kind: "doc",
      slug: "api-mcp-cli",
    });
    assert.deepEqual(resolveLink("docs/v1-quickstart.md", "/api/openapi.json"), {
      kind: "repo-file",
      repoPath: "api/openapi.json",
    });
  });

  it("handles anchors, external URLs, MCP tab, and blocks unsafe URI schemes", () => {
    assert.deepEqual(resolveLink("README.md", "#install"), { kind: "anchor", hash: "install" });
    assert.deepEqual(resolveLink("README.md", "#/mcp"), { kind: "portal", view: "mcp" });
    assert.deepEqual(resolveLink("README.md", "https://usethermite.com"), {
      kind: "external",
      href: "https://usethermite.com",
    });
    assert.deepEqual(resolveLink("README.md", "javascript:alert(1)"), {
      kind: "repo-file",
      repoPath: "javascript:alert(1)",
    });
    assert.equal(buildDocHash("overview"), "#/docs");
    assert.equal(buildDocHash("install"), "#/docs/install");
    assert.equal(buildDocHash("install", "step-1"), "#/docs/install#step-1");
    assert.equal(slugifyHeading("API, MCP & CLI (`v1`)"), "api-mcp--cli-v1");
    assert.equal(slugifyHeading("`llm_requests`"), "llm_requests");
    assert.equal(slugifyHeading("`hill_climb`"), "hill_climb");
    assert.equal(slugifyHeading("`model_not_found`"), "model_not_found");
  });

  it("strips thermite-validate, extracts title labels from code fences, preserves mermaid lang, and ignores data-src/data-alt", () => {
    const md = [
      "```yaml thermite-validate",
      "name: demo",
      "```",
      "",
      '```yaml title="thermite.yaml"',
      "name: titled",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      '<picture><img data-src="wrong.webp" src="right.webp" data-alt="Wrong" alt="Right" /></picture>',
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const codeBlocks = blocks.filter((b) => b.kind === "code");
    assert.equal(codeBlocks.length, 3);
    assert.equal(codeBlocks[0]?.lang, "yaml");
    assert.equal(codeBlocks[0]?.label, undefined);
    assert.equal(codeBlocks[1]?.lang, "yaml");
    assert.equal(codeBlocks[1]?.label, "thermite.yaml");
    assert.equal(codeBlocks[2]?.lang, "mermaid");
    assert.equal(codeBlocks[2]?.label, undefined);

    const pic = blocks.find((b) => b.kind === "picture");
    assert.ok(pic && pic.kind === "picture");
    assert.equal(pic.src, "right.webp");
    assert.equal(pic.alt, "Right");
  });

  it("orders sidebar sections from DOCS_MANIFEST_SECTIONS and omits empty sections", () => {
    const idx = indexDocPages(samplePages);
    assert.deepEqual(idx.sections, ["Tutorials", "How-to", "Reference", "Explanation", "Plugins"]);
  });

  it("validates real repo docs/manifest.json portal entries on disk", () => {
    const manifestPath = resolve(REPO_ROOT, "docs/manifest.json");
    const manifest = DocsManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    const portalEntries = manifest.entries.filter((e) => e.surfaces.includes("portal"));
    assert.ok(portalEntries.length >= 25, "Expected portal entries in docs/manifest.json");

    for (const entry of portalEntries) {
      assert.ok(
        existsSync(resolve(REPO_ROOT, entry.repoPath)),
        `Manifest portal repoPath missing on disk: ${entry.repoPath}`,
      );
    }

    const pages: DocPage[] = portalEntries.map((entry) => ({
      slug: entry.slug,
      ...(entry.aliases ? { aliases: entry.aliases } : {}),
      title: entry.title,
      ...(entry.description ? { description: entry.description } : {}),
      section: entry.section,
      repoPath: entry.repoPath,
      format: entry.format === "text" ? "text" : "markdown",
      content: "",
    }));
    const idx = indexDocPages(pages);
    assert.ok(idx.bySlug.get("install"), "Alias 'install' must resolve in docs/manifest.json");
    assert.equal(
      idx.bySlug.get("plugin-knowledge-ingest-pdf")?.slug,
      "plugin-knowledge-pdf",
      "Alias 'plugin-knowledge-ingest-pdf' must resolve to canonical slug",
    );
    // Every returned section must follow canonical DOCS_MANIFEST_SECTIONS order.
    const orderPositions = idx.sections.map((s) => DOCS_MANIFEST_SECTIONS.indexOf(s));
    assert.deepEqual(
      orderPositions,
      [...orderPositions].sort((a, b) => a - b),
    );
  });
});

describe("Portal API Reference: 21 core groups vs true plugins", () => {
  const SIX_PREVIOUSLY_MISLABELED = [
    "logs",
    "llm_requests",
    "ideas",
    "templates",
    "explorer",
    "analytics",
  ] as const;

  it("never labels any of the 21 core API groups (incl. the 6 previously broken + system) as (Plugin)", () => {
    assert.equal(API_RESOURCE_GROUPS.length, 21);

    // 1. Live catalog.groups with 21 core + 3 plugins
    const liveGroups: readonly CatalogGroupEntry[] = [
      ...API_RESOURCE_GROUPS.map((g) => ({ id: g.id, label: g.label, core: true })),
      { id: "thermy", label: "Thermy", core: false },
      { id: "git-sync", label: "Git Sync", core: false },
      { id: "notebooks", label: "Notebooks", core: false },
    ];
    const resolvedLive = resolvePortalGroupMeta(liveGroups);
    const byId = new Map(resolvedLive.map((g) => [g.id, g]));

    for (const coreGroup of API_RESOURCE_GROUPS) {
      const entry = byId.get(coreGroup.id);
      assert.ok(entry, `Missing core group ${coreGroup.id}`);
      assert.equal(entry.core, true, `${coreGroup.id} must have core: true`);
      assert.equal(entry.displayLabel, coreGroup.label);
      assert.doesNotMatch(entry.displayLabel, /\(Plugin\)/);
    }

    for (const id of SIX_PREVIOUSLY_MISLABELED) {
      const entry = byId.get(id);
      assert.ok(entry);
      assert.equal(entry.core, true);
      assert.doesNotMatch(entry.displayLabel, /\(Plugin\)/);
    }

    assert.equal(byId.get("thermy")?.core, false);
    assert.equal(byId.get("thermy")?.displayLabel, "Thermy (Plugin)");
    assert.equal(byId.get("git-sync")?.core, false);
    assert.equal(byId.get("git-sync")?.displayLabel, "Git Sync (Plugin)");
    assert.equal(byId.get("notebooks")?.displayLabel, "Notebooks (Plugin)");

    // 2. Fallback when catalogGroups is omitted + extra plugin groups passed from actions
    const resolvedFallback = resolvePortalGroupMeta(undefined, ["logs", "system", "skills-mcp"]);
    const fallbackById = new Map(resolvedFallback.map((g) => [g.id, g]));
    assert.equal(fallbackById.get("logs")?.displayLabel, "Logs");
    assert.equal(fallbackById.get("llm_requests")?.displayLabel, "LLM Requests");
    assert.equal(fallbackById.get("system")?.displayLabel, "System");
    assert.equal(fallbackById.get("skills-mcp")?.core, false);
    assert.equal(fallbackById.get("skills-mcp")?.displayLabel, "Skills Mcp (Plugin)");

    // 3. Even if a stale payload mislabels a core group as core: false, core map wins
    const staleResolved = resolvePortalGroupMeta([{ id: "logs", label: "Logs", core: false }]);
    assert.equal(staleResolved[0]?.core, true);
    assert.equal(staleResolved[0]?.displayLabel, "Logs");
  });

  it("resolves /api/<group>/<action> targets against live PortalItem entries", () => {
    const mockCatalog: ApiCatalog = {
      version: "1.0.0-alpha.0",
      groups: [
        ...API_RESOURCE_GROUPS.map((g) => ({ id: g.id, label: g.label, core: true })),
        { id: "git-sync", label: "Git Sync", core: false },
      ],
      specialEndpoints: [
        {
          id: "auth.login",
          method: "POST",
          path: "/v1/auth/login",
          group: "auth",
          summary: "Login",
          auth: "none",
          mcpCovered: false,
          reason: "Auth",
          tryable: true,
        },
      ],
      actions: [
        {
          name: "runs.update_campaign",
          group: "runs",
          summary: "Update campaign",
          capability: "runs:write",
          idempotent: false,
          http: { method: "PATCH", path: "/v1/runs/:runId/campaign", pathParams: ["runId"] },
          mcp: { exposed: true, tool: "runs_update_campaign", readOnly: false, destructive: false },
          cli: { command: "runs update-campaign" },
          inputSchema: {},
          outputSchema: {},
          exampleInput: {},
          policyCoverage: {
            viewer: false,
            operator: true,
            autonomous_delegate: true,
            owner: true,
            run_worker: false,
            run_advisor: false,
          },
        },
        {
          name: "llm_requests.list",
          group: "llm_requests",
          summary: "List LLM requests",
          capability: "runs:read",
          idempotent: true,
          http: { method: "GET", path: "/v1/llm-requests", pathParams: [] },
          mcp: { exposed: true, tool: "llm_requests_list", readOnly: true, destructive: false },
          cli: { command: "llm-requests list" },
          inputSchema: {},
          outputSchema: {},
          exampleInput: {},
          policyCoverage: {
            viewer: true,
            operator: true,
            autonomous_delegate: true,
            owner: true,
            run_worker: false,
            run_advisor: false,
          },
        },
        {
          name: "git-sync.sync_now",
          group: "git-sync",
          summary: "Sync git remote",
          capability: "runs:write",
          idempotent: false,
          http: { method: "POST", path: "/v1/plugins/git-sync/sync", pathParams: [] },
          mcp: { exposed: true, tool: "git_sync_sync_now", readOnly: false, destructive: false },
          cli: { command: "plugin call git-sync.sync_now" },
          inputSchema: {},
          outputSchema: {},
          exampleInput: {},
          policyCoverage: {
            viewer: false,
            operator: true,
            autonomous_delegate: true,
            owner: true,
            run_worker: false,
            run_advisor: false,
          },
        },
      ],
      summary: {
        totalActions: 3,
        mcpExposedCount: 3,
        nonMcpEndpoints: 1,
        byProfile: {
          viewer: 1,
          operator: 3,
          autonomous_delegate: 3,
          owner: 3,
          run_worker: 0,
          run_advisor: 0,
        },
      },
    };

    const items = allCatalogItems(mockCatalog);
    assert.equal(
      resolvePortalApiItemKey(items, "runs.update_campaign"),
      "action:runs.update_campaign",
    );
    assert.equal(
      resolvePortalApiItemKey(items, "runs/update-campaign"),
      "action:runs.update_campaign",
    );
    assert.equal(resolvePortalApiItemKey(items, "llm_requests.list"), "action:llm_requests.list");
    assert.equal(resolvePortalApiItemKey(items, "llm-requests/list"), "action:llm_requests.list");
    assert.equal(resolvePortalApiItemKey(items, "git-sync.sync_now"), "action:git-sync.sync_now");
    assert.equal(resolvePortalApiItemKey(items, "git_sync.sync_now"), "action:git-sync.sync_now");
    assert.equal(resolvePortalApiItemKey(items, "runs"), "action:runs.update_campaign");
    assert.equal(resolvePortalApiItemKey(items, "auth.login"), "special:auth.login");
    assert.equal(
      resolvePortalApiItemKey(items, "action:llm_requests.list"),
      "action:llm_requests.list",
    );
  });
});

describe("Portal source contracts and mockup isolation", () => {
  it("removes hardcoded '35/35' fallback and updates hero card link to 'install'", () => {
    const docsViewSrc = readFileSync(resolve(UI_DIR, "src/portal/DocsView.tsx"), "utf8");
    assert.doesNotMatch(docsViewSrc, /35\/35/);
    assert.match(docsViewSrc, /buildDocHash\("install"\)/);
    assert.match(docsViewSrc, /onSelectDoc\("install"\)/);
  });

  it("loads portal docs via virtual:thermite-portal-docs with zero cross-package ?raw imports", () => {
    const catalogSrc = readFileSync(resolve(UI_DIR, "src/portal/docs-catalog.ts"), "utf8");
    assert.match(catalogSrc, /from\s+"virtual:thermite-portal-docs"/);
    assert.doesNotMatch(catalogSrc, /\?raw/);
  });

  it("never registers thermitePortalDocs in vite.mockup.config.ts", () => {
    const mockupCfg = readFileSync(resolve(UI_DIR, "vite.mockup.config.ts"), "utf8");
    assert.doesNotMatch(mockupCfg, /thermitePortalDocs|virtual:thermite-portal-docs/);
  });

  it("removes hardcoded GROUP_META from portal types.ts", () => {
    const typesSrc = readFileSync(resolve(UI_DIR, "src/portal/types.ts"), "utf8");
    assert.doesNotMatch(typesSrc, /\bconst\s+GROUP_META\b/);
  });
});
