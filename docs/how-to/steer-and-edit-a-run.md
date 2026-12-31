---
title: Steer and edit a run
description: Watch Live trace, steer active lanes or save persistent rules, reset or pause individual worker lanes, edit a running campaign in place across all 4 mutability tiers, switch models mid-run, and recover paused runs.
diataxis: how-to
---

Monitor active lanes from the Run Workspace (`#/runs/<runId>`), steer workers without restarting the run, edit campaign settings in place under Control's 4-tier mutability contract, or recover runs paused by path, build, or model errors.

## Monitor lanes in `Live trace`

Open the **Live trace** tab on any active or completed run. The header KPI strip hides on `Live trace` to maximize vertical reading height, and your view toggle persists in browser `localStorage`:

- **Agent view (`Agent`):** Focuses on **one lane or actor at a time** (`lane-1`, `lane-2`, `teacher`, `reviewer`, `auditor`, `combiner`, etc., each with a live status dot — never an interleaved mixed stream). Renders streaming Markdown, single-line tool rows with durations, folded reasoning blocks, and left-aligned `> ...` operator steers. Rehydrates cleanly across page reloads from persisted domain events plus Control's bounded in-memory `RunLiveBuffer` (`25` turns / `256 KiB` per active run) delivered in the initial SSE `snapshot` frame on `GET /v1/runs/:runId/live`.
- **Events view (`Events`):** Shows a chronological `tail -f` stream with `All` and per-lane/category filters (`Agent`, `Jobs`, `Control`, `KB`, `Needs`, `Machines`), consecutive delta coalescing (`×N`), a 300-row windowed tail (**Show earlier**), and a **Jump to latest** button when scrolled up.

While you are on **Live trace**, the right-hand Inspector drawer omits the redundant `Trace` tab and shows **Diff**, **Queue**, and **Steer & rules**; click **Rules** in the topbar to jump directly to active steering rules. On **Summary**, **Attempts**, **Results**, and **Journal**, the Inspector shows **Trace**, **Diff**, **Queue**, and **Steer & rules**.

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/run-live-trace-steer-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/run-live-trace-steer-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/run-live-trace-steer-dark.webp" />
  <img src="../assets/screenshots/run-live-trace-steer-light.webp" alt="Run Workspace Live trace tab showing Agent and Events toggle, per-lane thread, bottom steering composer, and champion diff inspector" />
</picture>

## Steer lanes live or save persistent rules

Use the bottom-docked steering composer anchored across both **Agent** and **Events** views. Selecting a lane tab in Agent view automatically targets that lane; switch the dropdown to **All lanes** to broadcast across every lane.

- **One-shot live steer (default):** Leave **Keep as active rule** unchecked and press `Enter` (desktop; `Shift+Enter` for a newline) or click **Send**. Control calls `terminal.input` (`POST /v1/runs/:runId/terminal`):
  - Active lanes receive the message live inside the current turn (`delivery: "live"`).
  - Idle lanes or paused runs queue the steer for their next turn (`delivery: "queued"`).
  - Selecting **All lanes** delivers live to active lanes and queues idle lanes. Completed or closed runs reject input with HTTP `409`.
- **Persistent rule:** Check **Keep as active rule**, choose a kind (**Focus**, **Avoid**, or **Constraint**), and send. Control persists the directive via `runs.directives_mutate` (`POST /v1/runs/:runId/directives`) and resets the checkbox to OFF after saving so subsequent one-shot steers do not accumulate accidentally. Owner directives stay sticky, while advisor directives supersede prior rounds per role and lane within a bounded prompt budget (`<= 64 KiB`) so long runs stay responsive.

From the CLI:

```sh
# Send a one-shot steer to one lane (omit --lane-id to target all lanes)
thermite terminal input --run-id <runId> --lane-id lane-1 \
  --data "Focus on register tiling next"

# Persist a scoped steering directive
thermite runs directives-mutate --run-id <runId> \
  --action add --kind avoid --instruction "Avoid unaligned loads"
```

## Edit a run in place (`⋯ → Config` and `thermite edit`)

Every run snapshots its own authoritative manifest (`campaignYaml`, `campaignRevision`, `judgeEpoch`, and pinned `repoId`) in `thermite_events`, so editing one run never mutates `thermite_campaigns.yaml` or sibling runs.

Open **`⋯ → Config`** in the Run Workspace topbar — or **`⋯ → Git & Mirror`** to jump directly to Git sync settings, or deep-link `#/runs/<runId>?config=git|paths|commands|limits|yaml|history`. The slide-over drawer offers lossless **Structured**, **Raw YAML**, and **History** tabs (read-only `viewer` grants and `completed`/`closed` runs open an **Overview | YAML | History** inspection drawer).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/run-config-edit-dark.webp" />
  <img src="../assets/screenshots/run-config-edit-light.webp" alt="In-place Run Config slide-over drawer showing Structured, Raw YAML, and History tabs with Tier 2 scope fields and Epoch boundary indicators" />
</picture>

### Check mutability tiers before editing

Control classifies every edit automatically via `@thermite/core/campaign`:

| Tier | Fields | Comparability & behavior |
| --- | --- | --- |
| **Tier 1 (`runtime`)** | `models`, `resources`, `parallelism`, `limits.{maxTurns,maxAttempts,maxDurationMs,maxSpendUsd,maxFailedAttempts}`, `live`, `teacherIntervalMs`, `git.*` | Preserves numerical comparability. Saves immediately; choose **Graceful drain (next attempt)** *(default)* or **Cancel turn & apply now** (aborts only in-flight worker turns, never an active Judge job). |
| **Tier 2 (`scope`)** | `editable_paths`, `objective` (non-research), `limits.{timeoutMs,memoryMb}`, `score.{minEffect,equivalenceBand,maxBlocks}`, informational metrics, `knowledge` grants/briefings, `extensions`, `requireRemotePush`, `maxRounds`, `research.{minDurationMs,noProgressCooldownMs,allowAgentProposedQuestions,outputKind}` | Preserves numerical comparability. Saves in one step without bumping `judgeEpoch` (and live-syncs Research clock settings immediately). |
| **Tier 3 (`judge`)** | `build`, `run`, `check`, `score.{metric,direction,scale,deterministic,target}`, `goals`, `guards`, `cases`, `reviewPanel`, `device`, `runtime.*`, `judge.*`, `base_ref` (before attempts), research `topic`/`questions`/`seeds`/`research.{targetGrade,questions}` | Requires `runs:edit_judge` (included in `autonomous_delegate` and `owner`; denied to default `operator` unless granted) and `confirmComparabilityBreak: true` once attempts exist. Bumps `judgeEpoch`, rebuilds the read-only Judge snapshot outside worker worktrees, carries forward champion code, scopes KPI rollups to the new epoch, and runs an Epoch Baseline (1 paired block by default, or 3-block A/A calibration with `--calibrate-aa`). On active Research runs, lowering `research.targetGrade` or updating `research.questions` live-syncs targets without erasing earned Judge grades. |
| **Tier 4 (`immutable`)** | `mode`, `repo`, `campaignId`, `repoId`, `knowledge.collectionId`, `base_ref` (after attempts exist) | Cannot be changed in place. Click **`⋯ → Clone as new run`** to start a new run pre-hydrated with your modified YAML. |

### Edit from the CLI

```sh
# Open $VISUAL / $EDITOR with live --dry-run diff preview and confirmation
thermite edit <runId>

# Inspect effective YAML, field mutability, and revision history
thermite runs get-campaign <runId> --json

# Apply a Tier 3 Judge edit from a file (or stdin via --yaml -) with A/A recalibration
thermite edit <runId> \
  --yaml updated.yaml \
  --confirm-comparability-break \
  --calibrate-aa \
  --reason "Fix benchmark compiler flags"
```

## Switch models mid-run

Open **`⋯ → Model`** in the Run Workspace topbar to change the worker, teacher, combiner, reviewer, auditor, or fallback model across any connected provider:

1. Pick the target provider, model, and effort level.
2. Choose when to apply:
   - **Apply on next attempt** *(default, `next_attempt`)* — preserves warm prompt caches and lets the current turn finish. Shows an auto-clearing `Next attempt` status strip with **Undo**.
   - **Cancel turn & apply now** (`apply_now`) — cancels only the in-flight worker turn and restarts immediately on the new model without interrupting any running Judge evaluation.

From the CLI:

```sh
# Apply on the next attempt (default)
thermite runs update-config <runId> \
  --patch '{"models":{"default":{"providerId":"<providerId>","modelId":"claude-sonnet-4-5","effort":"high"}}}'

# Cancel the in-flight worker turn and switch immediately
thermite runs update-config <runId> \
  --patch '{"models":{"default":{"modelId":"claude-sonnet-4-5","effort":"xhigh"}}}' \
  --apply-mode apply_now
```

## Reset, discard WIP, pause, or resume a worker lane (`runs.reset_lane`)

When a Goal or Hill-Climb worker lane gets wedged in a repetitive loop, needs a fresh harness session, should shelve dead-end work-in-progress, or needs an explicit per-lane pause, use `runs.reset_lane` (`POST /v1/runs/:runId/lanes/:laneId/reset`, MCP `runs_reset_lane`, CLI `thermite runs reset-lane`, or Thermy `thermite_runs_reset_lane`) instead of swapping models. Requires `runs:write` (`operator`, `autonomous_delegate`, or `owner`; denied `403 FORBIDDEN` to `viewer` and internal `run_worker`/`run_advisor` principals).

| Mode | Effect on the target lane |
| --- | --- |
| **`fresh_session`** *(default)* | Aborts any in-flight worker LLM turn, checkpoints dirty in-scope WIP edits, increments `sessionGen`, and starts a fresh worker harness session. Accepts an optional 1-turn `--note`. |
| **`discard_wip`** | Aborts any in-flight worker LLM turn, shelves dirty worktree or idle WIP drafts into Git refs (preserving commit history), clears lane WIP, releases active ideas not bound to a `submitted` attempt, and increments `sessionGen`. Accepts an optional 1-turn `--note`. |
| **`pause`** | Aborts any in-flight worker LLM turn, checkpoints dirty in-scope WIP edits, and pauses the lane with `pauseReason: "manual"`. Rejects `--note` with `400 VALIDATION_ERROR`. |
| **`resume`** | Unpauses a lane with `pauseReason: "manual"`, increments `sessionGen`, clears stale preview/no-submit streaks, and spawns the lane loop if the run is `running`. Accepts an optional 1-turn `--note`. |

Pass a concrete configured worker lane ID (such as `lane-1`) or `"all"` to operate across every configured worker lane, with optional `--reason` (persisted on the `lane.reset` domain event in `thermite_events`; Door invocations are logged in `thermite_audit`) and `--idempotency-key` (`idempotencyKey`) for safe retries (reusing the same key with different parameters returns `409 CONFLICT`):

```sh
# Start a fresh session on lane-1 while keeping checkpointed WIP, with a 1-turn note
thermite runs reset-lane <runId> lane-1 \
  --mode fresh_session \
  --note "Skip re-reading headers; focus on vectorizing src/kernel.c" \
  --reason "Break repetitive read loop" \
  --idempotency-key reset-lane1-001 --json

# Shelve dead-end WIP on all worker lanes and restart from their base commits
thermite runs reset-lane <runId> all \
  --mode discard_wip \
  --reason "Pivot away from dead-end refactor" --json

# Manually pause and later resume a single lane
thermite runs reset-lane <runId> lane-2 --mode pause --reason "Hold while reviewing lane-1" --json
thermite runs reset-lane <runId> lane-2 --mode resume --note "Continue with goal-2" --json
```

Key guardrails enforced by Control:

- **Goal and Hill-Climb runs only:** Returns `409 CONFLICT` on `research` runs, `bootstrapping`, `awaiting_confirmation`, and terminal (`completed` or `closed`) runs, and `400 VALIDATION_ERROR` on unknown lane IDs or when `--note` is passed with `--mode pause`. Reusing an `idempotencyKey` with different `laneId`, `mode`, `note`, or `reason` parameters returns `409 CONFLICT` (`"Idempotency key reused with different parameters."`).
- **Need-wall protection (`409 CONFLICT`) and `resume` skips:** `pause` never overwrites a Need-owned `pauseReason` (`audit_hold`, `audit_timeout`, `worker_blocked`, `build_loop`, `goal_stalled`, `infra_crash_loop`), and `resume` unpauses only `manual` lanes. Targeting a single Need-held lane returns `409 CONFLICT` directing you to `needs.resolve` or `promotions.approve`, whereas targeting `"all"` skips Need-held lanes (`skippedReason: "need_paused"`). On `mode: "resume"`, already-active lanes are skipped with `skippedReason: "already_active"` on both single-lane targets and `"all"`.
- **Manual pauses survive run-level `runs.resume`:** Pausing and resuming the entire run preserves any lane's `pauseReason: "manual"` state. Wake manually paused lanes explicitly with `thermite runs reset-lane <runId> <laneId> --mode resume`.
- **Active Judge non-interference:** `runs.reset_lane` aborts only worker LLM turns (awaiting bounded turn settlement before mutating Git refs) and preserves `workingPhase: "awaiting_verdict"` as well as any active Judge or Clean-Room jobs untouched.

## Recover a paused run

When a run pauses on a recoverable configuration or provider error, Control surfaces a targeted recovery banner at the top of the Run Workspace:

- **Disallowed editable paths, `build_loop`, or `invalid_yaml`:** Click **Edit editable paths** in the recovery banner, click **`+ Add <path>`** for the blocked file (or update the command), and click **Save & resume**. Control applies the edit, resolves eligible non-audit blocker needs (never silently dismissing `audit_hold` or `approval` holds), and resumes the run.
- **Invalid or retired model (`model_not_found`):** Click **Change model** in the recovery banner, pick a valid model, and click **Save & resume**.
- **Plateaued or paused Research runs (`runs.wrap_up`):** Open **`⋯ → Wrap up & synthesize`** (or run `thermite runs wrap-up <runId> --mode drain|immediate`) from either `running` or `paused` state to finish the active round (`drain`) or stop immediately (`immediate`), hydrate persisted verified citations, and generate the final Research report and handoff. See [Use Knowledge Base and web research](use-knowledge-and-web-research.md).

To perform the same paused-run path recovery non-interactively from the CLI:

```sh
thermite edit <runId> \
  --editable-paths "src/**,build.zig" \
  --resume \
  --resolve-blocking-needs \
  --json
```

You are done when the run's status returns to active, your revision appears under **`⋯ → Revision history`**, and lanes resume executing under the updated settings.

## Next steps

- [Judging and statistics](../explanation/judging-and-statistics.md) — how Judge epochs preserve comparability after Tier 3 edits.
- [Configure models and providers](configure-models-and-providers.md) — set defaults and split teacher/advisor roles.
- [Troubleshoot](troubleshoot.md) — diagnose stuck runs, circuit breakers, and build loops.
- [API, MCP, and CLI reference](../reference/api-mcp-cli.md#runs) — full `runs.*` and `terminal.input` contracts.
