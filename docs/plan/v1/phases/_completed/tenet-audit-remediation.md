# Core Tenet Audit Remediation, Guardrails & v1 Agent Alignment

**Track:** `Phase / Architecture`  
**Status:** `Built (2026-12-04 — Pending Owner Human Checks)`  
**Intake (Gate 1):** Full v1 codebase & core-tenet audit across `packages/*` and `plugins/*` (`v1` branch, `HEAD 3cd011b9`) · Wave / Goal `v1.0`  
**UX Mockup (Gate 4):** No new screens, nav slots, or layouts; verify touched UI controls & Portal directly in real browser (`1440px` & `390px`, Light & Dark) · **LOC bound:** `<= 2,200` prod LOC across Workstreams A–D *(excluding regenerated `docs/reference/api-mcp-cli.md` and rewritten Markdown documentation)*

- **1:1 REST / MCP / CLI parity & airtight Door/Plugin security (Workstream A):** Promote all 10 genuine operational ad-hoc REST routes into `CORE_ACTIONS`, unify `machines.enroll`'s output contract, enforce `isOwnerSessionAuth` + `thermite_audit` on secret-handling provider mutations, require explicit `auth` declarations on `PluginApi.route()` and `PluginApi.socket()` (default-deny + WebSocket `Origin` guard), and lock non-action REST routes to an explicit allowlist.
- **Thin UI-on-Top, working Portal SDK & honest Magnesium enforcement (Workstream B):** Route all bypassed `CORE_ACTIONS` in `packages/ui/src/app/api.ts` through `ThermiteClient`, fix the broken Portal SDK cookie snippet & OpenAPI `SPECIAL` schemas, clean up real Magnesium drifts (3 non-null assertions, 4 raw checkboxes, duplicated `M.NavLine` buttons), and enforce locked v1 Red Line #5 rules in `scripts/checks/design-system.mjs`.
- **Honest runner isolation, clean plugin/CLI layering, deterministic `-pgid` tests & ratchet-free guardrails (Workstreams C–D):** Stop `--wall host` from emitting a false `boundary: "os"` / `network_egress=blocked` proof over unsandboxed host execution, fix the `-pgid` zombie test flake in container PID namespaces, declare phantom `p2p-webrtc` deps and add dynamic plugin-action CLI dispatch, wire a ratchet-free `scripts/checks/boundaries.mjs` + `generate-api-docs.mjs --check` into `scripts/check.mjs`, and rewrite `AGENTS.md` / `CONVENTIONS.md` / READMEs so future agents follow v1 tenets by default.

**What prompted this:** Comprehensive v1 codebase audit against Thermite's locked core tenets (Single Action Surface / API-MCP-CLI Parity, UI-on-Top, Core + Plugins Separation, Sans-I/O Purity, `@iammrduncan/magnesium` Design System, Agents Never Judge, `PolicyGrant` Isolation, and Lean Ratchet-Free Checks), followed by line-by-line skeptical verification against `docs/plan/v1/{decisions,process,design-plan}.md`.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` (`packages/core`, `packages/control`, `packages/runner`, `packages/cli`, `packages/ui`, `packages/design-system`, `scripts/checks/`) + manifest/dependency hygiene in `plugins/p2p-webrtc/package.json` — every fix closes an architectural boundary, parity, security, test-hygiene, or governance gap in the core platform and shared checks.
- **Smallest `PluginApi` hook change needed:** Add an explicit `auth` option (`"public" | { capability: Capability }`, default-deny when absent) to `PluginApi.route()` and `PluginApi.socket()` (`packages/core/src/plugin/types.ts`, `packages/core/src/plugin/host.ts`). Update bundled callers (`packages/control/src/plugins/loader.ts` `/theme.css`, `plugins/net-wireguard` `/ui.js`, `plugins/p2p-webrtc` `/ui.js`) to pass `{ auth: "public" }`, and record the contract change in `packages/core/src/plugin/plugin-breaks.json` if the signature changes from optional to required.
- **Idle cost when unused:** `0` extra background processes, `0` timers, `0` DB migrations or tables, `0` UI bundle overhead.

---

## 1. Research & prior art (Gate 2 — Verified Codebase Audit)

Every item below was verified directly against branch `v1` (`HEAD 3cd011b9`, `thermite@1.0.0-alpha.0`):

### 1.1 Confirmed Solid Foundations (Preserve Untouched)
- **Sans-I/O Core (`packages/core/src/`):** All 38 `.ts` files (+ `plugin-breaks.json`) import only `zod` externally — zero `node:*`, `Date.now()`, `new Date()`, `Math.random()`, timers, DB, or NATS leaks.
- **Agents Never Judge & Control-Plane Walls:** `createJudgeSnapshot` (`packages/control/src/campaigns/yaml.ts:581-622`) writes read-only (`0o444`/`0o555`) snapshots with `forbiddenRoots: [worktreesDir]` and hidden/visible case splitting; `validateAndDiffWorktree` (`packages/control/src/walls/worktree.ts:50-96`) enforces `editablePaths`, `.git` pointer integrity, and symlink confinement; `buildContainerArgs` (`packages/runner/src/wall/container.ts:36-52`) enforces `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`; `judgeAndPromote` (`packages/control/src/engine/scheduler.ts:571-602`) owns verdicts exclusively.
- **Secret Hygiene & Core Door:** AES-256-GCM + AAD sealing (`packages/control/src/secrets.ts`), `scrypt` + `timingSafeEqual` owner auth, per-machine NATS NKey scoping, read-only Git HTTP proxy tokens (`thm_git_*`), `45/45` `CORE_ACTIONS` wired in `handlers.ts:961-2089`, and unconditional `run_worker`/`run_advisor` Door denial (`packages/core/src/policy/evaluate.ts:48-49`).

### 1.2 Verified Drifts Requiring Remediation

1. **REST / MCP / CLI Parity & `thermite_audit` Gaps (`packages/control/src/door/{rest,handlers,portal}.ts`, `packages/core/src/api/actions.ts`):**
   - **10 operational routes** sit outside `CORE_ACTIONS`: `GET /v1/campaigns` (`rest.ts:728-732`), `GET /v1/events` (`733-746`), `GET /v1/runs/:runId/attempts/:attemptId/diff` (`747-761`), `POST /v1/runs/:runId/directives` (`762-775`), `GET /v1/runs/:runId/bootstrap/log` (`782-788`), `POST /v1/machines/:machineId/reverify` (`832-857`), `GET /v1/providers/catalog` (`556-565`), `GET /v1/machines/local-host` (`789-805`), `POST /v1/machines/local-host/configure` (`806-820`), and `GET /v1/samples/matmul-cpu` (`724-727`). All 10 are unreachable from MCP/CLI and bypass `thermite_audit`.
   - `POST /v1/machines/enroll` (`rest.ts:825-831`) shadows `CORE_ACTIONS`'s `machines.enroll` by appending `wsFallbackUrl` and `busCaPem` outside `enO` (`actions.ts:514`), causing `ThermiteClient`'s Zod output parser (`client.ts:104`) to strip them and forcing `packages/runner/src/join.ts:152` off `ThermiteClient`.
   - **Secret-handling provider auth inconsistency:** `PATCH /v1/providers/:providerId/endpoint` (`rest.ts:682`) enforces `isOwnerSessionAuth`, whereas `POST /v1/providers` (`567`), `DELETE /v1/providers/:providerId` (`716`), `POST /v1/providers/test` (`652`), and `/v1/providers/signin/*` (`601,623,632,645`) only check `requirePolicy("settings:write")` — letting `autonomous_delegate` Bearer tokens (`"settings:*"`) overwrite/delete providers over REST while skipping `thermite_audit`.
   - **Unauthenticated plugin raw HTTP & WebSocket mounts:** `rest.ts:884-900` (`pluginHost.routes`) and `packages/control/src/server.ts:82-129` (`attachPluginWs` / `pluginHost.sockets`) only check `assertNotInternalCaller(req)` without `PolicyGrant` enforcement or WebSocket `Origin` validation. (Today all 3 real `t.route()` calls are public `/theme.css` and `/ui.js` assets, while real mutating plugin routes use `t.registerActions()`.)
2. **UI-on-Top, Client, Portal & Magnesium Cleanup (`packages/ui/`, `packages/design-system/`):**
   - `packages/ui/src/app/api.ts:349-358,437-467` bypasses `ThermiteClient` via raw `reqJson`/`post` for **10 existing `CORE_ACTIONS`**: `providers.list`, `providers.models`, `providers.update`, `runs.confirm_bootstrap`, `runs.retry_bootstrap`, `kb.item_get`, `kb.grants_list`, `kb.grant_create`, `kb.grant_revoke`, `plugins.set_enabled`.
   - `packages/ui/src/portal/snippets.ts:122-124` emits `createThermiteClient({ baseUrl, credentials: "same-origin" })`, which does not exist on `ThermiteClientOptions` (`packages/core/src/client.ts:7-12`) — failing TypeScript and dropping cookies.
   - `packages/control/src/door/portal.ts` `SPECIAL` omits all 4 query params on `GET /v1/events` (`:359`) and 13/18 fields on `POST /v1/providers` (`:434`).
   - Real `@iammrduncan/magnesium` drifts (filtering out false positives — per `process.md:147` Red Line #5, Tailwind layout utilities, `lucide-react`, and Magnesium peer deps are explicitly allowed): 3 `noNonNullAssertion` Biome warnings in `packages/design-system/src/editor/formatting.ts:489,492,507` (plus 9 intentional CSS `!important` overrides in `theme/{base,chat,editor}.css` that need explicit reasons/config), 4 raw `<input type="checkbox">` (`RunView.tsx:823`, `CampaignsView.tsx:1624,1688`, `BootstrapView.tsx:1119`), and 2 hand-copied `M.NavLine` `<button>` wrappers in `packages/ui/src/App.tsx:114-129,749-760`.
3. **Runner Isolation Honesty, Plugin Layering, CLI Parity & Flaky `-pgid` Tests (`packages/runner/`, `plugins/p2p-webrtc/`, `packages/cli/`):**
   - **False `wallProof` on `--wall host`:** `createWallHostPlugin()` (`packages/runner/src/runtime.ts:168-170`) delegates to `createHostTestWallPlugin({ id: "wall-host" })` (`packages/runner/src/wall/container.ts:245-270`). Its `zone.exec` runs commands unsandboxed on the host with `{ ...process.env, ...o.env }`, full host FS (including `runner.nk`), and full network — yet `selfTest()` claims `boundary: "os"`, tests JS `z.readFile`/`z.writeFile`/`z.listFiles` instead of `z.exec`, and **hardcodes `network_egress: "blocked"`**.
   - **Flaky `-pgid` tests in container/sandbox PID namespaces:** Under parallel CPU contention, the immediate `AbortSignal` tests (`packages/control/tests/walls.test.ts:130,145` and `packages/runner/tests/wall-pgid.test.ts:77,91`) race `dash` fork→exec or exceed `killGraceMs: 100` → `SIGKILL` kills parent `sh` + grandchild `sleep 30` simultaneously → orphaned `sleep 30` becomes an unreaped zombie (`Z`) under a non-reaping PID 1 → `process.kill(gcPid, 0)` returns `true` instead of `ESRCH`. Production probes (`packages/control/src/walls/jail.ts:229`, `packages/runner/src/wall/container.ts:129`) already treat `/\)\s+[ZX]\s/` in `/proc/${pid}/stat` as `"killed"`, whereas `assertPidDeadEsrch` in the two tests does not.
   - **Undeclared dependencies in `plugins/p2p-webrtc/src/runner-adapter.ts`:** Line `:6` imports `@nats-io/nats-core` (type-only) and lines `:7-11` import `@thermite/runner` (runtime), neither of which is declared in `plugins/p2p-webrtc/package.json`. Root `package.json:37-39` carries `node-datachannel` because `plugins/*` are outside npm `workspaces`.
   - **CLI dynamic plugin & docs parity:** `packages/cli/src/generated.ts:44` compiles only static `CORE_ACTIONS` (0/20 dynamic plugin actions across 7 plugins); `cliCommandPath` (`packages/core/src/api/schema.ts:23-24`) emits underscore subcommands while `generated.ts:48` advertises hyphenated ones; `scripts/generate-api-docs.mjs:85-188` omits `thermite pair` and `thermite detect-devices` from `ERGONOMIC_CLI_COMMANDS`.
4. **Guardrails & Stale Agent/Contributor Documentation (`scripts/`, `AGENTS.md`, `CONVENTIONS.md`, READMEs):**
   - `node --experimental-strip-types scripts/generate-api-docs.mjs --check` **currently fails (`exit 1`)** on `HEAD 3cd011b9` because `.github/workflows/ci.yml:47` runs it in CI while local `scripts/check.mjs` does not.
   - `scripts/checks/` has no automated check guarding `packages/core/src/` Sans-I/O purity, plugin dependency declarations, REST route allowlist, or `packages/ui` Red Line #5 rules. (Per `docs/plan/v1/process.md:17,152` Red Line #8, we must **NOT** reintroduce `--lower` size-baseline ratchets or forced line-count splits.)
   - `AGENTS.md` (delegated by `CLAUDE.md`), `CONVENTIONS.md`, `CONTRIBUTING.md`, and `docs/README.md` are stale v0.1–v0.3 docs contradicting `v1` (`src/`/`web/`, `rig`, `.goal` workflow, 20+ removed scripts, retired CSS-ban & size-ratchet rules). `README.md` (`38`), `packages/README.md` (`35`), `packages/core/README.md` (`35`) have stale `CORE_ACTIONS` counts (actual: `45`), and `plugins/README.md` omits the 3 theme plugins.

---

## 2. Key Architectural Decisions

1. **Strict 3-Bucket REST Route Taxonomy (Enforced by Test/Check):**
   - **Bucket 1 — `CORE_ACTIONS` + `PluginApi.registerActions`:** Every operational read/write capability (REST, policy-filtered MCP, typed client, CLI, `thermite_audit`, OpenAPI/Catalog).
   - **Bucket 2 — Intentional Non-MCP Owner-Session Credential Boundary (`isOwnerSessionAuth` + explicit `thermite_audit`):** Routes that ingest, rotate, or redirect secrets (`/v1/auth/profile`, `/v1/auth/password`, `POST/DELETE /v1/providers`, `POST /v1/providers/test`, `PATCH /v1/providers/:providerId/endpoint`, `/v1/providers/signin/{start,:id,:id/finish}`, and `/v1/git/credentials*`). Explicitly blocked from MCP and all Bearer tokens (including `autonomous_delegate` which holds `"settings:*"`).
   - **Bucket 3 — Explicit Transport / Protocol / Static / Meta Allowlist:** SPA shells & deep-link redirects, `/docs`, static assets, `/v1/openapi.json`, `/v1/catalog.json`, `/v1/dev/demo-tokens`, `/v1/health`, `/v1/auth/{status,bootstrap,login,logout,me}`, `/v1/providers/signin/callback`, `/v1/runs/:runId/live` (SSE), `/v1/machines/preflight`, `/mcp`, `/v1/plugins/*` (auth-annotated), `/git/:repoId.git/*`, `WS /nats`.
2. **Default-Deny Auth Contract on `PluginApi.route()` and `PluginApi.socket()`:**
   - Every plugin raw HTTP route (`t.route`) and WebSocket (`t.socket`) must declare `auth: "public" | { capability: Capability }`. Unannotated registrations fail closed (`403 FORBIDDEN` or registration validation error).
   - Authenticated routes/sockets pass through `authenticateRequest` + `evaluatePolicy` (and plugin WebSockets enforce same-origin `Origin` validation whenever cookie auth is accepted, preventing CSWSH).
3. **Honest Runner Isolation Proofs (No Spoofed `wallProof`):**
   - `wall-host` must never claim `boundary: "os"` or `network_egress: "blocked"` when `z.exec` runs unsandboxed on the host. Either report an honest non-isolated boundary (e.g., `boundary: "host_unisolated"` / explicit warning probes + `scrubEnv` for host `process.env` hygiene, requiring explicit opt-in acknowledgment) or wire real OS sandboxing (`bwrap`/Seatbelt) with real `z.exec` probes. For this remediation phase, stop the false claim immediately: scrub `process.env` in host exec, test real `z.exec` in `selfTest` (or surface honest unisolated status distinct from `wall-container` / `wall-os` proofs), and keep `createHostTestWallPlugin` clearly segregated as a test-only helper.
4. **Ratchet-Free Guardrails (Honoring `process.md` Red Lines #5 & #8):**
   - Zero `--lower` JSON baseline files, zero forced line-count splits, zero blanket `className=` bans. Every check enforces a crisp, binary v1 invariant in `< 1s`.

---

## 3. Contract, UX & Implementation

### `core/api` Actions & `PolicyGrant` (Gate 3 — Surface Parity)

Promoted actions added to `CORE_ACTIONS` (`packages/core/src/api/actions.ts`, `45 → 55` actions):

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Read-only / Notes |
| :--- | :--- | :--- | :--- |
| `campaigns.list` | `GET /v1/campaigns` · `campaigns_list` · `thermite campaigns list` | `runs:read` | Yes; respects `grant.scope.campaignIds` |
| `events.list` | `GET /v1/events` · `events_list` · `thermite events list` | `runs:read` | Yes; query `runId`, `type`, `sinceSeq`, `limit` + scope |
| `attempts.diff` | `GET /v1/runs/:runId/attempts/:attemptId/diff` · `attempts_diff` · `thermite attempts diff` | `runs:read` | Yes; run-scoped |
| `runs.directives_mutate` | `POST /v1/runs/:runId/directives` · `runs_directives_mutate` · `thermite runs directives-mutate` | `runs:write` | No; run-scoped, audited via Door |
| `runs.bootstrap_log` | `GET /v1/runs/:runId/bootstrap/log` · `runs_bootstrap_log` · `thermite runs bootstrap-log` | `runs:read` | Yes; run-scoped |
| `machines.reverify` | `POST /v1/machines/:machineId/reverify` · `machines_reverify` · `thermite machines reverify` | `compute:manage` | No; returns HTTP `202` via optional `http.status: 202` |
| `providers.catalog` | `GET /v1/providers/catalog` · `providers_catalog` · `thermite providers catalog` | `settings:read` | Yes; non-secret catalog metadata only |
| `machines.local_host_get` | `GET /v1/machines/local-host` · `machines_local_host_get` · `thermite machines local-host-get` | `compute:read` | Yes; derives `canConfigure` from `ctx.grant` |
| `machines.local_host_configure` | `POST /v1/machines/local-host/configure` · `machines_local_host_configure` · `thermite machines local-host-configure` | `compute:manage` | No; HTTP `202` *(see §5 Open Question #1 if tightening to `isOwnerSessionAuth` instead)* |
| `samples.matmul_cpu` | `GET /v1/samples/matmul-cpu` · `samples_matmul_cpu` · `thermite samples matmul-cpu` | `runs:read` | Yes; bundled starter YAML |

- **Existing action contract fix:** Extend `machines.enroll` (`enO` in `packages/core/src/api/actions.ts:514`) with optional `wsFallbackUrl?: string` and `busCaPem?: string`, populated in `packages/control/src/door/handlers.ts:1617-1634` so `rest.ts:825-831` only adapts join-token bootstrap auth without mutating the action's output shape.
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain unconditionally denied (`403 FORBIDDEN`) across Door, REST (`assertNotInternalCaller` hoisted to top of `handleRest`), MCP, and plugin routes/sockets; none of the 10 actions exposes secrets or Judge mutation paths.

### UX & IA Check (Gate 4)
- **Nav / plugin slot:** No new core nav slots, tabs, cards, or settings added. (The pre-existing 6th `Explorer` core nav item in `App.tsx:694-699` is logged as Open Question #2 for owner disposition.)
- **Clutter & subtraction:** Removes 4 raw `<input type="checkbox">` controls (replaced by Magnesium `P.Checkbox`) and deletes 2 hand-copied `M.NavLine` button implementations in `App.tsx` by extending `M.NavLine`.
- **Mockup verification:** Real Playwright browser verification (`1440px` & `390px`, Light & Dark) on touched App views (`RunView`, `CampaignsView`, `BootstrapView`, sidebar navigation) and `/docs` Portal (Try-It & SDK snippet).

---

### Workstream A — API / MCP / CLI Action Parity & Security

- **Target files:**
  - `packages/core/src/api/{types.ts,actions.ts,door.ts,schema.ts}`
  - `packages/core/src/plugin/{types.ts,host.ts,plugin-breaks.json}`
  - `packages/control/src/door/{handlers.ts,rest.ts,portal.ts}`
  - `packages/control/src/server.ts`
  - `packages/control/src/plugins/loader.ts`
  - `plugins/{net-wireguard,p2p-webrtc}/src/index.ts`
  - `packages/control/tests/{door.test.ts,portal.test.ts,auth.test.ts,compute-kb-endpoint.test.ts,p2p-host-seams.test.ts}`
  - `packages/core/tests/{api.test.ts,plugin.test.ts}`
- **Concrete changes:**
  1. Support optional `http.status?: number` on `ActionDef` (default `200`) so `machines.reverify` and `machines.local_host_configure` preserve HTTP `202` through Door dispatch (`rest.ts:882`).
  2. Register all 10 promoted operational actions in `CORE_ACTIONS`, implement their Door handlers in `handlers.ts` (delegating to existing `RD.*`, `LH.*`, `Prov.*`, `opts.getBootstrapLog`, `opts.onReverifyMachine`), remove the duplicate ad-hoc branches from `rest.ts`, and remove their superseded entries from `portal.ts` `SPECIAL`.
  3. Add optional `wsFallbackUrl` & `busCaPem` to `machines.enroll` (`enO`), return them directly from `handlers.ts`, and simplify `rest.ts:825-831` to join-token auth adaptation only.
  4. Tighten `POST /v1/providers`, `DELETE /v1/providers/:providerId`, `POST /v1/providers/test`, and `/v1/providers/signin/{start,:id,:id/finish}` in `rest.ts` to `isOwnerSessionAuth` (matching `PATCH /v1/providers/:providerId/endpoint`, owner profile, and `/v1/git/credentials*`), and add a shared `recordAudit(...)` helper so all non-MCP control mutations (`auth/profile`, `auth/password`, `providers/*`) emit `thermite_audit` rows.
  5. Hoist `A.assertNotInternalCaller(req)` to the top of `handleRest` (`rest.ts:452`).
  6. Add explicit `auth: "public" | { capability: Capability }` declaration on `PluginApi.route()` and `PluginApi.socket()` (default-deny when omitted). Enforce `requirePolicy` in `rest.ts:884-900` AND in `attachPluginWs` (`server.ts:82-129`, plus `Origin` validation on authenticated cookie upgrades). Mark `/theme.css` (`loader.ts:264`) and `/ui.js` (`net-wireguard`, `p2p-webrtc`) explicitly `auth: "public"`.
  7. Document and export the explicit `REST_NON_ACTION_ALLOWLIST` in `rest.ts` covering Bucket 2 & Bucket 3 routes so tests/checks fail if any unlisted ad-hoc route is added.
- **Acceptance criteria:**
  - All 10 promoted actions appear in `/v1/openapi.json`, `/v1/catalog.json`, MCP `tools/list` (respecting `PolicyGrant` profiles), auto-generated CLI, and write `thermite_audit` rows.
  - `machines.enroll` returns `wsFallbackUrl`/`busCaPem` cleanly through `ThermiteClient` without stripping.
  - `autonomous_delegate` Bearer tokens receive `403 FORBIDDEN` on secret-handling provider mutations; owner sessions succeed and emit `thermite_audit` rows.
  - Unannotated or capability-protected plugin HTTP routes and WebSockets reject unauthenticated callers (`401`/`403`) and cross-origin cookie WS upgrades (`403`); public `/theme.css` and `/ui.js` still return `200`.
- **Verification:** `node scripts/test.mjs packages/core/tests/api.test.ts packages/core/tests/plugin.test.ts packages/control/tests/door.test.ts packages/control/tests/portal.test.ts packages/control/tests/auth.test.ts packages/control/tests/compute-kb-endpoint.test.ts packages/control/tests/p2p-host-seams.test.ts packages/control/tests/theme-plugins.test.ts`

---

### Workstream B — UI-on-Top, Client, Portal & Design System Cleanup

- **Target files:**
  - `packages/core/src/client.ts`
  - `packages/ui/src/app/api.ts`
  - `packages/ui/src/portal/snippets.ts`
  - `packages/control/src/door/portal.ts`
  - `packages/design-system/src/editor/formatting.ts`
  - `packages/design-system/src/theme/{base,chat,editor}.css` *(or `biome.json` CSS rule comments)*
  - `packages/design-system/src/parts/nav-line.tsx` *(or wherever `NavLine` lives)*
  - `packages/ui/src/App.tsx`, `packages/ui/src/app/{RunView,CampaignsView,BootstrapView}.tsx`
  - `scripts/checks/design-system.mjs`
- **Concrete changes:**
  1. Add optional `credentials?: RequestCredentials` to `ThermiteClientOptions` (`packages/core/src/client.ts:7-12`) so browser cookie sessions work natively (fixing `packages/ui/src/portal/snippets.ts:122-124` AND simplifying `packages/ui/src/app/api.ts:280`).
  2. Replace all **10 bypassed `CORE_ACTIONS`** in `packages/ui/src/app/api.ts:349-358,437-467` — plus the **newly promoted actions from Workstream A** (`listCampaigns`, `listEvents`, `getAttemptDiff`, `mutateRunDirectives`, `getBootstrapLog`, `reverifyMachine`, `getProviderCatalog`, `getLocalHostStatus`, `configureLocalHost`, `getSampleMatmulCpu`) — with `client.call(...)`.
  3. Complete `portal.ts` `SPECIAL` request schema fields for `POST /v1/providers` (all fields matching `CONNECT_PROVIDER_SCHEMA`) so `/v1/openapi.json` and `/docs` Try-It stay accurate.
  4. Fix the 3 `noNonNullAssertion` Biome warnings in `packages/design-system/src/editor/formatting.ts:489,492,507` with proper narrowing, and add explicit justified `biome-ignore` comments (or scoped Biome CSS override) for the 9 intentional `!important` rules in `theme/{base,chat,editor}.css` so `npm run lint` emits **0 warnings**.
  5. Replace the 4 raw `<input type="checkbox">` controls (`RunView.tsx:823`, `CampaignsView.tsx:1624,1688`, `BootstrapView.tsx:1119`) with Magnesium `P.Checkbox`.
  6. Extend `M.NavLine` in `packages/design-system` to support `onClick` and custom `iconNode` so `App.tsx:114-129` (`PluginNavLine`) and `App.tsx:749-760` (theme toggle) delete their hand-copied button classes.
  7. Extend `scripts/checks/design-system.mjs` to enforce locked v1 Red Line #5 in `packages/ui/src/` (ratchet-free): fail on direct `radix-ui`/`class-variance-authority`/`cn` imports, raw Tailwind palette colors (`bg-red-500`, `text-slate-400`, etc.), arbitrary color brackets (`bg-[#...]`), unannotated inline `style={}`, and raw `<select` / `<input type="checkbox"` — while explicitly permitting standard Tailwind layout utilities (`flex`, `grid`, `gap-*`) and `lucide-react`.
- **Acceptance criteria:**
  - `packages/ui/src/app/api.ts` has `0` raw `reqJson`/`post` wrappers for any action registered in `CORE_ACTIONS`.
  - Portal SDK snippet compiles cleanly under `tsc --noEmit` and works with session cookies.
  - `npm run lint` exits `0` with **0 warnings**; `npm run check:design` and `npm run build:ui` exit `0`.
  - Real browser check (`1440px` & `390px`, Light & Dark) verifies touched checkboxes, sidebar nav/theme toggle, and `/docs` Portal with 0 console errors and 0 overflow.
- **Verification:** `npm run lint && npm run check:design && npm run build:ui && node scripts/test.mjs packages/core/tests/api.test.ts packages/control/tests/portal.test.ts`

---

### Workstream C — Runner Isolation Honesty, Plugin Layering, CLI Parity & Flaky Tests

- **Target files:**
  - `packages/runner/src/wall/container.ts`, `packages/runner/src/runtime.ts`, `packages/runner/src/join.ts`
  - `packages/runner/tests/wall-pgid.test.ts`, `packages/control/tests/walls.test.ts`
  - `packages/core/src/plugin/types.ts` *(if moving runner transport interface types)*, `plugins/p2p-webrtc/package.json`, `plugins/p2p-webrtc/src/runner-adapter.ts`
  - `packages/core/src/api/schema.ts`, `packages/cli/src/{generated.ts,ergonomic.ts,index.ts}`, `scripts/generate-api-docs.mjs`
  - `packages/cli/tests/*.test.ts`, `plugins/p2p-webrtc/tests/p2p-webrtc.test.ts`
- **Concrete changes:**
  1. **Honest `--wall host` isolation (`packages/runner/src/wall/container.ts`, `runtime.ts`):**
     - Stop `createWallHostPlugin()` from reusing `createHostTestWallPlugin` with spoofed `boundary: "os"` and hardcoded `network_egress: "blocked"`.
     - Scrub host `process.env` in `wall-host`'s `z.exec` (keep minimal safe env `PATH`/`LANG`/`LC_ALL`/`TERM`/`HOME`/`TMPDIR` + explicit job/device `o.env`, never leaking unrelated host secrets).
     - Make `wall-host` report an honest, non-misleading isolation level (`boundary: "none"` or explicit unisolated host status / `probes` honestly reporting `"unisolated_host"` rather than `"blocked"` while still proving `-pgid` `orphan_kill: "killed"`), and keep `createHostTestWallPlugin` strictly test-only. Update Control/UI wall badge rendering if needed so unsandboxed host runners are visibly distinguished from container/OS-isolated runners.
  2. **Deterministic `-pgid` test cleanup (`walls.test.ts:42-47`, `wall-pgid.test.ts:15-20`):**
     - Update `assertPidDeadEsrch(pid)` in both tests to accept either `ESRCH` OR a dead/zombie `/proc/${pid}/stat` state (`/\)\s+[ZX]\s/`), matching `runOrphanKillProbe` (`packages/control/src/walls/jail.ts:229`) and `orphanProbe` (`packages/runner/src/wall/container.ts:129`).
  3. **Fix `plugins/p2p-webrtc` undeclared dependencies:**
     - Add `@thermite/runner` and `@nats-io/nats-core` to `peerDependencies` in `plugins/p2p-webrtc/package.json` (or move `RunnerTransportFactory` / `ActiveRunnerTransport` types to `@thermite/core/plugin` and inject `loadRunnerPluginModule`).
     - Document the `plugins/*` workspace / `node-datachannel` placement cleanly (and move `node-datachannel` out of root `package.json` if `plugins/*` are added to `workspaces` without breaking clean `npm ci` on hosts without native build tools).
  4. **CLI dynamic plugin-action parity & naming consistency:**
     - Add a generic `thermite plugin-call <action> [--flag val]` (or `/v1/catalog.json`-backed dynamic plugin action dispatch) in `packages/cli` so all 20 dynamic plugin actions across 7 plugins are reachable from CLI, and route `thermite pull` through `git-sync.pull_bundle` via the typed plugin-action dispatcher instead of raw `fetchJson`.
     - Align `cliCommandPath` (`packages/core/src/api/schema.ts:23-24`) with `packages/cli/src/generated.ts:48` (canonical hyphenated subcommands everywhere, keeping underscore aliases working at runtime).
     - Add `thermite pair` and `thermite detect-devices` (plus `--pair`/`--via`/`--devices` flags on `join`) to `ERGONOMIC_CLI_COMMANDS` in `scripts/generate-api-docs.mjs`.
- **Acceptance criteria:**
  - `wall-host` never reports `network_egress: "blocked"` or `secret_read: "blocked"` when `z.exec` runs unsandboxed, and never forwards unrelated host `process.env` vars into jobs.
  - 20/20 repeated runs of `walls.test.ts` + `wall-pgid.test.ts` (including under CPU load) pass with 0 flakes.
  - Zero undeclared package imports across all 9 code plugins in `plugins/*`.
  - CLI can invoke registered plugin actions (including `git-sync.pull_bundle`), `cliCommandPath` matches `thermite --help` 1:1, and `generate-api-docs.mjs` documents every ergonomic command.
- **Verification:** `node scripts/test.mjs packages/control/tests/walls.test.ts packages/runner/tests/wall-pgid.test.ts packages/runner/tests/worker.test.ts packages/cli/tests/*.test.ts plugins/p2p-webrtc/tests/p2p-webrtc.test.ts`

---

### Workstream D — Ratchet-Free Guardrails & Authoritative v1 Docs

- **Target files:**
  - `scripts/checks/boundaries.mjs` *(new)*
  - `scripts/check.mjs`, `package.json`
  - `docs/reference/api-mcp-cli.md` *(regenerated via `npm run docs:generate`)*
  - `AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, `README.md`, `packages/README.md`, `packages/core/README.md`, `plugins/README.md`, `docs/README.md` *(keep `CLAUDE.md` as `@AGENTS.md`)*
- **Concrete changes:**
  1. **Add ratchet-free `scripts/checks/boundaries.mjs` (wired into `npm run check:boundaries` & `scripts/check.mjs`):**
     - **(a) Sans-I/O Core Purity:** Fail on any external import other than `zod`, any `node:*` import, or any `Date.now`/`new Date`/`Math.random`/timer/dynamic `import(` in `packages/core/src/` (allowlisting pure `Date.parse` and `client.ts`'s injectable `globalThis.fetch`).
     - **(b) Plugin Dependency Hygiene:** Fail on any non-relative, non-`node:` import in `plugins/*/src/` that is not declared in that plugin's `package.json` (`dependencies`, `peerDependencies`, or `optionalDependencies`).
     - **(c) Cross-Package Relative Escape Guard:** Fail on `../../..` imports crossing package boundaries outside `packages/ui/src/portal/docs-catalog.ts` (`?raw` portal markdown imports).
     - **(d) REST Route Allowlist Guard:** Assert that every route branch in `packages/control/src/door/rest.ts` outside `door.listActions()` is listed in the explicit `REST_NON_ACTION_ALLOWLIST` (transport/auth/SSE/static/owner-session-credential boundary).
     - **(e) Plugin Route/Socket Auth Guard:** Assert that every `t.route(...)` and `t.socket(...)` call in `packages/` and `plugins/` declares explicit `auth` metadata.
     - **Explicitly excluded (Red Line #8):** Zero line-count / `--lower` size-baseline ratchets.
  2. **Wire `scripts/generate-api-docs.mjs --check` into `scripts/check.mjs`** (matching `.github/workflows/ci.yml:47`) and regenerate `docs/reference/api-mcp-cli.md` via `npm run docs:generate`.
  3. **Rewrite `AGENTS.md` and `CONVENTIONS.md` for `v1`:**
     - Replace all stale v0.2.4/v0.3.0 references (`src/`, `web/`, `/next`, `/design`, `rig`, `.goal` files, SQLite dual store, 20+ removed scripts, retired CSS-ban & `--lower` size-ratchet rules) with authoritative `v1` instructions:
       - Monorepo package map (`packages/*`, `plugins/*`), branch `v1`, `rig` deleted.
       - All locked v1 tenets: Single Action Surface (`CORE_ACTIONS` + `PluginApi.registerActions`), UI-on-Top (`ThermiteClient`), Core + Plugins separation, Sans-I/O purity (`packages/core`), `@iammrduncan/magnesium` Design System (Red Line #5), Agents Never Judge & proof-based walls/judges, `PolicyGrant` + explicit bounded `isOwnerSessionAuth` credential carve-out.
       - v1 Anti-Slop 4-track / 6-gate process (`docs/plan/v1/process.md`, `docs/plan/v1/phases/_template.md`, 12 Red Lines).
       - Exact v1 check commands (`npm run check`, `npm run check -- --all`, `node scripts/checks/public.mjs --untracked`, `npm run check:design`, `npm run check:boundaries`, `node --experimental-strip-types scripts/generate-api-docs.mjs --check`, `bash -n setup.sh deploy/thermite && sh -n join.sh`).
     - Keep all timeless engineering/security/public-repo rules intact.
  4. **Refresh stale counts & catalogs in supporting READMEs:**
     - Update `CONTRIBUTING.md` and `docs/README.md` to match `v1`.
     - Update `CORE_ACTIONS` counts in `README.md`, `packages/README.md`, and `packages/core/README.md` (to `55` after Workstream A, and document `@thermite/core/git`).
     - Add the 3 bundled theme plugins (`theme-dracula`, `theme-high-contrast`, `theme-slate`) to `plugins/README.md`.
- **Acceptance criteria:**
  - `npm run check -- --all` runs `typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:generate --check`, `test`, and `build:ui` cleanly in `< 60s` with exit `0` and 0 warnings.
  - `node scripts/checks/public.mjs --untracked` exits `0` (`0` hits).
  - Zero broken internal links or references to removed `src/`/`web/`/`check:sizes`/`check:imports`/`check:loose-ends` paths in `AGENTS.md`, `CONVENTIONS.md`, and `CONTRIBUTING.md`.
- **Verification:** `npm run check -- --all && node scripts/checks/public.mjs --untracked && bash -n setup.sh deploy/thermite && sh -n join.sh`

---

### Files, Schema & Cut Line

| Package / path | Change | Est. LOC |
| :--- | :--- | ---: |
| `packages/core/src/{api,plugin,client}` | 10 promoted `ActionDef`s, `http.status`, `enO` fields, `ThermiteClient` `credentials`, `PluginApi` `auth` metadata, hyphenated `cliCommandPath` | `~260` |
| `packages/control/src/{door,server,plugins}` | 10 handlers, `rest.ts` cleanup + allowlist + `isOwnerSessionAuth` + `thermite_audit` + plugin route/WS auth, `portal.ts` `SPECIAL` fixes | `~520` |
| `packages/ui/src/{app,portal}` & `packages/design-system/src/` | Route `api.ts` through `ThermiteClient`, fix `snippets.ts`, 4 `P.Checkbox` swaps, `M.NavLine` extension, `formatting.ts` + CSS warning cleanup | `~280` |
| `packages/runner/src/` & `packages/cli/src/` & `plugins/p2p-webrtc/` | Honest `wall-host` isolation, `-pgid` test helper fix, dynamic plugin-action CLI dispatch, `p2p-webrtc` `peerDependencies` | `~360` |
| `scripts/{checks/boundaries.mjs,checks/design-system.mjs,check.mjs,generate-api-docs.mjs}` | Ratchet-free boundary & Red Line #5 checks, wire `--check` into `check.mjs`, sync ergonomic CLI docs | `~380` |
| `AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, READMEs, `docs/reference/api-mcp-cli.md` | Authoritative v1 agent instructions & regenerated reference docs | *(docs)* |

- **Schema / migrations:** `None` (0 new SQL migrations; reuses existing `thermite_audit` table).
- **Explicitly Deferred / Follow-Up Scope (Not in This Phase):**
  1. **Organic monolith decomposition (21 files > 800 LOC, e.g. `ExplorerView.tsx` 3,212L, `RunView.tsx` 2,759L, `runtime.ts` 2,600L, `handlers.ts` 2,097L):** Track in dedicated per-domain refactoring phases without introducing banned line-count ratchets.
  2. **Extracting duplicated UI domain logic into `@thermite/core`:** Moving zero-I/O resource capacity math (`packages/control/src/resources.ts`) into `@thermite/core/machine`, extracting ~700 LOC hand-rolled YAML parse/serialize helpers from `CampaignsView.tsx` / `BootstrapView.tsx`, moving client-side SQL/redaction out of `ExplorerView.tsx`, and structured `blockedReason` on `RunDetail` (replacing `RunView.tsx` regex scraping).
  3. **Runner `packages/runner/src/git-fetch.ts` argv token & safe git flags hardening:** Already scoped and scheduled in [`docs/plan/v1/phases/_completed/git-credentials.md`](git-credentials.md) (Wave 1A).
  4. **Typography token pass & `portal/theme.css` deduplication:** Replacing 203 arbitrary font-size brackets (`text-[11px]` etc.) + 6 inline accent shadows and collapsing duplicated `:root:where(.light/.dark)` tokens from `packages/ui/src/portal/theme.css` directly into `packages/design-system/src/theme/presets/thermite.css`.
  5. **CLI transport-flag generalization (`packages/cli/src/ergonomic.ts` `--via` / `p2p-webrtc` / `tailscale` / `wireguard` flags):** Follow-up CLI plugin-hook refactor once dynamic plugin-action dispatch lands.
  6. **6th core nav slot (`Explorer`) disposition:** Pending owner decision (Open Question #2 below).
- **Cut order if LOC bound is pressured:** Defer `ERGONOMIC_CLI_COMMANDS` refactor or `M.NavLine` polish first; keep Workstream A security/parity fixes, Workstream C `wall-host` honesty + `-pgid` flake fix, and Workstream D `boundaries.mjs` + `AGENTS.md` rewrite intact.

---

## 4. Checklist (Gate 6)

**M1. Core contracts, parity & security**
- [x] All 10 promoted `CORE_ACTIONS` and updated `machines.enroll` pass unit/door/MCP/CLI contract tests and emit `thermite_audit` rows.
- [x] Secret-handling provider mutations enforce `isOwnerSessionAuth` (`403` for `autonomous_delegate` & Bearer tokens) and emit `thermite_audit` rows.
- [x] `PluginApi.route()` and `PluginApi.socket()` (`attachPluginWs`) enforce explicit `auth` declarations (default-deny) and WebSocket `Origin` checks.
- [x] `--wall host` reports honest unisolated status (never `boundary: "os"` / hardcoded `network_egress: "blocked"`) and scrubs host `process.env`.
- [x] `walls.test.ts` and `wall-pgid.test.ts` pass reliably under concurrent CPU load (`assertPidDeadEsrch` zombie-aware).

**M2. UI, CLI, guardrails & docs**
- [x] `packages/ui/src/app/api.ts` routes all registered `CORE_ACTIONS` through `ThermiteClient`; Portal SDK snippet compiles and supports cookies.
- [x] `packages/cli` supports dynamic plugin action dispatch; `plugins/p2p-webrtc` declares all imports cleanly.
- [x] `scripts/checks/boundaries.mjs` and `scripts/checks/design-system.mjs` pass (zero ratchets); `scripts/check.mjs` runs both plus `scripts/generate-api-docs.mjs --check`.
- [x] `AGENTS.md`, `CONVENTIONS.md`, `CONTRIBUTING.md`, `README.md`, `packages/README.md`, `packages/core/README.md`, `plugins/README.md`, `docs/README.md`, and regenerated `docs/reference/api-mcp-cli.md` match `v1`.
- [x] Real browser check at `1440px` & `390px` in Light & Dark: zero console errors, zero overflow, touched checkboxes/nav/Portal verified.
- [x] `npm run check -- --all` exits `0` (0 Biome warnings) and `node scripts/checks/public.mjs --untracked` reports `0` hits across all remediation files.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Confirm `thermite` CLI can list campaigns, inspect events/diffs, reverify a machine, and invoke a plugin action end-to-end.
- [ ] Confirm MCP `tools/list` exposes the promoted operational tools under `operator` / `autonomous_delegate` while keeping provider & Git credential mutations strictly owner-session-only.
- [ ] Review rewritten `AGENTS.md` and `CONVENTIONS.md` and lock Open Questions #1–#2 below.

---

## 5. Open Questions & Owner Sign-Off (Gate 5)

1. **`POST /v1/machines/local-host/configure` authorization level:** Promote into `CORE_ACTIONS` under `compute:manage` (matching its current REST gate and `machines.token_create`/`machines.retire`), OR tighten it to `isOwnerSessionAuth` (keeping it non-MCP because it writes atomic request files under `/var/lib/thermite/control/requests/`)?  
   *Recommended default:* Promote as `machines.local_host_configure` under `compute:manage` for 1:1 parity unless host-daemon file drops should be restricted strictly to interactive owner sessions.
2. **6th core top-level nav slot (`Explorer` in `packages/ui/src/App.tsx:694-699`):** Update `docs/plan/v1/decisions.md` & `process.md` to officially recognize **Explorer** as a permanent 6th core nav slot, OR schedule migrating `ExplorerView` into a plugin slot (`nav.item`) in a follow-up phase?  
   *Recommended default:* Confirm **Explorer** as a settled core nav slot in `decisions.md`/`process.md` (since it already powers observability across runs/events/telemetry) and decompose `ExplorerView.tsx` in a separate follow-up phase.

- **Owner Sign-Off:** `[x] Approved to build (Workstreams A–D)` — Owner / Coordinator · Date: `2026-12-04` · Decisions: Execute Workstreams A–D in parallel-safe waves; keep Deferred items & Open Question #2 tracked cleanly without blocking core tenet remediation.

---

## What the build changed

*Close-out recorded on 2026-12-04; move to `docs/plan/v1/phases/_completed/tenet-audit-remediation.md` via `git mv` once owner verifies the Human checks above.*

- **Plan vs. built deltas:**
  - **Portal SDK cookie support (`packages/core/src/client.ts` untouched):** Instead of widening `ThermiteClientOptions` with a top-level `credentials` field, `packages/ui/src/portal/snippets.ts` passes a valid `fetch: (url, init) => fetch(url, { ...init, credentials: "same-origin" })` wrapper into `createThermiteClient(...)` (matching `packages/ui/src/app/api.ts`), keeping `@thermite/core/client`'s surface minimal while fixing snippet compilation and cookie support.
  - **Red Line #5 UI guardrails placement:** Enforced locked v1 Magnesium UI rules (no direct `radix-ui`/`@radix-ui/*`/`class-variance-authority` imports, no raw Tailwind palette colors or arbitrary color brackets, no raw `<input type="checkbox">` or `<select>`) inside the new ratchet-free `scripts/checks/boundaries.mjs` alongside Sans-I/O Core purity, package/plugin `package.json` dependency hygiene, cross-package relative escape checks, bijective `REST_NON_ACTION_ALLOWLIST` verification, and explicit plugin `.route()`/`.socket()` `auth` checks. `scripts/checks/design-system.mjs` remains focused on `@iammrduncan/magnesium` package isolation, light/dark CSS token parity, and `portal/theme.css` sync.
  - **`plugins/p2p-webrtc` dependency hygiene:** Eliminated both undeclared imports (`@thermite/runner` and `@nats-io/nats-core`) in `plugins/p2p-webrtc/src/runner-adapter.ts` via local structural types and a sibling plugin loader fallback rather than adding `peerDependencies` to `plugins/p2p-webrtc/package.json`.
  - **Honest `--wall host` boundary value:** Preserved `WallBoundary` (`"app" | "wasm" | "os" | "container" | "microvm"`) without breaking Control's boundary strength table (`packages/control/src/walls/index.ts`); `createHostWallPlugin` / `createWallHostPlugin` now reports `boundary: "app"`, emits an explicit `UNISOLATED_HOST` warning via `onWarning`, marks `secret_read`/`state_write`/`sibling_read`/`network_egress` as `"unisolated_host"` and lists all four in `skipped`, keeps real `-pgid` `orphanProbe` + workspace jail checks, and scrubs host `process.env`.
  - **`PluginApi.route()` / `socket()` compatibility:** Added optional 4th/3rd `opts?: { auth?: "public" | "authenticated" | "owner" | { capability } }` with runtime default-deny (`403 FORBIDDEN`) when omitted + same-origin `Origin` checks on non-public plugin WebSockets; because the signature is backwards-compatible at compile time while failing closed at runtime, no breaking entry in `packages/core/src/plugin/plugin-breaks.json` was required.
  - **Portal `providers.connect` schema:** Coordinated in Workstream A (`packages/control/src/door/portal.ts` + `portal.test.ts`) to expose all 18 typed fields matching `CONNECT_PROVIDER_SCHEMA`.
  - **Intentional CSS `!important` overrides:** Kept all 9 intentional `!important` rules in `packages/design-system/src/theme/{base,chat,editor}.css` with justified inline `biome-ignore lint/complexity/noImportantStyles` comments and fixed all 3 `noNonNullAssertion` warnings in `packages/design-system/src/editor/formatting.ts` (0 Biome warnings across the entire repo).
- **Actual LOC vs. bound:** `~+1,771` net prod LOC (`+2,447 / -676` across Workstreams A–D production files, excluding tests, regenerated `docs/reference/api-mcp-cli.md`, rewritten Markdown docs, and pre-existing unrelated WIP) — well within the `<= 2,200` prod LOC bound.
- **Verified checks:**
  - `npm run check -- --all` (`typecheck` 17/17 configs, Biome `lint` 418 files / 0 warnings, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `npm test` 387/387 pass, `build:ui`) — exit `0`.
  - `npm run design:build` — exit `0`.
  - Concurrent `-pgid` stress test (`walls.test.ts` + `wall-pgid.test.ts`, 5 rounds × 4 parallel = 20/20 runs, 240/240 tests) — 0 flakes.
  - Real Playwright Chromium browser verification at `1440px` and `390px` in Light and Dark modes — 0 console errors, 0 failed requests, 0 horizontal overflow on touched UI views and `/docs` Portal.
  - `node scripts/checks/public.mjs --untracked` — 0 hits across all remediation files (4 hits only in pre-existing untracked scratch file `audit-everything.audit`).
- **Not tested / follow-ups:**
  - Owner **Human checks** above (live CLI + MCP walkthrough, review of rewritten `AGENTS.md`/`CONVENTIONS.md`, and disposition of Open Questions #1–#2) remain pending before `git mv` to `docs/plan/v1/phases/_completed/tenet-audit-remediation.md`.
  - Real PostgreSQL 18 + NATS 2.15.1 + full-history `gitleaks` integration jobs run in CI (`.github/workflows/ci.yml`).
  - Explicitly deferred follow-ups remain tracked in §3 ("Explicitly Deferred / Follow-Up Scope"): organic monolith decomposition, extracting duplicated UI domain helpers into `@thermite/core`, runner `git-fetch.ts` hardening (`git-credentials.md`), typography token / `portal/theme.css` deduplication, CLI transport-flag generalization, and 6th core nav slot (`Explorer`) disposition.
