---
title: Your first campaign
---

Run a CPU benchmark with the bundled matrix multiplication project. Finish with a baseline you can inspect, even if no change wins.

[Install Thermite first](/docs/tutorials/install/) if you haven’t set up Control.

## Before you begin

Start with Control and the local CPU runner online. In onboarding, connect a local model through Ollama or use a hosted provider such as Anthropic. Test the connection. A live run can incur model charges. Decide when to pause before launching.

## Launch the sample

When you are ready, choose **Launch matmul-cpu sample**. This starts a live campaign. The bundled JavaScript project includes the code and checks, so you can start without preparing a repository or YAML file.

## Read the baseline

Open the run summary. Find `time_ms` and the first measured result. Lower times are better, provided the correctness checks still pass.

## Pause the run

Choose **Pause** on the run and confirm the paused state. Keep the baseline time for comparison with future attempts.

**Next** · [How judging works](/docs/explanation/judging/)
