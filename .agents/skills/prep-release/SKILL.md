---
name: prep-release
description: >-
  Get Thermite's open release branch ready to cut. Reviews everything since the last v* tag for
  gaps, risks, and issues (informational report only), brings canonical docs, docs/manifest.json,
  generated API/registry/screenshot artifacts, docs/changelog.md, and draft release notes up to date
  by Diátaxis, and runs release-level checks from a clean clone (full workspace check pipeline,
  PostgreSQL 18 + NATS upgrade from the previous tag, runner/plugin compatibility, production
  container build and smoke checks, browser checks, and gitleaks). Use when the owner runs
  /prep-release, says a version is nearly done, asks what's left before a release, or wants a
  release branch reviewed, documented, and verified before cutting, even without naming the skill.
---

# Prep a Thermite release

Get the open release branch (such as `v1/alpha.3`) ready for the owner to cut, in three passes and a
hand-off:

1. **Review:** what this release could break, leave out, or get wrong for Control operators, runner
   hosts, CLI/MCP users, and plugin authors. Report it, and fix nothing.
2. **Docs:** every user-visible change lives on the right Diátaxis page in `docs/` +
   `docs/manifest.json`, derived docs/registries/screenshots are fresh, `docs/changelog.md` has the
   release highlights, and the shareable release post is drafted.
3. **Checks:** the branch passes the full check pipeline, upgrades cleanly from the previous `v*`
   tag on real PostgreSQL 18 + NATS, builds and smoke-checks the container image, verifies runner and
   plugin compatibility, and passes `gitleaks` — proven from a clean clone.

The owner decides when to cut. This skill does not bump version numbers, merge into `main`, tag,
push, or publish until the owner explicitly gives the go-ahead.

## Ground rules

Each rule protects live work and public-repo invariants:

- **Stay on the open release branch in the main tree.** Dev servers, mockup servers, or other work
  may be reading from it. Never switch branches in the main checkout. Put the previous tag and clean
  test checkouts in clones under a temporary folder (`mktemp -d`).
- **Keep every check disposable and isolated.** Give each check its own container names
  (`thermite-prep-*`), data/work directories, secret key file, and free localhost ports (`ss -ltn`).
  Never point a check at a live dev Control instance, real lab runners, or real GPUs. Stop only the
  PIDs and `thermite-prep-*` containers you started, and remove temporary images and directories
  when finished.
- **Don't publish.** No `git push`, no merge into `main`, no `git tag`, no GitHub Release creation,
  and no live runner upgrades. Pushing a `v*` tag triggers `.github/workflows/release.yml` (GHCR
  multi-arch build + draft GitHub Release), and pushing `main` updates `usethermite.com`. The owner
  runs or approves those explicitly.
- **Don't change the host machine.** No new OS users, firewall rules, systemd/launchd units, or
  global installs. If a check needs an unavailable engine or tool, mark it `not run` with the
  reason.
- **Report only what ran.** Every check is `passed`, `failed` (with output), or `not run` (with
  the reason). A lead from `scope.mjs` is not a finding until verified in code.
- **Public repo hygiene.** Never write private hostnames, machine names, private IPv4/IPv6
  addresses (only `127.0.0.1`, `0.0.0.0`, and RFC 5737 doc ranges `192.0.2.0/24`, `198.51.100.0/24`,
  `203.0.113.0/24`), home paths, personal emails, lab campaign names, or secrets — including in
  commit messages (`npm run check:public` does not scan commit messages). Security findings belong
  in the chat report only, never in public docs or release notes.
- **Leave unrelated files alone.** Do not stage, edit, or delete unrelated untracked files (such as
  future phase stubs), `.agents/`, `.claude/`, or `skills-lock.json` unless asked.
- **Write in plain words.** Short sentences, concrete impact (who sees what), no vague claims.

## 0. Scope

- **Version and previous tag:** Take the target version from the argument (such as `1.0.0-alpha.3`)
  or infer it from the active branch (`v1/alpha.3` → `1.0.0-alpha.3`, `v1/1.0.0` → `1.0.0`,
  `release/<ver>` → `<ver>`). The previous release is the latest `v*` tag from
  `git describe --tags --abbrev=0 --match 'v*' HEAD`.
- **Run the scope script** from the repository root:
  ```sh
  node .agents/skills/prep-release/scripts/scope.mjs [version] [previous-tag]
  ```
  It changes nothing and prints:
  - branch, `main` ancestry check, commit count, version parity state, and working tree status
  - changed files grouped by package, plugin, bundled plugin, docs, and deploy area
  - `CORE_ACTIONS`, `PLUGIN_UI_SLOTS`, and `REST_NON_ACTION_ALLOWLIST` diffs
  - core (`packages/control/src/record/migrations.ts`) and plugin SQL migrations (flagging any edit
    to a shipped migration)
  - bundled and external plugins (`version`, `minThermite`, changed files, registry sync)
  - `packages/core/src/plugin/` API diff vs `packages/core/src/plugin/plugin-breaks.json`
  - runner/wire schema changes (for `minRunnerVersion` review)
  - dependency changes (highlighting `libfx` and `@iammrduncan/fxbot-sdk`)
  - new or removed `THERMITE_*` / `THERMY_*` environment variables vs
    `docs/reference/configuration-and-env.md`
  - docs changes, touched active/completed phase docs (unchecked boxes, unarchived Human Checks),
    `docs/changelog.md`, and `docs/releases/<version>.md`
  - version-parity files currently holding the previous version
  - added lines worth inspecting (`TODO`/`FIXME`, home paths, tailnet hostnames, emails, secrets)

  Its `check:` lines are leads to inspect, not verdicts.
- **Read** `docs/changelog.md`, `git log --format='%h %s' <previous>..HEAD`, and every phase doc
  touched in `<previous>..HEAD` under `docs/plan/v1/phases/` (active and `_completed/`). Check
  their Gate 6 checklists, Human Checks, open questions, and `## What the build changed`.

Tell the owner in two or three lines what the release holds, then continue to Pass 1.

## 1. Review: gaps, risks, and issues

Read [references/review.md](references/review.md). It holds the lenses, severity scale, and report
template. Walk every lens against `<previous>..HEAD` and the touched phase docs.

- **Verify every finding** by reading the actual code and citing `path:line`. False positives waste
  the owner's time.
- **For a large release** (more than ~60 changed files), fan out read-only `research` subagents by
  area: (1) `core` + `harness-libfx` + `cli`, (2) `control` + bundled plugins, (3) `runner` +
  `deploy` + external plugins, (4) `ui` + `design-system` + `website`/`docs`. Give each the lenses
  and require `file:line` evidence, then verify every returned finding yourself before reporting.
- **Post the review report in chat** using the template in `references/review.md`. Fix nothing in
  this pass — the owner decides what to fix and when.
- **Don't wait for an answer.** Continue straight into Pass 2.

## 2. Docs

Read [references/docs.md](references/docs.md), `docs/writing-docs.md`, and `.agents/skills/write-docs/SKILL.md`
(if authoring or restructuring pages). Then:

1. **Match commits and `docs/changelog.md` both ways.** Every operator-visible change since
   `<previous>` gets a clear bullet in `docs/changelog.md` under a draft section for the release
   (or `## Unreleased` if the owner hasn't locked the date yet). Any bullet not backed by code goes
   into the review report.
2. **Give each change its Diátaxis home.** Edit existing canonical pages in `docs/` in place before
   adding new ones. Any new guide must have `title`/`description`/`diataxis` frontmatter, zero
   duplicate `# H1`, zero Starlight-only MDX tags, and an entry in `docs/manifest.json` (`surfaces:
   ["website", "portal", "thermy"]`, `websiteSlug`).
3. **Verify reference accuracy against code:**
   - `docs/reference/campaign-yaml.md` (new YAML keys, aliases, defaults)
   - `docs/reference/configuration-and-env.md` (new/changed `THERMITE_*` / `THERMY_*` vars, ports,
     paths)
   - `docs/reference/plugin-api-and-slots.md` (new `PluginApi` hooks, `PLUGIN_UI_SLOTS`,
     `plugin-breaks.json`)
   - `docs/reference/api-mcp-cli.md` — regenerate with `npm run docs:generate` (never hand-edit)
4. **Sync derived registries & supporting docs:**
   - Run `npm run registries:generate` if templates, plugins, `commercial.json`, or `releases.json`
     changed (do not bump `package.json` version yet during prep).
   - Update affected package/plugin `README.md` files, `docs/plan/v1/requirements.md` (`REQ-NNN`),
     `CREDITS.md` (for any new external dep/paper/asset), `README.md` (only if headline product
     capabilities changed), and `AGENTS.md` (only if repo shape or workflow changed).
   - Verify `## What the build changed` is accurate in touched phase docs; flag any built phase doc
     and mockup still waiting on owner Human Checks before archiving into `_completed/`.
5. **Refresh documented screenshots if UI views changed.** Run targeted captures via
   `npm run docs:screenshots -- --filter <target-id>` (or full `npm run docs:screenshots` if broad),
   visually inspect every modified WebP in `docs/assets/screenshots/`, and confirm budgets and `0`
   orphans via `npm run check:docs`. Commit screenshot refreshes in their own commit.
6. **Draft `docs/releases/<version>.md`** as a short, easy-to-post plain-English TL;DR for users
   (Discord and GitHub Releases — no super-techy jargon, no migration IDs, no bold/tables/nested
   lists), following the exact format and examples in `references/docs.md`. Leave it uncommitted
   during prep (it lands in the release cut commit), and verify `npm run check:docs` passes with it
   present.
7. **Validate docs and public hygiene:**
   - `npm run check:docs`
   - `npm run docs:generate -- --check`
   - `npm run registries:generate -- --check`
   - `npm run build:website`
   - `git diff --check`
   - `node scripts/checks/public.mjs --untracked`
8. **Commit docs updates on the release branch** in clean, topic-scoped commits with public-safe
   commit messages (leaving `docs/releases/<version>.md` uncommitted for the release commit).

Fix wrong or missing docs in this pass. Any product bug discovered while verifying docs goes into
the review report, not into a silent code edit.

## 3. Checks

Read [references/checks.md](references/checks.md) and run every applicable check from a clean clone
of the release branch. Record every check in a table: `passed`, `failed` (with output), or
`not run` (with the reason). Clean up all temporary containers, images, PIDs, and folders when done.

## 4. Hand-off (and Cut Sequence)

End with one concise, actionable hand-off message:

- **Verdict:** ready to cut, or not ready (citing blocker count from Review and failed Checks).
- **Review findings summary:** link/refer to the numbered report above so the owner can reply
  `"fix 1 and 3"` or `"cut it"`.
- **Docs commits:** one line per commit made on the release branch.
- **Checks table:** `Check | Result | Detail`.
- **What only a person can check:** pulled from the touched phase docs' Human Checks (real hardware,
  real GPUs/hybrid CPUs, real provider accounts, live runner upgrades, real mobile browsers) plus
  whether any completed phase doc + mockup should be archived into `_completed/` before cutting.
- **`minRunnerVersion` confirmation:** state whether existing `<previous>` runners remain
  wire-compatible (so `releases.json` can keep `minRunnerVersion: "<previous>"` or bump to
  `<version>`).
- **Draft release notes text:** the full contents of `docs/releases/<version>.md` for the owner to
  read.
- **Cut sequence (executed only after the owner says go):**
  1. Archive any owner-verified phase docs + mockups into `_completed/` (updating relative links and
     `mockup.json`, verifying `npm run ui:mockup:patch -- check`).
  2. Bump `<version>` across every version-parity file:
     - Root `package.json`, `package-lock.json` (`npm install --package-lock-only`), workspace
       `packages/*/package.json` (except independent `@iammrduncan/magnesium`), and
       `deploy/signal/package.json`
     - `packages/core/src/index.ts` (`THERMITE_VERSION`)
     - `setup.sh`, `join.sh`, `deploy/thermite` (`THERMITE_VERSION_DEFAULT`), `deploy/compose.yaml`
     - `scripts/generate-api-docs.mjs`, `scripts/build-website.mjs`, `docs/how-to/add-a-runner.md`,
       and any version-asserting tests (`packages/cli/tests/deploy.test.ts`,
       `packages/control/tests/api-website-renderer.test.ts`, `packages/core/tests/registries.test.ts`)
     - Finalize `docs/changelog.md` date/heading and `docs/releases/<version>.md`
     - Run `npm run docs:generate` and `npm run registries:generate` (and set `minRunnerVersion` in
       `releases.json` per the owner's decision, re-running `npm run registries:generate -- --check`)
  3. Commit on the release branch (`git add ... && git commit -m "release: cut Thermite v<version>"`),
     then re-run the clean-clone `npm run check -- --all` + `gitleaks` check on that exact commit.
  4. Give the owner (or run, only if the owner explicitly instructs) the publish block without
     switching the main tree onto `main`:

     ```sh
     git tag -a v<version> -m "Thermite v<version>" HEAD
     git push origin <release-branch> <release-branch>:main v<version>
     git fetch origin main:main
     git switch -c v1/<next> && git push -u origin v1/<next>
     ```

  5. Remind the owner of the post-push steps:
     - Approve the `ci` environment gate in GitHub Actions so `.github/workflows/release.yml`
       validates `docs/releases/<version>.md` + `docs/changelog.md`, builds and verifies the
       multi-arch `ghcr.io/iammrduncan/thermite:v<version>` image, and creates the draft GitHub
       Release with `docs/releases/<version>.md` right at the top.
     - Review the draft GitHub Release, confirm anonymous `ghcr.io` pull, publish the release, and
       paste `docs/releases/<version>.md` into Discord / announcements.
     - On the new `v1/<next>` branch, update the `Active branch:` line in `AGENTS.md` to `v1/<next>`.

  Ask which version comes next (default: next alpha/prerelease or patch/minor).
