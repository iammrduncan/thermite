---
title: How judging works
---

Agents propose code. A separate judge tests each candidate with checks the agent cannot change.

## Start with a baseline

The baseline records the starting result. In a hill climb, the champion is the version a new candidate has to beat.

## Check the answer

A quicker matrix multiply is useless if the answer drifts too far. A guard sets a limit on that error. A candidate outside the limit loses even if it is faster.

## Compare the time

In the simulated example the previous champion took 6.80 ms. The candidate took 6.12 ms and passed the checks. The judge promoted it.

## When a test cannot run

If a runner disconnects before it reports a result, check the runner in **Compute** and inspect the attempt log. A missing measurement tells you nothing about speed. A completed test with an excessive error is different. The judge can reject it even when the time improved.

**Next** · [See the example in Control](/#example)
