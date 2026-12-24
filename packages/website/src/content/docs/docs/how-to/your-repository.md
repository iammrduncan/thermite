---
title: Use your own repository
---

Give agents a small part of the code to improve and keep the benchmark separate.

## Start a draft

Open **New campaign**. With Thermy enabled, choose guided setup to describe the repository and goal or pick a template to adapt. Thermy can [inspect the repository](/api/campaigns/inspect-repo/) read-only. Review the proposed draft before launching. For direct control, choose the manual path and supply your own manifest.

## Choose the work

Identify a file the agent can edit. Keep the command that measures the result and its fixtures outside those paths.

## Describe the campaign

This excerpt uses a C project with a matrix multiplication benchmark.

```yaml
name: matmul-cpu
mode: hill_climb
device: cpu
editable_paths:
  - src/matmul.c
build: cc -O3 -march=native src/matmul.c -o build/matmul
check: ./build/matmul --verify
run: ./build/matmul --bench
score:
  metric: time_ms
  direction: min
  min_effect: 0.02
guards:
  - metric: max_abs_err
    op: "<="
    value: 1e-5
```

## Validate the setup

Check the manifest against the repository and confirm the baseline can run on your device.

With the CLI connected to Control, run `thermite run thermite.yaml --dry-run` in the checkout. If validation reports a missing file, compare `editable_paths` with the checked-out branch. Fix the path, then repeat the dry run. Build and verify the baseline on the target hardware before starting the campaign.

## Run and inspect

Only start when the selected model, compute and cost are acceptable. From a configured CLI, use `thermite run thermite.yaml`. Find the run with `thermite runs list --json` and open its summary in Control. [Review an attempt with Thermy](/docs/how-to/review-an-attempt/) before drawing conclusions from the score.

**Next** · [Campaign YAML](/docs/reference/campaign/)
