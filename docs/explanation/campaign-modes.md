---
title: Campaign modes and execution loops
description: Trade-offs between hill_climb, goal, and research modes, why workers verify previews before submitting to the Judge, and how multi-lane parallelism coordinates compute.
diataxis: explanation
---

Not every research problem looks like minimizing a single benchmark number. Optimizing a CUDA kernel, implementing a multi-stage compiler pass until every test and throughput target passes, and surveying conflicting papers require different evidence and different completion rules. Thermite models those three shapes directly as `hill_climb`, `goal`, and `research` modes.

## Choosing between the three modes

| Dimension | `hill_climb` | `goal` | `research` |
| --- | --- | --- | --- |
| **Question answered** | "Can we push this metric further without breaking guards or held-out cases?" | "Does the codebase satisfy every acceptance check and threshold?" | "What do primary sources actually prove about these questions and thesis?" |
| **Execution target** | Hardware runners (`cpu`, `cuda`, `metal`, `rocm`, `vulkan-gpu`) | Hardware runners (`cpu`, `cuda`, `metal`, `rocm`, `vulkan-gpu`) | Control plane (no hardware runner required) |
| **Evidence of progress** | Statistically verified paired delta over the current champion (`score.metric`), subject to `guards` and held-out `cases` | Passing deterministic/metric/LLM/hybrid `goals[]` (with optional DAG `depends_on` and Judge review panel) | Archived primary sources with verbatim verified quotes and Judge-graded answers (`unanswered` → `verified`) |
| **Completion rule** | Runs indefinitely unless `score.target` is achieved or an explicit user budget hits | Completes when every required goal (including hidden goals and reviews) passes on a verified candidate | Wraps up automatically once `min_duration_ms` passes and either all questions hit `target_grade` (with urgent/high ideas drained) or `no_progress_cooldown_ms` elapses without a Judge grade improvement — or on demand via `runs.wrap_up` (`drain` or `immediate`, from `running` or `paused`) |
| **Best fit** | Performance tuning, kernel/compiler optimization, model compression, algorithm speedups | Feature buildout, numerical accuracy targets, multi-requirement engineering specs | Literature reviews, architecture trade-off studies, evidence gathering before coding |
| **Trade-off / cost** | Requires exclusive, low-noise measurement blocks (interleaved A/B + B/A) to avoid promoting noise | Binary pass/fail per goal gives less guidance on continuous trade-offs once a threshold is met | Relies on accessible primary sources; cannot substitute for empirical hardware measurement |

In both `hill_climb` and `goal`, you supply the full evaluation contract up front (in the Web UI with Thermy enabled, Guided Campaign Studio authors concrete `run:` / `goals:` and explicit runtime settings interactively and blocks launching incomplete or `runtime.bootstrap: true` drafts). For headless CLI/MCP workflows or `--no-thermy` deployments, you can also start **objective-first** (`objective` without `run`/`goals`, or `runtime.bootstrap: true`), letting Teacher inspect the mirrored repo inside a read-only wall and propose a draft manifest for owner confirmation before any worker lane starts.

## Why `goal` mode uses a single-build shared workspace

Multi-goal engineering tasks often have dependencies — compile a library, run a smoke test, run an accuracy sweep that writes diagnostics, and verify throughput or output files. Rebuilding the repository from scratch for every individual goal wastes GPU time and breaks cross-step artifacts.

Thermite evaluates a `goal` attempt by running `build` once, `check` once, and `goals 1..N` sequentially inside one shared `/workspace` and `$THERMITE_ATTEMPT_ARTIFACTS` directory under a single device lease. Optional `watch_paths`, `depends_on` DAGs, and `goal_validation: "affected"` let Control skip unaffected goals cleanly while still preventing public goals from depending on `hidden: true` goals.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/run-mode-goal-dark.webp" />
  <img src="../assets/screenshots/run-mode-goal-light.webp" alt="Goal mode Run Summary displaying segmented goal progress, Met, Failing, and Pending hidden verifier gates, and Frontier attempt lineage" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/run-mode-research-dark.webp" />
  <img src="../assets/screenshots/run-mode-research-light.webp" alt="Research mode Run Summary displaying proposed research hypothesis review, graded questions with AnswerGrade badges, and archived citation tracking" />
</picture>

## The worker-verified submission loop

A naive autonomous loop submits every edit straight to the authoritative Judge. When workers iterate on syntax errors, compiler warnings, or obvious regressions, sending every draft to a multi-block Judge wastes expensive exclusive hardware time and pollutes the attempt ledger.

Thermite separates **worker exploration** from **authoritative judging**:

1. **Edit & preview (`worker_preview`):** Inside its lane worktree, a worker edits files allowed by `editable_paths` and can run bounded preview builds/checks (`worker_probe`) to verify the code compiles and does not severely regress (`worker_max_regression_pct`). When the worker pool is asymmetric or non-exclusive relative to the Judge pool (for example, shared E-cores vs. an exclusive P-core Judge), Control records a `baselineCaveat` and skips default `WORKER_REGRESSION` soft-blocking unless `worker_max_regression_pct` is set explicitly, so valid guard-passing changes still reach the paired Judge cleanly (workers can also pass `refreshBaseline: true` to `run_experiment`).
2. **Submission gate:** Under `submission_gate: "verified_preview"` (vs. `"explicit_only"`), workers verify changes locally before handing a clean candidate commit to Control. Preview failures do not consume Judge epochs or pollute formal verdicts; if a lane hits repeated identical preview errors or turns without submitting, Control triggers non-blocking Teacher rescue (`lane_stagnation`) instead of halting the campaign.
3. **Authoritative Judge:** Once submitted, Control preserves the commit, snapshots the immutable Judge contract outside the worker's worktree, dispatches clean-room evaluation jobs to the runner pool, and records the score of record.

**The trade-off:** Preview probes add a fast check step before submission, so campaigns with very slow single-pass builds may prefer `submission_gate: "explicit_only"` to avoid running the build twice.

## Multi-lane parallelism and compute pools

Running one worker lane against a fast benchmark leaves multi-GPU hosts idle during LLM thinking time, while running multiple workers blindly onto the same GPU corrupts wall-clock latency measurements.

Thermite decouples **worker thinking concurrency** (`parallelism.worker_lanes`), **Judge job concurrency** (`parallelism.judge_concurrency`), and **hardware pool roles** (`resources.pools` with `role: "worker" | "judge" | "shared" | { lane_id }`):

- **Lane submit policy:** `await_verdict` waits for the Judge verdict before the lane starts its next turn (simpler linear lineage); `async_continue` lets the worker explore the next idea while the previous candidate is being judged (higher throughput, with potential merge/rebasing work if a new champion promotes).
- **Timing protection in `hill_climb`:** Exclusive device leases keep interactive notebooks and worker previews off a GPU while a Judge timing block runs. Allowing shared GPU timing (`allow_shared_judge_timing: true` or fractional judge pools) is treated as a **Tier 3 Judge-contract change** because it directly affects measurement variance.
- **Periodic Teacher & multi-teacher advisory:** Rather than a separate rigid planner bottleneck, workers propose and execute while periodic Teacher rounds (optionally fanning out up to 5 Teacher models through a combiner with an anti-loss check) synthesize cross-lane lessons, answer `request_research` questions, and emit steering directives into the KB.

**The trade-off:** More lanes explore the search space faster and saturate multi-machine pools, at the cost of higher parallel token burn and occasionally redundant proposals before Teacher or the shared KB synchronizes lessons across lanes.

To understand how Thermite turns candidate executions into trustworthy verdicts, continue to [Judging and statistics](judging-and-statistics.md).
