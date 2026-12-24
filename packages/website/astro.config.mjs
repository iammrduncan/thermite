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
const docs = [
  { label: "Start here", slug: "docs" },
  { label: "Tutorials", items: ["docs/tutorials/install", "docs/tutorials/first-campaign"] },
  {
    label: "How-to guides",
    items: [
      "docs/how-to/create-a-campaign",
      "docs/how-to/use-thermy-and-pages",
      "docs/how-to/steer-and-edit-a-run",
      "docs/how-to/add-a-runner",
      "docs/how-to/configure-models-and-providers",
      "docs/how-to/configure-runtimes-and-artifacts",
      "docs/how-to/use-knowledge-and-web-research",
      "docs/how-to/explore-logs-and-dashboards",
      "docs/how-to/run-notebooks",
      "docs/how-to/manage-plugins-and-themes",
      "docs/how-to/author-a-plugin",
      "docs/how-to/backup-update-and-operate",
      "docs/how-to/troubleshoot",
      "docs/how-to/develop-from-source",
    ],
  },
  {
    label: "Reference",
    items: [
      "docs/reference/campaign-yaml",
      "docs/reference/configuration-and-env",
      "docs/reference/plugin-api-and-slots",
      "docs/reference/docs-for-ai",
      "docs/changelog",
    ],
  },
  {
    label: "Explanation",
    items: [
      "docs/explanation/architecture",
      "docs/explanation/campaign-modes",
      "docs/explanation/judging-and-statistics",
      "docs/explanation/security-and-isolation",
      "docs/explanation/open-core-and-plugins",
    ],
  },
];
export default defineConfig({
  site,
  outDir: "../../out",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "Thermite",
      description,
      favicon: "/favicon.svg",
      social: [
        {
          icon: "github",
          label: "Thermite on GitHub",
          href: "https://github.com/iammrduncan/thermite",
        },
      ],
      customCss: ["@fontsource-variable/geist", "./src/styles/docs.css"],
      components: {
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
            items: [{ autogenerate: { directory: "api", collapsed: true } }],
          },
        ]),
        starlightPageActions({ actions: { chatgpt: true, claude: true, markdown: true } }),
        starlightLlmsTxt({
          projectName: "Thermite",
          description,
          details: `For installation, see [agent setup](${site}/agent-setup.txt).`,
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
