# Bundled `git-sync` Plugin

Bundled core plugin (`packages/control/src/plugins/git-sync/`) that synchronizes promoted champion commits to external Git remotes and forges (GitHub, GitLab, Gitea/Forgejo), generates incremental Git bundles for `thermite pull`, and pushes run branches on demand.

## Unified Actions (`PluginApi.registerActions`)

All three actions are declared in [`index.ts`](./index.ts), scope-checked by `runId`, and exposed via REST, policy-filtered MCP (`git-sync_*`), `/v1/catalog.json`, and `thermite plugin git-sync <subcommand>`:

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `git-sync.sync_now` | `POST /v1/plugins/git-sync/sync` | `git-sync:write` | Synchronize a run's champion commit (or explicit `attemptId`) according to its `git.onChampion` policy and emit `git.sync_finished`. |
| `git-sync.pull_bundle` | `POST /v1/plugins/git-sync/pull` | `git-sync:read` | Create and verify a full or incremental `.bundle` file confined inside `bundlesDir` for fast `thermite pull`. |
| `git-sync.push_to_remote` | `POST /v1/plugins/git-sync/push-to-remote` | `git-sync:write` | Push a run's champion, frontier, or branch to an explicit `targetRemoteUrl` with optional `branch` and `gitCredentialId`. |

Provided API (`t.provide`): `{ syncChampion, pullRun, pushToRemote }` (`GitSyncProvidedApi`).

## Champion Sync Policies (`git.onChampion`) & Forge Support

When a champion is promoted (or `git-sync.sync_now` runs), `git-sync` updates `refs/heads/<branch>` (default `thermite/<campaignId>/<runId>`) and applies `git.onChampion` from the campaign manifest (falling back to live Git settings when set to `none`):

| `git.onChampion` | Behavior |
| --- | --- |
| `none` | Updates the run branch in Control's local bare repository only (no outbound push). Runs with `gitMode: "internal_mirror"` or `"internal_managed"` always stay local. |
| `push` | Pushes the champion commit to `<branch>` on the configured remote. |
| `tag` | Creates an annotated tag `thermite/<campaignId>/champ-<N>` and atomically pushes both the branch and tag (rolling back the local tag if push fails). |
| `pr` | Pushes `<branch>` and creates or updates a Pull Request / Merge Request against `git.base` (default `main`) with a champion metrics table. |

Supported forges for `pr` mode:

- **GitHub** ([`github.ts`](./github.ts)) — `github.com` (default `githubApiBase: https://api.github.com`, bearer token via sealed Git credential or `github_token`).
- **GitLab** ([`gitlab.ts`](./gitlab.ts)) — `gitlab.com` or self-hosted GitLab via `gitlabApiBase` (`PRIVATE-TOKEN` / `oauth2` HTTPS push via sealed Git credential or `gitlab_token`).
- **Gitea / Forgejo** ([`gitea.ts`](./gitea.ts)) — `codeberg.org` or self-hosted Gitea/Forgejo via `giteaApiBase` (`gitea_token` or sealed Git credential).

## Incremental `thermite pull` Bundles (`pull.ts`)

`git-sync.pull_bundle` (`createIncrementalBundle`) resolves the target champion/epoch commit and checks whether `sinceCommit` is an ancestor via `git merge-base --is-ancestor`. When it is, Control writes an incremental `${sinceCommit}..refs/heads/<branch>` bundle and verifies it with `git bundle verify`; otherwise it emits a full bundle. Clients apply bundles with `applyIncrementalPull` (`git fetch --no-tags`).

## Plugin Settings (`plugin.json`)

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `remote` | No | `"origin"` | Target Git remote name or URL. |
| `forge` | No | *(auto-detected)* | Explicit forge override (`github`, `gitlab`, or `gitea`). |
| `allowedHosts` | No | *(forge defaults)* | Comma-separated allowlist of trusted Git and forge hostnames. |
| `githubApiBase` | No | `https://api.github.com` | GitHub REST API base URL. |
| `gitlabApiBase` | No | *(unset)* | Self-hosted GitLab REST API v4 base URL. |
| `giteaApiBase` | No | *(unset)* | Self-hosted Gitea/Forgejo REST API v1 base URL. |
| `git_token`, `github_token`, `gitlab_token`, `gitea_token` | Yes | *(unset)* | Sealed fallback push/API tokens (Control's sealed Git credentials take precedence when configured). |
| `bundlesDir` | No | *(unset)* | Root directory strictly confining `git-sync.pull_bundle` output paths (required for `pull_bundle`). |

## Security & Operational Notes

- **Hardened Git execution:** Every `git` subprocess sets `GIT_TERMINAL_PROMPT=0` and passes `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.sshCommand=false -c protocol.ext.allow=never`.
- **Safe force-push guard:** Non-fast-forward pushes fail closed with `409 CONFLICT` unless pushing to a Thermite-owned default branch *after* a prior attempt invalidation, in which case `--force-with-lease` is used.
- **Host & path confinement:** `push_to_remote` runs SSRF/host checks (`assertSafeGitRemoteHost`), enforces `allowedHosts`, blocks `viaWebPairing` sessions (`403`), and rejects host-mismatched credentials. `pull_bundle` resolves realpaths and symlinks via `confineOutputPath` to prevent escaping `bundlesDir`.
- **Secret redaction:** Tokens, base64 `Authorization` headers, and `PRIVATE-TOKEN` headers are scrubbed from errors and `git.sync_finished` payloads.

## Testing

```sh
node scripts/test.mjs packages/control/tests/git-sync.test.ts
```
