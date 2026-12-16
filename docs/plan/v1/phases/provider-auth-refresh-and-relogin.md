# Provider Auth Status, Automatic OAuth Refresh & In-Place Re-Login

**Track:** `Feature / Plugin`  
**Status:** `Building`  
**Intake (Gate 1):** Owner request (`2026-12-16`) · Proposes `REQ-124`–`REQ-125` ([`requirements.md`](../requirements.md), refining `REQ-006`, `REQ-040`) · Wave / Goal `v1.1 / Provider Auth Reliability`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/provider-auth-refresh-and-relogin/`](../mockups/provider-auth-refresh-and-relogin/) (`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, previewed via `npm run ui:mockup` on `:5175`) · **LOC bound:** `<= 620`

- **Honest auth status on every provider row:** Setup › Providers replaces the static `"Key sealed"` badge with live, non-secret auth health (`Signed in`, `Auto-refresh active`, `Expiring soon`, `Sign-in expired`, `Key sealed`, `Key rejected`, `Keyless`) plus scrubbed error summaries and token expiry cues.
- **Single-flight OAuth refresh across all Control callers:** One shared per-provider refresh lock & refresher serves `providers.models`, `POST /v1/providers/test`, and `libfx` agent turns (`refreshLock`) so expiring tokens refresh transparently without racing single-use rotated refresh tokens, and `HTTP 400` refresh failures (`invalid_grant` / `LIBFX_*_REFRESH_FAILED`) classify cleanly as `provider_auth` (never `bad_request`).
- **In-place `Sign in again` & `Update key` with zero downtime:** Re-authenticating an OAuth provider (`openai-chatgpt`, `grok`, `vercel`, `openrouter`, `huggingface`) or rotating an API key / service account updates sealed credentials in place on the existing `providerId` — preserving workspace default, model/effort/sampling settings, and every running or paused campaign with `0` SQL migrations, `0` background timers, and **Control-only** deployment (`0` Runner changes).

**What prompted this:** *"model providers have no indication of expired login or relogin option on them in settings."*

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — satisfies [`README.md`](../README.md) §1 rule 1 (every run requires a model provider; `thermite_providers`, sealed `thermite_secrets`, `providers.*` `CORE_ACTIONS`, `ProviderSignInManager`, and `Setup › Providers` already live in Core).
- **Smallest `PluginApi` hook needed:** `None`. Adds one optional additive callback `refreshLock?: (fn: () => Promise<void>) => Promise<void>` on `HarnessSessionSpec` (`packages/core/src/plugin/harness.ts`; `plugin-breaks.json` remains `[]`, `0` breaking changes for external harness plugins).
- **Idle cost when unused:** `0` background processes, `0` polling timers, `0` new DB tables/migrations, `0` Runner daemon updates, `0` changes to `@iammrduncan/magnesium`. Auth health is derived purely on read from existing sealed expiry / JWT `exp` claims plus non-secret failure metadata persisted in existing `thermite_providers.config`.

## 1. Research & prior art (Gate 2)

- **Thermite today (4 interlocked root causes found):**
  1. **No OAuth auto-refresh outside `libfx` inference, and no shared `refreshLock` (`cache.ts`, `handlers.ts`, `rest.ts`, `runtime.ts`, `harness.ts`):**
     - `providers.models` (`packages/control/src/door/handlers.ts:6779`) and `POST /v1/providers/test` (`packages/control/src/door/rest.ts:424`) read raw `providerStore.resolveCredentials(id)` and send `creds.accessToken` verbatim to `probeProviderModels` / `testProviderConnection` without checking `expiresAt` (or JWT `exp`) or attempting a refresh — even though `libfx/chatgpt.refreshChatgptCredentials`, `libfx/grok.refreshGrokCredentials`, `packages/control/src/providers/oauth.ts:160` (`refreshOAuthToken`), and `oauth.ts:185` (`exchangeServiceAccountToken`) already exist.
     - Consequently, once a short-lived OAuth access token expires between agent turns, `providers.models` fails with `HTTP 401: token_expired` and silently collapses to the 2-entry static catalog fallback, hiding live models in `ModelPicker` and Setup.
     - Furthermore, `packages/harness-libfx/src/harness.ts:450-452` wires `credentials` and `onCredentials` into `libfx`'s `createFxEngine`, but does **not** pass `refreshLock` — even though `libfx@0.0.18` (`node_modules/libfx/subscription.js:181-218`, `engine.js:1461`) explicitly supports `refreshLock` and re-reads credentials after acquiring the lock! Without a shared per-provider lock between `libfx` and Control's probe/test refresher, concurrent refreshes against rotating single-use refresh tokens (OpenAI / xAI) could spend the same refresh token twice and revoke the live session.
  2. **Zero auth-health or expiry visibility in `providers.list` and Setup UI (`actions.ts`, `store.ts`, `handlers.ts`, `SetupView.tsx`):**
     - `ProviderSummarySchema` (`packages/core/src/api/actions.ts:225-235`) has only `hasSecret: boolean` — no `authStatus`, `tokenExpiresAt`, `canRefresh`, or `authError`.
     - `SetupView.tsx:389-391` hardcodes `<M.Status tone={p.hasSecret ? "good" : "none"}>{p.hasSecret ? "Key sealed" : "Keyless"}</M.Status>` forever, even after `Test`, `providers.models`, or an active run hits `401` or `invalid_grant`.
     - Neither `handleModelBlock` (`packages/control/src/runtime.ts:3860-3883`) nor failed probes persist auth failure status on the provider record.
  3. **OAuth refresh failures (`HTTP 400` / `invalid_grant`) are misclassified as `bad_request` during runs (`recovery.ts`, `RunView.tsx`):**
     - Per RFC 6749 §5.2, OAuth token endpoints return `HTTP 400` (`invalid_grant` / `refresh_token_reused`) when a refresh token is expired or revoked. `libfx` throws `LIBFX_CHATGPT_REFRESH_FAILED` / `LIBFX_GROK_REFRESH_FAILED` with `status: 400`.
     - `AUTH_ERR_RE` in `packages/control/src/engine/recovery.ts:72-73` only matches `401`, `403`, and `expired token` (missing `token_expired`, `invalid_grant`, `refresh_token_reused`, `LIBFX_CHATGPT_REFRESH_FAILED`, `LIBFX_GROK_REFRESH_FAILED`, `LIBFX_GROK_ACCOUNT_CHANGED`). As a result, `BAD_REQUEST_ERR_RE` (`HTTP 400`) wins, pausing the run as `bad_request` instead of `provider_auth` and hiding the `Setup › Providers` recovery CTA (`modelError.isAuth === false`) in `RunView.tsx:5661`.
  4. **No in-place re-login or credential rotation (`signin.ts`, `rest.ts`, `ProviderPanel.tsx`, `SetupView.tsx`):**
     - `POST /v1/providers/signin/start` (`packages/control/src/providers/signin.ts:31-36`, `306-318`) has no `providerId` parameter and always calls `providerStore.connectProvider({ kind, ... })` without an ID, creating a **duplicate** `prv_*` row instead of updating the existing provider in place.
     - Deleting and re-adding a provider breaks every running/paused campaign referencing the old `providerId` and wipes workspace default, `defaultModel`, `defaultEffort`, `temperature`, `topP`, and custom `baseUrl`.
     - Similarly, API-key / gateway / service-account providers have no in-place `Update key` flow (`Edit endpoint` exists at `PATCH /v1/providers/:providerId/endpoint`, but there is no credential-only update path that preserves existing `name`, `baseUrl`, `config`, and `isDefault`).
- **Prior art:**
  - **IETF OAuth 2.0 [RFC 6749 §5.2 & §6](https://www.rfc-editor.org/rfc/rfc6749), [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628), and [RFC 9700 §4.14.2](https://www.rfc-editor.org/rfc/rfc9700):** `HTTP 400` `invalid_grant` as terminal refresh failure requiring interactive re-authorization; serialized single-flight refresh to safely handle refresh-token rotation without concurrent-redemption revocation.
  - **[`libfx`](https://github.com/vercel-labs/fx) (`libfx@0.0.18`, `subscription.js` / `chatgpt.js` / `grok.js`, already credited in `CREDITS.md`):** TLA+-modeled (`ProviderAuth.tla`) `createSubscriptionAuthorizer` using `5m` proactive skew, per-account `refreshLock` + double-check-after-lock, 1× reactive `401` retry, and `withoutCredentials` response masking.
  - **Magnesium `DeviceCodePanel` (`packages/design-system/src/providers/device-code-panel.tsx`):** Already implements device code, QR code, copy, expiry countdown, retry, and paste/redirect fallback — reusable directly inside an expanded `ProvidersTab` row with `0 LOC` in `packages/design-system`.
  - **VS Code / Linear / Vercel Integrations UX:** In-place `Sign in again` / `Reconnect` action on existing connections preserving connection ID and downstream references; calm status badges distinguishing auto-refreshing sessions from terminal re-auth failures; deep-linking from error banners directly to the failing connection.
- **Spikes / measurements:**
  - Verified all `37` entries in `packages/control/src/providers/providers-registry.json`: `5` sign-in providers (`openai-chatgpt` [`chatgpt_plan`], `grok` [`grok_plan`], `vercel` [`gateway` device→API key], `openrouter` [`api_key` + PKCE], `huggingface` [`api_key` + PKCE OAuth]), `1` cloud service-account provider (`vertex`), `26` API-key providers, `5` local/keyless HTTP providers.
  - Verified `libfx@0.0.18` `node_modules/libfx/types/libfx.d.cts:658` and `engine.js:1461` natively accept `refreshLock` on `codex` and `grok` engines.
  - Verified real-app patch mockup in headless Chromium via `npm run ui:mockup` (`provider-auth-refresh-and-relogin` phase) at `1440×900` and `390×844` in Light & Dark modes (`0` console/network errors, `0px` overflow). *Not tested yet:* live Control refresh-lock & OAuth token-rotation integration tests (gated on Gate 5 approval).

## 2. Key takeaways

1. **One pure Sans-I/O auth-status model in `@thermite/core` — zero false alarms on short-lived OAuth tokens:**
   - Add `ProviderAuthStatusSchema = z.enum(["valid", "refreshable", "expiring", "expired", "reauth_required", "none"])` and pure `deriveProviderAuthStatus(input, nowMs)` in `packages/core/src/providers/auth-status.ts` (zero `node:*`, zero `Date.now()`).
   - **Critical UX rule:** Do **not** flag `"expiring"` merely because a short-lived `1h` access token expires soon when `canRefresh === true` — that would permanently alarm healthy OAuth sessions. Only report `"expiring"` when `!canRefresh` and `expiresAtMs - nowMs <= 24h`; report `"refreshable"` when `canRefresh && expiresAtMs <= nowMs` (heals silently on next probe/Test/turn); report `"expired"` when `!canRefresh && expiresAtMs <= nowMs`; and report `"reauth_required"` whenever a refresh fails terminally (`invalid_grant` / `400` / `401`) or a live API rejects credentials (`401` / `403`).
2. **One shared per-provider `ProviderAuthCoordinator` (`packages/control/src/providers/refresh.ts`) across `libfx`, `providers.models`, and `POST /v1/providers/test`:**
   - Holds an in-process per-`providerId` async mutex (`withRefreshLock(providerId, fn)`), wired directly into `libfx` `createFxEngine({ refreshLock })` via additive `HarnessSessionSpec.refreshLock`.
   - `resolveFreshCredentials(provider, opts)` checks proactive expiry (`expiresAtMs - 5m <= nowMs`, deriving `expiresAtMs` from `creds.expiresAt` or JWT `exp` claim), acquires the lock, re-reads latest stored credentials (skipping refresh if another caller already rotated them), executes the provider-specific refresher (`refreshChatgptCredentials`, `refreshGrokCredentials`, `refreshOAuthToken` for `huggingface`, or `exchangeServiceAccountToken` for `vertex`), persists rotated credentials via `providerStore.updateCredentials`, and clears any recorded `reauth_required` state.
   - `probeWithRefresh` performs 1× reactive refresh + retry on `401` when `canRefresh` is true; on terminal refresh failure or non-refreshable `401`/`403`, persists scrubbed non-secret `authMeta: { status: "reauth_required", error, checkedAt }` in `thermite_providers.config._auth` (`0` SQL migrations, survives restarts, stripped from user config input in `cleanMaps`, automatically cleared on `updateCredentials` or successful `Test` / `providers.models`).
3. **Fix `recovery.ts` classification + record provider auth failures from live runs:**
   - Extend `AUTH_ERR_RE` (and error-code matching) in `packages/control/src/engine/recovery.ts` to recognize `LIBFX_CHATGPT_REFRESH_FAILED`, `LIBFX_GROK_REFRESH_FAILED`, `LIBFX_GROK_ACCOUNT_CHANGED`, `LIBFX_GROK_ACCOUNT_UNAVAILABLE`, `invalid_grant`, `token_expired`, `refresh_token_reused`, and `token refresh failed` **before** `BAD_REQUEST_ERR_RE` runs.
   - In `runtime.ts` `handleModelBlock`, when `reason === "provider_auth"` and `prov?.providerId` is known, persist `reauth_required` (scrubbed via `sanitizeProviderWarning`) on `providerStore` and invalidate `providerModelCache` — so clicking through to Setup › Providers immediately highlights the failing provider with its exact reason!
   - When `onCredentials` fires from `libfx` on successful refresh, clear `authMeta` (`status: "ok"`) and invalidate `providerModelCache` so stale fallback model lists heal automatically.
4. **In-place re-authentication & key rotation preserving `providerId` and active runs:**
   - Extend `POST /v1/providers/signin/start` (`START_SIGNIN_SCHEMA`) with optional `providerId?: string`. Validate provider exists (`404`) and `existing.kind === kind` (`400`, preventing cross-kind hijack). On completion (`poll` / `finish` / `handleCallback`), acquire `withRefreshLock(providerId)` and update credentials in place via `providerStore.updateCredentials(providerId, nextCreds)` (clearing stale keys if auth shape changed, clearing `config._auth`, invalidating `providerModelCache`), returning the updated `ProviderRecord` with its original `id`, `name`, `isDefault`, `defaultModel`, `defaultEffort`, `temperature`, `topP`, and `baseUrl` intact.
   - Add bounded owner-session-only `PATCH /v1/providers/:providerId/credentials` (exact twin of `PATCH /v1/providers/:providerId/endpoint` in `REST_NON_ACTION_ALLOWLIST` `owner_session_credential` + `portal.ts` `SPECIAL` + `thermite_audit`) for in-place `apiKey` / `serviceAccount` rotation without overwriting `name`, `baseUrl`, or `config`.
5. **Calm, zero-modal inline UX reusing existing Magnesium `DeviceCodePanel`:**
   - Every OAuth/sign-in provider row gets a **`Sign in again`** button (accent outline when `expired` / `reauth_required`, quiet `outline` when healthy); API-key/service-account providers get **`Update key`** (or **`Update credentials`** for `vertex`).
   - Clicking `Sign in again` expands the existing `<ProviderSignInFlow>` (`DeviceCodePanel` — device code, QR, countdown, paste fallback) inline inside that provider row (same expand pattern as `Edit endpoint`; opening one closes any other inline panel on that row). Completing re-auth refreshes `providers.list`, invalidates `ModelPicker`'s client cache (`MP.invalidateProviderModelsCache(p.id)`), and shows a calm green confirmation notice.
   - In `RunView.tsx`, when a run pauses on `provider_auth` and the failing `providerId` is known, the banner CTA becomes **`Sign in again in Setup`** linking to `#/setup/providers?reauth=<providerId>` so `ProvidersTab` automatically scrolls to and opens the inline re-auth panel for that provider.

## 3. Contract, UX & implementation

### `core/api` actions, Owner-Session routes & `PolicyGrant` (Gate 3 — Surface Parity)

Zero new `CORE_ACTIONS` (`88` unchanged). Additive non-secret response fields on existing read actions, plus one additive optional parameter on `POST /v1/providers/signin/start` and one bounded owner-session credential rotation route matching `AGENTS.md` Tenet #5:

| Surface / Action | HTTP / MCP / CLI | Auth / `PolicyGrant` | Idempotent? | Change |
| --- | --- | --- | --- | --- |
| `providers.list` *(extended)* | `GET /v1/providers` · `providers_list` · `thermite providers list` | `settings:read` | Yes | Adds optional non-secret `authStatus`, `tokenExpiresAt`, `canRefresh`, `authError`, `authCheckedAt` on `ProviderSummarySchema` (never returns secrets/tokens). |
| `providers.update` *(output extended)* | `PATCH /v1/providers/:providerId` · `providers_update` · `thermite providers update` | `settings:write` | Yes | Returns same enriched `ProviderSummarySchema`. |
| `providers.models` *(behavior + output)* | `GET /v1/providers/:providerId/models` · `providers_models` · `thermite providers models` | `settings:read` | Yes | Auto-refreshes expiring/401 OAuth & service-account tokens via `ProviderAuthCoordinator`; records `reauth_required` on terminal failure and clears on live success; adds optional `authStatus` on output. |
| `providers.signin_start` *(special, extended)* | `POST /v1/providers/signin/start` *(non-MCP)* | Owner browser session (`isOwnerSessionAuth`) + `thermite_audit` | No | Adds optional `providerId` (validates existence + `existing.kind === kind`) to refresh/replace credentials in place on completion. |
| `providers.test` *(special, extended)* | `POST /v1/providers/test` *(non-MCP)* | Owner browser session (`isOwnerSessionAuth`) + `thermite_audit` | Yes | Uses `ProviderAuthCoordinator` when `providerId` is passed (auto-refreshing if needed, recording `reauth_required` on 401/refresh failure or clearing on `ok: true`); adds optional `refreshed?: boolean` & `authStatus` to output. |
| `providers.credentials_update` *(new special)* | `PATCH /v1/providers/:providerId/credentials` *(non-MCP)* | Owner browser session (`isOwnerSessionAuth`) + `thermite_audit` | Yes | Rotates sealed `apiKey` or `serviceAccount` in place without mutating `name`/`baseUrl`/`config`; clears `config._auth` and invalidates model cache. Listed in `REST_NON_ACTION_ALLOWLIST` (`owner_session_credential`) & `portal.ts` `SPECIAL`. |

- **Agent wall & owner-session carve-out check:**
  - Internal `run_worker` / `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) across all Door actions and owner-session routes regardless of grant.
  - `POST /v1/providers/signin/start` (with or without `providerId`), `PATCH /v1/providers/:providerId/credentials`, and `POST /v1/providers/test` strictly enforce `requireOwnerSession` (`isOwnerSessionAuth(auth)` — rejecting all Bearer tokens including `autonomous_delegate` which holds `settings:*`, and rejecting `viaWebPairing` if restricted) and emit `thermite_audit` rows.
  - `providers.list` / `providers.models` remain safe for `viewer` / `operator` / MCP callers because `authStatus`, `tokenExpiresAt`, `canRefresh`, `authError` (scrubbed), and `authCheckedAt` contain strictly non-secret metadata.

### UX & IA check (Gate 4)

- **Nav / plugin slot:** Core **Setup › Providers** (`#/setup`, `ProvidersTab`) and existing **Run Workspace** alert banner (`RunView.tsx` `model-error-banner`). Zero new Core nav slots, zero new Setup tabs, zero new plugin UI slots, zero modals.
- **Clutter & subtraction:**
  - Replaces the misleading always-green `Key sealed` pill with accurate auth status (`Signed in`, `Sign-in expired`, `Expiring soon`, `Key sealed`, `Key rejected`, `Keyless`).
  - Adds one compact contextual action (`Sign in again` for sign-in providers; `Update key` / `Update credentials` for key/service-account providers) in the existing row action cluster.
  - Inline re-auth / key-update panels expand inside the row just like `Edit endpoint` (mutually exclusive per row so rows never stack multiple open forms; `0` extra DOM when closed).
  - **Left-border = selected only:** Zero colored or thick left borders on expired/rejected provider rows or inline auth notices — uses Magnesium `<M.Status>` (`6px` dot) and uniform `1px` `border-wrong-edge` / `border-needs-edge` / `border` hairlines.
- **One home, one word:** Setup › Providers is the single home for provider credentials and re-authentication. Consistent labels: **`Sign in again`** (OAuth / device / PKCE), **`Update key`** (API key / gateway), **`Update credentials`** (Vertex service account), **`Sign-in expired`** / **`Key rejected`** (terminal auth failure).
- **Real-app mockup verification:** Verified via `npm run ui:mockup` (`provider-auth-refresh-and-relogin` phase) in real headless Chromium at `1440×900` and `390×844` in Light & Dark modes, covering healthy OAuth (`Signed in`), terminal expired OAuth (`Sign-in expired` + inline `DeviceCodePanel` re-login), rejected API key (`Key rejected` + inline `Update key`), and `RunView` auth-paused deep-link (`Sign in again in Setup`) states (`0` console errors, `0` failed requests, `0px` horizontal overflow).

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/providers/auth-status.ts` + `index.ts` | Pure Sans-I/O `ProviderAuthStatus`, `ProviderAuthMeta`, `deriveProviderAuthStatus` (`zod`-only, explicit `nowMs`) | `~65` |
| `packages/core/src/api/actions.ts` | Additive optional `authStatus`, `tokenExpiresAt`, `canRefresh`, `authError`, `authCheckedAt` on `ProviderSummarySchema` & `authStatus` on `providers.models` | `~20` |
| `packages/core/src/plugin/harness.ts` | Optional additive `refreshLock` on `HarnessSessionSpec` (`plugin-breaks.json` stays `[]`) | `~5` |
| `packages/harness-libfx/src/harness.ts` | Forward optional `spec.refreshLock` to `Fx.createFxEngine` for `chatgpt_plan` & `grok_plan` | `~10` |
| `packages/control/src/providers/refresh.ts` | New `ProviderAuthCoordinator`: per-provider mutex (`withRefreshLock`), proactive + 1× reactive refresh (`chatgpt`, `grok`, `huggingface`, `vertex`), JWT `exp` helper, scrubbed failure persistence | `~160` |
| `packages/control/src/providers/{store,signin,cache}.ts` | `recordAuthState` + `_auth` guard in `store.ts`; in-place `providerId` re-auth in `signin.ts`; refresh-aware `cache.ts` | `~95` |
| `packages/control/src/engine/recovery.ts` + `runtime.ts` | Fix `AUTH_ERR_RE` for `LIBFX_*_REFRESH_FAILED` / `invalid_grant` / `token_expired`; wire `refreshLock` & `onCredentials` clear & `handleModelBlock` `reauth_required` recording | `~45` |
| `packages/control/src/door/{rest,handlers,portal}.ts` + `server.ts` | Enrich `toProviderSummary`; wire `ProviderAuthCoordinator` into `providers.models`, `POST /v1/providers/test`, `signin.ts`; add `providerId` to `START_SIGNIN_SCHEMA`; add `PATCH /v1/providers/:providerId/credentials` + `REST_NON_ACTION_ALLOWLIST` + `portal.ts` `SPECIAL` | `~95` |
| `packages/ui/src/app/{SetupView,ProviderPanel,ModelPicker,RunView,api,plugin-bridge}.tsx/.ts` | Apply approved `ui.patch`: status pills, inline `Sign in again` (`ProviderSignInFlow` with `providerId`) + `Update key`, `invalidateProviderModelsCache`, `#/setup/providers?reauth=<id>` deep-link | `~125` |

- **Schema / migrations:** `0` SQL migrations. Recorded non-secret auth state (`_auth`) lives in existing `thermite_providers.config` JSONB (never exposed to arbitrary user `config` writes; cleared on credential update or successful live probe).
- **Deployment impact (Gate 6):** **Control only** (Control + UI); **Runners do not need updating** (`0` files under `packages/runner/`).
- **Not in this phase:** Background periodic token-refresh daemons/cron jobs (tokens refresh lazily on use and on-demand via `Test` / `providers.models` — zero idle timers), multi-account OAuth pooling per provider row, or automatic run auto-resume after re-login (operator still clicks **Resume** explicitly).
- **Cut order if LOC bound is pressured:** Drop `RunView` `?reauth=<providerId>` auto-expand deep-link first (keep `#/setup` link); then drop in-place `Update key` (`PATCH /v1/providers/:providerId/credentials`) for API keys if needed; **never** cut the shared `refreshLock`, `recovery.ts` `invalid_grant` classification fix, `providers.models` / `Test` auto-refresh, honest `authStatus` pills, or OAuth in-place `Sign in again`.

## 4. Checklist (Gate 6)

**M1. Core Sans-I/O, Control refresh coordinator & security parity**
- [ ] Failing-first Sans-I/O unit tests for `deriveProviderAuthStatus` (valid OAuth with `canRefresh`, non-refreshable expiring `<24h`, expired without refresh token, refreshable expired access token, `reauth_required`, keyless, API key rejected).
- [ ] Failing-first tests for `recovery.ts` `classifyTrialError` / `classifyModelTurnError` proving `LIBFX_CHATGPT_REFRESH_FAILED` (`HTTP 400`), `LIBFX_GROK_REFRESH_FAILED` (`HTTP 400`), `invalid_grant`, `refresh_token_reused`, and `token_expired` classify as `provider_auth` (NOT `bad_request`).
- [ ] Failing-first Control tests for `ProviderAuthCoordinator`: proactive refresh before expiry, 1× reactive refresh on `401` across `providers.models` and `POST /v1/providers/test`, concurrent single-flight lock serialization (1 upstream token POST when `providers.models` + `POST /v1/providers/test` + `libfx` `refreshLock` race), rotated `refreshToken` persistence, terminal `invalid_grant` persisting scrubbed `reauth_required` without leaking tokens, and auto-clear on recovery.
- [ ] Failing-first Control tests for in-place `POST /v1/providers/signin/start` with `providerId` (updates existing row in place preserving `id`/`name`/`isDefault`/`defaultModel`/`defaultEffort`/`temperature`/`topP`/`baseUrl`; `404` on unknown `providerId`; `400` on kind mismatch; clears `reauth_required`; invalidates model cache) and `PATCH /v1/providers/:providerId/credentials` (updates `apiKey`/`serviceAccount` in place; `403` for Bearer tokens including `autonomous_delegate` and `run_worker`/`run_advisor`; emits `thermite_audit`).
- [ ] Unified surface parity verified: `packages/control/tests/api-parity-security.test.ts`, `npm run check:boundaries`, `npm run docs:generate -- --check`.

**M2. UI, browser E2E, docs & credits**
- [ ] Apply approved `git apply --3way docs/plan/v1/mockups/provider-auth-refresh-and-relogin/ui.patch` onto `v1`, switch `Api.listProviders` back to `createAppClient().call("providers.list", {})` (100% UI-on-Top once Core `ProviderSummarySchema` adds auth-health fields), and wire live `api.ts` (`providerId` on `startProviderSignIn`, `updateProviderCredentials`, `invalidateProviderModelsCache`).
- [ ] Real headless Chromium Playwright check against `npm run dev:portal` at `1440×900` & `390×844` in Light & Dark modes: verify `Signed in`, `Sign-in expired`, inline `Sign in again` (`DeviceCodePanel` expand/cancel/complete), `Update key`, `RunView` auth-paused deep-link, `0` console/page/HTTP errors, `0px` horizontal overflow, and `0` non-selected colored left borders.
- [ ] Full fast suite passes: `npm run check -- --all`, `node scripts/checks/public.mjs --untracked` (`0` hits), `npm run ui:mockup:patch -- check`.
- [ ] Update `docs/reference/api-mcp-cli.md` (`npm run docs:generate`), `CREDITS.md` (RFC 6749 / RFC 8628 / RFC 9700 citations), and `docs/plan/v1/requirements.md` (`REQ-124`–`REQ-125` as `Implemented`) in the same commit *(archive phase doc + mockup folder to `_completed/` only after owner completes Human Checks below)*.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] On live Control with an expired or tested ChatGPT Plan / OAuth provider in **Setup › Providers**, verify expired status is shown clearly, click **Sign in again**, complete device-code auth, and confirm the existing provider updates in place (same ID, default model/effort intact, live model list restored, and any paused run resumes cleanly without re-selecting providers).

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Include in-place `Update key` (`PATCH /v1/providers/:providerId/credentials`) for API-key & service-account providers alongside OAuth `Sign in again`?** *Recommended default:* **Yes** — symmetric UX for every credentialed provider (rotate a revoked API key or Vertex JSON in place without breaking active runs or losing default model/sampling settings), reusing the exact `isOwnerSessionAuth` + `thermite_audit` wall as `PATCH /v1/providers/:providerId/endpoint`.
2. **Persist non-secret auth failure state (`_auth`) in existing `thermite_providers.config` JSONB (`0` SQL migrations) vs. adding a new SQL migration column?** *Recommended default:* **Existing `thermite_providers.config` (`_auth` reserved key stripped from user input)** — `0` SQL migrations, survives Control restarts, zero schema risk, and cleanly cleared on `updateCredentials` or successful live probes.
3. **Deep-link from a `provider_auth`-paused Run Workspace banner directly to `#/setup/providers?reauth=<providerId>` (auto-expanding the failing provider's inline re-auth panel)?** *Recommended default:* **Yes** — 1 click from a stalled run straight to the exact provider's `Sign in again` / `Update key` panel, zero extra chrome on healthy runs.
4. **Proactive refresh window (`5m` before expiry matching `libfx`'s `refreshSkewMs`) + 1× reactive refresh on `401`?** *Recommended default:* **Yes** — matches `libfx`'s TLA+-modeled `ProviderAuth.tla` skew exactly, stays 100% reactive-on-use (`0` background timers), and shares one per-provider `refreshLock` with `libfx` so rotated single-use refresh tokens never race.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-16` · Decisions locked: Decisions 1–4 locked to Recommended defaults (`Update key` via `PATCH /v1/providers/:providerId/credentials`, non-secret `_auth` in `thermite_providers.config` with `0` migrations, `#/setup/providers?reauth=<providerId>` RunView deep-link, `5m` proactive skew + 1× reactive `401` retry behind shared per-provider `refreshLock`).

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/provider-auth-refresh-and-relogin.md`.*
- **Plan vs. built deltas:** `<pending Gate 6>`
- **Actual LOC vs. bound:** `<pending Gate 6>`
- **Not tested / follow-ups:** `<pending Gate 6>`
