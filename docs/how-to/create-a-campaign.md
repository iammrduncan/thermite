---
title: Create a campaign
description: Author, auto-save and resume drafts, validate, and launch a campaign against your own repository using guided, template, or manual setup in the Web UI or via the CLI, including the metric-reporting contract, THERMITE_TOKEN bootstrap, and spend caps.
diataxis: how-to
---

Create a campaign from the Control Web UI (**Campaigns › New campaign**) or from the `thermite` CLI. Control validates your manifest against your repository and compute pool before starting any worker turns.

## Choose a setup path in the Web UI

Open **Campaigns › New campaign** (`#/campaigns/new`). Step 1 (**Choose setup path**) offers three paths — you can switch between guided setup and the full manual editor at any time (**Edit manually** / **Change path**) without losing your draft *(when running with `--no-thermy`, `#/campaigns/new` opens directly into Full Manual)*:

| Path | Card label | When to use it |
| --- | --- | --- |
| **1. Thermy guided** | **Thermy guided setup** (`Guided · 1 click`) | Describe your goal and paste a repository URL. Thermy inspects your repo read-only, checks your online machines, drafts `thermite.yaml`, and runs dry-run checks live. |
| **2. Template + Thermy** | **Template + Thermy setup** (`Template + AI`) | Pick a starter template from the modal (**Customize with Thermy**), then let Thermy adapt commands, metrics or goals, runtime, and compute allocation to your repository. |
| **3. Full Manual** | **Template · full manual setup** (`Go it alone`) | Pick a template (**Configure manually**), **Start blank**, or paste raw `thermite.yaml` directly with no AI setup step. |

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/campaign-new-v3-paths-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/campaign-new-v3-paths-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/campaign-new-v3-paths-dark.webp" />
  <img src="../assets/screenshots/campaign-new-v3-paths-light.webp" alt="Campaign Setup Step 1 three-path picker offering Thermy guided setup, Template plus Thermy setup, and Full manual setup" />
</picture>

### Path 1 & 2: Draft in the Guided Split Studio

1. Click **Start with Thermy** (or **Choose a template** under **Template + Thermy setup**).
2. In the left chat pane, provide your repository URL (plus a Git credential from **Setup › Git & Sync** `#/setup/git` if the repository is private) and state what you want to optimize, build, or investigate.
3. Thermy calls `campaigns.inspect_repo` (read-only file tree and bounded text snippets) and inspects your enrolled machines, then updates the right-hand **Live Draft** pane via `thermite_campaign_draft_update` without creating a campaign or starting a run (Campaign Studio auto-saves your draft in the background).
4. Review the parsed fields, `editable_paths`, commands, compute allocation, and dry-run status on the right. When you chain a follow-up campaign from a parent run via Thermy (for example turning a completed Research run into a `goal` or `hill_climb` campaign), Live Draft also displays a **Chained from run** metadata row and persists `parentRunId` and `parentHandoffRef` across draft auto-saves into `runs.start`. Because Thermy is the setup builder whenever it is enabled, Campaign Studio blocks launching incomplete drafts (`0` goals in `goal` mode, missing `run:` in `hill_climb`, or `runtime.bootstrap: true`) and provides a 1-click **Ask Thermy to finish setup** button instead of falling through to legacy Teacher bootstrap. Click **Edit manually** if you want to adjust any field directly before launching.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/campaign-new-v3-studio-dark.webp" />
  <img src="../assets/screenshots/campaign-new-v3-studio-light.webp" alt="Campaign Setup Guided Split Studio with Thermy chat and repo URL inspection on the left and Live Draft with Preflight Dry Run on the right" />
</picture>

### Path 3: Configure in the Full Manual Editor

1. Click **Choose template or blank** under **Template · full manual setup**, then choose a starter template, **Start blank**, or raw YAML.
2. Fill in the campaign identity, mode (`hill_climb`, `goal`, or `research`), repository URL, and target `device` pool (`cpu`, `cuda`, `metal`, `rocm`, or `vulkan-gpu`).
3. Set **`editable_paths`** to the exact files or globs agents are allowed to modify. Keep build/check/benchmark scripts and reference fixtures outside `editable_paths` so agents cannot alter their own grading harness.
4. Configure **Commands & score** (or **Goals** for `goal` mode; **Topic & questions** for `research` mode).
5. Expand **Runtime Environment** if your campaign needs a custom OCI image, repo `Dockerfile`, inline Dockerfile, or named `:ro` mounts. When Thermy is enabled, the legacy `runtime.bootstrap` toggle is hidden and incomplete drafts show a **Finish setup with Thermy** action that routes straight back to Guided Studio; on `--no-thermy` deployments, Full Manual defaults to **`runtime.bootstrap: false`** with an optional Teacher bootstrap toggle. See [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md) for details.
6. Under **Compute allocation**, attach one or more online machines (`+ Add machine`) and assign CPU, RAM, and GPU slices (`resources.machines[]` or role-scoped `resources.pools[]`, including physical CPU core pinning via `--cpuset-cpus` — see [Allocate compute, pin CPUs and GPUs, and tune multi-lane pools](allocate-compute-and-gpu-pools.md)). Both the UI and Control block launch if an attached machine is offline, lacks the target device pool, allocates `0` GPUs for a GPU pool, or lacks remaining headroom. *(Research campaigns run on Control and skip runner pool checks.)*
7. Optionally select per-run models under **Model** (see [Configure models and providers](configure-models-and-providers.md)) and attach readable KB collections or a briefing under **Knowledge & briefing** (see [Use Knowledge Base and web research](use-knowledge-and-web-research.md)).

## Save and resume Campaign Studio drafts

In-progress drafts across all three setup paths (**Thermy guided**, **Template + Thermy**, and **Full Manual**, including `--no-thermy` deployments) persist in Control so navigating away to inspect Compute, Knowledge, or another run never discards your work.

- **Lazy auto-save with zero empty clutter:** Browsing Step 1 or previewing templates writes zero database rows. After your first form edit, YAML change, or Guided chat turn, Campaign Studio auto-saves your draft to Control (`campaigns.drafts_save`) and updates the URL to `#/campaigns/new?draft=<draftId>`.
- **Resume from Step 1:** Whenever you have one or more active drafts, Step 1 renders a compact **Continue a draft** list above the three path cards (hidden completely when zero active drafts exist) with one-click **Resume** and **Delete**.
- **Resume a Guided thread from Thermy Workbench:** Resuming a Guided draft restores both the saved YAML/compute allocation and the linked `campaign_setup:*` conversation without resetting history on unmount. When viewing that thread later in **Thermy Workbench** (`#/plugins/thermy`), click **Resume in Campaign Studio** in the header to jump straight back to `#/campaigns/new?draft=<draftId>`.
- **Launched draft links:** Launching from an active draft passes `draftId` to `campaigns.create` and `runs.start`, marking the draft `launched` with its `launchedRunId` and removing it from Step 1's active list. Revisiting an old `#/campaigns/new?draft=<draftId>` URL or browser history entry shows a *"This draft was launched as Run ..."* banner with a direct **Open run** link instead of a `404`.
- **Principal isolation and limits:** Drafts are scoped per caller principal (owner browser sessions share the `owner` workspace scope; API tokens stay isolated per token principal), capped at `50` active drafts per principal and `256 KiB` YAML per draft. Drafts saved through Thermy inherit the requesting caller's ownership (while keeping `agent:thermy` audit attribution) so they appear immediately in **Continue a draft** and `campaigns.drafts_list`, and Thermy can open a saved draft directly in Campaign Studio via `open_campaign_setup({ draftId })`. Drafts store only a `gitCredentialId` reference — embedded repository URL credentials and raw secret keys are rejected, and internal run workers/advisors receive `403 FORBIDDEN`.

Manage drafts directly from the CLI (or equivalently via REST and MCP — see [API, MCP, and CLI reference](../reference/api-mcp-cli.md#campaigns)):

```sh
# List active drafts for your token principal (add --include-launched to inspect launched drafts)
thermite campaigns drafts-list --json
thermite campaigns drafts-list --include-launched --json

# Inspect or delete a specific draft
thermite campaigns drafts-get --draft-id <draftId> --json
thermite campaigns drafts-delete --draft-id <draftId> --json
```

## How your commands report metrics (Metric-Reporting Contract)

Your repository does not import a Thermite SDK. Runners execute `build`, `run`, and `check` (or `goals[].run` in `goal` mode) as standard shell commands and parse metrics from **`stdout` JSON** plus exit codes (`packages/control/src/runtime.ts`, `packages/runner/src/devices/device-cpu.ts`):

- **Chained execution (`hill_climb`):** Control runs `set -e; trap 'rm -rf "$OUT"' EXIT; OUT=$(mktemp -d) && <build> && <run> && <check>`. Any non-zero exit code fails the job immediately. (In `goal` mode, `build`, `check`, and each `goals[]` entry execute as separate steps with their own exit codes and metrics.)
- **`{out}` and case placeholders:** `{out}` expands to a per-job temporary directory (`"$OUT"`) deleted automatically on exit — write intermediate benchmark files to `{out}/res.json` instead of dirtying the Git worktree. Any `{<key>}` placeholder (such as `{size}`) expands to the shell-quoted value from the active `cases.<name>` entry, and Control exports `THERMITE_CASE` and `THERMITE_JOB_ROLE`.
- **Last-line `stdout` JSON:** On exit code `0`, the runner parses the **last non-empty line of `stdout`** as a flat JSON object (`{"time_ms": 12.4, "peak_mb": 48.2, "max_err": 1.2e-11}`), keeping every finite numeric value (`NaN`, `Infinity`, strings, and booleans are ignored as numeric metrics). Include your `score.metric`, every `guards[].metric`, and any `secondary_metrics` / `informational_metrics` in that JSON object.
- **`check` stdout rule (`hill_climb`):** Because `check` runs *after* `run` in the same chained shell command, `check` must either print **nothing to `stdout`** (leaving `run`'s JSON line as the final line) or **re-emit the verified JSON metrics object as its final line of `stdout`** (the pattern used by `check.mjs` in the bundled `matmul-cpu` sample). Printing a trailing `"PASS"` line to `stdout` hides the JSON line and makes the measurement invalid.

> **Benchmark noise protection:** You do not need to hand-code statistical tests inside your benchmark script. Thermite's Judge automatically runs baseline A/A noise calibration and interleaved A/B + B/A timing blocks under exclusive device leases — see [Judging and statistics](../explanation/judging-and-statistics.md).

## Bootstrap `THERMITE_TOKEN` and write `thermite.yaml` (CLI workflow)

In production `deploy/compose.yaml`, `THERMITE_NO_AUTH_LOOPBACK` defaults to `0`, so CLI commands return `401 UNAUTHORIZED` until you export a scoped `PolicyGrant` bearer token. Mint an `operator` (or `autonomous_delegate`) token in **Setup › Policy & Grants** (`#/setup/tokens`) — see [Manage policy tokens and connect MCP clients](manage-tokens-and-mcp.md) — and export it in your shell:

```sh
export THERMITE_URL="http://127.0.0.1:8800"
export THERMITE_TOKEN="thm_tok_..."
thermite status --json
```

To scaffold a starter manifest in your repository checkout:

```sh
thermite init --mode hill_climb --name my-kernel
```

You can also author `thermite.yaml` by hand. The example below optimizes one C kernel while holding the benchmark harness, verification check, accuracy guard, and a hidden test case outside `editable_paths`, with an explicit `limits.max_spend_usd` budget (Thermite enforces zero hidden default spend caps):

```yaml title="thermite.yaml"
name: my-kernel
mode: hill_climb
repo: https://github.com/example-org/my-kernel.git
device: cpu
editable_paths:
  - src/kernel.c
build: cc -O2 -o bench bench.c src/kernel.c
run: ./bench --size {size} --out {out}/res.json
check: ./check.sh {out}/res.json
cases:
  small: { size: 128 }
  large: { size: 512 }
  held: { size: 384, hidden: true }
score: { metric: time_ms, direction: min, min_effect: 0.02 }
secondary_metrics:
  - { metric: peak_mb, direction: min, unit: MiB }
guards:
  - { metric: max_err, op: "<=", value: 1e-6, label: "Accuracy guard" }
limits:
  timeout_ms: 120000
  max_spend_usd: 10
git: { onChampion: push, branch: thermite/my-kernel }
```

### Optional: Objective-first Teacher bootstrap (CLI, MCP, and `--no-thermy`)

When launching headlessly via CLI/MCP or running Control with `--no-thermy`, `hill_climb` or `goal` runs can omit `run` (and `goals` in `goal` mode) and supply only `repo` and a plain-English `objective` (or set `runtime.bootstrap: true`). In the Web UI with Thermy enabled, author concrete `goals:` or `run:` directly in Guided Studio instead.

```yaml title="thermite.yaml"
name: my-kernel
mode: hill_climb
repo: https://github.com/org/my-kernel.git
device: cpu
objective: "Minimize p99 latency on the benchmark suite without degrading numerical accuracy."
```

When launched, the run enters `bootstrapping`: Teacher 1 inspects the mirrored repository (at `base_ref` when pinned) inside a read-only wall zone and streams progress to the Run Workspace (`GET /v1/runs/:runId/bootstrap/log`). When Teacher submits its proposal, the run enters `awaiting_confirmation` with an editable form and live YAML preview. Review or adjust the commands and runtime, then click **Confirm & start run** (`thermite runs confirm-bootstrap <runId>`), **Edit with Thermy** (when Thermy is enabled), or **Ask Teacher to revise** (`--no-thermy`, or `thermite runs retry-bootstrap <runId>` from CLI/MCP). If setup fails, the workspace displays the error, output log, and seeded starting YAML so you can click **Fix setup with Thermy** (when Thermy is enabled), edit in place, or switch model / ask Teacher to revise (`--no-thermy`).

## Dry-run validate before spending tokens

Always validate syntax, `editable_paths`, provider readiness, runtime artifact availability, and matched compute capacity before launching:

```sh
thermite run thermite.yaml --dry-run
```

In the Web UI, **Dry-run check** calls the same `campaigns.dry_run` endpoint (`POST /v1/campaigns/dry-run`) and reports blocking errors or warnings (for example offline machines, missing `:ro` artifacts in `runtime.mounts` or `judge.hidden.mounts`, local Git URLs inside Control/system directories including `judge.hidden.repo.url`, or machine-local `prv_*` IDs in a committed manifest). `campaigns.dry_run` also returns `willBootstrap` and `bootstrapReasons` so callers can tell before launch whether a manifest would enter Teacher bootstrap, checks `base_ref` in `gitCheck` (failing closed immediately for local repositories, or emitting a non-blocking warning if a remote mirror cache does not yet have a newly pushed ref — launch always fetches and verifies `base_ref` fail-closed), and surfaces three non-blocking isolation advisories (also returned by `campaigns.validate` for YAML checks):

- **Editable judge-script overlap:** Warns when `build`, `run`, `check`, or `goals[*].run` invokes a repo script matched by `editable_paths` without `judge.hidden.*` evaluation (suppressed for steps covered by `review: true` or `review_panel: true`). Narrow `editable_paths`, move evaluation into `judge.hidden`, or enable review.
- **Dockerfile `COPY`/`ADD` overlap:** Warns when `runtime.dockerfile_inline` (in both `campaigns.validate` and `campaigns.dry_run`) or `runtime.dockerfile` (for accessible local repos in `campaigns.dry_run`) copies paths matching `editable_paths`, noting that epoch runtime images build once from immutable `epochBaseCommitRef` and do not rebuild from candidate edits.
- **`wall-host`-only match (`campaigns.dry_run`):** Warns when all matched machines run `wall-host` (`boundary: "app"`), reminding you that hidden judge inputs are refused by default unless runner-local `allowHostHiddenInputs: true` is configured on the runner.

Fix any reported issues and repeat the dry run until it reports ready.

## Launch the campaign and retrieve champions

In the Web UI, click **Launch campaign** (on `--no-thermy` deployments, bootstrap manifests switch the button label to **Build setup with Teacher**). From the CLI:

```sh
# Create the campaign and start a run
thermite run thermite.yaml

# Check run status and find the runId
thermite status
thermite runs list --json
```

When `git.onChampion` is `push`, `pr`, or `tag`, Control syncs confirmed champions automatically using your configured Git credential. At any time — including when `git.onChampion` is `none` — you can fetch confirmed commits over Control's authenticated read-only Git Smart HTTP endpoint:

```sh
thermite pull <runId> --out champion.bundle
git fetch ./champion.bundle HEAD:refs/heads/thermite-champion
```

You are done when the run appears in **Campaigns** with a measured baseline and active worker lanes.

## Next steps

- [Connect Git and deliver champions](connect-git-and-deliver-champions.md) — set up SSH deploy keys, HTTPS PATs, and automated GitHub/GitLab PRs (including a full non-AI Postgres query example).
- [Judging and statistics](../explanation/judging-and-statistics.md) — how A/A noise calibration and interleaved A/B + B/A timing prevent jitter from promoting false wins.
- [Campaign YAML reference](../reference/campaign-yaml.md) — full schema for `hill_climb`, `goal`, `research`, guards, metric reporting, and limits.
- [Campaign modes](../explanation/campaign-modes.md) — choose between `hill_climb`, `goal`, and `research`.
- [Steer and edit a run](steer-and-edit-a-run.md) — inspect live traces, steer lanes, and adjust configuration after launch.
- [API, MCP, and CLI reference](../reference/api-mcp-cli.md#campaigns) — `campaigns.*` endpoints and flags.
