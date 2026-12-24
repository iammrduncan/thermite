---
title: Review an attempt with Thermy
description: Examine a candidate, the judge’s measurements and the reason for a verdict.
---

Open a run with a measured baseline and at least one attempt. Choose the attempt you want to investigate. Press **Ctrl+J** or **⌘J** to open Thermy alongside the run.

## Compare the evidence

1. Type `$experiment-review` in the composer. Ask for the difference between the attempt and its parent.
2. Ask which files changed, how much the score moved and whether the change exceeded the normal variation in repeated baseline measurements.
3. Inspect the guard results and the verdict in the attempt record. A speedup with an accuracy failure cannot replace the champion.

For a failed build, use `$goal-diagnosis` to locate the first failing step. For an idle runner, use `$compute-triage` to check availability and device requirements.

## Decide what to do next

Ask for a proposed follow-up. Review the target run and permission prompt before approving a change. If you only wanted an explanation, leave the run alone. The [judge](/docs/explanation/judging/) decides the verdict independently of Thermy’s advice.

Use `$inspect-run` to get a new status report after more attempts. [Watch the walkthroughs](/thermy/) to see the run overlay and permission controls.
