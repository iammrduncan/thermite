# Thermite v1 — Open GitHub Issues & Pull Requests Audit and Execution Proposal

**Track:** `Phase / Architecture`  
**Status:** `Completed / Archived (2026-12-29)` *(Audit complete; Wave 0 GitHub triage, Dependabot hygiene & Decision #3 approved `2026-12-26`; archived to `phases/_completed/` on `2026-12-29`)*  
**Intake (Gate 1):** All **28 open public GitHub issues** (`#20`–`#121`) & all **16 open public pull requests** (`#101`–`#147`: 7 outside-contributor PRs + 9 Dependabot PRs) audited against `main` @ `02a0db52` (`thermite@1.0.0-alpha.2`) · Requirements `REQ-001`–`REQ-163` ([`requirements.md`](../../requirements.md)) · Wave / Goal `v1.0.0 Stabilization & Post-Cutover Triage (Waves 0–3)`  
**UX Mockup (Gate 4):** `N/A — triage & roadmap proposal` *(subsequent visual `Feature / Plugin` waves — e.g. `#23` stale-champion approvals, `#20` Judge Queue, `#76.3` provider model filter, `#104`/`#109` shared spend ceilings, `#136` theme policy — will produce individual commit-pinned `docs/plan/v1/mockups/<slug>/` previews prior to their own Gate 5 sign-offs)* · **LOC bound:** `Proposal doc only; Wave 1–3 follow-on phases enforce per-slice LOC bounds`

- **100% live-code audit across all 44 open GitHub items (+ 37 unpacked sub-items):** Every open issue (`#20`–`#121`) and pull request (`#101`–`#147`) was verified directly against live `main` (`02a0db52`), uncovering real code regressions and premature v0.2→v1 closure discrepancies (`#101`, `#103`, `#41`, `#50.5`, `#23`, `#86`, `#76.2`, `#104`, `#121`, and an `arm64` Docker regression in `#147`).
- **Actionable triage with zero unverified mutations:** Produces ready-to-paste, public-safe GitHub responses for all 28 issues and 16 PRs, verified GitHub no-reply `Co-authored-by:` trailers for outside contributors, and strict Core v1 Tenet checks (`CORE_ACTIONS`, Sans-I/O, `PolicyGrant`, honest walls, zero default research caps).
- **Zero idle overhead and clean staged rollout:** Organizes execution into **Waves 0–3** — separating immediate zero-risk GitHub triage and urgent dependency security hygiene (`ws@8.23.4`, `#137`, `.github/dependabot.yml`) from `P1` core bug fixes (`Wave 1`), larger `P1`/`P2` reliability/judge/steering/spend phases (`Wave 2`), and optional `P3` plugins/dedicated phases (`Wave 3`).

**What prompted this:** Following the cleanroom Thermite v1 cutover to `main` (`thermite@1.0.0-alpha.2`, with v0.2.x preserved permanently on `release/v0.2`), 28 open issues and 16 open pull requests (spanning v0.1.0 field reports, v0.2.x contributor PRs, a direct v1 theme plugin PR, and pre-/post-cutover Dependabot PRs) accumulated on `iammrduncan/thermite`. Before closing stale items, replying to outside contributors, or scheduling post-alpha engineering waves, every open item needed direct verification against actual `main` source rather than relying on memory or earlier v0.2→v1 mapping tables.

---

## Executive Summary & Disposition Counts

All **44 open GitHub items** (28 open issues + 16 open PRs) plus **37 unpacked sub-items** (`#76`: 7 sub-items; `#50`: 30 sub-items) were audited read-only against `main` @ `02a0db52` (`thermite@1.0.0-alpha.2`):

| Surface | Disposition | Count | Items |
| --- | --- | ---: | --- |
| **Open Issues (28)** | `Already Fixed in v1` | **4** | `#99`, `#92`, `#40`, `#38` |
| | `Partially Fixed in v1` | **19** | `#121`, `#108`, `#107`, `#106`, `#105`, `#104`, `#91`, `#88`, `#86`, `#76`, `#50`, `#47`, `#41`, `#39`, `#30`, `#29`, `#28`, `#21`, `#20` |
| | `Still Applicable (Actionable)` | **3** | `#37`, `#36`, `#23` |
| | `Obsolete / v0.2-Only` | **1** | `#94` |
| | `Defer / Needs Owner Decision` | **1** | `#116` |
| **Unpacked `#76` Sub-Items (7)** | `Already Fixed in v1` | **5** | `#76.1`, `#76.4`, `#76.5`, `#76.6`, `#76.7` |
| | `Still Applicable (Actionable)` | **2** | `#76.2` (`P1`), `#76.3` (`P2`) |
| **Unpacked `#50` Sub-Items (30)** | `Already Fixed in v1` | **11** | `50.6`, `50.7`, `50.9`, `50.13`, `50.22`, `50.24`, `50.26`, `50.27`, `50.28`, `50.29`, `50.30` |
| | `Partially Fixed in v1` | **8** | `50.1`, `50.3`, `50.11`, `50.12`, `50.14`, `50.16`, `50.17`, `50.21` |
| | `Still Applicable (Actionable)` | **7** | `50.2`, `50.5` (`P1`), `50.8` (`P1`), `50.10`, `50.15`, `50.23`, `50.25` |
| | `Defer / Needs Owner Decision` | **4** | `50.4`, `50.18`, `50.19`, `50.20` |
| **Outside-Contributor PRs (7)** | `Take (Rebuild Cleanly in v1 + Credit)` | **4** | `#101` (`P1`), `#103` (`P1`), `#109` (`P1`/`P2`), `#117` (`P1`) |
| | `Hold / Needs Owner Decision` | **1** | `#136` *(Gate 5 policy call on JS-backed theme plugins)* |
| | `Close — Already Fixed in v1` | **1** | `#114` |
| | `Close — Obsolete / Superseded by v1` | **1** | `#118` |
| **Dependabot PRs (9)** | `Merge (Safe)` *(after CI gate & pass)* | **1** | `#137` (`actions/setup-node` `7.1.0 -> 7.2.0`) |
| | `Rebase / Re-verify Lockfile Before Merge` | **1** | `#147` *(22 npm bumps; holds `ws@8.23.4` security fix + `libfx@0.0.21` ARM64 Docker blocker)* |
| | `Hold / Major or Breaking Review` | **1** | `#146` (`@astrojs/starlight` `0.42.10 -> 0.43.4`, `scopedStyleStrategy` change) |
| | `Close — Obsolete (v0.2 / /docs/_site deleted)` | **6** | `#145`, `#144`, `#143`, `#142`, `#140`, `#138` |
| **Grand Total Audited** | **28 Issues + 16 PRs** *(+ 37 unpacked sub-items)* | **44** | **Zero omissions** |

---

## 0. Core or plugin (Gate 3)

**Placement:** **Mixed (Core for shared execution/reliability/pricing/door invariants; Bundled or Optional Plugins for everything optional)** — evaluated item-by-item against [`README.md`](../../README.md) §1 and [`decisions.md`](../../decisions.md) §1:

- **Core (`packages/{core,control,runner,harness-libfx,cli,ui}`):** Only work that every run needs, plugins plug into, or Thermite needs to run:
  - Provider transport & accounting fixes (`#101` Responses shim, `#103` OpenCode Go catalog/session, `#41` `api_key` rate-card fallback & custom prices, `#109` Slice A transactional removal + Slice B Gemini `thought_signature` + Slice C optional shared spend ceilings, `#104` per-role route qualification, `#76.3` model filtering).
  - Run lifecycle, judge, and Sans-I/O reducer integrity (`#121` terminal `attempt.judged` guard, `#86` research high-water mark, `#88` case-insensitive research paths, `#23` champion supersession & stale-approval guard, `#50.5` pause-aware working-time clock & budget extension, `#37`/`#50.8` continue from champion + quality reference, `#36` stackable sub-`min_effect` gains, `#20` persisted worker preview + Judge Queue, `#29` broken-build retry/cause, `#30` configurable idea queue cap/eviction, `#117` `AbortSignal.reason` propagation, `#106` structured metric JSON diagnostics, `#107` dev queue-wait timeout + `PolicyGrant` promotion override, `#108` Door `Idempotency-Key` + cleanup receipts + `machines.reconcile`, `#91` teacher delta/budget/attribution).
  - Core runner & device contracts (`#76.2` `idleCheck` mode, `#105` `memoryLimitEnforcement` honesty + cell weights, `#50.10`–`50.12` pre-timing disk readiness/reuse/receipts).
- **Bundled Default-On Control Plugins (`packages/control/src/plugins/*`):**
  - `notebooks` (`#47`): durable `iopub` replay buffer and `execute_request` `msg_id` deduplication stay strictly inside `packages/control/src/plugins/notebooks/` + `packages/runner/src/notebooks/` (`plugin_notebooks` schema; zero Core migrations).
  - `git-sync` (`#39`): public-repo push warning / optional opt-in default stays in `git-sync` + Campaign UI.
  - `thermy` (`#21`): scrubbed `$bug-report` GitHub issue-drafting skill stays strictly inside `packages/control/src/plugins/thermy/skills/`.
- **Optional External Plugins (`plugins/*`):**
  - `plugins/device-rocm` & `plugins/device-vulkan`: adopt additive `idleCheck` (`#76.2`) and `memoryLimitEnforcement` (`#105`) metadata from `@thermite/core/plugin`.
  - `plugins/theme-black-glass` (`#136`): optional theme plugin pending Gate 5 policy decision on browser JS/WebGL2 `uiEntry` themes.
  - External challenge/sandbox/proxy packs (`#116` Yukon / Left to Solve / RSIBox; `#28` proxy quota-API polling; `#50.14`/`#50.18`–`50.20` CUDA-specific kernel timing / arena-poisoning / AST / sampled-verification helpers): strictly optional external plugins or campaign kits, never Core.
- **Smallest `PluginApi` hooks needed across Waves 0–3:**
  - Additive `idleCheck?: "strict" | "advisory" | "off"` and `memoryLimitEnforcement?: "hard" | "mps_pinned" | "advisory" | "none"` on `DevicePlugin` metadata (`packages/core/src/plugin/types.ts`, non-breaking, `plugin-breaks.json: []`).
  - If `#136` is approved with JS-backed themes: additive `registerCleanup(pluginName, disposeFn)` in `packages/ui/src/app/plugin-bridge.ts` invoked by `unregisterPlugin()` so live disable leaks `0` observers/listeners (`plugin-breaks.json: []`).
- **Idle cost when disabled/uninstalled:** `0` processes, `0` timers, `0` tables, `0` UI bytes for every optional plugin (`#116`, `#28` quota poller, `#136`, `device-rocm`, `device-vulkan`, CUDA judge packs). Core fixes in Waves 1–2 add zero background daemons or default research caps (`DROP-08`).

---

## 1. Research & prior art (Gate 2)

- **Thermite today (verified baseline):**
  - Repository HEAD: `main` @ `02a0db52166abddf124bedecc34d27aac411437b` (`thermite@1.0.0-alpha.2`).
  - Multi-arch lockfile baseline: `d9412b3f18d6704dc2a3cc904df38bbd55924ea5` (`package-lock.json` restoring 49 non-`x64` optional native packages across `@biomejs/cli-*`, `@typescript/typescript-*`, `@tailwindcss/oxide-*`, `lightningcss-*`, and `@libfx/libfx-*`).
  - Direct source & contract inspections across `packages/core/src/{api/actions.ts,campaign/yaml.ts,campaign/diff.ts,machine/{types,state,reduce,breakers,ideas,diagnostics,resources}.ts,providers/pricing.ts,plugin/{types,manifest,theme-css}.ts,bus/{streams,principals}.ts}`, `packages/control/src/{runtime.ts,secrets.ts,resources.ts,auth/index.ts,door/{rest,handlers}.ts,engine/{scheduler,judge,stats,advisors,research,diagnostics,bootstrap,dynamic-hidden}.ts,providers/{catalog,store,cache,providers-registry.json}.ts,campaigns/progress.ts,walls/worktree.ts,git/{credentials,preflight}.ts,record/{migrations,effect-router,writer,attempt-artifacts}.ts,plugins/{loader.ts,git-sync/,notebooks/,thermy/}}`, `packages/harness-libfx/src/{harness,anthropic-shim,sse-usage,guards,llm-capture}.ts`, `packages/runner/src/{worker,pgid,git-fetch,devices/{device-cuda,device-metal},wall/container,notebooks/{supervisor.ts,bridge.py}}`, `packages/ui/src/{App,app/{Onboarding,SetupView,RunView,RunSummaryViews,RunConfigSheet,CampaignsView,ProviderPanel,ModelPicker,ProfileView,plugin-bridge,api},portal/{AuthBar,types}}.tsx`, `packages/design-system/src/{parts/frame.tsx,providers/logos.ts}`, `plugins/{device-rocm,device-vulkan,theme-*}/`, `deploy/{Dockerfile,compose.yaml,thermite}`, `.github/{dependabot.yml,workflows/{ci,release}.yml}`, and `node_modules/libfx@0.0.18/custom-provider.js`.
- **Prior art & outside contributions audited:**
  - Audited all 7 outside-contributor PRs strictly as untrusted data and engineering inspiration (never as the contract), verifying every underlying problem independently in v1 `main` and recording GitHub no-reply `Co-authored-by:` trailers (never copying personal commit emails) for `@paulobrien`, `@Mahdi3Bani`, and `@ThePotatoLordsLaboratory`.
  - Audited upstream release notes and lockfile diffs for all 9 open Dependabot PRs (`#137`–`#147`), including verifying upstream commit SHA `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` against `actions/setup-node@v7.2.0` and inspecting `@astrojs/starlight` `0.43.0` (`scopedStyleStrategy`, `ThemeProvider`, `i18next`) and `libfx` `0.0.19`–`0.0.21` breaking changes.
  - Outside works cited in PR `#136` (Jos Stam *Stable Fluids*, Krzysztof Narkowicz ACES curve, Yann Collet xxHash primes) and PR `#103` (OpenCode Go) will be recorded in [`CREDITS.md`](../../../../../CREDITS.md) in the same commit whenever those changes ship.
- **What was *not* tested (honest scope boundary):**
  - Audit was strictly read-only: zero code changes were built/executed, zero live external LLM API calls (`api.openai.com`, `opencode.ai`, `generativelanguage.googleapis.com`) were executed, zero GitHub comments/closures/merges were performed, and **zero CI workflows have run** on any of the 9 Dependabot PRs (all are parked at `ci/approval: WAITING`).
  - PR `#136` (`theme-black-glass`) WebGL2 shader performance was tested by its author only in Chromium software rendering — real GPU benchmarks, Firefox, and Safari remain untested.

---

## 2. Key takeaways

Eleven high-signal discrepancies between assumptions / prior v0.2 closures and actual live `main` (`02a0db52`) drive the prioritization of Waves 0–3:

1. **PR `#101` (OpenAI GPT-6 / Responses API) is NOT fixed on `main` despite `#100` being closed `"fixed in v1"` (`P1`):** `providers-registry.json:67-73` omits `apiShape` on `openai` (defaulting to `"openai_chat"`), and `packages/harness-libfx/src/harness.ts:137-160, 551-558` sends every API-key provider — even one explicitly saved with `apiShape: "openai_responses"` — through `libfx@0.0.18`'s `custom-provider.js`, which hardcodes `/chat/completions`. Direct OpenAI API keys running GPT-6 models with reasoning + tools still hit HTTP 400 (and Thermy's `llm-bridge.ts` `/responses` translator drops encrypted `reasoning` items across tool turns).
2. **PR `#103` (OpenCode Go) is NOT fixed on `main` despite `#102` being closed `"fixed in v1"` (`P1`):** `providers-registry.json` has no `opencode-go` entry (even though `@iammrduncan/magnesium` already bundles `"opencode-go"` at `packages/design-system/src/providers/logos.ts:217`), `catalog.ts:171, 203` probes `${base}/models` instead of `https://opencode.ai/inference/go/v1/models` and ignores `limit.context`, and neither `harness-libfx` nor Thermy sends `x-opencode-session`.
3. **Issue `#41` hides a live `P1` pricing bug for all `api_key` providers:** `packages/core/src/providers/pricing.ts:529-549` (`resolveEffectiveModelCostUsd`) invokes `estimateApiModelCostUsd` **only** for subscription plans (`chatgpt_plan`, `grok_plan`, `claude_subscription`), returning `null` for `api_key` providers whose SSE streams omit `usage.cost` (Anthropic, OpenAI, Google, DeepSeek, etc.). This leaves cost cards blank and silently disables `limits.maxSpendUsd` (`runtime.ts:4736-4749, 6492-6509`).
4. **Issue `#50.5` is a live `P1` regression vs. `REQ-012`:** `limits.maxDurationMs` in `packages/control/src/runtime.ts:4750-4756, 6638-6642` still computes raw wall time `clock.now() - effectiveStartedAt` (counting paused time across Hill-Climb, Goal, and Research runs), terminates runs as `completed` on hit (`reduce.ts:1130`), and has no `runs.add_hours` / budget-extension resume action.
5. **Issue `#23` is a live `P1` champion-lineage integrity gap vs. `REQ-008`:** `attempt.promoted` (`reduce.ts:2513-2566`, `runtime.ts:8303-8340`) never sweeps waiting/held wins for Git ancestry (`merge-base --is-ancestor`) or reverse-apply containment (`git apply --reverse --check`), and `promotions.approve` (`handlers.ts:6036-6070`) checks judge epoch without verifying champion ancestry — risking silently overwriting intermediate champions.
6. **Issue `#86` is a live `P1` oscillation bug in v1's Research progress clock:** Both `evaluateResearchRound` (`breakers.ts:556-562`) and `research.grade_updated` (`reduce.ts:2971-2996`) compare only against the **immediately prior** certainty/grade rather than a high-water mark, so `high → low → high` or `solid → minimal → solid` resets `lastProgressAt` indefinitely when `oscillationRounds` is unset.
7. **Issue `#76.2` (`idleCheck: strict | advisory | off`) is promised in `REQ-024` but absent from `main` (`P1`):** `device-cuda.ts:565-577` unconditionally fails exclusive drain whenever `computeApps > 0` or `util > 15%`, blocking shared desktop GPUs.
8. **Issue `#104` (paired with PR `#109`) lacks BOTH headline features on `main` (`P1`):** `POST /v1/providers/test` only calls `GET /models` (no per-role tool-call + follow-up `providers.qualify_route`), and `limits.maxSpendUsd` is run-scoped and post-hoc (no persistent atomic shared provider spend ceiling with pre-dispatch reservation and fail-closed unknown pricing). Meanwhile `removeProvider` (`store.ts:303-309`) is non-transactional and ignores active runs.
9. **Issue `#121` is 95% fixed in v1, with two crisp reducer hardening gaps (`P1`):** `attempt.judged` (`reduce.ts:2311-2317`) lacks an `S.isTerminalRun(run)` guard for the narrow window between `job.finished(ok)` and verdict dispatch, `runs.pause` relies on in-memory `stopRunLoop` rather than durable reducer `cancel_job`, and no multi-block close + next-run baseline regression test exists.
10. **PR `#136` (`theme-black-glass`) requires a deliberate Gate 5 policy decision:** It is high-craft contributor code, but it is the first `"category": "theme"` plugin to ship browser JS (`uiEntry` + 935-LOC WebGL2 shader), injects non-token `adoptedStyleSheets`, creates an empty `plugin_theme_black_glass` schema, leaks its `MutationObserver` on live disable, and contradicts Setup › Appearance's *"pure CSS tokens with zero JavaScript"* copy (`SetupView.tsx:4230`).
11. **Dependabot PR `#147` bundles an urgent `ws@8.23.4` security fix alongside a silent `linux/arm64` Docker killer:** Bumping `libfx` `0.0.18 -> 0.0.21` while `@iammrduncan/fxbot-sdk@0.18.0` pins `0.0.18` creates the repo's first nested workspace `packages/harness-libfx/node_modules/libfx@0.0.21`. Because `deploy/Dockerfile:83` copies `/app/packages/harness-libfx` from `$BUILDPLATFORM` (`amd64`) `builder` into `runtime`, `linux/arm64` images ship x64 native `libfx` binaries (uncaught by amd64 smoke tests), and both `#147` and `#146` strip 47 `dev`/`devOptional` flags from `@img/sharp-*` / `@typescript/typescript-*`. Ship `ws@8.23.4` standalone first, exclude `libfx` in `.github/dependabot.yml`, and harden `deploy/Dockerfile`.

---

## 3. Contract, UX & implementation — Complete 100% Coverage Ledgers & Execution Proposal

### 3.1 Master Ledger: All 28 Open Issues

| # | Title | Author | Disposition | Priority | Track | Core / Plugin | Linked `REQ-*` |
| ---: | --- | --- | --- | :---: | --- | --- | --- |
| [#121](https://github.com/iammrduncan/thermite/issues/121) | Closing a run leaves in-flight judge job running, blocking next baseline | `@shadowcodex` | `Partially Fixed in v1` | `P1` | `Fix` | Core (`core`, `control`) | `REQ-012`, `REQ-025` |
| [#116](https://github.com/iammrduncan/thermite/issues/116) | Add external party support (`yukon.org`, `lefttosolve.com`, `rsibox`) | `@shadowcodex` | `Defer / Needs Owner Decision` | `P3` | `Feature / Plugin` | Optional Plugin(s) | `REQ-046` |
| [#108](https://github.com/iammrduncan/thermite/issues/108) | Add submission idempotency keys and explicit cleanup completion receipts | `@ThePotatoLordsLaboratory` | `Partially Fixed in v1` | `P2` | `Feature / Plugin` | Core (`core`, `control`, `runner`) | `REQ-018`, `REQ-025`, `REQ-033` |
| [#107](https://github.com/iammrduncan/thermite/issues/107) | Extend kit development tools and live per-run steering | `@ThePotatoLordsLaboratory` | `Partially Fixed in v1` | `P2` | `Feature / Plugin` | Core (`core`, `control`, `ui`) | `REQ-003`, `REQ-012`, `REQ-014`, `REQ-018`, `REQ-019` |
| [#106](https://github.com/iammrduncan/thermite/issues/106) | Preserve bounded failure diagnostics and explain malformed check results | `@ThePotatoLordsLaboratory` | `Partially Fixed in v1` | `P2` | `Change` | Core (`core`, `control`, `runner`) | `REQ-005` |
| [#105](https://github.com/iammrduncan/thermite/issues/105) | Add explicit cell weighting, confirmation thresholds and device-memory limits | `@ThePotatoLordsLaboratory` | `Partially Fixed in v1` | `P2` | `Feature / Plugin` | Core + Device Plugins | `REQ-009`, `REQ-024` |
| [#104](https://github.com/iammrduncan/thermite/issues/104) | Qualify every role's model route and enforce shared provider spending limits | `@ThePotatoLordsLaboratory` | `Partially Fixed in v1` | `P1` | `Feature / Plugin` | Core (`core`, `control`, `harness-libfx`, `ui`) | `REQ-006`, `REQ-015` |
| [#99](https://github.com/iammrduncan/thermite/issues/99) | Restore Settings and Sign out in mobile navigation | `@paulobrien` | `Already Fixed in v1` | `—` | `—` | Core UI / Magnesium | `REQ-040` |
| [#94](https://github.com/iammrduncan/thermite/issues/94) | A release publishes the Vulkan harness image, so a Mac's GPU works | `@shadowcodex` | `Obsolete / v0.2-Only` | `—` | `—` | Core Runner (`device-metal`) + `device-vulkan` | `REQ-024`, `REQ-026`, `DROP-01`, `DROP-10` |
| [#92](https://github.com/iammrduncan/thermite/issues/92) | Goal run page shows old champion's goal check under new champion's number | `@shadowcodex` | `Already Fixed in v1` | `—` | `—` | Core (`control`, `ui`) | `REQ-013`, `REQ-092`–`REQ-095` |
| [#91](https://github.com/iammrduncan/thermite/issues/91) | Teacher rounds cost a third of a long hill climb's tokens | `@shadowcodex` | `Partially Fixed in v1` | `P2` | `Change` | Core (`core`, `control`, `ui`) | `REQ-011` |
| [#88](https://github.com/iammrduncan/thermite/issues/88) | Research report sections differing only by case break macOS/Windows exports | `@shadowcodex` | `Partially Fixed in v1` | `P2` | `Fix` | Core (`core`, `control`) | `REQ-014`, `REQ-036`, `DROP-04` |
| [#86](https://github.com/iammrduncan/thermite/issues/86) | Research run never ends while review panel's decisions swing | `@shadowcodex` | `Partially Fixed in v1` | `P1` | `Fix` | Core (`core`) | `REQ-007`, `REQ-014` |
| [#76](https://github.com/iammrduncan/thermite/issues/76) | Collected Feedback *(7 sub-items: 5 Fixed, 2 Actionable)* | `@shadowcodex` | `Partially Fixed in v1` | `P1` (`.2`) / `P2` (`.3`) | `Change` + `Feature / Plugin` | Core + Device Plugins | `REQ-002`, `REQ-006`, `REQ-017`, `REQ-024`, `REQ-040`, `DROP-09` |
| [#50](https://github.com/iammrduncan/thermite/issues/50) | Field report: 3080 CUDA kernel hill-climb *(30 sub-items)* | `@ThePotatoLordsLaboratory` | `Partially Fixed in v1` | `P1` (`.5`, `.8`) / `P2`–`P3` | Mixed (`Fix`/`Change`/`Feature`) | Core + Docs + Optional Plugins | `REQ-003`, `REQ-004`, `REQ-008`, `REQ-009`, `REQ-012`, `REQ-018`, `REQ-024`, `REQ-025`, `REQ-052`, `REQ-053`, `REQ-111`, `REQ-117`, `REQ-118`, `REQ-120` |
| [#47](https://github.com/iammrduncan/thermite/issues/47) | Notebooks on hub, remote kernels on rigs, embedded UI | `@shadowcodex` | `Partially Fixed in v1` | `P3` | `Feature / Plugin` | Bundled `notebooks` + Runner | `REQ-046`, `REQ-107`–`REQ-110` |
| [#41](https://github.com/iammrduncan/thermite/issues/41) | Model cost half of bill: cache-write price & request-size tiers | `@shadowcodex` | `Partially Fixed in v1` | `P1` | `Fix` + `Feature / Plugin` | Core (`core`, `control`, `harness-libfx`, `ui`) | `REQ-015` |
| [#40](https://github.com/iammrduncan/thermite/issues/40) | Add `fx.sh` as harness option | `@shadowcodex` | `Already Fixed in v1` | `—` | `—` | Core (`harness-libfx`) | `REQ-016` |
| [#39](https://github.com/iammrduncan/thermite/issues/39) | Push results to git on every rig (project branches or results repo) | `@shadowcodex` | `Partially Fixed in v1` | `P3` | `Change` | Bundled `git-sync` + Core UI | `REQ-035`, `REQ-036`, `REQ-037` |
| [#38](https://github.com/iammrduncan/thermite/issues/38) | Lower running hill climb's `min_effect` keeping context | `@shadowcodex` | `Already Fixed in v1` | `—` | `—` | Core (`runs.update_campaign`) | `REQ-012`, `REQ-058`–`REQ-061` |
| [#37](https://github.com/iammrduncan/thermite/issues/37) | New run from champion loses quality reference & drift budget | `@shadowcodex` | `Still Applicable (Actionable)` | `P2` | `Feature / Plugin` | Core (`core`, `control`, `ui`) | `REQ-004` |
| [#36](https://github.com/iammrduncan/thermite/issues/36) | Keep gains below `min_effect` (stackable / bundle) | `@shadowcodex` | `Still Applicable (Actionable)` | `P2` | `Feature / Plugin` | Core (`control`, `ui`) | `REQ-009`, `REQ-012` |
| [#30](https://github.com/iammrduncan/thermite/issues/30) | Experiments need queue cap / replace with better opportunities | `@shadowcodex` | `Partially Fixed in v1` | `P2` | `Change` | Core (`core`, `control`) | `REQ-012`, `REQ-094` |
| [#29](https://github.com/iammrduncan/thermite/issues/29) | Broken attempt never retried; planner can't tell build vs idea | `@shadowcodex` | `Partially Fixed in v1` | `P2` | `Change` | Core (`core`, `control`) | `REQ-007`, `REQ-094`, `REQ-111` |
| [#28](https://github.com/iammrduncan/thermite/issues/28) | Support subscription proxy (CLIProxy-style) vs per-rig login | `@shadowcodex` | `Partially Fixed in v1` | `P3` | `Feature / Plugin` | Core (`harness-libfx`) + Optional Plugin | `REQ-021` |
| [#23](https://github.com/iammrduncan/thermite/issues/23) | Waiting win champion moved past: auto-close or re-screen approval | `@shadowcodex` | `Still Applicable (Actionable)` | `P1` | `Feature / Plugin` | Core (`core`, `control`, `ui`) | `REQ-008` |
| [#21](https://github.com/iammrduncan/thermite/issues/21) | Small app-level assistant agent for campaigns and runs | `@shadowcodex` | `Partially Fixed in v1` | `P3` | `Feature / Plugin` | Bundled `thermy` plugin | `REQ-042`, `REQ-140`–`REQ-153` |
| [#20](https://github.com/iammrduncan/thermite/issues/20) | Split worker and judge queues, showing worker measurements | `@shadowcodex` | `Partially Fixed in v1` | `P2` | `Feature / Plugin` | Core (`core`, `control`, `ui`) | `REQ-012`, `REQ-094`, `REQ-111`–`REQ-115` |

---

### 3.2 Detailed Issue Audits & Drafted Public GitHub Responses

#### Issue `#121` — Closing a run leaves an in-flight judge job running for hours, blocking the next run's baseline and the closed run's end export

- **Metadata:** `@shadowcodex` · `2026-12-02` · Labels: `bug` · [Issue #121](https://github.com/iammrduncan/thermite/issues/121)
- **Disposition:** `Partially Fixed in v1` *(95% solved structurally; 2 narrow reducer edge cases + 1 missing multi-block regression test remain)*
- **Live `main` (`02a0db52`) Evidence:**
  - **Already fixed:** On terminal run close/complete, `packages/core/src/machine/reduce.ts:1253-1260` transitions running jobs to `status: "cancelling"` and emits `cancel_job` → routed via `packages/control/src/record/effect-router.ts:186-188` & `writer.ts:103-104` → `bus.cancelJob` (`control-bus.ts:1507`). Control's `runtime.ts:8084` invokes `stopRunLoop(ev.runId, ev.status)` (`runtime.ts:7765-7780`), aborting `runSignal`, which makes `waitForJobResult` (`runtime.ts:3372-3377`) send `rawBus.cancelJob` and reject immediately. Runners abort `active.get(m.jobId)?.ac` (`packages/runner/src/worker.ts:2096`), running `-pgid` `SIGTERM → SIGKILL` (`pgid.ts:260-289`) and container stop (`wall/container.ts:1625-1635`). `measureInterleaved` (`scheduler.ts:5873-5907, 5916-5982`) aborts remaining blocks and dispatches `job.finished { outcome: "cancelled" }` → `abortSubmittedAttempt` (`reduce.ts:40-60`). Stalled runners are reaped after `DEFAULT_CANCEL_GRACE_MS = 30_000` (`reduce.ts:402-463`, `types.ts:179`). Late `attempt.promoted` (`reduce.ts:2524`) and `pushAdvisor` (`breakers.ts:69`) no-op; v0.2 `rig` locks (`DROP-01`) and `endsToExport()` (`DROP-04`) are gone.
  - **Remaining gaps:**
    1. `attempt.judged` (`packages/core/src/machine/reduce.ts:2311-2317`) guards `S.isTerminalAttemptStatus(target.status)` but **not** `S.isTerminalRun(run)`, allowing a late verdict if `runs.close` commits in the narrow window after `job.finished(ok)` and before `judgeAndPromote` dispatches `attempt.judged`.
    2. `reduce.ts:1253` only emits `cancel_job` on `isTerminalRunStatus` (`closed`/`completed`), not `paused`, so pause cancellation relies solely on in-memory `stopRunLoop` rather than durable reducer state.
    3. No test closes a run mid-multi-block `measureInterleaved` while starting a second run on the same single-device machine to confirm remaining blocks skip and the second run's baseline starts promptly.
- **Core v1 Tenet Check & Action Plan (`P1` · `Fix` · `S` · Core):** Preserves Tenet #4 (Sans-I/O reducer) and Tenet #5 (Judge/State integrity). Guard `if (S.isTerminalRun(run) && !e.rejudgeOf) return noop(s);` in `packages/core/src/machine/reduce.ts`, align pause `cancel_job` durability with `#50.1`, and add unit/integration tests in `packages/core/tests/machine.test.ts` and `packages/control/tests/runtime.test.ts`.
- **Drafted Public GitHub Reply:**
  > Thanks for the detailed report and root-cause breakdown.
  >
  > In Thermite v1 (`main`, `v1.0.0-alpha.2`), closing a run cancels in-flight jobs end-to-end: the core state machine transitions running jobs to `cancelling` and emits `cancel_job` effects over NATS (`packages/core/src/machine/reduce.ts`), Control's run scope aborts active job waiters on both `close` and `pause` (`packages/control/src/runtime.ts`), and the runner terminates the job's `-pgid` process group / container immediately (`packages/runner/src/worker.ts`). If a runner fails to report back within the 30s cancel grace period, Control releases the device slot automatically so the next run can schedule right away, and late promotions are blocked.
  >
  > One small hardening follow-up remains before closing this out: we should also reject late `attempt.judged` events on already-closed runs in the reducer (for the narrow window after the final block completes and before verdict dispatch) and add a dedicated multi-block close + next-run baseline regression test. Keeping this open to track that fix.

---

#### Issue `#116` — Add external party support

- **Metadata:** `@shadowcodex` · `2026-11-24` (updated `2026-12-01`) · [Issue #116](https://github.com/iammrduncan/thermite/issues/116)
- **Unpacked links:** (1) `yukon.org` (Eigen Labs multiplayer AI optimization challenge platform), (2) `lefttosolve.com` (crowdsourced Lean 4 math proof desk), (3) `github.com/hao-ai-lab/rsibox` (warm-GPU hot-reload sandbox).
- **Disposition:** `Defer / Needs Owner Decision`
- **Live `main` (`02a0db52`) Evidence:** Only a triage row in [`requirements.md`](../../requirements.md) (`REQ-046`). Zero integration code in `packages/` or `plugins/`. Existing plugin seams (`packages/core/src/plugin/types.ts`: `CampaignPlugin`, `WallPlugin`, `ComputePlugin`, `HarnessPlugin`, `PluginApi.registerActions`) support all three entirely outside Core.
- **Core v1 Tenet Check & Action Plan (`P3` · `Feature / Plugin` · `L` per integration · Optional External Plugins):** Strictly optional `plugins/*` (Tenet #3). For RSIBox specifically, Tenet #5 ("Agents Never Judge" & honest `selfTest()`) requires keeping warm shared GPU state strictly in worker preview execution while keeping Judge verification cold/clean-room. Split into individual Phase docs only if the owner prioritizes one.
- **Drafted Public GitHub Reply:**
  > Thanks for collecting these three references (`yukon.org`, `lefttosolve.com`, and `hao-ai-lab/rsibox`).
  >
  > In Thermite v1, all three fit cleanly as optional external plugins rather than Core features (keeping Core lean with zero overhead when unused):
  > - **Yukon** (`yukon.org`) & **Left to Solve** (`lefttosolve.com`): external challenge/problem-desk connector plugins that import verifiable tasks (benchmarks or Lean 4 goals) into a Thermite campaign and deliver verified champions back.
  > - **RSIBox** (`hao-ai-lab/rsibox`): an optional fast hot-reload GPU execution backend for worker previews (keeping Judge verification strictly clean-room so warm GPU state can't contaminate official verdicts).
  >
  > Before scoping a phase doc or plugin design, which of these (if any) would you like to prioritize first, and what workflow do you envision (e.g., pulling a challenge into `thermite.yaml`, auto-submitting PRs, or hot-reload worker trials)?

---

#### Issue `#108` — Add submission idempotency keys and explicit cleanup completion receipts

- **Metadata:** `@ThePotatoLordsLaboratory` · `2026-11-16` · [Issue #108](https://github.com/iammrduncan/thermite/issues/108)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Already in v1:** Runner job dedup (`packages/runner/src/worker.ts:811-815, 1932-1955`, `dedup.json` + JetStream `Msg-Id`), internal harness/artifact idempotency keys (`migrations.ts:83`, `runtime.ts:2919-2920`), `-pgid` `SIGTERM → SIGKILL` teardown (`packages/runner/src/pgid.ts:21-32, 244-295`, default `killGraceMs = 250`), container `graceMs = 3_000` (`wall/container.ts:1625-1635`), reducer `DEFAULT_CANCEL_GRACE_MS = 30_000` (`reduce.ts:402-463`), and automatic orphan-job cancellation on boot (`runtime.ts:3239-3293`).
  - **Still missing:**
    1. Caller-supplied `Idempotency-Key` at the REST/MCP Door (`REQ-033`): zero matches in `packages/control/src/door/` or `packages/core/src/api/` (no payload-hash `409` conflict check or caller-principal scoping).
    2. Separate configurable outer cleanup reserve budget (distinct from productive `timeoutMs`) and structured `cleanupReceipt` on `RunnerJobResult` (`worker.ts:1837-1912`).
    3. Operator-invocable `machines.reconcile` action in `CORE_ACTIONS` (`packages/core/src/api/actions.ts:4872-4938`).
    4. Docs covering platform descendant-reaping guarantees, externally installed agent executable example, and backend-specific GPU fault recovery.
- **Core v1 Tenet Check & Action Plan (`P2` · `Feature / Plugin` · `L` · Core):** Requires dedicated Gate 1–5 phase doc (additive `thermite_idempotency_keys` PG table, Door REST/MCP/CLI middleware honoring Tenet #1 + principal isolation per Tenet #5, `machines.reconcile` in `CORE_ACTIONS`, `cleanupReserveMs` + `cleanupReceipt` in `packages/runner/src/{pgid,worker,wall/container}.ts`, and docs updates to [`security-and-isolation.md`](../../../../explanation/security-and-isolation.md) and [`troubleshoot.md`](../../../../how-to/troubleshoot.md)).
- **Drafted Public GitHub Reply:**
  > Thanks for the thorough, well-scoped proposal!
  >
  > In Thermite v1 (`main`, `v1.0.0-alpha.2`), a few underlying pieces are in place — runner job deduplication (`dedup.json` + JetStream `Msg-Id`), `-pgid` `SIGTERM → SIGKILL` teardown (`packages/runner/src/pgid.ts`), 30s cancel-grace expiry in the reducer, and automatic orphan job cancellation on Control restart — **however, the main operator-facing capabilities you requested are still open in v1:**
  > 1. Caller-supplied `Idempotency-Key` support at the REST/MCP Door (with caller-scoped isolation and payload-mismatch conflict rejection) — tracked under `REQ-033`.
  > 2. Explicit outer cleanup reserve budgets distinct from productive deadlines, plus structured cleanup completion receipts on job results.
  > 3. An operator-invocable `machines.reconcile` action (exposed across REST, MCP, CLI, and UI) returning itemized receipts for ended vs. unresolved resources.
  > 4. Documentation of exact platform reaping guarantees and backend-specific GPU fault recovery.
  >
  > Keeping this issue open in v1 triage (and we may split Door idempotency vs. runner cleanup receipts/reconcile into separate implementation phases when scheduled).

---

#### Issue `#107` — Extend kit development tools and live per-run steering

- **Metadata:** `@ThePotatoLordsLaboratory` · `2026-11-16` · [Issue #107](https://github.com/iammrduncan/thermite/issues/107)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Already fixed:** Per-lane model overrides (`models.lanes.<laneId>` in `yaml.ts:678, 1129`, `actions.ts:236, 247`, `scheduler.ts:2968-2974`, `ModelPicker.tsx`); walled offline worker preview/probe tools `run_experiment` and `run_probe` (`scheduler.ts:3623, 4068-4113`, `--network=none`, public mounts only, zero hidden Judge access); long run briefings (`briefingText` up to `16,000` chars + up to 50 KB `briefingItemIds` at `actions.ts:2425-2434`, `objective` up to `16,000` chars at `actions.ts:2610-2614`).
  - **Still missing:**
    1. Configurable dev queue-wait timeout (`maxWaitMs`) distinct from exec timeout — `scheduler.ts:2708` hardcodes `Math.max(timeoutMs, 60_000)`.
    2. Live per-run promotion policy override (`auto` vs. `manual` approval) — absent from `RunConfig` and `runs.update_config` (`actions.ts:2521-2556`, `handlers.ts:4414-4450`).
    3. Explicit `thermite.yaml` manifest section for custom kit dev/bench commands and public build inputs (`yaml.ts:633-687`).
    4. Live persistent directives in `runs.directives_mutate` (`actions.ts:4168-4173`) are capped at `2,000` chars with no KB attachment ref, and persistent vs. one-shot steering docs can be clearer.
- **Core v1 Tenet Check & Action Plan (`P2` · `Feature / Plugin` · `M` · Core):** Gate promotion override strictly through `PolicyGrant` (`runs:write`/`promotions:approve`), never hardcoded owner-only (Tenet #5 / `DROP-02`). Update `packages/core/src/{campaign/yaml.ts,machine/types.ts,api/actions.ts}`, `packages/control/src/{door/handlers.ts,engine/scheduler.ts}`, `packages/ui/src/app/RunConfigSheet.tsx`, and [`steer-and-edit-a-run.md`](../../../../how-to/steer-and-edit-a-run.md).
- **Drafted Public GitHub Reply:**
  > Thanks for the clear breakdown!
  >
  > Here's where each part stands on Thermite v1 (`main`, `v1.0.0-alpha.2`):
  > - **Per-lane model overrides:** Shipped (`models.lanes.<laneId>` in `thermite.yaml`, `runs.update_config`, and the UI model picker, with full per-attempt model provenance).
  > - **Walled worker dev execution:** Shipped via offline `run_experiment` (preview) and `run_probe` (`--network=none`, public mounts only, zero access to hidden Judge files, never counted as the official score).
  > - **Longer run briefings:** `runs.start` supports `briefingText` up to 16,000 chars plus up to 50 attached Knowledge Base items (`briefingItemIds`), and `objective` supports 16,000 chars.
  >
  > **Still open / actionable for v1:**
  > - Configurable dev queue-wait timeout distinct from execution timeout (`scheduler.ts` currently derives `slotWaitDeadline` from `timeoutMs`).
  > - Live per-run promotion policy override (`auto` vs. manual approval) via `runs.update_config` (governed by `PolicyGrant` rather than hardcoded owner-only walls).
  > - Optional explicit manifest section for curated dev/bench commands and raising/attaching KB refs on live steering directives (currently capped at 2,000 chars in `runs.directives_mutate`), plus clearer docs comparing persistent briefings/directives vs. one-shot steering.
  >
  > Keeping this open to track the remaining steering and dev-tool gaps.

---

#### Issue `#106` — Preserve bounded failure diagnostics and explain malformed check results

- **Metadata:** `@ThePotatoLordsLaboratory` · `2026-11-16` · [Issue #106](https://github.com/iammrduncan/thermite/issues/106)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Already fixed:** Bounded, secret-/path-/ANSI-redacted `stepResults` (`<= 4 KiB`/step, `<= 16 KiB`/job) persist on `job.finished` before `rm(jobDir)` (`packages/runner/src/worker.ts:680-805, 1733-1759, 1818-1848, 1928`, `packages/control/src/engine/diagnostics.ts:44-119`), preserving hidden-case redaction (`scheduler.ts:2931-2932`) and `015_attempt_artifacts` role visibility (`worker.ts:1650-1662`). `packages/runner/src/git-fetch.ts:97-102` and `packages/control/src/plugins/git-sync/pull.ts:129-190` surface accurate Git ref vs. commit SHA errors without inventing branch requirements.
  - **Still missing:** `parseLastLineMetrics(stdout)` (`packages/runner/src/worker.ts:434-440`) silently returns `undefined` on empty output, `{}`, malformed JSON, or wrong field types (e.g., `{"time_s": "1.2"}` or `{"pass": "true"}`), producing generic missing-metric failures instead of classifying the exact parse defect.
- **Core v1 Tenet Check & Action Plan (`P2` · `Change` citing `REQ-005` · `S` · Core):** Pure Sans-I/O `parseLastLineMetricsDetailed()` in `packages/core/src/machine/diagnostics.ts` (Tenet #4), wired into `packages/runner/src/worker.ts` and `packages/control/src/engine/scheduler.ts` with tests covering `{}`, wrong field types, malformed JSON, nonzero exit, and retention after cleanup.
- **Drafted Public GitHub Reply:**
  > Thanks for the concrete acceptance criteria!
  >
  > Most of this is already in place on Thermite v1 (`main`, `v1.0.0-alpha.2`):
  > - **Bounded, redacted diagnostics after cleanup:** Runners capture and scrub per-step stdout/stderr excerpts (`<= 4 KiB`/step, `<= 16 KiB`/job) into `job.finished` (`stepResults`) before deleting temp job directories (`packages/runner/src/worker.ts`, `packages/control/src/engine/diagnostics.ts`), while preserving the hidden-case privacy boundary.
  > - **Accurate Git ref vs. commit errors:** `packages/runner/src/git-fetch.ts` validates SHA equality only when a 40-char commit SHA is requested and surfaces the exact expected ref/commit without inventing branch requirements.
  >
  > **One real gap remains in v1:** while v1 `check` commands use exit codes rather than v0.2's `{"pass": true}` JSON schema, benchmark/metric commands parse trailing JSON via `parseLastLineMetrics` (`packages/runner/src/worker.ts`) and currently return `undefined` silently on `{}`, malformed JSON, or wrong field types (e.g., string instead of number). Adding structured parse diagnostics that clearly distinguish empty output, malformed JSON, wrong value types, and missing metric keys (with tests covering your exact cases) is a small, clean `Change` to `REQ-005`. Keeping this open for that follow-up.

---

#### Issue `#105` — Add explicit cell weighting, confirmation thresholds and per-run device-memory limits

- **Metadata:** `@ThePotatoLordsLaboratory` · `2026-11-16` · [Issue #105](https://github.com/iammrduncan/thermite/issues/105)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Confirmation thresholds:** v1 replaced v0.2's two-stage `screen` + `decideConfirm` split with a single sequential interleaved A/B + B/A test (`packages/control/src/engine/stats.ts:150-201`, `judge.ts:391-422`) applying `score.minEffect` across interim/final looks plus binary held-out pass/fail (`judge.ts:230-238`). No separate `confirmMinEffect` option or explicit explanation in [`judging-and-statistics.md`](../../../../explanation/judging-and-statistics.md).
  - **Per-cell weights:** Missing. `CaseS` (`packages/core/src/campaign/yaml.ts:515`) declares only `{ hidden?: boolean }`; `judge.ts` and `stats.ts` have zero weighted multi-cell aggregation or weight receipts.
  - **Device-memory limit honesty gap:** `resources.gpuMemoryMb` (`yaml.ts:525, 532`) drives scheduler VRAM admission (`resources.ts:161-172, 322-337`, `state.ts:1309-1352`) and sets `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT` **only** in CUDA Tier 3 (`mps_soft`, `device-cuda.ts:439-470`). On exclusive CUDA (`device-cuda.ts:418-436`), `memoryLimitMb` is silently ignored; on time-sliced CUDA (`device-cuda.ts:498-507`) and `device-metal.ts:111-120` it injects only an advisory env var; `plugins/device-rocm` and `plugins/device-vulkan` ignore it; `DevicePlugin` (`packages/core/src/plugin/types.ts`) does not declare enforcement capability or refuse unsupported strict caps.
- **Core v1 Tenet Check & Action Plan (`P2` · `Feature / Plugin` · `M` · Core + Device Plugins):** Honors Tenet #5 ("Honest Walls" / `REQ-024`) by adding `memoryLimitEnforcement: "hard" | "mps_pinned" | "advisory" | "none"` to `DevicePlugin` metadata with explicit refusal when an enforced cap cannot be honored, plus `cases.<id>.weight` weighted aggregation/receipts and confirmation-threshold documentation/option.
- **Drafted Public GitHub Reply:**
  > Thanks for separating these out so cleanly!
  >
  > Here's the current state in Thermite v1 (`main`, `v1.0.0-alpha.2`):
  > - **Confirmation thresholds:** v1 replaced v0.2's two-stage `screen` + `decideConfirm` split with a single sequential interleaved A/B + B/A judge (`packages/control/src/engine/stats.ts`, `judge.ts`) where `score.minEffect` applies across sequential looks, alongside a held-out pass/fail check. We should document this explicitly and evaluate whether an optional held-out confirmation minimum-effect threshold is still useful.
  > - **Per-cell weights in aggregate decisions & receipts:** Not yet implemented (`cases` currently only supports `hidden: boolean`).
  > - **Per-run device-memory limits & honest enforcement reporting:** Partially present — `resources.gpuMemoryMb` is used for scheduler VRAM admission and sets `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT` under NVIDIA MPS fractional sharing (`packages/runner/src/devices/device-cuda.ts`), **but** on exclusive CUDA, time-sliced CUDA, Metal, ROCm, and Vulkan it is currently ignored or exported only as an advisory env var without declaring enforcement capability or refusing unsupported caps.
  >
  > All three gaps are valid and actionable in v1 (especially honest memory-limit enforcement reporting/refusal to match `REQ-024`). Keeping this issue open to track them.

---

#### Issue `#104` — Qualify every role's model route and enforce shared provider spending limits

- **Metadata:** `@ThePotatoLordsLaboratory` · `2026-11-16` · [Issue #104](https://github.com/iammrduncan/thermite/issues/104) *(pairs directly with PR `#109`)*
- **Disposition:** `Partially Fixed in v1` *(BOTH headline requests remain unimplemented in `main`!)*
- **Live `main` (`02a0db52`) Evidence:**
  - **Already in v1:** Token/reasoning/cache-write/tiered pricing primitives (`packages/core/src/providers/pricing.ts`, `packages/harness-libfx/src/{sse-usage,harness}.ts`), secret redaction in warnings (`providers/cache.ts:97-115`, `diagnostics.ts:90-102`), and post-hoc per-run `limits.maxSpendUsd` (`runtime.ts:4736-4749, 6489-6510`).
  - **Still missing (critical gaps vs. `REQ-006` & `REQ-015`):**
    1. **Per-role live route qualification (`providers.qualify_route`):** `POST /v1/providers/test` (`packages/control/src/door/rest.ts:495-560, 1594-1630`) only invokes `probeModels` (`GET /models`, `catalog.ts:274, 335`). No action exercises a real tool call + tool result + follow-up per role (`worker`, `teacher`, `auditor`, `reviewer`, `combiner`) or invalidates qualification on route/adapter changes.
    2. **Atomic shared provider spending ceilings:** Zero provider/workspace spend-ceiling tables or reservations exist in `providers/store.ts` or `record/migrations.ts`. Per-run `maxSpendUsd` checks post-hoc (overshoots under concurrency), warns instead of failing closed on unknown pricing, does not share across runs/roles or survive key deletion/recreation, and does not structurally block fallback to another paid provider.
    3. **Structured redacted route identity** (`{ providerLabel, sanitizedEndpoint, adapter }`) is not attached to provider error diagnostics.
- **Core v1 Tenet Check & Action Plan (`P1` · `Feature / Plugin` · `L` · Core):** Requires dedicated Gate 1–5 phase doc (coordinate with PR `#109` Slice C + `#41`). Must satisfy Tenet #1 (`providers.qualify_route` and spend-ceiling CRUD in `CORE_ACTIONS`), Tenet #5 (fail-closed unknown pricing when a ceiling is opted in; zero silent paid fallback), and Tenet #7 / `DROP-08` (ceilings strictly optional / opt-in, never mandatory defaults).
- **Drafted Public GitHub Reply:**
  > Thanks for the detailed specification!
  >
  > In Thermite v1 (`main`, `v1.0.0-alpha.2`), we have token/reasoning/cache-write/tiered pricing accounting (`packages/core/src/providers/pricing.ts`, `@thermite/harness-libfx`), secret redaction in provider warnings, and an opt-in per-run `limits.max_spend_usd` check — **however, both core requirements here are still open in v1:**
  > 1. **Per-role live route qualification (`REQ-006`):** `POST /v1/providers/test` currently only probes model listing (`GET /models`); we do not yet have a per-role route qualification action that exercises a real tool call + tool result + follow-up and invalidates on route/adapter changes.
  > 2. **Atomic shared provider spending ceilings (`REQ-015`):** Current `max_spend_usd` is per-run and checked post-hoc (it does not reserve atomically before concurrent dispatch across roles/runs, treat unknown prices conservatively, or persist across provider deletion/recreation).
  >
  > Keeping this open as a `P1` v1 item — both pieces directly fulfill `REQ-006` and `REQ-015`.

---

#### Issue `#99` — Restore Settings and Sign out in mobile navigation

- **Metadata:** `@paulobrien` · `2026-11-14` · [Issue #99](https://github.com/iammrduncan/thermite/issues/99)
- **Disposition:** `Already Fixed in v1` *(close in Wave 0; optional non-blocking polish note on `44px` mobile touch targets)*
- **Live `main` (`02a0db52`) Evidence:** v0.2's `src/control/ui/style/layout.ts` was replaced by `@iammrduncan/magnesium`'s `Frame` (`packages/design-system/src/parts/frame.tsx:217-253`). Below `768px`, `PhoneBar` opens a slide-out navigation drawer containing the complete sidebar footer (`packages/ui/src/App.tsx:1190-1208`): **Setup** (`#/setup`), **Docs & API** (`/docs`), **Profile** (`#/profile`), and **Sign out** (`frame.tsx:621-629`, auto-closing on navigation at `frame.tsx:205-214`; full text-labeled **Sign out** also in `ProfileView.tsx:548-549`). *(Optional polish: mobile `size-8`/`h-8.5` buttons are `32–34px` vs. `44px` ideal touch targets.)*
- **Drafted Public GitHub Closing Comment:**
  > Thanks for catching this and putting together the mockup, paulobrien!
  >
  > In Thermite v1 (`main`, `v1.0.0-alpha.2`), the v0.2 dashboard layout (`src/control/ui/style/layout.ts`) was replaced with a new React + Magnesium app shell (`packages/design-system/src/parts/frame.tsx`, `packages/ui/src/App.tsx`). On viewports below `768px` (including `320px`, `390px`, and `760px`), the navigation collapses into a slide-out mobile drawer under the top bar that keeps the full sidebar footer — **Setup** (`#/setup`), **Docs & API**, **Profile** (`#/profile`), and **Sign out** — accessible without hiding them.
  >
  > *(We've also noted your suggestion around generous `>= 44px` mobile touch targets and dedicated mobile nav browser coverage as a nice polish item for `@iammrduncan/magnesium`.)* Closing this as resolved in v1 — please reopen or file a new issue if you hit any mobile navigation friction on v1!

---

#### Issue `#94` — A release publishes the Vulkan harness image, so a Mac's GPU works from a release

- **Metadata:** `@shadowcodex` · `2026-11-13` · Labels: `enhancement` · [Issue #94](https://github.com/iammrduncan/thermite/issues/94)
- **Disposition:** `Obsolete / v0.2-Only` *(close in Wave 0 — superseded by `DROP-01`, `DROP-10`, `REQ-024`, `REQ-026`)*
- **Live `main` (`02a0db52`) Evidence:** Apple Silicon runs natively via built-in `packages/runner/src/devices/device-metal.ts:41-120` (Metal + MLX) + `deploy/launchd/com.usethermite.runner.plist` (`thermite join`). Vulkan GPUs run via `plugins/device-vulkan/src/index.ts` (`--device-plugin device-vulkan`, filtering out `llvmpipe`). `.github/workflows/release.yml:3-9, 177-179` publishes a single unified multi-arch (`linux/amd64`, `linux/arm64`) image (`ghcr.io/iammrduncan/thermite`); per-backend `rig` harness containers are deleted.
- **Drafted Public GitHub Closing Comment:**
  > Closing as superseded by Thermite v1's runner architecture (`main`, `v1.0.0-alpha.2`):
  > - **Apple Silicon Macs** now run natively without a Linux VM or Vulkan bridge via built-in `device-metal` (Metal + MLX) and `launchd` (`packages/runner/src/devices/device-metal.ts`, `thermite join`).
  > - **Vulkan GPUs** (Linux Mesa/vendor ICDs and macOS MoltenVK) are supported via the optional runner plugin `plugins/device-vulkan` (`--device-plugin device-vulkan`) with automatic CPU/software-adapter rejection.
  > - Releases now publish a single unified multi-arch (`linux/amd64`, `linux/arm64`) image (`ghcr.io/iammrduncan/thermite`) rather than separate per-backend `rig` harness images (and individual campaigns can specify any `runtime.image` they need in `thermite.yaml`).

---

#### Issue `#92` — A goal run's page shows the old champion's goal check under the new champion's number while the new champion is checked

- **Metadata:** `@shadowcodex` · `2026-11-13` · Labels: `bug` · [Issue #92](https://github.com/iammrduncan/thermite/issues/92)
- **Disposition:** `Already Fixed in v1` *(close in Wave 0)*
- **Live `main` (`02a0db52`) Evidence:** `packages/control/src/engine/scheduler.ts:6985-7100` runs a mandatory uncached clean-room confirmation sweep (`executionRole: "clean_room"`, `cacheMounts: []`) across all public + hidden goals *before* promoting `championAttemptId`, while intermediate progress lives honestly on the Goal Frontier (`frontierAttemptId`/`frontierMetMask`, `reduce.ts:2526`). `buildGoalProgress` (`packages/control/src/campaigns/progress.ts:196-587, 759-782`) and `GoalSummaryMain` (`packages/ui/src/app/RunSummaryViews.tsx:24-38, 950-1198`) display exact per-goal states (`Building`, `Checking`, `Measuring`, `Review` / `pending_validation`, `Carried forward`) and bind each row's `#seq` strictly to `g.lastAttemptId`.
- **Drafted Public GitHub Closing Comment:**
  > This is fixed in Thermite v1 (`main`, `v1.0.0-alpha.2`, `REQ-013` / `REQ-092`–`REQ-095`):
  > - Goal runs now track intermediate progress on a **Goal Frontier** and run a mandatory uncached **clean-room confirmation sweep** across all public + hidden goals *before* promoting a final champion (`packages/control/src/engine/scheduler.ts`), eliminating the window where a newly promoted champion number sat over an older champion's validation report.
  > - Both the API (`buildGoalProgress` in `packages/control/src/campaigns/progress.ts`) and the UI (`GoalSummaryMain` in `packages/ui/src/app/RunSummaryViews.tsx`) display live per-goal states (`Building`, `Checking`, `Measuring`, `Review` / `pending_validation`, `Carried forward`) and tag each goal row with the exact `#attempt` that produced its result.
  >
  > Closing as fixed in v1!

---

#### Issue `#91` — Teacher rounds cost a third of a long hill climb's tokens: each round reads the whole run every hour, even when nothing changed

- **Metadata:** `@shadowcodex` · `2026-11-13` (updated `2026-11-14`) · Labels: `enhancement` · [Issue #91](https://github.com/iammrduncan/thermite/issues/91)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Already fixed:** Idle gating (`packages/core/src/machine/reduce.ts:505-520` requires `hasRunnableWorkerLane` AND `hasNewActivity` since `teacherLastCompletedAt` or pending `researchRequests`); compact bounded context (`packages/control/src/engine/advisors.ts:814-1093` slices `.slice(-10)` attempts + on-demand read tools instead of resending 132k full transcripts); live Teacher model, count, combiner, and `teacherIntervalMs` controls (`RunConfigSheet.tsx:3225-3280`, `ModelPicker.tsx:649-1035`).
  - **Still missing:** (1) Opt-in per-round / per-teacher token budget (`advisors.ts:1313` passes only `config.limits`), (2) true delta window strictly newer than `teacherLastCompletedAt` instead of fixed `.slice(-10)`, (3) per-round Teacher cost & impact attribution on the Run page (`RunView.tsx:977, 5470` only renders total `run.usage` and per-attempt `a.usage`).
- **Core v1 Tenet Check & Action Plan (`P2` · `Change` citing `REQ-011` · `M` · Core):** Respects Tenet #7 (opt-in budget only, zero hidden default cap) and Tenet #1 (`CORE_ACTIONS` parity). Update `packages/core/src/{machine/types.ts,campaign/yaml.ts,api/actions.ts}`, `packages/control/src/engine/advisors.ts`, and `packages/ui/src/app/{RunView,RunConfigSheet}.tsx`.
- **Drafted Public GitHub Reply:**
  > Several of the biggest token drains here are already fixed in Thermite v1 (`main`, `v1.0.0-alpha.2`):
  > - **No idle hourly burn:** Periodic Teacher triggers now require new worker activity or pending research requests since `teacherLastCompletedAt` (`packages/core/src/machine/reduce.ts`), alongside event-driven triggers on regressions and oscillation.
  > - **Compact bounded prompts:** Teacher context now sends a concise run summary + the latest 10 attempts with on-demand read-only inspection tools (`packages/control/src/engine/advisors.ts`) rather than dumping the entire run history into every prompt.
  > - **Live teacher tuning:** You can switch to a smaller model, drop to 1 teacher / disable the combiner, or change/disable `teacherIntervalMs` directly from the Run Config sheet on a live run.
  >
  > **Still remaining for v1 (`REQ-011` follow-up):**
  > - An explicit optional per-round / per-teacher token budget (with a clear stop reason when reached).
  > - Watermarking context strictly to what changed since `teacherLastCompletedAt`.
  > - Showing per-round Teacher token/USD cost on the Run view beside the directives/ideas produced (currently only total run usage and raw Explorer LLM requests are shown).
  >
  > Keeping this open to track those remaining Teacher cost-control & attribution improvements.

---

#### Issue `#88` — Research report sections whose names differ only by case become files that macOS and Windows cannot keep apart, so exports fail their manifest there

- **Metadata:** `@shadowcodex` · `2026-11-13` · Labels: `bug` · [Issue #88](https://github.com/iammrduncan/thermite/issues/88)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Already fixed:** `slugifyResearchSegment` (`packages/control/src/engine/research.ts:87-94`) lowercases every path segment to `[a-z0-9-]+`, and `buildResearchGitTree` (`research.ts:357-507`) emits exclusively lowercase Git trees (`DROP-04` retired v0.2's tarball manifest).
  - **Remaining bug:** `normalizeManifestResearchQuestions` (`packages/core/src/campaign/yaml.ts:1284-1317`) deduplicates IDs with a **case-sensitive** `Set<string>()`, so `{ id: "Question-2" }` and `{ id: "question-2" }` both pass through and collide in `buildResearchGitTree` (`research.ts:386-421, 429, 446, 454-455`), **silently overwriting** the first entry. Zero unit tests cover `buildResearchGitTree` / `slugifyResearchSegment`.
- **Core v1 Tenet Check & Action Plan (`P2` · `Fix` · `S` · Core):** Pure Sans-I/O dedup in `packages/core/src/campaign/yaml.ts` (Tenet #4) + `putUniquePath` disambiguation (`-2`, `-3`) and whole-tree case-insensitive collision assertion in `packages/control/src/engine/research.ts` + `"Question 2"`/`"question 2"` tests.
- **Drafted Public GitHub Reply:**
  > Good news and one small catch on Thermite v1 (`main`, `v1.0.0-alpha.2`):
  > - **Mixed-case path collisions are gone:** `slugifyResearchSegment` in `packages/control/src/engine/research.ts` lowercases all generated report/notes/source paths (`paper/questions/<id>-<slug>.md`, `notes/rounds/<id>.md`), so v1 will never emit two separate files like `Question-2.md` and `question-2.md` that break macOS/Windows checkouts.
  > - **Small follow-up bug still present:** `normalizeManifestResearchQuestions` (`packages/core/src/campaign/yaml.ts`) deduplicates structured question IDs case-sensitively, and `buildResearchGitTree` assigns directly into `files[path]`, which means two inputs differing only by case (`"Question 2"` and `"question 2"`) currently **silently overwrite** each other instead of merging or disambiguating cleanly, and we're missing a case-collision tree guard + unit test.
  >
  > Keeping this open for a small `Fix` adding case-insensitive disambiguation/validation and a `"Question 2"` / `"question 2"` regression test.

---

#### Issue `#86` — A research run never ends while its review panel's decisions swing: the progress rule counts a decision back to an earlier rank as an improvement

- **Metadata:** `@shadowcodex` · `2026-11-13` · Labels: `bug` · [Issue #86](https://github.com/iammrduncan/thermite/issues/86)
- **Disposition:** `Partially Fixed in v1` *(**LIVE `P1` BUG CONFIRMED ON `main`!**)*
- **Live `main` (`02a0db52`) Evidence:**
  - `detectResearchOscillation` (`packages/core/src/machine/breakers.ts:299-326`) and `canWrapUpResearch` (`breakers.ts:408-500`) exist, **but** both progress-clock resets still compare only against the immediately previous value:
    1. `breakers.ts:556-562` checks `CERTAINTY_RANK[certainty] > CERTAINTY_RANK[prevLast.certainty]`. When `oscillationRounds` is unset (the default, `stalled === false` at line 531), `high → low → high` resets `researchProgressClock.lastProgressAt = ctx.now` on every swing back up.
    2. `packages/core/src/machine/reduce.ts:2971-2996` (`research.grade_updated`) checks `ANSWER_GRADE_RANK[e.grade] > ANSWER_GRADE_RANK[q.grade ?? "unanswered"]` (no `bestGrade` high-water mark), so `solid → minimal → solid` resets `lastProgressAt` indefinitely (and `!found` also unconditionally resets `lastProgressAt`).
- **Core v1 Tenet Check & Action Plan (`P1` · `Fix` · `S` · Core):** Pure Sans-I/O reducer fix (Tenet #4), replay-safe: compute `bestPriorCertainty` across `prev.history` in `breakers.ts:556-562`, add optional `bestGrade?: AnswerGrade` to `ResearchQuestionSpec` (`types.ts` + `reduce.ts:2961-3005`), remove blind `!found` clock reset, and add `solid → minimal → solid` / `high → low → high` regression tests in `packages/core/tests/{p2-core,machine}.test.ts`.
- **Drafted Public GitHub Reply:**
  > Thanks for flagging this — auditing Thermite v1 (`main`, `v1.0.0-alpha.2`) confirmed that this exact high-water-mark bug is **still live in v1**:
  > - While v1 added `detectResearchOscillation` (`packages/core/src/machine/breakers.ts`) and a pause-safe `noProgressCooldownMs` wrap-up clock, both `certaintyImproved` (`breakers.ts:556-562`) and `gradeImproved` (`packages/core/src/machine/reduce.ts:2971-2996`) still compare only against the **immediately prior** round/grade rather than the item's best rank seen so far.
  > - That means swinging `solid → minimal → solid` (or `high → low → high` when `oscillationRounds` is unset) still resets `researchProgressClock.lastProgressAt` on the bounce back up, deferring auto-wrap-up indefinitely.
  >
  > Marking this as a `P1` `Fix` for v1: we'll switch both checks to strict high-water marks (`max` prior certainty from hypothesis history + persisted `bestGrade` per question) and add the exact `answered/solid → insufficient/minimal → answered/solid` regression test.

---

#### Issue `#76` — Collected Feedback *(Omnibus — All 7 Sub-Items Unpacked)*

- **Metadata:** `@shadowcodex` · `2026-11-10` (updated `2026-11-12`) · [Issue #76](https://github.com/iammrduncan/thermite/issues/76)
- **Overall Disposition:** `Partially Fixed in v1` (**5 of 7 Already Fixed in v1**; **2 of 7 Still Applicable & Actionable**)

| Sub-Item | Feedback Item | Disposition | Priority | Track / Effort | Live `main` (`02a0db52`) Evidence |
| --- | --- | --- | :---: | --- | --- |
| **`#76.1`** | Keyless OpenAI-compatible endpoint (`llama.cpp`/Ollama) | `Already Fixed in v1` | `—` | `—` | `providers-registry.json:281-319` (`ollama`, `lmstudio`, `vllm`, `llamacpp`, `local-openai` all `"keyless": true`); `store.ts:242` permits empty key; `ProviderPanel.tsx:249` sets `allowLanHttp={true}`. |
| **`#76.2`** | Optional GPU idle-check (use 3090 with display/background CUDA apps) | `Still Applicable (Actionable)` | **`P1`** | `Change` (`REQ-024`) · `S` | **Unimplemented despite `REQ-024`:** 0 matches for `idleCheck` in runner/device code; `packages/runner/src/devices/device-cuda.ts:565-577` unconditionally fails exclusive drain when `computeApps > 0` or `util > 15%` (same gap in `plugins/device-{rocm,vulkan}`). |
| **`#76.3`** | Filter models per provider (search, enable all / disable all / toggle single) | `Still Applicable (Actionable)` | **`P2`** | `Feature / Plugin` (`REQ-006`) · `M` | **Unimplemented despite `REQ-006`:** `packages/control/src/providers/cache.ts:66-95` (`mergeModels`) treats `config.modelIds` as additive rather than a filter; `SetupView.tsx:793-1143` only selects a single `defaultModel` with zero bulk/single enable-disable toggles. |
| **`#76.4`** | Outbound container network access & `0.0.0.0` Compose ports | `Already Fixed in v1` | `—` | `—` | Runner `wall-container` enforces `--network=none`, `--cap-drop=ALL`, `no-new-privileges` + active `network_egress` self-test (`wall/container.ts:865-866, 949, 1110, 1472`); Control walls block RFC1918/loopback/metadata (`walls/{wall-os,wall-microsandbox,wall-tools}.ts`); `deploy/compose.yaml:10, 55` binds Control (`8800`) and NATS (`4222`) to `127.0.0.1` by default (only optional WebRTC UDP `49160/udp` defaults to `0.0.0.0`). *(Explicit `--wall host` reports `boundary: "app"` honestly.)* |
| **`#76.5`** | Unclear distribution model in docs | `Already Fixed in v1` | `—` | `—` | Rebuilt Diátaxis docs (`REQ-155`–`REQ-163`): [`architecture.md`](../../../../explanation/architecture.md), [`add-a-runner.md`](../../../../how-to/add-a-runner.md), and [`allocate-compute-and-gpu-pools.md`](../../../../how-to/allocate-compute-and-gpu-pools.md). |
| **`#76.6`** | Campaign state filtering ("active and paused" hidden behind rig checks) | `Already Fixed in v1` | `—` | `—` | `rig` deleted (`DROP-01`); `CampaignsView.tsx:1217-1385` groups `Active runs`, `Completed & closed`, and `Archived` with search/mode filters and matching sidebar counts (`App.tsx:1129-1175`). |
| **`#76.7`** | Kill double/triple confirmation ceremony to close a run | `Already Fixed in v1` | `—` | `—` | Enforced by `DROP-09`: `RunView.tsx:6030, 7046-7054` uses a single simple `<M.Confirm>` dialog; REST/MCP/CLI `runs.close` is 1 step. |

- **Core v1 Tenet Check & Action Plan:**
  - `#76.2` (`P1` · `Change` · `S`): Add `idleCheck?: "strict" | "advisory" | "off"` in `packages/core/src/plugin/types.ts`, honor in `packages/runner/src/devices/device-cuda.ts:565-577`, `packages/runner/src/cli.ts` (`--gpu-idle-check`), and `plugins/device-{rocm,vulkan}/src/index.ts`, reporting non-strict mode honestly in device probes (Tenet #5).
  - `#76.3` (`P2` · `Feature / Plugin` · `M`): Add `enabledModelIds` / `disabledModelIds` to `providers.update` & `providers.models` (`CORE_ACTIONS`, Tenet #1), apply filtering in `packages/control/src/providers/{store,cache}.ts`, and build a Magnesium `Checkbox`/`Switch` filter panel in `SetupView.tsx` (Tenets #2 & #6, with Gate 4 mockup).
- **Drafted Public GitHub Reply:**
  > Thanks for all of this candid feedback — we audited every item here against Thermite v1 (`main`, `v1.0.0-alpha.2`):
  >
  > **Already fixed in v1 (5 of 7):**
  > 1. **Keyless OpenAI-compatible endpoints (`llama.cpp` / Ollama / LM Studio / vLLM):** Supported natively with `keyless: true` and LAN `http://` endpoints (`Setup › Providers`).
  > 2. **Outbound access & Compose port bindings:** Runner job containers execute with `--network=none`, `--cap-drop=ALL`, and `no-new-privileges` (verified by an active `network_egress` self-test), Control walls block RFC1918/loopback/metadata SSRF, and `deploy/compose.yaml` binds Control (`8800`) and NATS (`4222`) to `127.0.0.1` by default (only optional P2P WebRTC UDP `49160/udp` defaults to `0.0.0.0`). *(Note: explicit `--wall host`, used for native macOS Metal/MLX, honestly reports no network sandbox.)*
  > 3. **Distribution model docs:** Rewritten in v1 — see `docs/explanation/architecture.md` (with architecture diagram and Control vs. thin hardware runner breakdown) and `docs/how-to/add-a-runner.md`.
  > 4. **Campaign state filtering:** `rig` is gone in v1; the Campaigns index now cleanly groups `Active runs`, `Completed & closed`, and `Archived` with search + mode filters and consistent sidebar counts.
  > 5. **Close-run confirmation ceremony:** Killed in v1 (`DROP-09`) — closing a run is now a single simple confirmation dialog (no double/triple verify hoops), and a single call over CLI/REST/MCP.
  >
  > **Still open & actionable in v1 (2 of 7):**
  > - **Optional GPU idle-check (`idleCheck: strict | advisory | off`, `P1`):** Planned in `REQ-024`, not yet wired into `device-cuda` (which still requires `0` active compute apps on exclusive GPUs).
  > - **Per-provider model filtering (`P2`):** Search + Enable all / Disable all / toggle individual models per connected provider (`REQ-006`) is not yet implemented in `ProviderModelCache` or `Setup › Providers`.
  >
  > We recommend either splitting those last two items into dedicated focused issues or keeping `#76` open strictly for those two remaining items.

---

#### Issue `#50` — Field report: run budgeting, judge timing and anti-cheat issues from a 3080 CUDA kernel hill-climb *(Omnibus — All 30 Sub-Items Unpacked)*

- **Metadata:** `@ThePotatoLordsLaboratory` · `2026-11-01` (updated `2026-11-10`) · [Issue #50](https://github.com/iammrduncan/thermite/issues/50)
- **Overall Disposition:** `Partially Fixed in v1` *(30 distinct sub-items unpacked: **11 `Already Fixed in v1`**, **8 `Partially Fixed in v1`**, **7 `Still Applicable (Actionable)`**, **4 `Defer / Needs Owner Decision`**)*

##### A. Run Budgeting and Lifecycle (9 items)

| Sub-ID | Reported in `#50` | Disposition | Live `main` (`02a0db52`) Evidence | Action Plan (`Priority · Track · Placement · Effort`) |
| --- | --- | --- | --- | --- |
| **`50.1`** | Closing/pausing doesn't stop in-flight judge job; stale leased count *(Rank #5)* | `Partially Fixed in v1` | Close emits `cancel_job` (`reduce.ts:1253-1260`), aborts `runScope` (`runtime.ts:8084`, `3372-3377`), kills `-pgid`/container (`worker.ts:2095-2097`), and clears leases (`reduce.ts:2110-2125`). Pause also calls `stopRunLoop`, **but** `reduce.ts:1253` only transitions jobs to `cancelling` on `isTerminalRunStatus` (not `"paused"`), so dropped cancel frames or Control restart mid-pause bypass the 30s grace reaper. | `P2` · `Fix` · Core (`reduce.ts`: emit durable `cancel_job` on `"paused"` or explicit `pauseMode`, coordinate with `#121`) · `S` |
| **`50.2`** | Calibration (baseline + noise check) charged to wall budget; blocks worker dev runs *(Rank #5)* | `Still Applicable (Actionable)` | `reduce.ts:1192` sets `startedAt` on entering `running`; `runtime.ts:6315-6477` runs baseline/A-A synchronously before `runLaneLoop` (`:6595+`), and `maxDurationMs` checks `clock.now() - effectiveStartedAt` (`:6638-6639`). | `P2` · `Change` (`REQ-012`) · Core (`machine/{state,reduce}.ts`, `runtime.ts`: start active duration clock after `run.epoch_baseline_recorded`) · `S` |
| **`50.3`** | No plateau-stop setting (`stop_after_minutes_without_champion`) *(Rank #4)* | `Partially Fixed in v1` | Attempt-count plateau stop **shipped**: `limits.maxFailedAttempts` (`yaml.ts:519`, `reduce.ts:2421-2429, 2546`, `runtime.ts:6575-6578, 6645-6650`). **Gap:** no opt-in time-based `maxNoChampionMs` (`noProgressCooldownMs` is Research-only at `types.ts:514`). | `P2` · `Change` (`REQ-012`, Tenet #7 opt-in only) · Core (`yaml.ts`, `diff.ts`, `machine/*`, `runtime.ts`, `RunConfigSheet.tsx`) · `S` |
| **`50.4`** | Search plateaus after ~3h; chained/rotating search spaces *(Rank #10)* | `Defer / Needs Owner Decision` | Tracked in [`multi-step-hillclimb.md`](../multi-step-hillclimb.md); live `editable_paths` expansion works in place via `runs.update_campaign` Tier 2 (`diff.ts:306`, `REQ-058`) and `CampaignHandoffV1` (`types.ts:527-545`). | Defer to [`multi-step-hillclimb.md`](../multi-step-hillclimb.md) Gates 1–5 (`Feature / Plugin`, `L`). |
| **`50.5`** | `wall_hours` counts paused time; spent run cannot be resumed *(Rank #1)* | `Still Applicable (Actionable)` | **CRITICAL `P1` GAP (`REQ-012`):** `runtime.ts:4750-4756` (Research) & `:6638-6642` (Hill-Climb/Goal) check raw `clock.now() - effectiveStartedAt >= maxDurationMs`, **counting paused time**! Hitting `max_duration_reached` marks the run terminally `completed` (`reduce.ts:1130`) with zero `runs.add_hours` / budget-extension resume action. | **`P1`** · `Feature / Plugin` (`REQ-012`, Tenets #1/#4/#7) · Core (`machine/{state,events,reduce}.ts` pause-aware `activeElapsedMs`, `runtime.ts` pause on limit or `runs.extend_budget` / `runs.add_hours`, `actions.ts`, `handlers.ts`, `RunView.tsx`) · `M` |
| **`50.6`** | Paused run's queued judge jobs block another run's dev runs (`devrun.js`, `judgeBusy`) *(Rank #5)* | `Already Fixed in v1` | `rig`/`devrun.js` deleted (`DROP-01`); pausing aborts `runScope` (`runtime.ts:8084`), releases runner leases (`worker.ts:1038-1048`), and `canAdmitJobOnMachine` (`resources.ts`) counts only live running jobs. | `—` |
| **`50.7`** | After `close_run`, Control still shows cancelled jobs as queued | `Already Fixed in v1` | `reduce.ts:1253-1260` transitions to `cancelling` + `cancel_job`; runner emits `job.finished(cancelled)` (`reduce.ts:2110-2125`) with 30s grace reap (`reduce.ts:468`). | `—` |
| **`50.8`** | `POST /v1/campaigns/<c>/runs` reuses old seed; no "continue from champion" *(Rank #7)* | `Still Applicable (Actionable)` | `handlers.ts:4060-4076` (`runs.start`) accepts only `parentRunId`/`parentHandoffRef` metadata; zero `fromChampion`/`seedCommit` parameter exists (unmet `REQ-004`). | **`P1`/`P2`** · `Feature / Plugin` (`REQ-004`, combine with `#37`) · Core (`actions.ts`, `machine/*`, `handlers.ts`, `runtime.ts`, `worktree.ts`, `CampaignsView.tsx`) · `M` |
| **`50.9`** | Resuming one run on a rig silently pauses the run already active there | `Already Fixed in v1` | `DROP-01` deleted single-run rig locks; `runs.resume` (`handlers.ts:4410`, `reduce.ts:1129-1203`) never pauses sibling runs. | `—` |

##### B. Judge and Measurement (7 items)

| Sub-ID | Reported in `#50` | Disposition | Live `main` (`02a0db52`) Evidence | Action Plan |
| --- | --- | --- | --- | --- |
| **`50.10`** | Timing readiness lacks free-space and dirty/writeback-page checks *(Rank #8)* | `Still Applicable (Actionable)` | `device-cuda.ts:565-578` checks only `tr.busy`, `nvidia-smi` apps, and `util <= 15%`. Zero `statfs` or `/proc/meminfo` `Dirty:`/`Writeback:` checks exist in `packages/runner/src/`. | `P2` · `Change` (`REQ-009`, `REQ-025`) · Core runner (`worker.ts`, `device-cuda.ts`) · `S` |
| **`50.11`** | Judge copies ~0.7 GB (`copyFileSync`) fresh before every timed run *(Rank #2)* | `Partially Fixed in v1` | Large weights/datasets mount `:ro` once via `runtime.mounts[]` + `plugins/machinelearning-models` (`worker.ts:1415-1425`, [`configure-runtimes-and-artifacts.md`](../../../../how-to/configure-runtimes-and-artifacts.md)). **Remaining gap:** each hill-climb AB/BA leg dispatches a separate job (`scheduler.ts:5873-5907`) fetching into a fresh `jobDir/workspace` & `hidden-repo` (`worker.ts:1328-1353`) without a runner bare-repo cache / copy-once sha256 reuse. | `P2` · `Change` (`REQ-009`) · Core runner (`worker.ts`, `git-fetch.ts`) · `M` |
| **`50.12`** | Judge receipts lack per-phase timings and disk I/O stats (`dirty`, `iowait`) *(Rank #8)* | `Partially Fixed in v1` | Multi-step jobs record per-step `durationMs` (`worker.ts:1749-1755`, `state.ts:176`), but hill-climb `attempt.judged` receipts omit fetch/prepare/build/run/check splits and disk stats. | `P3` · `Change` (`REQ-009`) · Core (`worker.ts`, `machine/types.ts`, `scheduler.ts`) · `S` |
| **`50.13`** | Avoid `sync`/`fsync` immediately before timing | `Already Fixed in v1` | Verified `packages/runner/src/` performs zero `sync`/`fsync` before timed commands (preserve when implementing `50.10`/`50.11`). | `—` |
| **`50.14`** | Built-in GPU kernel timing (CUDA events) next to wall time *(Rank #3)* | `Partially Fixed in v1` | Custom JSON metric scoring (`score.metric`, `yaml.ts:578`, `parseLastLineMetrics`) already lets kits report CUDA-event timing directly. No built-in CUDA-event helper ships in Thermite. | `P3` · `Defer / Needs Owner Decision` (example kit helper or optional CUDA judge plugin, Tenet #3) · `M` |
| **`50.15`** | Built-in warm-up-until-stable option *(Rank #9)* | `Still Applicable (Actionable)` | Zero built-in warm-up-until-stable loop in `packages/control/src/engine/` or `packages/runner/src/`. | `P3` · `Feature / Plugin` (optional judge/campaign setting or kit helper) · `M` |
| **`50.16`** | ~2s startup per process; persistent-worker mode for small kernels | `Partially Fixed in v1` | `worker.ts:1678-1680` (`openStepContainer`) reuses one container across `build`/`check`/`goal` steps within a job. Cross-leg persistent GPU daemons are omitted for cross-arm isolation hygiene (Tenet #5). | `Defer / Needs Owner Decision` (keep per-leg isolation unless opt-in `JudgePlugin`). |

##### C. Anti-Cheat and Contract (5 items)

| Sub-ID | Reported in `#50` | Disposition | Live `main` (`02a0db52`) Evidence | Action Plan |
| --- | --- | --- | --- | --- |
| **`50.17`** | Held-out check doesn't require a speedup *(Rank #6)* | `Partially Fixed in v1` | v1 added `judge.hidden.repo` (`REQ-117`) and `HiddenInputGenerator` (`dynamic-hidden.ts`, `REQ-120`). **Gap:** `runHeldOutCases()` (`scheduler.ts:5714-5744`, `judge.ts:230-238`) runs only `candidateRef` and checks only pass/fail — zero paired baseline-vs-candidate speedup check. | `P2` · `Change` (`REQ-009`, `REQ-117`) · Core (`yaml.ts`, `scheduler.ts`, `judge.ts`: opt-in `require_speedup` / `heldOutMinEffect`) · `S`–`M` |
| **`50.18`** | Forbidden-pattern rules check single lines instead of whole file / AST | `Defer / Needs Owner Decision` | v1 removed Core regex `forbidden_patterns`; relies on `editable_paths`, Auditor inspecting cumulative `epochBase..candidate` diff + full files (`advisors.ts:1100-1108`), and campaign `check` scripts. | Defer / Plugin: deterministic whole-file/AST rules fit a campaign `check` script or optional `JudgePlugin` (`P3`, `S`). |
| **`50.19`** | Built-in arena poisoning & device-allocation audit *(Rank #9)* | `Defer / Needs Owner Decision` | Zero CUDA arena poisoning/allocation audit in Core. | Defer / Domain-specific: CUDA example kit or optional CUDA plugin (Tenet #3, `P3`, `M`). |
| **`50.20`** | Sampled verification option in judge *(Rank #9)* | `Defer / Needs Owner Decision` | Zero built-in sampled-verification framework in Judge. | Defer / Domain-specific: kit driver or optional `JudgePlugin` (Tenet #3, `P3`, `S`). |
| **`50.21`** | Guidance/lint that editable files hold only shipped code | `Partially Fixed in v1` | Control auto-excludes `runtime.dockerfile` and isolates `createJudgeSnapshot` / `judge.hidden.repo`, but `campaigns.dry_run` does not warn when test/harness paths are inside `editable_paths`. | `P3` · `Change` (`REQ-003`) · Core (`handlers.ts` advisory lint + [`create-a-campaign.md`](../../../../how-to/create-a-campaign.md)) · `S` |

##### D. Environment, Container, Workers & Footer Note (9 items)

| Sub-ID | Reported in `#50` | Disposition | Live `main` (`02a0db52`) Evidence | Action Plan |
| --- | --- | --- | --- | --- |
| **`50.22`** | CUDA 12 image on Ubuntu 22.04 (glibc 2.35); need glibc 2.38+ *(Rank #11)* | `Already Fixed in v1` | `device-cuda.ts:100-104` uses `nvcr.io/nvidia/cuda:12.8.0-devel-ubuntu24.04` & `12.6.3-devel-ubuntu24.04` (`glibc 2.39`), plus custom `runtime.image`/`dockerfile`/`dockerfile_inline`. | `—` |
| **`50.23`** | Document rootless container UID/GID ownership mapping for judge kits | `Still Applicable (Actionable)` | Zero docs coverage in `docs/`. | `P3` · `Change` (Docs: [`configure-runtimes-and-artifacts.md`](../../../../how-to/configure-runtimes-and-artifacts.md) & [`troubleshoot.md`](../../../../how-to/troubleshoot.md)) · `S` |
| **`50.24`** | Raw judge artifact retention (0.9 GB per comparison) *(Rank #12)* | `Already Fixed in v1` | `{out}` & `jobDir` auto-delete on exit; attempt artifacts are size-capped & SHA-256 deduped (`attempt-artifacts.ts`, `REQ-118`); runner caches auto-prune (`handlers.ts:6364`, `runtime.ts:8086-8135`). | `—` |
| **`50.25`** | Note Podman 4.9.3 rejecting CDI 0.7.0 (`additionalGids`) + 0.6.0 workaround *(Rank #11)* | `Still Applicable (Actionable)` | Zero docs coverage in `docs/`. | `P3` · `Change` (Docs: [`troubleshoot.md`](../../../../how-to/troubleshoot.md) & [`configure-runtimes-and-artifacts.md`](../../../../how-to/configure-runtimes-and-artifacts.md)) · `S` |
| **`50.26`** | Auto-refresh provider models or warn when model isn't listed | `Already Fixed in v1` | `REQ-052`/`REQ-053`: `providers.models` (`cache.ts`, `handlers.ts:7444`) refreshes on 5-min TTL + custom IDs; model rejections pause with 1-click **Change model → Save & resume**. | `—` |
| **`50.27`** | Zero-submission worker detection *(Rank #12)* | `Already Fixed in v1` | `REQ-111`: `evaluateLaneStagnationBreaker` (`breakers.ts:648-754`, `STAGE1_NO_SUBMIT_TURNS = 4` + optional `goalStallLimit`) and `zeroActionStreak` (`runtime.ts:7334-7356`). | `—` |
| **`50.28`** | Exclusive GPU check + safe-point pause/resume API | `Already Fixed in v1` | `device-cuda.ts:565-578` strict exclusive drain + `machines.drain`/`undrain` (`handlers.ts:6469-6470`) + `runs.pause`/`resume` (`handlers.ts:4409-4410`). | `—` |
| **`50.29`** | Codex effort capped at `high` | `Already Fixed in v1` | `harness.ts:97-100`, `actions.ts:166`, and `catalog.ts:92, 173-179` support `low`/`medium`/`high`/`xhigh`/`max` end-to-end. | `—` |
| **`50.30`** | Runner/rig health hint in dashboard when offline *(footer)* | `Already Fixed in v1` | 30s heartbeat timeout (`DEFAULT_HEARTBEAT_TIMEOUT_MS`), live Machine Detail probes, and `REQ-121`–`REQ-123` transport diagnostics. | `—` |

- **Drafted Public GitHub Reply for `#50`:**
  > Thank you again for this detailed field report — it directly shaped a large portion of the cleanroom v1 architecture (now on `main` as `1.0.0-alpha.2`). Here is where every part stands on v1 today:
  >
  > **Shipped in v1 (`1.0.0-alpha.2`):**
  > - **Compute & run isolation:** Removed single-run rig locks, so resuming a run never pauses another active run, and paused runs no longer hold up sibling runs on shared GPUs. Closing or pausing a run cancels in-flight runner jobs and clears leases cleanly.
  > - **CUDA runtime & storage:** Default CUDA base images moved to Ubuntu 24.04 (`glibc 2.39`), campaigns can declare any `runtime.image` / `Dockerfile` inline, large weights/datasets mount read-only once via `runtime.mounts` (no per-run copies), per-job scratch dirs auto-delete, attempt artifacts are size-capped, and runner caches auto-prune.
  > - **Metrics & workers:** Custom JSON metric scoring (so kits can report CUDA-event kernel timing directly), `limits.max_failed_attempts` (attempt-count plateau stop), zero-submission stagnation detection (`noSubmitTurns` / `zeroActionStreak`), strict exclusive GPU drain checks + `machines.drain` / `runs.pause` APIs, `xhigh`/`max` Codex effort support, and automatic 5-min model list refresh with 1-click `model_not_found` recovery.
  >
  > **Confirmed gaps still open in v1 (tracked for follow-up):**
  > 1. **Pause-aware `maxDurationMs` + budget extension (`P1`):** `limits.maxDurationMs` in v1 still counts wall time including pauses and marks the run terminally `completed` without an "add hours / resume" path — we will fix this in Core.
  > 2. **Continue from champion on `runs.start` (`P1`/`P2`, tracked with `#37`):** Adding `fromChampion` + optional inherited baseline reference to run creation.
  > 3. **Time-based plateau stop & calibration budget exclusion (`P2`):** Adding an opt-in `max_no_champion_ms` field alongside `max_failed_attempts`, and excluding baseline/A-A calibration time from active duration budgets.
  > 4. **Paired held-out speedup requirement & disk readiness/stats (`P2`):** Adding an opt-in held-out speedup check (beyond pass/fail + dynamic hidden inputs), pre-timing free-space/dirty-page readiness checks, per-leg repo reuse, and phase/disk stats in receipts.
  > 5. **Docs notes (`P3`):** Adding Podman 4.9 / CDI 0.7.0 (`additionalGids`) → 0.6.0 and rootless UID/GID ownership notes to the troubleshooting/runtime docs.
  >
  > Domain-specific CUDA benchmarking helpers (built-in CUDA-event wrappers, warm-up-until-stable, arena poisoning, sampled verification) and multi-phase kernel chaining (`multi-step-hillclimb`) remain candidates for examples/plugins or dedicated follow-up phases rather than Core. We'll keep this issue open (or split the remaining v1 items into focused tracking issues) until the Core gaps land.

---

#### Issue `#47` — v0.2.0: Notebooks on the hub, remote kernels on rigs (ZeroMQ ⇄ NATS JetStream), embedded notebook UI

- **Metadata:** `@shadowcodex` · `2026-10-30` (updated `2026-11-14`) · [Issue #47](https://github.com/iammrduncan/thermite/issues/47)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Shipped (`REQ-107`–`REQ-110`, [`_completed/notebooks.md`](notebooks.md)):** Bundled `packages/control/src/plugins/notebooks/` (`plugin_notebooks` PG schema, nbformat v4.5 + SHA-256 output blobs, 15 `notebooks.*` actions), standard Jupyter Server REST + `v1.kernel.websocket.jupyter.org` WS API (`/v1/plugins/notebooks/jupyter-api/*`, embedded Notebook 7 UI + native VS Code Jupyter compatibility), runner supervisor (`packages/runner/src/notebooks/{supervisor.ts,bridge.py}` binding `127.0.0.1` with fresh HMAC key and zero open TCP ports), least-privilege NKey scoping (`principals.ts:67-76`), shared GPU leases (`registerResourceLeaseProvider`), 30m idle auto-reap, `:ro` champion/ML artifact mounts, and Control-restart `reconcileOnBoot` (`session-manager.ts:1992-2108`).
  - **Remaining gaps:** (1) No durable `iopub` replay buffer across browser disconnects or Control restarts (`streams.ts:30-64` has only `EVENTS`/`JOBS`/`LIVE`; notebook channels use ephemeral Core NATS at `ws-bridge.ts:195-207`), (2) no `execute_request` `msg_id` deduplication on retry, (3) unattended notebook-as-campaign runs remain deferred (`notebooks.md:154`).
- **Core v1 Tenet Check & Action Plan (`P3` · `Feature / Plugin` · `M` · Bundled `notebooks` plugin + Runner):** Keep strictly inside `packages/control/src/plugins/notebooks/` (`plugin_notebooks` schema, zero Core migrations per Tenet #3) + `packages/runner/src/notebooks/{supervisor.ts,bridge.py}` preserving `--network=none` and `403` agent wall (Tenet #5).
- **Drafted Public GitHub Reply:**
  > Most of this shipped in v1 (`1.0.0-alpha.2`) as the bundled Core `notebooks` plugin:
  > - `.ipynb` (nbformat v4.5) notebooks live on Control in PostgreSQL (`plugin_notebooks`) with SHA-256 output blobs.
  > - Cells run remotely on enrolled GPU/MLX runners over least-privilege NATS subjects (`t.machine.<m>.nb.*`), with `ipykernel` bound strictly to `127.0.0.1` inside the runner's execution wall and zero open TCP ports.
  > - Running kernels reserve GPUs in the same scheduler pool as campaigns, auto-reap on idle, support read-only Run champion checkouts & pinned ML model mounts, and reconcile on Control restart.
  > - Control embeds stock Jupyter Notebook 7 inside `#/plugins/notebooks` and exposes a standard Jupyter Server REST + WebSocket API (`/v1/plugins/notebooks/jupyter-api`), so VS Code's Jupyter extension connects directly to enrolled machines.
  >
  > **Remaining gaps from the original acceptance criteria:**
  > 1. **Output replay across browser disconnects / Control restarts:** v1 currently bridges kernel channels over Core NATS rather than a durable replay buffer, so while kernels survive Control restarts, outputs emitted while disconnected are not yet replayed on reconnect.
  > 2. **Execute-request `msg_id` deduplication** on retry.
  > 3. **Unattended notebook runs recorded to the campaign ledger** (deferred out of the initial v1 plugin).
  >
  > Let's decide whether to close this issue as delivered and open a focused follow-up for durable `iopub` replay + `msg_id` dedup.

---

#### Issue `#41` — Model cost can be about half the provider's bill: no cache-write price and no price tiers by request size

- **Metadata:** `@shadowcodex` · `2026-10-28` (updated `2026-11-10`) · [Issue #41](https://github.com/iammrduncan/thermite/issues/41)
- **Disposition:** `Partially Fixed in v1` *(**LIVE `P1` BUG CONFIRMED FOR ALL `api_key` PROVIDERS!**)*
- **Live `main` (`02a0db52`) Evidence:**
  - **Already in v1:** `packages/harness-libfx/src/sse-usage.ts:76-94` captures `cacheWriteIn` and provider-reported `costUsd`; `packages/core/src/providers/pricing.ts:66-85, 466-495` models `cacheWritePer1M` and single-call `longContextThresholdTokens` / multipliers (for GPT-6/5.4 and Grok, guarded by `applyLongContext: false` on aggregates at `:449`).
  - **Verified Critical Gaps:**
    1. **`resolveEffectiveModelCostUsd` (`packages/core/src/providers/pricing.ts:529-549`) skips `estimateApiModelCostUsd` for `api_key` providers!** It only falls back to the bundled rate card when `isSubscriptionPlanProvider(...) === true`. Direct API-key providers whose SSE frames omit `usage.cost` (Anthropic, OpenAI, Google, DeepSeek, xAI, OpenCode Zen) get `costUsd: null`, leaving cost cards blank and disabling `limits.maxSpendUsd` (`runtime.ts:4736-4749, 6492-6509`).
    2. **No custom `model-prices` API/table/UI:** Zero `model_prices` action in `CORE_ACTIONS` or UI editor for user-defined cache-write/request-size tiers.
    3. **Missing Anthropic/Zen long-context tiers & 5m/1h cache-write split:** Claude entries (`pricing.ts:310-365`) lack `longContextThresholdTokens`, and `sse-usage.ts:62, 76-83` does not split Anthropic 5-minute (`1.25×`) vs. 1-hour (`2×`) cache writes.
    4. **No OpenRouter `/models` price parsing or `models.dev` price lookup:** `catalog.ts:145-196` ignores OpenRouter `pricing.{prompt,completion,input_cache_read,input_cache_write}` and unused `modelsDev` keys.
- **Core v1 Tenet Check & Action Plan (`P1` · `Fix` [`S`] + `Feature / Plugin` [`M`] · Core):** Wave 1 immediate `Fix` enables `estimateApiModelCostUsd` fallback for `api_key` providers + Anthropic 200k tier & 5m/1h split (`packages/core/src/providers/pricing.ts`, `packages/harness-libfx/src/sse-usage.ts`, Sans-I/O Tenet #4). Wave 2 `Feature` adds custom `model_prices` CRUD in `CORE_ACTIONS` (Tenets #1/#2) + OpenRouter/`models.dev` price parsing (`catalog.ts`).
- **Drafted Public GitHub Reply:**
  > Good catch checking this against v1 (`1.0.0-alpha.2`): the underlying pricing engine now models `cacheWritePer1M` and per-call request-size tiers (`longContextThresholdTokens` / multipliers in `@thermite/core/providers/pricing.ts`), and `harness-libfx` captures `cacheWriteIn` separately from uncached input and cached reads.
  >
  > However, auditing `main` turned up real gaps we still need to close before resolving this issue:
  > 1. **`api_key` fallback bug (`P1`):** `resolveEffectiveModelCostUsd` currently applies the bundled rate card only to subscription-plan providers and returns `null` for `api_key` providers whose SSE streams don't include `usage.cost` (which also leaves `maxSpendUsd` untracked).
  > 2. **Anthropic / Zen tiers & 5m vs 1h cache writes:** Claude entries in the bundled table don't yet define long-context tiers or split Anthropic 5-minute (`1.25×`) vs 1-hour (`2×`) cache writes.
  > 3. **Custom model prices & provider/catalog price sync:** v1 doesn't yet expose user-editable model prices (with cache-write and tier fields) over REST/MCP/CLI/UI or parse OpenRouter `input_cache_write` / `models.dev` pricing.
  >
  > Keeping this open to ship the `api_key` fallback fix first and follow up with custom tiered pricing + catalog price sync.

---

#### Issue `#40` — Add fx.sh as harness option

- **Metadata:** `@shadowcodex` · `2026-10-28` (updated `2026-11-03`) · [Issue #40](https://github.com/iammrduncan/thermite/issues/40)
- **Disposition:** `Already Fixed in v1` *(close in Wave 0)*
- **Live `main` (`02a0db52`) Evidence:** `packages/harness-libfx/package.json:5, 19` wraps Vercel Labs' `libfx` (`fx.sh`, `0.0.18`, credited in [`CREDITS.md`](../../../../../CREDITS.md)) as Thermite's built-in default harness (`REQ-016`), supporting custom OpenAI-compatible endpoints, keyless LAN HTTP (`createLoopbackRouteFetch`), Anthropic Messages shim, durable PG checkpoints (`pg-persistence.ts`), SSE usage capture, and full conformance tests.
- **Drafted Public GitHub Closing Comment:**
  > Shipped in Thermite v1 (`1.0.0-alpha.2`): Vercel Labs' `libfx` (`fx.sh`) is now Thermite's built-in core agent harness (`packages/harness-libfx`), with full support for OpenAI-compatible endpoints (cloud API keys, Vercel AI Gateway, and keyless local/LAN HTTP servers), Responses API, streaming SSE usage telemetry, and durable PostgreSQL session checkpoints. Closing as completed in v1!

---

#### Issue `#39` — Push a run's results to git on every rig: branches of the project's repository by default, or a separate results repository

- **Metadata:** `@shadowcodex` · `2026-10-27` (updated `2026-11-03`) · [Issue #39](https://github.com/iammrduncan/thermite/issues/39)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Shipped (`REQ-035`–`REQ-037`, bundled `packages/control/src/plugins/git-sync/`):** Central Control bare mirror pushes for every runner type (thin runners never hold push credentials); `onChampion: "push" | "pr" | "tag" | "none"` fast-forward-only pushes to `thermite/<campaignId>/<runId>` (`index.ts:512-710`) with GitHub/GitLab/Gitea PRs (`github.ts`, `gitlab.ts`, `gitea.ts`); separate remote repo via `git-sync.push_to_remote` (`index.ts:740-861`); HTTPS PATs & SSH deploy keys (`git/credentials.ts`); write-access preflight (`git/preflight.ts:294-400`, `CampaignsView.tsx:538-655`) + incremental `thermite pull`.
  - **Minor gaps / intentional divergences:** `onChampion` defaults to `"none"` (`yaml.ts:516`), champion-only branches (no per-lane branches), no explicit public-repository push warning before first push, and no `project.folder` monorepo extraction (v1 uses full repo + `editable_paths`).
- **Core v1 Tenet Check & Action Plan (`P3` · `Change` citing `REQ-035` · `S` · Core UI + `git-sync`):** Add explicit public-repo push warning in `CampaignsView.tsx` / `RunConfigSheet.tsx`; confirm with owner whether `onChampion` stays opt-in `"none"`.
- **Drafted Public GitHub Reply:**
  > The core of this shipped in v1 (`1.0.0-alpha.2`) via the bundled `git-sync` plugin:
  > - Because Control owns the central bare Git mirror, pushing champions works identically across every runner (local, joined, SSH, RunPod, P2P) with both **HTTPS tokens and SSH deploy keys**.
  > - Supports `onChampion: push | pr | tag | none` on `thermite/<campaign>/<run>` (GitHub, GitLab, and Gitea PR/MRs, fast-forward-only protection), **pushability preflight** on New Campaign (falling back cleanly to Control's internal mirror when read-only), fast incremental `thermite pull`, and pushing to a **separate remote repo** via `git-sync.push_to_remote`.
  >
  > **Small remaining items from this issue:**
  > - `git.onChampion` currently defaults to `none` (opt-in) rather than `push`, and only champion branches are pushed (not per-lane branches).
  > - We don't yet display an explicit warning banner before pushing automated attempts to a **public** repository.
  >
  > We can either add the public-repo push warning as a small follow-up (`REQ-035`) and close this issue, or confirm whether you want `onChampion` to stay opt-in.

---

#### Issue `#38` — Lower a running hill climb's `min_effect` and go on from its champion, keeping the run's context

- **Metadata:** `@shadowcodex` · `2026-10-27` (updated `2026-11-03`) · [Issue #38](https://github.com/iammrduncan/thermite/issues/38)
- **Disposition:** `Already Fixed in v1` *(close in Wave 0)*
- **Live `main` (`02a0db52`) Evidence:** Shipped via `REQ-058`–`REQ-061` ([`_completed/edit-existing-run.md`](edit-existing-run.md)): `packages/core/src/campaign/diff.ts:383-389` classifies `score.minEffect` and `score.equivalenceBand` as Tier 2 (`scope`) edits via `runs.update_campaign` (REST/MCP/`thermite edit`/Run Workspace `⋯ → Config` at `RunConfigSheet.tsx:885, 2225`), preserving `judgeEpoch`, champion, directives, Priority Idea Queue, and baseline reference while applying immediately to new evaluations (`runtime.ts:7278-7279`) and `attempts.rejudge` (`:9173-9174`). Worker briefs (`runtime.ts:1593-1650`) no longer hardcode old thresholds.
- **Drafted Public GitHub Closing Comment:**
  > Shipped in Thermite v1 (`1.0.0-alpha.2`): `score.minEffect` and `score.equivalenceBand` can now be edited **in place** on a running or paused hill-climb via `runs.update_campaign` (`thermite edit <runId>`, REST/MCP, or **Run Workspace › `⋯` › Config**).
  >
  > Both fields are classified as Tier 2 (`scope`) edits, so lowering `minEffect` keeps your current champion, Judge epoch, baseline reference, active directives, and Priority Idea Queue intact, records a revision entry in **History**, and applies immediately to subsequent evaluations and `attempts.rejudge`. Worker prompts also no longer hardcode the old threshold.
  >
  > Closing as resolved in v1 (related enhancements for stackable sub-threshold gains and cross-run baseline inheritance stay tracked in `#36` and `#37`).

---

#### Issue `#37` — A new run from an earlier run's champion loses its quality reference, so the drift budget starts again

- **Metadata:** `@shadowcodex` · `2026-10-27` (updated `2026-11-03`) · [Issue #37](https://github.com/iammrduncan/thermite/issues/37)
- **Disposition:** `Still Applicable (Actionable)`
- **Live `main` (`02a0db52`) Evidence:** `runs.start` (`packages/control/src/door/handlers.ts:4060-4076, 4372-4406`) has zero `fromChampion`, `seedCommit`, `qualityReferenceRunId`, or `qualityReferenceCommit` options (unmet `REQ-004`). Zero `THERMITE_BASELINE_DIR` or baseline-relative `max_total_regression` guard support exists (`yaml.ts:557-562`, `judge.ts:128-160` evaluate only absolute thresholds; `runtime.ts:6315-6477` always measures a fresh Epoch 1 baseline at repo HEAD).
- **Core v1 Tenet Check & Action Plan (`P2` · `Feature / Plugin` citing `REQ-004`, paired with `#50.8` · `M` · Core):** Dedicated Gate 1–5 phase doc extending `runs.start` & `runs.get` (`CORE_ACTIONS`, Tenet #1), Sans-I/O state fields (Tenet #4), and strictly Judge-only inherited baseline reference & optional `maxTotalRegression` guard (Tenet #5).
- **Drafted Public GitHub Reply:**
  > Verified against v1 (`1.0.0-alpha.2`): while lowering `min_effect` no longer requires starting a new run (`#38` is now handled via in-place `runs.update_campaign`), starting a new run from a prior champion **still** lacks `fromChampion` / `qualityReferenceCommit` support on `runs.start` (`REQ-004`), an inherited Judge-only baseline reference, and baseline-relative cumulative guard drift bounds (`max_total_regression`). Keeping this open as a `P2` v1 Core enhancement alongside `#50`'s continue-from-champion request.

---

#### Issue `#36` — Keep gains below `min_effect`: a hill climb loses changes that are clearly better but small

- **Metadata:** `@shadowcodex` · `2026-10-27` (updated `2026-11-03`) · [Issue #36](https://github.com/iammrduncan/thermite/issues/36)
- **Disposition:** `Still Applicable (Actionable)`
- **Live `main` (`02a0db52`) Evidence:** `packages/control/src/engine/stats.ts:175-179` folds positive sub-threshold gains (`ciLow > 0 && mean < minE`) into generic `outcome: "neutral", reason: "inconclusive"` (only deterministic mode emits `"below_min_effect"` at `judge.ts:315`). `scheduler.ts:6231-6236` promotes strictly on `"improve"`, and there is no `stackable` candidate list surfaced to Teacher/workers or distinct UI badge/filter.
- **Core v1 Tenet Check & Action Plan (`P2` · `Feature / Plugin` citing `REQ-009`/`REQ-012` · `M` · Core):** Emit `reason: "below_min_effect"` whenever `ciLow > 0 && mean < minE`, surface recent stackable candidates to Teacher/workers (bundling still passes full independent Judge measurement per Tenet #5), expose filter on `attempts.list` (Tenet #1), and distinguish in `RunView.tsx` (Gate 4 mockup).
- **Drafted Public GitHub Reply:**
  > Verified against v1 (`1.0.0-alpha.2`): this is still applicable. Although operators can now lower `min_effect` in place (`#38`) and rejudge individual attempts (`attempts.rejudge`), statistically positive gains (`ciLow > 0`) whose effect size falls below `min_effect` are still folded into generic `neutral` verdicts with no `stackable` list, bundling guidance for Teacher/workers, or separate UI treatment. Keeping this open as a `P2` Core hill-climb enhancement.

---

#### Issue `#30` — experiments need queue cap

- **Metadata:** `@shadowcodex` · `2026-10-27` (updated `2026-11-03`) · [Issue #30](https://github.com/iammrduncan/thermite/issues/30)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:** Priority Idea Queue (`packages/core/src/machine/ideas.ts`, `reduce.ts:2596-2673`) deduplicates active ideas, prunes terminal ideas past `MAX_TERMINAL_IDEAS_PER_RUN = 200` (`ideas.ts:41`), and enforces `MAX_QUEUED_IDEAS_PER_RUN = 500` (`ideas.ts:42`). **Gaps:** the `500` cap is hardcoded (not configurable per run), and hitting the cap returns `noop(s)` (`reduce.ts:2672`) — silently dropping new `urgent`/`high` ideas instead of replacing lowest-priority stale entries (`handlers.ts:5631` returns no eviction/cap feedback).
- **Core v1 Tenet Check & Action Plan (`P2` · `Change` citing `REQ-012`, `REQ-094` · `S` · Core):** Expose configurable `maxQueuedIdeas` & `queueOverflowPolicy: "reject" | "replace_lowest"` on `RunConfig`/`thermite.yaml`/`CORE_ACTIONS` (Tenets #1/#4/#7) with deterministic pure eviction in `ideas.ts` / `reduce.ts`.
- **Drafted Public GitHub Reply:**
  > Partially addressed in v1 (`1.0.0-alpha.2`): the new Priority Idea Queue deduplicates equivalent active ideas, prunes terminal history past 200 items, and enforces a 500-item queued cap (`MAX_QUEUED_IDEAS_PER_RUN`).
  >
  > Two gaps remain to fully close this:
  > 1. Make the queued idea cap configurable per run (instead of hardcoded at 500).
  > 2. Support a **"replace lowest-priority"** overflow policy so high-priority / higher-scoring opportunities evict stale `low`-priority entries instead of being silently dropped when the queue is full.
  >
  > Keeping open as a small `P2` Core change (`REQ-012`/`REQ-094`).

---

#### Issue `#29` — A Broken attempt's experiment is never retried, and the planner can't tell a broken build from a failed idea

- **Metadata:** `@shadowcodex` · `2026-10-26` (updated `2026-11-03`) · [Issue #29](https://github.com/iammrduncan/thermite/issues/29)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Improved in v1 (`REQ-094`, `REQ-111`–`REQ-115`):** `Teacher` + Priority Idea Queue replaced the dead planner; workers test edits on persistent `draft/<laneId>` via `run_experiment` before submitting (`runtime.ts:1614-1628`); Teacher sees `lastPreviewError`/`failedStepId` (`advisors.ts:999-1014`) and read-only log/diff tools (`:1139`); Goal mode keeps ideas open until `targetGoalIds` pass (`reduce.ts:2456-2470`).
  - **Remaining gaps:** In `hill_climb`, `reduce.ts:2452-2488` still permanently marks the linked idea `completed` on `outcome === "invalid"` (and `discard_wip` calls `idea.dismissed` at `scheduler.ts:4906-4912` rather than releasing build-broken ideas up to `MAX_IDEA_RELEASE_RETRIES = 3`); `Recent attempts:` (`advisors.ts:950-955`) and `list_attempts` (`scheduler.ts:2193-2205`) omit structured `brokenCause` (`build | check | crash | disallowed_files | invalid_metric`) and short `verdict.summary`.
- **Core v1 Tenet Check & Action Plan (`P2` · `Change` citing `REQ-094`, `REQ-111` · `S` · Core):** Pure bounded release in `reduce.ts` (Tenet #4), Judge-owned `brokenCause` classification (Tenet #5), surfaced in `advisors.ts` and `scheduler.ts`.
- **Drafted Public GitHub Reply:**
  > Much of this friction is reduced in v1 (`1.0.0-alpha.2`): the old planner is replaced by `Teacher` (which now has `read_attempt_logs`, `read_attempt_diff`, and `lastPreviewError`), and workers run `run_experiment` on persistent `draft/<laneId>` branches before submitting so most build typos get fixed in place without burning a Judge slot.
  >
  > A couple of real gaps remain for `hill_climb`:
  > 1. When an attempt still reaches the Judge and receives `invalid`, `reduce.ts` immediately marks the linked idea `completed` instead of returning build-failure ideas to the queue (bounded by `MAX_IDEA_RELEASE_RETRIES`).
  > 2. `Recent attempts:` and `list_attempts` still omit a structured failure cause (`build` / `check` / `crash`) and short `verdict.summary`, requiring extra `read_attempt_logs` calls to tell a build typo from a failed idea.
  >
  > Keeping open as a small `P2` Core change (`REQ-094`/`REQ-111`).

---

#### Issue `#28` — Suggestion: support a subscription proxy (CLIProxy-style) instead of per-rig provider login

- **Metadata:** `@shadowcodex` · `2026-10-26` (updated `2026-11-03`) · [Issue #28](https://github.com/iammrduncan/thermite/issues/28)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:** Architecturally solved the per-rig login pain (thin runners hold zero model credentials; Control holds all sealed provider keys centrally and supports custom HTTPS/LAN HTTP gateways via `local-openai` at `providers-registry.json:313-319` + `createLoopbackRouteFetch` at `harness.ts:156-158`). **Remaining gaps (`REQ-021`):** stable non-secret session/cache header pass-through (`x-codex-*`, `prompt_cache_key`, conversation IDs), optional proxy quota-API polling/throttling plugin, and neutral BYOK/gateway docs.
- **Core v1 Tenet Check & Action Plan (`P3` · `Feature / Plugin` citing `REQ-021` · `S` Core header pass-through + `M` Optional Plugin):** Non-secret session header pass-through belongs in Core (`harness-libfx` + `providers/store.ts`, coordinate with `#103`); proxy quota polling belongs strictly in an optional `plugins/` plugin (Tenet #3). Keep official docs neutral on consumer-subscription pooling ToS.
- **Drafted Public GitHub Reply:**
  > In Thermite v1 (`1.0.0-alpha.2`), the "per-rig login" pain is solved architecturally: runners are hardware-only and hold zero model credentials — every provider login/key lives centrally in Control's sealed store, and Control already supports pointing at any local/LAN OpenAI-compatible gateway or proxy via the **Custom OpenAI-compatible** (`local-openai`) provider.
  >
  > What's not built yet (tracked as `REQ-021` for post-1.0):
  > - Passing stable session/prompt-cache headers (`x-codex-*` / session IDs) through to custom gateways for higher cache hit rates.
  > - Optional plugin support for polling a proxy's quota/headroom API and surfacing pool status or throttling lanes accordingly.
  >
  > Note on docs: because pooling consumer subscriptions across machines can conflict with upstream provider Terms of Service, we'll keep official docs focused on generic OpenAI/Anthropic-compatible gateways and BYOK proxies. Keeping open for `REQ-021` / plugin follow-up.

---

#### Issue `#23` — A waiting win the champion moved past: close it when a champion has its change, ask for an approval when none does

- **Metadata:** `@shadowcodex` · `2026-10-25` (updated `2026-11-03`) · [Issue #23](https://github.com/iammrduncan/thermite/issues/23)
- **Disposition:** `Still Applicable (Actionable)` *(**LIVE `P1` LINEAGE INTEGRITY GAP — UNMET `REQ-008`!**)*
- **Live `main` (`02a0db52`) Evidence:**
  1. `case "attempt.promoted"` (`packages/core/src/machine/reduce.ts:2513-2566`) and `packages/control/src/runtime.ts:8303-8340` **never** sweep waiting/held attempts or open `audit_hold`/`approval` needs with `git merge-base --is-ancestor` or `git apply --reverse --check` (zero `promotion_superseded` events anywhere in `packages/`).
  2. `promotions.approve` (`packages/control/src/door/handlers.ts:6036-6070`) checks `judgeEpoch`, `pendingNeedId`, and `pendingAudits`, **but never verifies** that `a.parentId` / `a.baseCommitRef` descends from the current champion — approving a stale waiting win can directly overwrite `championAttemptId` and silently drop intermediate champions!
  3. `packages/ui/src/app/api.ts:1440-1449` renders static `Approve` / `Decline` without warning that the champion moved on, and `needs.resolve` (`reduce.ts:3187-3209`) never rebases + re-screens stale approved wins against the current champion.
- **Core v1 Tenet Check & Action Plan (`P1` · `Feature / Plugin` citing `REQ-008` · `M` · Core):** Dedicated Gate 1–5 phase doc + commit-pinned Needs UX mockup (Gate 4). Git ancestry & reverse-apply checks run strictly inside Control's `worktree.ts` (Tenet #5), feeding deterministic events (`attempt.superseded` / `need.resolved`) into Sans-I/O `reduce.ts` (Tenet #4), enforcing descendant-only direct promotion and rebase+re-screen on stale approval across `CORE_ACTIONS` (Tenet #1) and Magnesium UI (Tenets #2/#6).
- **Drafted Public GitHub Reply:**
  > Verified against v1 (`1.0.0-alpha.2`): this is still applicable and is a `P1` Core gap under `REQ-008`.
  >
  > Today, `attempt.promoted` does not sweep waiting/held wins to check whether the new champion already contains their commit (`merge-base --is-ancestor`) or diff (`git apply --reverse --check`), and `promotions.approve` checks judge epoch but not champion ancestry — nor does the Needs card explain re-screening/porting when the champion has moved on.
  >
  > Keeping open as a `P1` Core phase to enforce strict champion lineage integrity, auto-close superseded waiting wins deterministically in Git, and update the approval flow/UI for stale-champion wins.

---

#### Issue `#21` — Add a small app-level assistant agent for campaigns and runs

- **Metadata:** `@shadowcodex` · `2026-10-25` (updated `2026-11-03`) · [Issue #21](https://github.com/iammrduncan/thermite/issues/21)
- **Disposition:** `Partially Fixed in v1` *(3 of 4 capabilities shipped via bundled `thermy` plugin; only "File GitHub issues" remains)*
- **Live `main` (`02a0db52`) Evidence:** Shipped via `REQ-140`–`REQ-153` ([`_completed/thermy.md`](thermy.md), [`_completed/thermy-context.md`](thermy-context.md), [`_completed/new-campaign-v3.md`](new-campaign-v3.md)): bundled `packages/control/src/plugins/thermy/` provides Morning Desk Home (`home.main`), Inbox, Workbench, `⌘J` corner (`shell.corner`), Guided Campaign Studio (`campaign.guided`), 7 offline `$skill` playbooks (`skills.ts:6-14`), read-only Door tools (`callerGrant ∩ thermyGrant`), and offline searchable v1 docs (`docs-index.ts`). **Gap:** zero GitHub issue-drafting skill/tool in `packages/control/src/plugins/thermy/`.
- **Core v1 Tenet Check & Action Plan (`P3` · `Feature / Plugin` · `S` · Bundled `thermy` plugin):** Add a `$bug-report` skill (`packages/control/src/plugins/thermy/skills/bug-report/SKILL.md`) that gathers scrubbed diagnostics (stripping private IPs/hostnames/secrets per Public Repo Security Rules) and produces a pre-filled `github.com/iammrduncan/thermite/issues/new` link or markdown draft upon user confirmation (zero unattended GitHub write tokens, zero Core edits per Tenets #3/#5).
- **Drafted Public GitHub Reply:**
  > Most of this shipped in v1 (`1.0.0-alpha.2`) as **Thermy** (`packages/control/src/plugins/thermy`), Thermite Control's built-in assistant plugin:
  > - **Troubleshooting:** Inspects runs, attempts, diffs, logs, artifacts, needs, and compute machines via read-only Door tools (`callerGrant ∩ thermyGrant`) and bundled playbooks (`$inspect-run`, `$goal-diagnosis`, `$experiment-review`, `$compute-triage`), accessible from Home, Inbox, Workbench, and the `⌘J` contextual corner.
  > - **Define & start campaigns:** Guided Campaign Studio inspects repos (`campaigns.inspect_repo`), validates live YAML drafts (`thermite_campaign_draft_update`), and launches runs after explicit confirmation.
  > - **App-level help:** Offline searchable v1 documentation (`thermite_docs_search`/`read`) and `$template-guide` / `$kb-research` playbooks.
  >
  > The only piece from the original list not built yet is **filing GitHub issues** — we can add a safe `$bug-report` skill that gathers scrubbed diagnostics and prepares a pre-filled public-safe GitHub issue draft/link (so no private lab details ever leak automatically). Let us know if you'd like to keep this open for that skill or close it and track `$bug-report` separately!

---

#### Issue `#20` — Split experiments into worker and judge queues, with worker measurements shown in the judge queue

- **Metadata:** `@shadowcodex` · `2026-10-25` (updated `2026-11-03`) · [Issue #20](https://github.com/iammrduncan/thermite/issues/20)
- **Disposition:** `Partially Fixed in v1`
- **Live `main` (`02a0db52`) Evidence:**
  - **Already in v1 (`REQ-094`, `REQ-111`–`REQ-115`):** Workers pull from the Priority Idea Queue (`ideas.*` + `IdeaQueuePanel` at `RunView.tsx:2980-3320`), self-measure via `run_experiment` recording `LaneLastPreview` (`types.ts:214-249`, `RunSummaryViews.tsx:371, 631-634`), and submit asynchronously (`req.asyncJudge`, `runtime.ts:7415-7432`) to dedicated Judge pools.
  - **Still missing (`REQ-012`):** (1) No inspectable, manually prioritizable **Judge Queue** (`attempts.prioritize` absent; submitted attempts spawn immediately into an unordered `inFlightJudges` Set contending FIFO on runner slots at `worker.ts:1083-1121`), and (2) `AttemptState` (`state.ts:185-208`) does not snapshot `workerPreview` at submission time, so worker measurements are overwritten on the lane's next WIP turn instead of staying visible in the Judge queue.
- **Core v1 Tenet Check & Action Plan (`P2` · `Feature / Plugin` citing `REQ-012`, `REQ-111` · `M` · Core):** Dedicated Gate 1–5 phase doc + Inspector Queue UI mockup (Gate 4). Snapshot `workerPreview` + `judgePriority` on `attempt.submitted` (Tenet #4), add `attempts.prioritize` in `CORE_ACTIONS` (Tenet #1), dispatch Judges from an explicit priority queue in `runtime.ts`/`scheduler.ts`, and label worker preview metrics strictly as unverified preview (Tenet #5).
- **Drafted Public GitHub Reply:**
  > Partially addressed in v1 (`1.0.0-alpha.2`): workers now pull from a dedicated **Priority Idea Queue** (`ideas.*` with manual reprioritization), verify changes on worker pools via `run_experiment` (recording `lastPreview` metrics on active lanes), and submit asynchronously to dedicated Judge pools.
  >
  > Two pieces from this issue are still missing:
  > 1. Persisting each attempt's worker self-measurements (`workerPreview`) onto the submitted attempt record so they stay visible while awaiting the Judge.
  > 2. A true **Judge Queue** with manual **Prioritize to top** (`attempts.prioritize` across REST/MCP/CLI/UI) instead of immediate unordered dispatch into `inFlightJudges`.
  >
  > Keeping open as a `P2` Core enhancement (`REQ-012`).

---

### 3.3 Master Ledger & Detailed Audit: All 7 Outside-Contributor PRs

Maintainer audit following Thermite's contribution workflow: every outside PR is treated strictly as untrusted data and engineering inspiration (never as the contract), verified directly against live `main` (`02a0db52`) and the 7 Core v1 Tenets. When rebuilt cleanly on `main`, every credited contributor gets their verified GitHub no-reply `Co-authored-by:` trailer (never copying personal emails from contributor commits), plus changelog and release-notes credit.

#### Verified GitHub No-Reply Attribution Reference

- `@ThePotatoLordsLaboratory` (`#136`, `#109`): `Co-authored-by: ThePotatoLordsLaboratory <276334316+ThePotatoLordsLaboratory@users.noreply.github.com>`
- `@Mahdi3Bani` (`#118`, `#117`, `#114`): `Co-authored-by: Mahdi Bani <98616910+Mahdi3Bani@users.noreply.github.com>`
- `@paulobrien` (`#103`, `#101`): `Co-authored-by: paulobrien <2796401+paulobrien@users.noreply.github.com>`

#### Master Ledger (7 Contributor PRs)

| PR | Title | Author | Base Era | Disposition | Wave / Priority | Linked Issue / `REQ-*` |
| ---: | --- | --- | --- | --- | --- | --- |
| [#136](https://github.com/iammrduncan/thermite/pull/136) | `feat(plugins): add theme-black-glass with a live thermite burn` | `@ThePotatoLordsLaboratory` | Pre-cutover `v1` (`CONFLICTING`) | `Hold / Needs Owner Decision` | Wave 3 / Gate 5 policy call | `REQ-039`, `REQ-043` |
| [#118](https://github.com/iammrduncan/thermite/pull/118) | `A backup with the bus stopped writes nothing, and says to start the bus` | `@Mahdi3Bani` | v0.2.4 (`CONFLICTING`) | `Close — Obsolete / Superseded by v1` | Wave 0 | `REQ-001` |
| [#117](https://github.com/iammrduncan/thermite/pull/117) | `A stopped trial says why it stopped, not that its worker was killed` | `@Mahdi3Bani` | v0.2.4 (`CONFLICTING`) | `Take (Rebuild Cleanly in v1 + Credit)` | Wave 1 / `P1` | `REQ-005` |
| [#114](https://github.com/iammrduncan/thermite/pull/114) | `The sign-in page says when a token doesn't sign in, and trims a pasted token` | `@Mahdi3Bani` | v0.2.4 (`CONFLICTING`) | `Close — Already Fixed in v1` | Wave 0 | `REQ-002`, `REQ-034` |
| [#109](https://github.com/iammrduncan/thermite/pull/109) | `Add native Gemini API keys, shared spend caps and provider removal` | `@ThePotatoLordsLaboratory` | v0.2.4 (`CONFLICTING`) | `Take (Rebuild Cleanly in v1 + Credit)` | Wave 1 (`Slice A`, `P1`) + Wave 2 (`Slices B+C`, `P2`) | `#104`, `REQ-006`, `REQ-015`, `REQ-016` |
| [#103](https://github.com/iammrduncan/thermite/pull/103) | `Fix OpenCode Go model discovery and sessions` | `@paulobrien` | v0.2.4 (`CONFLICTING`) | `Take (Rebuild Cleanly in v1 + Credit)` | Wave 1 / `P1` | `#102`, `REQ-006`, `REQ-021` |
| [#101](https://github.com/iammrduncan/thermite/pull/101) | `Fix OpenAI GPT-6 tool calls over Responses` | `@paulobrien` | v0.2.4 (`CONFLICTING`) | `Take (Rebuild Cleanly in v1 + Credit)` | Wave 1 / `P1` | `#100`, `REQ-016` |

---

#### PR `#136` — `feat(plugins): add theme-black-glass with a live thermite burn`

- **Author:** `@ThePotatoLordsLaboratory` (`2026-12-22`, 19 files, `+1,809 / -9`, `baseRefName: v1`, `CONFLICTING` on `main`) · [PR #136](https://github.com/iammrduncan/thermite/pull/136)
- **Disposition:** `Hold / Needs Owner Decision` *(if Gate 5 approves JS-backed themes, transition to `Take / Adapt Direct v1 PR` rebased cleanly onto `main`)*
- **Co-authored-by (if taken):** `Co-authored-by: ThePotatoLordsLaboratory <276334316+ThePotatoLordsLaboratory@users.noreply.github.com>`
- **Diff & Safety Audit:** Adds `plugins/theme-black-glass/` with `plugin.json` (`category: "theme"`, `control: "./src/index.ts"`, `uiEntry`, `css`), `theme.css` (348 LOC, bumps `--font-weight-normal: 500`, `--weight-medium: 700`, `--font-weight-bold: 850`), `src/index.ts` (31 LOC serving `/ui.js` & `/burn.mjs` with `{ auth: "public" }`), `ui/client.mjs` (92 LOC observing `data-theme`/`data-ui-style`, injecting `document.adoptedStyleSheets`, mounting `<canvas>`), `ui/burn.mjs` (935 LOC zero-dep WebGL2 Stable Fluids + 8,000 particles + ACES bloom with adaptive downscaling, `<15 fps` freeze, `prefers-reduced-motion` freeze, `WEBGL_lose_context`), WCAG contrast tests (223 LOC), `CREDITS.md` entries (Stam, Narkowicz, Collet), and binary `preview.webp`. Zero network calls, zero `eval`/`innerHTML`, zero env reads.
- **Live `main` (`02a0db52`) Evidence & Core v1 Tenet Check:**
  1. **Theme contract policy shift (Tenet #3 & Tenet #6):** All 4 existing bundled theme packs (`theme-{cobalt,dracula,high-contrast,slate}`) are strictly CSS-only (`0` JS, `0` DB schemas), and `SetupView.tsx:4230`, `plugins/README.md:86`, [`author-a-plugin.md`](../../../../how-to/author-a-plugin.md), [`manage-plugins-and-themes.md`](../../../../how-to/manage-plugins-and-themes.md), and [`design-plan.md`](../../design-plan.md) promise *"Theme plugins are pure CSS tokens with zero JavaScript."* Declaring `"control": "./src/index.ts"` also causes `loader.ts:865` to create an empty `plugin_theme_black_glass` PG schema on enable, and `ui/client.mjs:13-27` injects raw `text-shadow` / `.text-background` rules via `adoptedStyleSheets` outside `theme-css.ts` token validation.
  2. **Disable-time leak (`packages/ui/src/App.tsx:690-695`):** `unregisterPlugin(name)` (`plugin-bridge.ts:729`) clears tabs/slots but does not call a module disposer, leaking the `MutationObserver`, `matchMedia` listeners, and `CSSStyleSheet` until page reload.
  3. **Benchmark GPU contention & untested browsers:** Continuous WebGL2 simulation on a workstation hosting a local GPU runner can distort benchmarks (documented honestly in the PR's `README.md`), and only Chromium software rendering was tested — real GPU, Firefox, and Safari remain unchecked.
  4. **Branch drift on `main`:** Edits deleted pre-cutover files (`docs/_site/public/plugins/registry.json`, `docs/v1-quickstart.md`), lacks the required `docs/manifest.json` `/plugins/theme-black-glass/` entry (`scripts/checks/docs.mjs:949`), adds a volatile directory count to `AGENTS.md`, and conflicts on registry test counts (`26 plugins [6 bundled]`).
- **Clean v1 Plan (if approved at Gate 5 — Wave 3, `Feature / Plugin`, `S`–`M`):** Rebase onto `main`, drop deleted pre-cutover files, register in `docs/manifest.json` + regenerate `plugins/registry.json`, add additive `registerCleanup(pluginName, fn)` to `packages/ui/src/app/plugin-bridge.ts`, inspect binary `preview.webp`, update Setup › Appearance copy cleanly, and verify on real GPU across Chromium/Firefox/Safari at `1440px`/`390px` Light & Dark.
- **Drafted Public GitHub Reply (updated per Gate 5 Decision #3 — Option B + Community Registry Direction):**
  > Thank you for the care you put into this, ThePotatoLordsLaboratory — the contrast verification math over white fire, the adaptive downscaling and `<15 fps` freeze guard, the `prefers-reduced-motion` / `prefers-reduced-transparency` handling, the explicit `CREDITS.md` entries, and the honest notes about GPU contention and untested browsers are all top-notch.
  >
  > We reviewed this and **we're open to optional JS/WebGL2 community themes** (adding a proper client-side `registerCleanup` disposer hook in `packages/ui/src/app/plugin-bridge.ts` so disabling a theme cleans up observers/listeners cleanly, plus an explicit `"Canvas / GPU effect"` indicator in Setup › Appearance).
  >
  > Longer term, our direction for community-submitted themes like `theme-black-glass` is for them to live in their own repository and be linked/listed in Control via the plugin registry rather than living permanently inside core `plugins/`. In the meantime, if you'd like to align this PR with `main` (which has since cut over to cleanroom v1; `v0.2.x` lives on `release/v0.2`), here is what changed on `main` since this branch was opened:
  >
  > 1. **Rebase onto `main`:** `docs/_site/` and `docs/v1-quickstart.md` were replaced by `packages/website/` and `docs/manifest.json` (which requires a `/plugins/theme-black-glass/` entry for in-repo plugins), and `thermy` landed as the 6th bundled Control plugin.
  > 2. **Clean disable & schema hygiene:** Hook into a client cleanup disposer when disabled (so the `MutationObserver` / `matchMedia` listeners / `adoptedStyleSheets` detach immediately without reload) and avoid provisioning an empty `plugin_theme_black_glass` PG schema if no DB state is used.
  > 3. **Browser & real-GPU verification:** Confirm WebGL2 backdrop performance on a real GPU across Chromium, Firefox, and Safari before landing.
  >
  > Let us know whether you'd prefer to host `theme-black-glass` in its own repo for community registry listing once external registry installs open up, or rebase this branch onto `main` as a community-submitted theme! Either way, full co-author/community credit is yours.

---

#### PR `#118` — `A backup with the bus stopped writes nothing, and says to start the bus`

- **Author:** `@Mahdi3Bani` (`2026-11-27`, 7 files, `+167 / -11`, v0.2.4, `CONFLICTING`) · [PR #118](https://github.com/iammrduncan/thermite/pull/118)
- **Disposition:** `Close — Obsolete / Superseded by v1` *(close in Wave 0)*
- **Co-authored-by (if optional `deploy/thermite` polish is later taken):** `Co-authored-by: Mahdi Bani <98616910+Mahdi3Bani@users.noreply.github.com>`
- **Live `main` (`02a0db52`) Evidence:** v1 eliminated v0.2's SQLite + NATS backup flow. PostgreSQL 18 is the sole durable state store (`thermite` + optional `thermy_fxbot`), so `thermite backup`/`restore` no longer connect to NATS. `deploy/thermite:632-646` streams `pg_dump` to a `0600` temp file and deletes it on non-zero exit before atomic `mv -f`; `packages/cli/src/ergonomic.ts:296-315` only writes `outPath` after `exitCode === 0`. *(Optional tiny follow-up polish: friendlier `db`-stopped message & staging both `thermite` + `thermy_fxbot` temp files before moving in `deploy/thermite:646-663`, plus updating stale NATS backup phrasing in [`requirements.md`](../../requirements.md) `REQ-001`.)*
- **Drafted Public GitHub Closing Comment:**
  > Thank you for catching this and writing such thorough tests for it, Mahdi3Bani! Leaving a `.partial` backup folder behind after a stopped-bus `ENOTFOUND` failure during an upgrade was a nasty paper cut in v0.2.
  >
  > Since this PR was opened, `main` has cut over to the cleanroom Thermite v1 architecture (with v0.2.x preserved on `release/v0.2`). In v1, PostgreSQL 18 is the single durable state store, so `thermite backup` and `thermite restore` (`deploy/thermite` and `packages/cli/src/ergonomic.ts`) no longer depend on NATS being up to snapshot streams, and backups write into a temporary file that is cleaned up on any failure before an atomic rename — so a stopped service can no longer leave a `.partial` folder behind.
  >
  > Because the v0.2 `src/cli/thermite/backup.ts` code path has been superseded by v1, we're closing this pull request. We'll keep your feedback in mind as we polish v1's preflight messaging when PostgreSQL itself is stopped during a manual backup. Thanks again for the clean repro and contribution!

---

#### PR `#117` — `A stopped trial says why it stopped, not that its worker was killed`

- **Author:** `@Mahdi3Bani` (`2026-11-25`, 13 files, `+176 / -34`, v0.2.4, `CONFLICTING`) · [PR #117](https://github.com/iammrduncan/thermite/pull/117)
- **Disposition:** `Take (Rebuild Cleanly in v1 + Credit)` *(Wave 1 · `P1` · `Fix` · `S`)*
- **Co-authored-by:** `Co-authored-by: Mahdi Bani <98616910+Mahdi3Bani@users.noreply.github.com>`
- **Live `main` (`02a0db52`) Evidence:** v0.2's Pi subprocess `SIGKILL` crash message is gone in v1 (`packages/harness-libfx` runs in-process), **but a real v1 echo exists (`REQ-005`):**
  1. `runtime.ts:8084` calls `stopRunLoop(ev.runId, ev.status)` dropping `ev.reason`.
  2. `packages/harness-libfx/src/harness.ts:708-711, 750, 758-760` emits `{ type: "turn_end", stopReason: "cancelled" }` dropping `turnOpts?.signal?.reason`.
  3. `scheduler.ts:5401-5418` (and research/advisor/bootstrap turns) throws generic `"Model turn stopped (cancelled)"`, causing `runtime.ts:7438` to persist `idea.released` with `"Model turn stopped (cancelled)"` (even though `reduce.ts:70` expects `"run_paused"` / `"control_restarted"`), `runtime.ts:3375-3376` to send generic `"run_stopped"`, and `scheduler.ts:6088-6094` to write `"Hill-climb measurement aborted (cancelled)"`.
- **Clean v1 Rebuild Plan (`Fix` · `S`, ~50–90 LOC + tests):** Propagate `AbortSignal.reason` into `turn_end` (`cancelReason`) in `packages/harness-libfx/src/harness.ts` (preserving prior provider errors when present), pass `ev.reason` through `stopRunLoop`, format canonical stop reasons (`run_paused`, `run_closed`, `control_shutdown`, `model_switch`, plus optional owner reason) into `idea.released`, `cancelJob`, `attempt.aborted`, and trace logs, and port the 5-cause + prior-error regression matrix to `packages/harness-libfx/tests/` and `packages/control/tests/`.
- **Drafted Public GitHub Reply:**
  > Thank you for this fix and the super clear stop-reason test matrix, Mahdi3Bani! Making an intentional pause or restart read like a worker `SIGKILL` crash was genuinely confusing in v0.2.
  >
  > `main` has since cut over to the cleanroom Thermite v1 codebase (`release/v0.2` preserves v0.2.x). v1 runs agents in-process via `@thermite/harness-libfx` (so v0.2's Pi subprocess `SIGKILL` warning is gone), **but** auditing your PR against live `main` caught a real v1 echo of the same bug: `harness-libfx` currently drops `AbortSignal.reason` on cancellation, so pausing, closing, or shutting down mid-turn still records generic `"Model turn stopped (cancelled)"` / `"run_stopped"` reasons on released ideas and aborted jobs instead of the actual stop cause.
  >
  > We plan to rebuild this cleanly in v1 (`packages/harness-libfx`, `packages/control/src/engine/scheduler.ts`, and `packages/control/src/runtime.ts`) — preserving your invariant that a prior provider error stays intact while deliberate stops record why they stopped — and credit you as co-author on the commit and changelog. We'll post back with the commit and release link once it ships (at which point we'll close this v0.2-based PR).

---

#### PR `#114` — `The sign-in page says when a token doesn't sign in, and trims a pasted token`

- **Author:** `@Mahdi3Bani` (`2026-11-24`, 7 files, `+73 / -19`, v0.2.4, `CONFLICTING`) · [PR #114](https://github.com/iammrduncan/thermite/pull/114)
- **Disposition:** `Close — Already Fixed in v1` *(close in Wave 0)*
- **Live `main` (`02a0db52`) Evidence:** v1 replaced v0.2's redirect-only admin-token HTML sign-in page with a React SPA username+password flow (`packages/ui/src/app/Onboarding.tsx:124-133, 199-235` calling `POST /v1/auth/login` and `/docs` Portal popover `packages/ui/src/portal/AuthBar.tsx:68-102, 207-219`). Invalid logins return HTTP `401` JSON rendered inline via `<M.FormError>` / `loginMsg` without silent reload. Owner usernames are trimmed client- and server-side (`Onboarding.tsx:127`, `packages/control/src/auth/index.ts:72, 81`), and Bearer grant tokens are trimmed on both server (`auth/index.ts:292-295`) and Portal UI (`portal/types.ts:174`). Passwords are intentionally untrimmed so spaces remain valid.
- **Drafted Public GitHub Closing Comment:**
  > Thank you for the clean fix and tests, Mahdi3Bani! Silent sign-in reloads and trailing-newline paste failures were frustrating onboarding rough edges in v0.2.
  >
  > Since this PR was opened, `main` cut over to the cleanroom Thermite v1 codebase (v0.2.x remains on `release/v0.2`). In v1, the old admin-token HTML sign-in page has been replaced by a username-and-password browser sign-in (`POST /v1/auth/login` + the React sign-in form and `/docs` Portal login popover) that displays auth failures inline directly in the form rather than silently redirecting, trims pasted usernames, and trims Bearer grant tokens on both the client and server (`packages/control/src/auth/index.ts`, `packages/ui/src/app/Onboarding.tsx`, `packages/ui/src/portal/types.ts`).
  >
  > Because the v0.2 sign-in UX issues are already addressed in v1, we're closing this pull request. Thank you again for reporting and fixing this so cleanly!

---

#### PR `#109` — `Add native Gemini API keys, shared spend caps and provider removal`

- **Author:** `@ThePotatoLordsLaboratory` (`2026-11-16`, 6 commits, 63 files, `+6,333 / -73`, v0.2.4, `CONFLICTING`; linked to `#104`) · [PR #109](https://github.com/iammrduncan/thermite/pull/109)
- **Disposition:** `Take (Rebuild Cleanly in v1 + Credit)` *(decomposed into 3 focused v1 slices matching `REQ-006` and `REQ-015`)*
- **Co-authored-by:** `Co-authored-by: ThePotatoLordsLaboratory <276334316+ThePotatoLordsLaboratory@users.noreply.github.com>`
- **Live `main` (`02a0db52`) Evidence & Core v1 Tenet Check:**
  - **Already solved structurally in v1:** Thin runners (`packages/runner`) never receive model keys, and `packages/control/src/secrets.ts:40-78` seals each provider in its own AES-256-GCM row with per-scope AAD so one corrupt secret cannot block unrelated providers.
  - **3 real v1 gaps remaining:**
    1. **Slice A (`P1` · `Change` · `S` · Wave 1):** `packages/control/src/providers/store.ts:303-309` (`removeProvider`) runs 3 sequential deletes outside `sql.begin(...)` and never checks whether active/paused runs, saved campaigns, or Thermy reference `providerId` (`rest.ts:1745-1758`, `SetupView.tsx:771-777`).
    2. **Slice B (`P2` · `Feature` · `M` · Wave 2):** `providers-registry.json:83-90` routes `google` through the OpenAI-compatible endpoint (`apiShape: "openai_chat"`) via `libfx@0.0.18`'s generic `openai-chat-completions` adapter, which lacks native Gemini `generateContent` transport and drops `thought_signature` across multi-turn tool calls (unlike `anthropic-shim.ts:50-61, 168-178`).
    3. **Slice C (`P2` · `Phase / Feature` · `L` · Wave 2, paired with `#104`):** No workspace/provider-level shared monthly spend ceiling with atomic `FOR UPDATE` pre-dispatch reservation, post-call settlement, conservative unknown-usage retention, persistence across key rotation/deletion, and zero silent paid fallback. **Core v1 Tenet adjustments:** must be **strictly optional / opt-in** (Tenet #7 / `DROP-08`, not mandatory as in `#109`), **provider-agnostic** across all providers (not Gemini-only), stored in additive PG 18 tables (Tenet #3), and declared in `CORE_ACTIONS` across REST/MCP/CLI/UI (Tenets #1/#2).
- **Drafted Public GitHub Reply:**
  > Thank you for the extraordinary depth of engineering and defensive design in this PR, ThePotatoLordsLaboratory — especially the atomic reserve-before-dispatch ledger semantics, the careful handling of unknown/cancelled usage and raised rates, the no-redirect upstream boundary, and catching the mismatch where Providers could offer Delete on an in-use provider.
  >
  > Since this PR was opened, `main` cut over to the cleanroom Thermite v1 architecture (v0.2.x is preserved on `release/v0.2`). Some parts of the v0.2 problem are now solved structurally in v1: thin hardware runners never receive model keys (all agent model calls run on Control), and each provider's credentials live in an isolated AES-256-GCM row (`packages/control/src/secrets.ts`) so one damaged secret cannot affect other providers.
  >
  > However, auditing this PR against live `main` confirmed three real gaps that still belong in v1 (tracked under `REQ-006` and `REQ-015`, alongside #104):
  >
  > 1. **Usage-aware, transactional provider removal:** `DELETE /v1/providers/:providerId` currently deletes without naming active runs/campaigns referencing the provider or wrapping its cleanup in a single transaction.
  > 2. **Native Gemini tool/thought-signature transport:** `packages/harness-libfx` currently calls Gemini through its OpenAI-compatible endpoint without preserving `thought_signature` items across multi-turn tool calls.
  > 3. **Optional shared provider spend ceilings:** v1 currently has per-run `limits.maxSpendUsd`, not an atomic workspace/provider monthly spend ceiling shared across all roles and runs. In v1 we'll build this as a provider-agnostic, strictly **optional** (opt-in) PostgreSQL-backed ledger exposed across REST, MCP, CLI, and UI (`CORE_ACTIONS`) rather than a Gemini-only mandatory cap.
  >
  > Because PR #109 targets v0.2's rig/supervisor/SQLite architecture (63 files), we'll rebuild these three pieces cleanly in v1 as separate focused changes and credit you as co-author on them. Once they're tracked/shipped on `main`, we'll link the commits and close out this v0.2 PR.

---

#### PR `#103` — `Fix OpenCode Go model discovery and sessions`

- **Author:** `@paulobrien` (`2026-11-14`, 3 commits, 26 files, `+436 / -16`, v0.2.4, `CONFLICTING`; linked to `#102`) · [PR #103](https://github.com/iammrduncan/thermite/pull/103)
- **Disposition:** `Take (Rebuild Cleanly in v1 + Credit)` *(Wave 1 · `P1` — `#102` was closed `"fixed in v1"` prematurely!)*
- **Co-authored-by:** `Co-authored-by: paulobrien <2796401+paulobrien@users.noreply.github.com>`
- **Live `main` (`02a0db52`) Evidence:**
  1. `packages/control/src/providers/providers-registry.json` has **no `opencode` / `opencode-go` entry**, even though `@iammrduncan/magnesium` already bundles `"opencode"` & `"opencode-go"` icons (`packages/design-system/src/providers/logos.ts:215-217`).
  2. `packages/control/src/providers/catalog.ts:203` probes `${base}/models` (404 on `https://opencode.ai/inference/go/openai/v1`) instead of `https://opencode.ai/inference/go/v1/models`, and `parseModels` (`:171`) ignores `m.limit?.context` / `m.limit?.output`.
  3. Neither `packages/harness-libfx/src/harness.ts:137-160` nor `packages/control/src/plugins/thermy/src/llm-bridge.ts:1069-1103` sends `x-opencode-session: <sessionId>`.
- **Clean v1 Rebuild Plan (`Change` citing `REQ-006`/`REQ-021` · `S`, ~60–90 LOC + tests):** Add `opencode-go` to `providers-registry.json`, map Go catalog URL & parse `limit.context` in `catalog.ts` (preserving `assertSafeProviderUrl` SSRF checks), attach `x-opencode-session: spec.sessionId` on `opencode.ai` requests in `harness-libfx` & Thermy's `llm-bridge.ts`, port regression tests, credit OpenCode Go in [`CREDITS.md`](../../../../../CREDITS.md) and `@paulobrien` as co-author, and update `#102` once shipped.
- **Drafted Public GitHub Reply:**
  > Thank you for investigating this thoroughly and confirming the live OpenCode Go catalog and session behavior, paulobrien!
  >
  > We audited this PR directly against `main` (which has now cut over to the cleanroom Thermite v1 codebase; v0.2.x lives on `release/v0.2`), and caught an important gap: even though #102 was closed earlier as fixed in v1, live `main` does **not** yet wire up OpenCode Go's separate `/inference/go/v1/models` catalog endpoint, `limit.context` parsing, or per-conversation `x-opencode-session` headers in `@thermite/harness-libfx` (though the `opencode-go` provider icon is already in the design system).
  >
  > Because v1 runs agents in-process via `@thermite/harness-libfx` (without v0.2's local rig model proxy or Pi/OpenCode CLI env plumbing), the v1 implementation is much smaller and cleaner: adding `opencode-go` to `providers-registry.json`, handling the Go catalog URL and `limit.context` in `packages/control/src/providers/catalog.ts`, and sending `x-opencode-session` per session in `packages/harness-libfx` (and Thermy's bridge). We'll rebuild this cleanly on `main` with your test cases and credit you as co-author, then post the commit/release link here and close out this v0.2 PR.

---

#### PR `#101` — `Fix OpenAI GPT-6 tool calls over Responses`

- **Author:** `@paulobrien` (`2026-11-14`, 1 commit, 21 files, `+426 / -33`, v0.2.4, `CONFLICTING`; linked to `#100`) · [PR #101](https://github.com/iammrduncan/thermite/pull/101)
- **Disposition:** `Take (Rebuild Cleanly in v1 + Credit)` *(Wave 1 · `P1` — `#100` was closed `"fixed in v1"` prematurely!)*
- **Co-authored-by:** `Co-authored-by: paulobrien <2796401+paulobrien@users.noreply.github.com>`
- **Live `main` (`02a0db52`) Evidence:**
  1. `providers-registry.json:67-73` omits `apiShape` on `openai` (defaulting to `"openai_chat"` at `catalog.ts:51`).
  2. `packages/harness-libfx/src/harness.ts:137-160, 551-558` sends every API-key provider — even one saved with `apiShape: "openai_responses"` — through `libfx@0.0.18`'s custom provider (`node_modules/libfx/custom-provider.js:34, 123-125`), which hardcodes `/chat/completions`. `buildRouteFetch` wraps only `"anthropic_messages"`.
  3. Only ChatGPT Plan (`codex`) and Thermy's `llm-bridge.ts:253-350` call `/responses` — and even Thermy's `translateChatToResponsesReq` (`:272-320`) drops opaque `reasoning` items (`encrypted_content` / `rs_*`) across tool turns. (Meanwhile `sse-usage.ts:60, 85, 88, 141` and `pricing.ts:109-150` already handle Responses usage & GPT-6 models.)
- **Clean v1 Rebuild Plan (`Fix`/`Change` citing `REQ-016` · `M`, ~200–280 LOC + tests):** Build `packages/harness-libfx/src/openai-responses-shim.ts` (mirroring `anthropic-shim.ts`) translating Chat Completions ↔ `POST <base>/responses` with `include: ["reasoning.encrypted_content"]`, `store: false`, and per-turn encrypted `reasoning` item caching/re-attachment before `function_call` items on tool continuations; wire in `harness.ts:137-160` for `apiShape === "openai_responses"` or direct `api.openai.com/v1` Responses-requiring models (preserving existing saved `openai` DB rows while keeping third-party OpenAI-compatible endpoints on Chat Completions); mirror reasoning-item preservation in Thermy's `llm-bridge.ts:272-320`; port `@paulobrien`'s continuation tests, credit as co-author, and update `#100` once shipped.
- **Drafted Public GitHub Reply:**
  > Thank you for diagnosing this and writing such crisp continuation tests for the Responses reasoning items, paulobrien!
  >
  > We audited this PR directly against `main` (now on the cleanroom Thermite v1 codebase; v0.2.x is preserved on `release/v0.2`), and found a real gap: even though #100 was closed earlier as fixed in v1, only ChatGPT Plan (`codex`) and Thermy's bridge currently route to `/responses` — direct OpenAI API-key providers in `@thermite/harness-libfx` (`packages/control/src/providers/providers-registry.json` + `packages/harness-libfx/src/harness.ts`) still go through `libfx`'s `/chat/completions` custom provider and do not yet translate `/responses` or preserve opaque reasoning items across tool turns.
  >
  > We'll rebuild this cleanly in v1 by adding an OpenAI Responses fetch shim in `packages/harness-libfx` (mirroring our existing `anthropic-shim.ts`, including per-turn encrypted reasoning-item preservation for tool continuations and keeping third-party OpenAI-compatible endpoints on Chat Completions) and porting your regression cases. We'll credit you as co-author on the commit and changelog, and update here with the commit/release link once it ships before closing this v0.2 PR.

---

### 3.4 Master Ledger & Detailed Audit: All 9 Dependabot PRs & `.github/dependabot.yml`

All 9 open Dependabot PRs are currently parked at `ci/approval: WAITING` (zero test, lint, typecheck, website, or Docker jobs have run). Both active npm PRs (`#147`, `#146`) are based on multi-arch lockfile commit `d9412b3f` and preserve all **49/49** restored non-`x64` optional native packages — **however**, both exhibit two lockfile hygiene defects (stripping 47 `dev`/`devOptional` flags on `@img/sharp-*` & `@typescript/typescript-*`, and writing caret ranges in `package-lock.json` for exact-pinned `packages/website` deps), and `#147` introduces an ARM64 Docker build regression via nested `libfx@0.0.21`.

#### Master Ledger (9 Dependabot PRs)

| PR | Title (short) | Era / Surface | Mergeable / CI | Multi-Arch 49 Pkgs | Disposition |
| ---: | --- | --- | --- | --- | --- |
| [#147](https://github.com/iammrduncan/thermite/pull/147) | `minor-and-patch` (22 npm updates in `/`) | Active v1 (`d9412b3f`) | `MERGEABLE` (`BEHIND`) · `ci/approval: WAITING` | 49/49 preserved; **BLOCKER:** nested `libfx@0.0.21` breaks `arm64` Docker + 47 stripped `dev` flags | `Rebase / Re-verify Lockfile Before Merge` *(fast-track `ws@8.23.4` standalone first)* |
| [#146](https://github.com/iammrduncan/thermite/pull/146) | `@astrojs/starlight` `0.42.10 -> 0.43.4` | Active v1 (`d9412b3f`) | `MERGEABLE` (`BEHIND`) · `ci/approval: WAITING` | 49/49 preserved; 47 stripped `dev` flags + `^0.43.4` lockfile drift | `Hold / Major or Breaking Review` *(inspect `scopedStyleStrategy: "attribute"`)* |
| [#137](https://github.com/iammrduncan/thermite/pull/137) | `actions/setup-node` `7.1.0 -> 7.2.0` | Active v1 (`02a0db52`) | `MERGEABLE` (`BLOCKED`) · `ci/approval: WAITING` | N/A (workflows only) | `Merge (Safe)` *(after approving CI gate & green run)* |
| [#145](https://github.com/iammrduncan/thermite/pull/145) | `postcss-selector-parser` `7.1.7 -> 7.2.1` (`/docs/_site`) | Pre-cutover v0.2 | `CONFLICTING` / `DIRTY` · `WAITING` | N/A (deleted file) | `Close — Obsolete (v0.2 / /docs/_site deleted)` |
| [#144](https://github.com/iammrduncan/thermite/pull/144) | `parse5` + `hast-util-*` (`/docs/_site`) | Pre-cutover v0.2 | `CONFLICTING` / `DIRTY` · `WAITING` | N/A (deleted file) | `Close — Obsolete (v0.2 / /docs/_site deleted)` |
| [#143](https://github.com/iammrduncan/thermite/pull/143) | `hono` `4.13.16 -> 4.13.28` (v0.2 root) | Pre-cutover v0.2 | `CONFLICTING` / `DIRTY` · `WAITING` | N/A (v0.2 lockfile) | `Close — Obsolete (v0.2 / /docs/_site deleted)` |
| [#142](https://github.com/iammrduncan/thermite/pull/142) | `es-toolkit` `1.52.0 -> 1.54.0` (`/docs/_site`) | Pre-cutover v0.2 | `CONFLICTING` / `DIRTY` · `WAITING` | N/A (deleted file) | `Close — Obsolete (v0.2 / /docs/_site deleted)` |
| [#140](https://github.com/iammrduncan/thermite/pull/140) | `mermaid` `12.3.0 -> 13.0.0` (`/docs/_site`) | Pre-cutover v0.2 | `CONFLICTING` / `DIRTY` · `WAITING` | N/A (deleted file) | `Close — Obsolete (v0.2 / /docs/_site deleted)` |
| [#138](https://github.com/iammrduncan/thermite/pull/138) | `minor-and-patch` (7 updates in `/docs/_site`) | Pre-cutover v0.2 | `CONFLICTING` / `DIRTY` · `WAITING` | N/A (deleted files) | `Close — Obsolete (v0.2 / /docs/_site deleted)` |

#### Detailed Active Dependabot PR Findings

1. **PR `#137` (`actions/setup-node` `7.1.0 -> 7.2.0`) — `Merge (Safe)`:** Updates all 3 workflow references (`.github/workflows/ci.yml` lines 40 & 85, `release.yml` line 68) from `949feb2413d6458794dcd2491c4babbbce0c15c1` to `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`. Verified via GitHub API that upstream tag `v7.2.0` resolves directly to `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`. Zero lockfile changes, fully compatible with pinned Node `22.23.4`.
   - *Draft action note:* *"Verified SHA `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` matches upstream tag `actions/setup-node@v7.2.0` across all three workflow references (`ci.yml`, `release.yml`). Approving the `ci` workflow gate; safe to merge once checks pass."*
2. **PR `#147` (`minor-and-patch`, 22 npm bumps across root + 7 workspaces) — `Rebase / Re-verify Lockfile Before Merge`:**
   - **Urgent public security fix inside `#147`:** `ws` `8.23.1 -> 8.23.4` (`packages/control`, `packages/runner`) fixes 4 public remote DoS advisories (`GHSA-8862-65x6-997w`, `GHSA-25qv-j4h4-x525`, `GHSA-rx28-c24h-x234`, `GHSA-w7p6-25gg-jppr`). Fast-track `ws@8.23.4` standalone in Wave 0 (also raising the `^8.23.4` floor in `deploy/signal/package.json` and `plugins/p2p-webrtc/package.json`).
   - **CRITICAL `linux/arm64` Docker blocker (`libfx` `0.0.18 -> 0.0.21`):** Because `@iammrduncan/fxbot-sdk@0.18.0` pins `libfx@0.0.18`, bumping `packages/harness-libfx` to `0.0.21` creates 5 nested `packages/harness-libfx/node_modules/{libfx,@libfx/libfx-*}@0.0.21` entries (`main` has `0`). In `deploy/Dockerfile`, stage `runtime` copies `/app/node_modules` from target-arch `deps` (line 78) **but copies `/app/packages/harness-libfx` from `$BUILDPLATFORM` (`amd64`) `builder` (line 83)** — shipping `@libfx/libfx-linux-x64-gnu` inside `linux/arm64` containers! Additionally, `packages/harness-libfx/src/guards.ts:16` hardcodes `LIBFX_PIN = "0.0.18"` and `libfx` `0.0.19`–`0.0.21` contain breaking changes (`turn.steer()` inside tools, `agent.close()` invalidation, Anthropic default max tokens `4096 -> 16384`).
   - **Other bumps requiring verification once rebased:** `typescript` (`7.0.2 -> 7.1.2`), `@biomejs/biome` (`2.6.6 -> 2.6.12`), `postgres` (`4.1.1 -> 4.3.0`), `radix-ui` (`1.8.1 -> 1.9.1`), `lucide-react` (`1.82.0 -> 1.95.0` — check `packages/design-system/src/vite/lucide-icons.ts`), `@vitejs/plugin-react` (`6.3.0 -> 6.4.0`), `streamdown` (`2.8.1 -> 2.8.4`), `tw-animate-css` (`1.4.0 -> 1.5.0`), 5 `prosemirror-*` packages, `@electric-sql/pglite` (`0.6.1 -> 0.6.4`), `playwright-core` (`1.65.0 -> 1.66.1`), `@types/node` (`22.20.5 -> 22.20.8`), `@types/react` (`19.3.3 -> 19.3.4`), `@fontsource-variable/geist{,-mono}` (`5.3.0 -> 5.3.1`), `starlight-links-validator` (`0.27.0 -> 0.27.2`, lockfile drift `"^0.27.2"`).
   - **Lockfile `dev`/`devOptional` stripping:** Removes `"dev": true` from 27 `@img/sharp-*` entries and `"devOptional"`/`"dev"` from 20 `@typescript/typescript-*` entries; restore clean lockfile flags so `deploy/Dockerfile`'s `npm ci --omit=dev` does not inflate the runtime container image.
   - *Draft action note:* *"Hold direct merge until rebased and verified: (1) Keep `libfx` pinned at `0.0.18` until `@iammrduncan/fxbot-sdk` upgrades (nesting `packages/harness-libfx/node_modules/libfx@0.0.21` breaks `linux/arm64` Docker images via `deploy/Dockerfile:83` and drifts from `LIBFX_PIN = "0.0.18"`). (2) Regenerate `package-lock.json` on `main` preserving all 49 multi-arch optional native packages, clean `dev`/`devOptional` flags on `@img/sharp-*` / `@typescript/typescript-*`, and exact `"0.27.2"` on `starlight-links-validator`. (3) Fast-track `ws@8.23.4` standalone first for its 4 remote DoS fixes."*
3. **PR `#146` (`@astrojs/starlight` `0.42.10 -> 0.43.4`) — `Hold / Major or Breaking Review`:**
   - **Breaking change (`0.43.0`, `#4190`):** `scopedStyleStrategy` default switched from `"where"` to `"attribute"`. While Starlight core wraps rules in `@layer starlight.core` (and `packages/website/src/components/*.astro` has zero `<style>` blocks), third-party `starlight-page-actions/overrides/PageTitle.astro` uses unlayered `<style>` — raising specificity against `packages/website/src/styles/docs.css` overrides (`.page-title .actions-container`, `.action-button`, `.header:has(.main-links)`).
   - **Other `0.43.0` changes:** `ThemeProvider`/`ThemeSelect` refactor (inspected `Light.astro` & `ThemeSelect.astro` — minimal stubs that do not call `updatePickers()`, still verify 0 console errors), `i18next` `26.7.2 -> 27.2.16` (Node `>=22` satisfied), all 4 website Starlight plugins accept `0.43.4`, and same 47 stripped `dev`/`devOptional` flags + `"^0.43.4"` lockfile drift.
   - *Draft action note:* *"Holding for Starlight `0.43.0` breaking-change review (`scopedStyleStrategy` default `"where"` → `"attribute"`, `ThemeProvider`/`ThemeSelect` refactor, `i18next` v27). Before merging: rebase on `main` with clean lockfile metadata (`"0.43.4"` exact pin + preserved 49 multi-arch & `dev` flags), approve CI (`npm run check -- --all`), and visually inspect `/docs/` and `/api/` at `1440px` and `390px` (or set `scopedStyleStrategy: "where"` in `packages/website/astro.config.mjs` if `starlight-page-actions` overrides `docs.css`)."*

#### Detailed Pre-Cutover Obsolete Dependabot PRs (Close All 6 in Wave 0)

- **PR `#145`** (`postcss-selector-parser` `7.1.7 -> 7.2.1` in `/docs/_site`): `/docs/_site` deleted; `main` already runs `7.2.1`. *Draft close:* *"Closing as obsolete: `docs/_site/` was removed in the Thermite v1 cutover (replaced by `packages/website` and removed from `.github/dependabot.yml`). `main` already runs `postcss-selector-parser@7.2.1`."*
- **PR `#144`** (`parse5` + `hast-util-*` in `/docs/_site`): `/docs/_site` deleted; `main`'s root `package-lock.json` already ships `parse5@8.1.1`, `entities@9.0.0`, and `hast-util-from-html@2.1.0` (fixing `CVE-2026-133244` & `CVE-2026-133245`). *Draft close:* *"Closing as obsolete: `docs/_site/` was removed in the Thermite v1 cutover (replaced by `packages/website`). All `parse5@8.1.1` security fixes (`CVE-2026-133244`, `CVE-2026-133245`) are already present in `main`'s root `package-lock.json` (`parse5@8.1.1`, `entities@9.0.0`, `hast-util-from-html@2.1.0`)."*
- **PR `#143`** (`hono` `4.13.16 -> 4.13.28` on v0.2.4 root): `hono` was completely removed in v1 (`0` installs/imports on `main`; remove legacy `Hono` line in [`CREDITS.md`](../../../../../CREDITS.md) during cleanup). *Draft close:* *"Closing as obsolete: this PR targets pre-cutover `v0.2.4` `main`, and `hono` is no longer a dependency in Thermite v1 (zero installs/imports on `main`). Any future v0.2.x maintenance would target `release/v0.2` separately."*
- **PR `#142`** (`es-toolkit` `1.52.0 -> 1.54.0` in `/docs/_site`): `/docs/_site` deleted; `main` already ships `es-toolkit@1.54.0`. *Draft close:* *"Closing as obsolete: `docs/_site/` was removed in the Thermite v1 cutover, and `main` already ships `es-toolkit@1.54.0` in the root lockfile."*
- **PR `#140`** (`mermaid` `12.3.0 -> 13.0.0` in `/docs/_site`): `/docs/_site` deleted; `main` pins `mermaid@12.4.1` in `packages/ui` & `packages/website` (treat any future v1 `mermaid@13.x` PR as `Hold / Major or Breaking Review` given its ground-up rewrite). *Draft close:* *"Closing as obsolete: `docs/_site/` was removed in the Thermite v1 cutover (replaced by `packages/website`). If Dependabot opens a future `mermaid` 13.x PR against the v1 monorepo (`packages/ui` and `packages/website`), we will evaluate the v13 breaking rewrite there."*
- **PR `#138`** (`minor-and-patch`, 7 updates in `/docs/_site`): `/docs/_site` deleted; `astro@7.5.3` & `sharp@0.35.6` are already current/newer on `main`, `astro-mermaid`/`@astrojs/markdown-remark` are unused, and the font/validator bumps are covered by `#147`. *Draft close:* *"Closing as obsolete: `docs/_site/` was removed in the Thermite v1 cutover. On `main`, `astro` (`7.5.3`) and `sharp` (`0.35.6`) are already current, `astro-mermaid` / `@astrojs/markdown-remark` are unused, and the remaining font/validator updates are tracked in #147."*

#### `.github/dependabot.yml` Audit & Recommended Patch

Commit `50aac7af` already removed `/docs/_site` and `/web` cleanly. Recommended small patch in Wave 0:
1. Add `"libfx"` (and optionally `"@iammrduncan/fxbot-sdk"`) to `groups.minor-and-patch.exclude-patterns` so `0.0.x` breaking/coupled `libfx` bumps come alone like `@astrojs/starlight` and never stall weekly security patches like `ws@8.23.4`.
2. Drop the stale `(see docs/writing-docs.md)` comment on line 5 (no longer discusses Dependabot).
3. Harden `deploy/Dockerfile` so `builder` stage copies never carry `packages/*/node_modules` into `runtime` (and prune stale `origin/dependabot/*` branches + remove legacy `Hono` row in `CREDITS.md` once the 6 obsolete PRs close).

---

### 3.5 Proposed Multi-Wave Follow-On Plan (Waves 0–3)

| Wave | Scope & Items | Track(s) | Est. LOC / Effort | Gate 5 Prerequisite |
| --- | --- | --- | --- | --- |
| **Wave 0 — Immediate Triage & Hygiene** | Close 5 already-fixed/obsolete issues (`#99`, `#92`, `#40`, `#38`, `#94`); close 8 fixed/obsolete PRs (`#114`, `#118`, `#145`, `#144`, `#143`, `#142`, `#140`, `#138`); post status/credit updates on open issues & contributor PRs (`#101`, `#103`, `#109`, `#117`, `#136`); approve CI & merge `#137`; ship standalone **`ws@8.23.4`** security bump (+ `deploy/signal` & `plugins/p2p-webrtc` floor); patch `.github/dependabot.yml` (exclude `libfx`) + harden `deploy/Dockerfile` against nested `packages/*/node_modules`; clean stale `Hono` row in `CREDITS.md` + `REQ-001` NATS-backup wording. | Triage + `Fix` | `~60 LOC` (`S`) | Owner approves Wave 0 triage actions (Decision #1 & #2) |
| **Wave 1 — `P1` Core Bug & Parity Bundle** | **`#101`** (`openai-responses-shim.ts` + Thermy reasoning preservation, credit `@paulobrien`), **`#103`** (`opencode-go` catalog + `limit.context` + `x-opencode-session`, credit `@paulobrien`), **`#41` Part A** (`resolveEffectiveModelCostUsd` fallback for `api_key` + Anthropic 200k tier & 5m/1h cache-write split), **`#86`** (research `certaintyImproved`/`gradeImproved` high-water marks), **`#50.5`** (pause-aware `activeElapsedMs` for `maxDurationMs` + budget extension / resume), **`#23`** (strict champion lineage guard, Git supersession sweep, stale-approval rebase+re-screen), **`#121` + `#50.1`** (`attempt.judged` terminal guard, pause `cancel_job` durability, multi-block close regression test), **`#76.2`** (`idleCheck: strict \| advisory \| off` on CUDA/ROCm/Vulkan), **`#117`** (`AbortSignal.reason` propagation, credit `@Mahdi3Bani`), **`#109` Slice A** (transactional & in-use-aware provider removal, credit `@ThePotatoLordsLaboratory`). | `Fix` / `Change` (`#101`, `#103`, `#41`A, `#86`, `#121`, `#76.2`, `#117`, `#109`A) + mini-phase docs for `#50.5` & `#23` | `~1,100–1,500 LOC` across focused commits | Owner approves Wave 1 scope & sub-phase Gate 5s for `#23` / `#50.5` |
| **Wave 2 — Larger `P1`/`P2` Phases: Reliability, Judge, Steering & Ergonomics** | **`#37` + `#50.8`** (`P1`/`P2` — `runs.start` `fromChampion` + Judge-only quality reference & `maxTotalRegression`; scheduled after Wave 1 as a full API/state Gate 1–5 phase), **`#36`** (stackable `below_min_effect` gains), **`#104` + `#109` Slices B & C + `#41` Part B** (`#104` is `P1`, scheduled here because shared spend ceilings + route qualification require a full multi-table/API Gate 1–5 phase; includes native Gemini `thought_signature` shim, `providers.qualify_route`, optional provider-agnostic atomic shared spend ceilings, and custom `model_prices` & OpenRouter/`models.dev` price sync), **`#88`** (case-insensitive research IDs + `putUniquePath` guard), **`#105`** (cell weights + honest `memoryLimitEnforcement` capability/refusal + confirm threshold docs), **`#106`** (structured malformed metric JSON diagnostics), **`#107`** (dev queue-wait timeout, `PolicyGrant` promotion override, kit dev commands, directive length/KB ref), **`#108`** (Door `Idempotency-Key`, outer `cleanupReserveMs` + receipts, `machines.reconcile`), **`#91`** (Teacher round token budget, watermarked delta, per-round Run UI attribution), **`#76.3`** (per-provider model filtering), **`#20`** (persisted `workerPreview` + prioritizable Judge Queue), **`#29`** (hill-climb build-broken retry + `brokenCause`), **`#30`** (configurable idea queue cap + `replace_lowest`), remaining `#50` Core/Docs items (`50.2`, `50.3`, `50.10`–`50.12`, `50.17`, `50.21`, `50.23`, `50.25`), plus rebased `#147` (remaining 20 bumps) & visually checked `#146` (Starlight `0.43.4`). | `Fix` / `Change` + individual `Feature / Plugin` phase docs + commit-pinned mockups where visual | Phased across 4–5 small phases | Per-phase Gate 4 mockups + Gate 5 sign-offs |
| **Wave 3 — `P3` Dedicated Phases & Optional Plugins** | **`#47`** (durable `iopub` replay + `msg_id` dedup in bundled `notebooks` plugin), **`#39`** (`git-sync` public-repo push warning), **`#28`** (gateway session-header pass-through + optional proxy quota plugin), **`#21`** (`thermy` scrubbed `$bug-report` skill), **`#136`** (`plugins/theme-black-glass` if approved at Gate 5, with `registerCleanup` hook & multi-browser GPU test), **`#116`** (external connector/sandbox plugin if prioritized by owner), deferred `#50` items (`50.4` [`multi-step-hillclimb.md`](../multi-step-hillclimb.md), `50.14`–`50.16`, `50.18`–`50.20`). | `Feature / Plugin` | Individual plugin / phase bounds | Owner priority call & per-plugin Gate 5 sign-off |

**Not in this phase (cut line):** This Gate 1–4 audit document makes **zero** production code edits and **zero** GitHub mutations. If Wave 1 schedule is pressured, ship pure `Fix`/`Change` slices first (`#101`, `#103`, `#41`A, `#86`, `#121`, `#76.2`, `#117`, `#109`A) before the two mini-phases requiring new actions/UI (`#50.5`, `#23`).

---

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

All new follow-on capabilities proposed across Waves 1–3 will be declared once in `packages/core/src/api/actions.ts` (or `PluginApi.registerActions` for plugins) so REST, policy-filtered MCP, `ThermiteClient`, CLI, OpenAPI, `/v1/catalog.json`, `thermite_audit`, and [`api-mcp-cli.md`](../../../../reference/api-mcp-cli.md) stay in 100% parity:

| Proposed `ActionDef` / Extension | Wave · Origin | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- | --- |
| `runs.extend_budget` *(or `runs.add_hours`)* | Wave 1 · `#50.5` (`REQ-012`) | `POST /v1/runs/:runId/extend-budget` · `runs_extend_budget` · `thermite runs extend-budget` | `runs:write` | Yes *(with idempotency key)* |
| `promotions.approve` *(extended with ancestry guard & stale rebase/re-screen mode)* | Wave 1 · `#23` (`REQ-008`) | `POST /v1/runs/:runId/promotions/:attemptId/approve` *(existing)* | `promotions:approve` | Yes |
| `providers.list` / `DELETE /v1/providers/:providerId` *(extended with `inUseBy` & force/transactional guard)* | Wave 1 · `#109`A (`REQ-006`) | Existing `providers.list` + owner-session `DELETE /v1/providers/:providerId` | `settings:read` / owner-session credential route | Yes |
| `providers.qualify_route` | Wave 2 · `#104` (`REQ-006`) | `POST /v1/providers/:providerId/qualify` · `providers_qualify_route` · `thermite providers qualify-route` | `settings:write` *(reads/tests existing sealed key inside Control)* | Yes |
| `spend_limits.{list,upsert,delete}` *(optional shared provider ceilings)* | Wave 2 · `#104`, `#109`C (`REQ-015`) | `GET/PUT/DELETE /v1/spend-limits` · `spend_limits_*` · `thermite spend-limits ...` | `settings:read` / `settings:write` | Yes |
| `model_prices.{list,upsert,delete}` *(custom tiered & cache-write prices)* | Wave 2 · `#41` (`REQ-015`) | `GET/PUT/DELETE /v1/model-prices` · `model_prices_*` · `thermite model-prices ...` | `settings:read` / `settings:write` | Yes |
| `providers.update` & `providers.models` *(extended with `enabledModelIds` / `disabledModelIds` & `includeDisabled`)* | Wave 2 · `#76.3` (`REQ-006`) | Existing `PATCH /v1/providers/:providerId` & `GET /v1/providers/:providerId/models` | `settings:write` / `settings:read` | Yes |
| `runs.start` *(extended with `fromChampion`, `qualityReferenceRunId`/`Commit`)* | Wave 2 · `#37`, `#50.8` (`REQ-004`) | Existing `POST /v1/campaigns/:campaignId/runs` | `runs:write` | Yes *(with idempotency key)* |
| `runs.update_config` *(extended with `promotionPolicy`, `devQueueWaitMs`, `maxNoChampionMs`, `maxQueuedIdeas`, `queueOverflowPolicy`, `teacherRoundMaxTokens`)* | Wave 2 · `#107`, `#50.3`, `#30`, `#91` (`REQ-011`, `REQ-012`) | Existing `PATCH /v1/runs/:runId/config` | `runs:write` *(plus `promotions:approve` when loosening promotion policy)* | Yes |
| `attempts.prioritize` *(Judge Queue ordering + persisted `workerPreview` on `attempts.list`)* | Wave 2 · `#20` (`REQ-012`) | `POST /v1/runs/:runId/attempts/:attemptId/prioritize` · `attempts_prioritize` · `thermite attempts prioritize` | `runs:write` | Yes |
| `machines.reconcile` *(reconcile interrupted jobs & return itemized receipt)* | Wave 2 · `#108` (`REQ-025`, `REQ-033`) | `POST /v1/machines/:machineId/reconcile` · `machines_reconcile` · `thermite machines reconcile` | `machines:write` | Yes |
| Door `Idempotency-Key` middleware across mutating `ActionDef`s | Wave 2 · `#108` (`REQ-033`) | Header `Idempotency-Key` / MCP `idempotencyKey` | Caller-principal isolated | Yes |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) across every Door REST, MCP, and plugin route regardless of grant (Tenet #5). Inherited baseline references (`#37`), supersession Git ancestry checks (`#23`), and official Judge verdicts (`#20`, `#36`, `#50.17`, `#105`) execute exclusively inside Control/Judge paths outside worker worktrees. Composable `PolicyGrant` profiles (`autonomous_delegate`) retain 100% campaign autonomy without reintroducing `OWNER_ONLY_KINDS` (`DROP-02`); only credential ingestion/deletion remains inside the bounded `isOwnerSessionAuth` carve-out.

---

### Docs, Screenshots & Registries Impact

| Surface | Impact (`None` if N/A for this Gate 5 proposal; follow-on waves listed) |
| --- | --- |
| **Canonical Guides (`docs/`)** | **This proposal:** None. **Follow-on waves:** Update [`configure-models-and-providers.md`](../../../../how-to/configure-models-and-providers.md) (`#101`, `#103`, `#104`, `#41`, `#76.3`, `#28`), [`steer-and-edit-a-run.md`](../../../../how-to/steer-and-edit-a-run.md) (`#107`, `#50.5`, `#91`), [`review-attempts-ideas-and-holds.md`](../../../../how-to/review-attempts-ideas-and-holds.md) (`#23`, `#20`, `#36`, `#29`, `#30`), [`judging-and-statistics.md`](../../../../explanation/judging-and-statistics.md) (`#105`, `#50.17`, `#37`), [`configure-runtimes-and-artifacts.md`](../../../../how-to/configure-runtimes-and-artifacts.md) & [`troubleshoot.md`](../../../../how-to/troubleshoot.md) (`#50.23`, `#50.25`, `#76.2`, `#108`), [`security-and-isolation.md`](../../../../explanation/security-and-isolation.md) (`#108`), [`manage-plugins-and-themes.md`](../../../../how-to/manage-plugins-and-themes.md) (if `#136` approved), and [`backup-update-and-operate.md`](../../../../how-to/backup-update-and-operate.md) (optional `#118` note). |
| **Package & Plugin `README.md`s** | **Follow-on waves:** `plugins/device-{rocm,vulkan}/README.md` (`#76.2`, `#105`), `packages/control/src/plugins/notebooks/README.md` (`#47`), `packages/control/src/plugins/thermy/README.md` (`#21`), `plugins/theme-black-glass/README.md` + `plugins/README.md` (if `#136` approved). |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | **Follow-on waves:** Add `/plugins/theme-black-glass/` entry only if `#136` is approved in Wave 3. |
| **Screenshots (`docs/assets/screenshots/`)** | **This proposal:** None. **Follow-on waves:** Re-capture affected targets (`npm run docs:screenshots -- --filter <id>`) whenever Wave 2 visual phases modify documented Setup/Run/Compute screens. |
| **Registries & API Docs** | **Follow-on waves:** Run `npm run docs:generate` for every Wave 1–2 `CORE_ACTIONS` change; run `npm run registries:generate` if `#136` or new plugins ship; update [`CREDITS.md`](../../../../../CREDITS.md) for `#103` (OpenCode Go), `#136` (if taken), and remove stale `Hono` row (`#143`); update [`requirements.md`](../../requirements.md) statuses and `REQ-001` backup wording as each wave ships. |

---

## 4. Checklist (Gate 6)

**M1. Core logic / contract (per Wave 1–3 execution slice)**
- [ ] Failing-first repro tests written before code for every `Fix` (`#101`, `#103`, `#41`A, `#86`, `#121`, `#117`, `#88`, `#50.1`).
- [ ] Pure Sans-I/O reducer / pricing / policy / diagnostic tests pass in `< 1s` (`packages/core/tests/`, `packages/harness-libfx/tests/`).
- [ ] Unified `CORE_ACTIONS` parity verified across REST, policy-filtered MCP, `ThermiteClient`, and CLI (`packages/control/tests/api-parity-security.test.ts`).

**M2. Integration, UI, dependencies & docs**
- [ ] Wave 0 dependency security check: `ws@8.23.4` verified on Control/Runner/Signal/P2P, `package-lock.json` preserves all 49 multi-arch optional packages and clean `dev`/`devOptional` flags, and `deploy/Dockerfile` `linux/arm64` build verified free of `builder`-stage `packages/*/node_modules`.
- [ ] Visual Wave 2–3 slices pass Gate 4 commit-pinned real-app mockups (`npm run ui:mockup`) and real browser checks at `1440px` & `390px` in Light and Dark modes (0 console errors, 0 failed requests, 0 overflow).
- [ ] Full local pipeline passes: `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:generate -- --check`, `registries:generate -- --check`, `check:docs`, `test`, `build:ui`, `build:website`) + `node scripts/checks/public.mjs --untracked` (`0` hits).
- [ ] Every rebuilt contributor PR (`#101`, `#103`, `#109`, `#117`, and `#136` if approved) carries its verified GitHub no-reply `Co-authored-by:` trailer, `CHANGELOG.md` credit, and closing comment linking the shipped commit/release.
- [ ] Every adopted external work or dependency is recorded in [`CREDITS.md`](../../../../../CREDITS.md) and linked `REQ-NNN` statuses are updated in [`requirements.md`](../../requirements.md).

**Human checks (owner runs before closing waves / archiving phase doc)**
- [ ] Review and approve exact public GitHub replies/closures in Wave 0 before any GitHub mutation runs.
- [ ] Live provider smoke checks for `#101` (direct OpenAI API key + GPT-6 reasoning + tools), `#103` (OpenCode Go discovery + multi-turn session), and `#109`B (Gemini thinking + tool calls).
- [ ] Visually verify `usethermite.com` `/docs/` and `/api/` at `1440px` & `390px` before merging `#146` (`@astrojs/starlight@0.43.4`).
- [ ] If `#136` is approved, verify WebGL2 backdrop performance on a real GPU in Chromium, Firefox, and Safari alongside a live local runner.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

Please review and confirm these **7 owner decisions** before any GitHub comment/close/merge or Wave 1 production code begins:

1. **Wave 0 immediate GitHub closures & replies:** Approve posting the drafted public-safe closing comments on the 5 already-fixed/obsolete issues (`#99`, `#92`, `#40`, `#38`, `#94`) and 8 fixed/obsolete PRs (`#114`, `#118`, `#145`, `#144`, `#143`, `#142`, `#140`, `#138`), plus posting transparent v1 status/credit updates on the open actionable issues and contributor PRs (`#101`, `#103`, `#109`, `#117`, `#136`)?  
   *Recommended default:* **Yes** — clears 13 resolved/obsolete items immediately and gives outside contributors accurate, respectful feedback on `main`.
2. **Urgent `ws@8.23.4` + Dependabot hygiene (`#137`, `#147`, `#146`, `.github/dependabot.yml`):** Approve merging `#137` after CI passes, landing `ws@8.23.4` standalone (rather than waiting for `#147`/`libfx`), excluding `libfx` from `.github/dependabot.yml`'s `minor-and-patch` group, and hardening `deploy/Dockerfile` against nested `packages/*/node_modules`?  
   *Recommended default:* **Yes** — closes 4 public remote DoS advisories immediately while preventing `#147`'s `linux/arm64` Docker regression.
3. **PR `#136` (`plugins/theme-black-glass`) theme contract policy:** Should optional bundled themes remain strictly 2-file CSS-only packs with zero JavaScript (`SetupView.tsx:4230`), OR should Thermite allow JS/WebGL2-backed optional themes (updating Setup › Appearance copy, adding a `registerCleanup` UI unload hook in `plugin-bridge.ts`, and rebasing `#136` onto `main`)?  
   *Recommended default:* **Option A (Keep bundled themes CSS-only, or offer CSS-only Black Glass in-repo + JS/WebGL2 burn as external third-party plugin)** — preserves the zero-JS, zero-schema, zero-GPU-contention guarantee for bundled themes; choose **Option B (Approve JS-backed theme with `registerCleanup` + explicit `"Canvas / GPU effect"` badge)** if you want the live burn effect shipped in `plugins/`.
4. **Wave 1 (`P1`) scope & split:** Approve executing Wave 1 as two tightly scoped steps — **Wave 1A** pure `Fix`/`Change` commits (`#101`, `#103`, `#41`A, `#86`, `#121`/`#50.1`, `#76.2`, `#117`, `#109`A) immediately, followed by **Wave 1B** mini-phases for `#50.5` (pause-aware working-time clock + `runs.extend_budget`) and `#23` (champion lineage guard + stale-approval UX mockup)?  
   *Recommended default:* **Yes** — lands all 8 zero-ceremony `P1` fixes right away without blocking on Gate 4 UI mockups for `#23` / `#50.5`.
5. **Omnibus issues (`#50`, `#76`, `#47`, `#21`, `#39`):** Keep `#50` and `#76` open as tracking anchors until their remaining Core items land (or split `#76.2`/`#76.3` into fresh focused issues and close `#76`), and close `#47` / `#21` / `#39` once narrow follow-up issues (`iopub` replay, `$bug-report` skill, public-repo push warning) are opened?  
   *Recommended default:* **Split & close `#76`, `#47`, `#21`, `#39` into crisp single-topic follow-ups; keep `#50` open through Wave 1–2 Core fixes** — keeps the tracker readable and avoids multi-year omnibus threads.
6. **Issue `#116` external integrations (`yukon.org`, `lefttosolve.com`, `hao-ai-lab/rsibox`):** Do you want to prioritize any of these as a Wave 3 optional external plugin, or wait for clarification on the issue first?  
   *Recommended default:* **Wait for reply on `#116`** — honors Gate 1 (no speculative plugin work without a concrete user workflow).
7. **Issue `#39` `git.onChampion` default & `#104`/`#109`C spend-ceiling scope:** Confirm keeping `git.onChampion` opt-in (`"none"` default) and keeping shared provider spend ceilings (`REQ-015`) strictly opt-in and provider-agnostic (never mandatory or Gemini-only, honoring `DROP-08`)?  
   *Recommended default:* **Yes to both** — prevents unexpected pushes to user repos and preserves Thermite's zero-default-caps invariant.

- **Owner Sign-Off:** `[x] Partial approval (Wave 0 + Decision #3)` — Owner: `shadowcodex` · Date: `2026-12-26` · Decisions locked:
  - **#1 Agreed:** Execute Wave 0 GitHub closures (`#99`, `#92`, `#40`, `#38`, `#94`, `#114`, `#118`) and public status/credit replies.
  - **#2 Approved:** Execute Wave 0 Dependabot hygiene (`#137`, `ws@8.23.4`, safe `#147`/`#146` bumps, `.github/dependabot.yml` excluding `libfx`, `deploy/Dockerfile` hardening, close obsolete Dependabot PRs & prune stale `dependabot/*` branches).
  - **#3 Option B + Community Registry Direction:** Allow optional JS/WebGL2 community-submitted themes (with `registerCleanup` disposer hook and `"Canvas / GPU effect"` indicator); longer-term, community-submitted themes should live in separate repositories and be linked/listed in Control via the plugin registry.
  - **#4–#7 Held:** Deferred for now until Wave 0 cleanup completes and is reviewed.

---

## What the build changed

*Archived to `docs/plan/v1/phases/_completed/v1-issues-and-prs-audit.md` on `2026-12-29` per owner close-out.*
- **Plan vs. built deltas:** Completed the full 44-item public issue/PR audit and received partial Gate 5 approval (`2026-12-26`) for Wave 0 GitHub triage/closures, Dependabot hygiene (`ws@8.23.4`, `.github/dependabot.yml`, Dockerfile hardening), and Decision #3 (community theme registry direction).
- **Actual LOC vs. bound:** Audit & triage proposal doc (`0` direct production LOC under this phase; Wave 0 hygiene and subsequent Waves 1–3 items execute as standalone Fix/Feature commits and phases).
- **Not tested / follow-ups:** Held Decisions `#4`–`#7` and remaining Waves 1–3 items proceed independently via dedicated focused Fix/Feature phases as prioritized.
