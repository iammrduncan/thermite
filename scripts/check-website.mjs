// Check the deployed file tree, including links Starlight cannot resolve outside its own routes.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "parse5";

const out = resolve(import.meta.dirname, "../out");
const files = new Set(
  readdirSync(out, { recursive: true }).filter((name) => statSync(resolve(out, name)).isFile()),
);
const site = "https://usethermite.com";
const html = new Map();
const links = [];
const read = (name) => readFileSync(resolve(out, name), "utf8");
function visit(node, ids, from) {
  for (const { name, value } of node.attrs ?? []) {
    if (name === "id") ids.add(value);
    if (["src", "href", "poster"].includes(name)) links.push([from, value]);
  }
  for (const child of node.childNodes ?? []) visit(child, ids, from);
}
for (const file of files) {
  if (!file.endsWith(".html")) continue;
  const ids = new Set();
  visit(parse(read(file)), ids, file);
  html.set(file, ids);
  if (
    (file.startsWith("docs/") || file.startsWith("api/") || /^examples\/[^/]+\//.test(file)) &&
    file.endsWith("/index.html")
  ) {
    links.push([file, `/${file.replace(/\/index\.html$/, ".md")}`]);
  }
}
for (const file of [
  "404.html",
  "_headers",
  "_redirects",
  "llms.txt",
  "llms-small.txt",
  "llms-full.txt",
  "_llms-txt/docs.txt",
  "_llms-txt/api.txt",
  "pagefind/pagefind.js",
  "pagefind/pagefind-entry.json",
  "sitemap-index.xml",
  "agent-setup.txt",
  "setup.sh",
  "join.sh",
  "plugins/registry.json",
  "examples/registry.json",
  "releases.json",
]) {
  if (!files.has(file) || !statSync(resolve(out, file)).size)
    throw Error(`Missing or empty output: ${file}`);
}
for (const device of ["wide", "phone"])
  for (const scene of ["build", "access", "run", "inbox"]) {
    for (const asset of ["clip.webm", "poster.png"])
      links.push(["thermy/index.html", `/media/${device}-${scene}-${asset}`]);
  }
for (const row of read("_redirects").trim().split("\n")) {
  if (row && !row.startsWith("#")) links.push(["_redirects", row.split(/\s+/)[1]]);
}
const missing = new Set();
for (const [from, href] of links) {
  const url = new URL(href, `${site}/${from}`);
  if (url.origin !== site) continue;
  if (from === "404.html" && url.pathname === "/404/") continue; // Starlight's canonical URL for the flat error document
  const dest =
    decodeURIComponent(url.pathname.slice(1)) + (url.pathname.endsWith("/") ? "index.html" : "");
  const fragment = decodeURIComponent(url.hash.slice(1));
  if (!files.has(dest) || (fragment && html.has(dest) && !html.get(dest).has(fragment)))
    missing.add(`${from} → ${href}`);
}
if (missing.size) throw Error(`Broken website links:\n${[...missing].join("\n")}`);
console.log(
  `Verified ${html.size} HTML pages, local links, Markdown, search, exports and downloads.`,
);
