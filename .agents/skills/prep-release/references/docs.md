# Docs: Diátaxis, Thermite doc map, changelog, and release notes

Thermite keeps one canonical documentation tree (`docs/` + `docs/manifest.json`) that feeds four
surfaces automatically: `usethermite.com` (Astro Starlight), Control's embedded zero-network `/docs`
Portal, Thermy's offline BM25 docs index, and GitHub.

Before editing or writing guides, read:
- `docs/writing-docs.md` (single-GFM dialect, frontmatter, relative links, `yaml thermite-validate`)
- `.agents/skills/write-docs/SKILL.md` (Diátaxis quadrant rules and failure modes)

## Diátaxis quick compass

| If the content… | …and serves the reader's… | …it belongs in | Failure mode to avoid |
| --- | --- | --- | --- |
| informs action | acquisition of skill | `docs/tutorials/` (`tutorial`) | branching choices or rationale digressions |
| informs action | application of skill | `docs/how-to/` (`how-to`) | teaching basics first or turning into a full schema table |
| informs cognition | application of skill | `docs/reference/` (`reference`) | narrative prose or opinionated advice |
| informs cognition | acquisition of skill | `docs/explanation/` (`explanation`) | numbered procedures or omitting trade-offs |

Keep one primary Diátaxis kind per page. Split and link when a page grows into two documents.

## Where each kind of change goes in Thermite

| A change that… | Goes in |
| --- | --- |
| changes first-time install or first campaign | `docs/tutorials/install.md`, `docs/tutorials/first-campaign.md`, and `agent-setup.txt` |
| adds or changes an operator workflow (campaigns, compute/pinning, Thermy, runners, Git, backups, MCP) | the matching guide in `docs/how-to/` (edit in place; create a new file only if no guide owns it, and register it in `docs/manifest.json` with `surfaces: ["website", "portal", "thermy"]` and `websiteSlug`) |
| adds or changes `thermite.yaml` fields or aliases | `docs/reference/campaign-yaml.md` (plus any affected `docs/how-to/` guide) |
| adds, renames, or removes `THERMITE_*` / `THERMY_*` env vars, ports, or host paths | `docs/reference/configuration-and-env.md` |
| adds or changes `CORE_ACTIONS`, REST routes, MCP tools, or CLI commands | `docs/reference/api-mcp-cli.md` — **generated** via `npm run docs:generate` (never hand-edit) |
| adds or changes `PluginApi` hooks, `PLUGIN_UI_SLOTS`, or `plugin-breaks.json` | `docs/reference/plugin-api-and-slots.md` and `docs/how-to/author-a-plugin.md` |
| changes architecture, judging math, campaign modes, open-core boundaries, or isolation model | the matching page in `docs/explanation/` |
| changes a bundled or external plugin | that plugin's `README.md` (`> 200` B), its `plugin.json` description, `plugins/README.md`, and `plugins/registry.json` via `npm run registries:generate` |
| changes a starter template under `examples/` | `examples/<domain>/<slug>/{thermite.yaml,metadata.json}` and `examples/registry.json` via `npm run registries:generate` |
| changes a documented Control UI view | `docs/assets/screenshots/*.webp` via `npm run docs:screenshots -- --filter <target-id>` (inspect every changed WebP; check budgets and `0` orphans) |
| changes a headline capability or repo layout | `README.md` (headline capabilities only) and `AGENTS.md` (only if package/plugin/workflow shape changed) |
| finishes a phase or requirement | `docs/plan/v1/requirements.md` (`REQ-NNN`), `CREDITS.md` (new external works), and `## What the build changed` in the phase doc |

### Thermite house rules (`docs/writing-docs.md` + `npm run check:docs`)

- **Single GFM dialect:** Require `title`, `description`, and `diataxis` YAML frontmatter in
  `docs/**/*.md`. Start body headings at `##` (no duplicate `# H1`). Use zero Starlight-only MDX
  imports or `:::` directives.
- **Portable relative links:** Link across docs with relative `.md` paths (`../reference/api-mcp-cli.md`).
  Never link to retired v0.2 paths.
- **No volatile hardcoded counts in prose:** Link to the generated tables instead of repeating
  action/slot/plugin counts in prose. Concrete technical limits (such as `64 KiB`, `50` active
  drafts, `1,000`-row export limit) should be stated directly.
- **Validated YAML examples:** Tag complete manifests with ```` ```yaml thermite-validate ```` so
  `npm run check:docs` parses them strictly.
- **Plain words, honest claims:** Present tense, "you" for the operator, UI paths in bold with `›`
  (**Compute › Add machine**, **Setup › System**). Describe behavior and boundaries — never promise
  "unbreakable" or "completely secure".
- **Public-safe examples only:** `control.example.com`, `127.0.0.1`, or RFC 5737 doc IPs. Zero
  private hostnames, home paths, or secrets.

## Changelog (`docs/changelog.md`)

`docs/changelog.md` is the canonical v1 changelog rendered on `usethermite.com/docs/changelog/`,
Control `/docs`, and Thermy's offline docs index. (Root `CHANGELOG.md` is the archived v0.2.x
history and stays untouched.)

Format each release section newest-first:

```md
## v<version> · <DD Month YYYY>

<One-sentence summary of the release.>

**Before upgrading:** <List new SQL migrations by id, whether runners need `join.sh --upgrade`, any
`libfx` / `thermy_fxbot` updates, or manual steps. Omit if none.>

- **<Headline capability or fix in plain words>:** <What operators now get or what stopped breaking,
  with a relative link to the owning guide where helpful.>
- **For plugins / API:** <Only when `CORE_ACTIONS`, `PluginApi`, or `minThermite` changed.>
```

During Pass 2 prep, if the release date isn't final yet, either use `## v<version> · Unreleased` or
the planned cut date and finalize it in the cut commit.

## Release notes (`docs/releases/<version>.md`)

`docs/releases/<version>.md` is a short, plain-English TL;DR post written for real users — easy to
paste straight into Discord, social posts, and GitHub Releases (`.github/workflows/release.yml`
prepends it directly to the GitHub Release above the verified container digest and install lines).

Copy this exact shape:

```md
Thermite v<version> is out!
Thermite: Autonomous research on any hardware.

https://usethermite.com/docs/changelog/

Before upgrading: <plain-English note on what happens to existing runs, campaigns, and runners, and whether anything needs updating>

Changes:

- <one plain line for each thing a user would actually notice, newest headline first>
- New Plugin: <Name> => <what it gives you>
- Bug fix: <what stopped going wrong, in everyday words>
```

Rules for `docs/releases/<version>.md`:

- **Exact opener:** Line 1 must be `Thermite v<version> is out!` (`.github/workflows/release.yml`
  refuses to publish a tag without it). Line 2 must be the home page's plain tagline
  (`Thermite: Autonomous research on any hardware.`), so a post shared on its own makes sense to
  someone who has never heard of Thermite.
- **Write for users, not engineers reading a git diff:** Keep internal jargon out of the TL;DR.
  Do **not** mention SQL migration IDs (`018_campaign_drafts`), table names, `CORE_ACTIONS`, Zod
  schemas, `sysfs`, `cgroup v2`, `--cpuset-cpus`, SSE, `PolicyGrant`, `PluginApi`, mockup
  harnesses, test suites, or routine dependency bumps. Technical details belong in
  `docs/changelog.md`, not here.
- **Plain-English `Before upgrading:` (only when needed):** Keep it above `Changes:` so nobody
  misses it. Say what happens to their data and runners in everyday words — for example:
  `"The update adds a database table and backs up first; your runs, campaigns, and settings carry on as they were. Runners on v1.0.0-alpha.2 keep working, and upgrading them turns on CPU core pinning."`
  Omit `Before upgrading:` when there are no database changes, runner notes, or manual steps.
- **Short, concrete bullets:** One line per user-visible change, newest headline first. Start with
  what the user can now do or what stopped breaking. Add `See https://usethermite.com/docs/...` at
  the end of a headline bullet when there is a matching guide. Leave out developer-only changes
  unless a plugin author must act.
- **Discord-safe plain Markdown:** No bold (`**`), no tables, no nested lists, and avoid backtick
  soup unless quoting an exact command or error message a user actually saw. Use full
  `https://usethermite.com/...` URLs (so links work everywhere and pass `npm run check:docs`).
- **Too-techy vs. user-friendly examples:**
  - *Too techy:* `Added Linux sysfs CpuTopology probing, --cpuset-cpus wall enforcement, and campaigns.drafts_* CORE_ACTIONS backed by migration 018_campaign_drafts.`
  - *Right tone:* `Pin CPU cores to workers and judges: on multi-core and hybrid P-core/E-core machines, split a CPU host into separate worker and judge pools so benchmarks aren't thrown off by background work. See https://usethermite.com/docs/how-to/allocate-compute-and-gpu-pools/`
  - *Right tone:* `Save and resume campaign drafts: leave New campaign at any time and pick up where you left off from Continue a draft or straight from Thermy, with your config and chat intact. See https://usethermite.com/docs/how-to/create-a-campaign/`
- **Leave `docs/releases/<version>.md` uncommitted during prep** so the owner can read and tweak it
  in the hand-off, then commit it in the release cut commit.
