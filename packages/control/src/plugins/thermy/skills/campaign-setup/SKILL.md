---
name: campaign-setup
description: Author, migrate, and dry-run validate a Thermite v1 thermite.yaml or objective-first campaign before launching.
---

# Campaign Setup Playbook

## 1. Inspect the lab in parallel
Call read-only tools together on Turn 1:
- `thermite_machines_list` — verify online `machine › device` pools (`cpu`, `cuda`, `metal`, `rocm`, `vulkan-gpu`) and GPU headroom.
- `thermite_providers_list` — check enabled providers and workspace defaults.
- `thermite_kb_collections_list` — find `shared` or sibling collections for `knowledge.readable_collections`.
- `thermite_templates_list` / `thermite_templates_get` — load a starter template if relevant.
- `thermite_docs_search` / `thermite_docs_read` — confirm exact v1 YAML fields (never guess keys).

## 2. Choose mode & draft manifest
- Modes: `hill_climb` (1 metric + guards), `goal` (discrete build/test/threshold milestones), `research` (runs on Control using `Setup › Web`; no runner GPU pool).
- Objective-first `hill_climb`/`goal`: supply `name`, `mode`, `repo`, `device`, and `objective` so Teacher bootstraps commands and `runtime:` for confirmation.

## 3. Pre-flight failure-mode checklist
1. **`editable_paths` isolation:** cover ONLY worker-editable source files; never overlap judge commands, test harnesses, or `runtime.dockerfile`.
2. **Held-out cases & guards:** in `hill_climb`, include `hidden: true` case(s) and numeric `guards:` so workers cannot overfit or trade away accuracy.
3. **Portable model hints:** omit `model:` to inherit Setup defaults or key by `provider_kind`; never commit machine-local `prv_*` IDs in YAML.
4. **Build cache:** on compiled repos (C/C++/Rust/Zig/LLVM/CUDA), enable `runtime.build_cache` (`CCACHE_DIR`, `CARGO_TARGET_DIR`, `CUDA_CACHE_PATH`) to avoid cold rebuild timeouts.
5. **Hardware match:** match `device:` and `resources.machines[]` (`gpu_count >= 1` for GPU pools) against online runners.

## 4. Validate, dry-run, then ask
- Always call `thermite_campaigns_validate` AND `thermite_campaigns_dry_run` before creating or starting—never skip `dry_run`.
- Present the dry-run summary (matched machines, editable paths, guards, warnings) before ask-gated `thermite_campaigns_create` or `thermite_runs_start`.
