# v1-website — Thermite’s public website and docs

**In review at Gate 5 · Feature / Plugin track · External surface · 24 December 2026**

[Open the page map](http://127.0.0.1:5175/phase/v1-website/#map) · [Offline HTML](../mockups/v1-website.html#map) · [Owner decisions](#5-open-questions-and-owner-sign-off-gate-5) · [Goal 8](../roadmap.md#goal-8--one-command-install-setupsh-docs--v100-cutover)

**Recommendation** — Position Thermite as open-source software for autonomous research in science and engineering. Lead with **“Autonomous research on any hardware.”** Show how a reader sets the question and acceptance criteria, what the agents can change and what the judge can reject. Use “autoresearch harness” in the developer introduction to explain how the system works.

**Decided by the owner** — Use fxbot’s documentation system across projects, including full-text search, Markdown and LLM exports. The remaining decisions concern Thermite’s layout, public topics and first example.

**Review the layouts** — Run `npm run ui:mockup` and select **v1 website**, or open the HTML directly. **Page map** shows 20 clickable previews. The narrow bar above the header shows the proposed URL and steps between layouts. The map, bar and dashed writing slots are for review only.

| Path through the prototype | What to evaluate |
| --- | --- |
| [Research](http://127.0.0.1:5175/phase/v1-website/#home) · [Scientist](http://127.0.0.1:5175/phase/v1-website/#scientist) · [Harness](http://127.0.0.1:5175/phase/v1-website/#harness) | Switch the headline in the review bar. Which one explains the work without promising a discovery? |
| [Audiences](http://127.0.0.1:5175/phase/v1-website/#home~audiences) → Enterprises → Compare Spark runs | Can you tell why a faster job might lose? Try **Tuned shuffle**, then **Simulate missing rows**. |
| [Pricing](http://127.0.0.1:5175/phase/v1-website/#pricing) → Explore plans below → What Pro adds → What Enterprise adds | Which constraint makes the upgrade worthwhile? Can a solo user keep Community when adding hardware? |
| [GPU study](http://127.0.0.1:5175/phase/v1-website/#study) → Q3Floor | How does changing the baseline change your reading of the claim? |
| [Home](http://127.0.0.1:5175/phase/v1-website/#home) → See an example → Verdict | Does the app explain the difference between proposing a change and judging it? |
| [Examples](http://127.0.0.1:5175/phase/v1-website/#examples) → With YAML → Matrix Multiply (CPU) | Does the brief identify the C files and checks to bring? Compare **Copy brief** with **View YAML** and the bundled JavaScript tutorial. |
| [Plugins](http://127.0.0.1:5175/phase/v1-website/#plugins) → Optional → Theme → theme-cobalt | Is availability clear? Switch themes to compare the same app view. |
| [Docs](http://127.0.0.1:5175/phase/v1-website/#docs) → Your first CPU benchmark → Open → View in Markdown | Try **Copy Markdown**, **Copy all docs** and the mobile **Browse docs** menu. |
| [Search](http://127.0.0.1:5175/phase/v1-website/#search) → enter `max_abs_err` or `runs.list` | Can a body match and an exact action name each lead to a useful page? |
| [Docs for AI](http://127.0.0.1:5175/phase/v1-website/#files) → API only | Compare the text with [the action page](http://127.0.0.1:5175/phase/v1-website/#api/runs.list). Check which information belongs in a single paste. |

**Intake (Gate 1)** — The owner asked for a fresh direction ahead of v1. “I want the website to have our app fit into it well in photos and embeds etc.” Also, “start with skeleton and placeholders and ideas so we can iterate before we fill it with content.” The owner excluded the existing site from the first design pass. After that baseline, the owner requested a critical review, a three-tier pricing page, broader positioning and examples across all three modes. No public issue for this redesign was identified. This brief records the direct request and the reproducible documentation mismatch below.

**Requirements** — [Onboarding](../requirements.md#51-onboarding--developer-experience-req-001req-006) (`REQ-001`, `REQ-002`), `REQ-031` (one action surface), `REQ-126`–`REQ-127` (themes and mark) and `REQ-146` (offline docs) inform this proposal. Confirm the proposed ID against the [ledger](../requirements.md) at sign-off.

> **REQ-154 · v1.0 · Goal 8 · Proposed** — I can evaluate Thermite before installing Control. I can see why a candidate passed and who measured it. I can tell which examples have results and which plans meet my needs. The homepage links directly to the tutorial and generated API on desktop. On mobile I can reach the reference from Docs. Search finds phrases in the page body. I can take one page as Markdown or download the full text.

**First build after approval** — Budget 1,200 hand-written lines for the first working path. Estimate the directories and remaining templates separately after reviewing that path. Copy, generated reference output and media are separate. This phase contains no production implementation.

## 0. Core or plugin (Gate 3)

Publish static pages separately from the application so readers can use them before installing Thermite. Leave Magnesium and the app’s navigation and plugin slots unchanged. No `PluginApi` hook or migration is needed. The site adds zero processes, timers, sockets, tables or UI bundle bytes to an installation.

## 1. Research and prior art (Gate 2)

### What the product can show today

App captures use `9d965dfd`. The registry and catalog snapshots predate subsequent campaign work and must be refreshed for release. These findings come from the v1 app, docs and release contracts.

- [Onboarding](../../../../packages/ui/src/app/Onboarding.tsx) calls the [sample API](../../../../packages/ui/src/app/api.ts), creates a campaign and starts a live run. The visible button is **Launch matmul-cpu sample**. [Quickstart §1](../../../v1-quickstart.md) uses a different label and calls it a 60-second sample. The [bundled JavaScript campaign](../../../../packages/control/src/campaigns/matmul-sample.ts) minimizes `time_ms` with correctness checks and specifies no such limit. Verify the actual UI path before publishing any install copy.
- The [app fixture](../../../../packages/ui/src/mockup/scenarios.ts) illustrates a C implementation. Its second attempt goes from 6.80 to 6.12 ms relative to the previous best. The graph compares with the original baseline. These comparisons have different denominators. The fixture demonstrates the interface only. It cannot substantiate a speedup or stand in for the tutorial’s output.
- [Agent setup §5](../../../../agent-setup.txt) retrieves the sample, then invokes `thermite init` by name and mode. [The CLI](../../../../packages/cli/src/ergonomic.ts) renders a generic template on that path. Reconcile and test this before offering an agent-led alternative.
- The [Portal catalog](../../../../packages/ui/src/portal/docs-catalog.ts), [Thermy index](../../../../packages/control/src/plugins/thermy/src/docs-index.ts) and [packaging](../../../../deploy/Dockerfile) already consume repository documents. Keep their source paths stable and select public topics explicitly. A wholesale export would also publish planning and operator material in the reader navigation.

### What to borrow

We sampled popular AI developer tools with public code, paid offerings and self-hosting or local workflows. Rounded GitHub stars on the linked repositories are a selection signal observed on 24 December 2026. They tell us nothing about conversion. Langfuse and Flowise have explicit open-core licence splits. Promptfoo has an MIT project and commercial tiers. Dify is a source-available comparison. See [credits and licences](../../../../CREDITS.md#thermite-v1-public-website-and-documentation-design-research).

| Project | What a visitor can do | Consequence for Thermite |
| --- | --- | --- |
| [Langfuse](https://github.com/langfuse/langfuse) · ~39k | Its [example project](https://langfuse.com/docs/demo) invites a visitor to try an app and follow the resulting trace. [Deployment](https://langfuse.com/self-hosting/deployment/docker-compose) has a separate path. | Follow one candidate into its verdict without making visitors set up a machine. A static walkthrough gives up live exploration and needs no public backend. |
| [Promptfoo](https://github.com/promptfoo/promptfoo) · ~29k | The [homepage](https://www.promptfoo.dev/) separates commercial and open-source entry points. [Getting started](https://www.promptfoo.dev/docs/getting-started/) runs a provided example and opens the results. | Use the bundled CPU sample before asking anyone to write YAML. Keep installation in the tutorial so there is one versioned procedure. |
| [Dify](https://github.com/langgenius/dify) · ~164k | [Docs](https://docs.dify.ai/en/home) prioritize making a first app. [Self-hosting](https://docs.dify.ai/en/self-host/deploy/quick-start/docker-compose) puts hardware and software requirements ahead of installation. | Put Linux, local compute, model access and potential cost above the first action. A direct reference link lets experienced readers skip onboarding. |
| [Flowise](https://github.com/FlowiseAI/Flowise) · ~56k, historical | The indexed [homepage](https://flowiseai.com/) puts source and getting started together and surfaces a [sunset notice](https://flowiseai.com/sunset). | Make release state visible beside setup. Keep an explicit path for 0.2 users through cutover. Do not present v1 as stable early. |

### Critical review of the current site

Review of the [v0.2.4 homepage](https://usethermite.com/) and [use cases](https://usethermite.com/use-cases/) after the first concept. These are editorial judgments to test with readers. We have no visitor data showing which path converts.

| What works or gets in the way | v1 decision |
| --- | --- |
| The opening asks for a metric. A reader evaluating a thesis question has to read on to discover Research. The next sections emphasize optimization again. | Put a question, a target and a metric above the first screenshot. Each links to a different brief with a different kind of evidence. |
| The [GPU study](https://usethermite.com/studies/qwen3-8-27b-on-a-p100/) reports a real result. Its hero number depends on the baseline. The detailed study also records a missed 32K prose quality goal. | Retain the study and URL. Show 7.74 → 30.06 tokens/s beside Q3Floor’s 26.30 on the same card. Round to 3.9× against the start and 1.14× against Q3Floor. Show the missed goal and missing final quality run in the same view. No v1 performance claim or used-hardware price. |
| The replay explains discarded attempts, but its color key, repeated headline and full ledger compete with the first-run path. | Start with a readable verdict on the homepage. Put the baseline comparison in a compact figure. Keep the ledger and methodology with the historical study. |
| The menu offers 35 use cases across nine fields. A domain label alone tells readers little about the required data or which checks they need to supply. | Route by task and show seven audience examples. Preserve a path inventory for all 35 prior pages. Carry forward useful material, link a verified replacement or retain a clearly versioned archive. |
| The current install flow and agent instructions belong to the earlier release. A product claim about running locally also leaves model-provider boundaries unclear. | One versioned CPU tutorial. Pair “any hardware” with the [supported hosts](../../../../README.md#install-in-one-command) and [built-in devices](../../../../packages/runner/README.md) beside setup. Explain when a hosted model or rented device can cost money. Avoid claims that all data always stays local. |

### What to call Thermite

[Google’s AI co-scientist](https://research.google/blog/accelerating-scientific-breakthroughs-with-an-ai-co-scientist/) emphasizes generating hypotheses and proposals. [Sakana AI’s AI Scientist](https://github.com/SakanaAI/AI-Scientist) describes open-ended discovery. The name “scientist” therefore comes with expectations about originality and scientific judgment. Thermite’s strongest demonstration is a decision a reader can check, including a failed result.

| Headline to test | Who may recognize it | What to listen for |
| --- | --- | --- |
| **Autonomous research on any hardware.** Recommended | Labs, engineers, local AI users and data teams | Can readers name a question, an optimization or a verification task and describe what they would supply? |
| **Your autonomous scientist.** | Researchers and thesis authors | Do they expect automatic novel discoveries, a finished thesis or proof of a causal claim? Keep it as a test until the scope is clear. |
| **Autoresearch on any hardware.** | Developers already using agent harnesses | Do they assume only code optimization is supported? Keep the technical category in the README and docs. |

Use the same product name, blue mark, illustration, layout and calls to action in all three previews. The headline and supporting sentence change together. Ask a reader to describe one input, what runs unattended, the reason a candidate can lose and the decision still left to them. Record misunderstandings before selecting a lead.

### First impressions of the preview

**Model role-play, 24 December 2026.** These are directional impressions. Only [people seeing the site for the first time](#4-checklist-gate-6) can validate them. Six independent readers each saw one surface from `f93d644f`, in reading order, without the review bar, product background, tools or browsing. We excluded one extra reading that accidentally exposed hidden mobile menu items and repeated it with a fresh reader. The offline concept has no share card to test.

The desktop reader saw the headline, paragraph, calls to action, three modes, the top of the simulated run and its caption. The phone reader saw the shorter first screen followed by “Start with one machine.” Other readers saw the pricing cards, the first examples grid, the CPU brief through the dry run or the phone tutorial through Pause. Check their answers against [the setup guide](../../../v1-quickstart.md), [runner support](../../../../packages/runner/README.md), [the C template](../../../../examples/cpu-systems/matmul-cpu/thermite.yaml) and the [proposed plan split](#plans-and-reasons-to-upgrade). H, M and L are the reader’s high, medium and low confidence.

| Question | Desktop home | Phone home | Assessment |
| --- | --- | --- | --- |
| What is it? | “an open-source tool that lets AI agents run experiments and checks their results” H | “runs AI research and checks the results” H | Both understood the check. |
| What would you give it? | Matrix multiplication code, same answers in less time H | A program and a 20% runtime target M | Plausible tasks. Neither volunteered a literature question. |
| Where does it run? | “on my own hardware” M | “starting with Linux” H | The setup section supplied the missing detail. |
| What do you need? | Thermite and model access L | Linux, Control, CPU runner, model H | Second answer fits the tutorial. |
| Which models? | “I can’t tell” L | Local or hosted, specifics unknown M | Both routes exist. Specifics missing. |
| Phone access? | Control in a browser L | Monitor in browser L | Plausible if Control is reachable. No connection instructions. |
| What does the phrase mean? | Hill climb means repeated improvements for less cost M | “I initially assumed any computer” H | The second reading overstates host support until setup. |
| Who can reject a candidate? | Separate judge, incorrect or slower H | Judge, missed target or broken rule M | Fits the demonstrated modes. |
| What remains yours? | Criteria and budget M | Model, hardware, plan and cost H | Reasonable decisions. |
| What performance did the screenshot establish? | “I can’t tell whether anything got faster” H | Screenshot outside this reading | Correct. The fixture illustrates a decision. |

<details>
<summary>Four task pages and what all six readers asked back</summary>

| Question | Pricing | Examples | CPU brief | Phone tutorial |
| --- | --- | --- | --- | --- |
| What is it? | AI experiment management M | Automated experiments M | Code optimization M | Benchmark AI changes M |
| A task? | Compare machines M | Tune GPU speed H | Faster, accurate products H | Benchmark multiplication H |
| Where? | Own machines H | Own or cloud L | CPU runner, Control unclear M | Linux CPU H |
| What to bring? | Compute, model, paid quote H | Installation and compute L | C project, compiler, runner, checks, CLI H | Control, runner, provider, missing installer H |
| Models? | Unspecified L | Unspecified L | Unspecified L | “I can't tell which models work” H |
| Phone? | Dashboard L | Monitor L | Dashboard L | Monitor L |

All four tasks fit. Their phone guesses depend on reaching Control. The directory gave no install path in the first screen, and the tutorial intentionally omits the release command.

| Task-specific questions | Answer and assessment |
| --- | --- |
| What is a Thermy history? One owner with three machines? Accounts at $800K and $1M? How to buy or install? | “I’m guessing Thermy is a chatbot” L. Community H. Pro then Enterprise M. Get started or contact sales M. Correct choices, unclear paid availability. |
| How do modes differ? What comes with each format? Can you run it now? | Goal targets an outcome, Hill climb improves a metric, Research investigates M. A brief explains setup and YAML adds configuration H. “I’d filter by With YAML” M. Correctly expected more setup. |
| What comes with YAML? No code? Faster but less accurate? Final command? | Walkthrough and configuration H. Bundled JavaScript H. “I’d keep the original because the faster candidate exceeds the error limit” H. Dry run checks configuration H. All match. |
| How to take a page or manual? What starts and pauses work? When are you done? | “look under Open for the whole manual” L. Launch, Pause and potential charges H. Find baseline and confirm Pause H. Correct, with weak discovery of the full export. |

| Surface | Questions back, in the reader’s words |
| --- | --- |
| Desktop | “Can I run it on my laptop, which AI subscriptions work, and what would one experiment cost?” |
| Phone | “Does it work with my model, can I control it from my phone, and what does Community include?” |
| Pricing | “What’s an example experiment? Can I use my existing model subscription? How much does Pro cost?” |
| Examples | “How do I install it, will it run on my laptop, and what does a run cost?” |
| CPU | “Does it write the code for me, can I run everything on my laptop, and what does it cost?” |
| Tutorial | “How do I install it, which models can I use, and how do I limit spending?” |

</details>

### Six audience perspectives

Six more independent model readers saw the same paragraph beginning “Give AI agents a question” under “Thermite — ___”. They described each label, what they would supply and receive, and whether the label implied an independent scientific conclusion. They ranked the three headlines in isolation. The table records presentation order for both lists. **R** means research, **S** scientist and **H** harness. Each order ran twice. All reported high confidence. These choices indicate wording preferences only.

| Role and tools | Order | Clearest label | Clearest headline | Would try | Question back, condensed |
| --- | --- | --- | --- | --- | --- |
| Enterprise platform lead, 41 · Spark, Kubernetes, Grafana | RSH | R | R | H | Can we enforce namespace quotas? |
| AI lab scientist, 32 · PyTorch, W&B, Slurm | SHR | H | H | H | Can I keep my evaluation scripts and tracking? |
| Independent lab founder, 27 · RunPod, Hugging Face, GitHub Actions | HRS | H | H | R | How do you prevent gaming my evaluation? |
| Local AI user, 36 · Ollama, llama.cpp, LM Studio | RSH | R | R | H | Can I use my existing endpoint on one GPU? |
| Data scientist, 30 · Jupyter, pandas, scikit-learn, SQL | SHR | R | R | H | Can I protect my validation code and held-out data? |
| Engineer, 34 · VS Code, Claude Code, Rust, Criterion | HRS | H | R | H | Can passing my tests be mandatory? |

| Headline | Clearest | Would try | Reader’s words |
| --- | ---: | ---: | --- |
| Autonomous research on any hardware. (current) | 4 | 1 | “I understand the general purpose without needing to know what ‘autoresearch’ means in developer circles.” |
| Autoresearch on any hardware. | 2 | 5 | “I could point at a slow Rust crate this afternoon.” |
| Your autonomous scientist. | 0 | 0 | “A personal AI researcher that handles the whole scientific process for me.” |

| Label | Input and expected result | Establishes a conclusion on its own? | Verdict |
| --- | --- | --- | --- |
| Autonomous research software | Question and resources → “a report with evidence, experiment results and open questions” | 6 unsure | Clearest for enterprise, local AI and data science |
| Autoresearch harness | Repo and benchmark → “Tested patches, scores, experiment history” | 6 no | Clearest for both labs and engineering |
| Autonomous scientist | Problem and data → “A defensible answer with supporting experiments and caveats” | 6 yes | All six found this most misleading. The AI lab reader expected “recognizing confounders”. |

## 2. Key takeaways

1. **Show a decision.** The verdict matters more than a headline percentage. Give the candidate, comparison, correctness check and outcome a readable home. A future example should include a faster candidate that failed a check.
2. **Make the first run the spine of the docs.** The first result is a baseline a reader can inspect. A research win is never a prerequisite for finishing the tutorial.
3. **Let the product supply the detail.** Use a quiet frame, a theme-matched image and a caption that still works with the image hidden. Leave the dense data and status colors inside the app.
4. **Keep the broad lead.** Pair “Autonomous research” with a concrete example of an autoresearch harness for readers who already have a benchmark. Leave scientific interpretation to the researcher.
5. **Explain the first machine early.** Show the Linux starting point beside Get started. Name local and hosted options and say what can cost money before launch.

## 3. Contract, UX and implementation

### Action surface and boundaries (Gate 3)

| Surface | Contract |
| --- | --- |
| Public pages | Static HTML and local assets. Zero new `ActionDef` entries or `PolicyGrant` capabilities. No HTTP mutations, MCP tools, CLI commands or browser connections to Control. Idempotency does not apply. |
| Public reference | Read the [generated reference](../../../reference/api-mcp-cli.md) from the release revision. The review freezes the 89 core actions in that source. At build time derive pages and the search index from the release catalog. Include the special routes and ergonomic workflows in their own sections. Never maintain a second command catalog. |
| Installed Control | Its own `/docs` remains the home for live calls, permissions and enabled plugin discovery. No embedded authenticated sessions, public tokens, private origin guessing or write controls. Existing worker and advisor denials and [judge ownership](../../../../packages/control/src/engine/scheduler.ts) stay intact. |

### Information architecture (Gate 4)

| Destination | Reader intent and content order | Next action |
| --- | --- | --- |
| [`/`](http://127.0.0.1:5175/phase/v1-website/#home) | Lead and three task links, CPU verdict, optional YAML, audience selector, measured study, then a one-machine setup diagram. | Start the tutorial, explore an example or compare plans. |
| `/examples/` and `/examples/<id>/` | Filter briefs by mode and YAML availability. Search by audience, task or setup detail. | Copy the brief as Markdown or jump to the YAML where available. |
| `/studies/qwen3-8-27b-on-a-p100/` | Review the earlier run with both comparators, a failed check and limitations. | Read the preserved study or design a new experiment. |
| `/pricing/` | Compare the three plans and filter the feature table to just the additions at either paid tier. | Get started with Community or contact sales for a paid plan. |
| `/plugins/` and `/plugins/<name>/` | Filter by category or bundled status. Check version and preview the UI where available. | Check installation state in Control. |
| [`/changelog/`](http://127.0.0.1:5175/phase/v1-website/#changelog) | Separate the unreleased preview from dated releases and upgrade notes. | Follow the appropriate release link. |
| `/docs/` | Choose Tutorials, How-to guides, Reference or Explanation. | Start a task, search, or switch to API. |
| `/docs/{tutorials,how-to,reference,explanation}/<slug>/` | Follow a tutorial, solve a task, check a field or understand a verdict. Show release, page actions, headings and related task. | Jump to a section, copy or continue. |
| `/api/` and `/api/<group>/<action>/` | Filter the generated list by permission, action or route. Inspect REST, MCP, CLI and inputs together. | Copy a signature. Use the installed Portal for live calls. |
| `/docs/reference/ai/` | Compare the five exports and the Markdown URL convention. | Read or download text. |
| [404](http://127.0.0.1:5175/phase/v1-website/#404) | A stale link needs a way back to the right release. | Search, open Docs or visit Changelog. |

Use one release per build. These paths are relative to the release base. Pin older releases under a version prefix at cutover and keep links inside their version. A GitHub shortcut and project footer lead to the source, releases and contribution guide. Omit a blog, hosted signup and payment forms from this review.

### Audience and experiment plan

Every example has a brief. The [examples page](http://127.0.0.1:5175/phase/v1-website/#examples) includes **16 briefs**, seven with a matching [registry template](../../../../examples/registry.json). The **Brief only** filter shows the other nine. The **With YAML** filter shows the seven that include a configuration file.

Start each brief with the question and what the reader must supply. Give concrete setup steps, explain the decision and show how to interpret a plausible outcome. End with the records worth keeping. Label worked examples as illustrations. Reserve measured results for studies that identify the source, baseline, hardware, failed checks and limits.

**Copy brief** includes the whole brief and any associated YAML as Markdown. **View YAML** jumps to the separately copyable manifest and its repository source. Keep example Markdown separate from the Docs and API text collections. During the release build, require a brief for every registry ID and check each manifest against the tagged source.

| Brief with YAML | What the reader prepares | What the example teaches |
| --- | --- | --- |
| [Matrix Multiply (CPU)](http://127.0.0.1:5175/phase/v1-website/#examples/matmul-cpu) | C source, verification mode and a benchmark | A faster candidate can still exceed the absolute error limit. |
| [Rust JSON parser](http://127.0.0.1:5175/phase/v1-website/#examples/rust-json-parser) | Cargo project, benchmark binary and mixed JSON corpus | A parser that accepts malformed input should fail the release tests. |
| [FP8 CUDA GEMM](http://127.0.0.1:5175/phase/v1-website/#examples/cuda-fp8-gemm) | CUDA runner, configured CMake build and test programs | The same kernel must satisfy the accuracy and throughput targets. |
| [Triton FlashAttention](http://127.0.0.1:5175/phase/v1-website/#examples/triton-flash-attn) | Reference implementation, pytest cases and GPU timing script | Check gradients at a partial block before accepting lower latency. |
| [LLVM loop vectorizer](http://127.0.0.1:5175/phase/v1-website/#examples/llvm-pass-goal) | Compiler checkout, baseline binary and benchmark fixtures | An aggregate gain cannot override a failed regression test. |
| [KV cache survey](http://127.0.0.1:5175/phase/v1-website/#examples/kv-cache-survey) | Long-context evaluations with comparable configurations | Perplexity and recall require distinct evidence. |
| [Retrieval reranking](http://127.0.0.1:5175/phase/v1-website/#examples/rag-eval-synthesis) | Matched retrieval baselines and latency measurements | Assess ranking quality and end-to-end latency independently. |

The homepage links to seven briefs by audience.

| Audience | Lead project | What an evaluator should see |
| --- | --- | --- |
| Enterprises | [Spark efficiency](http://127.0.0.1:5175/phase/v1-website/#examples/spark) · Hill climb | Can a new shuffle configuration lower compute cost with the same output and deadline? Show valid GB per dollar. |
| AI labs | [Training ablation](http://127.0.0.1:5175/phase/v1-website/#examples/ablation) · Goal | Define a minimum effect, hold out the test data and report uncertainty on paired runs. Return inconclusive when warranted. |
| Neo labs | [Independent reproduction](http://127.0.0.1:5175/phase/v1-website/#examples/replicate) · Goal | Match a published result within a GPU budget. Save the environment and differences another small lab can check. |
| Local AI | [Inference tuning](http://127.0.0.1:5175/phase/v1-website/#examples/local) · Hill climb | Report decode speed alongside memory, first-token latency and output quality on one device. |
| Data scientists | [Investigate data leakage](http://127.0.0.1:5175/phase/v1-website/#examples/leakage) · Research | Gather version-specific evidence for overlap. Identify a separate test to settle open questions. |
| Engineers | [Formal proof](http://127.0.0.1:5175/phase/v1-website/#examples/proof) · Goal | Propose a proof of one sorting property. Require a supplied independent checker, a fixed statement and approved assumptions. |
| Graduate researchers | [Thesis literature review](http://127.0.0.1:5175/phase/v1-website/#examples/thesis) · Research | Map supporting and conflicting studies to exact sources. The author evaluates the conclusions. |

Two more briefs cover [a failed replication](http://127.0.0.1:5175/phase/v1-website/#examples/failure) and [query tail latency](http://127.0.0.1:5175/phase/v1-website/#examples/query). A source check establishes what a source says. An empirical test supports or challenges a hypothesis under declared conditions. Reserve “proof” for a precise statement accepted by a trusted verifier. These are writing proposals. They add no integrations or campaigns.

**Worked example for Spark** — With a fixed workload, throughput in GB/hour divided by compute dollars/hour equals valid input GB per dollar. Count the original input once. Charge the entire job including driver, executors, startup and retries. The slider uses an illustrative blended cluster rate. Real billing needs the sum over each billed resource and interval.

| Synthetic run | Minutes | Cost/hour | Total | Valid GB/$ | How to read it |
| --- | ---: | ---: | ---: | ---: | --- |
| 600 GB baseline | 20 | $36 | $12 | 50.0 | Reference |
| More workers | 15 | $54 | $13.50 | 44.4 | Faster, 11.1% less work per dollar |
| Tuned shuffle | 16 | $36 | $9.60 | 62.5 | 25% more work per dollar, repeat to check |
| Missing rows | 12 | $36 | $7.20 | Invalid | Reject even if the apparent cost is lower |

A real campaign would fix the dataset, job logic, cluster class and tariff. Let the agent change only approved [Spark SQL tuning settings](https://spark.apache.org/docs/latest/sql-performance-tuning.html). Independently compare full output and enforce a 25-minute deadline for this example. Use repeated interleaved comparisons before promotion. The user supplies the replay, cost collector and output verifier. The calculator runs locally with no cluster connection.

### Plans and reasons to upgrade

Use the [public catalog](../../../../plugins/commercial.json), [plugin summaries](../../../../plugins/README.md#pro--enterprise-plugins-commercial-catalog), [export limits](../../../../packages/core/src/telemetry/export.ts) and [catalog tests](../../../../packages/control/tests/commercial-plugins-catalog.test.ts) as the starting point. Commercial entries are placeholders in the public catalog with `installable: false`. The page proposes cumulative packaging. Check availability and included features again before publication.

| Plan | Why choose it | Boundary to show |
| --- | --- | --- |
| Community · free | One owner running research, goals or hill climbs. Adding machines alone needs no paid plan. | Apache 2.0, local runners, built-in dashboards, REST/MCP/CLI, 1,000-row Explorer export. The user supplies compute and model access. |
| Pro · contact sales | Teams with **under $1M in annual revenue** need separate accounts, shared dashboards or training exports. | `auth-users`, `dashboards-pro`, `distill-sft`. Compare 50,000-row exports, model payloads and SFT/DPO data with the Community limits. |
| Enterprise · contact sales | Identity, audit and infrastructure teams need centralized controls. | Proposed Pro features plus `auth-sso`, `audit-siem` and `compute-k8s`. Show directory sync, SIEM delivery, spend controls and runner autoscaling. |

**Pricing actions** — Show the [Pro revenue limit](../../../../packages/control/src/telemetry/export.ts) on the card itself. It applies only to Pro. Keep **Get started** on Community. Both paid plans use [Contact sales](mailto:sales@usethermite.com). A single **Explore plans below** link beneath the cards jumps to the full comparison.

### Shared docs system

Use the [fxbot configuration](https://github.com/iammrduncan/fxbot/blob/e9fc231590bb2451b4cd651c6ff60b2c38b11527/packages/website/astro.config.mjs) and [components](https://github.com/iammrduncan/fxbot/tree/e9fc231590bb2451b4cd651c6ff60b2c38b11527/packages/website/src/components) as the implementation reference. The proposed second topic is **API** because Thermite generates a cross-interface action catalog. fxbot calls its second topic **SDK**.

| fxbot baseline examined | Thermite behavior to retain |
| --- | --- |
| Astro 7.4.0 and Starlight 0.42.6 | Build static pages on Node 22.22+ in the site job. Keep website dependencies out of Control and the runner. Use Astro pages for the homepage and directories. Generate Starlight entries for selected docs and API pages. |
| `starlight-sidebar-topics` 0.9.0 | Docs and API share the header, topic switcher, grouped sidebar and H2/H3 contents. On phones use collapsible navigation. Preserve **Copy all docs** inside **Open** when space runs out. |
| [Starlight site search](https://starlight.astro.build/guides/site-search/) with Pagefind 1.6 | Index page bodies at build time. Mark the public Astro pages for inclusion too. Open from the header or Ctrl/⌘ K, show snippet matches and support keyboard selection, Escape and an empty state. Exclude navigation, duplicate file views and other versions. |
| `starlight-page-actions` 0.7.1 | **Copy Markdown** copies the complete current page. **Open** offers ChatGPT, Claude and **View in Markdown**. Send only a published URL after the reader selects a destination. Code blocks have their own copy control. |
| `starlight-llms-txt` 0.12.0 and fxbot’s **Copy all docs** | Generate the files below from the same selected pages. Copy the full text, show **Copied** for three seconds and fall back to an ordinary file link on failure or without JavaScript. |
| `starlight-links-validator` 0.27.0 | Fail the build on broken internal docs links. Check non-Starlight pages, links across sections, release files and redirects separately. |

| Output relative to this release | Contents |
| --- | --- |
| `/docs/tutorials/first-run.md`, `/api/runs/list.md` and siblings | One Markdown file per docs or API URL. Replace its trailing slash with `.md`. |
| `/llms.txt` | Index with links to the four collections. Link the separate `/agent-setup.txt` after its sample instructions are verified. |
| `/llms-small.txt` | Abridged docs from the plugin. |
| `/llms-full.txt` | Complete public Docs and API text for **Copy all docs**. |
| `/_llms-txt/docs.txt` and `/_llms-txt/api.txt` | Separate guide and action collections for smaller tasks. |

Select reader pages explicitly. Keep plans, drafts, site navigation, private configuration and review fixtures out of the production search index and every export. Use canonical public links for the selected release. The existing `agent-setup.txt` serves a different purpose and retains its own URL.

**Prototype boundary** — The single offline file uses fragments and a local text filter across draft bodies, examples, plugin entries and action inputs. It generates copyable text and downloads in the browser. Its abridged view uses page summaries and its links are relative. **Open in ChatGPT** and **Open in Claude** show a local prompt preview. No review URL leaves the browser. Screenshots contain simulated data. The five real text routes, per-page Markdown and Pagefind belong to the build after approval.

### Writing queue and sources

The prototype has a draft layout for each row. Write the first complete path only after the structure is approved. Treat every example as a testable instruction or a clearly marked simulation.

| Priority and page | What the reader should leave with | Source and remaining work |
| --- | --- | --- |
| Launch · Tutorials / First CPU benchmark | A local baseline, a place to inspect a candidate and a way to pause. | [Quickstart §1](../../../v1-quickstart.md), [installer](../../../../setup.sh), Onboarding and bundled sample. Verify Linux prerequisites, local runner readiness and provider charges. Capture fresh output. Include recovery if no CPU is available. |
| Launch · How-to guides / Use your own repository | A validated campaign with editable paths, checks and an objective. | Quickstart §3 and [campaign parser](../../../../packages/core/src/campaign/yaml.ts). Test a minimal manifest, dry run and a failed check with its fix. |
| Launch · Explanation / How judging works | Understand why a faster candidate could lose and why an infrastructure error has no verdict. | Judge and [run summary](../../../../packages/ui/src/app/RunSummaryViews.tsx). Define campaign, run, attempt, baseline and champion in one worked example. |
| Launch · Reference / REST, MCP & CLI | Find the action, capability, inputs and equivalent commands. | Derive the pages from the release catalog. Verify search for an action name, a route and a field in the body. |
| Launch · How-to guides / Add a runner and Back up or restore | Two separate tasks with explicit success and recovery checks. | Quickstart §§2 and 4, [runner guide](../../../../packages/runner/README.md) and [lifecycle script](../../../../deploy/thermite). Test commands for the release. |
| Launch · Explanation and reference | Choose a campaign mode, look up manifest keys and find compatible extensions. | Split mode explanations from the schema reference and [plugin index](../../../../plugins/README.md). Distinguish available plugins from what is installed. |
| Launch · Examples | Prepare the work from a brief and identify any additional files needed to use its YAML. | Verify each setup against the release. Publish results only with reproduction steps and evidence. |
| Launch · Pricing | Know when to stay on Community and what a paid tier adds. | Verify the catalog and commercial terms against the release. |
| Launch · Historical study | Compare two baselines and locate the missed check. | Preserve original figures and attribution. Review the redirect and archive with the release owner. |
| Launch · Plugins | Tell what ships with Thermite and what can be added. | Use the [plugin registry](../../../../plugins/registry.json) at the release revision. Show bundled and installable entries only. Confirm version compatibility and prerequisites. |
| Launch · Changelog | Identify the release and its upgrade instructions. | Condense [release notes](../../../../CHANGELOG.md) with a link to each release. Keep the v1 slot marked unreleased until cutover. |

### Visual direction

Use [Cobalt](../../../../plugins/theme-cobalt/theme.css) as the reference for this website and its app captures. The [base preset](../../../../packages/design-system/src/theme/presets/thermite.css) still contains warm fallback accents. This proposal leaves the installed theme alone. The public palette uses the cool direction throughout.

| Role | Light | Dark |
| --- | --- | --- |
| Page / inset surface | `#ffffff` / `#f7f9fc` | `#070a0f` / `#10161e` |
| Heading / body | `#0b1220` / `#4b5a72` | `#f4f7fb` / `#9aaac2` |
| Primary action / label | `#0c5db9` / `#ffffff` | `#38b2f6` / `#08101c` |
| Link and illustration / hairline | `#0c5db9` / `#dce4ef` | `#5cb8ff` / `#243044` |

- **Identity.** Keep the [blue flame mark](../../../../packages/ui/public/favicon.svg) beside the name. The one original illustration sketches the peaks in a hill climb. It is decorative, static and separate from the measured chart. Compare with a screenshot-first layout if it delays recognition of the product.
- **Type and space.** Use the app’s Geist face so labels match across screenshots and prose. Reserve monospace for literal inputs. Use a 1,146 px marketing canvas and fxbot’s 46 rem reading column with 36 px page titles and 24 px section headings. The lead scales from about 45 px on a phone to 78 px on desktop. Keep 16–20 px reading text, 1 px rules and 4/6/8 px corners. Use color sparingly outside the screenshot.
- **Screens and embeds.** Capture the same scenario in light and dark. Preserve status colors. Use the desktop overview at its natural aspect ratio, a separate phone summary and a close crop for the verdict. Give each a text equivalent and reserve its space. Match system appearance first, then honor the viewer’s toggle. For a future interactive embed, require a user gesture, fixed bounds, public fixtures only, keyboard access and a static fallback. Defer live demos.
- **Empty and failed states.** Omit unready navigation. If the image fails, retain the caption and written verdict. On a stale docs URL, name the release and link to its index. For an empty search, show “No matches. Try an action name or browse the reference.” A missing generated reference should fail the publication build.

### Review evidence

[Standalone HTML](../mockups/v1-website.html) uses the external-surface exception in [the process](../process.md). It embeds Geist with its licence, the app mark and screenshots. No app patch or external CDN. To reproduce the source view at `9d965dfd`, run `npm --workspace=@thermite/ui run mockup`, open `/?embed=1&scenario=active-lab&theme=light#/runs/run_hc_matmul?tab=summary` on that local server, apply the repository’s Cobalt stylesheet and repeat in dark. The desktop crop excludes the sidebar and shows **Diff #2**. The phone overview uses a 390 px Summary capture.

| Check | Observed result |
| --- | --- |
| Chromium · page map and every review route | Checked 267 destinations, including raw Markdown and text previews, per configuration. The server passed at 1440 and 390 px in both themes. The standalone file also passed offline at 320 px light and 768 px dark. No page overflow, console errors or failed requests. |
| Example briefs | Checked the 16 brief pages, Markdown copies and seven YAML jumps in both themes at 1440 and 390 px. The YAML copies match the source files and pass the campaign parser. No campaign ran. |
| Interactions · 1440 and 390 px in both themes | Keyboard search and Escape, article navigation, copy page, copy all, blocked clipboard fallback, download contents for all five files, filters, theme changes, Back and reload passed. |
| Pricing, branding and experiments | Switched all three headlines, seven audience examples, two study comparisons and three pricing filters. Verified brief and template counts, budget arithmetic, invalid results, timeouts and search on desktop and phone. |
| Isolated fxbot stack test | Built three temporary pages with the versions above. The link validator passed. Chromium found a body-only term through Pagefind and copied Markdown using the plugin. Verified the three Markdown files, the five text files and separation of Docs and API. No dependencies added to this repository. |
| App capture | The separate fixture server logged a missing dashboards plugin module. The run summary and diff rendered. |
| Outside this review | Live campaign, installation, external link crawl, field performance and user testing. |

### Build scope after sign-off

| Proposed responsibility | Budget |
| --- | ---: |
| Astro layout, landing page, responsive navigation and Cobalt theme | 400 lines |
| Starlight configuration, page selection, generated action adapter and copy behavior | 400 lines |
| Responsive screenshots, captions and example controls | 160 lines |
| Route, export, search and browser checks | 240 lines |

Keep assets local. If scope needs trimming, use a captioned still and preserve the docs experience. Review the first working path before expanding to the other approved layouts. Deployment and hosted services are outside this phase.

### Release handoff

1. **Before cutover** keep v1 previews separate and clearly labelled. The mockup is offline and marked `noindex`. Preserve the published 0.2 installation path. At sign-off select the approved tag for all text, reference, examples and captures.
2. **Before replacing any routes** obtain a path-only inventory from the release process. Map existing documentation links to equivalent content or a version-specific archive. Check direct loads, anchors, redirects, canonical URLs, sitemap and a genuine 404. Avoid redirecting every legacy link to the homepage.
3. **Preserve machine consumers** per the [cutover runbook](../cutover-runbook.md). Test `/setup.sh`, `/join.sh`, `/agent-setup.txt`, `/examples/registry.json`, `/plugins/registry.json` and `/releases.json` as files. Check scripts against release sources and registry schema version 1, content type, CORS and caching. Fetch every example’s `yamlUrl` and verify its checksum as [Control](../../../../packages/control/src/registries.ts) does. An HTML fallback with a successful status must fail this check.
4. **At owner-approved release** point stable docs at the verified version, preserve old version links and test the same contract on the published origin. Keep the previous static artifact and routing map available for rollback. Site approval alone does not authorize a tag, domain change or deployment.

## 4. Checklist (Gate 6)

**First impressions · pass criteria for the next preview**

- [ ] Repeat the four affected readings with fresh readers and the same questions. Count only medium or high confidence. Both homepage readers should name Linux, a CPU and a choice of local or hosted models, and distinguish agents from the judge. The desktop reader should recognize a simulation. The phone reader should qualify “any hardware” on the first screen.
- [ ] The pricing reader should pick Community for three machines, Pro for team accounts at $800K and Enterprise for those accounts at $1M. They should understand what each person gets separately and where to confirm paid availability.
- [ ] The phone tutorial reader should recognize a local and a hosted option, the cost risk, the baseline and Pause. With menus closed they should find how to copy one page and the full manual. Record misses in [What the build changed](#what-the-build-changed).

**M1. Agree on the skeleton**
- [ ] Settle the decisions below. Reconcile the public intake and proposed requirement ID in the ledger.
- [ ] Review the production shell with one example and one docs page before expanding the writing queue.
- [ ] Build one tutorial and one generated action with fxbot’s plugins. Verify a body-only term in built Pagefind, both topic sets, five plain text responses, a Markdown sibling and clipboard fallback. Reject HTML fallbacks or unpublished content in any file.
- [ ] Audit legacy study, use-case and setup links. Check the pricing table against the public catalog. Replace pending terms only after owner confirmation.
- [ ] Validate release-specific source paths, links, generated reference and installer/registry contracts.

**M2. Complete the approved content**
- [ ] Verify the first tutorial against the release on an approved clean Linux environment. Reconcile the sample, agent instructions and any references to duration. Replace every planned slot or leave its destination unpublished.
- [ ] Check light and dark at 1440 and 390 px, keyboard focus, contrast, reduced motion, zoom, long code, image failure, unknown URLs and zero page overflow, console errors or failed asset requests.
- [ ] Run site build and link checks, `npm run check -- --all`, `node scripts/checks/public.mjs --untracked` and release checks. Keep Portal, Thermy, generated reference, credits and ledger current in the same change.
- [ ] After human verification, archive this phase and its HTML together and update links.

**Human checks**
- [ ] Only a person can sign off on comprehension. Send the preview without the review bar to three people new to Thermite, including a researcher and an engineer. Ask “What would you give it? What runs where? Who decides whether a change wins? What would you still check?” Have them try the phone tutorial and choose a plan without prompting.
- [ ] A first-time reader can explain who measures the change and why this candidate passed without assuming the example is a promised result.
- [ ] A phone user can read the verdict, find prerequisites and see how to pause before opting into a live run.
- [ ] A reader can find a phrase from a paragraph, copy just that page, then find the full and topic-specific exports on a phone.
- [ ] A reviewer can explain why the faster Spark job loses, why missing output invalidates it and why one faster run would need repeating.
- [ ] A team can identify a concrete upgrade reason without assuming Community caps hardware or that a paid plugin is available to install.
- [ ] An operator can find the right release, look up `runs.list` and tell where a live call would run.

## 5. Open questions and owner sign-off (Gate 5)

1. **Which lead should ship?** Recommend “Autonomous research on any hardware.” Compare the Scientist and Harness versions with a researcher and an engineering team first.
2. **Which briefs should become measured studies?** Start by validating the Spark economics example, a controlled training ablation and a thesis evidence review. Keep the historical GPU study clearly separate.
3. **What can the pricing page promise?** Confirm the proposed feature split and release availability. Clarify how the Pro revenue limit applies to labs and noncommercial institutions.
4. **Where should Get started land?** Recommend the versioned CPU tutorial. Defer the agent-led path until it reproduces the same sample.
5. **Which links belong in the header?** Recommend Docs, API, Examples, Plugins, Pricing and Changelog. Keep the study accessible from Home and the footer.

- [ ] **Owner approved to build** — pending direct review. Record reviewer, date, decisions and any changes here before implementation.

## What the build changed

No production build yet. This review adds a phase brief, prior-art credits and an offline concept. Implementation differences, actual line count and outstanding tests belong here at Gate 6.

### Preview retest before the navigation revision

Four fresh model readers repeated the questions on changed surfaces against the [criteria set in advance](#4-checklist-gate-6). This is directional role-play. The human check remains open.

| Surface and change | Answer | Result |
| --- | --- | --- |
| Desktop · Linux, CPU and model line beside Get started | Linux and CPU M, local or hosted H, independent judge H. “The simulated example shows how performance is checked, but establishes no actual speedup.” H | Pass. Specific models and cost remain questions. |
| Phone · same line plus setup | Linux and CPU H, judge M. “Local and hosted models work, but I don’t know which ones.” L. “At first I assumed any computer would work” H. | **Miss.** The reader asked about Windows. Try separating the Linux host requirement from runner choices with people. |
| Pricing · per-user chat history and feature availability | “Each team member gets their own saved chat conversations.” M. Community H, Pro then Enterprise M, check availability with sales H. | Pass against proposed terms. |
| Phone tutorial · named provider examples and visible full copy at 390 px | Ollama and Anthropic H, charges and Pause H, baseline H. “I’d tap Copy Markdown for this tutorial and Copy all docs for the manual” H. | Pass. Keep the full copy inside Open on screens below 375 px. |

All four still had low confidence about access from a phone. Verify how to reach Control before adding remote access instructions. The browser check also found a duplicate Pricing link in the footer. Removed it and verified one link at 320, 375, 390, 768 and 1440 px.
