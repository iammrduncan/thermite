---
title: Connect Git repositories and deliver champions
description: Configure sealed SSH deploy keys and HTTPS PATs in Setup › Git & Sync for GitHub, GitLab Enterprise, and Gitea; understand PR token requirements, read-only Git mirrors, git.onChampion modes, thermite pull bundles, and complete non-AI and RAG PR workflows.
diataxis: how-to
---

Connect private GitHub, GitLab (including self-hosted GitLab Enterprise), or Gitea/Forgejo repositories to Thermite Control, keep credentials off compute runners through Control's read-only Git mirror, and deliver verified champions via branches, tags, Pull/Merge Requests, or local `.bundle` files.

**Prerequisites:** An **interactive owner browser session** on Control (sealed Git credential routes `/v1/git/credentials*` require `isOwnerSessionAuth` and reject Bearer tokens) plus a `THERMITE_TOKEN` if you run CLI workflows ([manage tokens and MCP](manage-tokens-and-mcp.md)).

## 1. Add a Git credential in **Setup › Git & Sync**

Open **Setup › Git & Sync** (`#/setup/git`). Under **Add Git credential**, choose one of three credential types — all private keys and tokens are sealed at rest with AES-256-GCM (`/etc/thermite/secret.key`) and never leave Control:

### Option A: HTTPS Personal Access Token (recommended for PR/MR delivery)

1. Select the **HTTPS PAT** tab.
2. Enter a **Name** (for example `github-app-pat` or `gitlab-enterprise-mr`), **Host** (`github.com`, `gitlab.com`, `gitlab.example.com`, or `git.example.com`), and optional **Path prefix** (`org/repo` to restrict the credential to one organization or repository).
3. Choose **Forge** (`auto`, `github`, `gitlab`, or `gitea`), optional **Username** (defaults to `x-access-token` for GitHub/Gitea and `oauth2` for GitLab), and paste your **Personal access token**.
   - **GitHub:** Fine-grained PAT with `Contents: Read and write` and `Pull requests: Read and write` on target repositories.
   - **GitLab / GitLab Enterprise:** Project or group access token with `read_repository`, `write_repository`, and `api` scopes. For self-hosted GitLab Enterprise, set **API Base URL** (`apiBase`) to `https://gitlab.example.com/api/v4`.
   - **Gitea / Forgejo:** Token with `write:repository` and `write:issue` (or PR) access; for self-hosted instances set **API Base URL** (`apiBase`) to `https://git.example.com/api/v1`.
4. Click **Save**, then click **Test** on the saved credential row to verify live read/write preflight against a repository URL.

### Option B: Generate or paste an SSH deploy key

1. Select **Generate SSH Deploy Key** to generate a fresh Ed25519 keypair directly on Control (or **Paste SSH Key** to import an existing OpenSSH/PEM private key, optional passphrase delivered via ephemeral `SSH_ASKPASS`, and optional `knownHosts` lines enforcing `StrictHostKeyChecking=yes`).
2. Enter **Name**, **Host**, and optional **Path prefix**, then click **Generate Ed25519 deploy key** (or **Save SSH key**).
3. Copy the displayed SSH public key and add it as a **Deploy Key** on your repository (enable write access if you want `git.onChampion: push` or `tag`).

> **Important: `git.onChampion: pr` requires an HTTPS PAT even on SSH repos.** SSH deploy keys authenticate `git fetch` and `git push`, but cannot call the GitHub, GitLab, or Gitea REST API to create or update a Pull Request or Merge Request. If your campaign `repo` URL uses SSH (`git@github.com:org/repo.git` or `ssh://git@gitlab.example.com/team/svc.git`) and `git.onChampion` is `pr`, you must **also** save a host-matched **HTTPS PAT** credential for that forge in **Setup › Git & Sync** (or switch the repo URL to `https://` and use the HTTPS PAT for both push and PR API calls). Control flags a missing PAT during `campaigns.dry_run`.

## 2. Understand Control's read-only Git mirror and `git.onChampion`

Control mirrors your repository into a local bare repository under `/var/lib/thermite/data` and exposes it to runners strictly read-only at `/git/runs/<runId>.git` using short-lived, job-scoped `thm_git_*` bearer tokens and hardened Git environment/flags (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, `core.hooksPath=/dev/null`, `protocol.ext.allow=never`, `filter.lfs.smudge=`, `filter.lfs.process=`, `core.autocrlf=false`). Compute runners never receive your SSH key or PAT.

### Local Git path confinement and `allowLocalPush`

- **Control local-path confinement:** Across `campaigns.inspect_repo`, `campaigns.validate`, `campaigns.dry_run`, `campaigns.create`, `runs.update_campaign`, `runs.confirm_bootstrap`, `runs.start`, `rejudge`, `/v1/git/credentials/test`, and bare-mirror sync (`--no-local` plus source `objects/info/alternates` inspection), Control canonicalizes local Git paths and `file://` URLs (allowing only empty or `localhost` authorities) and unconditionally rejects (`FORBIDDEN`) any path resolving inside Control `dataDir`, `/var/lib/thermite`, `/etc/thermite`, `/proc`, `/sys`, or `/dev`.
- **Default-deny local pushes in `git-sync`:** Both `git-sync.push_to_remote` and `git-sync.sync_now` (plus automatic `onChampion` sync) deny local filesystem push targets by default (`allowLocalPush` defaults to `"false"`). To allow pushing champions to a user-owned local bare repository outside Control directories (`bundlesDir` and `dataDir`), explicitly set `allowLocalPush: "true"` in `git-sync` plugin settings (`push_to_remote` also requires `allowedHosts` to be unset for local targets).

> **Pinning a starting commit (`base_ref` vs. `git.base`):** Set top-level `base_ref` in `thermite.yaml` to pin a specific Git commit SHA, tag, or branch as the starting point for worktrees, read-only Judge snapshots, baselines, and Teacher bootstrap (Control fails closed at launch if `base_ref` cannot be resolved in the mirrored repository). By contrast, `git.base` controls only the target branch for Pull Requests when `git.on_champion: pr`. See [Campaign YAML reference](../reference/campaign-yaml.md#top-level-fields).

Set workspace defaults under **Setup › Git & Sync → Champion sync defaults**, or override per campaign in `thermite.yaml`:

| `git.on_champion` (`onChampion`) | What the bundled `git-sync` plugin does on confirmed champion promotion |
| --- | --- |
| **`none`** *(default)* | Updates `refs/heads/<branch>` in Control's local bare mirror only (zero outbound push). |
| **`push`** | Pushes the confirmed champion commit to `refs/heads/<branch>` (default `thermite/<campaignId>/<runId>`). |
| **`tag`** | Creates an annotated tag `thermite/<campaignId>/champ-<N>` and atomically pushes both branch and tag (rolling back the tag locally if push fails). |
| **`pr`** | Pushes `refs/heads/<branch>` and opens or updates a Pull Request (GitHub / Gitea) or Merge Request (GitLab) against `git.base` (default `main`) with a champion metric table. |

Non-fast-forward pushes fail closed with `409 CONFLICT` — Control never force-pushes custom user branches, and uses `--force-with-lease` on its own default branch only after an explicit `attempts.invalidate`.

### Trigger manual sync or push from the CLI

Invoke the bundled `git-sync` plugin actions whenever you want to re-sync a champion or push to an alternate remote:

```sh
# Re-run champion sync according to the run's git.onChampion policy
thermite plugin git-sync sync-now --run-id <runId> --json

# Push a run's champion to an explicit remote URL and branch
thermite plugin git-sync push-to-remote \
  --run-id <runId> \
  --target-remote-url https://gitlab.example.com/team/service.git \
  --branch thermite/review-candidate \
  --json
```

For self-hosted GitLab Enterprise or Gitea instances, you can also configure `gitlabApiBase`, `giteaApiBase`, and `allowedHosts` under **Setup › Plugins → git-sync** (credential `apiBase` fills in automatically when saved in **Setup › Git & Sync**). See [`packages/control/src/plugins/git-sync/README.md`](../../packages/control/src/plugins/git-sync/README.md).

## 3. Pull champions locally with `thermite pull` (`.bundle` workflow)

Even when `git.onChampion` is `none` (or on air-gapped networks without forge access), you can pull confirmed commits locally over Control's authenticated Git Smart HTTP endpoint:

```sh
export THERMITE_URL="http://127.0.0.1:8800"
export THERMITE_TOKEN="thm_tok_..."

# Download a verified Git bundle for the run's champion
thermite pull <runId> --out champion.bundle

# Verify bundle integrity and fetch it into a local branch inside your repo checkout
git bundle verify ./champion.bundle
git fetch ./champion.bundle HEAD:refs/heads/thermite-champion

# Review the exact diff against main before merging or opening a PR manually
git diff main..thermite-champion
git checkout -b review/thermite-champion thermite-champion
```

## 4. Walkthrough A (Non-AI): PostgreSQL query optimization to PR

You do not need GPUs or ML workloads to get value from Thermite. Any repository with deterministic correctness checks and a measurable metric — SQL queries, Python route optimizers, or Go/Rust services — follows the same guarded loop.

The runnable starter example at [`examples/cpu-systems/postgres-query-opt/thermite.yaml`](../../examples/cpu-systems/postgres-query-opt/thermite.yaml) optimizes a reporting query and its index definitions while locking the benchmark runner (`bench/run_bench.py`) and exact row-parity verifier (`bench/check_parity.py`) outside `editable_paths`:

```yaml thermite-validate
name: postgres-query-opt
mode: hill_climb
device: cpu
repo: https://github.com/example-org/billing-reports.git
editable_paths:
  - sql/report_query.sql
  - sql/indexes.sql
run: python3 bench/run_bench.py --scale {scale} --out {out}/res.json
check: python3 bench/check_parity.py {out}/res.json
cases:
  small: { scale: 10000 }
  large: { scale: 100000 }
  held: { scale: 50000, hidden: true }
score:
  metric: p99_ms
  direction: min
  min_effect: 0.03
secondary_metrics:
  - metric: shared_blks_read
    direction: min
guards:
  - metric: row_mismatch_count
    op: "=="
    value: 0
    label: "Exact result parity"
limits:
  timeout_ms: 120000
  max_spend_usd: 15
git:
  on_champion: pr
  branch: thermite/postgres-query-opt
  base: main
```

1. Save a GitHub or GitLab HTTPS PAT in **Setup › Git & Sync** matching `github.com/example-org/billing-reports` (or `gitlab.example.com/...` with `apiBase` set for GitLab Enterprise).
2. Ensure `bench/run_bench.py` loads a clean snapshot database, executes warm + timed queries, writes row hashes and metrics to `{out}/res.json`, and `bench/check_parity.py` compares every returned row against the frozen reference output, exiting `1` on any mismatch or printing `{"p99_ms": 18.4, "shared_blks_read": 420, "row_mismatch_count": 0}` as the final stdout line.
3. Validate credentials, repo mirror preflight, and CPU headroom before spending tokens:
   ```sh
   export THERMITE_TOKEN="thm_tok_..."
   thermite run examples/cpu-systems/postgres-query-opt/thermite.yaml --dry-run
   ```
4. Launch the run (`thermite run ...`). Thermite's Judge runs interleaved A/B + B/A timing blocks to defeat cold-cache and cloud-VM jitter; only a statistically verified `p99_ms` speedup with `row_mismatch_count == 0` across visible and hidden scales promotes and opens/updates the Pull Request on `thermite/postgres-query-opt`.

## 5. Walkthrough B (Applied AI): RAG retrieval & prompt-eval Hill Climb to GitHub PR

The same PR workflow optimizes retrieval chunking, reranking weights, and prompt templates against a locked evaluation harness with a strict latency guard:

```yaml thermite-validate
name: rag-eval-hill-climb
mode: hill_climb
device: cpu
repo: https://github.com/example-org/support-rag.git
editable_paths:
  - src/chunker.py
  - src/retriever.py
  - prompts/rerank.txt
run: python3 eval/run_eval.py --split {split} --out {out}/eval.json
check: python3 eval/check_eval.py {out}/eval.json
cases:
  dev: { split: dev }
  held: { split: held_out, hidden: true }
score:
  metric: ndcg_at_10
  direction: max
  min_effect: 0.02
guards:
  - metric: p95_ms
    op: "<="
    value: 250
    label: "Latency ceiling"
  - metric: citation_precision
    op: ">="
    value: 0.95
    label: "Citation precision guard"
limits:
  timeout_ms: 300000
  max_spend_usd: 20
git:
  on_champion: pr
  branch: thermite/rag-eval-opt
  base: main
```

Workers can edit only `src/chunker.py`, `src/retriever.py`, and `prompts/rerank.txt`; `eval/run_eval.py`, `eval/check_eval.py`, and the `held_out` split stay unreachable. When a candidate improves `ndcg_at_10` without violating `p95_ms <= 250` or `citation_precision >= 0.95`, `git-sync` pushes `thermite/rag-eval-opt` and opens a GitHub PR with the verified metric delta table.

## Verify it worked

- `thermite run thermite.yaml --dry-run` reports `readable: true`, `pushable: true`, and zero missing-PAT warnings for `on_champion: pr`.
- After a champion promotes, inspect `lastGitSync` in `thermite runs get <runId> --json` (or the **Git & Mirror** drawer in the Run Workspace) and confirm `ok: true` with the branch ref or `prUrl`.

## Next steps

- [Create a campaign](create-a-campaign.md) — full metric-reporting contract and dry-run workflow.
- [Review attempts, Ideas Queue, and holds](review-attempts-ideas-and-holds.md) — inspect diffs and approve Auditor holds before champion sync runs.
- [Judging and statistics](../explanation/judging-and-statistics.md) — how A/A calibration and interleaved A/B + B/A blocks stop cloud/cache jitter from triggering false PRs.
- [Bundled `git-sync` plugin](../../packages/control/src/plugins/git-sync/README.md) — full settings and security details.
