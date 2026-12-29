# Documentation Refresh, Single-Source Pipeline & Registry Parity (v1)

**Track:** `Phase / Architecture`  
**Status:** `Completed (Archived — Gate 6 Closed)` *(Gate 5 approved `2026-12-24`, Decisions `1A`–`6A`; archived to `phases/_completed/` on `2026-12-29`)*  
**Intake (Gate 1):** Proposed Requirements `REQ-155`–`REQ-159` ([`requirements.md`](../../requirements.md), refining `REQ-001`, `REQ-031`, `REQ-101`–`REQ-102`, `REQ-146`, `REQ-154`) · Wave / Goal `v1.0 / Goal 8 Close-Out`  
**UX Mockup (Gate 4):** `N/A for core Control web app` (`0` changes under `packages/ui/src/app/**`); localized Portal `/docs` bug fixes & frontmatter rendering verified live via `npm run dev:portal` at `1440px` / `390px` in Light & Dark (see [§3.6](#36-ux--ia-verification-surface-gate-4) & [Gate 5 Decision #4](#5-open-owner-decisions--gate-5-sign-off-hard-stop))  
**LOC bound:** `<= 2,200` LOC across code, scripts, Dockerfile, and tests (excluding Markdown prose & auto-generated outputs)

- **One source of truth across all four doc surfaces:** Canonical Diátaxis guides in `docs/` + `docs/manifest.json` and single-source `CORE_ACTIONS` / `ERGONOMIC_CLI_COMMANDS` metadata feed `usethermite.com`, the embedded Control `/docs` Portal, Thermy's offline BM25 index, and `docs/reference/api-mcp-cli.md` with zero hand-duplicated copies.
- **Honest, complete v1 documentation and deterministic screenshots:** Refresh every stale README and guide against live `v1` behavior (Campaign Setup v3, Thermy + Pages, bundled `web`/`dashboards`/`notebooks`, Open-Core boundaries, v1 Security), add all 9 missing plugin READMEs, and ship a reproducible public-safe Playwright screenshot script (`npm run docs:screenshots`) with zero Control Docker image bloat.
- **Clean registries, honest updates, and ratchet-free CI governance:** Decouple registries and the website completely from legacy `docs/_site/`, fix live update/header/Portal bugs, cut `~155+ MB` of accidental website bloat from `deploy/Dockerfile`, and enforce structural doc & registry parity in `npm run check:docs` with zero `--lower` baseline ratchets.

**What prompted this:** Rapid shipping of Thermite v1 (`v1-website`, `thermy`, `thermy-context`, `new-campaign-v3`, `web-plugin`, `notebooks`, `dashboards`, `machinelearning-models`, `skills-mcp`, Magnesium surface themes) left four independent documentation corpora, drifted counts across package/root READMEs, 9 plugins without a `README.md`, a `docs/_site/` split-brain in registry/website scripts, an accidental Docker image bloat leak, and unvalidated public headers/update commands. Before `v1.0.0` cutover, docs, screenshots, registries, and future-phase governance must converge onto one verified pipeline.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` (documentation architecture, build/check scripts, public registries, Control Portal `/docs`, and bundled Thermy doc adapter) — satisfies [`README.md`](../../README.md) §1 & [`decisions.md`](../../decisions.md) §1 Rules 2–3: every workspace package and plugin plugs into the shared manifest, `CORE_ACTIONS` API docs, and registry/CI verification pipeline, and Thermite Control needs accurate registries, update checks, and offline `/docs` + Thermy docs to run.

- **Smallest `PluginApi` hook needed:** `None` (`0` new `CORE_ACTIONS`, `0` new `PLUGIN_UI_SLOTS`, `0` new SQL migrations, `packages/core/src/plugin/plugin-breaks.json: []`).
- **Idle cost / footprint impact:** `0` new runtime processes, `0` timers, `0` DB tables, `0` new npm **runtime** dependencies (pins transitive `sharp@0.35.6` explicitly in root `devDependencies`, `0` lockfile tarball delta), and `0` image bytes in `packages/ui/dist/`. Adding `.dockerignore` and excluding `packages/website/` + `docs/assets/` from `deploy/Dockerfile` **removes ~155+ MB** (`astro`/`@astrojs`/`starlight-*` `node_modules` + `2.49 MiB` website media) currently leaked into the production Control container image.

---

## 1. Problem, Ground-Truth Baseline & Prior Art (Gates 1–2)

### 1.1 Verified `v1` Ground-Truth Baseline vs. Current Drift

Every metric below was audited directly against the live `v1` working tree:

| Metric | Verified `v1` Truth (Source of Truth) | Current Drift Across Docs & Scripts |
| --- | --- | --- |
| **`CORE_ACTIONS`** | **90** across **21** namespaces (`packages/core/src/api/actions.ts`) | `35` (`packages/{control,cli}/README.md`), `55` (`docs/README.md:12`), `58`/`59` (`packages/{README,core/README}.md`), `89` (`README.md`), `"35/35"` fallback (`packages/ui/src/portal/DocsView.tsx:397`), hardcoded `"90"` (`soul.ts:57`) |
| **Special non-MCP routes** | **33** (`packages/control/src/door/portal.ts:278-568`, `docs/reference/api-mcp-cli.md`) | Omitted or outdated across package READMEs |
| **Ergonomic CLI workflows** | **20** (`ERGONOMIC_CLI_COMMANDS` in `packages/cli/src/ergonomic.ts:1486-1497`) | `15` (`packages/cli/README.md`), `18` (`docs/README.md:12`, `CONVENTIONS.md:68`), `19` (`README.md`, `packages/README.md`); `scripts/generate-api-docs.mjs:91-235` hand-maintains a stale copy missing `logs tail` with outdated `pull` flags |
| **Workspace packages (`packages/*`)** | **8** (`cli`, `control`, `core`, `design-system`, `harness-libfx`, `runner`, `ui`, `website`) | `7` (`AGENTS.md:17`, `packages/README.md`, `CONVENTIONS.md` omit `website`) |
| **External OSS plugins (`plugins/*`)** | **14** (**9** have `README.md`; **5 missing**: `machinelearning-models`, `skills-mcp`, `theme-dracula`, `theme-high-contrast`, `theme-slate`) | `plugins/README.md` omits `machinelearning-models` & `skills-mcp`; `knowledge-{semantic,ingest-pdf}/README.md` falsely state "no UI slots" despite declaring `knowledge.toolbar` |
| **Bundled Control plugins (`packages/control/src/plugins/*`)** | **6** (`dashboards`, `git-sync`, `nats`, `notebooks`, `thermy`, `web`; **4 missing `README.md`**: `dashboards`, `git-sync`, `thermy`, `web`) | `packages/control/README.md` lists only `git-sync` & `nats`; `scripts/generate-registries.mjs:557` omits `"thermy"` from `requiredBundled` |
| **Commercial catalog (`plugins/commercial.json`)** | **6** (`auth-users`, `dashboards-pro`, `distill-sft` [Pro]; `audit-siem`, `auth-sso`, `compute-k8s` [Enterprise]) | `docs/v1-quickstart.md:461,473` and `ergonomic.ts` CLI docs describe Pro capabilities (`dashboards.editable`, Explorer `50k` rows + `--include-payloads`) as unconditional OSS (OSS cap is `OSS_FREE_MAX_EXPORT_ROWS = 1_000` in `packages/core/src/telemetry/export.ts:10`) |
| **`PLUGIN_UI_SLOTS`** | **14** (`packages/core/src/plugin/manifest.ts`) | `2` (`packages/ui/README.md`), `6` (`docs/README.md:26`), `8` (`plugins/README.md`), `11` (`docs/plan/v1/phases/_template.md:46`) |
| **Core state machine & DB** | **55** `DOMAIN_EVENT_TYPES`, **7** `EFFECT_KINDS`, **30** `CONTROL_TABLES` / **17** `MIGRATIONS` | `packages/core/README.md`: `21` events / `8` effects (`invoke_harness_turn` removed) / `10` of `15` exports; `packages/control/README.md`: `23` tables |
| **Magnesium (`@iammrduncan/magnesium`)** | **19** exports incl. `./avatars`, `./charts`, `Cozy` (default) / `Glass` / `Crisp` materiality | `packages/design-system/README.md` omits `./avatars`, `./charts`, and surface styles |
| **Disconnected doc manifests** | Website (`13` files in `packages/website/src/content/docs/docs/`), Portal (`27` `?raw` files in `docs-catalog.ts`), Thermy (`35` files in `docs-index.ts`), Repo `docs/` (`5` files incl. 701-line `v1-quickstart.md`) | Four separate lists, `0` parity checks, `0` overlap between Website's 13 Diátaxis guides and Portal/Thermy; 6 core API groups (`logs`, `llm_requests`, `ideas`, `templates`, `explorer`, `analytics`) mislabeled `(Plugin)` in Portal (`types.ts:144-167`, `ApiReference.tsx:280-284`) |

### 1.2 Root Causes of Drift

1. **`docs/_site/` vs. `packages/website/` split-brain:** `scripts/generate-registries.mjs:40-41` hardcodes `SITE_PUBLIC_DIR_REL = "docs/_site/public"`, writing `releases.json` and validating `_headers` only in the dead v0.2 site while leaving live `packages/website/public/_headers` completely unvalidated. `scripts/build-website.mjs:88,121-133` still reads `docs/_site/public/releases.json` and scans `docs/_site/src/content/docs/` for v0.2.4 redirects. Governance files (`process.md:106,125`, `_template.md:70`, `docs/writing-docs.md`, `cutover-runbook.md`) still point contributors to `docs/_site/`.
2. **Four disconnected documentation surfaces with zero parity checks:** Website guides (`packages/website/src/content/docs/docs/`), Portal (`docs-catalog.ts`), Thermy (`docs-index.ts` + `deploy/Dockerfile:57-62`), and `docs/v1-quickstart.md` evolved independently. Adding a feature updated at most one surface.
3. **Website & repo Markdown links unchecked in `npm run check`:** `scripts/check.mjs:42-51` runs `docs:check` (only `api-mcp-cli.md`) and `registries:check` (targeting `docs/_site/public/`), never running `build:website` (`check-website.mjs`) or checking relative Markdown links, missing READMEs, or YAML example validity. Meanwhile `.github/workflows/ci.yml:50-53` redundantly re-runs both `--check` scripts right after `npm run check -- --all`.
4. **Hardcoded volatile counts & weak phase-template gates:** Hand-written prose repeats volatile counts (`89 actions`, `7 packages`, `18 CLI commands`, `11 slots`), and `_template.md:70` has a single generic `docs/_site/` checkbox with no pre-build docs/README/screenshot/registry impact table.
5. **Accidental Docker bloat leak (`deploy/Dockerfile`, no `.dockerignore`):** `deploy/Dockerfile:21` copies all of `packages/` (including `packages/website/` and its `2.49 MiB` of `public/media/`), causing `npm prune --omit=dev` (line 29) to retain `~155 MB` of `astro`, `@astrojs`, and `starlight-*` dependencies in the production Control runtime image (line 52–53).
6. **Manual screenshots & broken update/endpoint details:** Website captures were taken manually with no capture script or byte budget; `system.updates` (`handlers.ts:8281`) hardcodes `https://usethermite.com/join.sh` without `--version v<controlVersion>`, `buildReleasesRegistry()` (`generate-registries.mjs:697`) overwrites release history to 1 element, and `.github/workflows/release.yml` is untouched v0.2.x.

### 1.3 Active Phase Overlaps & Explicit Non-Goals

- **Completed/archived phases absorbed into refreshed docs:** `v1-website.md` (`REQ-154`), `thermy.md` (`REQ-140`–`REQ-143`), `thermy-context.md` (`REQ-144`–`REQ-149`), `new-campaign-v3.md` (`REQ-150`–`REQ-153`), `web-plugin.md` (`REQ-134`–`REQ-139`), `teacher-visibility-session-isolation.md` (`REQ-131`–`REQ-133`), and `runner-join-networking-hardening.md` (`REQ-121`–`REQ-123`) are implemented phases (tracked in `docs/plan/v1/phases/_completed/` in the live tree). `doc-refresh` refines `REQ-146` and `REQ-154` without duplicating them.
- **Sequencing with pre-Gate-5 active drafts (`docs/plan/v1/phases/`):** `plugin-registry.md` (community `listed` tier, `check-listings.mjs`, remote `plugin-breaks.json`) sequences cleanly *after* `doc-refresh` on top of the cleaned `plugins/registry.json` and `packages/website/public/` contract. Other active drafts (`charts-graphics-thermy.md`, `formal-verification.md`, `multi-step-hillclimb.md`, `plugin-lifecycle-hooks.md`, `use-case-buildout.md`) remain untouched in `docs/plan/v1/phases/`.
- **Explicit Non-Goals (Out of Scope for `doc-refresh`):**
  1. **Zero Core Control Web App UI/IA changes:** No changes to `packages/ui/src/app/**`, the 5 core nav slots, the 14 plugin UI slots, or `@iammrduncan/magnesium` primitives/tokens.
  2. **No website visual redesign or Dark-mode site toggle:** Keeps the owner-approved light Starlight website shell from `REQ-154` (`Light.astro`).
  3. **No commercial plugin internals in the public repo:** Open-Core boundaries and public catalog names/tiers match existing OSS `plugins/commercial.json` strictly; private commercial implementation docs live outside this public repository.
  4. **No `.github/workflows/release.yml` container pipeline rewrite** *(unless owner opts in at Gate 5 Decision #6)*: Track rewriting v0.2's `release.yml` (`containers/Containerfile`, `thermite-rig`) as a dedicated `v1.0.0` cutover blocker so `doc-refresh` stays bounded.
  5. **No flaky cross-OS pixel-diff CI & no `--lower` check ratchets:** Strictly obeys [`process.md`](../../process.md) Red Line #8 (`DROP-07`).

### 1.4 Prior Art (Gate 2)

| Pattern / System | License & Credit Status | What Thermite Adopts in `doc-refresh` |
| --- | --- | --- |
| **Diátaxis** (`diataxis.fr`) + repo `write-docs` skill | CC BY-SA 4.0 (already in `CREDITS.md`) | Strict 4-quadrant split (**Tutorials / How-to / Reference / Explanation**); one page = one primary reader job; split 701-line `docs/v1-quickstart.md` monolith cleanly. |
| **Astro Starlight + `fxbot` docs pipeline + `llms.txt`** (`llmstxt.org`) | MIT / Apache-2.0 (already in `CREDITS.md`) | One canonical Markdown tree staged into Starlight (`packages/website`), generating HTML, sibling `.md`, `/llms.txt`, `/llms-small.txt`, `/llms-full.txt`, `_llms-txt/{docs,api}.txt`, Pagefind search, and `starlight-links-validator` checks. |
| **Cloudflare `cloudflare-docs` pattern** (Astro Content Collections + Zod on Pages) | CC BY 4.0 / MIT (conceptual pattern; zero code copied) | Schema-validated frontmatter (`title`, `description`, quadrant folder match) + deterministic API/catalog generation + validated Cloudflare Pages `_headers` and `_redirects`. |
| **Stripe / Markdoc docs-as-code** | Conceptual pattern (zero code copied) | Publish static machine-readable `/api/openapi.json` and `/api/catalog.json` alongside human API docs, and validate fenced `thermite.yaml` doc blocks against live `parseCampaignYaml(..., { strict: true })`. |
| **Playwright + `sharp` deterministic capture** (`playwright-core@1.65.0`, `sharp@0.35.6`) | Apache-2.0 (`0` new runtime deps; pin existing transitive `sharp@0.35.6` in root `devDependencies` + credit in `CREDITS.md`) | Reproducible headless captures against seeded in-process PGlite `dev:portal` with frozen clock, `reducedMotion: "reduce"`, explicit Light/Dark init script, DOM secret scan, and WebP compression budgets. |
| **Ratchet-free binary CI guardrails** (pure Node + existing `parse5`) | MIT (`0` new deps; zero external Rust binaries like `lychee`) | Fast (`< 1s`) binary invariants (`npm run check:docs`): broken relative links/anchors, missing package/plugin READMEs, manifest↔Dockerfile parity, YAML parsing, screenshot existence/budgets/0 orphans, and `0` stale `docs/_site/` references. |

---

## 2. Key Takeaways & Proposed Requirements (`REQ-155`–`REQ-159`)

1. **Stage canonical `docs/` into Starlight rather than bypassing `src/content/docs/`:** Direct inspection of `node_modules/starlight-page-actions/index.ts:212-270` proves `viteStaticCopy` hardcodes `src: "src/content/docs/**/*.{md,mdx}"`. Staging `docs/` into git-ignored `packages/website/src/content/docs/docs/` during `scripts/build-website.mjs` (matching existing git-ignored `api/`) preserves `.md` sibling exports, Copy Markdown, `llms*.txt`, Pagefind, and `starlight-links-validator` with zero hacks.
2. **Eliminate volatile counts and duplicate tables at their source:** Export one `API_RESOURCE_GROUPS` table for all 21 core groups, import `ERGONOMIC_CLI_COMMANDS` directly from `@thermite/cli` in both `generate-api-docs.mjs` and `build-website.mjs`, drive Thermy's `soul.ts` counts dynamically from `CORE_ACTIONS.length` / `PLUGIN_UI_SLOTS.length`, and stop hardcoding volatile counts in hand-written prose.
3. **Sever `docs/_site/` cleanly before removing it:** Move `releases.json` to repo root, freeze v0.2.4 archive routes into `packages/website/src/v0-legacy-routes.json`, and point `validateCloudflareHeaders()` at `packages/website/public/_headers` so legacy `docs/_site/` can be deleted without breaking any redirect, registry, or test.
4. **Fix Control Docker bloat while adding screenshots:** Storing canonical WebP screenshots in `docs/assets/screenshots/` plus adding `.dockerignore` and excluding `packages/website/` + `docs/assets/` from `deploy/Dockerfile` guarantees zero screenshot bytes in Control containers or `packages/ui/dist/` while reclaiming `~155+ MB` immediately.

### Proposed `REQ-NNN` Entries (to append to [`requirements.md`](../../requirements.md) at Gate 6)

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| **`REQ-155`** | `v1.0` · Goal 8 · `Proposed` | As an **Operator, Contributor, or AI Agent**, I want one canonical `docs/` Diátaxis corpus and `docs/manifest.json` feeding `usethermite.com`, Control `/docs` Portal, Thermy offline search, and `docs/reference/api-mcp-cli.md`, so every surface agrees and never drifts. | **Accept:** `docs/` + `docs/manifest.json` drive Website staging (with 301 redirects for renamed `REQ-154` `/docs/*` slugs), Portal `/docs` (with frontmatter `<h1>`, `<picture>` zero-network badge parsing, fixed 21-group API labels, `aliases`, and no `"35/35"` fallback), and Thermy `docs-index.ts` (preserving `THERMY_DOCS_SECTIONS`, legacy slug aliases, synchronous `manifestCount`, and dynamic `soul.ts` counts); `generate-api-docs.mjs` and `build-website.mjs` share `API_RESOURCE_GROUPS` + `@thermite/cli`'s `ERGONOMIC_CLI_COMMANDS`; `deploy/Dockerfile` (`builder` + `runtime`) + `.dockerignore` exclude `packages/website/` and `docs/assets/`. **Parity:** `packages/core/src/api`, `packages/website`, `packages/ui/src/portal`, `packages/control/src/plugins/thermy`, `docs/reference/api-mcp-cli.md`, `deploy/Dockerfile`. | Refines `REQ-031`, `REQ-146`, `REQ-154`, [`phases/doc-refresh.md`](doc-refresh.md) |
| **`REQ-156`** | `v1.0` · Goal 8 · `Proposed` | As a **New User or Plugin Author**, I want accurate, task-shaped v1 Diátaxis guides and complete package/plugin READMEs reflecting live `v1` features and Open-Core boundaries, so I never hit stale v0.x instructions or undocumented plugins. | **Accept:** `docs/v1-quickstart.md` split into clean Tutorials/How-to/Reference/Explanation pages; `SECURITY.md`, `README.md`, `CONTRIBUTING.md`, `CONVENTIONS.md`, `AGENTS.md`, `CREDITS.md`, `docs/writing-docs.md`, `docs/plan/v1/cutover-runbook.md`, `.github/{pull_request_template.md,dependabot.yml,ISSUE_TEMPLATE/*}`, all 8 `packages/*/README.md`, `plugins/README.md`, and `deploy/signal/README.md` updated to verified `v1` truth; all 9 missing plugin `README.md` files added (4 bundled + 5 external); Open-Core OSS vs Pro/Enterprise limits stated accurately. **Parity:** Repo `docs/`, `packages/*/README.md`, `plugins/*/README.md`, `packages/control/src/plugins/*/README.md`, `packages/website`. | Refines `REQ-001`, `REQ-154`, [`phases/doc-refresh.md`](doc-refresh.md) |
| **`REQ-157`** | `v1.0` · Goal 8 · `Proposed` | As an **Operator or Automation Client**, I want canonical public registries, validated Cloudflare `_headers`, static OpenAPI/Catalog JSONs, offline bundled release fallback, and accurate mirror-aware upgrade commands decoupled from `docs/_site/`, so updates and discovery work reliably online and air-gapped. | **Accept:** `releases.json` moved to repo root (preserving history newest-first, returned by `resolveBundledRegistryPath("updates")`, and copied into `deploy/Dockerfile`); `generate-registries.mjs` checks all 6 bundled plugins (incl. `thermy`), version parity, and `packages/website/public/_headers` against `DEFAULT_SYSTEM_REGISTRIES`; `build-website.mjs` emits & validates `out/api/{openapi,catalog}.json` and checks shared `THERMY_EXTERNAL_DOCS_LINKS` against `out/`; `system.updates` uses `resolveInstallUrls()` + `--version v<controlVersion>`; `render.mjs:159` fixes tier check. **Parity:** `scripts/generate-registries.mjs`, `scripts/{build,check}-website.mjs`, `packages/control/src/{registries,door/handlers}.ts`, `releases.json`, `packages/website/public/_headers`. | Refines `REQ-101`, `REQ-102`, `REQ-154`, [`phases/doc-refresh.md`](doc-refresh.md) |
| **`REQ-158`** | `v1.0` · Goal 8 · `Proposed` | As a **Maintainer**, I want a deterministic, public-safe Playwright screenshot script (`npm run docs:screenshots`) backed by seeded `dev:portal` data, so docs and README screenshots stay crisp, current, and free of private data or Docker bloat. | **Accept:** `scripts/capture-docs-screenshots.mjs` captures 14 logical shots across 18 explicit screen targets (~42 WebP files at `1440×900` / `390×844`, Light & Dark, deterministic clock/reduced motion, DOM secret scan) into `docs/assets/screenshots/` within byte budgets (`<= 120 KiB` desktop, `<= 60 KiB` mobile, `<= 3 MiB` total), staged into website `out/docs-assets/` (with `<source srcset>` rewrite/check), with `0` bytes in `packages/ui/dist/` and `deploy/Dockerfile`. **Parity:** `scripts/capture-docs-screenshots.mjs`, `docs/assets/screenshots/`, `scripts/{build,check}-website.mjs`, `scripts/checks/docs.mjs`. | Refines `REQ-154`, [`phases/doc-refresh.md`](doc-refresh.md) |
| **`REQ-159`** | `v1.0` · Goal 8 · `Proposed` | As a **Maintainer**, I want fast ratchet-free CI checks (`npm run check:docs`) and updated phase-process templates, so future features keep docs, READMEs, screenshots, and registries in sync automatically without `--lower` baseline traps. | **Accept:** `scripts/checks/docs.mjs` (`< 1s`, 7 structural checks, `0` baseline ratchets) runs in `npm run check`; conditional `build:website` runs in `scripts/check.mjs` (always on `--all` and CI, removing duplicate CI steps); `process.md`, `_template.md`, `AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, and `docs/writing-docs.md` updated with the v1 trigger matrix and Gate 6 checkboxes. **Parity:** `scripts/checks/docs.mjs`, `scripts/check.mjs`, `.github/workflows/ci.yml`, `docs/plan/v1/{process.md,phases/_template.md}`, `AGENTS.md`. | Refines `REQ-031`, `REQ-154`, [`phases/doc-refresh.md`](doc-refresh.md) |

---

## 3. Architecture, Inventory & Contracts (Gates 3–4)

### 3.1 Single-Source Docs & API Architecture

```mermaid
flowchart LR
  subgraph Sources["Canonical Sources (Zero Hand-Duplicated Copies)"]
    DOCS["docs/ Diataxis Guides + docs/manifest.json"]
    READMES["README.md + packages/*/README.md + plugins/*/README.md"]
    SHOTS["docs/assets/screenshots/*.webp"]
    API["CORE_ACTIONS + API_RESOURCE_GROUPS + buildApiCatalog/OpenApi"]
    CLI["ERGONOMIC_CLI_COMMANDS (@thermite/cli)"]
    REGS["examples/ + plugins/ + commercial.json + root releases.json"]
  end

  subgraph Pipeline["Build & Verification Scripts"]
    GEN_API["scripts/generate-api-docs.mjs"]
    GEN_REG["scripts/generate-registries.mjs"]
    WEB_BUILD["scripts/build-website.mjs + check-website.mjs"]
    VITE_PORTAL["packages/ui/vite.config.ts (virtual:thermite-portal-docs)"]
    CHECK_DOCS["scripts/checks/docs.mjs (npm run check:docs)"]
  end

  subgraph Surfaces["4 Consumers (Synced Automatically)"]
    S1["1. Website (packages/website -> out/: HTML, .md, llms*.txt, /api/*.json, registries)"]
    S2["2. Embedded Portal (/docs: offline Markdown + live /v1/openapi.json & /v1/catalog.json)"]
    S3["3. Thermy Offline Index (docs-index.ts BM25 + deploy/Dockerfile runtime subset)"]
    S4["4. GitHub & Repo Reference (docs/reference/api-mcp-cli.md + native relative links)"]
  end

  API --> GEN_API
  CLI --> GEN_API
  GEN_API --> S4

  REGS --> GEN_REG
  GEN_REG --> WEB_BUILD

  DOCS --> WEB_BUILD
  SHOTS --> WEB_BUILD
  API --> WEB_BUILD
  CLI --> WEB_BUILD
  WEB_BUILD --> S1

  DOCS --> VITE_PORTAL
  READMES --> VITE_PORTAL
  S4 --> VITE_PORTAL
  API --> S2
  VITE_PORTAL --> S2

  DOCS --> S3
  READMES --> S3
  REGS --> S3
  S4 --> S3

  DOCS --> S4
  READMES --> S4
  SHOTS --> S4

  DOCS --> CHECK_DOCS
  READMES --> CHECK_DOCS
  SHOTS --> CHECK_DOCS
  S3 --> CHECK_DOCS
```

#### Canonical Authoring & Manifest Contract (`docs/manifest.json`)
- **Single Markdown dialect:** GitHub-Flavored Markdown (GFM) + minimal YAML frontmatter (`title`, `description`, optional `diataxis` quadrant) in `docs/**/*.md`. No duplicate `# H1` in body; no Starlight-only MDX tags in shared `docs/`.
- **Portable relative links & deterministic website rewrites:** All cross-doc links use relative repo `.md` paths (e.g., `../explanation/judging-and-statistics.md`, `../reference/api-mcp-cli.md#runs`, `../../plugins/README.md`) and relative image links (`../assets/screenshots/<shot>-light.webp`). *(Note: `scripts/generate-api-docs.mjs:413-425` emits resource groups as `### \`runs\` (14)` headings and individual actions as table rows, so repo links target real group anchors like `#runs`, while website staging maps `#<group>` → `/api/#<group>` and allows explicit `/api/<group>/<action>/` links where individual action pages are cited.)* When `scripts/build-website.mjs` stages `docs/` into git-ignored `packages/website/src/content/docs/docs/`, it applies deterministic rewrite rules:
  - Website-surface `docs/*.md` → `/docs/<websiteSlug>/` (preserving `#anchor`)
  - `docs/reference/api-mcp-cli.md` → `/api/` (preserving `#anchor`)
  - Non-website repo docs: `plugins/README.md` → `/plugins/`, `plugins/<slug>/README.md` → `/plugins/<slug>/`, and `packages/*/README.md` or other non-website root `.md` files → `${GITHUB_BLOB_BASE}/<repoPath>`
  - Relative `../assets/screenshots/...` in both Markdown images and HTML `<picture>` / `<source srcset>` tags → `/docs-assets/...`
- **Declarative `docs/manifest.json`:** Zod-validated entries `{ slug, aliases?, title, description?, section, thermySection?, repoPath, format?, surfaces: ("website" | "portal" | "thermy")[], websiteSlug?, order? }`.
  - `surfaces` preserves editorial separation: internal planning docs (`docs/plan/v1/{README,decisions}.md`), package/plugin `README.md`s, and `examples/*` templates feed `portal` and/or `thermy` without polluting `usethermite.com`'s reader navigation or `llms.txt`.
  - `thermySection` (`"core" | "packages" | "plugins" | "templates"`, defaulted deterministically from `section`: `Tutorials`/`How-to`/`Reference`/`Explanation`/`Project` → `"core"`, `Packages` → `"packages"`, `Plugins` → `"plugins"`, `Templates` → `"templates"`) preserves `THERMY_DOCS_SECTIONS` (`docs-index.ts:6,773-780` and `fxbot-bridge/server.js:89-91`).
  - `aliases` preserves backwards-compatible Thermy/Portal slugs (`quickstart`, `pkg-runner`, `api-mcp-cli`, `plugin-*`, `template-*`) so existing Thermy `$skill` playbooks (`skills/compute-triage/SKILL.md:11`) and `fxbot-bridge/server.js:128` never break.

#### Unified API / MCP / CLI Contract (Zero Divergent Tables)
1. **Single `API_RESOURCE_GROUPS` metadata table** exported from `@thermite/core/api` (and included as `groups` in `buildApiCatalog()`): defines canonical order & labels for all **21** core namespaces (`campaigns`, `runs`, `ideas`, `attempts`, `promotions`, `events`, `logs`, `llm_requests`, `explorer`, `analytics`, `needs`, `machines`, `kb`, `settings`, `providers`, `tokens`, `plugins`, `terminal`, `samples`, `templates`, `system`). Consumed by `packages/control/src/door/portal.ts` (`TAGS`), `packages/ui/src/portal/ApiReference.tsx`, `scripts/generate-api-docs.mjs` (replacing stale `RESOURCE_ORDER` at lines 23–42), and `scripts/build-website.mjs` (line 37).
2. **Single `ERGONOMIC_CLI_COMMANDS` source:** `scripts/generate-api-docs.mjs` deletes its stale duplicate array (`lines 91–235`) and imports `ERGONOMIC_CLI_COMMANDS` directly from `@thermite/cli` (`packages/cli/src/index.ts:12`) + a tiny 3-entry `HOST_WRAPPER_COMMANDS` list (`apply`, `rotate-key`, `uninstall` from `deploy/thermite`) — immediately restoring missing `logs tail`, current `pull` flags, and honest OSS `1,000`-row vs Pro `50,000`-row `explorer export` wording.
3. **Website API parity, route updates & `starlight-links-validator`:** `scripts/build-website.mjs` adds the Policy Profile Coverage Matrix to `/api/index.md`, generates `/api/cli.md` from `ERGONOMIC_CLI_COMMANDS`, and writes static `out/api/openapi.json` and `out/api/catalog.json` from `buildOpenApiSpec(CORE_ACTIONS)` / `buildApiCatalog(CORE_ACTIONS)`. Live Control (`/v1/openapi.json`, `/v1/catalog.json`, `/docs`) continues using `door.listActions()` so enabled plugin actions remain live-discovered. Because `starlight-links-validator` (`packages/website/astro.config.mjs:75-92`) executes during `astro:build:done` *before* post-Astro static copies, add `/setup.sh`, `/join.sh`, `/api/openapi.json`, and `/api/catalog.json` to `starlightLinksValidator({ exclude })` (matching existing `/agent-setup.txt` and `/releases.json` exclusions). Whenever canonical Diátaxis doc slugs rename shipped `REQ-154` routes (9 slugs listed in §3.2 Table B), update all four hardcoded website consumers (`packages/website/src/render.mjs:48-63,308`, `packages/website/src/search.js:13`, `packages/website/src/components/Footer.astro:5`, `packages/website/public/_redirects:2,4,14-17`) and add `301` redirects from every old `REQ-154` `/docs/*` route (and `.md` twin) to its new canonical slug.

#### Embedded Portal `/docs` Loader (Option A vs. Option B) & Active Bug Fixes
- **Option A (Recommended) — Vite virtual module (`packages/ui/vite.config.ts`):** A ~40-line Vite plugin `thermitePortalDocs()` reads `docs/manifest.json` (`surfaces.includes("portal")`), loads each `repoPath` from disk, parses YAML frontmatter into `{ title, description, body }`, and exposes `virtual:thermite-portal-docs` (with `addWatchFile` for `ui:dev` HMR). Required clean-build contracts:
  - **Node unit tests (`npm test` under `--experimental-strip-types`):** Split all Vite-free pure helpers (`parseFrontmatter`, `slugifyHeading`, `buildDocHash`, `createDocLinkResolver(pages)`) into `packages/ui/src/portal/docs-helpers.ts`, keeping `import ... from "virtual:thermite-portal-docs"` isolated to `docs-catalog.ts` so Node tests never hit `ERR_UNSUPPORTED_ESM_URL_SCHEME` (`protocol 'virtual:'`).
  - **Typecheck & boundaries:** Add an ambient `declare module "virtual:thermite-portal-docs"` `.d.ts` under `packages/ui/src/portal/` for `tsc --noEmit` (`packages/ui/tsconfig.json:9,20`), and replace the 27-import `DOCS_CATALOG_REL` cross-package `?raw` exception (`scripts/checks/boundaries.mjs:25,480`) with one narrow `imp.spec === "virtual:thermite-portal-docs"` allowlist check in `checkDependencyHygiene()` (`boundaries.mjs:489-497`).
  - **Mockup server isolation:** Register `thermitePortalDocs()` strictly in `packages/ui/vite.config.ts` — **never** in `packages/ui/vite.mockup.config.ts` (`scripts/mockup-lib.mjs:214-252` materializes only `packages/{core,design-system,ui}` without `docs/`).
- **Option B (Fallback) — Generated `docs-catalog.ts`:** A script `scripts/generate-docs-catalog.mjs --check` generates `packages/ui/src/portal/docs-catalog.ts` from `docs/manifest.json`, preserving static `?raw` imports and the `boundaries.mjs:25` allowlist (still splitting pure helpers into `docs-helpers.ts` for Node tests). *(Surfaced with full trade-off in Gate 5 Decision #2.)*
- **Active Portal UI bug fixes (required under either option):**
  1. **Fix 6 core API groups mislabeled as `(Plugin)`:** Replace hardcoded `GROUP_META` (`packages/ui/src/portal/types.ts:144-167`, missing `logs`, `llm_requests`, `ideas`, `templates`, `explorer`, `analytics`) with catalog `groups` metadata so `ApiReference.tsx:280-284` labels only true plugin namespaces with `(Plugin)`.
  2. **YAML frontmatter `<h1>` & `<picture>` zero-network rendering:** Strip leading `---` frontmatter in `packages/ui/src/portal/MarkdownDoc.tsx` (currently parsed as `<hr>` at line 358 + raw text) and render frontmatter `title` as `<h1>` when the body omits `# H1`. Teach `MarkdownDoc.tsx` `parseBlocks()` to collapse raw HTML `<picture>...<img alt="...">...</picture>` blocks (used in `README.md` and `manage-plugins-and-themes.md`) into the existing zero-network image caption badge (`lines 721-738`) so `<picture>` / `<source>` tags never leak as literal escaped text on `/docs`.
  3. **Remove stale `"35/35"` fallback, index `aliases` & align sidebar:** Remove hardcoded `"35/35"` in `packages/ui/src/portal/DocsView.tsx:397`, index manifest `aliases` in `DOC_BY_SLUG` and update `DocsView.tsx:338-348` (`buildDocHash("quickstart")` hero card) to the canonical `install` tutorial slug, drive sidebar sections from `docs/manifest.json` (Tutorials, How-to, Reference, Explanation, Packages, Plugins, Project), and update `resolveDocLink()` to resolve relative `.md`, `/docs/<slug>`, and `/api/<group>/<action>` (jumping straight to the interactive API tester).

#### Thermy Offline Index & Dynamic Soul Counts
- **`packages/control/src/plugins/thermy/src/docs-index.ts`:** Read `docs/manifest.json` (`surfaces.includes("thermy")`) lazily inside `buildDocsIndex()` instead of maintaining a duplicate 35-entry array; preserve `THERMY_DOCS_SECTIONS` via `thermySection` mapping and `aliases` lookup in `docsBySlug`; expose synchronous `manifestCount` (manifest entries with `surfaces.includes("thermy")`) for `packages/control/src/plugins/thermy/src/index.ts:1004` without triggering boot-time Markdown file reads; strip YAML frontmatter before `extractMarkdownHeadings()` and `chunkKbDocument()`.
- **`packages/control/src/plugins/thermy/src/soul.ts:57`:** Replace hardcoded `"90"` and `"14"` with `${CORE_ACTIONS.length}` and `${PLUGIN_UI_SLOTS.length}` imported from `@thermite/core/api` and `@thermite/core/plugin`.
- **Tests (`thermy-context-content.test.ts`):** Assert structural integrity (`loadedDocs === manifestCount`, `missingPaths.length === 0`, every `thermy` manifest entry covered by `deploy/Dockerfile`, legacy alias resolution, zero `docs/_site/` paths) instead of a brittle hardcoded `35`.

#### Legacy `docs/_site/` Decoupling & Docker Image Bloat Fix
- **Root `.dockerignore` (new file):** Exclude `.git`, `.internal`, `.dev`, `node_modules`, `out`, `packages/website`, `docs/_site`, `docs/assets`, `docs/plan/v1/mockups`, `docs/plan/v1/phases`, `packages/ui/dist`, and test artifacts.
- **`deploy/Dockerfile` (tightened `builder` + `runtime` `COPY`):**
  - **`builder` stage (before `npm run build:ui`):** Copy explicit runtime packages (`core`, `control`, `runner`, `harness-libfx`, `cli`, `ui`, `design-system` — never `packages/website/`), `plugins/`, `examples/`, `README.md`, `SECURITY.md`, `agent-setup.txt`, `releases.json`, `docs/manifest.json`, `docs/index.md`, `docs/{tutorials,how-to,reference,explanation}/`, `docs/changelog.md`, and `docs/plan/v1/{README,decisions}.md` so Vite bundles every `surfaces.includes("portal")` document into `packages/ui/dist/docs.html` and `npm prune --omit=dev` retains **0 MB** of Astro/Starlight `node_modules` (**saving ~155+ MB** + `2.49 MiB` website media).
  - **`runtime` stage:** Copy `/app/package.json`, `/app/node_modules`, explicit runtime `/app/packages`, `/app/plugins`, `/app/examples`, `releases.json` (for Control offline `resolveBundledRegistryPath("updates")` fallback), `README.md`, `SECURITY.md`, `agent-setup.txt`, `docs/manifest.json`, `docs/index.md`, `docs/{tutorials,how-to,reference,explanation}/`, `docs/changelog.md`, and `docs/plan/v1/{README,decisions}.md` (`~0.3 MiB` total Markdown, zero screenshots, zero `packages/website/`).
- **Decouple `scripts/build-website.mjs` from `docs/_site/`:** Read `releases.json` from repo root (replacing line 88) and replace the `docs/_site/src/content/docs/` directory walk (lines 121–133) with a frozen static manifest `packages/website/src/v0-legacy-routes.json`, allowing clean deletion of `docs/_site/` (per Gate 5 Decision #1).

#### `core/api` Actions & `PolicyGrant` Surface Parity Check
- **`ActionDef` changes:** `None` (`0` added, `0` removed; `CORE_ACTIONS` remains `90`).
- **Agent wall check:** No changes to Door auth, `PolicyGrant` profiles, or `isOwnerSessionAuth` routes; internal `run_worker` and `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) across Door, REST, MCP, and plugin endpoints.

---

### 3.2 Complete Docs & README Inventory & Diátaxis IA Matrix

Follows `.agents/skills/write-docs/SKILL.md` (**One page, one primary type**). Every file in the repository's documentation surface has an explicit disposition below.

#### A. Root, Governance & Deploy Files

| File | Action | Concrete Changes Required |
| --- | --- | --- |
| `README.md` | **Update** | Sync to live `v1` (avoid volatile hardcoded counts where generated tables exist; add `packages/website`, Campaign Setup v3 3-path picker, Thermy + Pages, bundled `web`/`dashboards`/`notebooks`, Magnesium `Cozy`/`Glass`/`Crisp`, Open-Core summary); fix button label (`Run matmul-cpu sample` → `Launch matmul-cpu sample`, drop unverified "60-second" claim); embed `<picture>` Light/Dark screenshots from `docs/assets/screenshots/`. |
| `SECURITY.md` | **Update (Rewrite)** | Eliminate critical v0.x drift (`version 0.x`, `rig`, `kit`, `supervisor`, `Kubernetes cluster`, broken `docs/_site/` links). Rewrite for v1 Control + Runners + Walls + `PolicyGrant` + owner-session credential boundary + Thermy/Pages sandbox + link to `docs/explanation/security-and-isolation.md`. |
| `CONTRIBUTING.md` | **Update** | Fix line 16 ("interactive offline HTML mockup" → commit-pinned real-app patch mockup via `npm run ui:mockup:patch` / `npm run ui:mockup`); add `npm run check:docs`, `npm run registries:generate -- --check`, and `npm run build:website` to contributor checks. |
| `AGENTS.md` | **Update** | Fix `7` → `8` packages (add `packages/website`); add `npm run check:docs`, `npm run docs:screenshots`, and the compact **"When you touch X → run/update Y"** trigger table; stop repeating volatile numeric counts in hand-written prose. |
| `CONVENTIONS.md` | **Update** | Fix `18` → `20` ergonomic CLI commands (line 68), document all 6 bundled Control plugins (line 65), add `packages/website`, and reference `npm run check:docs`. |
| `CREDITS.md` | **Update** | Fix broken line 3 link (`https://usethermite.com/project/credits/` 404 — add website redirect or point to repo `CREDITS.md` / `/docs/`); add `sharp` (`Apache-2.0`) attribution; verify recent phase attributions (`v1-website`, `new-campaign-v3`, `thermy-context`). |
| `CHANGELOG.md` | **Keep** | Keep historical v0.1.x–v0.2.4 entries intact (optional: repoint historical `docs/_site/` links to `blob/v0.2.4/...` if `docs/_site/` is deleted); append v1 release notes at cutover. |
| `agent-setup.txt` | **Update** | Align deep doc links with new Diátaxis paths (`/docs/tutorials/install/`, `/docs/how-to/...`) and verify installer/registry URLs. |
| `.github/ISSUE_TEMPLATE/{bug_report,feature_request}.yml` | **Update** | Replace broken `blob/main/docs/_site/src/content/docs/...` and `blob/main/docs/plan/roadmap.md` links with v1 `docs/` & `docs/plan/v1/roadmap.md` paths. |
| `.github/pull_request_template.md` | **Update** | Replace stale `docs/plan/goals/` and nonexistent `npm run docs:build` / `npm run docs:check` references (`lines 3, 13`) with v1 `docs/plan/v1/phases/` and `npm run check` / `npm run check:docs`. |
| `.github/dependabot.yml` | **Update** | Remove deleted `/web` and `/docs/_site` ecosystem targets (`lines 24, 38`) so Dependabot does not error once `docs/_site/` is deleted. |
| `.gitignore` | **Update** | Replace stale `docs/_site/.astro/` (`line 10`) with git-ignored staged `packages/website/src/content/docs/docs/` alongside `packages/website/src/content/docs/api/`. *(Keep `.gitleaks.toml:96` untouched for `--full-history HEAD` scans.)* |
| `docs/plan/v1/cutover-runbook.md` | **Update** | Replace `docs/_site/public/` references (`lines 38, 152`) with root `releases.json` and `packages/website/public/_headers`. |
| `deploy/signal/README.md` | **Update** | Fix line 3 reference to nonexistent `plugins/web-pairing` (remove or mark as future/external). |

#### B. Canonical Diátaxis `docs/` Tree (Single Source → Website + Portal + Thermy)

| Quadrant | Target Path (`docs/...`) | Action | Absorbs / Replaces | Primary Reader & Scope |
| --- | --- | --- | --- | --- |
| **Hub** | `docs/index.md` | **Merge / Reorg** | `docs/README.md` (55 actions drift), `website/.../docs/index.md` | Entry router into Tutorials, How-to, Reference, Explanation, API/MCP/CLI |
| **Tutorials** | `docs/tutorials/install.md` | **Update / Merge** | `website/.../tutorials/install.md`, `v1-quickstart.md` §1 | Fresh Linux install via `setup.sh`, 3-step onboarding (`owner` + provider test) |
| | `docs/tutorials/first-campaign.md` | **Update / Merge** | `website/.../tutorials/first-run.md`, `v1-quickstart.md` §1 | Click `Launch matmul-cpu sample`, read baseline `time_ms`, inspect verdict, pause |
| **How-to Guides** | `docs/how-to/create-a-campaign.md` | **Add (split)** | `website/.../how-to/your-repository.md`, `v1-quickstart.md` §3 | **Campaign Setup v3** 3-path picker (Thermy Guided + `campaigns.inspect_repo`, Template + Thermy, Manual with `runtime.bootstrap: false` default), dry-run, launch |
| | `docs/how-to/use-thermy-and-pages.md` | **Add** | `website/.../how-to/review-an-attempt.md`, `v1-quickstart.md` §3 | Morning Desk, Gmail-style Inbox, `⌘J` overlay, 7 `$skill` playbooks, `/clear`/`/fresh`/`/compact`, **Thermy Pages** (Markdown + sandboxed HTML), Soul override, `ask`/`auto`/`yolo` |
| | `docs/how-to/steer-and-edit-a-run.md` | **Add (split)** | `v1-quickstart.md` §3 (Live Trace / Edit / Model Switch) | `Live trace` (`Agent \| Events`), bottom steering composer, `⋯ → Config` 4-tier in-place edits, mid-run model switching, paused-run recovery |
| | `docs/how-to/add-a-runner.md` | **Update / Merge** | `website/.../how-to/add-a-runner.md`, `v1-quickstart.md` §2 | Direct Linux/macOS Apple Silicon `join.sh` / `thermite join`, P2P WebRTC (`--pair`), Tailscale/WireGuard (`--via`), self-hosted `deploy/signal/`, retiring runners |
| | `docs/how-to/configure-models-and-providers.md` | **Add (split)** | `v1-quickstart.md` §3 (Models) | Anthropic/OpenAI/OpenRouter/local Ollama/llama.cpp, 3-tier precedence, multi-teacher & role splits, live `/models` refresh |
| | `docs/how-to/configure-runtimes-and-artifacts.md` | **Add (split)** | `v1-quickstart.md` §3 (Runtime & Artifacts) | `runtime:` (`image`, `dockerfile`, `dockerfile_inline`), two-phase online prepare + `--network=none` exec, CDI GPUs, named `:ro` artifacts & `machinelearning-models` |
| | `docs/how-to/use-knowledge-and-web-research.md` | **Add (split)** | `v1-quickstart.md` §3 (KB) + `web` plugin | Auto-collections, KB grants & briefings, PG 18 FTS + optional `knowledge-semantic`/`pdf`, bundled `web` plugin (18 backends, optional `firecrawl-local` sidecar, Teacher research loop) |
| | `docs/how-to/explore-logs-and-dashboards.md` | **Add (split)** | `v1-quickstart.md` §3 (Explorer + Dashboards) | `#/explorer` chips, saved views, JSONL/CSV export (**honest OSS `1,000`-row cap vs Pro `distill-sft` `50,000` rows + `--include-payloads`**), Core Dashboards read-only starters & drill-down (Pro `dashboards-pro` for editing) |
| | `docs/how-to/run-notebooks.md` | **Add (split)** | `v1-quickstart.md` §3 (Notebooks) | `#/plugins/notebooks`, `⋯ → Open in Notebooks`, remote GPU/MLX kernels over NATS, VS Code "Existing Jupyter Server", KB snapshot |
| | `docs/how-to/manage-plugins-and-themes.md` | **Update / Merge** | `website/.../how-to/plugins.md`, `v1-quickstart.md` §3 | Install/enable/disable plugins, Magnesium `Cozy`/`Glass`/`Crisp`, CSS-only theme packs (`theme-*`), Avatar Studio |
| | `docs/how-to/author-a-plugin.md` | **Add** | `plugins/README.md` contract, 2-file theme guide | Build OSS or CSS-only plugins: `plugin.json`, `PluginApi`, `PluginSql` (`plugin_<name>`), `definePluginAction`, mandatory `auth` annotations, 14 UI slots, `CampaignPlugin`, `t.registerHook`, testing |
| | `docs/how-to/backup-update-and-operate.md` | **Update / Merge** | `website/.../how-to/backup.md`, `v1-quickstart.md` §4 | Day-2 ops: `thermite up/down/logs/status`, dual-DB `backup`/`restore` (`thermite` + `thermy_fxbot`), `update` + rollback, `rotate-key`, `uninstall` |
| | `docs/how-to/troubleshoot.md` | **Add** | *(new in v1)* | Runner join/NAT/Tailscale/CDI diagnostics, `wall.selfTest()` failures, `Disallowed editable path(s)` / `build_loop` recovery, `model_not_found`, `RUNNER_UPGRADE_REQUIRED`, Thermy `offlineMode` |
| | `docs/how-to/develop-from-source.md` | **Replace** | `docs/local-development.md` (100% v0.x `rig`/`kit`), `v1-quickstart.md` §5 | Source checkout (`npm ci`, `dev:portal`, `compose.dev.yaml`, `build:ui`, `build:notebooks-ui`, `npm run check`, `npm run ui:mockup`) |
| **Reference** | `docs/reference/campaign-yaml.md` | **Update / Expand** | `website/.../reference/campaign.md` | Complete `thermite.yaml` schema (`hill_climb`, `goal`, `research`, `runtime`, `resources`, `models`, `knowledge`, `git`, `extensions`, 4-tier mutability table) |
| | `docs/reference/api-mcp-cli.md` | **Keep (auto-gen)** | Regenerated from `CORE_ACTIONS` + `@thermite/cli` | Auto-generated 90 `CORE_ACTIONS`, `PolicyGrant` matrix, 33 special routes, 20 ergonomic CLI commands (with fixed `logs tail`, `pull`, and honest `explorer export` OSS/Pro caps) |
| | `docs/reference/configuration-and-env.md` | **Add** | Scattered env tables in `control`/`runner`/`cli` READMEs | Complete Control, Runner, CLI, NATS, P2P, and Compose env vars, ports, paths, and defaults |
| | `docs/reference/plugin-api-and-slots.md` | **Add** | `plugins/README.md`, `packages/core/README.md` | `plugin.json` schema, all 14 `PLUGIN_UI_SLOTS`, `PluginApi` hooks, `auth` policies, CSS theme sanitizer rules |
| | `docs/reference/docs-for-ai.md` | **Move / Update** | `website/.../reference/ai.md` | `/llms.txt`, `/llms-full.txt`, Copy Markdown, `/agent-setup.txt`, `/api/openapi.json`, `/api/catalog.json`, Thermy offline docs index |
| | `docs/changelog.md` | **Move / Keep** | `website/.../docs/changelog.md` | v1 release highlights + link to root `CHANGELOG.md` |
| **Explanation** | `docs/explanation/architecture.md` | **Add** | `README.md`, `docs/plan/v1/README.md` | Control plane vs thin hardware runners, Sans-I/O core, PG 18 + NATS JetStream, single action surface, no default research caps |
| | `docs/explanation/campaign-modes.md` | **Update / Expand** | `website/.../explanation/modes.md` | `hill_climb` vs `goal` vs `research` trade-offs, worker-verified submission loop, multi-lane parallelism |
| | `docs/explanation/judging-and-statistics.md` | **Update / Expand** | `website/.../explanation/judging.md` | Why agents never judge, read-only snapshots, held-out cases, A/A noise calibration, interleaved A/B+B/A, Judge epochs (`Tier 3`) |
| | `docs/explanation/security-and-isolation.md` | **Add** | Replaces legacy `docs/_site/.../security-model.md` | Control walls (`wall-tools`, `wall-os`, `wall-microsandbox`), Runner walls (`wall-container`, honest `wall-host`, `-pgid`), `PolicyGrant`, owner-session credential boundary, structural `403`, SSRF & `callerGrant ∩ thermyGrant` |
| | `docs/explanation/open-core-and-plugins.md` | **Add** | `plugins/commercial.json` | Apache-2.0 Community vs Pro (`auth-users`, `dashboards-pro`, `distill-sft`) vs Enterprise (`audit-siem`, `auth-sso`, `compute-k8s`), zero idle cost rule, plugin isolation |
| **Authoring** | `docs/writing-docs.md` | **Rewrite** | Legacy v0.x `docs/_site/` / `kit.json` / `rig` guide | v1 Diátaxis rules, `docs/manifest.json`, portable relative links, `npm run check:docs`, and `npm run docs:screenshots` workflow |
| **Retire / Remove** | `docs/README.md` | **Remove (or thin link to `docs/index.md`)** | Replaced by `docs/index.md` | Eliminates stale `55 actions` / `18 CLI` / `6 slots` hub |
| | `docs/v1-quickstart.md` | **Remove** | Split cleanly across Tutorials / How-to / Reference above | Eliminates 701-line mixed-type monolith (Thermy/Portal `quickstart` alias maps to `docs/tutorials/install.md`) |
| | `docs/local-development.md` | **Remove** | Replaced by `docs/how-to/develop-from-source.md` | Removes 100% v0.x `rig`/`kit` contributor drift |
| | `packages/website/src/content/docs/docs/**` (13 files) | **Remove (git-ignore staged output)** | Staged from canonical `docs/` during `build-website.mjs` | Eliminates dual-corpus drift permanently |
| | `docs/_site/**` (215 files) | **Remove** *(Decision #1)* | After migrating `releases.json` + `v0-legacy-routes.json` | Eliminates split-brain & legacy v0.2 `rig`/`kit` corpus (preserved in tag `v0.2.4` & `release/v0.2`) |

#### C. Workspace Packages (`packages/*` — All 8 Packages)

| File | Action | Key Updates |
| --- | --- | --- |
| `packages/README.md` | **Update** | `7` → `8` packages (add `website`), current action/CLI overview linking `api-mcp-cli.md`, all 6 bundled Control plugins, updated core & Magnesium subpaths. |
| `packages/core/README.md` | **Update** | Fix stale `21` events / `8` effects / `58–59` actions → `55` events / `7` effects (remove `invoke_harness_turn`) / `90` actions (linking generated ref); document all 15 exports (add `./providers`, `./registries`, `./telemetry`, `./net`), 14 UI slots, `t.registerHook`. |
| `packages/control/README.md` | **Update** | Fix stale `35` actions / `23` tables → current Door (`api-mcp-cli.md`), `30` tables / `17` migrations, all **6** bundled plugins (`dashboards`, `git-sync`, `nats`, `notebooks`, `thermy`, `web`), telemetry/Explorer open-core seam. |
| `packages/runner/README.md` | **Update** | Add declarative `runtime:` two-phase `prepare_runtime` + offline exec, CDI device passthrough, named `:ro` artifact mounts, notebook kernel supervisor (`src/notebooks/`), honest `wall-host` proofs. |
| `packages/harness-libfx/README.md` | **Keep (minor polish)** | Accurate on `libfx@0.0.18`; add brief note on `effort` routing & isolated in-memory advisor sessions. (`EVALUATION.md`: **Keep**.) |
| `packages/cli/README.md` | **Update** | Fix stale `35` actions / `11` namespaces / `15` commands → `21` namespaces & `20` ergonomic commands (add `edit`, `explorer export` with honest OSS/Pro caps, `detect-devices`, `plugin`, `apply`), dynamic `/v1/catalog.json` plugin dispatch. |
| `packages/ui/README.md` | **Update** | Update views (`Home`, `Compute` + `MachineDetail`, `Knowledge`, `Campaigns` + New Campaign v3 + `Run`, `Explorer`, `Setup`, `Profile`, plus plugin views `Inbox`, `Thermy`, `Dashboards`, `Notebooks`), `2` → `14` plugin slots, `UiViewSnapshot`/`ui_command` bridge, Magnesium `Cozy`/`Glass`/`Crisp`, Portal virtual-module docs loader. |
| `packages/design-system/README.md` | **Update** | Add `./avatars`, `./charts`, `Cozy`/`Glass`/`Crisp` surface styles, `ThreadViewport`/`SteeringComposer`. (`DESIGN.md`: **Keep**.) |
| `packages/website/README.md` | **Update** | Document single-source staging from `docs/` + `docs/manifest.json`, `out/api/{openapi,catalog}.json`, `v0-legacy-routes.json`, and zero `docs/_site/` dependency. |

#### D. External OSS Plugins (`plugins/*` — All 14 Plugins)

| File | Action | Key Updates |
| --- | --- | --- |
| `plugins/README.md` | **Update** | Add missing **`machinelearning-models`** & **`skills-mcp`**, fix `8` → `14` UI slots, link bundled Control plugins & `docs/how-to/author-a-plugin.md`, document `t.registerHook`. |
| `plugins/machinelearning-models/README.md` | **Add (Missing)** | `9` `ml.models.*` actions + `2` bootstrap tools, `5` UI slots, pinned Hugging Face/URL SHA-256 staging, `container_volume` vs `runner_host` local discovery (`$HF_HOME`, Ollama, safetensors/GGUF), `plugin.json` settings. |
| `plugins/skills-mcp/README.md` | **Add (Missing)** | `4` `skills-mcp.*` actions, `2` UI slots, static `SKILL.md` ZIP packages (non-executable), read-only external HTTP/stdio MCP servers with fail-closed per-tool allowlists, `2` bundled packs, note that web search moved to bundled `web`. |
| `plugins/theme-dracula/README.md` | **Add (Missing)** | Concise 20–30 line README matching `theme-cobalt/README.md` (palette, surface harmonization, CLI install, CSS sanitizer). |
| `plugins/theme-high-contrast/README.md` | **Add (Missing)** | Concise 20–30 line README matching `theme-cobalt/README.md` (high-contrast tokens, accessibility goals, install). |
| `plugins/theme-slate/README.md` | **Add (Missing)** | Concise 20–30 line README matching `theme-cobalt/README.md` (neutral slate palette, surface harmonization, install). |
| `plugins/knowledge-semantic/README.md` | **Update** | Fix false "no UI slots" claim (declares `knowledge.toolbar` in `plugin.json`). |
| `plugins/knowledge-ingest-pdf/README.md` | **Update** | Fix false "no UI slots" claim (declares `knowledge.toolbar` in `plugin.json`). |
| `plugins/theme-cobalt/README.md` | **Keep** | Clean and accurate. |
| `plugins/{p2p-webrtc,net-wireguard,compute-ssh,compute-runpod,device-rocm,device-vulkan}/README.md` | **Keep (minor link check)** | Accurate; verify links and remove any stale `viaWebPairing` phrasing if unbacked. |

#### E. Bundled Control Plugins (`packages/control/src/plugins/*` — All 6 Plugins)

| File | Action | Key Updates |
| --- | --- | --- |
| `packages/control/src/plugins/thermy/README.md` | **Add (Missing)** | In-process `@iammrduncan/fxbot-sdk`, `23` `thermy.*` actions, Morning Desk Home, Gmail-style Inbox, Workbench, `⌘J` campaign/page overlay, **Thermy Pages** (versioned Markdown + sandboxed HTML), 7 `$skill` playbooks, manifest-backed offline docs index, slash commands (`/clear`, `/fresh`, `/compact`, `/new`, `/stop`), Soul override, `ask`/`auto`/`yolo`, `--no-thermy`, dual-DB backup. |
| `packages/control/src/plugins/web/README.md` | **Add (Missing)** | `5` `web.*` actions, 18 search/fetch backends, privacy-strict zero-key default (Direct Fetch ON, Parallel Free MCP opt-in), optional external AGPL `firecrawl-local` sidecar + pre-flight DNS SSRF guard, Teacher research loop (`t=0`, `request_research`, `runs.trigger_teacher`), two-key break-glass for `worker_code`. |
| `packages/control/src/plugins/dashboards/README.md` | **Add (Missing)** | `3` `dashboards.*` actions, 3 protected built-in starters, lazy Chart.js (`@iammrduncan/magnesium/charts`), click-to-drill-down into `#/explorer`, OSS read-only vs Pro `dashboards-pro` (`dashboards.editable`). |
| `packages/control/src/plugins/git-sync/README.md` | **Add (Missing)** | `3` `git-sync.*` actions (`sync_now`, `pull_bundle`, `push_to_remote`), `git.onChampion` (`push`/`pr`/`tag`/`none`), GitHub/GitLab/Gitea support, incremental `thermite pull` bundles. |
| `packages/control/src/plugins/nats/README.md` | **Keep** | Thorough and accurate (7 actions, guardrails, modes). |
| `packages/control/src/plugins/notebooks/README.md` | **Keep (add to Portal manifest)** | Thorough and accurate (15 actions, Jupyter Server API, VS Code remote kernels); wire into `docs/manifest.json` so Portal `/docs` surfaces it. |

#### F. `docs/plan/v1/` Hygiene Rule
- **Never archive unverified `Implemented` phase docs early:** Per [`process.md`](../../process.md) §3 Gate 6 (line 132), phase docs and their commit-pinned mockups move to `phases/_completed/` and `mockups/_completed/` *only* after owner Human Checks pass. `doc-refresh` will not touch or prematurely archive any active phase doc in `docs/plan/v1/phases/`.
- **Historical Goal handoff hub (`docs/plan/v1/site/{index,process,handoffs}.html`):** **Keep** intact as historical Goal handoff artifacts (referenced by `process.md:138`; excluded from `check:docs`).
- **Legacy v0.x plans (`docs/plan/{goals,v030,*.md}` outside `docs/plan/v1/`):** Left untouched by `doc-refresh` (kept out of `docs/manifest.json` and `check:docs` user-doc scope) and handled cleanly as part of `v1.0.0` cutover housekeeping.

---

### 3.3 Deterministic Screenshot Capture & Asset Strategy

#### Capture Pipeline (`scripts/capture-docs-screenshots.mjs` / `npm run docs:screenshots`)
- **Zero new runtime npm dependencies:** Reuses `playwright-core@1.65.0` (root `devDependencies`) and cached Chromium (`resolveChromium()` pattern from `scripts/checks/campaign-run-home.playwright.mjs`), and pins `"sharp": "0.35.6"` (`Apache-2.0`, already present transitively via `astro@7.5.3`, `0` lockfile tarball delta) explicitly in root `package.json` `devDependencies` + `CREDITS.md`. Supports `--filter <target-id>`.
- **100% synthetic public-safe fixtures & capture prerequisites:** Spawns live `scripts/dev-portal.mjs` on an ephemeral `127.0.0.1` port (in-process PGlite + in-process JetStream + `createMatmulSampleBareRepo`, which already seeds `matmul`, `goal`, and `research` runs at `dev-portal.mjs:2049,2182`). All seeded machines (`local-workstation`, synthetic GPU node), campaigns, KB items, logs, charts, notebooks, and Thermy threads use loopback / RFC 5737 data only — zero real hostnames, private IPs, or secrets. Two special target prerequisites:
  - Target `onboarding-provider` (Shot #2) spawns a separate unbootstrapped ephemeral temp PGlite Control server so `#/onboarding` Step 2 renders authentically.
  - Target `setup-appearance` (Shot #14) enables `theme-cobalt` via the local seeded Control API before capture.
- **Determinism & secret hygiene:**
  - Fixed viewports (`1440×900` desktop, `390×844` mobile), `deviceScaleFactor: 2`, `locale: "en-US"`, `timezoneId: "UTC"`, `reducedMotion: "reduce"`, `animations: "disabled"`, `caret: "hide"`, Chromium flags `--disable-lcd-text --font-render-hinting=none`, frozen `page.clock.install(...)`, wait for `document.fonts.ready` + chart canvas paint.
  - Pre-navigation `page.addInitScript()` sets `localStorage["thermite-theme"] = "light" | "dark"` and `localStorage["thermite-theme-surface"] = "cozy"` (plus explicit `glass`/`crisp`/`theme-cobalt` states for Appearance shots).
  - Asserts captured DOM text contains **zero** raw `thm_tok_`, `thm_join_`, `thm_pair_`, or API key patterns before writing output.
  - Encodes crisp **WebP (`quality: 84, effort: 6`)** within strict budgets: `<= 120 KiB` per desktop shot, `<= 60 KiB` per mobile shot, `<= 3 MiB` total across all ~42 WebP assets (~73 KiB average).

#### Exact 14-Shot / 18-Target Manifest (`docs/assets/screenshots/<target-id>-<light|dark>[-mobile].webp`, `42` WebP Files)

| # | Logical Group | Explicit Target Filename Stem(s) | Target Doc(s) | Route & Seeded `dev:portal` State | Modes | Viewports |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Morning Desk | `home-morning-desk` | `README.md`, `docs/index.md`, `how-to/use-thermy-and-pages.md` | `#/home` — Morning Desk Home with Blue Flame Thermy composer, active runs & readiness strip | Light + Dark | `1440×900` + `390×844` |
| 2 | Onboarding | `onboarding-provider` | `tutorials/install.md` | `#/onboarding` — Step 2 provider catalog + test (dedicated unbootstrapped temp PGlite server) | Light + Dark | `1440×900` |
| 3 | Campaign Picker | `campaign-new-v3-paths` | `how-to/create-a-campaign.md` | `#/campaigns/new` — Step 1 3-Path Picker (Thermy Guided / Template + Thermy / Full Manual) | Light + Dark | `1440×900` + `390×844` |
| 4 | Campaign Studio | `campaign-new-v3-studio` | `how-to/create-a-campaign.md`, `how-to/use-thermy-and-pages.md` | `#/campaigns/new?path=guided` — Step 2A Split Studio (Thermy chat left + Live Draft & Dry-Run right) | Light + Dark | `1440×900` |
| 5 | Run Summary | `run-summary-hillclimb` | `tutorials/first-campaign.md`, `explanation/judging-and-statistics.md`, `README.md` | `#/runs/<matmulRunId>` — Summary tab with baseline `time_ms`, promoted champion, delta, verdict badge | Light + Dark | `1440×900` + `390×844` |
| 6 | Live Trace | `run-live-trace-steer` | `how-to/steer-and-edit-a-run.md` | `#/runs/<matmulRunId>` (`Live trace` tab) — `Agent \| Events` toggle, lane tabs, bottom steering composer | Light + Dark | `1440×900` + `390×844` |
| 7 | In-Place Config | `run-config-edit` | `how-to/steer-and-edit-a-run.md` | `#/runs/<matmulRunId>?config=paths` — `⋯ → Config` Structured/YAML/History slide-over drawer | Light + Dark | `1440×900` |
| 8 | Goal & Research Modes | `run-mode-goal`, `run-mode-research` | `explanation/campaign-modes.md` | `#/runs/<goalRunId>` (Goal gates) + `#/runs/<researchRunId>` (Research graded questions) | Light + Dark | `1440×900` |
| 9 | Thermy Overlay & Inbox | `thermy-corner-overlay`, `thermy-inbox` | `how-to/use-thermy-and-pages.md` | `#/runs/<matmulRunId>` with `⌘J` corner overlay open + `#/plugins/inbox` Gmail-style Inbox | Light + Dark | `1440×900` + `390×844` (`thermy-corner-overlay`) |
| 10 | Compute Pool | `compute-add-machine` | `how-to/add-a-runner.md` | `#/compute` — Machine pool (`local-workstation` + GPU node, wall proof passed) with **Add machine** dialog (masked token) | Light + Dark | `1440×900` |
| 11 | Knowledge Base | `knowledge-search` | `how-to/use-knowledge-and-web-research.md` | `#/knowledge` — Collections, folder tree (`lessons/`, `plans/`), search results & item reader | Light + Dark | `1440×900` |
| 12 | Explorer & LLM Logs | `explorer-logs-llm` | `how-to/explore-logs-and-dashboards.md` | `#/explorer` — Multi-chip filter bar, timeline, LLM request row & right-hand Inspector | Light + Dark | `1440×900` |
| 13 | Dashboards & Notebooks | `plugin-dashboards`, `plugin-notebooks` | `how-to/explore-logs-and-dashboards.md`, `how-to/run-notebooks.md` | `#/plugins/dashboards` (Chart.js starters) + `#/plugins/notebooks` (Notebooks list/canvas) | Light + Dark | `1440×900` |
| 14 | Appearance & Plugins | `setup-appearance`, `setup-plugins` | `how-to/manage-plugins-and-themes.md` | `#/setup/appearance` (Cozy/Glass/Crisp + `theme-cobalt` enabled + Avatar Studio) & `#/setup/plugins` (Installed vs Available + Pro/Enterprise badges) | Light + Dark | `1440×900` + `390×844` (`setup-plugins`) |

#### Shared Asset Storage & Zero Control/Docker Bloat
1. **Single canonical directory in git:** `docs/assets/screenshots/` (no duplicate binary copies under `packages/website/public/`).
2. **GitHub & Markdown:** Docs link via relative paths (`../assets/screenshots/...` or `<picture>` Light/Dark tags in `README.md` and `docs/how-to/manage-plugins-and-themes.md`).
3. **Website (`packages/website`):** `scripts/build-website.mjs` copies `docs/assets/screenshots/*.webp` into `out/docs-assets/` and rewrites staged relative paths in both Markdown `![alt](...)` and HTML `<picture>` `<img src>` / `<source srcset>` tags to `/docs-assets/...`; `scripts/check-website.mjs:17` extends attribute verification from `["src", "href", "poster"]` to include `"srcset"` so every `<source srcset>` resolves in `out/`.
4. **Embedded Control Portal (`/docs`):** `packages/ui/src/portal/MarkdownDoc.tsx` renders both Markdown `![alt](url)` (`lines 721-738`) and HTML `<picture>...<img alt="...">...</picture>` blocks as zero-network caption/badges — `0` external image requests, `0` raw HTML leakage, and `0` bytes in `packages/ui/dist/`.
5. **Control Docker Image:** Root `.dockerignore` + tightened `deploy/Dockerfile` exclude `docs/assets/`, `packages/website/`, `docs/_site/`, and `docs/plan/v1/{mockups,phases}` — `0` screenshot bytes and `0` website bytes in the container.

---

### 3.4 Registries, Update Checks & Website Static Endpoints

#### Complete Public Registry & Endpoint Contract

| Surface | Canonical Source of Truth | Published Endpoint (`usethermite.com` / Runtime) | Primary Consumers | Verification Gate |
| --- | --- | --- | --- | --- |
| **Templates Registry** (`schemaVersion: 1`, 7 templates) | `examples/<cat>/<slug>/{thermite.yaml,metadata.json}` → `examples/registry.json` | `/examples/registry.json` + `/examples/<cat>/<slug>/thermite.yaml` | Control, CLI offline fallback, Website, Thermy | `generate-registries.mjs --check`, `check-website.mjs` SHA-256 + Zod |
| **Plugins Registry** (`schemaVersion: 1`, 26 entries: 14 external + 6 bundled + 6 commercial) | `plugins/*/plugin.json` + `packages/control/src/plugins/*/plugin.json` + `plugins/commercial.json` → `plugins/registry.json` | `/plugins/registry.json` | Control `plugins.list`, Website `/plugins/`, Thermy | `generate-registries.mjs --check` (all 6 bundled incl. `thermy`), `check-website.mjs` Zod |
| **Releases / Updates Registry** (`schemaVersion: 1`) | Root `package.json` → **root `releases.json`** *(migrated from `docs/_site/public/releases.json`)* | `/releases.json` | Control `system.updates`, `agent-setup.txt`, Website | `generate-registries.mjs --check` (version parity + history preservation), `check-website.mjs` Zod |
| **Action / OpenAPI / Catalog** (`90` `CORE_ACTIONS` + plugins) | `packages/core/src/api/actions.ts` + `packages/control/src/door/portal.ts` | Control live: `GET /v1/openapi.json`, `GET /v1/catalog.json` · Website static: **`/api/openapi.json`**, **`/api/catalog.json`**, `/api/*`, `_llms-txt/api.txt` | CLI dynamic plugins, Portal `/docs`, external SDKs/AI tools | `generate-api-docs.mjs --check`, `check-website.mjs` |
| **Installers & Agent Setup** | Root `setup.sh`, `join.sh`, `agent-setup.txt` | `/setup.sh`, `/join.sh`, `/agent-setup.txt` (301 `/llm-setup.txt`) | Host installer, Runner join/upgrade, `system.updates`, AI agents | `bash -n` / `sh -n`, `deploy.test.ts`, `check-website.mjs` |
| **Cloudflare `_headers` & `_redirects`** | `packages/website/public/_headers`, `_redirects`, `packages/website/src/v0-legacy-routes.json` | `out/_headers`, `out/_redirects` | Cloudflare Pages CDN, Control/browser CORS fetches | `generate-registries.mjs --check` + `check-website.mjs` against `DEFAULT_SYSTEM_REGISTRIES` |
| **Thermy External Links** | Shared `THERMY_EXTERNAL_DOCS_LINKS` (`website`, `docs`, `api`, `llmsTxt`, `plugins`, `examples`, `releases`, `repo`) | `https://usethermite.com/{,docs/,api/,llms.txt,plugins/,examples/,releases.json}` | Thermy `soul.ts`, `docs-index.ts` (online fallback only) | `check-website.mjs` verifies every subpath exists in `out/` |
| **Offline-Only Core Catalogs** *(no public URL)* | `providers-registry.json` (36), `pricing.ts`, `context-windows.ts`, `plugin-breaks.json`, `web/src/catalog.ts` (18), `skills-mcp/src/catalog.ts` (2), Thermy allowlist (10) | In-process Control / Core only | Control, Harness, Plugins | Zod load checks & unit tests (`plugin-breaks.json` shape in `generate-registries.mjs`) |

#### Concrete Registry, Website & Auto-Update Fixes

1. **Move `releases.json` out of `docs/_site/public/` to repo root (`releases.json`) & wire offline Control fallback:**
   - Repoint `scripts/generate-registries.mjs` (`SITE_PUBLIC_DIR_REL` removed) to write/verify strictly `examples/registry.json`, `plugins/registry.json`, and `releases.json` (plus `packages/control/tests/registries-generator.test.ts`).
   - Update `resolveBundledRegistryPath()` in `packages/control/src/registries.ts:205-226` to return `join(repoRoot, "releases.json")` for `key === "updates"` (instead of `null`) and copy root `releases.json` into `deploy/Dockerfile`, so air-gapped Control instances resolve `minRunnerVersion` offline.
   - Fix `buildReleasesRegistry()` (`generate-registries.mjs:697`) to **preserve historical `releases[]` entries newest-first** instead of overwriting to length 1, so Control's `releasesData.releases.find(r => r.version === controlVersion)` (`handlers.ts:8192-8194`) always resolves `minRunnerVersion` for installed Control builds. Add optional `sourceTarballSha256` to `ReleaseRegistryEntryV1Schema`.
   - Assert version parity across root `package.json`, `THERMITE_VERSION` (`packages/core/src/index.ts`), workspace `packages/*/package.json` (excluding independent `@iammrduncan/magnesium`), and `releases.json` `latest`.
2. **Add `"thermy"` to `requiredBundled` (`scripts/generate-registries.mjs:557`):** Import/mirror all 6 `BUILTIN_BUNDLED_PLUGIN_SLUGS` (`git-sync`, `nats`, `dashboards`, `notebooks`, `thermy`, `web`).
3. **Fix & validate `packages/website/public/_headers`:**
   - Add missing `stale-while-revalidate=3600` on `/examples/registry.json`, `/plugins/registry.json`, `/releases.json`; add explicit `Access-Control-Allow-Origin: *` on `/examples/registry.json`; add `Strict-Transport-Security: max-age=31536000` on `/*`; add JSON/CORS headers for `/api/openapi.json` and `/api/catalog.json`.
   - Point `validateCloudflareHeaders()` in `scripts/generate-registries.mjs` and `scripts/check-website.mjs` directly at `packages/website/public/_headers` / `out/_headers` for every URL in `DEFAULT_SYSTEM_REGISTRIES` plus `/setup.sh`, `/join.sh`, `/agent-setup.txt`, `/api/openapi.json`, and `/api/catalog.json`.
4. **Emit static `/api/openapi.json` & `/api/catalog.json` + fix `render.mjs:159`:**
   - Emit `out/api/openapi.json` and `out/api/catalog.json` in `scripts/build-website.mjs` and validate all published registry JSONs against `@thermite/core/registries` Zod schemas in `scripts/check-website.mjs`.
   - Fix `packages/website/src/render.mjs:159` tier check (`e.tier === "pro" || e.tier === "enterprise"` instead of fragile `e.tier && e.tier !== "community"`).
   - Replace hardcoded `/blob/v1/` and `/tree/v1/` across `packages/website/src/{components/Footer.astro,render.mjs}` with a single configurable repo-ref constant (`THERMITE_REPO_REF`, switched to `main` at cutover).
5. **Fix `system.updates` runner upgrade command (`packages/control/src/door/handlers.ts:8281`) & installer version alignment:**
   - Derive the runner upgrade URL via `resolveInstallUrls({ installUrl: deps.installUrl ?? process.env.THERMITE_INSTALL_URL, appTarballUrl: deps.appTarballUrl ?? process.env.THERMITE_APP_TARBALL_URL })` and append `--version v${controlVersion}` (preventing `join.sh:19`'s `VERSION="v1.0.0"` default from pinning/downgrading runners once `v1.0.1+` ships, and honoring private mirrors/air-gapped installs).
   - Align `setup.sh:25` and `join.sh:26` `THERMITE_NODE_VERSION` from `22.22.0` → `22.23.4` (matching `.node-version`, CI, and `packages/website/package.json`) and align `deploy/thermite` `cmd_update` documentation with `system.updates.controlUpgradeCommand` (`packages/ui/src/app/ComputeView.tsx:122` already honors `install?.joinScriptUrl`, requiring zero UI changes).
6. **Verify shared `THERMY_EXTERNAL_DOCS_LINKS` in `scripts/check-website.mjs`:** Export one `THERMY_EXTERNAL_DOCS_LINKS` constant used by both `soul.ts` and `docs-index.ts`, adding `/docs/`, `/api/`, `/llms.txt`, `/plugins/`, `/examples/`, and `/releases.json`, and assert every subpath resolves inside `out/` during `check-website.mjs`.

---

### 3.5 Future-Phase Governance & Ratchet-Free CI Enforcement

#### A. Ratchet-Free `scripts/checks/docs.mjs` (`npm run check:docs`, `< 1s`, pure Node)
Strictly obeys [`process.md`](../../process.md) Red Line #8: **zero** JSON count baselines, **zero** `--lower` traps, **zero** line-count caps — only crisp binary structural invariants:

1. **Manifest validity:** `docs/manifest.json` passes its Zod schema, every `repoPath` exists on disk, slugs & aliases are unique, and no user-facing entry points to `docs/_site/` or `docs/plan/v1/phases/`.
2. **Markdown links & `#heading` anchors:** Every relative `.md` link and `#anchor` across active v1 docs (`README.md`, `docs/` excl. `docs/plan/`, `packages/*/README.md`, `plugins/*/README.md`, `packages/control/src/plugins/*/README.md`, `AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, `SECURITY.md`) resolves to an existing file and real slugified heading.
3. **Complete package & plugin README coverage:** Every directory under `packages/*`, `plugins/*`, and `packages/control/src/plugins/*` has a non-empty `README.md` (`> 200` bytes).
4. **Thermy ↔ Dockerfile & `.dockerignore` parity:** Every `docs/manifest.json` entry with `surfaces.includes("thermy")` is covered by `deploy/Dockerfile`'s `runtime` stage `COPY` rules, and `packages/website/` + `docs/assets/` are excluded from the Control Docker image.
5. **Valid `thermite.yaml` doc examples:** Every fenced YAML block explicitly tagged `yaml thermite-validate` or complete `title="thermite.yaml"` campaign manifest in `docs/` (excluding short partial reference fragments in `docs/reference/campaign-yaml.md`) parses cleanly under `@thermite/core/campaign` `parseCampaignYaml(..., { strict: true })`.
6. **Screenshot asset integrity:** Every screenshot referenced in Markdown (or `<picture>` / `<source srcset>`) exists under `docs/assets/screenshots/`, is non-empty, has non-empty `alt` text, meets per-file (`<= 120 KiB` desktop / `<= 60 KiB` mobile) & total (`<= 3 MiB`) size budgets, and `docs/assets/screenshots/` contains `0` unreferenced orphan files.
7. **Zero stale `docs/_site/` paths (scoped cleanly):** Zero occurrences of `docs/_site/` across exact active paths: `README.md`, `AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/` (excluding `docs/plan/`), `docs/plan/v1/{process.md,cutover-runbook.md,phases/_template.md}`, `packages/*/README.md`, `plugins/*/README.md`, `packages/control/src/plugins/*/README.md`, `scripts/`, and `.github/` (explicitly exempting untouched active drafts `docs/plan/v1/phases/{plugin-registry,use-case-buildout}.md`, historical planning provenance `docs/plan/v1/{goal-0/**,phases/_completed/**,requirements.md,site/**}`, `CREDITS.md`, `CHANGELOG.md`, `.gitleaks.toml`, and `packages/website/src/v0-legacy-routes.json`).

#### B. Pipeline & CI Wiring (`scripts/check.mjs` & `.github/workflows/ci.yml`)
- **`scripts/check.mjs`:**
  - Add `{ name: "check:docs", args: ["run", "check:docs"] }` unconditionally (`< 1s`).
  - Add `websiteTouched()` (watching `packages/website/`, `docs/`, `packages/core/src/api/`, `packages/cli/src/ergonomic.ts`, `examples/`, `plugins/*/plugin.json`, `packages/control/src/plugins/*/plugin.json`, `plugins/commercial.json`, `releases.json`, `setup.sh`, `join.sh`, `agent-setup.txt`) to run `npm run build:website` (which executes `scripts/check-website.mjs`) automatically when touched, and always on `--all`.
- **`.github/workflows/ci.yml`:**
  - `npm run check -- --all` (line 47) now covers `typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `registries:check`, `check:docs`, `test`, `build:ui`, `check:plugin-css`, and `build:website`.
  - Remove redundant duplicate steps at lines 48–53 (`build:website`, `generate-api-docs.mjs --check`, `generate-registries.mjs --check`) so CI executes every gate cleanly once.

#### C. Concrete Updates to Governance & Phase Templates
- **`docs/plan/v1/process.md`:** Replace all `docs/_site/` references (lines 106, 125) with `docs/` + `packages/website/` (keeping the valid `site/handoffs.html` reference at line 138, which resolves to `docs/plan/v1/site/handoffs.html`); upgrade the Gate 6 Verification Matrix (lines 121–126) with explicit rows for **Docs, READMEs & Registries** (`docs:generate`, `registries:generate`, `check:docs`, `build:website`, `CREDITS.md`) and **Visual UI changes** (`docs:screenshots` when documented screens change).
- **`docs/plan/v1/phases/_template.md`:** Fix line 46 (`11` → `14` named plugin slots); add a compact **`### Docs, Screenshots & Registries Impact`** table in §3 (Guides / READMEs / Portal & Thermy manifest / Screenshots / Registries — explicit `None` when N/A); expand Gate 6 M2 (lines 69–70) into discrete checkboxes (`docs:generate --check`, `registries:generate --check`, `check:docs`, `build:website`, `docs:screenshots` if visual, package/plugin `README.md`, `CREDITS.md`, `requirements.md`).
- **`AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, `docs/plan/v1/cutover-runbook.md`, `docs/writing-docs.md`, `.github/{pull_request_template.md,dependabot.yml}`:** Fix drifted counts and stale `docs/_site/` / `/web` references, remove volatile numeric counts from prose in favor of generated tables, rewrite `docs/writing-docs.md` for v1 Diátaxis + `check:docs`, and add the trigger table below to `AGENTS.md`.

#### D. "When you touch X → run/update Y" Trigger Matrix

| When you touch (`X`) | Required Update / Generator (`Y1`) | Automated Gate (`Y2`) |
| --- | --- | --- |
| `packages/core/src/api/actions.ts`, `packages/control/src/door/portal.ts`, `packages/cli/src/ergonomic.ts` | `npm run docs:generate` | `npm run check` (`docs:check` + conditional `build:website` for `/api/*`, `openapi.json`, `catalog.json`) |
| `examples/<cat>/<slug>/{thermite.yaml,metadata.json}` | `npm run registries:generate` | `npm run check` (`registries:check` + conditional `build:website` SHA-256 check) |
| `plugins/*/plugin.json`, `packages/control/src/plugins/*/plugin.json`, `plugins/commercial.json`, `plugin-breaks.json` | `npm run registries:generate` + add/update plugin `README.md` + `docs/manifest.json` | `npm run check` (`registries:check` + `check:docs` + conditional `build:website`) |
| Root `package.json` version / `THERMITE_VERSION` / `releases.json` | `npm run registries:generate` | `npm run check` (`registries:check` version-parity & history check) |
| `docs/**`, `docs/manifest.json`, `packages/*/README.md`, `plugins/*/README.md` | Update `deploy/Dockerfile` if a new `thermy` root dir is added | `npm run check` (`check:docs` + conditional `build:website` + Thermy docs-index tests) |
| `packages/website/**`, `packages/website/public/_headers`, `setup.sh`, `join.sh`, `agent-setup.txt` | `npm run build:website` | `npm run check` (conditional `build:website` → `check-website.mjs`) + `bash -n`/`sh -n` |
| Documented Control UI views (`packages/ui/src/app/**`, plugin UIs) | `npm run docs:screenshots -- --filter <shot-id>` (when visual output changes) | `npm run check` (`check:docs` image existence, `alt`, byte budget, `0` orphans + `check:public`) |

---

### 3.6 UX & IA Verification Surface (Gate 4)

- **Core Control Web App (`packages/ui/src/app/**`):** **Zero changes.** All 5 core nav slots (`Home`, `Compute`, `Knowledge`, `Campaigns`, `Setup`), all 14 `PLUGIN_UI_SLOTS`, and all `@iammrduncan/magnesium` primitives/tokens remain untouched.
- **Public Website (`packages/website/**`):** Keeps the owner-approved `v1-website` Starlight visual shell (`REQ-154`), switching its `docs/` content input to staged canonical `docs/` and adding `/api/cli` + Policy Matrix to `/api/`.
  - **Verification:** `npm run build:website` (`starlight-links-validator` + `check-website.mjs`) + headless Chromium inspection of `/`, `/docs/`, `/docs/how-to/create-a-campaign/`, `/api/`, `/api/cli/`, `/plugins/`, and `/examples/` at `1440×900` and `390×844` (`0` console errors, `0` failed requests, `0` horizontal overflow).
- **Embedded Control Portal (`/docs`, `packages/ui/src/portal/**`):** Preserves the existing Magnesium 3-column layout, tokens, Light/Dark modes, and mobile drawer. Localized functional fixes only:
  1. 6 core API groups (`logs`, `llm_requests`, `ideas`, `templates`, `explorer`, `analytics`) stop displaying as `(Plugin)` in `ApiReference.tsx`.
  2. YAML frontmatter strips cleanly and renders `title` as `<h1>` in `MarkdownDoc.tsx` (plain `# H1` READMEs continue rendering identically).
  3. Sidebar sections align to `docs/manifest.json`, `"35/35"` fallback is removed from `DocsView.tsx:397`, and relative `.md` / `/api/` cross-links navigate in-app.
  - **Verification:** Real Chromium check against live `npm run dev:portal` at **`1440×900` and `390×844` in both Light and Dark modes** (`0` console errors, `0` failed requests, `0` external image requests, `0` horizontal overflow).
- **Gate 4 Mockup Call:** Because core `packages/ui/src/app/**` is untouched and Portal `/docs` keeps its existing Magnesium layout/visual design with only data/taxonomy/bug fixes, live `dev:portal` Chromium verification is recommended over a separate `ui.patch` mockup (surfaced explicitly in [Gate 5 Decision #4](#5-open-owner-decisions--gate-5-sign-off-hard-stop)).

---

### 3.7 Files, Schema & Cut Line

| Area / Path | Responsibility | Est. Code LOC |
| --- | --- | ---: |
| `docs/manifest.json` + `@thermite/core` (`API_RESOURCE_GROUPS`, `DocsManifestSchema`) | Single declarative doc manifest + shared 21-group API metadata | `~260` |
| `scripts/generate-api-docs.mjs` + `scripts/generate-registries.mjs` | Direct `@thermite/cli` import; root `releases.json` history/parity; `thermy` in `requiredBundled`; `packages/website/public/_headers` validation | `~240` |
| `scripts/build-website.mjs` + `scripts/check-website.mjs` + `packages/website/{astro.config.mjs,src/{render.mjs,search.js,v0-legacy-routes.json,components/Footer.astro},public/{_headers,_redirects}}` | Stage canonical `docs/` & `docs/assets/screenshots/` (`srcset` rewrite/check); emit `/api/cli`, Policy Matrix, `/api/{openapi,catalog}.json`; update 9 renamed `/docs/*` routes + 301s & `starlightLinksValidator` excludes; fix tier check & repo-ref; verify `THERMY_EXTERNAL_DOCS_LINKS` | `~360` |
| `packages/ui/{vite.config.ts,src/portal/{docs-helpers.ts,docs-catalog.ts,virtual-portal-docs.d.ts,MarkdownDoc.tsx,DocsView.tsx,ApiReference.tsx,types.ts}}` + `scripts/checks/boundaries.mjs` | Option A Vite virtual module (with `virtual:` allowlist + `.d.ts` + Vite-free `docs-helpers.ts`, kept out of `vite.mockup.config.ts`) + frontmatter `<h1>` + `<picture>` zero-network badge + `aliases` + 6 core group label fix + `"35/35"` fix | `~260` |
| `packages/control/src/{registries.ts,door/handlers.ts,plugins/thermy/src/{docs-index.ts,soul.ts,index.ts}}` + `.dockerignore` + `deploy/Dockerfile` | Offline `resolveBundledRegistryPath("updates")` → `releases.json`; `system.updates` URL/`--version` fix; manifest-driven Thermy index (`thermySection` + `manifestCount` + frontmatter strip) + dynamic `soul.ts` counts; Docker `builder` + `runtime` bloat fix | `~200` |
| `scripts/capture-docs-screenshots.mjs` + root `package.json` (`sharp@0.35.6` devDep) | Deterministic Playwright + `sharp` 14-shot / 18-target WebP capture against seeded `dev:portal` + unbootstrapped onboarding instance | `~310` |
| `scripts/checks/docs.mjs` + `scripts/check.mjs` + `.github/workflows/ci.yml` | 7-check ratchet-free `npm run check:docs`; conditional `build:website`; deduplicate CI | `~260` |
| Tests (`registries-generator.test.ts`, `thermy-context-content.test.ts`, `portal.test.ts`, `docs-check.test.ts`, `packages/cli/tests/deploy.test.ts`, `packages/control/tests/updates.test.ts`, check `packages/core/tests/api.test.ts:880`) | Contract & regression coverage for registries, headers, Portal frontmatter/`<picture>`/groups, Thermy manifest, `check:docs`, Node `22.23.4` pin, and `system.updates` `--version` | `~250` |
| **Subtotal (Code / Scripts / Tests)** | *Within `<= 2,200` LOC bound* | **`~2,140`** |
| **Markdown Docs & READMEs** (`docs/**`, root/package/plugin READMEs, governance docs) | Diátaxis guides, 9 missing plugin READMEs, refreshed root/package/governance docs (per §3.2) | *(Prose — tracked by file matrix)* |

- **Schema / migrations:** `None` (`0` PostgreSQL migrations; additive optional `sourceTarballSha256` field in `ReleaseRegistryEntryV1Schema` JSON Zod schema only).
- **Not in this phase:** Core Control UI changes, Website Dark-mode toggle, `.github/workflows/release.yml` container rewrite (tracked separately for `v1.0.0` cutover per Decision #6), community `listed` plugin registry (`plugin-registry.md`), or legacy `docs/plan/{goals,v030}` cleanup.
- **Cut order if bound is pressured:** Keep M1 (single-source pipeline, registry/`_headers`/`system.updates`/Docker/Portal fixes) and M4 (`check:docs` + governance) non-negotiable; if needed, trim optional mobile variants from 6 to 3 in M3 (`home`, `run-summary`, `campaign-new`) before ever cutting a broken link/registry/Docker fix.

---

## 4. Parallel Execution Waves & Acceptance Criteria (Gate 6)

Execution splits into **4 sequential waves with disjoint parallel slices inside each wave** (zero file collisions across parallel workers). Do not start until Gate 5 is signed.

### Wave M1 — Single-Source Pipeline, Registries, Portal/Thermy & Docker Fixes
- **Slice 1A (Core Metadata & Generators):** Add `API_RESOURCE_GROUPS` + `DocsManifestSchema` (with `thermySection`); wire `scripts/generate-api-docs.mjs` to `@thermite/cli`'s `ERGONOMIC_CLI_COMMANDS` (fix `explorer export` OSS/Pro copy in `packages/cli/src/ergonomic.ts`); migrate `releases.json` to repo root (preserving history + version parity + optional `sourceTarballSha256`), add `"thermy"` to `requiredBundled`, and validate `packages/website/public/_headers` in `scripts/generate-registries.mjs`.
- **Slice 1B (Website Tooling Prep — Keeps Current Build Green):** Freeze `packages/website/src/v0-legacy-routes.json`; update `packages/website/public/_headers`, `packages/website/astro.config.mjs` (`starlightLinksValidator({ exclude })` adding `/setup.sh`, `/join.sh`, `/api/openapi.json`, `/api/catalog.json`), `packages/website/src/render.mjs:159` tier fix + configurable `THERMITE_REPO_REF`, and `scripts/{build,check}-website.mjs` (staging helper + link/`srcset` rewriters, `/api/cli.md`, Policy Matrix, `out/api/{openapi,catalog}.json`, Zod registry & `THERMY_EXTERNAL_DOCS_LINKS` verification). *(Switchover of `astro.config.mjs` sidebar, `render.mjs`/`search.js`/`Footer.astro`/`_redirects` to the 9 renamed Diátaxis slugs happens at Wave M2 close-out once canonical `docs/` files exist on disk.)*
- **Slice 1C (Portal `/docs` Adapter & Fixes):** Implement approved Portal loader (Option A Vite virtual module in `packages/ui/vite.config.ts` only — never `vite.mockup.config.ts` — with `virtual:thermite-portal-docs` allowlist in `boundaries.mjs`, ambient `.d.ts`, and Vite-free `docs-helpers.ts` for Node tests; or Option B); fix `MarkdownDoc.tsx` frontmatter `<h1>` and `<picture>` zero-network caption badge; fix `ApiReference.tsx` / `types.ts` 6 core group labels; remove `DocsView.tsx:397` `"35/35"`, index `aliases` in `DOC_BY_SLUG` + update `DocsView.tsx:338-348` (`quickstart` → `install`), and upgrade `resolveDocLink()`.
- **Slice 1D (Thermy, Control `system.updates`, Bundled Fallback & Docker):** Update `thermy/src/{docs-index,soul,index}.ts` (manifest-driven with `thermySection` + synchronous `manifestCount` + legacy aliases + frontmatter strip + dynamic `CORE_ACTIONS.length`/`PLUGIN_UI_SLOTS.length` + shared `THERMY_EXTERNAL_DOCS_LINKS`); return `join(repoRoot, "releases.json")` from `resolveBundledRegistryPath("updates")` in `packages/control/src/registries.ts:205-226`; fix `handlers.ts:8281` `system.updates` (`resolveInstallUrls` + `--version v${controlVersion}`) and update `packages/control/tests/updates.test.ts:1239-1240` (and verify `packages/core/tests/api.test.ts:880`); align `setup.sh:25`/`join.sh:26` Node pin (`22.23.4`) and update `packages/cli/tests/deploy.test.ts:1242,1599`; add root `.dockerignore` and tighten `deploy/Dockerfile` (`builder` copies all `portal` + `thermy` manifest paths incl. `docs/plan/v1/{README,decisions}.md` + `releases.json` before `npm run build:ui`; `runtime` copies `thermy` paths + `releases.json` with `0` `packages/website/` or `docs/assets/`).
- **M1 Exit Gate:**
  - [x] `npm run typecheck`, `npm run lint`, `npm run check:boundaries`, `npm run docs:generate -- --check`, `npm run registries:generate -- --check`, `npm run build:ui`, and targeted Portal/Thermy/Registry/Deploy/Updates unit tests pass.

### Wave M2 — Diátaxis Docs, Missing Plugin READMEs, Package/Root READMEs & Website Route Switchover
*(Runs in parallel across 4 strictly disjoint file groups once `docs/manifest.json` schema lands in M1, followed by the atomic Website route switchover.)*
- **Slice 2A (Hub, Tutorials & Core How-to Guides):** Write `docs/index.md`, `docs/tutorials/{install,first-campaign}.md`, and `docs/how-to/{create-a-campaign,use-thermy-and-pages,steer-and-edit-a-run,add-a-runner,configure-models-and-providers,configure-runtimes-and-artifacts}.md`.
- **Slice 2B (Advanced How-to, Reference, Explanation & Security):** Write `docs/how-to/{use-knowledge-and-web-research,explore-logs-and-dashboards,run-notebooks,manage-plugins-and-themes,author-a-plugin,backup-update-and-operate,troubleshoot,develop-from-source}.md`, `docs/reference/{campaign-yaml,configuration-and-env,plugin-api-and-slots,docs-for-ai}.md`, `docs/changelog.md`, `docs/explanation/{architecture,campaign-modes,judging-and-statistics,security-and-isolation,open-core-and-plugins}.md`, `docs/writing-docs.md`, and rewritten `SECURITY.md`.
- **Slice 2C (Root, Workspace Packages & Repo Meta):** Update `README.md`, `agent-setup.txt`, `CREDITS.md` (incl. `sharp` Apache-2.0), `.github/{ISSUE_TEMPLATE/*.yml,pull_request_template.md,dependabot.yml}`, `.gitignore`, `packages/README.md`, and all 8 `packages/*/README.md`.
- **Slice 2D (All 20 Plugins & Signal README):** Add all **9** missing plugin READMEs (`packages/control/src/plugins/{dashboards,git-sync,thermy,web}/README.md`, `plugins/{machinelearning-models,skills-mcp,theme-dracula,theme-high-contrast,theme-slate}/README.md`); update `plugins/README.md`, `plugins/knowledge-{semantic,ingest-pdf}/README.md`, and `deploy/signal/README.md`.
- **Wave M2 Switchover (after Slices 2A–2D land):** Populate final `docs/manifest.json`, update `packages/website/astro.config.mjs`, `packages/website/src/render.mjs:48-63,308`, `packages/website/src/search.js:13`, `packages/website/src/components/Footer.astro:5`, and `packages/website/public/_redirects:2,4,14-17` (adding `301` redirects for all 9 renamed `REQ-154` `/docs/*` routes + `.md` twins), and remove duplicate `packages/website/src/content/docs/docs/*`.
- **M2 Exit Gate:**
  - [x] Every `docs/manifest.json` entry resolves; `npm run build:website` (`starlight-links-validator` + `check-website.mjs`) passes; zero Diátaxis type-mixing (`write-docs` audit); zero v0.x `rig`/`kit` terms in active v1 docs.

### Wave M3 — Deterministic Playwright Screenshot Capture & Asset Wiring
- [x] Pin `"sharp": "0.35.6"` explicitly in root `package.json` `devDependencies` and implement `scripts/capture-docs-screenshots.mjs` (`npm run docs:screenshots`) backed by seeded `dev:portal` (+ unbootstrapped temp PGlite for `onboarding-provider` and `theme-cobalt` enabled for `setup-appearance`).
- [x] Capture all 14 logical shots / 18 explicit screen targets (~42 WebP files, Light/Dark + 6 mobile captures) into `docs/assets/screenshots/` (verified `<= 120 KiB` / `<= 60 KiB` / `<= 3 MiB` total, `0` secret hits).
- [x] Wire `<picture>` / relative screenshot references into `README.md` and target `docs/` pages; verify `scripts/build-website.mjs` stages assets cleanly to `out/docs-assets/`, `check-website.mjs` validates `<img src>` & `<source srcset>`, Portal renders `<picture>` as zero-network badges, and `packages/ui/dist/` embeds `0` image bytes.

### Wave M4 — Ratchet-Free `check:docs`, Governance Updates, Legacy Cleanup & Final Verification
- [x] Implement `scripts/checks/docs.mjs` (`npm run check:docs`, all 7 structural checks + `docs-check.test.ts`).
- [x] Wire `check:docs` + conditional `build:website` into `scripts/check.mjs`; remove duplicate steps from `.github/workflows/ci.yml:48-53`.
- [x] Update `docs/plan/v1/process.md`, `docs/plan/v1/cutover-runbook.md`, `docs/plan/v1/phases/_template.md`, `AGENTS.md`, `CONVENTIONS.md`, and `CONTRIBUTING.md`.
- [x] Remove retired monolith/legacy files (`docs/v1-quickstart.md`, `docs/local-development.md`, `docs/README.md`, and `docs/_site/` per Decision #1).
- [x] Regenerate `docs/reference/api-mcp-cli.md` (`npm run docs:generate`) and registries (`npm run registries:generate`); record `REQ-155`–`REQ-159` in `docs/plan/v1/requirements.md`.
- [x] Full verification suite passes:
  - `npm run check -- --all` (covering `typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `registries:check`, `check:docs`, `test`, `build:ui`, `check:plugin-css`, `build:website`)
  - `node scripts/checks/public.mjs --untracked` (`0` hits)
  - `bash -n setup.sh deploy/thermite && sh -n join.sh`
  - Real Chromium inspection of Control Portal (`/docs`) at `1440×900` & `390×844` in Light & Dark (`0` console errors, `0` failed requests, `0` overflow, `0` external image requests) and built Website (`out/`) at `1440×900` & `390×844`.
  - Docker build size spot-check confirming `packages/website/`, `node_modules/astro`, and `docs/assets/` are absent from the `runtime` image while Thermy's `thermite_docs_search` loads 100% of its manifest.

### Human Checks (Owner Runs Before Moving to `phases/_completed/`)
- [ ] Read `README.md`, `docs/tutorials/{install,first-campaign}.md`, `docs/how-to/create-a-campaign.md`, `docs/how-to/use-thermy-and-pages.md`, and `SECURITY.md` end-to-end for accuracy, tone, and Open-Core honesty.
- [ ] Open `npm run dev:portal` → `/docs` in a browser (Light & Dark, desktop & mobile): confirm YAML frontmatter renders cleanly as `<h1>`, all 21 core API groups show without `(Plugin)`, and relative cross-doc links navigate cleanly.
- [ ] Open the built website (`out/`) locally (or Cloudflare Pages preview): inspect key docs, `/api/`, `/api/cli/`, `/api/openapi.json`, `/plugins/`, `/examples/`, and rendered WebP screenshots at `1440px` and `390px`.
- [ ] Ask Thermy offline (`offlineMode: true`) to cite Campaign Setup v3, `thermite_docs_search`, and a newly documented plugin (`thermy`, `web`, `skills-mcp`, `machinelearning-models`) to confirm zero-network retrieval matches the live build.

---

## 5. Open Owner Decisions & Gate 5 Sign-Off (Hard Stop)

| # | Decision | Options | Recommended Default |
| --- | --- | --- | --- |
| **1** | **Legacy `docs/_site/` removal** | (A) Decouple `releases.json` + freeze `v0-legacy-routes.json` and **delete `docs/_site/` on `v1`** in `doc-refresh` (preserved permanently in tag `v0.2.4` & `release/v0.2`) · (B) Keep `docs/_site/` frozen until `v1.0.0` cutover | **(A) Decouple & delete `docs/_site/` now** — eliminates split-brain permanently and prevents accidental edits. |
| **2** | **Embedded Portal `/docs` loader** | (A) **Vite virtual module** (`virtual:thermite-portal-docs` in `packages/ui/vite.config.ts` only, paired with one narrow `virtual:` allowlist in `boundaries.mjs`, ambient `.d.ts`, and Vite-free `docs-helpers.ts` for Node tests) · (B) Generated `docs-catalog.ts` with `--check` keeping static `?raw` imports & `DOCS_CATALOG_REL` allowlist | **(A) Vite virtual module** — replaces 27 cross-package `?raw` path escapes with one manifest-driven virtual module and zero generated-TS churn while keeping `npm test`, `tsc`, and `ui:mockup` cleanly isolated. |
| **3** | **Screenshot CI & Website theme policy** | (A) **On-demand `npm run docs:screenshots`** + fast static CI checks in `check:docs` (existence, `alt`, byte budgets, `0` orphans, `public.mjs`); Website stays Light-only (`Light.astro`) while Appearance guide & GitHub READMEs show Light/Dark `<picture>` pairs · (B) Run Playwright pixel diffs on every UI PR and/or add a Website Dark toggle | **(A) On-demand capture + static CI checks, Light Website default** — avoids cross-OS font flakes and keeps `npm run check` under `< 60s`. |
| **4** | **Portal `/docs` Gate 4 mockup** | (A) **Live `npm run dev:portal` Chromium verification** at `1440px`/`390px` Light & Dark (no `ui.patch` mockup, since core app UI is untouched and Portal keeps its existing Magnesium layout) · (B) Require a commit-pinned `docs/plan/v1/mockups/doc-refresh/ui.patch` mockup for Portal `/docs` | **(A) Live `dev:portal` browser verification** — Portal changes are strictly bug fixes, frontmatter parsing, and sidebar taxonomy. |
| **5** | **Volatile numeric counts in hand-written prose** | (A) **Remove hardcoded volatile counts** (`90 actions`, `14 slots`, `8 packages`) from hand-edited prose and link generated reference/registry tables instead · (B) Keep counts in prose and assert exact numbers in `check:docs` | **(A) Remove volatile counts from prose** — prevents perpetual churn while `check:docs` enforces structural presence & parity. |
| **6** | **Legacy v0.2 `.github/workflows/release.yml` rewrite** | (A) **Track container release workflow rewrite separately** as a `v1.0.0` cutover blocker (`doc-refresh` still fixes `releases.json` location/history/parity & `system.updates`) · (B) Fold full v1 GHCR/release workflow rewrite into `doc-refresh` | **(A) Keep container release rewrite separate** — keeps `doc-refresh` focused and verifiable without blocking on GHCR/tag release dry runs. |

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `Repository owner (approved in session)` · Date: `2026-12-24` · Decisions locked: `1A (decouple & delete docs/_site/), 2A (Portal Vite virtual module + docs-helpers.ts), 3A (on-demand docs:screenshots + static CI checks, Light Website default), 4A (live dev:portal Chromium verification), 5A (remove volatile numeric counts from prose), 6A (track container release.yml rewrite separately for v1.0.0 cutover)`.

---

## What the build changed

*Updated during Gate 6 verification and the post-review polish pass; archived to `docs/plan/v1/phases/_completed/doc-refresh.md` on `2026-12-29`.*
- **Plan vs. built deltas:**
  - `docs/manifest.json` (`76` entries: `27` website Diátaxis pages, `67` portal entries, `73` thermy entries) intentionally keeps `packages/website/README.md` out of `portal`/`thermy` surfaces so `.dockerignore` and `deploy/Dockerfile` keep `0` `packages/website/` files in Control images while `builder`'s `npm run build:ui` reads every `portal` entry from disk.
  - Captured **48** WebP screenshot assets (`2.70 MiB / 3.00 MiB`, max desktop `113.7 KiB <= 120 KiB`, max mobile `42.0 KiB <= 60 KiB`, `0` orphans) across all 14 logical shots / 18 targets (36 desktop Light+Dark + 12 mobile Light+Dark for all 6 mobile targets, vs. the `~42` rough plan estimate).
  - Hardened `scripts/build-website.mjs` (`rewriteOutsideInlineCode`) with PUA placeholder masking for inline code spans so Markdown links containing inline code labels (e.g. ``[`SECURITY.md`](../../SECURITY.md)``) rewrite cleanly without mutating inline code, and stripped `thermite-validate` fence metadata during staging so `.md` exports and `llms-full.txt` never leak validator tags.
  - Updated `scripts/generate-api-docs.mjs` to emit `### \`<group>\`` headings with the action count on the following line so `#campaigns`, `#runs`, `#machines`, `#providers`, etc. remain stable across GitHub, Portal `/docs`, and `/api/#<group>`.
  - Added bundled client-side Mermaid diagram rendering (`mermaid@12.4.1`, `securityLevel: "strict"`, zero CDN requests, safe `DOMParser` SVG mounting, responsive sizing, raw source fallback) on both the public Website (via an Expressive Code plugin in `packages/website/src/expressive-code-mermaid.mjs` + lazy loader in `PageTitle.astro`, preserving raw ` ```mermaid ` in `.md` sibling exports and `llms-full.txt`) and Control Portal `/docs` (`MermaidBlock` in `packages/ui/src/portal/MarkdownDoc.tsx`, reactive to Light/Dark with `Source`/`Diagram` toggle).
  - Removed the `· Compare plans` link under the Website hero (`packages/website/src/render.mjs`, leaving `Open source · Apache 2.0`).
  - Resolved dual-review findings (`@rev-neon` & `@rev-carbon`): aligned Portal `slugifyHeading()` with `github-slugger` and removed the `collapsed` fallback in `scripts/checks/docs.mjs`; parsed fenced code metadata (`thermite-validate`, `title="..."`) cleanly in Portal `docs-helpers.ts`; fixed 10 invalid CLI commands across docs/theme READMEs; fixed 2 `@thermite/cli` dynamic plugin dispatch bugs (custom `thermite plugin ...` paths and subcommand `--url` forwarding without global `--url` hijacking); hardened `docs-manifest.ts`, `thermy/src/docs-index.ts`, `scripts/checks/docs.mjs`, `scripts/capture-docs-screenshots.mjs` (removed silent catches), `scripts/check.mjs` (`uiTouched`/`websiteTouched` watchers), and `docs/plan/v1/cutover-runbook.md`; expanded negative tests in `docs-check.test.ts` and added `packages/control/tests/website-build-check.test.ts`.
  - Updated `packages/control/tests/thermy-context-core-seams.test.ts`, `packages/control/tests/thermy-context-content.test.ts`, and `packages/core/tests/registries.test.ts` to assert the switched-over manifest & Dockerfile `COPY` rules after retiring `docs/v1-quickstart.md`, `docs/local-development.md`, `docs/README.md`, and `docs/_site/`.
- **Actual LOC vs. bound (`0891282f..HEAD` for `doc-refresh` commits, excluding Markdown prose, deleted legacy `docs/_site/`, generated registries/API docs, lockfile, and WebP screenshots):**
  - **`+5,830` net LOC** (`+7,903 / -2,073` across code, scripts, config/Docker, and tests) — or **`+6,589` net LOC** including declarative `docs/manifest.json` (`+759`) — above the initial `<= 2,200` LOC estimate:
    - Production code & build/check/capture scripts: `+3,484` net (`+5,315 / -1,831`) — led by `scripts/capture-docs-screenshots.mjs` (`+870`), `scripts/checks/docs.mjs` (`+700`), `scripts/build-website.mjs` (`+457` net), Portal `packages/ui/src/portal/` (`+448` net including lazy `MermaidBlock`, `github-slugger`-aligned `docs-helpers.ts`, and fence metadata parsing), `scripts/check-website.mjs` (`+208` net), `packages/core/src/docs-manifest.ts` (`+212`), `scripts/generate-registries.mjs` (`+188` net), `packages/ui/vite.config.ts` (`+100` net), `packages/cli/src/` plugin dispatch fixes (`+94` net), and Website Mermaid Expressive Code plugin + client renderer (`+133`).
    - Config, Docker, JSON data & CI (`.dockerignore`, `deploy/Dockerfile`, `package.json`, `v0-legacy-routes.json`, `.github/*`, `_headers`, `_redirects`): `+227` net (`+298 / -71`).
    - Unit & contract tests (`portal.test.ts`, `docs-check.test.ts`, `website-build-check.test.ts`, `thermy-context-content.test.ts`, `registries-generator.test.ts`, `registries.test.ts`, `updates.test.ts`, `api.test.ts`, `deploy.test.ts`, `control/portal.test.ts`, `cli.test.ts`, `thermy-context-core-seams.test.ts`): `+2,119` net (`+2,290 / -171`).
    - Declarative `docs/manifest.json`: `+759` lines (`76` entries).
- **Not tested / follow-ups:**
  - `docker` CLI is unavailable in this environment, so live `docker build -f deploy/Dockerfile .` runs in CI `integration-services`; offline workspace `npm ci` + `npm prune --omit=dev` without `packages/website/` was verified empirically (`382 MB` saved in `node_modules` alone, `0` `astro`/`@astrojs`/`starlight-*`/`sharp`), and Dockerfile `builder`/`runtime` `COPY` rules were verified programmatically to cover `67/67` `portal` entries, `73/73` `thermy` entries, and `releases.json` while excluding `packages/website/` and `docs/assets/`.
  - Archived to `docs/plan/v1/phases/_completed/doc-refresh.md` on `2026-12-29` per owner close-out.
  - `.github/workflows/release.yml` v1 container pipeline rewrite remains tracked separately as a `v1.0.0` cutover blocker per Gate 5 Decision #6A.
