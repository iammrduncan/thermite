import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";
import starlightPageActions from "starlight-page-actions";
import starlightSidebarTopics from "starlight-sidebar-topics";
import { expressiveCodeMermaid } from "./src/expressive-code-mermaid.mjs";

const site = "https://usethermite.com";
const description =
  "Autonomous research on any hardware. Run experiments, check results and keep a record of the evidence with Thermite.";

const HOW_TO_TASK_GROUPS = [
  {
    label: "Campaigns & runs",
    slugs: [
      "create-a-campaign",
      "steer-and-edit-a-run",
      "review-attempts-ideas-and-holds",
      "use-thermy-and-pages",
      "connect-git-and-deliver-champions",
    ],
  },
  {
    label: "Compute & models",
    slugs: [
      "add-a-runner",
      "allocate-compute-and-gpu-pools",
      "configure-models-and-providers",
      "configure-runtimes-and-artifacts",
    ],
  },
  {
    label: "Data, tools & plugins",
    slugs: [
      "use-knowledge-and-web-research",
      "explore-logs-and-dashboards",
      "run-notebooks",
      "manage-plugins-and-themes",
      "use-cloud-and-hardware-plugins",
      "author-a-plugin",
    ],
  },
  {
    label: "Security & operations",
    slugs: [
      "manage-tokens-and-mcp",
      "operate-nats-and-airgapped",
      "backup-update-and-operate",
      "troubleshoot",
      "develop-from-source",
    ],
  },
];

const CORE_API_SIDEBAR_GROUPS = [
  { dir: "campaigns", label: "Campaigns" },
  { dir: "runs", label: "Runs" },
  { dir: "ideas", label: "Ideas" },
  { dir: "attempts", label: "Attempts" },
  { dir: "promotions", label: "Promotions" },
  { dir: "events", label: "Events" },
  { dir: "logs", label: "Logs" },
  { dir: "llm-requests", label: "LLM Requests" },
  { dir: "explorer", label: "Explorer" },
  { dir: "analytics", label: "Analytics" },
  { dir: "needs", label: "Needs" },
  { dir: "machines", label: "Machines" },
  { dir: "kb", label: "Knowledge" },
  { dir: "settings", label: "Settings" },
  { dir: "providers", label: "Providers" },
  { dir: "tokens", label: "Tokens" },
  { dir: "plugins", label: "Plugins" },
  { dir: "terminal", label: "Terminal" },
  { dir: "samples", label: "Samples" },
  { dir: "templates", label: "Templates" },
  { dir: "system", label: "System" },
];

const BUNDLED_PLUGIN_API_GROUPS = [
  { dir: "thermy", label: "Thermy" },
  { dir: "notebooks", label: "Notebooks" },
  { dir: "nats", label: "NATS Bus" },
  { dir: "web", label: "Web Research" },
  { dir: "dashboards", label: "Dashboards" },
  { dir: "git-sync", label: "Git Sync" },
];

function docStarlightSlug(entry) {
  const raw = entry.websiteSlug ?? entry.slug;
  if (raw === "" || raw === "index" || entry.repoPath === "docs/index.md") return "docs";
  return `docs/${raw.replace(/^\/+|\/+$/g, "")}`;
}

function buildDocsSidebarFromManifest() {
  const manifestPath = resolve("../../docs/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const websiteEntries = manifest.entries
    .filter((entry) => Array.isArray(entry.surfaces) && entry.surfaces.includes("website"))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));

  const tutorials = [];
  const howToBySlug = new Map();
  const howToOrdered = [];
  const reference = [];
  const explanation = [];
  let hasIndex = false;

  for (const entry of websiteEntries) {
    const slug = docStarlightSlug(entry);
    if (slug === "docs") {
      hasIndex = true;
      continue;
    }
    if (entry.section === "Tutorials") {
      tutorials.push(slug);
    } else if (entry.section === "How-to") {
      howToBySlug.set(entry.slug, slug);
      howToOrdered.push(entry);
    } else if (entry.section === "Reference") {
      reference.push(slug);
    } else if (entry.section === "Explanation") {
      explanation.push(slug);
    }
  }

  const assignedHowTo = new Set();
  const howToGroups = [];
  for (const group of HOW_TO_TASK_GROUPS) {
    const items = [];
    for (const manifestSlug of group.slugs) {
      const target = howToBySlug.get(manifestSlug);
      if (target) {
        items.push(target);
        assignedHowTo.add(manifestSlug);
      }
    }
    if (items.length > 0) {
      howToGroups.push({ label: group.label, items });
    }
  }
  const ungroupedHowTo = howToOrdered
    .filter((entry) => !assignedHowTo.has(entry.slug))
    .map((entry) => docStarlightSlug(entry));
  if (ungroupedHowTo.length > 0) {
    howToGroups.push({ label: "More guides", items: ungroupedHowTo });
  }

  const sidebar = [];
  if (hasIndex) sidebar.push({ label: "Start here", slug: "docs" });
  if (tutorials.length > 0) sidebar.push({ label: "Tutorials", items: tutorials });
  if (howToGroups.length > 0) sidebar.push({ label: "How-to guides", items: howToGroups });
  if (reference.length > 0) sidebar.push({ label: "Reference", items: reference });
  if (explanation.length > 0) sidebar.push({ label: "Explanation", items: explanation });
  sidebar.push({ label: "Plugins catalog", link: "/plugins/" });
  return sidebar;
}

function buildApiSidebar() {
  const apiContentDir = resolve("./src/content/docs/api");
  const existingDirs = new Set(
    existsSync(apiContentDir)
      ? readdirSync(apiContentDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      : [],
  );

  const items = [
    { label: "Overview", slug: "api" },
    { label: "Auth & Protocols", slug: "api/authentication-and-protocols" },
    { label: "CLI & Host Commands", slug: "api/cli" },
  ];

  const seenDirs = new Set();
  const coreItems = [];
  for (const grp of CORE_API_SIDEBAR_GROUPS) {
    if (!existingDirs.has(grp.dir)) continue;
    seenDirs.add(grp.dir);
    coreItems.push({
      label: grp.label,
      collapsed: true,
      items: [{ autogenerate: { directory: `api/${grp.dir}` } }],
    });
  }
  if (coreItems.length > 0) {
    items.push({ label: "Core API", items: coreItems });
  }

  const bundledItems = [];
  for (const grp of BUNDLED_PLUGIN_API_GROUPS) {
    if (!existingDirs.has(grp.dir)) continue;
    seenDirs.add(grp.dir);
    bundledItems.push({
      label: grp.label,
      collapsed: true,
      items: [{ autogenerate: { directory: `api/${grp.dir}` } }],
    });
  }
  for (const dir of [...existingDirs].filter((d) => !seenDirs.has(d)).sort()) {
    bundledItems.push({
      label: dir,
      collapsed: true,
      items: [{ autogenerate: { directory: `api/${dir}` } }],
    });
  }
  if (bundledItems.length > 0) {
    items.push({ label: "Bundled Plugins", items: bundledItems });
  }

  return items;
}

const docs = buildDocsSidebarFromManifest();
const apiSidebar = buildApiSidebar();

export default defineConfig({
  site,
  outDir: "../../out",
  trailingSlash: "always",
  // Keep Starlight <=0.42 specificity so docs.css overrides of third-party unlayered
  // plugin styles (e.g. starlight-page-actions PageTitle) keep winning at 390px.
  scopedStyleStrategy: "where",
  integrations: [
    starlight({
      title: "Thermite",
      description,
      favicon: "/favicon.svg",
      head: [
        {
          tag: "script",
          attrs: {
            src: "https://cdn.usefathom.com/script.js",
            "data-site": "RNENIVAD",
            "data-included-domains": "usethermite.com",
            defer: true,
          },
        },
      ],
      social: [
        {
          icon: "github",
          label: "Thermite on GitHub",
          href: "https://github.com/iammrduncan/thermite",
        },
        {
          icon: "discord",
          label: "Thermite on Discord",
          href: "https://discord.gg/3Qs2uejUf9",
        },
      ],
      customCss: ["@fontsource-variable/geist", "./src/styles/docs.css"],
      components: {
        Head: "./src/components/Head.astro",
        ThemeProvider: "./src/components/Light.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        PageTitle: "./src/components/PageTitle.astro",
      },
      expressiveCode: {
        themes: ["github-light-default"],
        plugins: [expressiveCodeMermaid()],
      },
      plugins: [
        starlightSidebarTopics([
          { label: "Docs", link: "/docs/", icon: "open-book", items: docs },
          {
            label: "API",
            link: "/api/",
            icon: "laptop",
            items: apiSidebar,
          },
        ]),
        starlightPageActions({ actions: { chatgpt: true, claude: true, markdown: true } }),
        starlightLlmsTxt({
          projectName: "Thermite",
          description,
          details: `For installation, see [agent setup](${site}/agent-setup.txt).`,
          exclude: ["api/*/*"],
          customSets: [
            {
              label: "Docs",
              paths: ["docs/**"],
              description: "Setup, campaign guides and reference",
            },
            { label: "API", paths: ["api/**"], description: "REST, MCP and CLI actions" },
          ],
        }),
        starlightLinksValidator({
          errorOnLocalLinks: false,
          exclude: [
            "/",
            "/#example",
            "/thermy/",
            "/studies/**",
            "/pricing/",
            "/examples/",
            "/examples/**",
            "/plugins/",
            "/plugins/**",
            "/llms*.txt",
            "/_llms-txt/**",
            "/agent-setup.txt",
            "/setup.sh",
            "/join.sh",
            "/releases.json",
            "/api/openapi.json",
            "/api/catalog.json",
          ],
        }),
      ],
    }),
  ],
});
