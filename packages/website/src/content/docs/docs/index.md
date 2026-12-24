---
title: Thermite documentation
description: Install Control, run a CPU experiment and learn how to judge changes.
---

Start with a single machine. Control coordinates the agents and records each decision. A runner supplies the CPU or GPU for the experiment.

## Run your first experiment

1. [Install Thermite](/docs/tutorials/install/) on Linux. The installer connects a local runner.
2. [Launch the CPU sample](/docs/tutorials/first-run/), inspect the baseline and pause the run.
3. [Check the verdict](/docs/explanation/judging/) to see why a faster change might lose.

## Design a campaign

[Choose a mode](/docs/explanation/modes/) for your question, [browse worked examples](/examples/) or [use your own repository](/docs/how-to/your-repository/). The [campaign reference](/docs/reference/campaign/) explains how to define editable paths, metrics and guards.

## Operate Control

[Add another machine](/docs/how-to/add-a-runner/) for more compute or [back up the database](/docs/how-to/backup/) before an upgrade. See the [changelog](/docs/changelog/) for release information.

[Check your plugins](/docs/how-to/plugins/) to see which extensions are enabled. [Review an attempt with Thermy](/docs/how-to/review-an-attempt/) to investigate a measurement or a rejected change.

## Automate your work

Look up actions in the [REST, MCP and CLI reference](/api/). To share these pages with an assistant, choose a [Markdown or text export](/docs/reference/ai/).
