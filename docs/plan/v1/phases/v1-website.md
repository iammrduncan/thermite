# v1-website — Thermite’s public website and docs

**In review at Gate 5 · Feature / Plugin track · External surface · 24 December 2026**

[Open the offline mockup](../mockups/v1-website.html) · [Owner decisions](#5-open-questions-and-owner-sign-off-gate-5) · [Goal 8](../roadmap.md#goal-8--one-command-install-setupsh-docs--v100-cutover)

**Recommendation** — Lead with “Autoresearch on your hardware.” Show a single code change, the time it took to run and the independent verdict. Give a new visitor one path to repeat the exercise on a CPU. Give a returning operator a direct link to the reference.

**Review the direction before filling the pages.** On the `npm run ui:mockup` server, choose **v1 website** in the phase picker or open [the local preview](http://127.0.0.1:5175/phase/v1-website/). You can also open `docs/plan/v1/mockups/v1-website.html` directly in a browser offline. The file contains the proposed homepage, four docs outlines and real app screenshots with simulated data. The text is provisional.

| Try this | Decide whether to keep it |
| --- | --- |
| Read the first screen, then choose **See an example → Verdict**. | Is control over hardware the right lead, or should independent judging come first? |
| Switch light/dark and try a narrow screen. | Does the Cobalt illustration leave enough room for the app? |
| Follow **Get started**, then **How judging works**. On mobile open **Browse docs**. | Should a CPU sample be the first tutorial? |
| Open **API reference**. | Is the public lookup useful before connecting to a private Control? |

**Intake (Gate 1)** — The owner asked for a fresh direction ahead of v1. “I want the website to have our app fit into it well in photos and embeds etc.” Also, “start with skeleton and placeholders and ideas so we can iterate before we fill it with content.” The existing website was excluded from discovery. No public issue for this redesign was identified. This brief records the direct request and the reproducible documentation mismatch below.

**Requirements** — [Onboarding](../requirements.md#51-onboarding--developer-experience-req-001req-006) (`REQ-001`, `REQ-002`), `REQ-031` (one action surface), `REQ-126`–`REQ-127` (themes and mark) and `REQ-146` (offline docs) inform this proposal. Confirm the proposed ID against the [ledger](../requirements.md) at sign-off.

> **REQ-154 · v1.0 · Goal 8 · Proposed** — As a solo builder evaluating Thermite, I can tell who measures a change, see why it passed and find setup instructions for my release. From the homepage I can reach the first tutorial and the generated reference in one action each on desktop. On mobile the reference is also reachable from Docs. Nothing on the public site requires a Control connection.

**Bound for the first build after approval** — Up to 1,200 hand-written lines across templates, styling, adapters and verification. Copy, generated reference output and approved media are counted separately. The current review has no production implementation.

## 0. Core or plugin (Gate 3)

Publish static pages separately from the application so readers can use them before installing Thermite. Leave Magnesium and the app’s navigation and plugin slots unchanged. No `PluginApi` hook or migration is needed. The site adds zero processes, timers, sockets, tables or UI bundle bytes to an installation.

## 1. Research and prior art (Gate 2)

### What the product can show today

Source baseline `9d965dfd`. These findings come from the v1 app, docs and release contracts.

- [Onboarding](../../../../packages/ui/src/app/Onboarding.tsx) calls the [sample API](../../../../packages/ui/src/app/api.ts), creates a campaign and starts a live run. The visible button is **Launch matmul-cpu sample**. [Quickstart §1](../../../v1-quickstart.md) uses a different label and calls it a 60-second sample. The [bundled JavaScript campaign](../../../../packages/control/src/campaigns/matmul-sample.ts) minimizes `time_ms` with correctness checks and specifies no such limit. Verify the actual UI path before publishing any install copy.
- The [app fixture](../../../../packages/ui/src/mockup/scenarios.ts) illustrates a C implementation. Its second attempt goes from 6.80 to 6.12 ms relative to the previous best. The graph compares with the original baseline. These comparisons have different denominators. The fixture demonstrates the interface only. It cannot substantiate a speedup or stand in for the tutorial’s output.
- [Agent setup §5](../../../../agent-setup.txt) retrieves the sample, then invokes `thermite init` by name and mode. [The CLI](../../../../packages/cli/src/ergonomic.ts) renders a generic template on that path. Reconcile and test this before offering an agent-led alternative.
- The [Portal catalog](../../../../packages/ui/src/portal/docs-catalog.ts), [Thermy index](../../../../packages/control/src/plugins/thermy/src/docs-index.ts) and [packaging](../../../../deploy/Dockerfile) already consume repository documents. Keep their source paths stable and select public topics explicitly. A wholesale export would also publish planning and operator material in the reader navigation.

### What to borrow

We sampled popular AI developer tools with public code, paid offerings and self-hosting or local workflows. Rounded GitHub stars on the linked repositories are a selection signal observed on 24 December 2026. They tell us nothing about conversion. Langfuse and Flowise have explicit open-core licence splits. Promptfoo has an MIT project and commercial tiers. Dify is a source-available comparison. See [credits and licences](../../../../CREDITS.md#thermite-v1-public-website-and-documentation-design-research).

| Project | What a visitor can do | Consequence for Thermite |
| --- | --- | --- |
| [Langfuse](https://github.com/langfuse/langfuse) · ~39k | Its [example project](https://langfuse.com/docs/demo) invites a visitor to try an app and follow the resulting trace. [Deployment](https://langfuse.com/self-hosting/deployment/docker-compose) has a separate path. | Follow one candidate into its verdict without making visitors set up a machine. A static walkthrough gives up live exploration and needs no public backend. |
| [Promptfoo](https://github.com/promptfoo/promptfoo) · ~29k | The [homepage](https://www.promptfoo.dev/) separates commercial and open-source entry points. [Getting started](https://www.promptfoo.dev/docs/getting-started/) runs a provided example and opens the results. | Use the bundled CPU sample before asking anyone to write YAML. Keep installation in the tutorial so there is one versioned procedure. |
| [Dify](https://github.com/langgenius/dify) · ~164k | [Docs](https://docs.dify.ai/en/home) prioritize making a first app. [Self-hosting](https://docs.dify.ai/en/self-host/deploy/quick-start/docker-compose) puts hardware and software requirements ahead of installation. | Put Linux, local compute, model access and potential cost above the first action. A direct reference link lets experienced readers skip onboarding. |
| [Flowise](https://github.com/FlowiseAI/Flowise) · ~56k, historical | The indexed [homepage](https://flowiseai.com/) puts source and getting started together and surfaces a [sunset notice](https://flowiseai.com/sunset). | Make release state visible beside setup. Keep an explicit path for 0.2 users through cutover. Do not present v1 as stable early. |

## 2. Key takeaways

1. **Show a decision.** The verdict matters more than a headline percentage. Give the candidate, comparison, correctness check and outcome a readable home. A future example should include a faster candidate that failed a check.
2. **Make the first run the spine of the docs.** The first result is a baseline a reader can inspect. A research win is never a prerequisite for finishing the tutorial.
3. **Let the product supply the detail.** Use a quiet frame, a theme-matched image and a caption that still works with the image hidden. Leave the dense data and status colors inside the app.

## 3. Contract, UX and implementation

### Action surface and boundaries (Gate 3)

| Surface | Contract |
| --- | --- |
| Public pages | Static HTML and local assets. Zero new `ActionDef` entries or `PolicyGrant` capabilities. No HTTP mutations, MCP tools, CLI commands or browser connections to Control. Idempotency does not apply. |
| Public reference | Read the [generated reference](../../../reference/api-mcp-cli.md) from the release revision. The mockup illustrates one checked row, `runs.list`. Render the generated source at build time. Never maintain a second command catalog. |
| Installed Control | Its own `/docs` remains the home for live calls, permissions and enabled plugin discovery. No embedded authenticated sessions, public tokens, private origin guessing or write controls. Existing worker and advisor denials and [judge ownership](../../../../packages/control/src/engine/scheduler.ts) stay intact. |

### Information architecture (Gate 4)

| Destination | Reader intent and content order | Next action |
| --- | --- | --- |
| `/` | Understand the product. Lead, one paragraph on the judge, one CPU example, then project links. Keep GitHub and docs visible. | **Get started** opens the tutorial. **See an example** stays on the page. |
| `/#example` | Inspect a simulated run. **Overview** shows the app. **Verdict** pairs its inspector with the reason the candidate passed. | Read **How judging works**. |
| `/docs/` | Start immediately. Resolve to the current release’s first tutorial, with section navigation and a visible release label. | Run the sample or jump to a task. |
| `/docs/v1/…` | Find a durable tutorial, guide, explanation or reference by URL. Keep the same section order on phones in **Browse docs**. | Each page ends with one related task. |
| Project links | Link to GitHub source, releases, contribution instructions and licence. At release, add security reporting and the maintained 0.2 destination. | Use the canonical repository page. |

These are proposed public URLs. The offline prototype uses fragments. Only the top navigation, example switch, theme control and links are interactive. App controls inside screenshots are pixels. Defer a gallery, blog, pricing, hosted signup, marketing forms and a separate docs landing page. This keeps navigation short and avoids empty destinations.

### Writing queue and sources

Each page has one job. The first four rows are represented in the mockup. Write the first complete path only after the structure is approved. Treat every example as a testable instruction or a clearly marked simulation.

| Priority and page | What the reader should leave with | Source and remaining work |
| --- | --- | --- |
| Launch · Get started / First CPU benchmark | A local baseline, a place to inspect a candidate and a way to pause. | [Quickstart §1](../../../v1-quickstart.md), [installer](../../../../setup.sh), Onboarding and bundled sample. Verify Linux prerequisites, local runner readiness and provider charges. Capture fresh output. Include recovery if no CPU is available. |
| Launch · Guides / Use your own repository | A validated campaign with editable paths, checks and an objective. | Quickstart §3 and [campaign parser](../../../../packages/core/src/campaign/yaml.ts). Test a minimal manifest, dry run and a failed check with its fix. |
| Launch · Concepts / How judging works | Understand why a faster candidate could lose and why an infrastructure error has no verdict. | Judge and [run summary](../../../../packages/ui/src/app/RunSummaryViews.tsx). Define campaign, run, attempt, baseline and champion in one worked example. |
| Launch · Reference / REST, MCP & CLI | Find the action, capability, inputs and equivalent commands. | Generated Markdown from the release, with stable anchors and browser find. Prototype row only. Add indexed search if readers cannot locate entries. |
| Launch · Guides / Add a runner and Back up or restore | Two separate tasks with explicit success and recovery checks. | Quickstart §§2 and 4, [runner guide](../../../../packages/runner/README.md) and [lifecycle script](../../../../deploy/thermite). Test commands for the release. |
| Next · Concepts and reference | Choose a campaign mode, look up manifest keys and find compatible extensions. | Split mode explanations from the schema reference and [plugin index](../../../../plugins/README.md). Distinguish available plugins from what is installed. |
| Next · Examples | Compare one CPU optimization, one goal with acceptance checks and one research claim with sources. | Link each to a tested versioned example. State inputs, limitations, compute, outcome and reproduction steps. Keep as a backlog until evidence exists. |

### Visual direction

Use [Cobalt](../../../../plugins/theme-cobalt/theme.css) as the reference for this website and its app captures. The [base preset](../../../../packages/design-system/src/theme/presets/thermite.css) still contains warm fallback accents. This proposal leaves the installed theme alone. The public palette uses the cool direction throughout.

| Role | Light | Dark |
| --- | --- | --- |
| Page / inset surface | `#ffffff` / `#f7f9fc` | `#070a0f` / `#10161e` |
| Heading / body | `#0b1220` / `#4b5a72` | `#f4f7fb` / `#9aaac2` |
| Primary action / label | `#0c5db9` / `#ffffff` | `#38b2f6` / `#08101c` |
| Link and illustration / hairline | `#0c5db9` / `#dce4ef` | `#5cb8ff` / `#243044` |

- **Identity.** Keep the [blue flame mark](../../../../packages/ui/public/favicon.svg) beside the name. The one original illustration sketches the peaks in a hill climb. It is decorative, static and separate from the measured chart. Compare with a screenshot-first layout if it delays recognition of the product.
- **Type and space.** Use the app’s Geist face so labels match across screenshots and prose. Reserve monospace for literal inputs. Limit the desktop canvas to 1,146 px and docs text to 660 px. The lead scales from about 45 px on a phone to 78 px on desktop. Keep 16–20 px reading text, 1 px rules and 4/6/8 px corners. Use color sparingly outside the screenshot.
- **Screens and embeds.** Capture the same scenario in light and dark. Preserve status colors. Use the desktop overview at its natural aspect ratio, a separate phone summary and a close crop for the verdict. Give each a text equivalent and reserve its space. Match system appearance first, then honor the viewer’s toggle. For a future interactive embed, require a user gesture, fixed bounds, public fixtures only, keyboard access and a static fallback. Defer live demos.
- **Empty and failed states.** Omit unready navigation. If the image fails, retain the caption and written verdict. On a stale docs URL, name the release and link to its index. For a future empty search, show “No matches. Try an action name or browse the reference.” A missing generated reference should fail the publication build.

### Review evidence

[Standalone HTML](../mockups/v1-website.html) uses the external-surface exception in [the process](../process.md). It embeds Geist with its licence, the app mark and screenshots. No app patch or external CDN. To reproduce the source view at `9d965dfd`, run `npm --workspace=@thermite/ui run mockup`, open `/?embed=1&scenario=active-lab&theme=light#/runs/run_hc_matmul?tab=summary` on that local server, apply the repository’s Cobalt stylesheet and repeat in dark. The desktop crop excludes the sidebar and shows **Diff #2**. The phone overview uses a 390 px Summary capture.

| Check | Observed result |
| --- | --- |
| Offline Chromium · Overview, Verdict and four docs views | 1440 and 390 px in both themes, plus 320 px dark and 768 px light. All 36 combinations had zero horizontal overflow, console errors or failed requests. |
| Navigation | Keyboard activation, theme and image changes, mobile navigation, Back and a deep link on reload worked. |
| App capture | The separate fixture server logged a missing dashboards plugin module. The run summary and diff rendered. |
| Outside this review | Live campaign, installation, external link crawl, field performance and user testing. |

### Build scope after sign-off

| Proposed responsibility | Budget |
| --- | ---: |
| External site shell, landing page, responsive docs layout and theme under `docs/_site/` | 500 lines |
| Release-specific docs selection, generated reference rendering and link handling | 300 lines |
| Responsive media, static fallbacks and example controls | 160 lines |
| Route, release asset and browser checks | 240 lines |

Keep assets local. Choose the build tooling and file names after review. A CMS, analytics, hosted accounts and deployment are outside this phase.

**Cut order** — Leave indexed search and extra illustrations in the backlog. If space is tight, replace the interactive crop with a captioned still. Keep the written verdict and first-run path accessible at every size. Preserve release links and the generated reference.

### Release handoff

1. **Before cutover** keep v1 previews separate and clearly labelled. The mockup is offline and marked `noindex`. Preserve the published 0.2 installation path. At sign-off select the approved tag for all text, reference, examples and captures.
2. **Before replacing any routes** obtain a path-only inventory from the release process. Map existing documentation links to equivalent content or a version-specific archive. Check direct loads, anchors, redirects, canonical URLs, sitemap and a genuine 404. Avoid redirecting every legacy link to the homepage.
3. **Preserve machine consumers** per the [cutover runbook](../cutover-runbook.md). Test `/setup.sh`, `/join.sh`, `/agent-setup.txt`, `/examples/registry.json`, `/plugins/registry.json` and `/releases.json` as files. Check scripts against release sources and registry schema version 1, content type, CORS and caching. Fetch every example’s `yamlUrl` and verify its checksum as [Control](../../../../packages/control/src/registries.ts) does. An HTML fallback with a successful status must fail this check.
4. **At owner-approved release** point stable docs at the verified version, preserve old version links and test the same contract on the published origin. Keep the previous static artifact and routing map available for rollback. Site approval alone does not authorize a tag, domain change or deployment.

## 4. Checklist (Gate 6)

**M1. Agree on the skeleton**
- [ ] Settle the decisions below. Reconcile the public intake and proposed requirement ID in the ledger.
- [ ] Review the production shell with one example and one docs page before expanding the writing queue.
- [ ] Validate release-specific source paths, links, generated reference and installer/registry contracts.

**M2. Complete the approved content**
- [ ] Verify the first tutorial against the release on an approved clean Linux environment. Reconcile the sample, agent instructions and any references to duration. Replace every planned slot or leave its destination unpublished.
- [ ] Check light and dark at 1440 and 390 px, keyboard focus, contrast, reduced motion, zoom, long code, image failure, unknown URLs and zero page overflow, console errors or failed asset requests.
- [ ] Run site build and link checks, `npm run check -- --all`, `node scripts/checks/public.mjs --untracked` and release checks. Keep Portal, Thermy, generated reference, credits and ledger current in the same change.
- [ ] After human verification, archive this phase and its HTML together and update links.

**Human checks**
- [ ] A first-time reader can explain who measures the change and why this candidate passed without assuming the example is a promised result.
- [ ] A phone user can read the verdict, find prerequisites and see how to pause before opting into a live run.
- [ ] An operator can find the right release, look up `runs.list` and tell where a live call would run.

## 5. Open questions and owner sign-off (Gate 5)

1. **Which promise should lead?** Recommend “Autoresearch on your hardware.” The alternative “AI agents propose changes. Your benchmark decides.” foregrounds trust, but needs a second sentence to explain where the work runs.
2. **Keep the hill-climb illustration?** Recommend keeping it on desktop and comparing a shorter phone layout that brings the app higher. A screenshot-first opening is the fallback if visitors miss the example.
3. **What belongs in the first demo?** Recommend the labelled CPU run with its verdict. Reserve additional modes and a runnable embed until the first example is verified and readers need more.
4. **Where should Get started land?** Recommend the versioned CPU tutorial. Keep the independent API shortcut and defer the agent-led path until it reproduces the same sample.

- [ ] **Owner approved to build** — pending direct review. Record reviewer, date, decisions and any changes here before implementation.

## What the build changed

No production build yet. This review adds a phase brief, prior-art credits and an offline concept. Implementation differences, actual line count and outstanding tests belong here at Gate 6.
