# Community Plugin Registry & Trust Tiers (`fxbot` Listings Model)

**Track:** `Phase / Architecture` *(Draft Stub — Gates 1–3 research captured; Gate 4 mockup & Gate 5 `/grill-me` pending)*  
**Status:** `Draft`  
**Intake (Gate 1):** Issue `#TBD` · Requirements `REQ-TBD` ([`requirements.md`](../requirements.md), extends System Registries & Git-URL plugin install) · Wave / Goal `v1.1 / Plugin Ecosystem`  
**UX Mockup (Gate 4):** `TBD` *(commit-pinned real-app patch mockup in `docs/plan/v1/mockups/plugin-registry/` via `npm run ui:mockup` required before Gate 5 sign-off)* · **LOC bound:** `TBD` *(target `<= 750` Core/UI/script LOC + docs)*

- **Three trust tiers computed in code (`Official`, `Listed`, `Unlisted`):** Clearly distinguish first-party plugins in `iammrduncan/thermite` from community plugins hosted in external repositories and ad-hoc Git URLs — never claiming code review for third-party listings.
- **Self-service external plugin listings without core bloat:** Outside authors host plugins in their own public GitHub repositories and submit a single-entry listing PR checked automatically by a fork-safe, zero-secret GitHub Actions script; merged listings propagate to every online Control via `usethermite.com/plugins/registry.json` with no Control release.
- **Safe delisting, remote takedowns, and author guides:** Remotely synced `plugin-breaks.json` with optional `repo`-scoped rules stops harmful external plugins cleanly without affecting other repos, paired with a public `usethermite.com/plugins/` directory and Diátaxis publishing guides.

**What prompted this:** Following external plugin contributions (such as PR #129, which belongs in an external plugin repository rather than `packages/*`), Thermite needs a structured plugin registry and trust-tier model matching `iammrduncan/fxbot`'s listings architecture so third-party authors can publish, get discovered, and ship updates independently while keeping Thermite Core slim.

> **Draft stub:** This document captures Thermite's current registry baseline, verified prior art from `iammrduncan/fxbot`, proposed architecture, and open Gate 5 design decisions. No production code or Gate 4 real-app mockup has been built yet; Gate 5 owner sign-off is required before implementation starts.

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core** (with zero change to `PluginApi` unless a missing plugin hook is needed separately) — satisfies [`README.md`](../README.md) §1 and [`decisions.md`](../decisions.md) §1 rule #2 (*"what plugins plug into: `PluginApi`, registries, compatibility checks, UI bridge"*). A plugin cannot define or relabel the trust tiers of the installer that loads it.

- **Smallest `PluginApi` hook needed:** `None` (all changes live in Core registry schemas, `plugin-fit` compatibility/takedown checks, Control's `plugins.*` handlers, `Setup › Plugins`, CI listing checks, and `docs/_site/`).
- **Idle cost when offline / registries disabled:** `0` outbound network calls, `0` background timers, `0` new PostgreSQL migrations (`tier` is computed dynamically from installed plugin source + current registry payload, never persisted as a stale DB column).

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite today (verified in `v1`)

- **System Registries client & schema (`packages/core/src/registries.ts`, `packages/control/src/registries.ts`):**
  - `DEFAULT_SYSTEM_REGISTRIES.plugins` already points to `https://usethermite.com/plugins/registry.json` with `15m` cache TTL, ETag `If-None-Match` revalidation, strict public-HTTPS SSRF validation (`fetchSafePublicHttps`), offline mode, and bundled fallback to `plugins/registry.json`.
  - `PluginsRegistryV1Schema` (`packages/core/src/registries.ts:210-236`) currently models **only** first-party monorepo entries (`repoPath` required, `bundled`, `tarballUrl?`, `sha256?`). It has no `listed` array, no external `repo`/`path`/`by` fields, and no trust tier concept.
  - `scripts/generate-registries.mjs:470-587` generates `plugins/registry.json` and `docs/_site/public/plugins/registry.json` exclusively by scanning local `plugins/*/plugin.json` and `packages/control/src/plugins/*/plugin.json`.
- **External Git-URL installation (`packages/control/src/plugins/git-install.ts`, `packages/control/src/door/handlers.ts:6874-6935`):**
  - `plugins.install` already clones HTTPS/SSH Git repos with hardened Git flags, symlink rejection, file/size bounds (`2,000` files / `50 MiB`), `plugin.json` + `minThermite` validation, atomic overlay swap into `${dataDir}/plugins/<slug>`, live reload with rollback, owner-session-only + web-pairing denial, and `thermite_audit` logging.
  - **Current gaps for registry-backed external plugins:**
    1. `installPluginFromGit` expects `plugin.json` at repository root only (no `path` subfolder support for multi-plugin repositories).
    2. `collectPluginListState` (`packages/control/src/door/handlers.ts:2080-2310`) populates `available` solely from local disk (`resolvedPluginsDir` / `overlayRoot`) and `bundledPluginManifests` — remote `listed` entries from `plugins/registry.json` are not surfaced in **Setup › Plugins**.
    3. `plugins.update` (`packages/control/src/door/handlers.ts:7009-7130`) handles local/bundled semver and remote `tarballUrl + sha256`, but does not yet check or update Git-installed external plugins (commit/version drift or diff preview).
    4. No pre-install preview action (`plugins.preview`) to inspect manifest, settings, permissions, and pinned commit before installing.
- **Compatibility & takedown rules (`packages/core/src/plugin/fit.ts`, `packages/core/src/plugin/plugin-breaks.json`):**
  - `unfit()` already checks `minThermite` and static `PluginBreakRule` entries (`since`, `pattern`, `removedHook`).
  - **Current gaps:** `plugin-breaks.json` is static-bundled only (never remotely synced from `usethermite.com`) and has no per-plugin `(plugin, below, repo?)` rule to remotely stop a harmful or broken external listing without cutting a Control release.
- **UI & Site (`packages/ui/src/app/SetupView.tsx:3451-3634`, `docs/_site/src/pages/`):**
  - **Setup › Plugins** renders a flat `Install from source` input, `Installed plugins`, and `Available bundled plugins` with no search, no `Official` / `Listed` / `Unlisted` trust badges, no maker attribution or review disclaimer, and no **Report** action.
  - `docs/_site/src/pages/` has no `/plugins/` directory index or per-plugin detail pages, and the repo has no `scripts/check-listings.mjs`, `.github/workflows/check-listings.yml`, `.github/ISSUE_TEMPLATE/report-a-listing.yml`, or author publishing guide.

### 1.2 Prior art: `iammrduncan/fxbot` (inspected on `HEAD`, `2026-12-18`)

Key files verified in `iammrduncan/fxbot`:
- `docs/_completed/phases/listings.md` (built `2026-12-15` for `0.16.0`) and `docs/_completed/phases/plugin-directory.md`
- `packages/sdk/src/plugins-registry.json`, `packages/sdk/src/registry.ts`, `packages/sdk/src/plugin-fit.ts`
- `scripts/check-listings.mjs`, `.github/workflows/check-listings.yml`
- `packages/website/src/content/docs/sdk/how-to/publish-a-plugin.md`
- `packages/ui/src/add-plugins.tsx`, `packages/ui/src/plugins-page.tsx`

Core mechanics `fxbot` uses today:
1. **Separate `listed` array in the registry JSON:** First-party entries live under `plugins` (strictly constrained to `repo === "iammrduncan/fxbot"` by `ownOnly()` in code); community entries live under `listed` (`{ name, description, repo, path?, by }`). Old installs that only read `plugins` never mistakenly display community listings as Official.
2. **Three trust labels derived in code (`tier: "official" | "listed" | "unlisted"`):**
   - **Official:** in `plugins` AND `repo` is the project's own repository (enforced in code where cards and installed rows are constructed — any rogue `plugins` entry pointing to another repo is dropped and logged).
   - **Listed:** in `listed` from an external repository; shown by default below Official with one consistent plain-English disclaimer (*"Made by `<maker>`. Thermite hasn't reviewed its code."*) and a **Report** link.
   - **Unlisted:** any ad-hoc repository URL or local checkout not on the current list (including previously listed plugins after delisting — they keep running, relabeled **Unlisted** on the next sync). Gated behind an explicit **Show unlisted plugins** switch in Browse.
3. **Self-service listing PRs + zero-trust fork-safe CI:**
   - Authors open a 1-entry PR adding to `listed` with `by: "<github-login>"`.
   - `.github/workflows/check-listings.yml` runs on `pull_request` with `permissions: contents: read` and zero secrets, extracting `scripts/check-listings.mjs` from `origin/<base>` (`git show`) so a PR cannot tamper with its own checker, and treating the PR's diff purely as data (zero repo code executed).
   - `scripts/check-listings.mjs` verifies: only the registry file changed, 1 entry per PR, schema validity, no slug collision with Official/bundled plugins, public GitHub repo exists, `plugin.json` exists at `path` with matching `name` and valid `minThermite`, maker ownership (`pr.author === by` and repo owner / public org member / top-5 contributor, with repo-owner override), live links, and stale/no-license warnings.
4. **Delisting & remote `repo`-scoped takedowns:**
   - Delisting removes the `listed` entry (installed copies continue working as **Unlisted**).
   - Harm takedowns add `{ plugin, below, repo?, says }` to remotely synced `plugin-breaks.json`; matching installs mark the plugin **Unsupported** and refuse to load it within the sync interval without waiting for a release, scoped to `repo` so another plugin sharing the same slug isn't collateralized.
   - `.github/ISSUE_TEMPLATE/report-a-listing.yml` handles abuse/impersonation/broken reports linked from every Listed entry.
5. **Website plugin directory & Diátaxis author guides:**
   - Static `/plugins/` directory + `/plugins/<slug>/` pages with search, deterministic `PluginIcon`, Official/Listed sections, badges, and install instructions.
   - `Publish a plugin` (how-to) and `Listings` (reference: labels, schema, checker rules, delisting/takedown policy).

*Record attribution to `fxbot` in [`CREDITS.md`](../../../../CREDITS.md) in the same commit when built.*

---

## 2. Key takeaways

1. **Derive trust tiers strictly in code, never trust stored badges or remote `plugins` entries:** Enforce `repo === "iammrduncan/thermite"` on `Official` entries inside `@thermite/core` so a tampered or misconfigured registry payload can never promote a third-party repository to `Official`.
2. **Keep `listed` backward-compatible with `PluginsRegistryV1Schema`:** Adding an optional `listed: ListedPluginEntryV1[]` key (plus optional `breaks` sync) preserves existing `schemaVersion: 1` Control installs that only read `plugins`.
3. **Reuse Thermite's existing security & Git foundations:** Build directly on `SystemRegistryClient` (SSRF-safe HTTPS + ETag + offline mode), `installPluginFromGit` (hardened Git + `isOwnerSessionAuth` + `viaWebPairing` block + `thermite_audit`), and `packages/core/src/plugin/fit.ts` rather than introducing a parallel installer or new DB tables.
4. **Keep maintainer review cheap:** Automated fork-safe CI (`scripts/check-listings.mjs` from base branch) validates repo existence, manifest, `minThermite`, and author ownership so owner review of a listing PR takes minutes; updates remain author-shipped and owner-reviewed per install.

---

## 3. Contract, UX & implementation *(Draft — to finalize at Gate 5)*

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `plugins.list` *(extend)* | `GET /v1/plugins` · `plugins_list` · `thermite plugins list` | `settings:read` | Yes |
| `plugins.preview` *(optional — see Open Question #3)* | `POST /v1/plugins/preview` · `plugins_preview` · `thermite plugins preview` | `plugins:manage` *(owner-session-only for remote Git)* | Yes |
| `plugins.install` *(extend for `path?` & listed refs)* | `POST /v1/plugins/install` · `plugins_install` · `thermite plugins install` | `plugins:manage` *(owner-session-only for external Git)* | Yes |
| `plugins.update` *(extend for Git-installed plugins)* | `POST /v1/plugins/:name/update` · `plugins_update` · `thermite plugins update` | `plugins:manage` *(owner-session-only)* | Yes |

- **Agent wall check:** Internal `run_worker` / `run_advisor` principals stay unconditionally blocked (`403 FORBIDDEN`) across all `plugins.*` actions. External Git installs, previews, and updates remain owner-session-only (`isOwnerSessionAuth`) and blocked over `viaWebPairing`.

### UX & IA check (Gate 4 — Real-App Mockup TBD before Gate 5)

- **Nav / plugin slot:** Existing core slot **Setup › Plugins** (`packages/ui/src/app/SetupView.tsx`). Zero new top-level nav items or plugin slots.
- **Clutter & subtraction:** Merge the current flat `Available bundled plugins` list and raw `Install from source` form into a clean **Installed** + **Browse** (`Official` / `Listed` + search + `Show unlisted plugins` toggle exposing custom Git URL install) layout using `@iammrduncan/magnesium` primitives (`1px` hairlines, tight `4/6/8px` radii, restrained badges — zero pill soup, zero colored left borders).
- **One home, one word:** Use three consistent labels everywhere (**Official**, **Listed**, **Unlisted**) across **Setup › Plugins** (Installed + Browse) and `usethermite.com/plugins/`. Never use "vetted" or imply security review for Listed entries.
- **Real-app mockup verification:** Author `docs/plan/v1/mockups/plugin-registry/` via `npm run ui:mockup:patch` and verify in headless Chromium at `1440px` and `390px` in Light & Dark covering empty/offline, official+listed, unlisted-enabled, and takedown (`Unsupported`) states before Gate 5 sign-off.

### Proposed Milestones & Files *(Draft)*

| Milestone | Scope / Paths |
| --- | --- |
| **M1. Registry schema, trust tiers & remote takedowns** | `packages/core/src/registries.ts` (`PluginTrustTier`, `ListedPluginEntryV1Schema`, `ownOnly` Official guard), `packages/core/src/plugin/fit.ts` + `plugin-breaks.json` (`plugin`/`below`/`repo` rules), `packages/control/src/registries.ts` (optional `breaks` sync), `plugins/listed.json` + `scripts/generate-registries.mjs` |
| **M2. Control install, subfolder & update parity** | `packages/control/src/plugins/git-install.ts` (`path` subfolder + commit tracking), `packages/control/src/door/handlers.ts` (`collectPluginListState` surfacing Official + Listed + computed `tier` + `unfit` enforcement, `plugins.install` accepting listed slugs/refs, optional `plugins.preview`, Git-backed `plugins.update`), `packages/core/src/api/actions.ts` + `npm run docs:generate` |
| **M3. `Setup › Plugins` UI** | `packages/ui/src/app/SetupView.tsx` (search, Official/Listed sections, trust badges on Installed & Browse, `Show unlisted plugins` toggle, maker disclaimer + **Report** link) |
| **M4. Self-service listing PR check & report form** | `scripts/check-listings.mjs`, `.github/workflows/check-listings.yml`, `.github/ISSUE_TEMPLATE/report-a-listing.yml` |
| **M5. Website `/plugins/` directory & author guides** | `docs/_site/src/pages/plugins/` (`index.astro`, `[slug].astro`), `docs/_site/src/content/docs/` (`Publish a plugin` how-to + `Listings` reference), `plugins/README.md`, `CONTRIBUTING.md`, `CREDITS.md` |

- **Not in this phase:** Automated code scanning/auditing of third-party updates, commit-pinned review per update (Zed/Raycast model), web-form PR generator, or agent-initiated plugin installation (agents never install code).

---

## 4. Checklist (Gate 6 — Draft)

**M1. Core logic / contract**
- [ ] Pure Sans-I/O tests in `packages/core` prove `Official` cannot be spoofed by a non-`iammrduncan/thermite` repo, `Listed` → `Unlisted` fallback on delisting, and `repo`-scoped `plugin-breaks.json` takedowns.
- [ ] Unified `core/api` parity verified across REST, policy-filtered MCP, `ThermiteClient`, CLI, and `docs/reference/api-mcp-cli.md`.

**M2. Integration, UI, CI & docs**
- [ ] Control integration tests verify `plugins.install` for Official + Listed (`repo` + optional `path`) + Unlisted Git URL, owner-session / `viaWebPairing` / `run_worker` denials, and remote takedown enforcement.
- [ ] `scripts/check-listings.mjs` tested against valid Official/Listed entries and negative cases (spoofed Official, duplicate slug, mismatched `plugin.json` name, missing `minThermite`, non-author `by`, edits outside registry file).
- [ ] Real browser check of **Setup › Plugins** and `docs/_site/` `/plugins/` at `1440px` & `390px` in Light & Dark (0 console errors, 0 failed requests, 0px overflow).
- [ ] `npm run check -- --all`, `npm run registries:check`, `node scripts/generate-api-docs.mjs --check`, and `node scripts/checks/public.mjs --untracked` (`0` hits) pass.
- [ ] `CREDITS.md` and `docs/plan/v1/requirements.md` updated in the same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Open a throwaway fork PR adding a bogus `listed` entry and confirm `.github/workflows/check-listings.yml` runs the base-branch script and fails with actionable messages.
- [ ] Install a real external GitHub plugin from `Listed` (and an `Unlisted` repo with the switch toggled), verify trust badges, delisting relabeling, and a simulated `plugin-breaks.json` takedown on a live Control instance.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Source of truth for `listed` entries with `scripts/generate-registries.mjs`?** *Recommended default:* Keep a hand-edited `plugins/listed.json` (which external authors edit in listing PRs) and have `scripts/generate-registries.mjs` merge `plugins/listed.json` into `plugins/registry.json` & `docs/_site/public/plugins/registry.json` — avoids merge churn on auto-generated first-party metadata while keeping one published JSON endpoint for Control.
2. **Scope of registries in this phase (Plugins only vs. Templates/Skills/MCP too)?** *Recommended default:* **Plugins only** (`plugins/registry.json` + `plugin-breaks.json`) in this phase; extend the identical `listed` + `by` pattern to Campaign Templates (`examples/registry.json`) and `skills-mcp` in a small follow-up once the plugin flow is proven.
3. **Pre-install preview (`plugins.preview`) + commit pinning on day one?** *Recommended default:* **Include lightweight manifest/file/commit preview (`plugins.preview`) and record installed `commitSha` + `repo` + `path`** so owners see what an external Listed/Unlisted plugin contains before installing and `plugins.update` can detect/apply Git updates cleanly (matching `fxbot`'s read-before-add model).
4. **Target branch for external listing PRs?** *Recommended default:* Target **`main` after `v1.0.0` cutover** (and `v1` during alpha if accepting alpha listings early), so `usethermite.com` publishes new listings automatically without waiting for a Control release.
5. **UI gating for `Unlisted` Git URL installs?** *Recommended default:* Show **Official** and **Listed** by default in **Setup › Plugins**, and keep arbitrary **Install from Git URL** behind an explicit **Show unlisted plugins** toggle (with the clear *"Not on Thermite's list"* warning) — while still keeping `plugins.install` via CLI/API owner-session-only and audited.
6. **Essentials pack vs. existing `defaultEnabled`?** *Recommended default:* Keep Thermite's existing `bundled` / `defaultEnabled` defaults rather than adding an `essentials` install pack, since Thermite already ships core plugins (`git-sync`, `nats`, `dashboards`, `notebooks`) and default-on networking (`p2p-webrtc`) pre-seeded.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: *Draft stub — run `/grill-me` and Gate 4 real-app mockup before implementation.*

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/plugin-registry.md`.*
- **Plan vs. built deltas:** `<TBD>`
- **Actual LOC vs. bound:** `<TBD>`
- **Not tested / follow-ups:** `<TBD>`
