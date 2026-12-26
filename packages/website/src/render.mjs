import { existsSync, readFileSync } from "node:fs";
import { pluginIconSpec } from "@iammrduncan/magnesium/parts";
import { briefs, examples, filename, modes, projects } from "./briefs.mjs";
import { cases, study } from "./case-studies.mjs";
import {
  features,
  permissions,
  planInfo,
  playbooks,
  priceQuestions,
  pricing,
  selfHostedFacts,
  thermy,
} from "./marketing.mjs";
import { climbPoints, icon, meter, sparkRuns, walkthroughs } from "./shared.mjs";

const rawPlugins = JSON.parse(readFileSync("../../plugins/registry.json", "utf8")).plugins;
const commercialCatalog = JSON.parse(readFileSync("../../plugins/commercial.json", "utf8")).plugins;
const commercialByName = new Map(commercialCatalog.map((item) => [item.name, item]));
const stagedPluginsCandidates = [
  "dist/plugins-staged.json",
  new URL("../dist/plugins-staged.json", import.meta.url),
];
const stagedPluginsSource = stagedPluginsCandidates.find((p) => existsSync(p));
const stagedPlugins = stagedPluginsSource
  ? JSON.parse(readFileSync(stagedPluginsSource, "utf8")).plugins || {}
  : {};
const pluginRank = (p) => (p.bundled ? 0 : p.tier === "pro" ? 2 : p.tier === "enterprise" ? 3 : 1);
const plugins = [...rawPlugins].sort(
  (a, b) => pluginRank(a) - pluginRank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
);
const rawReleaseVersion =
  JSON.parse(readFileSync("../../releases.json", "utf8")).latest ||
  JSON.parse(readFileSync("../../package.json", "utf8")).version ||
  "1.0.0";
export const THERMITE_VERSION_LABEL = rawReleaseVersion.startsWith("v")
  ? rawReleaseVersion
  : `v${rawReleaseVersion}`;
export const THERMITE_REPO_REF = process.env.THERMITE_REPO_REF?.trim() || "main";
const source = "https://github.com/iammrduncan/thermite";
const families = [
  [
    "examples",
    "Examples",
    `Choose a brief for setup instructions, checks and a worked example. ${examples.length} include YAML you can adapt.`,
  ],
  [
    "plugins",
    "Plugins",
    "Extend Thermite with zero idle cost when disabled. Ships with 6 bundled core plugins, 14 open-source Community plugins, and optional self-hosted Pro and Enterprise extensions.",
  ],
].map(([key, title, lead]) => ({ key, title, lead, path: `/${key}/` }));
const catalogue = [
  ...plugins.map((p) => ({
    key: `plugins/${p.name}`,
    title: p.name,
    path: `/plugins/${p.name}/`,
    lead: p.description,
    item: p,
  })),
];

const home = {
  key: "home",
  title: "Autonomous research on any hardware",
  path: "/",
  lead: "Give AI agents a question, a target or a metric. Run experiments on your own hardware and check the evidence behind every result.",
};
export const pages = [home, thermy, pricing, ...cases, ...families, ...briefs, ...catalogue];
const resources = [
  {
    key: "pluginsGuide",
    path: "/docs/how-to/manage-plugins-and-themes/",
    title: "Check installed plugins",
  },
  { key: "docs", path: "/docs/", title: "Documentation" },
  { key: "api", path: "/api/", title: "API" },
  { key: "api/plugins.list", path: "/api/plugins/list/", title: "api/plugins.list" },
  { key: "files", path: "/docs/reference/docs-for-ai/", title: "Docs for AI" },
  { key: "reference", path: "/api/", title: "reference" },
  { key: "changelog", path: "/docs/changelog/", title: "Changelog" },
  { key: "install", path: "/docs/tutorials/install/", title: "Install Thermite" },
  { key: "start", path: "/docs/tutorials/first-campaign/", title: "Your first campaign" },
  { key: "repo", path: "/docs/how-to/create-a-campaign/", title: "Use your own repository" },
  { key: "runner", path: "/docs/how-to/add-a-runner/", title: "Add a runner" },
  { key: "backup", path: "/docs/how-to/backup-update-and-operate/", title: "Back up and restore" },
  { key: "manifest", path: "/docs/reference/campaign-yaml/", title: "Campaign YAML" },
  { key: "judging", path: "/docs/explanation/judging-and-statistics/", title: "How judging works" },
  { key: "modes", path: "/docs/explanation/campaign-modes/", title: "Campaign modes" },
  {
    key: "security",
    path: "/docs/explanation/security-and-isolation/",
    title: "Security and isolation model",
  },
  {
    key: "openCore",
    path: "/docs/explanation/open-core-and-plugins/",
    title: "Open-core and plugin boundaries",
  },
];
const byKey = (key) => [...pages, ...resources].find((p) => p.key === key);
const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const inline = (s) =>
  esc(s)
    .replace(
      /\[([^\]]+)\]\(((?:\/|#)[^)\s]+)\)/g,
      (_m, label, href) => `<a class="link" href="${href}">${label}</a>`,
    )
    .replace(/¶([^¶]+)¶/g, "<code>$1</code>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
const title = (p, extra = "") =>
  `<div class="intro">${extra}<h1>${esc(p.title)}</h1><p>${esc(p.lead)}</p></div>`;
const copyIcon = icon("M9 9h11v12H9zM5 16H4V3h11v2", 16);
const searchIcon = icon("M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0m-2 6 6 6", 16);
const arrow = icon("M6 9l6 6 6-6", 15);
const task = (key, label) =>
  `<a class="link" href="${byKey(key).path}">${label || byKey(key).title} →</a>`;
const snippet = (label, text) =>
  `<div class="snippet"><div class="row">${label}<button class="row push" data-copy="code">${copyIcon} Copy</button></div><pre tabindex="0"><code>${esc(text)}</code></pre></div>`;

const isCommercialPlugin = (p) => p.tier === "pro" || p.tier === "enterprise";
const pluginTierKey = (p) =>
  p.bundled
    ? "bundled"
    : p.tier === "pro"
      ? "pro"
      : p.tier === "enterprise"
        ? "enterprise"
        : "community";
const pluginFilterKinds = (p) =>
  p.bundled
    ? "bundled community"
    : p.tier === "pro"
      ? "pro"
      : p.tier === "enterprise"
        ? "enterprise"
        : "community";
const pluginTierLabel = (p) =>
  p.tier === "pro"
    ? "Pro"
    : p.tier === "enterprise"
      ? "Enterprise"
      : p.license === "MIT"
        ? "Community (MIT)"
        : "Community (Apache 2.0)";
const pluginDistributionLabel = (p) => (p.bundled ? "Bundled" : "Optional");
const distribution = (p) =>
  p.bundled
    ? "Bundled · Apache 2.0"
    : p.tier === "pro"
      ? "Pro · Self-hosted"
      : p.tier === "enterprise"
        ? "Enterprise · Self-hosted"
        : p.license === "MIT"
          ? "Community · MIT"
          : "Community · Apache 2.0";
const pluginFilters = [
  ["all", "All"],
  ["bundled", "Bundled"],
  ["community", "Community (Apache 2.0)"],
  ["pro", "Pro"],
  ["enterprise", "Enterprise"],
];
function pluginIcon(p) {
  const { path, light: colors, turn } = pluginIconSpec(p.name);
  return `<svg viewBox="0 0 100 100" class="glyph" aria-hidden="true"><rect width="100" height="100" rx="16" fill="${colors[0]}"/><path d="${path}" fill="${colors[2]}" transform="rotate(${turn} 50 50)"/></svg>`;
}
const devices = { cpu: "CPU", cuda: "CUDA", auto: "Auto" };
const exampleIcon = (mode) =>
  icon(
    {
      hill_climb: "M2 18h20M3 15l6-7 4 4 8-9m-6 0h6v6",
      goal: "M20 12a8 8 0 1 1-8-8m4 8a4 4 0 1 1-4-4m0 4 9-9m0 0v5m0-5h-5",
      research: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6M7 10h6m-3-3v6",
    }[mode],
    23,
  );
const directory = (p) => {
  const isPlugin = p.key === "plugins";
  const options = isPlugin
    ? [...new Set(plugins.map((item) => item.category))].sort()
    : Object.keys(modes);
  const filterButtons = isPlugin
    ? pluginFilters
        .map(
          ([key, label], i) =>
            `<button aria-pressed="${!i}" data-filter="${key}">${label}</button>`,
        )
        .join("")
    : ["all", ...options]
        .map(
          (key, i) =>
            `<button aria-pressed="${!i}" data-filter="${key}">${modes[key] || key[0].toUpperCase() + key.slice(1)}</button>`,
        )
        .join("");
  return `<div class="wrap directory">${isPlugin ? title(p) : caseShelf(p)}
    <div class="row filterBar">
      <div class="row filters">${filterButtons}</div>
      <label class="row field">${searchIcon}<input type="search" id="filter" aria-label="Filter ${p.key}" placeholder="Find ${p.key}"></label>
    </div>
    ${isPlugin ? "" : `<div class="formats row"><span>Show</span>${choose(["All examples", "Brief only", "With YAML"], "format", 0)}</div>`}
    <div class="count" aria-live="polite"></div>
    ${
      isPlugin
        ? `<div class="pluginGrid">
      <div class="sideNav"><strong>Categories</strong>${["all", ...options].map((k, i) => `<button data-category="${k}" aria-pressed="${!i}">${k}</button>`).join("")}</div>
      <div>${plugins
        .map(
          (
            plugin,
          ) => `<a href="/plugins/${plugin.name}/" data-row data-category-name="${plugin.category}" data-kind="${pluginFilterKinds(plugin)}" data-tier="${pluginTierKey(plugin)}" data-keywords="${esc(`${pluginTierLabel(plugin)} ${plugin.category} ${(plugin.provides || []).join(" ")}`)}" class="plug">
        ${pluginIcon(plugin)}<div><h2>${plugin.name}</h2><p>${esc(plugin.description)}</p></div><span class="tierTag" data-tier="${pluginTierKey(plugin)}">${distribution(plugin)} →</span></a>`,
        )
        .join("")}</div></div>`
        : `<div class="tiles">${briefs.map(briefTile).join("")}</div>`
    }
  </div>`;
};
function renderBundledApiSection(e, apiActions) {
  if (!apiActions || apiActions.length === 0) return "";
  return `<section class="pluginApiBox">
    <div class="row"><h2>API &amp; CLI actions (${apiActions.length})</h2><a class="link push" href="/api/#${esc(e.name)}">View group in API Reference →</a></div>
    <p>Exposed across REST (<code>/v1/*</code>), policy-filtered MCP (<code>POST /mcp</code>), and <code>thermite plugin ${esc(e.name)}</code>.</p>
    <details class="pluginApiDisclosure">
      <summary>Browse all ${apiActions.length} endpoint pages</summary>
      <ul class="pluginApiList">${apiActions
        .map(
          (a) =>
            `<li><a class="link" href="${a.url}"><code>${esc(a.name)}</code></a> <span class="apiMeta"><code>${esc(a.method)} ${esc(a.path)}</code> — ${esc(a.summary)}</span></li>`,
        )
        .join("")}</ul>
    </details>
  </section>`;
}
function renderCommercialDetail(e, spec) {
  const tierName = e.tier === "enterprise" ? "Enterprise" : "Pro";
  const capRows = (spec?.capabilities || [])
    .map((cap) => `<tr><th scope="row">${esc(cap.area)}</th><td>${inline(cap.details)}</td></tr>`)
    .join("");
  const secItems = (spec?.securityNotes || []).map((note) => `<li>${inline(note)}</li>`).join("");
  return `<div class="commercialSpec">
    <section class="selfHostedNote">
      <h2>100% Self-Hosted ${tierName} Plugin</h2>
      <p>${inline(spec?.deployment || "Runs inside your own Thermite Control plane; zero data leaves your VPC to Thermite servers.")}</p>
      <p>Public catalog entries set <code>installable: false</code> and are not downloaded from the OSS registry. Licensed teams receive signed plugin packages mounted into Control's persistent plugins directory (surviving Compose and <code>thermite update</code> rollouts) with offline license verification.</p>
      <div class="row">
        <a class="cta primary" href="/pricing/">Compare plans &amp; request access</a>
        <a class="link" href="/plugins/commercial.json">View commercial.json catalog →</a>
      </div>
    </section>
    <h2>Technical integration specification</h2>
    <div class="tableScroll"><table class="specTable"><thead><tr><th scope="col">Integration surface</th><th scope="col">Specification</th></tr></thead><tbody>${capRows}</tbody></table></div>
    ${spec?.configSnippet ? `<h2>Configuration &amp; schema example</h2>${snippet(esc(spec.configLabel || "Example configuration"), spec.configSnippet)}` : ""}
    <h2>Security, isolation &amp; license lifecycle</h2>
    <ul>${secItems}</ul>
    <p>All persistent plugin tables live inside PostgreSQL schema <code>${esc(spec?.schemaName || `plugin_${e.name.replaceAll("-", "_")}`)}</code>. Review the <a class="link" href="/docs/explanation/security-and-isolation/">Security and isolation model</a> and <a class="link" href="/docs/explanation/open-core-and-plugins/">Open-core and plugin boundaries</a> for full isolation and non-destructive lapse behavior.</p>
  </div>`;
}
const detailPage = (p) => {
  const e = p.item;
  const commercial = isCommercialPlugin(e);
  const staged = stagedPlugins[e.name];
  const spec = staged?.commercialSpec || commercialByName.get(e.name)?.spec || null;
  const uiSlotsVal =
    e.uiSlots && e.uiSlots.length > 0
      ? e.uiSlots.map((s) => `<code>${esc(s)}</code>`).join(" ")
      : "None";
  const providesVal =
    e.provides && e.provides.length > 0
      ? e.provides.map((s) => `<code>${esc(s)}</code>`).join(" ")
      : "—";
  const facts = [
    ["Category", esc(e.category || "general")],
    ["Tier", esc(pluginTierLabel(e))],
    ["Distribution", esc(commercial ? "Optional (Self-hosted)" : pluginDistributionLabel(e))],
    ["Version", esc(e.version)],
    ["Min Thermite", `${esc(e.minThermite)}+`],
    ["UI Slots", uiSlotsVal],
    ["Capabilities", providesVal],
  ];
  if (e.needs && e.needs.length > 0) {
    facts.push([
      "Requires",
      e.needs
        .map((dep) => `<a class="link" href="/plugins/${esc(dep)}/"><code>${esc(dep)}</code></a>`)
        .join(", "),
    ]);
  }
  if (commercial && spec?.schemaName) {
    facts.push(["DB Schema", `<code>${esc(spec.schemaName)}</code>`]);
  }
  const installBlock =
    commercial || staged?.readmeHtml
      ? ""
      : e.bundled
        ? `<section class="pluginInstallBox">
          <h2>Bundled &amp; enabled by default</h2>
          <p>Ships pre-installed with Thermite Control. Verify status or inspect settings in <strong>Setup › Plugins</strong> or via CLI:</p>
          ${snippet("Check plugin status", "thermite plugins list --json")}
        </section>`
        : `<section class="pluginInstallBox">
          <h2>Install &amp; enable</h2>
          <p>Zero idle cost until enabled. Install from Control (<strong>Setup › Plugins</strong>) or with the CLI:</p>
          ${snippet("Install via CLI", `thermite plugins install --source ${e.name}`)}
        </section>`;
  const asideLinks = commercial
    ? [
        task("pricing", "Compare plans"),
        '<a class="link" href="/plugins/commercial.json">Commercial catalog JSON →</a>',
        task("security", "Security & isolation"),
        task("openCore", "Open-core boundaries"),
      ]
    : [
        task("pluginsGuide", "Manage plugins & themes"),
        task("api/plugins.list", "Inspect installed plugins API"),
        e.repoPath
          ? `<a href="${source}/tree/${THERMITE_REPO_REF}/${e.repoPath}" class="link">Plugin source on GitHub ↗</a>`
          : `<a href="${source}/blob/${THERMITE_REPO_REF}/plugins/registry.json" class="link">View registry on GitHub ↗</a>`,
      ];
  return `<div class="wrap detailPage">
    <a href="/plugins/" class="link">← All plugins</a>
    <div class="row">${pluginIcon(e)}${title(p, `<span class="eyebrow">${esc(distribution(e))}</span>`)}</div>
    <div class="detailGrid">
      <aside class="pluginAside">
        <div class="summaryCard">
          <h2>Operator summary</h2>
          <dl>${facts.map(([key, val]) => `<dt>${key}</dt><dd>${val}</dd>`).join("")}</dl>
          <div class="asideLinks">${asideLinks.join("")}</div>
        </div>
      </aside>
      <div class="pluginBody">
        ${e.name === "thermy" ? `<p class="pluginSpotlight">${task("thermy", "See Thermy interactive walkthrough")}</p>` : ""}
        ${
          e.name === "theme-cobalt"
            ? `<div class="frame pluginPreviewFrame"><img class="pluginShot" src="/media/desktop-light.png" alt="Cobalt theme on a simulated matrix multiplication run"></div>`
            : ""
        }
        ${installBlock}
        ${!commercial ? renderBundledApiSection(e, staged?.apiActions) : ""}
        ${
          commercial
            ? renderCommercialDetail(e, spec)
            : `<div class="pluginReadme">${staged?.readmeHtml || `<p>${esc(e.description)}</p>`}</div>`
        }
      </div>
    </div>
  </div>`;
};
const choose = (options, key, current) =>
  options
    .map(
      (label, i) => `<button data-${key}="${i}" aria-pressed="${current === i}">${label}</button>`,
    )
    .join("");
const audience = projects.slice(0, 7).map((p) => byKey(`examples/${p.id}`));
const topicLink = (id, mode, prompt) =>
  `<a class="topic" href="/examples/${id}/"><strong class="row">${exampleIcon(mode)} ${modes[mode]}</strong><span>${prompt} →</span></a>`;
const intents = [
  topicLink("thesis", "research", "What does the evidence say?"),
  topicLink("ablation", "goal", "Does the result meet the target?"),
  topicLink("spark", "hill_climb", "Can we do better for less?"),
].join("");
const stories = () => `<section class="band" id="audiences">
  <h2>What would you test?</h2>
  <div class="row selectors" role="group" aria-label="Audience">${choose(
    audience.map((p) => p.audience),
    "audience",
    0,
  )}</div>
  ${audience.map(work).join("")}
  <a class="link" href="/examples/">Browse all examples →</a>
</section>
<section class="band evidence">
  <div><span class="eyebrow">Case study · October 2026</span><h2>Faster than what?</h2>
    <p>On a Tesla P100, the same result looks different depending on the starting point. In an earlier quality test, one of twelve checks failed.</p>
    ${task("study", "Read the case study")}
  </div>
  ${compareChart()}
</section>
<section class="band ecosystem">
  <h2>Built to verify, inspect, and extend.</h2>
  <div class="columns">
    <div>
      <h3>Independent Judge</h3>
      <p>Runs outside paths agents can touch, using <strong>A/A noise calibration</strong> and <strong>interleaved A/B + B/A timing</strong> so CPU jitter, cloud noisy neighbors, or cold caches cannot pass as a real speedup.</p>
      ${task("judging", "How judging works")}
    </div>
    <div>
      <h3>Thermy (Operator Copilot)</h3>
      <p>Built-in assistant that inspects live runs, compares diffs, summarizes overnight progress, and opens sandboxed <strong>Thermy Pages</strong> — structurally distinct from worker agents and unable to bypass the Judge.</p>
      ${task("thermy", "Meet Thermy")}
    </div>
    <div>
      <h3>Modular Plugins</h3>
      <p>Ships with <strong>6 bundled</strong> core plugins (Thermy, Notebooks, Web, Git Sync, NATS, Dashboards) plus <strong>14 Apache-2.0 optional</strong> open-source plugins (RunPod, SSH, ROCm, Vulkan, WebRTC P2P, WireGuard, PDF ingest, Semantic KB, ML models, Skills/MCP, themes) and optional self-hosted Pro &amp; Enterprise extensions.</p>
      <a class="link" href="/plugins/">Browse plugins →</a>
    </div>
  </div>
</section>
<section class="band setup">
  <h2>Start with one machine.</h2>
  <div class="duo">
    <div><p>Install Control and a local CPU runner on Linux (via <code>setup.sh</code> or Docker Compose with PostgreSQL 18 and NATS JetStream), then enroll Linux (CPU, CUDA, ROCm, Vulkan) or Apple Silicon Mac (Metal) runners as you grow.</p>
    <p>Bring your own models across <strong>Anthropic Claude, OpenAI, OpenRouter, Ollama, llama.cpp, and vLLM</strong> — or any OpenAI-compatible local or cloud endpoint.</p>
    <p><strong>Community (Apache 2.0)</strong> is free to self-host at any company size or revenue with unlimited runners. Optional <strong>Pro &amp; Enterprise</strong> extensions are 100% self-hosted plugins running inside your own Control plane — never a hosted SaaS paywall.</p>
    <div class="row"><a class="cta primary" href="/docs/tutorials/install/">Install Community</a>${task("pricing", "Compare self-hosted plans")}${task("api", "Explore API & MCP")}</div></div>
    <div class="network" aria-label="One Control connects to multiple machines">
      <div><strong>Control</strong><span>Campaigns, Judge &amp; Thermy</span></div>
      <div><strong>Local runner</strong><span>CPU · container wall</span></div>
      <div><strong>Remote runners</strong><span>CUDA · Metal · ROCm · optional</span></div>
    </div>
  </div>
</section>`;
function work(p, i) {
  return `<div class="work" data-show-audience="${i}" ${i ? "hidden" : ""}><div>
  <span class="eyebrow">${modes[p.mode]} · Project brief</span>
  <h3>${p.title}</h3><p>${p.lead}</p>
  ${task(p.key, i === 0 ? "Compare Spark runs" : "Read the experiment brief")}
  </div><div class="criteria"><strong>${p.mode === "research" ? "Evidence to look for" : "What to measure"}</strong><p>${p.measure}</p>
  <strong>${p.mode === "research" ? "Where to be careful" : "What rules out a win"}</strong><p>${p.guard}</p></div></div>`;
}
const compareChart = (p = study) => `<figure class="chart" data-case="${p.key}">
  <figcaption>${p.benchmark.label}</figcaption>
  <div class="switch row" role="group" aria-label="Compare the result against">${choose(
    p.benchmark.bases.map((x) => x[0]),
    "baseline",
    0,
  )}</div>
  <div class="readings" aria-live="polite">${p.benchmark.bases.map((_, i) => baseline(p, i)).join("")}</div>
</figure>`;
function baseline(p, i) {
  const { bases, final, caption } = p.benchmark;
  const [name, baseline, description, precision] = bases[i];
  const max = Math.max(final, baseline);
  return `<div data-show-baseline="${i}" ${i ? "hidden" : ""}>${meter(name, baseline, max)}${meter(caption, final, max)}
  <p><strong>${(final / baseline).toFixed(precision)}×</strong> ${description}</p></div>`;
}
const modeData = [
  [
    "hill_climb",
    "matmul-cpu",
    "Make matrix multiplication faster without sacrificing accuracy.",
    "A lower time wins only if the result stays within the error limit.",
  ],
  [
    "goal",
    "cuda-fp8-gemm",
    "Set conditions for a new GPU kernel.",
    "Compile the kernel, pass the smoke test and meet both numerical targets.",
  ],
  [
    "research",
    "kv-cache-survey",
    "Investigate a claim about memory use and model quality.",
    "Which low-precision KV cache preserves recall at a long context length?",
  ],
];
const modeChoices = modeData
  .map(
    ([mode, _id, desc], i) =>
      `<button aria-pressed="${!i}" data-mode="${i}"><strong class="row">${exampleIcon(mode)} ${modes[mode]}</strong><span>${desc}</span></button>`,
  )
  .join("");
function modeSample(_, active) {
  const [, id, , description] = modeData[active];
  const e = examples.find((item) => item.id === id);
  const excerpt = [
    e.yaml.slice(e.yaml.indexOf("score:")),
    e.yaml.slice(e.yaml.indexOf("  - id: g_accuracy")),
    e.yaml.slice(e.yaml.indexOf("questions:")),
  ][active];
  return `<div data-show-mode="${active}" ${active ? "hidden" : ""}><div class="row"><strong>${e.name}</strong></div><p>${description}</p><pre>${esc(excerpt)}</pre>${task(`examples/${id}`, "Read brief and YAML")}</div>`;
}
const homePage = () => `<div class="wrap" id="landing">
  <section class="hero">
    <div>
      <h1>Autonomous research on any hardware.</h1>
      <p>Give AI agents a question, a target or a metric. They gather evidence and run experiments. Thermite checks the results against rules the agents can’t change.</p>
      <div class="row">
        <a class="cta primary" href="/docs/tutorials/install/">Get started</a>
        <a class="cta" href="/#example">See an example
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 1v13m-5-5 5 5 5-5"/></svg>
        </a>
      </div>
      <div class="under">Open source (Apache 2.0) · Self-hosted on your hardware · Bring your own models</div>
    </div>
    <!-- A schematic search landscape for hill climbing, with no quantitative axes. -->
    <svg id="landscape" aria-hidden="true" viewBox="0 0 640 384">
      <defs>
        <linearGradient id="edge"><stop stop-color="white" stop-opacity="0"/><stop offset=".17" stop-color="white"/><stop offset=".85" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></linearGradient>
        <mask id="fade"><rect width="640" height="384" fill="url(#edge)"/></mask>
      </defs>
      <g mask="url(#fade)" id="terrain"></g>
      <g mask="url(#fade)" id="climb"></g>
    </svg>
  </section>
  <div id="intents">${intents}</div><figure id="example" tabindex="-1">
    <figcaption class="row">
      <strong>Inside Control</strong><span>Simulated run</span>
      <div class="row push switch" role="group" aria-label="Example screenshot">
        <button type="button" aria-pressed="true" id="overview">Overview</button>
        <button type="button" aria-pressed="false" id="verdict">Verdict</button>
      </div>
    </figcaption>
    <div class="frame">
      <div class="shot">
        <img src="/media/desktop-light.png" class="desktop" alt="Thermite run for matmul-cpu with two promoted changes and the judge’s verdict on the second." width="1716" height="1080" fetchpriority="high">
        <img src="/media/phone-light.png" class="phone" alt="Thermite’s mobile run summary showing time in milliseconds. Lower is better." width="390" height="860">
      </div>
      <div class="readout" hidden>
        <h2>Why this change passed</h2>
        <p>The agent changed how the code loads data for matrix multiplication. Before measuring, the independent Judge calibrated baseline variance with <strong>A/A noise checks</strong>, then timed baseline and candidate in <strong>interleaved A/B + B/A blocks</strong> while verifying locked numerical accuracy guards outside editable files.</p>
        <p>In this example, the time fell from 6.80 to 6.12 milliseconds cleanly above the noise floor. All accuracy checks passed, so the second attempt became the new champion.</p>
        <a class="link" href="/docs/explanation/judging-and-statistics/">How judging works →</a>
      </div>
    </div>
    <p class="note">Agents edit only allowed files. A separate Judge runs A/A noise calibration, interleaved A/B + B/A timing, and locked correctness checks so benchmark jitter cannot pass as a win. Choose Verdict to inspect one decision, or read <a class="link" href="/docs/explanation/judging-and-statistics/">how judging works</a>.</p>
  </figure>

  <details class="modes"><summary>Preview a campaign file</summary>
    <h2>What counts as a better result?</h2>
    <div class="split">
      <div id="modeChoices">${modeChoices}</div>
      <div id="modeSample" aria-live="polite">${modeData.map(modeSample).join("")}</div>
    </div>
    <a class="link" href="/examples/">Browse all examples →</a>
  </details>
  <div id="stories">${stories()}</div>
</div>
`;
const thermyPage = () => `<div class="wrap assistant">
  <section class="tourIntro">
    <h1 class="row"><span data-avatar="78" aria-hidden="true"><img width="78" height="78" src="/favicon.svg" alt=""></span>${thermy.title}</h1>
    <p>${thermy.lead}</p>
  </section>
  <section class="tour" aria-label="Thermy in the app">
    <div class="tourChoices" role="group" aria-label="Choose a walkthrough">
      <strong>App recordings · Sample data</strong>
      ${walkthroughs
        .map(
          ([_key, label, description], i) => `<div>
        <button type="button" class="row" data-scene="${i}" aria-pressed="${!i}" aria-controls="appTour">
          ${icon(["M3 4h18v16H3zM13 4v16M6 9h4m-4 4h2", "M3 19h18M4 15l5-6 4 3 7-9M15 3h5v5", "M3 13l3-9h12l3 9v7H3zM3 13h5l2 3h4l2-3h5", "M12 2l9 4v6c0 5-5 8-9 10-4-2-9-5-9-10V6l9-4M8 12l3 3 5-6"][i], 21)}
          ${label}
        </button><p ${i ? "hidden" : ""}>${description}</p>
      </div>`,
        )
        .join("")}
    </div>
    <figure id="appTour">
      <video poster="/media/wide-build-poster.png" playsinline muted preload="metadata" aria-describedby="tourCaption"></video>
      <figcaption>
        <div class="row playback">
          <button class="row" id="tourPlay" type="button">Play</button>
          <input type="range" min="0" max="1000" value="0" id="tourTime" aria-label="Walkthrough position">
          <span id="tourDuration"></span>
          <button id="tourExpand" type="button" aria-label="Full screen" title="Full screen">${icon("M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6")}</button>
        </div>
        <p id="tourCaption" aria-live="polite"></p>
      </figcaption>
    </figure>
  </section>
  <section class="band playbooks">
    <div><h2>What would you ask Thermy?</h2>
      <p>Type <code>$</code> in chat to choose one of seven built-in skills. Each one gives Thermy a procedure for a different research task.</p>
      <p>Try one for your campaign mode.</p>
      <div class="modePrompts">${Object.entries(modes)
        .map(
          ([mode, title], i) =>
            `<button class="row" data-prompt="${i}">${exampleIcon(mode)}${title}<span class="push">${["Review a gain", "Unblock a build", "Find prior work"][i]} →</span></button>`,
        )
        .join("")}</div>
    </div>
    <div class="skillList">${playbooks
      .map(
        ([name, label, detail, prompt, brief], i) => `<details name="playbook" ${!i ? "open" : ""}>
      <summary>${label}${icon("M6 9l6 6 6-6", 17)}</summary>
      <p>${detail}</p>${snippet("Prompt", `$${name} ${prompt}`)}
      ${task(`examples/${brief}`, "Read the example brief")}
    </details>`,
      )
      .join("")}</div>
  </section>
  <section class="band permission">
    <h2>When should Thermy ask first?</h2>
    <p>Suppose you want to pause a run before moving it to another GPU. The shield in chat controls how Thermy handles that request.</p>
    <div class="columns">${permissions.map(([name, title, detail], i) => `<div><h3>${name}${i ? "" : " <span>Default</span>"}</h3><strong>${title}</strong><p>${detail}</p></div>`).join("")}</div>
    <p class="scope">Every mode respects both your permissions and Thermy’s. The judge still measures attempts and decides the verdict. You can review Thermy’s actions in Explorer.</p>
  </section>
  <section class="band continuation">
    <h2>Pick up where you left off.</h2>
    <div class="columns">
      <div><h3>In a campaign</h3><p>A campaign defines the experiment. Each run is one execution of that plan. Press <kbd>⌘J</kbd> or <kbd>Ctrl+J</kbd> to return to that campaign’s conversation. Ask Thermy to open a diff, filter the journal or show the configuration while you stay on the run.</p></div>
      <div><h3>In the workbench</h3><p>Attach a benchmark or spec, revisit past chats and save a preference in Memories. Type <code>/compact</code> to carry a summary into a fresh thread, or <code>/clear</code> to start over.</p></div>
      <div><h3>Across projects</h3><p>Search authorized campaign records and the docs bundled with Control. The bundled search works offline. For outside sources, enable web tools in Setup.</p></div>
    </div>
  </section>
  <section class="caseEnd">
    <h2>Try Thermy with your first run.</h2>
    <p>Thermy comes with Thermite. Connect a local or hosted model, launch the CPU sample, then open Thermy from its run summary. In Setup → Thermy you can choose the model, set instructions and manage skills.</p>
    <div class="row"><a class="cta primary" href="/docs/tutorials/install/">Get started</a>${task("start", "Your first campaign")}</div>
  </section>
</div>`;
const partnerName = (p) =>
  `<span class="partner row"><img width="26" height="26" src="${p.logo}" alt="">${p.partner}</span>`;
const caseShelf = (p) => `<section class="caseShelf">
  <div class="row"><h1>Case studies</h1><a class="link push" href="#briefs">Jump to examples ↓</a></div>
  ${cases
    .map(
      (c) => `<a href="${c.path}" class="featureCase">
    <div>${partnerName(c)}<h2>${c.title}</h2><p>${c.lead}</p><span class="link">Read the case study →</span></div>
    <div class="miniClimb"><strong>${c.metric}</strong><span>${c.label}</span>${c.climb ? climbGraph(c.climb, c.key) : ""}</div>
  </a>`,
    )
    .join("")}
  </section>
  <div class="intro" id="briefs"><h2>Examples</h2><p>${p.lead}</p></div>`;
function climbGraph(c, mini = "") {
  const pts = climbPoints(c),
    first = Date.parse(pts[0].when),
    last = Date.parse(c.until);
  const x = (t) => +((600 * (Date.parse(t) - first)) / (last - first)).toFixed(2);
  const top = Math.ceil(pts.at(-1).value / 4) * 4;
  const y = (v) => +(207 - (195 * v) / top).toFixed(2);
  const d =
    "M0 " +
    y(c.start) +
    pts
      .slice(1)
      .map(({ when, value }) => `H${x(when)}V${y(value)}`)
      .join("") +
    "H600";
  return `<svg viewBox="-4 0 611 210" aria-hidden="true" class="climbPlot">
    <defs><linearGradient id="step-${mini || "plot"}" x1="0" x2="0" y1="0" y2="1">
      <stop stop-color="var(--plot)" stop-opacity=".21"/><stop offset="1" stop-color="var(--plot)" stop-opacity=".01"/></linearGradient></defs>
    ${mini ? "" : Array.from({ length: 6 }, (_, i) => `<path stroke="var(--line)" d="M${i * 120} 10V207"/>`).join("")}
    <path d="${d}V207H0Z" fill="url(#step-${mini || "plot"})"/>
    <path d="${d}" fill="none" stroke="var(--plot)" stroke-linejoin="round" stroke-width="3"/>
    ${mini ? "" : `<path d="M0 ${y(c.reference)}H600" stroke="var(--muted)" stroke-width="1.5" stroke-dasharray="5 6"/>`}
    <circle data-cursor cx="600" cy="${y(pts.at(-1).value)}" r="6" fill="var(--plot)" stroke="white" stroke-width="2"/>
  </svg>`;
}
const climbFigure = (c) => `<figure class="history" data-climb="${esc(JSON.stringify(c))}">
  <figcaption>${c.name} across ${c.steps.length - 1} promotions</figcaption>
  <div class="row plotKey"><span>${c.series} · ${c.unit}</span><span>${c.comparator} · ${c.reference.toFixed(2)}</span></div>
  ${climbGraph(c)}
  <div class="row axisEnds">${[c.steps[0][0], c.until].map((t) => `<span>${new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}</span>`).join("")}</div>
  <input type="range" min="0" max="${c.steps.length - 1}" value="${c.steps.length - 1}" aria-label="Inspect a promotion" id="promotion">
  <output for="promotion"></output>
  <p>${c.note}</p>
</figure>`;
const paragraphs = (list) => list.map((line) => `<p>${line}</p>`).join("");
const qualityTable = ([
  head,
  ...body
]) => `<table class="quality"><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead>
  <tbody>${body.map(([name, ...cells]) => `<tr><th scope="row">${name}</th>${cells.map((cell, i) => `<td data-heading="${head[i + 1]}">${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const studyPage = (p) => `<div class="casePage">
  <section class="caseHero"><div class="wrap">
    <div class="row caseMeta"><a class="link" href="/examples/">← Case studies</a><span>${p.field}</span><span>${p.dates}</span></div>
    <div class="row byline"><a href="${p.site}" class="row">${partnerName(p)}</a><span>×</span> Thermite</div>
    <h1>${p.title}</h1><p>${p.lead}</p>
    <div class="caseFacts">${p.facts.map(([v, l]) => `<div><strong>${v}</strong><span>${l}</span></div>`).join("")}</div>
  </div></section>
  <div class="wrap">
    <section class="caseIntro"><div><h2>${p.challenge}</h2>${paragraphs(p.background)}</div>
      ${p.benchmark ? `<div>${compareChart(p)}<p>${p.comparison}</p></div>` : ""}</section>
    ${p.stages
      .map(
        (s, i) => `<section class="chapter">
      <div><span class="eyebrow">Campaign ${i + 1} · ${s.mode}</span><h2>${s.title}</h2><strong>${s.result}</strong><p>${s.date}</p></div>
      <div>${paragraphs(s.paragraphs)}
        ${s.matrix ? qualityTable(s.matrix) : ""}
        ${s.plot && p.climb ? climbFigure(p.climb) : ""}
        ${s.breakdown ? `<dl class="breakdown">${s.breakdown.map(([l, n]) => `<div><dt>${l}</dt><dd>${n}</dd></div>`).join("")}</dl>` : ""}
        ${s.note ? `<p>${s.note}</p>` : ""}
        ${(s.extra || []).map(([q, lines]) => `<details><summary>${q}</summary>${paragraphs(lines)}</details>`).join("")}
      </div>
    </section>`,
      )
      .join("")}
    <section class="caseLimits"><h2>What the study leaves open</h2>
      <div class="columns">${p.limits.map(([name, body]) => `<div><h3>${name}</h3><p>${body}</p></div>`).join("")}</div>
    </section>
    <section class="chapter"><div><span class="eyebrow">What shipped</span><h2>${p.shipped}</h2></div>
      <div><p>${p.delivery}</p>${p.command ? snippet("After installing the tensorless launcher", p.command) : ""}
      <div class="sources row">${p.links.map(([label, url]) => `<a href="${url}" class="link">${label} ↗</a>`).join("")}</div></div>
    </section>
    <section class="caseEnd"><h2>Try it on your project</h2><p>${p.takeaway}</p>
      <div class="row"><a class="cta primary" href="${byKey(p.next).path}">${p.nextLabel}</a>${task("modes", "Compare campaign modes")}</div>
    </section>
  </div></div>`;

const pricePage = () => `<div class="wrap plans">${title(pricing)}
  <div class="planGrid">${planInfo
    .map(
      ([name, price, why, planFeatures], i) => `<section>
    <h2>${name}</h2><div class="cost">${price}</div>
    <p>${inline(why)}</p>
    <strong>${["Open source · Apache 2.0", "Everything in Community, plus", "Everything in Pro, plus"][i]}</strong>
    <ul>${planFeatures.map((f) => `<li><span>${inline(f)}</span></li>`).join("")}</ul>
    ${i === 0 ? '<a class="cta primary" href="/docs/tutorials/install/">Install Community</a>' : `<a class="cta" href="mailto:sales@usethermite.com" aria-label="Contact sales about ${name}">Contact sales</a>`}
  </section>`,
    )
    .join("")}</div>
  <a class="link explorePlans" href="#comparison">Explore plans below ${icon("M12 4v16m-6-6 6 6 6-6", 17)}</a>
  <section id="comparison"><h2>Compare features</h2>
    <table><thead><tr><th scope="col">Feature</th>${planInfo.map(([name]) => `<th scope="col">${name}</th>`).join("")}</tr></thead>
      <tbody>${features.map(([name, ...values]) => `<tr><th scope="row">${inline(name)}</th>${values.map((v, i) => `<td><span class="mobileLabel">${planInfo[i][0]}</span>${v === "—" ? '<span aria-label="Not included">—</span>' : inline(v)}</td>`).join("")}</tr>`).join("")}</tbody>
    </table>
  </section>
  <section class="selfHostedSection" id="self-hosted-lifecycle">
    <h2>100% self-hosted plugins &amp; lifecycle</h2>
    <p>Every tier runs on your own hardware and PostgreSQL 18 database. Pro and Enterprise attach through the same public <code>PluginApi</code> seams as open-source plugins — zero data leaves your VPC.</p>
    <div class="selfHostedGrid">${selfHostedFacts
      .map(
        ([heading, body]) =>
          `<div class="selfHostedCard"><h3>${esc(heading)}</h3><p>${inline(body)}</p></div>`,
      )
      .join("")}</div>
    <div class="row selfHostedLinks">
      ${task("security", "Security and isolation model")}
      ${task("openCore", "Open-core and plugin boundaries")}
      <a class="link" href="/plugins/commercial.json">Commercial plugins catalog JSON →</a>
    </div>
  </section>
  <div class="limits"><h2>Choosing a plan</h2>
    ${priceQuestions.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${inline(a)}</p></details>`).join("")}
  </div>
</div>`;
const briefTile = (
  p,
) => `<a href="${p.path}" data-row data-format-name="${p.item ? "template" : "brief"}" data-kind="${p.mode}" data-keywords="${esc(p.keywords)}">
  <div class="row">${exampleIcon(p.mode)}${modes[p.mode]}<span class="push">${p.item ? "Brief + YAML" : "Brief"}</span></div>
  <h2>${p.title}</h2><p>${p.lead}</p>
  <div class="tileFoot"><span>${p.audience}</span><span class="link">Read brief →</span></div></a>`;
const sparkWidget = () => `<section class="experiment"><h2>Which job should you keep?</h2>
  <p>Illustrative inputs · Same 600 GB batch. The starting job takes 20 minutes at $36 per hour. A faster cluster can still cost more per job.</p>
  <div class="row selectors" role="group" aria-label="Spark scenario">${choose(
    sparkRuns.slice(1).map((r) => r[0]),
    "run",
    0,
  )}</div>
  <div class="experimentBody">
    <div class="inputs">
      <label>Runtime <output id="minutes"></output><input type="range" min="10" max="35" id="duration" aria-label="Runtime in minutes"></label>
      <label>Cluster rate <output id="dollars"></output><input type="range" min="18" max="90" id="hourly" aria-label="Cluster dollars per hour"></label>
      <button class="link" data-output></button>
    </div>
    <div class="outcome" aria-live="polite"></div>
  </div><p class="formula">Validated GB per dollar = 600 GB ÷ (total billed minutes × hourly cluster rate ÷ 60).</p>
</section>`;
const briefPage = (p) => {
  const yaml = p.item;
  const parts = p.sections;
  const yamlLink = "#part-5";
  const supporting = p.mode === "research" ? "modes" : yaml ? "repo" : "judging";
  const type = yaml ? "Brief with YAML" : "Project brief";
  return `<div class="wrap brief">
    <a class="link" href="/examples/">← All examples</a>
    ${title(p, `<span class="eyebrow">${p.audience} · ${modes[p.mode]} · ${type}</span>`)}
    <div class="row briefTools">
      ${yaml ? `<a class="cta primary" href="${yamlLink}">View YAML ${arrow}</a>` : ""}
      <button class="cta" data-copy="${filename(p)}">${copyIcon} Copy brief</button>
      <a class="link" href="${filename(p)}">Markdown</a>
    </div>
    ${p.key === "examples/spark" ? sparkWidget() : ""}
    <div class="briefBody">
      <aside>
        <strong>In this brief</strong>
        <div class="toc">${parts.map(([label], i) => `<a href="${i === 5 ? yamlLink : `#part-${i}`}">${label}</a>`).join("")}</div>
        <div class="related">
          ${yaml && yaml.device !== "auto" ? `<p>Runner · ${devices[yaml.device]}</p>` : ""}
          ${task(supporting)}
          ${yaml ? task("manifest", "Campaign YAML reference") : task(`examples/${{ research: "kv-cache-survey", goal: "llvm-pass-goal", hill_climb: "matmul-cpu" }[p.mode]}`, `See a ${modes[p.mode].toLowerCase()} template`)}
        </div>
      </aside>
      <div>
        ${parts
          .map(
            ([label, ...blocks], i) => `<section id="part-${i}">
          <h2>${label}</h2>
          ${i === 1 ? `<ol>${p.steps.map((step) => `<li>${inline(step)}</li>`).join("")}</ol>` : blocks.map((b) => (b.startsWith("~yaml") ? snippet("thermite.yaml", yaml.yaml) : `<p>${inline(b)}</p>`)).join("")}
          ${p.key === "examples/matmul-cpu" && i === 0 ? task("start", "Try the bundled JavaScript sample") : ""}
          ${i === 5 ? `<a href="${source}/tree/${THERMITE_REPO_REF}/${yaml.base}" class="link">Template source on GitHub ↗</a>` : ""}
        </section>`,
          )
          .join("")}
      </div>
    </div>
  </div>`;
};

export function render(p) {
  if (p.key === "home") return homePage();
  if (p.key === "thermy") return thermyPage();
  if (p.key === "pricing") return pricePage();
  if (cases.includes(p)) return studyPage(p);
  if (briefs.includes(p)) return briefPage(p);
  if (catalogue.includes(p)) return detailPage(p);
  return directory(p);
}
