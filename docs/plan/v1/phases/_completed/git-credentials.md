# Sealed Git Credentials, Private Repo Mirroring & Push/PR Sync

**Track:** `Phase / Architecture`  
**Status:** `Completed & Verified (2026-12-09)` *(Locked 2026-12-04; Wave 1 built & verified 2026-12-07; deployed & archived 2026-12-09)*  
**Intake (Gate 1):** Owner report that Git has no way to accept credentials for cloning private repos or pushing champions · Wave / Goal `v1.0`  
**UX Mockup (Gate 4):** Verify directly in real browser (`1440px` & `390px`, Light & Dark) · **LOC bound:** `<= 1,800`

- **Sealed Git credentials on Control (HTTPS PAT, pasted SSH key, or 1-click generated Ed25519 deploy key):** Store metadata in `thermite_git_credentials` and AES-256-GCM sealed secrets in `thermite_secrets` (reusing `packages/control/src/secrets.ts`), strictly behind owner-session-only non-MCP REST endpoints — never exposed to MCP, delegated agents, workers, runners, YAML, events, or logs.
- **Authenticated private clone/fetch & push/tag/PR sync:** Wire a single host- and prefix-scoped `runGitWithAuth` engine into both bare mirroring (`worktrees.ensureBareMirror` for runs & Teacher bootstrap) and `git-sync` (HTTPS + SSH push/tag + forge PR/MR APIs), add `openssh-client` to `deploy/Dockerfile`, and connect `Setup › Git & Sync` defaults to `git-sync`.
- **Test connection (`git ls-remote`) & New Campaign preflight:** Let owners test any credential against a repository URL in **Setup › Git & Sync**, auto-match credentials by host/path prefix in **Campaigns › New Campaign** (with optional explicit pin + Dry Run `gitCheck`), and block embedded `https://user:token@...` URLs from leaking into campaigns or `.git/config`.

**What prompted this:** Owner report:
> "plan a fix for git. it has no way to take git credentials of any kind in order to be able to push, clone private repos, etc..."

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` (`@thermite/core`, `@thermite/control`, `@thermite/runner`, `@thermite/ui`, `deploy/Dockerfile`) — private repo mirroring (`ensureBareMirror`), Teacher bootstrap, and `git-sync` champion pushing are core Control capabilities.
- **Smallest `PluginApi` hook needed:** `None` (passes a `GitAuthProvider` into the bundled `git-sync` plugin factory in `runtime.ts` while preserving backwards-compatible fallback to `secrets.forPlugin("git-sync")`).
- **Idle cost when no credentials are configured:** `0` processes, `0` timers, `0` temp files; public repos work identically to today.

---

## 1. Research & prior art (Gate 2 — Verified Codebase Audit)

### 1.1 Every Git Invocation Site & Exact Auth Gaps Found
1. **Control bare mirror & worktrees (`packages/control/src/walls/worktree.ts:24–33, 113–124`):**
   - Hardcodes `-c core.sshCommand=false` and `GIT_TERMINAL_PROMPT=0` with **zero credential lookup or injection**.
   - Every private HTTPS clone/fetch fails (`could not read Username... terminal prompts disabled`) and every SSH repo (`git@host:org/repo.git`, `ssh://...`) fails (`core.sshCommand=false` runs `/bin/false`). Affects both normal runs (`runtime.ts:1271, 1688`) and Teacher bootstrap (`engine/bootstrap.ts:707, 721`).
   - Error throwing at `worktree.ts:31` performs **no credential redaction** — embedded URL tokens leak into `<mirror>.git/config`, `thermite_campaigns.repo_url`, logs, and SSE `control.error`.
2. **Bundled `git-sync` (`packages/control/src/plugins/git-sync/pull.ts:10`, `index.ts:251–326, 437–445`, `runtime.ts:2322–2337`):**
   - `pull.ts:10` also hardcodes `-c core.sshCommand=false` — **SSH push is completely broken**.
   - `git-sync` reads `secrets.forPlugin("git-sync")` (`git_token`, `github_token`, `gitlab_token`, `gitea_token`), **but zero endpoints anywhere in Control write `plugin:git-sync` secrets!**
   - `runtime.ts:2336` initializes `git-sync` with hardcoded `{ bundlesDir }` and **never reads `thermite_settings` (`section = 'git'`)** saved by `SetupView.tsx:389–445` (`GitTab`).
   - Only supports one token per forge (no per-host or per-org/repo `pathPrefix` scoping).
3. **Production Docker image (`deploy/Dockerfile:30`):**
   - Runs `apt-get install -y --no-install-recommends git ca-certificates curl` — **`openssh-client` (`ssh`, `ssh-keygen`) is NOT installed** in the Control container!
4. **Runners (`packages/runner/src/git-fetch.ts:14–53`, `worker.ts:243–253`, `packages/control/src/git-http.ts`):**
   - **Confirmed:** Runners NEVER talk to upstream Git remotes — Control always dispatches `repoUrl = "${gitBaseUrl()}/git/${repoId}.git"` with an ephemeral 15-min `thm_git_*` token. **Upstream Git credentials never leave Control.**
   - Minor runner hardening found: `git-fetch.ts:45–46` passes `-c http.extraHeader=Authorization: Bearer ${tok}` on argv (visible in `/proc/<pid>/cmdline`); switch to `GIT_CONFIG_COUNT=1` env + safe flags (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.sshCommand=false`, `protocol.ext.allow=never`).
5. **Existing reusable Control infrastructure:**
   - `packages/control/src/secrets.ts`: AES-256-GCM sealing (`createSecretsStore(sql, keyPath)` backed by `thermite_secrets`, AAD bound to `${scope}:${name}`).
   - `packages/control/src/providers/store.ts`: Exact metadata-table + `thermite_secrets` + `EXISTS(...) AS has_secret` reference pattern.
   - `packages/control/src/door/rest.ts:400–417, 677–713`: `isOwnerSessionAuth(auth)` strict owner-session gate (blocks all Bearer tokens including `autonomous_delegate` and `owner`-profile Bearer tokens, plus MCP).
   - `packages/control/src/providers/ssrf.ts`: `isBlockedProviderIp`, `assertSafeProviderUrl`, `verifySafeProviderHost` for SSRF-safe host checks.
   - `packages/control/src/plugins/git-sync/pull.ts:33–42` & `index.ts:251–272`: `scrubStrings` & `GIT_CONFIG_COUNT` HTTPS auth env pattern.
   - **v0.2.x prior art (`docs/_site/src/content/docs/how-to/campaigns/private-repository.md`):** Host-bound Git access entries, Control-generated Ed25519 deploy keys (only public key ever shown), HTTPS PATs (`x-access-token` / `oauth2`), port-443 SSH aliases (`ssh.github.com:443`, `altssh.gitlab.com:443`), and zero-disk "Try it on a repository" check.

---

## 2. Key Architectural & Security Decisions

### 2.1 Security Boundaries (Non-Negotiable)
1. **Owner-session-only, non-MCP routes:** Because `autonomous_delegate` has `"settings:*"` (`packages/core/src/policy/profiles.ts:8–17`), Git credential endpoints MUST NOT be `CORE_ACTIONS` / MCP tools and MUST NOT live in `thermite_settings`. All credential CRUD, keygen, and live test routes live in `packages/control/src/door/rest.ts` gated by **`isOwnerSessionAuth(auth)`** (`401` unauthenticated, `403 "Owner session required."` for any Bearer token or MCP caller) with `cache-control: no-store`.
2. **Never return raw secrets:** `GET /v1/git/credentials`, `POST`, `PATCH`, `campaigns.dry_run`, and `campaigns.create` NEVER return `token`, `privateKey`, or `passphrase` — only non-secret metadata (`id`, `name`, `kind`, `forge`, `host`, `pathPrefix`, `username`, `sshPublicKey`, `fingerprint`, `hasSecret`, `isDefault`).
3. **Reject embedded URL credentials:** `parseCampaignYaml`, `campaigns.validate`, `campaigns.dry_run`, `campaigns.create`, and `POST /v1/git/credentials/test` reject HTTP/HTTPS URLs containing userinfo (`https://user:token@...`) with a clear `VALIDATION_ERROR` instructing the user to store the token in **Setup › Git & Sync**. (SSH `git@host:org/repo.git` / `ssh://git@host/...` has username only and is allowed.)
4. **Harden `SECRET_PATCH_KEYS`:** Add `pat`, `gitToken`, `git_token`, `privateKey`, `private_key`, `sshKey`, `sshPrivateKey`, `passphrase` to `SECRET_PATCH_KEYS` in `handlers.ts` and reject secret keys in `settings.update` (`git` section).
5. **Cross-host exfiltration defense:**
   - Every credential is bound to an exact normalized `host` (with optional port-443 aliases: `github.com` ↔ `ssh.github.com:443`, `gitlab.com` ↔ `altssh.gitlab.com:443`) and optional `pathPrefix`.
   - `POST /v1/git/credentials/test` with a stored `credentialId` refuses any `repoUrl` whose host doesn't match the stored credential's `host` (mirroring `POST /v1/providers/test`!).
   - HTTPS auth scopes `http.<origin[/prefix]>.extraHeader` via `GIT_CONFIG_COUNT` env so HTTP 30x redirects to another host NEVER receive the `Authorization` header.
   - SSRF host validation blocks cloud metadata & reserved IPs (`isBlockedProviderIp`) unless explicitly loopback in tests.
6. **Universal secret scrubbing:** Every git execution path (`worktree.ts`, `git-sync`, `bootstrap.ts`, `testGitConnection`, `runtime.ts`) runs stderr/stdout through `scrubGitOutput(text, activeSecrets)` redacting `AUTHORIZATION:`, `PRIVATE-TOKEN:`, `://user:pass@`, PEM private key blocks, raw tokens, URI-encoded tokens, base64(`user:token`), and passphrases.

### 2.2 Storage & DB Migration (`011_git_credentials`)
- Add `"thermite_git_credentials"` to `CONTROL_TABLES` in `packages/control/src/record/migrations.ts` (update `CONTROL_TABLES.length` test in `packages/control/tests/record.test.ts:33` from `23` → `24`).
- Table `thermite_git_credentials`:
  - `id TEXT PRIMARY KEY` (`gcr_<12 hex>`)
  - `name TEXT NOT NULL`
  - `kind TEXT NOT NULL` (`'https_pat' | 'ssh_key'`)
  - `forge TEXT` (`'github' | 'gitlab' | 'gitea' | 'generic' | null`)
  - `host TEXT NOT NULL` (normalized lowercase hostname, e.g. `github.com`)
  - `path_prefix TEXT` (optional normalized org/repo prefix, e.g. `my-org` or `my-org/repo`)
  - `username TEXT` (optional HTTPS username; defaults to `x-access-token` for GitHub/Gitea/generic, `oauth2` for GitLab)
  - `ssh_public_key TEXT` (non-secret public key for SSH deploy keys)
  - `fingerprint TEXT` (non-secret SSH `SHA256:...` fingerprint)
  - `known_hosts TEXT` (optional pinned host key line(s))
  - `api_base TEXT` (optional self-hosted forge API base URL for PR/MR sync)
  - `is_default BOOLEAN NOT NULL DEFAULT FALSE`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `ALTER TABLE thermite_campaigns ADD COLUMN IF NOT EXISTS git_credential_id TEXT REFERENCES thermite_git_credentials(id) ON DELETE SET NULL` — lets a campaign pin a credential ID in DB while keeping `thermite.yaml` 100% portable and secret-free!
- Sealed secret in `thermite_secrets`: `scope = 'git_cred:' || id`, `key = 'secret'`, JSON `{ token }` or `{ privateKey, passphrase? }`. Deleted atomically when removing a credential.

### 2.3 Safe Git Auth Injection (`packages/control/src/git/exec.ts` & `packages/control/src/git/credentials.ts`)
1. **Remote URL parser & matcher (`packages/core/src/git/remote.ts` — pure, zero-I/O):**
   - Parses `https://host[:port]/path`, `http://...`, `ssh://[user@]host[:port]/path`, and SCP `git@host:path` into `{ transport: "https" | "ssh" | "local", host, port, origin, repoPath, hasEmbeddedCredentials }`.
   - `validateSafeRepoUrl(raw)` rejects embedded credentials in HTTP/HTTPS URLs.
   - `matchGitCredential(remote, credentials, explicitId?)`:
     - If `explicitId` set: requires matching transport + matching host (with `ssh.github.com:443` / `altssh.gitlab.com:443` alias support), else returns clear mismatch error.
     - Else: filters by matching transport + host + (`!pathPrefix` or `repoPath` equals/starts with `pathPrefix/`), picks longest `pathPrefix` → `isDefault` → newest.
2. **HTTPS PAT injection (`runGitWithAuth`):**
   - Sets `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GCM_INTERACTIVE=never`, `GIT_CONFIG_COUNT=2`:
     - `credential.helper = ""`
     - `http.<origin[/prefix]>.extraHeader = AUTHORIZATION: basic <b64(username:token)>`
   - Keeps `-c core.sshCommand=false` on argv. Zero temp files, zero argv secret exposure.
3. **SSH key injection (`runGitWithAuth`):**
   - Requires `openssh-client` in `deploy/Dockerfile:30`.
   - **Crucial Git precedence fix:** When SSH auth is active, **omit** `-c core.sshCommand=false` from argv (since `-c` overrides `GIT_SSH_COMMAND`!) while keeping `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.ext.allow=never`.
   - Create ephemeral `0o700` temp dir (`mkdtemp`), write `<dir>/id_key` (`0o600`), write `<dir>/known_hosts` (`0o600`) if configured, build single-quoted `GIT_SSH_COMMAND`:
     `ssh -i '<dir>/id_key' -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o ProxyCommand=none -o ConnectTimeout=15 -o StrictHostKeyChecking=<yes|accept-new> -o UserKnownHostsFile='<dir>/known_hosts' [-o BatchMode=yes]`
   - If `passphrase` is provided: omit `-o BatchMode=yes`, write ephemeral `0o700` `SSH_ASKPASS` helper reading passphrase from `<dir>/pass` (`0o600`) with `SSH_ASKPASS_REQUIRE=force`.
   - Unconditionally `rm(dir, { recursive: true, force: true })` in `finally`.
4. **1-click Ed25519 deploy key generation:**
   - Generates an Ed25519 keypair via `ssh-keygen -t ed25519 -N "" -C "thermite@<host>"` inside a `0o700` temp dir (cleaned up immediately in `finally`), computes `SHA256:...` fingerprint, seals private key in `thermite_secrets`, stores `ssh_public_key` + `fingerprint` in `thermite_git_credentials`, and returns the copyable public key to the UI!
5. **Test connection (`git ls-remote`):**
   - Runs `git ls-remote --heads --tags --symref -- <repoUrl>` with 15s timeout via `runGitWithAuth` (nothing kept on disk), parses default branch (`ref: refs/heads/<branch>\tHEAD`), head SHA, and ref count, and returns `{ ok, latencyMs, defaultBranch?, headCommit?, refCount?, error? }` with all errors scrubbed.
6. **Wiring into `worktrees`, `bootstrap`, and `git-sync`:**
   - Pass `resolveAuth: (repoUrl, explicitCredId?) => Promise<GitAuthContext | null>` into `createWorktreeManager()` (`worktree.ts`) and `createGitSyncPlugin()` (`runtime.ts:2322–2337`).
   - `git-sync` reads live defaults from `thermite_settings` (`section = 'git'`, `{ mode, remote }`) and resolves credentials from `GitCredentialStore` (for HTTPS push, SSH push, and GitHub/GitLab/Gitea PR/MR APIs) with backwards-compatible fallback to `secrets.forPlugin("git-sync")`.

---

## 3. Contract, UX & Implementation

### 3.1 API Endpoints & `PolicyGrant` (Gate 3 — Surface Parity)

| Endpoint / Action | Transport | Auth / `PolicyGrant` | Notes |
| --- | --- | --- | --- |
| `GET /v1/git/credentials` *(new, non-MCP)* | REST only (`SPECIAL`) | `isOwnerSessionAuth` | Metadata list only (`no-store`); never secrets |
| `POST /v1/git/credentials` *(new, non-MCP)* | REST only (`SPECIAL`) | `isOwnerSessionAuth` | Create HTTPS PAT, pasted SSH key, or `generateSshKey: true` Ed25519 deploy key |
| `PATCH /v1/git/credentials/:credentialId` *(new, non-MCP)* | REST only (`SPECIAL`) | `isOwnerSessionAuth` | Edit metadata and/or rotate secret |
| `DELETE /v1/git/credentials/:credentialId` *(new, non-MCP)* | REST only (`SPECIAL`) | `isOwnerSessionAuth` | Deletes metadata + `thermite_secrets` row |
| `POST /v1/git/credentials/test` *(new, non-MCP)* | REST only (`SPECIAL`) | `isOwnerSessionAuth` | `git ls-remote` check; enforces host match for stored `credentialId` |
| `campaigns.dry_run` *(extended)* | HTTP / MCP / CLI | `runs:read` | Optional `repoUrl?`, `gitCredentialId?` → returns non-secret `gitCheck?` |
| `campaigns.create` *(extended)* | HTTP / MCP / CLI | `runs:write` | Optional `gitCredentialId?` stored on `thermite_campaigns.git_credential_id` |

- **Portal catalog & tests:** Register the 5 non-MCP routes in `SPECIAL` (`packages/control/src/door/portal.ts`), update `nonMcpEndpoints` count in `packages/control/tests/portal.test.ts` (`33` → `38`), update `CONTROL_TABLES.length` in `packages/control/tests/record.test.ts` (`23` → `24`), and run `npm run docs:generate`.

### 3.2 UX & IA check (Gate 4)
- **Setup › Git & Sync (`packages/ui/src/app/SetupView.tsx`, `GitTab`):**
  - Keep **Champion sync defaults** (`mode`, `remote`), now actually read by `git-sync` on Control!
  - Add **Git credentials** section matching `ProvidersTab` visual polish:
    - Saved credential cards: `name`, `HTTPS PAT` / `SSH Key` badge, `host` (+ optional `pathPrefix`) in mono, `Secret sealed` good status, optional `Default` badge, copyable SSH public key + fingerprint (for SSH keys), plus **Test**, **Edit / Rotate**, and **Remove** buttons.
    - **Add credential** fold/form with 3 clean tabs (`M.Segmented`): **HTTPS Token (PAT)**, **Generate SSH Deploy Key** (1-click Ed25519 keygen → displays copyable public key right away!), and **Paste SSH Key** (+ optional passphrase & `known_hosts`).
    - Inline **Test on repository** drawer/row (`repoUrl` input → runs `git ls-remote` → shows `Connected · main · 12 refs (340ms)` or scrubbed error).
    - Clear security note: credentials are AES-256-GCM sealed on Control, never returned to the browser/MCP, and never exposed to workers or runners.
- **Campaigns › New Campaign (`packages/ui/src/app/CampaignsView.tsx`):**
  - Immediately reject/warn if user pastes an `https://token@...` URL with embedded credentials.
  - When `repoUrl` is non-empty, show a compact **Git authentication** row directly under Repository URL: displays auto-matched credential (or `Public / no credential`), selector (`Auto-match by host`, `None (public repo)`, or pin a specific credential), and a quick `#/setup/git` link.
  - Show `dryRun.gitCheck` in **Preflight Dry Run** alongside `dryRun.modelCheck` (warning if `push`/`pr`/`tag` has no matching credential or if `pr` mode is paired with an SSH-only key).

---

## 4. Swarm Execution Plan (Parallel File-Disjoint Workstreams)

### Wave 0 — Core Remote Parser, API Contracts & Typed UI Client (1 worker — merge first)
**Worker `git-core`** *(est. ~320 LOC)*
- `packages/core/src/git/remote.ts` *(new)* & `packages/core/src/git/index.ts` *(new)* & `packages/core/src/index.ts` — pure `parseGitRemoteUrl`, `validateSafeRepoUrl`, `matchGitCredential`, `hostsMatchWithAliases` (`github.com` ↔ `ssh.github.com:443`, `gitlab.com` ↔ `altssh.gitlab.com:443`), `GitCredentialSummary` / `GitCheck` types.
- `packages/core/src/api/actions.ts` — extend `campaigns.dry_run` (`repoUrl?`, `gitCredentialId?` input; `gitCheck?` output) and `campaigns.create` (`gitCredentialId?` input).
- `packages/ui/src/app/api.ts` — typed REST client helpers: `listGitCredentials`, `createGitCredential`, `updateGitCredential`, `deleteGitCredential`, `testGitCredential`, re-exported `GitCredentialSummary` / `GitCheck` types + `parseGitRemoteUrl` / `validateSafeRepoUrl`.
- `packages/core/tests/git-remote.test.ts` *(new)* — unit tests for HTTPS/SSH/SCP parsing, embedded credential rejection, host/prefix matching, and port-443 aliases.

### Wave 1 — 3 Parallel, File-Disjoint Workers (run concurrently after Wave 0 merges)
- **Worker A: `ctrl-git-store-exec`** *(est. ~580 LOC)*
  - `packages/control/src/record/migrations.ts` (`011_git_credentials` + `thermite_campaigns.git_credential_id`) & `packages/control/tests/record.test.ts` (`23` → `24`).
  - `packages/control/src/git/credentials.ts` *(new)* — `createGitCredentialStore(sql, secrets)` (CRUD, AES-256-GCM sealing, Ed25519 keygen + fingerprint, host/prefix resolution).
  - `packages/control/src/git/exec.ts` *(new)* — `runGitWithAuth`, `testGitConnection` (`git ls-remote`), `scrubGitOutput` (HTTPS `GIT_CONFIG_COUNT`, SSH ephemeral `0o700` dir + `GIT_SSH_COMMAND` + optional `SSH_ASKPASS`, SSRF checks).
  - `packages/control/src/walls/worktree.ts` — accept optional `resolveAuth` in `createWorktreeManager`, pass `gitCredentialId?` into `ensureBareMirror`, scrub all git errors via `scrubGitOutput`.
  - `packages/control/src/plugins/git-sync/{index.ts,pull.ts}` — accept `GitAuthProvider` + live `getGitSettings`, support SSH push alongside HTTPS push and forge PR APIs via matched `GitCredentialStore` credentials (with fallback to `plugin:git-sync` secrets).
  - `packages/runner/src/git-fetch.ts` — harden job token passing from argv `-c` to `GIT_CONFIG_COUNT` env + safe git flags.
  - `deploy/Dockerfile` — add `openssh-client` to `apt-get install` at line 30.
  - `packages/control/tests/git-credentials.test.ts` *(new)* — tests sealing, Ed25519 keygen, host/prefix matching, HTTPS + SSH auth env & cleanup, real local `git ls-remote` & `ensureBareMirror` & `git-sync` push against a local bare/HTTP test remote, and full secret redaction in error outputs.
- **Worker B: `ctrl-git-door`** *(est. ~380 LOC)*
  - `packages/control/src/server.ts` & `packages/control/src/runtime.ts` — instantiate `gitCredentialStore = createGitCredentialStore(sql, secrets)`, pass to Door, REST, `createWorktreeManager`, `bootstrap`, and `createGitSyncPlugin` (plus reading `thermite_settings['git']` dynamically).
  - `packages/control/src/door/rest.ts` & `packages/control/src/door/portal.ts` — add the 5 `isOwnerSessionAuth`-gated REST routes (`/v1/git/credentials`, `/:id`, `/test`) with `no-store` & SSRF/host-match guards; register in `SPECIAL`.
  - `packages/control/src/door/handlers.ts` — harden `SECRET_PATCH_KEYS` + `settings.update` (`git` section), reject embedded URL credentials in `campaigns.validate`/`dry_run`/`create`, add `gitCheck` in `campaigns.dry_run`, store `git_credential_id` on `campaigns.create`, and read `git_credential_id` when resolving repo mirror/sync.
  - `packages/control/src/campaigns/yaml.ts` — reject embedded HTTP/HTTPS credentials in `repo:` URL.
  - `packages/control/tests/git-door.test.ts` *(new)* & `packages/control/tests/portal.test.ts` (`33` → `38`) — verify 401 unauth, 403 for `autonomous_delegate` & `owner` Bearer tokens & `run_worker`/`run_advisor`, 0 MCP exposure, cross-host test rejection, embedded URL token rejection, `dry_run.gitCheck`, and secret never returned in any response.
- **Worker C: `ui-git-setup-campaign`** *(est. ~420 LOC)*
  - `packages/ui/src/app/SetupView.tsx` (`GitTab`) — full Git credentials management UI (list, add HTTPS PAT / generate Ed25519 deploy key / paste SSH key, copy public key, inline Test connection, Edit/Rotate, Remove, all with real `[i]` tooltips).
  - `packages/ui/src/app/CampaignsView.tsx` — embedded-credential URL warning/block, compact **Git authentication** auto-match/override row under Repository URL, pass `repoUrl` + `gitCredentialId` to `campaigns.dry_run` & `campaigns.create`, display `dryRun.gitCheck` in Preflight Dry Run.

### Wave 2 — Integration, Docs & Playwright Verification (1 integrator + 1 verifier)
- Merge Wave 1 branches onto `v1`, run `npm run docs:generate`, update `docs/v1-quickstart.md` (and `docs/plan/v1/phases/git-credentials.md` after verification).
- Run `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `test`, `build:ui`) + `generate-api-docs.mjs --check`.
- Playwright Chromium verification (`1440px` & `390px`, Light & Dark): Setup › Git credential creation (PAT + 1-click Ed25519 deploy key + copy public key + Test connection against local bare repo), New Campaign auto-match + Dry Run `gitCheck` + embedded-token rejection, zero console errors, zero overflow.

---

## 5. Checklist (Gate 6)

**M1. Core & Security**
- [x] `git-remote.test.ts` passes in `< 1s` (HTTPS/SSH/SCP parsing, embedded credential refusal, host/prefix matching, port-443 aliases).
- [x] `git-door.test.ts` proves owner-session-only gate (`403` for `autonomous_delegate`, `owner` Bearer tokens, `run_worker`/`run_advisor`), zero MCP exposure, cross-host test rejection, and zero secret leakage in responses/errors/YAML/events.

**M2. Integration, UI & Docs**
- [x] `git-credentials.test.ts` proves real private clone/fetch (`ensureBareMirror`), `git ls-remote` test, SSH & HTTPS push (`git-sync`), Ed25519 keygen, temp-dir cleanup, and error redaction.
- [x] `deploy/Dockerfile` includes `openssh-client`; `packages/runner/src/git-fetch.ts` uses `GIT_CONFIG_COUNT` env.
- [x] Real browser check at `1440px` & `390px` in Light & Dark: Setup › Git credentials CRUD + deploy keygen + Test connection, New Campaign Git auth selector + `dryRun.gitCheck`, zero console errors, zero overflow.
- [x] `npm run check -- --all` + `generate-api-docs.mjs --check` pass; docs updated in same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Add a GitHub/GitLab PAT or generated Ed25519 deploy key in **Setup › Git & Sync**, run **Test connection** on a real private repo, start a campaign on it, and confirm champion push/PR succeeds.

---

## 6. Open Questions & Owner Sign-Off (Gate 5 — Locked 2026-12-04)

1. **Include 1-click Ed25519 SSH deploy key generation right in Setup › Git?** **Locked:** Yes — alongside HTTPS PAT and Paste SSH Key.
2. **Strict owner-session-only (`isOwnerSessionAuth`) for all `/v1/git/credentials*` endpoints?** **Locked:** Yes — blocks MCP and all Bearer tokens including `autonomous_delegate`.
3. **SSH host key checking default (`known_hosts`):** **Locked:** `StrictHostKeyChecking=accept-new` when unpinned; `StrictHostKeyChecking=yes` whenever pinned `known_hosts` lines are supplied.

- **Owner Sign-Off:** `[x] Approved to build` — Owner · Date: `2026-12-04` · Decisions locked above.
