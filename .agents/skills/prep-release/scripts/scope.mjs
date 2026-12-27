#!/usr/bin/env node
// What a Thermite release holds, from git alone: the read-only facts every /prep-release run
// starts from. Changes nothing. Run from the repository root:
//   node .agents/skills/prep-release/scripts/scope.mjs [version] [previous-tag]
// Every "check:" line is a lead to inspect in code, not a verdict.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const git = (...args) => {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  } catch {
    return "";
  }
};
const at = (ref, path) => git("show", `${ref}:${path}`);
const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const lines = (text) => (text ? text.split("\n") : []);
const say = (...parts) => console.log(...parts);
const head = (title) => say(`\n## ${title}`);

const inferVersionFromBranch = (branch) => {
  if (!branch) return null;
  const rel = /^release\/v?(.+)$/.exec(branch);
  if (rel) return rel[1];
  const vFull = /^v\d+\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(branch);
  if (vFull) return vFull[1];
  const vPre = /^v(\d+)\/((?:alpha|beta|rc)\.\d+(?:[.-][0-9A-Za-z.-]+)?)$/.exec(branch);
  if (vPre) return `${vPre[1]}.0.0-${vPre[2]}`;
  return null;
};

const listSubdirs = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
};

const extractCoreMigrations = (src) => {
  const map = new Map();
  if (!src) return map;
  const re = /mig\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*\[([\s\S]*?)\]\s*,?\s*\)/g;
  for (const m of src.matchAll(re)) {
    const id = m[1];
    const normalized = m[3].replace(/\s+/g, " ").trim();
    map.set(id, normalized);
  }
  return map;
};

const extractActionNames = (src) => {
  const set = new Set();
  if (!src) return set;
  const start = src.indexOf("export const CORE_ACTIONS = [");
  if (start < 0) return set;
  const slice = src.slice(start);
  const re =
    /\(\s*"([a-z0-9_.-]+)"\s*,\s*(?:"|`)(?:GET|POST|PUT|PATCH|DELETE)\s+/g;
  for (const m of slice.matchAll(re)) {
    set.add(m[1]);
  }
  return set;
};

const extractUiSlots = (src) => {
  const set = new Set();
  if (!src) return set;
  const end = src.indexOf("export const PLUGIN_UI_SLOTS");
  if (end < 0) return set;
  const slice = src.slice(0, end);
  for (const m of slice.matchAll(/"([a-z][a-z0-9_]*\.[a-z0-9_.]+)"/g)) {
    set.add(m[1]);
  }
  return set;
};

const branch = git("branch", "--show-current");
const version = process.argv[2] ?? inferVersionFromBranch(branch);
const prev = process.argv[3] ?? git("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD");
if (!version || !prev) {
  say(
    "Can't determine version or previous tag. Pass them explicitly: " +
      "node .agents/skills/prep-release/scripts/scope.mjs 1.0.0-alpha.3 v1.0.0-alpha.2",
  );
  process.exit(1);
}
const prevVer = prev.replace(/^v/, "");
const range = `${prev}..HEAD`;

head(`Thermite release ${version}, since ${prev}`);
const rootPkg = json(readFileSync("package.json", "utf8")) ?? {};
const coreSrc = existsSync("packages/core/src/index.ts")
  ? readFileSync("packages/core/src/index.ts", "utf8")
  : "";
const coreVer = /THERMITE_VERSION\s*=\s*"([^"]+)"/.exec(coreSrc)?.[1] ?? "(missing)";
const relJson = existsSync("releases.json") ? json(readFileSync("releases.json", "utf8")) : null;
say(
  `branch ${branch || "(detached)"}, ${git("rev-list", "--count", range)} commits in ${range}`,
);
say(
  `versions: package.json=${rootPkg.version}, THERMITE_VERSION=${coreVer}, releases.json latest=${relJson?.latest ?? "(missing)"}`,
);
if (rootPkg.version !== coreVer || rootPkg.version !== relJson?.latest) {
  say("check: version parity mismatch between package.json, THERMITE_VERSION, and releases.json");
}
const mainOnly = git("rev-list", "--count", "HEAD..main");
if (mainOnly && mainOnly !== "0") {
  say(`check: main has ${mainOnly} commit(s) not in HEAD (merge or rebase before cutting)`);
}
const ahead = git("rev-list", "--count", "@{u}..HEAD");
if (ahead && ahead !== "0") say(`check: ${ahead} commit(s) not pushed to upstream`);
const dirty = git("status", "--porcelain");
if (dirty) say(`check: working tree has uncommitted/untracked entries:\n${dirty}`);

head("Commits");
const commitLines = lines(git("log", "--format=%h %s", range));
for (const c of commitLines) say(c);
if (!commitLines.length) say("(none)");

head("Changed files, by area");
const changed = lines(git("diff", "--name-status", "--find-renames", range)).map((l) =>
  l.split("\t"),
);
const areas = new Map();
for (const [, ...paths] of changed) {
  const path = paths.at(-1);
  const parts = path.split("/");
  let area;
  if (parts[0] === "packages" && parts[1] === "control" && parts[2] === "src" && parts[3] === "plugins" && parts[4]) {
    area = `bundled-plugin/${parts[4]}`;
  } else if (["packages", "plugins", "docs"].includes(parts[0]) && parts.length > 2) {
    area = parts.slice(0, 2).join("/");
  } else if (parts.length > 1) {
    area = parts[0];
  } else {
    area = "(root)";
  }
  areas.set(area, (areas.get(area) ?? 0) + 1);
}
for (const [area, n] of [...areas].sort((a, b) => b[1] - a[1])) {
  say(`${String(n).padStart(4)}  ${area}`);
}
say(git("diff", "--shortstat", range));

head("Single Action Surface & UI Slots");
const prevActions = extractActionNames(at(prev, "packages/core/src/api/actions.ts"));
const nowActions = extractActionNames(
  existsSync("packages/core/src/api/actions.ts")
    ? readFileSync("packages/core/src/api/actions.ts", "utf8")
    : "",
);
const addedActions = [...nowActions].filter((a) => !prevActions.has(a)).sort();
const removedActions = [...prevActions].filter((a) => !nowActions.has(a)).sort();
say(`CORE_ACTIONS: ${prevActions.size} at ${prev} -> ${nowActions.size} now`);
if (addedActions.length) say(`  added: ${addedActions.join(", ")}`);
if (removedActions.length) {
  say(`  check: removed actions (breaking API/MCP/CLI change): ${removedActions.join(", ")}`);
}
const actionsTouched = changed.some(([, ...p]) => p.includes("packages/core/src/api/actions.ts"));
const apiDocsTouched = changed.some(([, ...p]) => p.includes("docs/reference/api-mcp-cli.md"));
if (actionsTouched && !apiDocsTouched) {
  say("check: actions.ts changed, docs/reference/api-mcp-cli.md did not (run npm run docs:generate)");
}
const allowlistDiff = git("diff", "-U0", range, "--", "packages/control/src/door/rest.ts");
if (allowlistDiff.includes("REST_NON_ACTION_ALLOWLIST")) {
  say("check: REST_NON_ACTION_ALLOWLIST touched in packages/control/src/door/rest.ts");
}
const prevSlots = extractUiSlots(at(prev, "packages/core/src/plugin/manifest.ts"));
const nowSlots = extractUiSlots(
  existsSync("packages/core/src/plugin/manifest.ts")
    ? readFileSync("packages/core/src/plugin/manifest.ts", "utf8")
    : "",
);
const addedSlots = [...nowSlots].filter((s) => !prevSlots.has(s)).sort();
const removedSlots = [...prevSlots].filter((s) => !nowSlots.has(s)).sort();
say(`PLUGIN_UI_SLOTS: ${prevSlots.size} at ${prev} -> ${nowSlots.size} now`);
if (addedSlots.length) say(`  added slots: ${addedSlots.join(", ")}`);
if (removedSlots.length) say(`  check: removed UI slots (breaking): ${removedSlots.join(", ")}`);

head("Migrations");
const prevCoreMigs = extractCoreMigrations(at(prev, "packages/control/src/record/migrations.ts"));
const nowCoreMigs = extractCoreMigrations(
  existsSync("packages/control/src/record/migrations.ts")
    ? readFileSync("packages/control/src/record/migrations.ts", "utf8")
    : "",
);
let migCount = 0;
for (const [id, stmt] of nowCoreMigs) {
  if (!prevCoreMigs.has(id)) {
    say(`added core: ${id}`);
    migCount++;
  } else if (prevCoreMigs.get(id) !== stmt) {
    say(`check: shipped core migration modified (BLOCKER): ${id}`);
    migCount++;
  }
}
for (const id of prevCoreMigs.keys()) {
  if (!nowCoreMigs.has(id)) {
    say(`check: shipped core migration removed (BLOCKER): ${id}`);
    migCount++;
  }
}
const pluginMigDirs = [
  ...listSubdirs("packages/control/src/plugins").map(
    (p) => `packages/control/src/plugins/${p}/migrations`,
  ),
  ...listSubdirs("plugins").map((p) => `plugins/${p}/migrations`),
];
for (const dir of pluginMigDirs) {
  const rows = changed.filter(([, ...paths]) => paths.some((p) => p.startsWith(`${dir}/`)));
  for (const [status, ...paths] of rows) {
    say(
      `${status === "A" ? "added plugin:" : `check: ${status} shipped plugin migration changed (BLOCKER):`}  ${paths.join(" -> ")}`,
    );
    migCount++;
  }
}
if (!migCount) say("none added or changed");

head("Bundled & external plugins");
const pluginSources = [
  ...listSubdirs("packages/control/src/plugins")
    .filter((name) => existsSync(`packages/control/src/plugins/${name}/plugin.json`))
    .map((name) => ({ kind: "bundled", name, dir: `packages/control/src/plugins/${name}` })),
  ...listSubdirs("plugins")
    .filter((name) => existsSync(`plugins/${name}/plugin.json`))
    .map((name) => ({ kind: "external", name, dir: `plugins/${name}` })),
];
let anyPluginManifestChanged = false;
for (const { kind, name, dir } of pluginSources) {
  const manifestPath = `${dir}/plugin.json`;
  const now = json(readFileSync(manifestPath, "utf8"));
  const then = json(at(prev, manifestPath));
  const floor = now?.extensions?.["com.usethermite"]?.minThermite ?? "-";
  const files = lines(git("diff", "--name-only", range, "--", dir));
  if (files.includes(manifestPath)) anyPluginManifestChanged = true;
  if (!files.length) continue;
  const verNote = !then
    ? "new"
    : then.version === now?.version
      ? "files changed, version stayed"
      : `${then.version} -> ${now?.version}`;
  say(
    `[${kind.padEnd(8)}] ${name.padEnd(22)} ${String(now?.version ?? "-").padEnd(8)} minThermite ${String(floor).padEnd(8)} ${String(files.length).padStart(2)} files  ${verNote}`,
  );
}
if (
  anyPluginManifestChanged &&
  !changed.some(([, ...p]) => p.includes("plugins/registry.json"))
) {
  say("check: a plugin.json changed, plugins/registry.json did not (run npm run registries:generate)");
}

head("Plugin API & breaks");
const apiDiff = git("diff", "-U0", range, "--", "packages/core/src/plugin/");
const removedApi = lines(apiDiff).filter(
  (l) => /^-(?!--)/.test(l) && !/^-\s*(\/\/|\*|\/\*)/.test(l) && l.slice(1).trim(),
);
const addedApi = lines(apiDiff).filter(
  (l) => /^\+(?!\+\+)/.test(l) && !/^\+\s*(\/\/|\*|\/\*)/.test(l) && l.slice(1).trim(),
);
say(`packages/core/src/plugin/: +${addedApi.length} -${removedApi.length} code lines`);
if (removedApi.length) {
  say("check removed/changed lines against packages/core/src/plugin/plugin-breaks.json:");
  for (const l of removedApi.slice(0, 30)) say(`  ${l.slice(1).trim()}`);
}
const breaksCount = (raw) => json(raw)?.breaks?.length ?? 0;
say(
  `plugin-breaks.json: ${breaksCount(at(prev, "packages/core/src/plugin/plugin-breaks.json"))} at ${prev}, ${breaksCount(readFileSync("packages/core/src/plugin/plugin-breaks.json", "utf8"))} now`,
);

head("Runner & wire compatibility");
const wireFiles = lines(
  git(
    "diff",
    "--name-only",
    range,
    "--",
    "packages/runner/src",
    "packages/core/src/bus",
    "packages/core/src/machine/types.ts",
    "packages/core/src/machine/resources.ts",
  ),
);
if (wireFiles.length) {
  say(`${wireFiles.length} runner/wire file(s) changed — verify minRunnerVersion in releases.json:`);
  for (const f of wireFiles.slice(0, 20)) say(`  ${f}`);
  if (wireFiles.length > 20) say(`  ... +${wireFiles.length - 20} more`);
} else {
  say("no runner/wire files changed");
}

head("Dependencies");
const manifests = [
  "package.json",
  "deploy/signal/package.json",
  ...listSubdirs("packages").map((p) => `packages/${p}/package.json`),
  ...listSubdirs("plugins").map((p) => `plugins/${p}/package.json`),
].filter(existsSync);
let deps = 0;
for (const path of manifests) {
  const now = json(readFileSync(path, "utf8")) ?? {};
  const then = json(at(prev, path)) ?? {};
  for (const kind of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const a = then[kind] ?? {};
    const b = now[kind] ?? {};
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[name] === b[name]) continue;
      deps++;
      const note =
        name === "libfx" || name === "@iammrduncan/fxbot-sdk"
          ? "  check: runtime/DB impact"
          : "";
      say(
        `${path}: ${name} ${a[name] ?? "(new)"} -> ${b[name] ?? "(removed)"}${kind === "dependencies" ? "" : ` [${kind}]`}${note}`,
      );
    }
  }
}
if (!deps) say("none changed");

head("Environment variables (THERMITE_* / THERMY_*)");
const envVarRe = /\bTHERM(?:ITE|Y)_[A-Z0-9_]+\b/g;
const collectVars = (ref) =>
  new Set(
    git(
      "grep",
      "-h",
      "-o",
      "-E",
      "THERM(ITE|Y)_[A-Z0-9_]+",
      ref,
      "--",
      "packages/core/src",
      "packages/control/src",
      "packages/runner/src",
      "packages/harness-libfx/src",
      "packages/cli/src",
      "plugins",
      "deploy",
      "setup.sh",
      "join.sh",
    ).match(envVarRe) ?? [],
  );
const beforeVars = collectVars(prev);
const afterVars = collectVars("HEAD");
const envRefDoc = existsSync("docs/reference/configuration-and-env.md")
  ? readFileSync("docs/reference/configuration-and-env.md", "utf8")
  : "";
const newVars = [...afterVars].filter((v) => !beforeVars.has(v)).sort();
const goneVars = [...beforeVars].filter((v) => !afterVars.has(v)).sort();
if (newVars.length) {
  for (const v of newVars) {
    say(
      `new: ${v}${envRefDoc.includes(v) ? "" : "  check: missing from docs/reference/configuration-and-env.md"}`,
    );
  }
} else {
  say("no new THERMITE_/THERMY_ variables");
}
for (const v of goneVars) say(`gone: ${v}  check: existing .env/systemd units may still set it`);

head("Docs, phase docs, changelog & release notes");
const docChanges = changed.filter(
  ([, ...p]) =>
    p.some((x) => x.startsWith("docs/")) &&
    !p.some((x) => x.startsWith("docs/plan/") || x.startsWith("docs/assets/")),
);
for (const [status, ...paths] of docChanges.filter(([s]) => s !== "M")) {
  say(`${status}  ${paths.join(" -> ")}`);
}
say(`${docChanges.filter(([s]) => s === "M").length} canonical doc page(s) edited`);

const touchedPhases = changed
  .filter(([s, ...p]) => s !== "D" && /^docs\/plan\/v1\/phases\/.+\.md$/.test(p.at(-1)))
  .map(([, ...p]) => p.at(-1));
for (const path of touchedPhases) {
  if (!existsSync(path)) continue;
  const text = readFileSync(path, "utf8");
  const open = (text.match(/^\s*- \[ \]/gm) ?? []).length;
  const active = !path.includes("/_completed/");
  const statusLine = /^\*\*Status:\*\*\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";
  const flags = [];
  if (active) flags.push("active (not archived)");
  if (open) flags.push(`${open} unchecked boxes`);
  if (/awaiting owner|not (been )?(tested|verified|checked)|unverified/i.test(text)) {
    flags.push("mentions unverified/owner checks");
  }
  say(
    `${path}${statusLine ? ` [${statusLine}]` : ""}${flags.length ? `  check: ${flags.join("; ")}` : ""}`,
  );
}
const activeMockups = listSubdirs("docs/plan/v1/mockups").filter((d) => d !== "_completed");
if (activeMockups.length) {
  say(`check: unarchived mockup dir(s) in docs/plan/v1/mockups/: ${activeMockups.join(", ")}`);
}

const changelog = existsSync("docs/changelog.md") ? readFileSync("docs/changelog.md", "utf8") : "";
if (new RegExp(`^##\\s+v?${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "m").test(changelog)) {
  say(`docs/changelog.md has a section for v${version}`);
} else if (/^##\s+Unreleased\b/m.test(changelog)) {
  say("docs/changelog.md has ## Unreleased (rename to v<version> on cut)");
} else {
  say(`check: docs/changelog.md has no section for v${version} or Unreleased yet`);
}

const notesPath = `docs/releases/${version}.md`;
if (existsSync(notesPath)) {
  const firstLine = readFileSync(notesPath, "utf8").split(/\r?\n/)[0] ?? "";
  say(
    firstLine === `Thermite v${version} is out!`
      ? `${notesPath} is drafted`
      : `check: ${notesPath} first line is "${firstLine}" (expected "Thermite v${version} is out!")`,
  );
} else {
  say(`${notesPath} not drafted yet`);
}

head(`Files currently holding ${prevVer} (version-parity cut checklist)`);
const verHits = lines(
  git(
    "grep",
    "-l",
    prevVer,
    "--",
    ".",
    ":!package-lock.json",
    ":!CHANGELOG.md",
    ":!docs/changelog.md",
    ":!docs/plan/v1/phases",
    ":!docs/plan/v1/mockups",
    ":!.agents",
  ),
);
if (verHits.length) {
  for (const f of verHits) say(`  ${f}`);
} else {
  say("(none)");
}

head("Added lines worth a look");
const diff = git(
  "diff",
  "-U0",
  range,
  "--",
  ".",
  ":!package-lock.json",
  ":!**/package-lock.json",
  ":!docs/assets/**",
  ":!docs/plan/v1/mockups/**",
  ":!.agents/**",
  ":!.claude/**",
);
const leads = [
  [/\b(TODO|FIXME|XXX|HACK)\b/, "TODO/FIXME"],
  [/\/root\/|\/home\/[a-z]|\/Users\/[A-Za-z]/, "home path"],
  [/\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/, "tailnet hostname"],
  [/[A-Za-z0-9._%+-]+@(gmail|outlook|hotmail|icloud|proton)\.[a-z]+/, "personal email"],
  [
    /BEGIN [A-Z ]*PRIVATE KEY|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{20,}|\bxai-[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b/,
    "secret shape",
  ],
];
let curFile = "";
let curLine = 0;
let hits = 0;
for (const l of lines(diff)) {
  if (l.startsWith("+++ ")) {
    curFile = l.slice(6);
  } else if (l.startsWith("@@")) {
    curLine = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
  } else if (l.startsWith("+")) {
    for (const [pattern, what] of leads) {
      if (pattern.test(l) && hits++ < 60) {
        say(`${what}: ${curFile}:${curLine}  ${l.slice(1).trim().slice(0, 140)}`);
      }
    }
    curLine++;
  }
}
if (!hits) say("none");
if (existsSync(".internal/public-denylist.txt") && statSync(".internal/public-denylist.txt").isFile()) {
  say("(also run `npm run check:public` and `node scripts/checks/public.mjs --untracked` for the private denylist)");
}
