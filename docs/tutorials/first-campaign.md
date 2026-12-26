---
title: Your first campaign
description: Launch the bundled matmul-cpu sample, read the baseline time_ms, watch an attempt and its Judge verdict, and pause or resume cleanly.
diataxis: tutorial
---

In this tutorial you run Thermite's pre-bundled CPU matrix-multiplication sample (`matmul-cpu`), read its measured baseline, inspect a worker attempt and its independent Judge verdict, and pause and resume the run cleanly.

Complete [Install Thermite](install.md) first so Control, your local CPU runner, and at least one connected model provider are online.

> **Cost note:** Launching a live campaign makes LLM calls through your connected provider (which may incur provider charges unless you connected a local model such as Ollama). Thermite imposes **zero hidden default spend caps** — pause the run when finished, or set an explicit budget (`limits.max_spend_usd`) in **`⋯ → Config`** or `thermite.yaml` before leaving a campaign running unattended.

## 1. Launch the bundled sample

On Onboarding Step 3 (**Start your first campaign**):

1. Confirm your local CPU runner is online and the default compute slice is selected.
2. Click **Launch matmul-cpu sample**.

Control creates a `hill_climb` campaign backed by its pre-bundled **JavaScript** repository (`editable_paths: ["src/matmul.mjs"]` — the naive `i-j-k` baseline kernel in `src/matmul.mjs` is worker-editable while `bench.mjs` and `check.mjs` stay outside `editable_paths` with `max_err <= 1e-9`), starts the run, and opens the Run Workspace (`#/runs/<runId>`).

> Note: This onboarding sample uses Node.js (`src/matmul.mjs`, `max_err <= 1e-9`) so it runs immediately with zero C compiler setup. The separate native C template at [`examples/cpu-systems/matmul-cpu/thermite.yaml`](../../examples/cpu-systems/matmul-cpu/thermite.yaml) optimizes `src/matmul.c` (`max_abs_err <= 1e-5`) with `cc -O3`.

*(If you skipped onboarding earlier, you can fetch this JavaScript sample YAML via `thermite samples matmul-cpu` after setting `THERMITE_TOKEN`, or start from any template in **Campaigns › New campaign**.)*

## 2. Read the baseline `time_ms`

Stay on the **Summary** tab while the runner executes the initial baseline and calibration pass:

1. Watch the top KPI strip and progress card populate with the **baseline `time_ms`** measurement across the sample's `small` (`32×32`) and `large` (`64×64`) matrix cases (the `held` `48×48` case stays hidden from workers).
2. Lower `time_ms` is better (`direction: min`), subject to numerical accuracy (`max_err <= 1e-9` and `correct === true`).

Keep this baseline `time_ms` in mind — every subsequent attempt is measured and compared against the active champion.

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="../assets/screenshots/run-summary-hillclimb-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="../assets/screenshots/run-summary-hillclimb-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/run-summary-hillclimb-dark.webp" />
  <img src="../assets/screenshots/run-summary-hillclimb-light.webp" alt="Run Summary tab for matmul-cpu showing baseline time_ms, promoted champion speedup, attempt lineage, and live trace inspector" />
</picture>

## 3. Watch an attempt and inspect its verdict

Once the baseline finishes, a worker lane starts proposing edits to `src/matmul.mjs`:

1. Open the **Live trace** tab to watch the active worker lane read `src/matmul.mjs`, edit it, run a local check, and submit an attempt.
2. Switch to the **Attempts** tab once an attempt finishes judging.
3. Click the attempt row to inspect its **Diff** and Judge record in the right-hand Inspector:
   - **`promoted`** — the candidate passed `check.mjs` (including the hidden `held` case) and beat the current champion's `time_ms` cleanly enough to become the new champion.
   - **`declined`** — the candidate failed accuracy, crashed, or did not statistically beat the champion. Even a faster kernel is declined if its numerical error exceeds `1e-9`.

*(Want a quick explanation of why an attempt won or lost? Press **`⌘J`** or **`Ctrl+J`** to open Thermy alongside the run and type `$experiment-review`.)*

## 4. Pause and resume the run cleanly

1. Click **Pause** in the Run Workspace topbar.
2. Confirm the status indicator changes to **Paused**. Active worker scheduling stops without deleting the baseline, attempt history, or promoted commits.
3. Whenever you want to continue optimizing from the current champion, click **Resume** (or run `thermite runs resume --run-id <runId>`).

## What you have accomplished

- Launched an end-to-end `hill_climb` campaign on your local runner without writing YAML or configuring a Git repository first.
- Observed the baseline `time_ms` measurement and an independent Judge verdict on a candidate attempt.
- Verified that pausing and resuming preserves all state cleanly.

## Next steps

- **Understand why faster changes can still be declined:** [Judging and statistics](../explanation/judging-and-statistics.md).
- **Run a campaign on your own codebase:** [Create a campaign](../how-to/create-a-campaign.md).
- **Steer lanes or adjust settings while a run is live:** [Steer and edit a run](../how-to/steer-and-edit-a-run.md).
- **Inspect attempts with Thermy:** [Use Thermy and Pages](../how-to/use-thermy-and-pages.md).
