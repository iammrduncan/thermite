# `@thermite/harness-libfx`

Built-in Thermite `HarnessPlugin` wrapping `libfx` (`createFxEngine`, pinned to `0.0.18`) with fenced PostgreSQL journal/checkpoint persistence, isolated in-memory advisor sessions, reasoning `effort` routing, fetch and hook middleware, an Anthropic Messages prompt-caching shim, LLM exchange capture, and LAN HTTP loopback routing.

## Role & boundaries

**Belongs here**

- Implementing `@thermite/core/plugin`'s `HarnessPlugin` and `HarnessSession` contract (`id: "libfx"`, `tools: "host_fn"`, `steering: "live"`, `durableResume: true`, `interactiveTerminal: false`, `compactionControl: "native_only"`, `supportsResearch: true`).
- **Auth support:** Handles `api_key`, `gateway`, `chatgpt_plan` (`provider: "codex"`), `grok_plan` (`provider: "grok"`), `local_http`, and `service_account`. Rejects `claude_subscription` (`supportsAuth` returns `false`).
- **PostgreSQL checkpoints & isolated in-memory advisor sessions (`src/pg-persistence.ts`, `src/index.ts`):**
  - `createPgHarnessPersistence(sql, sessionId)` implements `libfx`'s `Persistence` interface (`load`, `append`, `saveCheckpoint`) on `thermite_harness_journal` and `thermite_harness_checkpoints` (`HARNESS_PERSISTENCE_DDL`). Deduplicates by `idempotency_key` and enforces optimistic head-cursor fencing (`FxFencedError` on stale head or PostgreSQL `23505` unique conflict) so `cancel("handoff")` + `runTurn("", { resume: true })` resumes without re-running completed tools.
  - `createInMemoryPersistence()` provides ephemeral, isolated `libfx` session state used by Control's advisor rounds (`Teacher`, `Reviewer`, `Auditor` in `packages/control/src/engine/advisors.ts`) so stateless advisor turns never share or overwrite durable worker lane checkpoints.
- **Reasoning `effort` routing (`src/harness.ts`, `src/anthropic-shim.ts`):** Maps per-run and per-role `spec.model.effort` (`low` | `medium` | `high` | `xhigh` | `max`) onto `FxModelOptions.effort` (`reasoning_effort`) for OpenAI-compatible/Responses providers and onto Anthropic extended `thinking` token budgets inside `createAnthropicMessagesFetch()`.
- **`options.fetch` & `hooks.onEvent` middleware (`src/harness.ts`, `src/guards.ts`, `src/sse-usage.ts`, `src/llm-capture.ts`, `src/transport-errors.ts`):**
  - `createTurnGuardController`: synchronous `maxTurns`, `maxTokens`, and `wallMs` gates checked before each model call with zero extra upstream requests.
  - `createStallGuardFetch`: aborts stalled response headers or SSE streams (ignoring keep-alive comment/ping lines) after `stallMs`.
  - `createRetryFetch` + stream-interruption recovery (`transport-errors.ts`): bounded exponential retry (honoring `Retry-After` and jitter) on HTTP `429`/`500`/`502`/`503`/`504` and mid-stream transport disconnects with `provider_wait` events, stopping immediately on `401`/`402`/`403` refusals.
  - `createSseUsageFetch` + `stabilizeOpenCodeGoSseStream` + `createLlmCaptureFetch` + `hooks.onEvent`: records `firstTokenMs` (`model.output_start - model.start`), `callMs` (`model.end - model.start`), scrubbed `LlmExchangeRecord` payloads for Explorer, extracts `cachedIn`, `cacheWriteIn`, and `reasoning` across OpenAI nested, DeepSeek, OpenRouter, Anthropic, and flat usage payloads while preserving `0` vs `null`, and attaches stable `x-opencode-session` / `User-Agent` headers plus OpenAI Chat SSE chunk-ID stabilization for OpenCode Go sessions.
  - `capToolOutput`: caps host tool responses at `HOST_TOOL_CAP_BYTES` (`60 KiB`, below `libfx`'s `64 KiB` hard limit) on valid UTF-8 codepoint boundaries and writes overflow output to `scratchDir/tool-<callId>.txt` (or an in-memory `ToolOutputBufferStore`) when configured.
- **Anthropic Messages caching shim (`src/anthropic-shim.ts`):** `createAnthropicMessagesFetch()` translates OpenAI Chat Completions requests/SSE to/from `/v1/messages` (`x-api-key`, `anthropic-version: 2023-06-01`), attaches `cache_control: { type: "ephemeral" }` breakpoints to system, tools, and the last user turn, and preserves extended `thinking` blocks and signature replay across tool turns.
- **LAN HTTP rewrite (`src/guards.ts`):** `createLoopbackRouteFetch()` routes non-loopback `http://` providers (e.g. `http://203.0.113.10:8080/v1`) through synthetic `http://127.0.0.1/thermite-route/<provider>` so `createFxEngine` accepts both authenticated and keyless LAN endpoints.

**Stays out**

- Campaign scheduling, Git worktrees, execution walls, Control HTTP/MCP routes, and provider secret storage (credentials come from `HarnessSessionSpec.credentials()`).

## Exports & layout

`package.json` exports `.` -> [`src/index.ts`](src/index.ts) and pins exact `"libfx": "0.0.18"` (see [`EVALUATION.md`](EVALUATION.md) for the live probe comparison and shim scorecard).

| Path | Responsibility |
| --- | --- |
| [`src/index.ts`](src/index.ts) | `LIBFX_GAP_PROFILE`, `createInMemoryPersistence()`, and re-exports of all modules below |
| [`src/harness.ts`](src/harness.ts) | `createLibfxHarnessPlugin(opts)`, `laneSessionId()`, `effort` routing, bridging `createFxEngine` to `HarnessPlugin` / `HarnessSession` and optional NATS `LIVE` / LLM capture callbacks |
| [`src/pg-persistence.ts`](src/pg-persistence.ts) | `HARNESS_PERSISTENCE_DDL` and `createPgHarnessPersistence(sql, sessionId)` |
| [`src/guards.ts`](src/guards.ts) | `LIBFX_PIN`, `HOST_TOOL_CAP_BYTES`, `createLoopbackRouteFetch`, `capToolOutput`, `createStallGuardFetch`, `createRetryFetch`, `createTurnGuardController`, `parseRetryAfterMs` |
| [`src/anthropic-shim.ts`](src/anthropic-shim.ts) | `createAnthropicMessagesFetch()` (Messages API translator, `ephemeral` cache breakpoints, `effort` thinking budgets, `thinking` signature replay) |
| [`src/sse-usage.ts`](src/sse-usage.ts) | `createSseUsageFetch()`, `stabilizeOpenCodeGoSseStream()`, `extractUsageObject()`, `feedSseLines()` |
| [`src/llm-capture.ts`](src/llm-capture.ts) | `createLlmCaptureFetch()` capturing scrubbed LLM request/response telemetry for Control's Explorer |
| [`src/transport-errors.ts`](src/transport-errors.ts) | Transient transport error classification and stream retry helpers |
| [`EVALUATION.md`](EVALUATION.md) | `libfx@0.0.18` probe findings, native N-API verification, and shim boundary rationale |

## Running / configuration

`@thermite/harness-libfx` is a library package with no binary and no environment variables. Control instantiates it programmatically via `createLibfxHarnessPlugin(opts)`, passing `createPgHarnessPersistence(sql, sessionId)` for durable worker lanes and `createInMemoryPersistence()` for isolated advisor rounds:

| `LibfxHarnessOptions` field | Default | Purpose |
| --- | --- | --- |
| `fetch` | `globalThis.fetch` | Custom HTTP transport wrapped by retry, stall, SSE usage, LLM capture, Anthropic, and LAN-rewrite middleware |
| `maxRetries` / `streamMaxRetries` | `3` | Maximum retries for transient HTTP `429`/`5xx` and mid-stream transport interruptions |
| `retryBaseDelayMs` | `250` | Initial exponential backoff delay when `Retry-After` is absent |
| `runId` / `campaignId` | `spec.sessionId` | Identifiers used to derive `t.run.<runId>.live.harness` and tag telemetry records |
| `onLiveEvent` | *(unset)* | Optional `(subject, event)` callback receiving every emitted `AttributedHarnessEvent` |
| `onLlmExchange` | *(unset)* | Optional callback receiving scrubbed `LlmExchangeRecord` metadata and payloads |
| `scratchDir` | *(unset)* | Directory where truncated `> 60 KiB` host tool outputs are written as `tool-<callId>.txt` |
| `checkpointAfterBytes` | `libfx` default | Byte threshold passed to `createFxEngine` for triggering `saveCheckpoint()` |

## Testing & checks

Run from the repository root (Node.js `>= 22.19`; uses in-process `@electric-sql/pglite` and scripted mock `fetch` with zero external network calls):

```sh
npm run typecheck
npm --workspace=@thermite/harness-libfx run typecheck
node scripts/test.mjs packages/harness-libfx/tests/*.test.ts
```

- [`tests/conformance.test.ts`](tests/conformance.test.ts): reusable `runHarnessConformanceSuite()` testing capabilities/auth, streaming and `LIVE` emission, parallel read / serialized write tools and `60 KiB` UTF-8 caps, live/queued `steer()`, `cancel("abort")` / `cancel("handoff")` + PGlite crash-resume + `FxFencedError`, TTFT/usage shapes, `effort` routing, Anthropic caching and thinking replay, LAN HTTP rewrite, and stall/retry/budget guards.
- [`tests/libfx-pin.test.ts`](tests/libfx-pin.test.ts): direct native addon and `LIBFX_GAP_PROFILE` verification against pinned `libfx@0.0.18`.
- [`tests/llm-capture.test.ts`](tests/llm-capture.test.ts), [`tests/opencode-go.test.ts`](tests/opencode-go.test.ts), [`tests/p1-virtual-buffer-sessions.test.ts`](tests/p1-virtual-buffer-sessions.test.ts), and [`tests/transport-retry.test.ts`](tests/transport-retry.test.ts): scrubbed LLM exchange capture, OpenCode Go session/User-Agent headers and SSE stabilization, virtual tool-output buffers, and stream retry recovery.
