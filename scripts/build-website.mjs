// Build the public site from the exact same action definitions and registries as Control.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { buildApiCatalog } from "@thermite/control";
import { CORE_ACTIONS } from "@thermite/core/api";

const repo = resolve(import.meta.dirname, "..");
const api = resolve(repo, "packages/website/src/content/docs/api");
const out = resolve(repo, "out");
const catalog = buildApiCatalog(CORE_ACTIONS);
const slug = (a) => a.name.replaceAll(".", "/").replaceAll("_", "-");
function page(path, title, lines) {
  const file = resolve(api, `${path}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [`---\ntitle: ${JSON.stringify(title)}\n---`, ...lines, ""].join("\n\n"));
}
function schema(label, value) {
  return `## ${label}\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}
// Only this ignored collection is generated. Delete stale action pages after a rename.
rmSync(api, { force: true, recursive: true });
const overview = [
  "Use the same actions through REST, MCP and the CLI. Your token needs the listed capability and access to the target resource. Control exposes its live catalog, including enabled plugins, at `/v1/catalog.json` and its OpenAPI document at `/v1/openapi.json`.",
  "Open `/docs` on your own Control to try requests. Start with a read such as `thermite campaigns list`. Check the target and your permissions before submitting a change.",
];
for (const group of new Set(catalog.actions.map((a) => a.group))) {
  const actions = catalog.actions.filter((a) => a.group === group);
  overview.push(
    `## ${group}`,
    actions.map((a) => `- [${a.name}](/api/${slug(a)}/) — ${a.summary}`).join("\n"),
  );
  for (const a of actions) {
    page(slug(a), a.name, [
      a.summary,
      "- REST · `" +
        a.http.method +
        " " +
        a.http.path +
        "`\n- Permission · `" +
        a.capability +
        "`\n- CLI · `" +
        a.cli.command +
        "`\n- MCP · " +
        (a.mcp.exposed ? `\`${a.mcp.tool}\`` : "Unavailable") +
        "\n- Idempotent · " +
        (a.idempotent ? "Yes" : "No"),
      schema("Input", a.inputSchema),
      schema("Output", a.outputSchema),
    ]);
  }
}
overview.push(
  "## Special endpoints",
  catalog.specialEndpoints
    .map((e) => `- \`${e.method} ${e.path}\` · ${e.summary} (auth: \`${e.auth}\`)`)
    .join("\n"),
);
page("index", "REST, MCP and CLI", overview);
execFileSync("npm", ["run", "build", "--workspace", "@thermite/website"], {
  cwd: repo,
  stdio: "inherit",
  env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
});
function publish(path, source = path) {
  const dest = resolve(out, path);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(resolve(repo, source), dest);
}
for (const name of [
  "setup.sh",
  "join.sh",
  "agent-setup.txt",
  "examples/registry.json",
  "plugins/registry.json",
])
  publish(name);
publish("releases.json", "docs/_site/public/releases.json");
function registry(path) {
  const data = JSON.parse(readFileSync(resolve(out, path), "utf8"));
  if (data.schemaVersion !== 1) throw Error(`Unsupported registry version in ${path}`);
  return data;
}
registry("plugins/registry.json");
registry("releases.json");
for (const item of registry("examples/registry.json").templates) {
  const url = new URL(item.yamlUrl);
  if (
    url.origin !== "https://usethermite.com" ||
    !/^\/examples\/[a-z0-9_/-]+\/thermite\.yaml$/.test(url.pathname)
  )
    throw Error(`Unexpected template URL: ${url}`);
  const path = url.pathname.slice(1);
  publish(path);
  if (
    createHash("sha256")
      .update(readFileSync(resolve(out, path)))
      .digest("hex") !== item.sha256
  )
    throw Error(`Stale checksum: ${path}`);
}
// Preserve deep links from the last v0 release. Only the route names are used.
// Prefer curated equivalents and keep historical articles out of the v1 search index.
const redirects = resolve(out, "_redirects");
const destinations = new Map(
  readFileSync(redirects, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(/\s+/, 2)),
);
const legacy = "docs/_site/src/content/docs";
const archive = [];
for (const file of readdirSync(resolve(repo, legacy), { recursive: true }).sort()) {
  if (!/\.mdx?$/.test(file) || file === "404.md") continue;
  const slug = file.replaceAll("\\", "/").replace(/(\/index)?\.mdx?$/, "");
  const route = `/${slug}/`;
  const original = `https://github.com/iammrduncan/thermite/blob/v0.2.4/${legacy}/${file.replaceAll("\\", "/")}`;
  const target = destinations.get(route);
  if (!target && !route.startsWith("/studies/")) archive.push(`${route} ${original} 302`);
  const md =
    target?.startsWith("/docs/") || target === "/api/" ? `${target.slice(0, -1)}.md` : original;
  archive.push(`/${slug}.md ${md} 302`);
}
appendFileSync(redirects, `${archive.join("\n")}\n`);
await import("./check-website.mjs");
