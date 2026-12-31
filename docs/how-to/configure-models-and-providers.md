---
title: Configure models and providers
description: Connect Anthropic, OpenAI, OpenRouter, or local Ollama/llama.cpp providers, configure the 3-tier model precedence cascade, split roles and teachers, refresh live /models, and inspect token spend.
diataxis: how-to
---

Connect hosted or local model providers in **Setup › Providers** (`#/setup`), set workspace and per-provider defaults, split roles or multi-teacher ensembles per campaign, and monitor token and USD cost telemetry across runs.

## Connect a model provider

Open **Setup › Providers** in an interactive owner browser session. *(Adding, rotating, redirecting, or deleting provider credentials requires an interactive owner session cookie — Bearer tokens and MCP clients are blocked from touching sealed provider secrets or custom `baseUrl` endpoints.)*

Choose any entry from the provider catalog:

| Provider | `provider_kind` | Default endpoint | Auth method |
| --- | --- | --- | --- |
| **Anthropic** | `anthropic` | `https://api.anthropic.com` | API key |
| **OpenAI** | `openai` | `https://api.openai.com/v1` | API key |
| **ChatGPT Plan** | `openai-chatgpt` | `https://chatgpt.com/backend-api/codex` | OAuth / device-code sign-in |
| **OpenRouter** | `openrouter` | `https://openrouter.ai/api/v1` | API key |
| **OpenCode Go** | `opencode-go` | `https://opencode.ai/inference/go/openai/v1` | API key |
| **Ollama** | `ollama` | `http://127.0.0.1:11434/v1` | Keyless LAN HTTP (optional key) |
| **llama.cpp** | `llamacpp` | `http://127.0.0.1:8080/v1` | Keyless LAN HTTP (optional key) |
| **vLLM** | `vllm` | `http://127.0.0.1:8000/v1` | Keyless LAN HTTP (optional key) |
| **LM Studio** | `lmstudio` | `http://127.0.0.1:1234/v1` | Keyless LAN HTTP (optional key) |
| **Custom OpenAI-compatible** | `local-openai` | User-specified URL | Optional API key |

1. Fill in the API key (or optional key for local HTTP servers), complete the browser/device-code sign-in flow, or confirm the local LAN base URL.
2. Click **Add**. Control seals credentials at rest with `/etc/thermite/secret.key` (AES-256-GCM).
3. Click **Test** on the connected provider row to run an SSRF-hardened live check from Control and refresh discovered models.

### OpenCode Go

Select the **OpenCode Go** preset (`provider_kind: opencode-go`, default base URL `https://opencode.ai/inference/go/openai/v1`):

- **Model catalog discovery:** Probing and `/models` refresh automatically query `https://opencode.ai/inference/go/v1/models` when targeting `opencode.ai/inference/go` and read `limit.context` and reasoning effort metadata from the Go catalog.
- **Session routing & client headers:** Worker, advisor, bootstrap, judge, and Thermy turns automatically attach a stable per-conversation `x-opencode-session` header (`ses_<session>`) and an honest `User-Agent` (`thermite/<version>`), while keeping OpenAI Chat SSE chunk IDs consistent across a reply. Use the dedicated **OpenCode Go** provider rather than **Custom OpenAI-compatible** (`local-openai`), which remains generic and applies no provider-specific headers or stream rewrites.

### Manage connected providers in place

On any connected provider row in **Setup › Providers**:

- **Set default** — marks this provider as the **Workspace default** (`setAsWorkspaceDefault: true`).
- **Default model** — sets the fallback model ID and effort level used whenever a campaign omits explicit model fields.
- **Add key** / **Update key** / **Update credentials** / **Sign in again** — adds or rotates sealed credentials (including optional Bearer API keys on `local_http` / `local-openai` endpoints) or re-authenticates OAuth in place without changing the provider ID or disrupting active runs.
- **Edit endpoint** — updates a provider's custom `baseUrl` in place (`PATCH /v1/providers/:providerId/endpoint`, owner session only).
- **Test** — re-verifies connectivity (auto-refreshing OAuth tokens when applicable) and invalidates cached model lists on refresh.

## Refresh live `/models` and set defaults from the CLI

Control caches live `/models` discovery for `5` minutes per provider. Refresh and update non-secret defaults from the CLI:

```sh
# List connected providers and their providerId values
thermite providers list

# Force an SSRF-hardened live /models refresh
thermite providers models <providerId> --refresh

# Update default model, effort, and workspace default
thermite providers update <providerId> \
  --default-model claude-sonnet-4-5 \
  --default-effort medium \
  --set-as-workspace-default
```

## Override models with 3-tier precedence

Every run snapshots its resolved `{ providerId, providerKind, modelId, effort }` inside `run.created` (`RunConfig.models`). Changes to **Setup › Providers** never mutate already-running runs.

1. **Tier 1 — Setup › Providers (workspace default):** Used automatically whenever a campaign manifest omits `model:` and `models:`.
2. **Tier 2 — Optional portable `thermite.yaml` hint:** Key committed manifests by **`provider_kind`** (never machine-local `prv_*` IDs; `campaigns.dry_run` warns if `prv_*` appears and verifies a matching enabled provider exists).
3. **Tier 3 — Per-run launch selection and live mid-run switches (authoritative):** Overrides set in **Campaigns › New campaign** (`Model` section), on `thermite run --provider ... --model ... --effort ...`, or mid-run via **`⋯ → Model`** / `runs.update_config`.

```sh
# Override the worker model at launch time without editing thermite.yaml
thermite run thermite.yaml \
  --provider <providerId> \
  --model claude-opus-4-1 \
  --effort high
```

Every submitted attempt stamps immutable `{ providerId, providerKind, providerName, modelId, effort, harness }` provenance in `EVENTS`, visible across **Attempts**, **Attempt Diff**, **Results**, and the **Explorer** `Model` facet.

## Configure role splits and multi-teacher ensembles

Use a simple `model:` block for a single portable default, or a full `models:` block to route workers, fallback, and specialist advisors across different connected providers:

```yaml title="thermite.yaml"
name: kernel-tuning
mode: hill_climb
repo: https://github.com/org/kernel-tuning.git
device: cpu
editable_paths:
  - src/kernel.c
build: cc -O2 -o bench bench.c src/kernel.c
run: ./bench --size {size} --out {out}/res.json
check: ./check.sh {out}/res.json
cases:
  small: { size: 128 }
  large: { size: 512 }
score: { metric: time_ms, direction: min }
models:
  default: { provider_kind: anthropic, model: claude-sonnet-4-5, effort: medium }
  fallback: { provider_kind: openai, model: gpt-5.4, effort: low }
  roles:
    worker: { provider_kind: anthropic, model: claude-sonnet-4-5, effort: medium }
  advisors:
    teachers:
      - { provider_kind: anthropic, model: claude-opus-4-1, effort: high }
      - { provider_kind: openai, model: gpt-5.4, effort: high }
    combiner: { provider_kind: anthropic, model: claude-sonnet-4-5 }
    auditor: { provider_kind: openai, model: gpt-5.4 }
    reviewer: { provider_kind: openai, model: gpt-5.4 }
```

In the Web UI, expand **Role overrides & fallback** under **Model** on **New campaign** (or **`⋯ → Model`** on an active run) to configure the exact same slots (`Worker`, `Teacher 1..5`, `Combiner`, `Reviewer`, `Auditor`, and `Fallback`), plus per-role overrides (`worker`, `advisor`, `research`, `judge`) and per-lane overrides (`models.lanes`) in YAML.

Advisor inheritance avoids cross-provider model-ID bleed:

- `auditor`, `reviewer`, and `combiner` inherit from **Teacher 1** (`teachers[0]`), which inherits from `roles.advisor` and then `default`.
- When `2` to `5` teachers are configured, Control fans them out in parallel (tolerating partial failures) and runs the `combiner` with an anti-loss check so unique teacher directives are not silently dropped. Set `combiner: false` to disable combining.

## Inspect token and cost telemetry

Control records per-call usage, prompt cache hits, latency, and estimated USD spend from SSE usage telemetry:

- **Home (`#/home`):** The **Model usage** KPI cell shows workspace token totals and USD spend across runs.
- **Run Workspace (`#/runs/<runId>`):** Shows per-run tokens, spend, and per-attempt model badges; model switches appear inline as dividers in the **Attempts** list.
- **Explorer (`#/explorer`) & Core Dashboards (`#/plugins/dashboards`):** Filter `source:llm_request` rows to inspect scrubbed prompts, tool calls, HTTP status codes, and per-call spend, or open the **Token & LLM Request Analytics** starter dashboard.
- **CLI analytics rollups:**

```sh
thermite analytics query \
  --dataset llm_requests \
  --measures '[{"agg":"sum","field":"cost_usd","alias":"spend"},{"agg":"sum","field":"tokens_in","alias":"in_tok"}]' \
  --group-by '["model"]' \
  --json
```

To enforce a hard spend cap on a run, set `limits.maxSpendUsd` in `thermite.yaml` or via **`⋯ → Config`** (Thermite imposes zero hidden default spend or turn caps).

## Next steps

- [Steer and edit a run](steer-and-edit-a-run.md) — switch models mid-run or recover from `model_not_found`.
- [Explore logs and dashboards](explore-logs-and-dashboards.md) — inspect scrubbed `llm_requests` payloads and build analytics views.
- [Campaign YAML reference](../reference/campaign-yaml.md) — full `model:` / `models:` and `limits:` schema.
- [API, MCP, and CLI reference](../reference/api-mcp-cli.md#providers) — `providers.*` and `llm_requests.*` endpoints.
