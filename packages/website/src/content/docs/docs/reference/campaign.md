---
title: Campaign YAML
---

The campaign file names the work, where agents can edit and how to judge the result.

## Mode and device

Choose `hill_climb`, `goal` or `research`. Check the device requirements for the selected example.

| Field | What to specify |
| --- | --- |
| `name` | A recognizable name for the campaign. |
| `mode` | The rule for progress. See [campaign modes](/docs/explanation/modes/). |
| `device` | The hardware the work requires, such as `cpu` or `cuda`. |
| `build`, `check`, `run` | Commands for building the candidate, checking it and reporting measurements. Use commands your runner can execute. |

## Editable paths

List only the files agents can change. This fragment comes from the C template.

```yaml
editable_paths:
  - src/matmul.c
```

## Scores and guards

In the CPU template, `time_ms` measures speed. The `max_abs_err` guard limits the error in the result.

The CPU template minimizes `time_ms` with `min_effect: 0.02`. It requires `max_abs_err` to stay at or below `1e-5`. Keep both measurements in the benchmark output. See the [campaign schema and examples](https://github.com/iammrduncan/thermite/blob/v1/docs/v1-quickstart.md) for the other modes.

## Goal checks

In a goal campaign, `goals` lists named acceptance checks. Each item has an `id` and a `run` command. To check a numerical result, supply a metric, operator and threshold. In the [CUDA example](/examples/cuda-fp8-gemm/), compilation and a smoke test precede accuracy and throughput checks.

```yaml
goals:
  - id: g_accuracy
    run: ./build/tests/test_accuracy --json
    metric: max_rel_err
    op: "<="
    value: 0.001
```

## Research questions

Use `objective` for the investigation and `thesis` for the claim under test. Give each entry in `questions` a stable `id` and the question in `text`. The [KV cache survey](/examples/kv-cache-survey/) asks how many high-precision tokens the model needs to preserve recall.

**Next** · [Read the CPU brief](/examples/matmul-cpu/)
