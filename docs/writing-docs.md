# Writing Thermite's documentation

For **v1**, edit [the public website and documentation](../packages/website/README.md) and run `npm run build:website` at the repository root. Use `packages/website/src/content/docs/docs/` for guides. The build generates API pages from Control.

## Earlier releases

The following instructions apply to the v0.x site. That documentation was built with [Astro Starlight](https://starlight.astro.build/) from `docs/_site/`. This page says how the site is put together, how to write a page, and how to check it. The plans in [plan/](plan/README.md) and this folder's other files are repository documents, not part of the site.

## Build and check

The site needs Node.js 22.22 or later (Astro requires it); the rest of Thermite needs 22.19.

```sh
npm run docs:install   # once: the site's own dependencies, from docs/_site/package-lock.json
npm run docs:dev       # a live preview at http://localhost:4321/
npm run docs:build     # the site, in .dev/site/
npm run docs:check     # what the build cannot check; run it after docs:build
npm run docs:credits   # writes the Credits page from CREDITS.md
npm run docs:changelog # writes the Changelog page from CHANGELOG.md
npm run docs:agents    # writes the Agent roles page from src/agents/roles/
```

The site's dependencies are pinned to exact versions and kept apart from Thermite's own, so the images and the core never change because of the docs. Starlight is still 0.x: upgrade it on purpose, one version at a time, and rebuild.

`npm run docs:build` fails on a page without a title, a description or a type, and on a broken link to a site address. `npm run docs:check` fails on:

- a page whose `type` does not match its section;
- a relative link to a missing page or heading, or one that leaves the site;
- a `thermite` command or option that the command line does not have;
- a setting that the code does not read, or a setting the code reads that [the settings reference](_site/src/content/docs/reference/settings.md) leaves out;
- a number setting whose Type or Default cell on the settings reference says other than its part's table: the range, whole numbers or fractions, the unit and the default. Each part keeps its number settings in one table, `CONTROL_NUMBERS`, `HARNESS_NUMBERS`, `BROKER_NUMBERS`, `SUPERVISOR_NUMBERS` and `CLI_NUMBERS`, in its `settings.ts`, and reads them through it;
- a contract, `kit.json` or `advisors.json` example that the real schema refuses;
- an agent named by an old name outside code: "teacher pair", "combiner", "panelist", "the supervisor's advisors", or "panel" alone for the review panel. Each agent has one name: the workers and the planner (the work), the teachers, their merged by model, the auditor and the review panel (the advisors). Code spans may show v0.1.0's names where a page says they are refused;
- a placeholder in angle brackets, such as `<campaign>`, outside a code span: the site reads it as an HTML tag and hides it, so write it in backticks;
- a page missing from `llms.txt` or `llms-full.txt`, or without its Markdown copy;
- a page that is still a stub;
- a Credits page that is not CREDITS.md as `npm run docs:credits` writes it;
- a Changelog page that is not CHANGELOG.md as `npm run docs:changelog` writes it;
- an Agent roles page that is not `src/agents/roles/` as `npm run docs:agents` writes it.

## Where the site is served

The site is at [usethermite.com](https://usethermite.com), on Cloudflare Pages. Cloudflare builds it from `main` on every push: in `docs/_site/`, with `npm run build -- --outDir dist` on Node.js 22.22 or later, and it serves `dist/`. Other branches and pull requests get no preview.

- `docs/_site/public/_headers` sets the response headers, among them the Content Security Policy. A page that loads a script, style, image or font from another host needs that host added there, or the browser blocks it.
- **Public Thermite v1 JSON registries (planned `v1.0.0` pre-cutover gate — do not delete, move, or break once `v1.0.0` ships):** Thermite Control's **Setup › System › System Registries** (`settings.registries`) will default to three static JSON endpoints served directly from `docs/_site/public/`:
  - `docs/_site/public/examples/registry.json` → `https://usethermite.com/examples/registry.json` (Templates registry, generated from `examples/<domain>/<slug>/thermite.yaml` validated against strict `parseCampaignYaml`)
  - `docs/_site/public/plugins/registry.json` → `https://usethermite.com/plugins/registry.json` (Plugins registry, generated from `plugins/*/plugin.json` plus bundled `packages/control/src/plugins/{git-sync,nats}/plugin.json` tagged `bundled: true`, using live `minThermite` and additive optional `category?`/`provides?`/`defaultEnabled?`/`ui?` on `PluginManifestSchema`)
  - `docs/_site/public/releases.json` → `https://usethermite.com/releases.json` (Release version metadata, updated at release time)
  - All three files, `DEFAULT_SYSTEM_REGISTRIES`, `Setup › System › System Registries`, `scripts/generate-registries.mjs --check`, and the `docs/_site/public/_headers` rules are a **`v1.0.0` pre-cutover gate** (see [`plan/v1/cutover-runbook.md`](plan/v1/cutover-runbook.md) and [`plan/v1/phases/_completed/goal-audit-20261206.md`](plan/v1/phases/_completed/goal-audit-20261206.md)). Once shipped, serve all three paths with `Content-Type: application/json; charset=utf-8`, `Cache-Control: public, max-age=300, stale-while-revalidate=3600`, and `Access-Control-Allow-Origin: *` in `docs/_site/public/_headers`, and keep `schemaVersion: 1` strictly additive-only so deployed Thermite instances never break.
- The site's icon is Thermite's flame, a small character with a face, in `docs/_site/public/favicon.svg`. The SVG holds two faces: drawn at 24 pixels or less, as in a browser tab, its own media query shows a plain face whose eyes and mouth sit on the 16-pixel grid; larger, it shows the full face. Beside it are `favicon.ico` (16, 32 and 48 pixels, for browsers that take no SVG, such as Safari) and `apple-touch-icon.png` (180 pixels, on a dark square, for a page saved on iOS). The header's logo (`src/assets/logo.svg`) and the flame waving on the home page's community card (`src/assets/hero.svg`) are the same character with a finer line.
- After a change to the flame, keep all five alike. Draw the ICO and the PNG from the SVG in a browser: renderers such as sharp ignore the media query and draw the full face at 16 pixels, where it blurs. Then copy the three icons into `src/control/ui/components/icons.ts`. The dashboard serves the same ones, and its test compares them byte for byte.
- The pages count visits to usethermite.com with [Fathom Analytics](https://usefathom.com), which sets no cookies. Its script and site code are in `src/analytics.mjs`, which the docs and the site's own pages share.
- The header shows the version of Thermite the pages describe, beside the title, linked to the Changelog page. The build reads it from the root `package.json`, so a new version needs no change to the site (`src/components/SiteTitle.astro`).

## Where pages go

Every page is one Markdown file in `docs/_site/src/content/docs/`, and has one type: a [Diátaxis](https://diataxis.fr/) type, or one of the three types for readers still deciding whether Thermite fits them. Its folder says which:

| Folder | Type | A page here… |
| --- | --- | --- |
| `tutorials/` | `tutorial` | teaches a newcomer by doing. One path, no choices, and every step works. |
| `how-to/<group>/` | `how-to` | helps someone who knows what they want to do it. |
| `reference/` | `reference` | describes one part completely: every field, setting, command or route. |
| `explanation/` | `explanation` | says how something works and why. |
| `use-cases/` | `use-case` | `use-cases/<field>/`: one thing you can do with Thermite, in one field, and the campaign that does it. `use-cases/for/`: one kind of user, the use cases that suit them, why it fits and a path through the docs. |
| `studies/` | `study` | tells one real campaign, or a series of them, from question to result, with measured numbers. |
| `compare/` | `comparison` | sets Thermite beside one other autoresearch tool, for a reader choosing between them. `compare/index.md` is the section's overview. |
| `project/` | `project` | is about the project: the roadmap, getting help, contributing. |
| the top | `hub` | is Start here. |

The sidebar follows the folders. `sidebar.order` in the front matter sets a page's place in its group.

## The site's own pages

Some pages are not Starlight's: the home page (`src/pages/index.astro`, which renders `src/components/site/Home.astro`), the use cases' overview (`src/pages/use-cases/index.astro`, at `/use-cases/`), a page for each field (`src/pages/use-cases/[field].astro`, at `/use-cases/<field>/`) and the studies' overview (`src/pages/studies.astro`, at `/studies/`). The header's **Use cases** menu (`src/components/site/UseCasesMenu.astro`) lists every field and persona, and the count of use cases in each mode, from the same data. The overview's finder filters by words, field, persona and mode, and keeps them in its address (`?q=`, `field=`, `for=`, `mode=`). They are for readers deciding whether Thermite fits them, in the way of [tensorless.dev](https://tensorless.dev) and [fxbot.sh](https://fxbot.sh).

- **Content lives in the docs; overviews live here.** Each use case and each study has its full page in `use-cases/` or `studies/`, with its Markdown copy and its place in `llms.txt`. An overview gives each a short card that links there. Write the docs page first, then its card. A use case's card comes from its own front matter (`useCase`), and a study's from its own (`study`: field, personas, modes, a headline number with its label, a summary and a partner, if any), so the overviews list each one as soon as it exists. The featured study at the top of `studies.astro` is written by hand.
- **The frame** is `src/layouts/Site.astro`: its own header and footer, Fathom (`src/analytics.mjs`), and the theme switch. The theme is the docs' own setting (Starlight's `starlight-theme`), so a reader's choice holds across the site. `src/scripts/site.ts` switches the theme and copies commands. The only motion is the replay of a real climb, which a reader can pause and which stops when the reader asks for less motion; nothing fades in or counts up.
- **The look** is `src/styles/site.css`: its tokens for dark and light, its type (Geist, and Geist Mono for numbers and code, as on tensorless.dev and fxbot.sh, served from the site because its Content Security Policy loads no fonts from elsewhere), its buttons, cards and steps. Sections, cards and drawings are in `src/components/site/`.
- **Restraint.** The accent colour marks the primary action, the selected filter and the hero's second line; icons, tags and links stay neutral. No glow, no coloured backgrounds behind a hero, no shadow but on the dropdown and the replay, no decorative dots, no arrows on buttons or links. A label above a heading appears only when it says something the heading doesn't ("Thermite for finance"), in plain text; headings name their section plainly. Monospace is for code, commands and identifiers, never for labels or headline numbers, and no text is set in spaced capitals. A chart's title says what it shows ("Decode speed of the champion, in tokens a second"); a table has column headings, not a receipt's or a terminal's costume.
- **Every picture is real data.** The replay on the home page and the studies' overview (`ClimbReplay.astro`) and the ledger (`Ledger.astro`) draw `src/data/decode-climb.json`: every attempt of the first study's decode climb, from the judge's records. It holds only minutes, lanes, verdicts, judged effects and the agents' direction names. The smoke check's board on the home page quotes [Install on one machine](_site/src/content/docs/tutorials/first-run.md#7-see-what-the-judge-decided).
- **Only what exists**, as in the docs: every claim on these pages is one that a docs page makes, with a link to it.
- **Links:** the docs link to these pages by address (`/use-cases/`), not by file. The links validator can't see them, so `astro.config.mjs` leaves those addresses out of its check, and the sidebar's **Overview** entries lead to them.

## Front matter

```yaml
---
title: "Check a rig"
description: "Run a rig's model, isolation and smoke checks, and read what they found."
type: how-to
sidebar:
  order: 1
---
```

- `title` is what the reader wants, in their words. A how-to guide's title is the task: "Add a rig on a machine over SSH".
- `description` is one sentence on one line. It shows in search results and in `llms.txt`.
- Don't start the body with a `#` heading: the title is the page's heading.

## Writing rules

- **One page, one type.** A short part of another type is fine. When a page turns into two documents, split it and link the halves.
- **Start with what the reader will do or learn, and why,** in one or two sentences. Then say what they need first.
- **Plain, everyday words and short sentences.** Write for a capable person who has never seen Thermite. The first time a page uses a Thermite word (rig, lane, kit, verdict), explain it in a few words or link it to the [glossary](_site/src/content/docs/reference/glossary.md). This is readable English, not strict Simplified Technical English.
- **Each step says what the reader sees after it.** Name screens, buttons and fields in **bold**, exactly as the dashboard shows them: **Settings › Providers**, **Add a rig**.
- **Show, then tell.** Put a working example near the top: the command, the file, the screen.
- **Only what exists.** Every command, option, setting, route and field on a page exists in the code. A planned feature gets one line and a link to its goal in the [roadmap](plan/roadmap.md), never a description as if it existed. Pages describe how Thermite behaves, not what has been done lately.
- **No default caps, stated correctly.** Thermite never ends research by default. Don't call a per-process limit, pacing or back-pressure something that "stops" a campaign. Caps exist only when someone sets them. A page that uses a paid key says to set a budget or a stop time first.
- **Public content.** Use made-up names: `gpu-host-1`, `rig-1`, `control.example.com`, `git.example.com`. Never a real host, address, account or private repository. Screenshots come only from the dashboard demo (`scripts/dev/dashboard-demo/main.ts`), whose data is made up.

### Each type

- **Tutorial:** say what the reader will have at the end and how long it takes. Number the steps. Give one way to do each step, show what the reader should see, and finish with something that works. Explain only what is needed to go on, and link to explanation for the rest.
- **How-to guide:** the title is the task. Say what you need first, then number the steps. Assume the reader knows the basics; link to tutorials and explanation, don't repeat them. End with how to tell that it worked.
- **Reference:** complete and consistent. Use tables: name, type, default, meaning. Describe; don't instruct or persuade. Keep each page in the same order as the thing it describes.
- **Explanation:** the reasons and the trade-offs. Use diagrams. No steps.
- **Use case:** what you can do with Thermite in one field, written so that someone in that field recognises their own work and someone outside it understands how Thermite applies. A use case is marketing for what the product can do; a study is what it has done. Its page, in `use-cases/<field>/` for a field listed in `src/data/use-cases.mjs`, opens with how the work is done today: who does it, with which tools and data, at what cost, and how correctness is judged. Then **Where Thermite fits** (what the agents change, what the judge runs, what the agents never see); **Example campaigns**, two or three, each with what the agents change, what the judge runs, the number, what must hold, what is hidden, what agents would try and what you get; **The contract for the first campaign**, a `contract.json` that `npm run docs:check` parses with the real schema, and the line its kit's check prints; **What to expect**; **What the judge guards against**; **Limits**; **Who it's for**, linking the persona pages; **Related work**, credited in [CREDITS.md](../CREDITS.md); and **Get started**. A research use case keeps the same order, with its own parts: its campaigns give the questions, the starting links and scope, the team's hypotheses, what code checks, what the agents would do, what you get and what it feeds (the next experiments, for a goal or hill-climb campaign); its contract is a research contract; **What the checks guard against** takes the judge's place, since a research run has no judge. Write research as research at scale, not a quick review: say what the corpus would hold in the field's own terms ("every 10-K of 120 regional banks for three years"), that the run has no limit unless one is set, and that everything it read stays for later campaigns. Every field has at least one hill climb; goal and research use cases sit beside them. Name only real tools and data, and give no statistic without its source. Titles name the use case plainly ("Clinical note de-identification", not a slogan). Its front matter's `useCase` gives its mode, its personas (`local-ai`, `solo-builders`, `startups`, `enterprises`), a one- or two-sentence `summary` and a `measure` in three parts between ` · ` (what is measured, what must hold, what is hidden; for research, what counts, what is checked, who decides), which the overview's card shows. A persona's page, in `use-cases/for/`, says why Thermite fits that kind of user and links every use case that names them: `npm run docs:check` fails when the two lists differ. Hidden cases must hold data the agents can't download, because the agents' commands reach the internet. Claim only what exists, as everywhere.
- **Study:** what was asked, which campaigns answered it and in which modes, and what came out. Every number is the judge's or a named measurement with its scope and date; say who measured it. Give the guards, the losses and the misses as well as the wins, and end with what has not been measured. Name models and programs by their public names; never a rig, host, run or private repository. A partner's own pages are linked, not copied. A number that is still changing (a running campaign) carries the time it was read.
- **Comparison:** how Thermite differs from one named tool, for a reader choosing between them. Open with what differs, and with when to use each. Name the versions compared and the date you checked them, and read the other tool's code and documentation at that version: each claim about it links there, by a commit's address, so that a reader can check it. Say where the other tool is the better choice and what Thermite costs, and give its maintainers' reasons where they have given them: a design choice is a choice, not a flaw. Hold it to what it does: a problem that came from your own patches or your own setup is not its problem. Keep the owner's own story on [Why I built Thermite](_site/src/content/docs/explanation/why-i-built-thermite.md). Say that Thermite's authors wrote the page. Add the tool, and any source the page cites, to [CREDITS.md](../CREDITS.md), and add its column to the table on `compare/index.md`. When either tool moves on, check the page again before its version line is changed.

## Markdown

- Link to other pages with relative paths to their files: `[the settings reference](../reference/settings.md#models)`. Those links work on GitHub, in the Markdown copies and on the site. Link to files outside the site (the repository's code, the plans) with their full GitHub address.
- Code blocks name their language: `sh`, `json`, `yaml`, `text`. Give example files a title: ```` ```json title="contract.json" ````. Examples titled `contract.json`, `kit.json` or `advisors.json` are parsed with the real schema; add `(part)` to the title of a fragment, such as `title="kit.json (part)"`.
- Notes, tips and warnings use Starlight's asides: `:::note`, `:::tip`, `:::caution`, `:::danger`.
- Diagrams are Mermaid blocks (```` ```mermaid ````). They render on GitHub and on the site. One exception: the diagram on [How the parts fit together](_site/src/content/docs/explanation/how-it-fits-together.mdx) is a component, `src/components/HowItWorks.astro`, so that its nested boxes wrap on a phone and follow the site's light and dark themes. Its numbers match the steps of a run listed under it on the page: change both together.
- Images go in `docs/_site/src/assets/` and are linked with relative paths.

## For agents

The built site has `/llms.txt`, which lists every page with its description, and `/llms-full.txt`, which holds every page in one file. There are also `llms-small.txt` and one file for each section. Every page also has a Markdown copy at its address with `.md` added. These come from the pages themselves, so nothing needs updating by hand. A page with a hero, such as the home page, is headed there by its hero's title.

## The Credits page

[CREDITS.md](../CREDITS.md), at the repository's root, lists every outside work Thermite draws on, runs or ships, with its licence. It is the one copy: the site's Credits page (`project/credits.md`) is written from it by `npm run docs:credits`, and `npm run docs:check` fails when they differ. So change CREDITS.md, never the page, and link only to full addresses in it, which work on GitHub and on the site alike. Add a work in the same commit as the research, the dependency or the program it informed.

## The Changelog page

[CHANGELOG.md](../CHANGELOG.md), at the repository's root, lists each release's changes, newest first. It is the one copy: the site's Changelog page (`project/changelog.md`) is written from it by `npm run docs:changelog`, which makes its links to site pages relative to the page, and `npm run docs:check` fails when they differ. So change CHANGELOG.md, never the page; link to a site page by its path from the repository's root, and to anything else by its full address. The old roadmap page's address, `/project/roadmap/`, leads to it; the roadmap itself is [docs/plan/roadmap.md](plan/roadmap.md).

## The Agent roles page

Every agent role's fixed texts live in `src/agents/roles/`, one module for each role, and `src/agents/roles/index.ts` is the table of roles. The site's [Agent roles](_site/src/content/docs/reference/agent-roles.md) page is written from that table by `npm run docs:agents`, and `npm run docs:check` fails when they differ. So a change to a role's text is made in its module; then run `npm run docs:agents` and commit both. `tests/agents/roles/texts.test.ts` holds every text byte for byte against its file in `tests/agents/golden/`: rewrite the files with `UPDATE_GOLDEN=1 node scripts/test.mjs tests/agents/roles/texts.test.ts`, and read the diff. `tests/agents/prompts/` holds each role's whole prompt for a sample run, as it is sent (in Pi: the system text, the first message and the tools; in another program: its command and its standard input), against its file in `tests/agents/golden/prompts/`, with what differs between runs written as placeholders; a change to a role's text, a brief or what a run adds shows there too. Rewrite them the same way and read the diff. Each role's module also holds the one function that puts its prompt together for a run, and the functions that put together its later turns in a call (a nudge, a warning, a continuation), named in the table; `tests/agents/roles/one-home.test.ts` fails when a production file builds a prompt or a later turn elsewhere, and the tests in `tests/agents/prompts/` check that what each model was sent is, byte for byte, the prompt the harness kept (`turns.test.ts` for the later turns).

## Pages a test follows

A test follows the quick start as a tester would: [Install on one machine](_site/src/content/docs/tutorials/first-run.md), [Run your first campaign](_site/src/content/docs/tutorials/agents-with-a-free-model.md), and the command line and Check the machine sections of the install and troubleshooting pages. It runs their shell blocks as written, types the value each step gives a field (**Campaign name**: `matmul-agents`), presses the buttons they name in bold and checks the lines they quote. So in those pages:

- keep each step's commands in its own `sh` block, and mark a line for one container tool with `# Docker` or `# Podman`, or give the other tool's line after `# or:`;
- keep the steps numbered (`## 4. Sign in`): the test finds them by number;
- quote what the screen shows exactly, in a code span.

`node scripts/test.mjs tests/docs/quick-start.test.ts` reads the pages as the test does, in a second. The whole test is `scripts/acceptance/quick-start.mjs`: see [the contributor guide](local-development.md#the-quick-start-test).

A test also holds the [MCP tools](_site/src/content/docs/reference/mcp-tools.md) page to control's MCP server: `node scripts/test.mjs tests/docs/mcp-tools.test.ts`, which `npm test` runs. It asks the server what it offers each kind of token, as an MCP client does. So on that page:

- keep each tool in a section of its own under **Tools**, with the tool's name as its `###` heading: every tool the server offers needs one, and a section for a tool that is gone fails;
- list a tool's inputs in a table whose first column is headed **Input**, each input's name in a code span: an input the tool does not have fails. An input may also be given in words, which the test does not read;
- name each tool once in **Who may call which tool**, with a cell that starts with `Yes` or `No` for the owner, an operator, an agent and a reader: the test compares each cell with what that token is offered.

## When Thermite changes

A change to what Thermite does updates the pages that describe it in the same commit, written by whoever changes the code. That covers screens and their text, commands, settings, routes, events, errors and limits. Run `npm run docs:build` and `npm run docs:check` before that commit. Never leave pages for a later pass: a goal is not verified until its pages match the code. The [rules for every goal](plan/README.md#rules-for-every-goal) say so.
