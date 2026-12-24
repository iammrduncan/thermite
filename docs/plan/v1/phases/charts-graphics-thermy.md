# Inline Charts, Graphs & Shareable Graphics in Thermy (`charts-graphics-thermy`)

**Track:** `Feature / Plugin` *(Idea Stub — not yet planned; Gates 1–4 TBD)*  
**Status:** `Draft (Idea Only — Pre-Gate 1)`  
**Intake (Gate 1):** Issue `#TBD` · Requirements `REQ-TBD` ([`requirements.md`](../requirements.md)) · Wave / Goal `v1.x / TBD`  
**UX Mockup (Gate 4):** `TBD` *(`docs/plan/v1/mockups/charts-graphics-thermy/` via `npm run ui:mockup` when planned)* · **LOC bound:** `TBD`

> **Idea-only stub:** This document captures the initial concept only. Full Gates 1–4 planning (prior art, Core vs. Plugin placement, `core/api` & `thermy` tool contract, UX/IA + commit-pinned real-app Magnesium mockup, and Gate 5 `/grill-me` sign-off) will be written before any implementation starts.

## Concept

Allow **Thermy** to generate **charts, graphs, and visual graphics directly via code** and render them **inline inside Thermy chat threads** (Home, main Thermy workbench, `shell.corner` hover overlay, and Inbox/setup threads) — both to clearly illustrate campaign outcomes, metric progressions, and comparisons, and to give operators **one-click shareable images** (`PNG` / `SVG`) they can copy, download, or attach to reports and Knowledge items.

**Example use cases:**
1. **Campaign outcome & progress visuals:** Ask Thermy *"plot the latency vs. accuracy Pareto frontier across attempts for this run"* or *"chart our top 5 champions side by side"* and get a clean, Magnesium-styled chart rendered inline directly in the reply.
2. **Shareable summaries & graphics:** Ask Thermy *"make a clean shareable benchmark comparison graphic from tonight's runs"* and export/copy a crisp high-DPI `PNG` or `SVG` card ready for teammates, PRs, or posts.
3. **Code-first, reproducible generation:** Every chart or graphic is produced deterministically from structured code/specs backed by real Thermite run, attempt, and telemetry data — no external image-generation API required, inspectable, and repeatable.

**What prompted this:**
> Owner ask (`2026-12-24`): *"add a stub phase item to v1 branch `charts-graphics-thermy` that basically allows thermy to generate charts and graphs and graphics inline on its chat threads to show outcomes or give folks sharable images etc. All done via code etc... Just phase stub and push to v1 branch"*

---

## Things to Plan Out (Gates 1–4 — TBD)

- **Core vs. Plugin placement (Gate 3):**
  - Default placement inside the bundled `thermy` plugin (`packages/control/src/plugins/thermy/`) reusing `@iammrduncan/magnesium/charts` and `PluginApi`, with zero core DB migrations (`plugin_thermy` schema / existing Thermy Library storage if persisted) and zero cost when `--no-thermy` is set.
- **Code-driven rendering & sandbox architecture (Gate 2 & Security):**
  - Evaluate declarative chart/graphic specs (e.g., `@iammrduncan/magnesium/charts` / ECharts / Vega-Lite / structured SVG) vs. bounded sandboxed code execution (e.g., SVG/Canvas/HTML-free renderer or isolated subprocess with strict CPU/RAM/timeout/no-network/no-FS caps) so arbitrary graphics work safely without XSS, script injection, SSRF, or host escape.
  - Strictly sanitize rendered SVG/HTML (zero `<script>`, zero inline event handlers, zero external URL fetches) and enforce size/dimension caps.
- **Shareable image export & persistence:**
  - Client-side and/or server-side rasterization to crisp high-DPI `PNG` (`2x`) and clean `SVG` with 1-click **Copy image**, **Download PNG/SVG**, **Expand / inspect source code**, and optional **Save to Knowledge**.
  - Light & Dark Magnesium theme awareness (plus an optional clean export theme toggle so shareable images look crisp on GitHub, Slack, Discord, and X).
  - Public-safety awareness (avoid leaking internal hostnames/secrets into shareable graphics).
- **Thermy tool contract & UX/IA (Gates 3–4):**
  - Read-only / non-mutating bridge tool(s) (e.g. `thermite_render_graphic` / inline fenced artifact blocks) with clear retry/error feedback if generated code fails validation.
  - Inline chat message card design (zero horizontal overflow at `1440px` and `390px`, Light & Dark, Cozy/Glass/Crisp parity) verified via commit-pinned real-app mockup (`docs/plan/v1/mockups/charts-graphics-thermy/`).
- **Verification & Safety:**
  - XSS / SVG sanitization security tests, resource-bound / timeout tests, deterministic rendering tests, and structural denial for internal `run_worker` / `run_advisor` principals.

---

## Owner Sign-Off (Gate 5 — Hard Stop)

- **Owner Sign-Off:** `[ ] Approved to build` — *Stub only; requires full Gates 1–4 plan and Gate 5 review before implementation.*
