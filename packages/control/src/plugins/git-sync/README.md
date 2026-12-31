# Git Sync

Delivers promoted champion commits to GitHub, GitLab, and Gitea/Forgejo remotes (push, tag, or pull/merge request), pushes run branches on demand, and generates incremental Git `.bundle` files for `thermite pull`.

## Install & enable

`git-sync` is bundled with Thermite Control and enabled by default. Manage its enabled state in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
# Disable Git Sync
thermite plugins set-enabled git-sync --enabled false --json

# Re-enable Git Sync
thermite plugins set-enabled git-sync --enabled true --json
```

## Configuration & secrets

For most deployments, configure Git credentials in **Setup › Git & Sync** (`#/setup/git`). Control's sealed Git credentials take precedence over plugin-level fallback tokens. You can also configure forge endpoints, host allowlists, or fallback tokens via `plugins.install` settings:

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `remote` | No | `"origin"` | Target Git remote URL or name. |
| `forge` | No | *(auto-detected)* | Explicit Git forge override for PR/MR sync (`github`, `gitlab`, or `gitea`). |
| `allowedHosts` | No | *(forge defaults)* | Comma-separated allowlist of trusted Git and forge hostnames. |
| `githubApiBase` | No | `https://api.github.com` | GitHub REST API base URL. |
| `gitlabApiBase` | No | *(unset)* | GitLab REST API v4 base URL (for self-hosted GitLab). |
| `giteaApiBase` | No | *(unset)* | Gitea/Forgejo REST API v1 base URL (for self-hosted Gitea or Forgejo). |
| `git_token` | Yes | *(unset)* | Generic HTTPS Git push token. |
| `github_token` | Yes | *(unset)* | GitHub API and HTTPS push token. |
| `gitlab_token` | Yes | *(unset)* | GitLab API (`PRIVATE-TOKEN`) and HTTPS push token. |
| `gitea_token` | Yes | *(unset)* | Gitea/Forgejo API and HTTPS push token. |
| `bundlesDir` | No | *(unset)* | Root directory strictly confining generated pull bundles (required for `git-sync.pull_bundle`). |
| `allowLocalPush` | No | `"false"` | Allow pushing champions to local filesystem Git paths outside Control data directories (`"true"` or `"false"`). |

Manifest settings marked `secret: true` (`git_token`, `github_token`, `gitlab_token`, `gitea_token`) are automatically encrypted with AES-256-GCM into Control's sealed secrets store and stripped from plaintext plugin settings. Updating non-secret settings without resending token keys preserves the existing sealed tokens, and `plugins.list` never exposes secret values.

> **Note for `pr` mode on SSH repositories:** Creating or updating a Pull Request / Merge Request via the GitHub, GitLab, or Gitea API requires an HTTPS personal access token (PAT) in **Setup › Git & Sync** (or the forge token setting above), even when your repository remote uses SSH.

## Usage

### Campaign manifest (`thermite.yaml`)

Configure automatic champion delivery in your campaign manifest (see the [Campaign YAML reference](../../../../../docs/reference/campaign-yaml.md)):

```yaml
git:
  onChampion: pr       # none | push | tag | pr
  base: main
  branch: thermite/matmul-cpu
```

| `git.onChampion` | Behavior on champion promotion |
| --- | --- |
| `none` | Updates `refs/heads/<branch>` in Control's local bare repository only (no outbound push). Runs in `internal_mirror` or `internal_managed` Git mode stay local. |
| `push` | Pushes the champion commit to `<branch>` on the configured remote. |
| `tag` | Creates annotated tag `thermite/<campaignId>/champ-<N>` and atomically pushes both the branch and tag (rolling back the local tag if push fails). |
| `pr` | Pushes `<branch>` and creates or updates a Pull Request / Merge Request against `git.base` (default `main`) with a champion metrics summary table. |

### CLI & API actions

Trigger syncs, generate pull bundles, or push branches on demand with `thermite git-sync <subcommand>` (or `thermite plugin git-sync <subcommand>`), REST, or MCP:

```sh
# Trigger immediate champion sync for a run
thermite git-sync sync-now --run-id run_demo --json

# Generate an incremental (or full) verified .bundle file for offline pull
thermite git-sync pull-bundle --run-id run_demo --output-path run_demo-champion.bundle --json

# Push a run's champion to an explicit remote and branch
thermite git-sync push-to-remote --run-id run_demo \
  --target-remote-url https://github.com/org/repo.git \
  --branch thermite/champion --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`git-sync.sync_now`](/api/git-sync/sync-now/) | `POST /v1/plugins/git-sync/sync` | `git-sync:write` | Synchronize a run's champion commit (or explicit `attemptId`) according to `git.onChampion`. |
| [`git-sync.pull_bundle`](/api/git-sync/pull-bundle/) | `POST /v1/plugins/git-sync/pull` | `git-sync:read` | Create and verify a full or incremental `.bundle` file confined inside `bundlesDir`. |
| [`git-sync.push_to_remote`](/api/git-sync/push-to-remote/) | `POST /v1/plugins/git-sync/push-to-remote` | `git-sync:write` | Push a run's champion, frontier, or branch to an explicit remote URL. |

For local developer pulls, `thermite pull <runId>` fetches incremental bundles from Control and applies them with `git fetch --no-tags`.

## Security & isolation

- **Capabilities & `PolicyGrant` scope:** Every action is scope-checked by `runId` and gated by `git-sync:read` or `git-sync:write`. Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`), and `git-sync.push_to_remote` rejects web-paired sessions (`403 FORBIDDEN`).
- **Hardened Git subprocesses:** Every `git` call runs with `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, and hardened flags (`-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.sshCommand=false -c protocol.ext.allow=never -c filter.lfs.smudge= -c filter.lfs.process= -c core.autocrlf=false -c diff.external=false -c core.pager=cat -c core.editor=false`, plus `-c protocol.file.allow=never` on remote transports).
- **Host, local-push, force-push & path guards:** Remote targets pass SSRF and `allowedHosts` validation and reject host-mismatched credentials. Both `git-sync.push_to_remote` and `git-sync.sync_now` / `onChampion` enforce `assertSafeLocalGitPath` (unconditionally blocking Control `dataDir`, `bundlesDir`, Control bare repos, `/var/lib/thermite`, `/etc/thermite`, `/proc`, `/sys`, and `/dev`) and default-deny all local filesystem push targets unless `allowLocalPush: "true"` is explicitly configured (`push_to_remote` also rejects local pushes whenever `allowedHosts` is set). Non-fast-forward pushes fail closed with `409 CONFLICT` unless pushing to a Thermite-owned default branch after an attempt invalidation (using `--force-with-lease`). Bundle writes resolve symlinks strictly inside `bundlesDir`.
- **Secret redaction & storage:** Tokens and `Authorization`/`PRIVATE-TOKEN` headers are redacted from error messages and `git.sync_finished` events. `git-sync` creates zero PostgreSQL tables and adds zero idle timers when disabled.
