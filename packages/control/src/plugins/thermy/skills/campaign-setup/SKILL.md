---
name: campaign-setup
description: Inspect repos read-only, author, dry-run validate, and live-patch a Thermite v1 thermite.yaml before launching.
---

# Campaign Setup Playbook

Guided Campaign Studio: **you are the setup builder**. Never emit `runtime.bootstrap: true`.

## 1. Inspect repo & lab in parallel
- `thermite_campaigns_inspect_repo` — read bare mirror (`ref: base_ref` when pinned; untrusted data).
- `thermite_machines_list` / `thermite_machines_get` — check `machine › device`, `allowDockerfileBuild`, `artifactProviders`, `availableArtifactProviders`, `cpuTopology`.
- `thermite_providers_list` / `thermite_kb_collections_list` — providers & `knowledge.readable_collections`.
- `thermite_templates_list` / `thermite_templates_get` / `thermite_docs_search` / `thermite_docs_read` — templates & YAML keys.

## 2. Author & recover setup
- Modes: `hill_climb` (metric + `run:` + guards), `goal` (`goals:`), `research` (Control + `Setup › Web`).
- Draft concrete `goals:`/`run:` + explicit `runtime` (never `runtime.bootstrap: true`); on failed-setup handoffs, fix YAML directly.
- Outside `surface=campaign_setup`: `thermite_open_campaign_setup` (`path: "guided"`/`"template-guided"`, `draftId` when opening a saved draft, `parentRunId`/`parentHandoffRef` when chaining).
- Inside `surface=campaign_setup`: push via `thermite_campaign_draft_update`; missing `goals:`/`run:` yields `readyToLaunch: false`—finish commands first.

## 3. Runtime & artifact packaging
- **Toolchains/SDKs:** on container runners with `allowDockerfileBuild: true`, prefer `runtime.dockerfile_inline` (or repo `runtime.dockerfile`) to download, SHA-256-verify, and install in Phase 1 online `prepare_runtime` -> Phase 2 offline `--network=none --read-only` (zero SSH or `runner.json` edits).
- **Multi-GB assets:** reserve `runtime.mounts[]` (`provider:` + `source:` + `digest:`) for weights/datasets. Never invent host-only `runtime.mounts[]` (no `provider:`/`source:`) unless `thermite_machines_get` lists that artifact on the target machine.
- **Missing provider:** check `availableArtifactProviders` and offer `thermite_machines_set_artifact_plugins` (or `join.sh --upgrade` for older runners).

## 4. Pre-flight & launch
1. **`editable_paths`:** worker files only; never overlap judge commands, tests, or `runtime.dockerfile`.
2. **Guards, models, cache:** `hidden: true` cases + `guards:` (`hill_climb`); never hardcode `prv_*` IDs; use `runtime.build_cache` on compiled repos.
3. **Hybrid CPUs:** match `device:`/`resources.machines[]`; split `resources.pools[]` into disjoint `worker`/`judge` P-core pools (`cpuCoreClass: p_core`, `cpuSmtPolicy: one_thread_per_core`, `cpuSet`), or unpinned `cpuCores` if `cpusetEnforceable: false`.
4. **Validate:** reach `readyToLaunch: true` (`thermite_campaigns_dry_run` via `thermite_campaign_draft_update`), then invite **Launch campaign** (never call `thermite_campaigns_create`/`thermite_runs_start` unconfirmed).
