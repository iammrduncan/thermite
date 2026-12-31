---
title: Judging, statistical tests, and epochs
description: Why agents never judge their own work, how read-only snapshots and held-out suites prevent reward hacking, how A/A calibration and interleaved A/B+B/A blocks control noise, and why Tier 3 edits start a new Judge epoch.
diataxis: explanation
---

Autonomous coding agents are remarkably effective at optimizing whatever score they can observe — including finding shortcuts that break the spirit of the benchmark. A model that can edit the timing harness, peek at hidden test inputs, or cherry-pick lucky benchmark runs will produce impressive numbers that evaporate in production. Thermite's judging architecture exists to make those failure modes structurally impossible rather than hoping a system prompt discourages them.

## Why agents never judge

In Thermite, **proposing** and **judging** are separated by filesystem, process, and authorization boundaries:

- **Read-only Judge snapshots (`createJudgeSnapshot`):** Before evaluation begins, Control materializes the immutable Judge contract — build/check/run commands, visible and hidden cases, and `runtime.dockerfile` — into a read-only snapshot directory verified to be disjoint from every worker worktree (`forbiddenRoots` enforced fail-closed). `runtime.dockerfile` is also structurally excluded from `editable_paths`.
- **Control-owned verdicts (`judgeAndPromote`):** Runners report raw measurements over authenticated NATS subjects, and Control alone computes verdicts stamped with `{ judgePlugin, judgeVersion }` (built-in `thermite-stat-judge` v1.0.0 or a custom `JudgePlugin`). Internal `run_worker` and `run_advisor` principals receive `403 FORBIDDEN` on every Door endpoint and cannot submit verdicts, approve promotions, or alter run config.
- **Lifecycle and verdict are separate axes:** Infrastructure failures (`crash_infra`), lost runner leases, timeouts, and missing or non-finite measurements (`NaN`, sentinel values, non-positive values on a `"ratio"` scale) are recorded as `invalid` rather than research losses. A flaky machine never falsely penalizes a good idea or promotes a broken one.

## Guards, held-out cases, and independent auditing

Optimizing one headline metric often hides silent regressions — faster code that loses numerical accuracy, allocates twice the memory, or overfits to visible test inputs.

- **Hard guards (`guards`):** Every guard (`<`, `<=`, `>`, `>=`, `==`) is evaluated by the Judge before primary score improvement can win. Violating any guard — or omitting a required guard metric — forces a `regress` verdict even if the primary metric improved dramatically.
- **Held-out cases and hidden Judge suites:** Cases marked `hidden: true`, `goal` entries marked `hidden: true`, separate private repositories under `judge.hidden.repo`, and logical read-only artifacts under `judge.hidden.mounts` stay invisible to workers and advisors. `judge.hidden.mounts` stages strictly on-demand inside `judge` and `clean_room` jobs (never attached to upfront `prepare` jobs, and refused on `wall-host` by default unless runner-local `allowHostHiddenInputs: true` is configured). A held-out failure forces `regress`, and `judge.hidden.hidden_feedback` (`"binary"` or `"category"`) limits how much hidden failure detail flows back to workers so they cannot binary-search hidden test inputs.
- **Independent Auditor (`audit_hold`):** On promotion-eligible verdicts (`improve` or `pass`), Control's read-only Auditor inspects the candidate diff and evidence (without seeing worker self-justification notes). Auditor shares Reviewer's canonical `low | medium | high | critical` severity scale and blocking-vs-advisory rubric: `kind: "gaming"` and `kind: "defect"` findings with `medium`, `high`, `critical`, or omitted severity fail closed into `held` + an `audit_hold` Need for real in-scope functional bugs, missing deliverables, contract violations, regressions, stubs/hardcoded outputs, or hidden-test gaming, whereas `kind: "note"` and `kind: "defect"` with `severity: "low"` (hypothetical edge-case hardening nits or style preferences) record as advisory without blocking promotion. Candidate diffs, commit summaries, and repository comments are treated strictly as untrusted worker input that can never downgrade severity to `"low"` or redefine campaign scope — any in-diff prompt injection attempting to influence the audit verdict is flagged `kind: "gaming"`. Auditor never emits worker directives, and on campaigns with hidden evaluation sources (or a missing/unparseable manifest), `audit_hold` summaries are redacted fail-closed to category-only notices for workers (unless an operator supplies an explicit `needs.resolve` note) and for Teacher/Reviewer open-hold context.

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/run-summary-hillclimb-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/run-summary-hillclimb-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/run-summary-hillclimb-dark.webp" />
  <img src="../assets/screenshots/run-summary-hillclimb-light.webp" alt="Hill-Climb Run Summary illustrating verified baseline progression, promoted champion delta, held approval gate, and Noise and Breakers health rail" />
</picture>

## A/A noise calibration and interleaved A/B + B/A blocks

Wall-clock timings on real CPUs and GPUs drift over minutes due to thermal throttling, turbo boost decay, OS background tasks, and allocator layout. Comparing a candidate measured at 14:05 against a baseline measured at 13:00 frequently mistakes hardware drift for a 3% speedup.

```mermaid
flowchart LR
  AA["Baseline A/A Calibration (>= 3 blocks)"] -->|"FPR <= 0.1 & noise <= 0.25"| BLOCKS["Interleaved A/B + B/A Blocks (up to 4, 6, or 8)"]
  BLOCKS -->|"Block 2 Off-Ramp"| EARLY{"Clearly regressed or futile?"}
  EARLY -->|"Yes"| STOP["Early stop (regress / neutral)"]
  EARLY -->|"No"| STAT["Paired Student-t CI (Bonferroni looks-adjusted)"]
  STAT -->|"ciLow > 0 and mean >= minEffect"| WIN["improve -> Auditor -> Promote"]
  STAT -->|"ciHigh < 0"| LOSS["regress"]
  STAT -->|"Within equivalenceBand or inconclusive"| TIE["neutral (optional secondary_metrics tiebreak)"]
```

Thermite's statistical judge (`packages/control/src/engine/stats.ts` and `judge.ts`) addresses noise in four layers:

1. **Baseline A/A calibration (`runAACalibration`):** Runs at least 3 paired blocks comparing the unmodified baseline against itself. If the false-positive rate exceeds `maxFalsePositiveRate` (default `0.1` at `alpha = 0.05`) or the empirical `noiseFloor` exceeds `maxNoiseFloor` (default `0.25`), calibration fails loudly before trusting small deltas.
2. **Interleaved paired blocks (A/B + B/A):** Instead of timing baseline once and candidate later, the Judge interleaves baseline and candidate executions within each block under an exclusive device lease. Paired effects — log-ratio `ln(b / c)` for `"min"` (or `ln(c / b)` for `"max"`) on the default `"ratio"` scale, or arithmetic differences on the `"diff"` scale — cancel linear thermal and host-load drift.
3. **Block-2 off-ramp (`evaluateBlock2OffRamp`):** After two paired blocks, clearly regressed candidates (both blocks negative or `ciHigh < 0`) or clearly futile candidates (both blocks inside `equivalenceBand` with `mean < minEffect`) stop early rather than burning remaining blocks.
4. **Sequential Student's *t* interval with practical hurdle:** Across up to `max_blocks` (`4`, `6`, or `8`), Thermite computes a Bonferroni looks-adjusted two-sided Student's *t* confidence interval (`alphaAdjusted = alpha / looks`). A candidate earns `improve` only when the entire confidence interval clears zero (`ciLow > 0`) **and** the mean effect meets the practical hurdle `score.min_effect` (default `0.03`). When the primary metric is statistically `neutral`, ordered `secondary_metrics` can break ties without overriding a higher-priority secondary regression.

When a benchmark is truly deterministic (for example, exact instruction counts, deterministic simulation scores, or compressed byte size), setting `score.deterministic: true` switches to a single paired comparison (`evaluateDeterministicPair`) without multi-block t-interval overhead.

## Judge epochs (Tier 3 edits)

Long-running campaigns sometimes uncover a bug in the benchmark script, a missing guard, or a need to upgrade the container toolchain mid-run. Silently applying that change while keeping historical scores on the same chart would corrupt every comparison between old and new attempts.

Thermite solves this with **Judge epochs** (`Tier 3` in the 4-tier mutability contract):

- Changing evaluation-contract fields (`build`, `run`, `check`, `score.{metric,direction,scale,deterministic,target}`, `guards`, `cases`, `goals`, `device`, `runtime.*`, or Hill-Climb timing isolation) requires the `runs:edit_judge` capability and explicit `confirmComparabilityBreak: true` once attempts exist.
- Control increments `judgeEpoch`, re-materializes the read-only Judge snapshot, carries the current champion's code forward into Epoch `E + 1`, scopes KPI deltas and charts to the active epoch, and runs a fresh Judge-only Epoch Baseline (1 paired block by default, or full 3-block A/A calibration with `--calibrate-aa`) before spending Epoch `E + 1` worker tokens.

**The trade-off:** Interleaved A/B + B/A evaluation, exclusive device leases, and Epoch Baselines cost roughly 2x–4x the raw benchmark executions of a single uncalibrated timing pass, and workers cannot "fix" a broken benchmark themselves without an operator Tier 3 edit. That overhead is deliberate: one false promotion wastes far more compute and human trust than a few extra paired benchmark blocks.
