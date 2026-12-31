import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { THERMITE_VERSION } from "@thermite/core";
import { ThermiteError } from "@thermite/core/errors";
import {
  formatOpenCodeGoUserAgent,
  formatOpenCodeSessionId,
  isOpenCodeGoProvider,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_SESSION_HEADER,
  resolveEffectiveModelCostUsd,
  resolveModelFamilyMetadata,
} from "@thermite/core/providers";
import {
  createAnthropicMessagesFetch,
  extractServerCompletionMs,
  extractUsageObject,
  feedSseLines,
  isControllerClosedError,
  type ScannedSseUsage,
  stabilizeOpenCodeGoSseStream,
} from "@thermite/harness-libfx";
import type { ProviderModelCache } from "../../../providers/cache.ts";
import { getProviderCatalogEntry, type ProviderModelInfo } from "../../../providers/catalog.ts";
import { exchangeServiceAccountToken, parseServiceAccount } from "../../../providers/oauth.ts";
import type { ProviderAuthCoordinator } from "../../../providers/refresh.ts";
import {
  assertNoRedirectResponse,
  assertSafeProviderUrl,
  assertSafePublicHttpsUrl,
  fetchSafePublicHttps,
  type ResolveProviderHost,
  verifySafeProviderHost,
} from "../../../providers/ssrf.ts";
import type {
  ProviderCredentials,
  ProviderRecord,
  ProviderStore,
} from "../../../providers/store.ts";
import type { LlmExchangeStore } from "../../../telemetry/llm-store.ts";

export const THERMY_LLM_BRIDGE_HOST = "thermy-bridge.thermite.internal" as const;
export const THERMY_LLM_BRIDGE_ORIGIN = `https://${THERMY_LLM_BRIDGE_HOST}` as const;
export const THERMY_MANAGED_SENTINEL_KEY = "thermite-managed-in-memory" as const;

export type ThermyTurnPurpose =
  "thermy" | "thermy_compact" | "thermy_inbox_briefing" | "thermy_home_briefing";

export type ThermyTurnOverride = Readonly<{
  effort?: string;
  purpose: ThermyTurnPurpose;
  sessionId?: string;
}>;

const THERMY_TURN_NONCE_RE = /[ \t]*\[thermy-turn:([A-Za-z0-9_-]{8,64})\][ \t]*/g;
const THERMY_SESSION_MARKER_RE = /[ \t]*\[thermy-session:([A-Za-z0-9._-]{1,128})\][ \t]*/g;

export function formatThermyTurnNonceMarker(nonce: string): string {
  return `[thermy-turn:${nonce}]`;
}

export function formatThermySessionMarker(sessionId: string): string {
  const cleaned = sessionId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 128);
  return cleaned ? `[thermy-session:${cleaned}]` : "";
}

function extractAndStripSystemMarker(
  parsedReqBody: Record<string, unknown>,
  markerRe: RegExp,
): { value?: string; stripped: boolean } {
  let value: string | undefined;
  let stripped = false;

  const stripText = (raw: string): string => {
    markerRe.lastIndex = 0;
    let foundHere = false;
    const replaced = raw.replace(markerRe, (_match, captured: string) => {
      foundHere = true;
      if (!value && captured) value = captured;
      return "";
    });
    if (!foundHere) return raw;
    stripped = true;
    return replaced.replace(/\n{3,}/g, "\n\n").trim();
  };

  if (typeof parsedReqBody.instructions === "string") {
    const next = stripText(parsedReqBody.instructions);
    if (next !== parsedReqBody.instructions) {
      parsedReqBody.instructions = next;
    }
  }
  if (typeof parsedReqBody.system === "string") {
    const next = stripText(parsedReqBody.system);
    if (next !== parsedReqBody.system) {
      parsedReqBody.system = next;
    }
  } else if (Array.isArray(parsedReqBody.system)) {
    for (const rawPart of parsedReqBody.system) {
      const part = asObj(rawPart);
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      const next = stripText(part.text);
      if (next !== part.text) {
        part.text = next;
      }
    }
  }

  const messages = parsedReqBody.messages;
  if (Array.isArray(messages)) {
    for (const rawMsg of messages) {
      const msg = asObj(rawMsg);
      if (!msg) continue;
      const role = asStr(msg.role);
      if (role !== "system" && role !== "developer") continue;
      if (typeof msg.content === "string") {
        const next = stripText(msg.content);
        if (next !== msg.content) {
          msg.content = next;
        }
      } else if (Array.isArray(msg.content)) {
        for (const rawPart of msg.content) {
          const part = asObj(rawPart);
          if (part?.type !== "text" || typeof part.text !== "string") continue;
          const next = stripText(part.text);
          if (next !== part.text) {
            part.text = next;
          }
        }
      }
    }
  }

  return { ...(value ? { value } : {}), stripped };
}

/**
 * Extracts and strips ephemeral `[thermy-turn:<nonce>]` markers strictly from `system` /
 * `developer` messages in a chat request body (never scanning user/tool content so untrusted
 * payloads cannot forge turn overrides).
 */
export function extractAndStripThermyTurnNonce(parsedReqBody: Record<string, unknown>): {
  nonce?: string;
  stripped: boolean;
} {
  const { value, stripped } = extractAndStripSystemMarker(parsedReqBody, THERMY_TURN_NONCE_RE);
  return { ...(value ? { nonce: value } : {}), stripped };
}

/**
 * Extracts and strips internal `[thermy-session:<sessionId>]` markers strictly from `system` /
 * `developer` messages so upstream providers never see the marker while OpenCode Go receives a
 * stable per-thread `x-opencode-session` header.
 */
export function extractAndStripThermySessionMarker(parsedReqBody: Record<string, unknown>): {
  sessionId?: string;
  stripped: boolean;
} {
  const { value, stripped } = extractAndStripSystemMarker(parsedReqBody, THERMY_SESSION_MARKER_RE);
  return { ...(value ? { sessionId: value } : {}), stripped };
}

export function modelSupportsReasoningEffort(
  modelId: string,
  cachedModels?: readonly ProviderModelInfo[],
): boolean {
  const cached = cachedModels?.find((m) => m.id === modelId);
  if (cached?.supportsReasoning === true) return true;
  if (cached?.supportsReasoning === false) return false;
  if (cached?.supportedEfforts && cached.supportedEfforts.length > 0) return true;
  const family = resolveModelFamilyMetadata(modelId);
  if (family) {
    return family.supportedEfforts.some((e) => e !== "default" && e !== "off");
  }
  return false;
}

const DAY_MS = 86_400_000;
const MAX_CACHED_ANTH_SHIMS = 64;
const MAX_THERMY_RESPONSE_CAPTURE_BYTES = 128 * 1024;
const SSE_DONE_FALLBACK_MS = 500;
const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";
const PROVIDER_PATH_RE = /^\/provider\/([^/]+)(\/.*)?$/;
const MODELS_PATH_RE = /^\/(?:v1\/)?models(?:\?.*)?$/i;
const CHAT_COMPLETIONS_PATH_RE = /(?:\/v1)?\/chat\/completions(?:\?.*)?$/i;

export function buildThermyProviderBaseUrl(providerId: string): string {
  return `${THERMY_LLM_BRIDGE_ORIGIN}/provider/${encodeURIComponent(providerId)}`;
}

export function extractThermyProviderIdFromBaseUrl(baseUrl?: string | null): string | undefined {
  if (!baseUrl) return undefined;
  return parseBridgeTarget(baseUrl)?.providerId;
}

export type ThermyLlmBridgeOptions = Readonly<{
  providerStore: ProviderStore;
  providerModelCache?: ProviderModelCache;
  authCoordinator?: ProviderAuthCoordinator;
  llmStore?: LlmExchangeStore;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  isOfflineMode?: () => boolean | Promise<boolean>;
  getEffort?: () => string | undefined | Promise<string | undefined>;
  getSessionId?: () => string | undefined | Promise<string | undefined>;
  resolveTurnOverride?: (nonce: string) => ThermyTurnOverride | undefined;
  getDailySpendCapUsd?: () => number | null | undefined | Promise<number | null | undefined>;
  getDailySpendUsd?: (dayStartMs: number) => Promise<number>;
  now?: () => number;
  onLog?: (msg: string) => void;
}>;

type Obj = Record<string, unknown>;
type AnthShimFetch = ReturnType<typeof createAnthropicMessagesFetch>;
type AnthTransport = (url: string, init: RequestInit) => Promise<Response>;

const asObj = (v: unknown): Obj | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
const asNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function parseBridgeTarget(rawUrl: string): { providerId: string; suffix: string } | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.hostname !== THERMY_LLM_BRIDGE_HOST) return null;
  const match = PROVIDER_PATH_RE.exec(parsed.pathname);
  if (!match?.[1]) return null;
  return {
    providerId: decodeURIComponent(match[1]),
    suffix: `${match[2] ?? ""}${parsed.search}`,
  };
}

function decodeBodyText(body: RequestInit["body"]): string | null {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return null;
}

function extractModelId(init?: RequestInit): string {
  const raw = decodeBodyText(init?.body);
  if (!raw) return "unknown";
  try {
    const parsed = JSON.parse(raw) as { model?: unknown };
    return typeof parsed.model === "string" && parsed.model.trim()
      ? parsed.model.trim()
      : "unknown";
  } catch {
    return "unknown";
  }
}

function jwtClaims(token?: string): Obj | null {
  const part = token?.split(".")[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return asObj(parsed);
  } catch {
    return null;
  }
}

function extractChatgptAccountId(token?: string): string {
  const auth = asObj(jwtClaims(token)?.[CHATGPT_AUTH_CLAIM]);
  return asStr(auth?.chatgpt_account_id);
}

function extractGrokUserId(token?: string): string {
  const claims = jwtClaims(token);
  return asStr(claims?.sub) || asStr(claims?.user_id) || asStr(claims?.userid);
}

export function resolveProviderModelList(
  provider: ProviderRecord,
  cachedModels?: readonly ProviderModelInfo[],
): string[] {
  const seen = new Set<string>();
  const add = (id: unknown) => {
    if (typeof id === "string" && id.trim() && !seen.has(id.trim())) {
      seen.add(id.trim());
    }
  };
  if (Array.isArray(provider.config.modelIds)) {
    for (const m of provider.config.modelIds) add(m);
  }
  add(provider.config.defaultModel);
  if (cachedModels) {
    for (const m of cachedModels) add(m.id);
  }
  const catalog = getProviderCatalogEntry(provider.kind);
  if (catalog?.defaultModels) {
    for (const m of catalog.defaultModels) add(m);
  }
  return [...seen];
}

function positiveContextWindow(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

/**
 * Builds an OpenAI/OpenRouter-compatible `/models` entry using 4-tier offline-safe precedence:
 * 1) explicit `provider.config.contextWindow`
 * 2) zero-network `ProviderModelCache.peekModels(provider.id)` `contextWindow`
 * 3) Sans-I/O `resolveModelFamilyMetadata(id)` fallback
 * 4) omitted when unknown (never fabricating `input_modalities` for unknown/local models).
 */
export function buildThermyModelListEntry(
  provider: ProviderRecord,
  id: string,
  cachedModel?: ProviderModelInfo,
): Record<string, unknown> {
  const family = resolveModelFamilyMetadata(id);
  const contextWindow =
    positiveContextWindow(provider.config.contextWindow) ??
    positiveContextWindow(cachedModel?.contextWindow) ??
    positiveContextWindow(family?.contextWindow);

  const rawEfforts =
    cachedModel?.supportsReasoning === false
      ? undefined
      : cachedModel?.supportedEfforts && cachedModel.supportedEfforts.length > 0
        ? cachedModel.supportedEfforts
        : family?.supportedEfforts;
  const efforts = rawEfforts
    ? [...new Set(rawEfforts.filter((e) => e !== "default").map((e) => (e === "off" ? "none" : e)))]
    : [];

  return {
    id,
    object: "model",
    owned_by: provider.kind,
    ...(cachedModel?.name ? { name: cachedModel.name } : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    supported_parameters: ["tools"],
    ...(efforts.length > 0 ? { reasoning: { supported_efforts: efforts } } : {}),
    ...(family?.supportsVision === true
      ? { architecture: { input_modalities: ["text", "image"] } }
      : family?.supportsVision === false
        ? { architecture: { input_modalities: ["text"] } }
        : {}),
  };
}

function resolveVertexBaseUrl(provider: ProviderRecord, creds: ProviderCredentials): string {
  let projectId =
    asStr(provider.config.projectId).trim() || asStr(provider.config.project_id).trim();
  if (!projectId && creds.serviceAccount) {
    try {
      projectId = parseServiceAccount(creds.serviceAccount).project_id?.trim() ?? "";
    } catch {
      projectId = "";
    }
  }
  if (!projectId) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Vertex AI provider "${provider.id}" is missing projectId (config.projectId or serviceAccount.project_id).`,
    );
  }
  const location = asStr(provider.config.location).trim() || "us-central1";
  const hostPrefix = location === "global" ? "" : `${location}-`;
  return `https://${hostPrefix}aiplatform.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/endpoints/openapi`;
}

export function resolveProviderBaseUrl(
  provider: ProviderRecord,
  creds: ProviderCredentials = {},
): string {
  if (provider.baseUrl?.trim()) return provider.baseUrl.trim().replace(/\/+$/, "");
  if (provider.kind === "vertex" || provider.authKind === "service_account") {
    return resolveVertexBaseUrl(provider, creds);
  }
  const catalogBase = getProviderCatalogEntry(provider.kind)?.baseUrl;
  if (catalogBase?.trim()) return catalogBase.trim().replace(/\/+$/, "");
  if (provider.authKind === "chatgpt_plan") return "https://chatgpt.com/backend-api/codex";
  if (provider.authKind === "grok_plan") return "https://cli-chat-proxy.grok.com/v1";
  switch (provider.kind) {
    case "anthropic":
      return "https://api.anthropic.com";
    case "openai":
      return "https://api.openai.com/v1";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "opencode-go":
      return OPENCODE_GO_DEFAULT_BASE_URL;
    case "google":
      return "https://generativelanguage.googleapis.com/v1beta/openai";
    default:
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Provider "${provider.id}" (${provider.kind}) has no baseUrl configured.`,
      );
  }
}

function isResponsesProvider(provider: ProviderRecord): boolean {
  return (
    provider.authKind === "chatgpt_plan" ||
    provider.authKind === "grok_plan" ||
    provider.apiShape === "openai_responses"
  );
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = asObj(part);
      return p?.type === "text" ? asStr(p.text) : "";
    })
    .join("");
}

function translateChatToResponsesReq(
  body: Obj,
  effort?: string,
  opts?: { isChatgptPlan?: boolean; isGrokPlan?: boolean; supportsReasoning?: boolean },
): Obj {
  const instructions: string[] = [];
  const input: Obj[] = [];
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];

  for (const raw of rawMessages) {
    const m = asObj(raw);
    if (!m) continue;
    const role = asStr(m.role);
    if (role === "system" || role === "developer") {
      const text = textOfContent(m.content).trim();
      if (text) instructions.push(text);
      continue;
    }
    if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: asStr(m.tool_call_id) || `call_${input.length}`,
        output: textOfContent(m.content),
      });
      continue;
    }
    if (role === "assistant") {
      const text = textOfContent(m.content);
      if (text) {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (const rawCall of calls) {
        const call = asObj(rawCall);
        const fn = asObj(call?.function);
        const name = asStr(fn?.name);
        if (!call || !name) continue;
        input.push({
          type: "function_call",
          call_id: asStr(call.id) || `call_${input.length}`,
          name,
          arguments:
            typeof fn?.arguments === "string" ? fn.arguments : JSON.stringify(fn?.arguments ?? {}),
        });
      }
      continue;
    }
    if (role === "user") {
      if (typeof m.content === "string") {
        input.push({
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: m.content }],
        });
      } else if (Array.isArray(m.content)) {
        const parts: Obj[] = [];
        for (const rawPart of m.content) {
          const p = asObj(rawPart);
          if (!p) continue;
          if (p.type === "text" && asStr(p.text)) {
            parts.push({ type: "input_text", text: asStr(p.text) });
          } else if (p.type === "image_url") {
            const url = asStr(asObj(p.image_url)?.url);
            if (url) parts.push({ type: "input_image", image_url: url });
          }
        }
        if (parts.length) {
          input.push({ type: "message", role: "user", content: parts });
        }
      }
    }
  }

  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap((rt): Obj[] => {
    const t = asObj(rt);
    const fn = asObj(t?.function);
    const name = asStr(fn?.name);
    if (!fn || !name) return [];
    return [
      {
        type: "function",
        name,
        ...(asStr(fn.description) ? { description: asStr(fn.description) } : {}),
        parameters: asObj(fn.parameters) ?? { type: "object", properties: {} },
        // OpenAI Responses API defaults `strict` to `true` when omitted, forcing models to
        // fill optional `minLength: 1` filter fields with dummy strings like `"x"`.
        strict: fn.strict === true,
      },
    ];
  });

  const resolvedEffort = asStr(body.reasoning_effort).trim() || effort?.trim() || "";
  const reasoningDisabled = resolvedEffort === "off" || resolvedEffort === "none";
  const activeEffort =
    resolvedEffort && !reasoningDisabled && resolvedEffort !== "default"
      ? resolvedEffort
      : undefined;
  const wantsSummary =
    !opts?.isGrokPlan &&
    !reasoningDisabled &&
    (Boolean(activeEffort) || Boolean(opts?.isChatgptPlan) || Boolean(opts?.supportsReasoning));
  const maxOutput = asNum(body.max_completion_tokens) ?? asNum(body.max_tokens);

  const req: Obj = {
    model: body.model,
    input,
    stream: body.stream !== false,
    store: false,
  };
  const joinedInstructions = instructions.join("\n\n").trim();
  if (joinedInstructions) {
    req.instructions = joinedInstructions;
  } else if (opts?.isChatgptPlan) {
    req.instructions = "You are a helpful assistant.";
  }
  if (tools.length) {
    req.tools = tools;
    req.tool_choice = "auto";
    req.parallel_tool_calls = true;
  }
  if (activeEffort || wantsSummary) {
    req.reasoning = {
      ...(activeEffort ? { effort: activeEffort } : {}),
      ...(wantsSummary ? { summary: "auto" } : {}),
    };
  }
  if (maxOutput !== undefined && !opts?.isChatgptPlan) req.max_output_tokens = maxOutput;
  return req;
}

function responsesUsageToChatUsage(rawUsage: Obj | null): Obj | undefined {
  if (!rawUsage) return undefined;
  const promptTokens = asNum(rawUsage.input_tokens) ?? asNum(rawUsage.prompt_tokens) ?? 0;
  const completionTokens = asNum(rawUsage.output_tokens) ?? asNum(rawUsage.completion_tokens) ?? 0;
  const inDetails = asObj(rawUsage.input_tokens_details);
  const outDetails = asObj(rawUsage.output_tokens_details);
  const cached = asNum(inDetails?.cached_tokens);
  const reasoning = asNum(outDetails?.reasoning_tokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning !== undefined
      ? { completion_tokens_details: { reasoning_tokens: reasoning } }
      : {}),
  };
}

function extractResponsesOutputParts(parsed: Obj): {
  content: string;
  reasoning: string;
  toolCalls: Obj[];
} {
  let content = asStr(parsed.output_text);
  const reasoningParts: string[] = [];
  const toolCalls: Obj[] = [];
  const outputs = Array.isArray(parsed.output) ? parsed.output : [];
  for (const rawItem of outputs) {
    const item = asObj(rawItem);
    if (!item) continue;
    if (item.type === "reasoning") {
      const summaries = Array.isArray(item.summary) ? item.summary : [];
      for (const s of summaries) {
        const so = asObj(s);
        const t = asStr(so?.text).trim();
        if (t) reasoningParts.push(t);
      }
    } else if (item.type === "message" && Array.isArray(item.content)) {
      for (const c of item.content) {
        const co = asObj(c);
        if ((co?.type === "output_text" || co?.type === "text") && asStr(co.text)) {
          content += asStr(co.text);
        }
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: asStr(item.call_id) || asStr(item.id) || `call_${toolCalls.length}`,
        type: "function",
        function: {
          name: asStr(item.name),
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments ?? {}),
        },
      });
    }
  }
  return { content, reasoning: reasoningParts.join("\n\n"), toolCalls };
}

function translateResponsesSseToChatSse(
  res: Response,
  reqModel: string,
  now: () => number = () => Date.now(),
): Response {
  if (!res.body) return res;
  const enc = new TextEncoder();
  const created = Math.floor(now() / 1000);
  const state = {
    id: `chatcmpl-resp-${randomUUID().slice(0, 8)}`,
    model: reqModel,
    sentRole: false,
    emittedText: false,
    emittedReasoning: false,
    needReasoningBreak: false,
    toolCount: 0,
    finished: false,
  };
  const callIndexByKey = new Map<string, number>();
  const toolArgsSent = new Set<number>();
  const rawDec = new TextDecoder();
  let rawFallbackBuf = "";
  let sawAnySseEvent = false;
  let ctrlRef!: TransformStreamDefaultController<Uint8Array>;

  const emitChunk = (choices: Obj[], usage?: Obj) => {
    const payload: Obj = {
      id: state.id,
      object: "chat.completion.chunk",
      created,
      model: state.model,
      choices,
    };
    if (usage) payload.usage = usage;
    ctrlRef.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
  };

  const emitDelta = (delta: Obj) => {
    const d = state.sentRole ? delta : { role: "assistant", ...delta };
    state.sentRole = true;
    emitChunk([{ index: 0, delta: d, finish_reason: null }]);
  };

  const emitExtractedParts = (respObj: Obj) => {
    const extracted = extractResponsesOutputParts(respObj);
    if (extracted.reasoning && !state.emittedReasoning) {
      state.emittedReasoning = true;
      emitDelta({ reasoning_content: extracted.reasoning });
    }
    if (extracted.content) {
      state.emittedText = true;
      emitDelta({ content: extracted.content });
    }
    for (const tc of extracted.toolCalls) {
      const fn = asObj(tc.function);
      const idx = state.toolCount++;
      emitDelta({
        tool_calls: [
          {
            index: idx,
            id: asStr(tc.id) || `call_${idx}`,
            type: "function",
            function: { name: asStr(fn?.name), arguments: asStr(fn?.arguments) },
          },
        ],
      });
    }
  };

  const sse = feedSseLines((ev) => {
    sawAnySseEvent = true;
    const type = asStr(ev.type);
    if (type === "response.created") {
      const r = asObj(ev.response);
      if (asStr(r?.id)) state.id = asStr(r?.id);
      if (asStr(r?.model)) state.model = asStr(r?.model);
      return;
    }
    if (type === "response.output_text.delta" && asStr(ev.delta)) {
      state.emittedText = true;
      state.needReasoningBreak = false;
      emitDelta({ content: asStr(ev.delta) });
      return;
    }
    if (type === "response.reasoning_summary_part.done") {
      if (state.emittedReasoning) state.needReasoningBreak = true;
      return;
    }
    if (
      (type === "response.reasoning_summary_text.delta" ||
        type === "response.reasoning_text.delta") &&
      asStr(ev.delta)
    ) {
      const delta = asStr(ev.delta);
      const text = state.needReasoningBreak ? `\n\n${delta}` : delta;
      state.needReasoningBreak = false;
      state.emittedReasoning = true;
      emitDelta({ reasoning_content: text });
      return;
    }
    if (type === "response.output_item.added") {
      const item = asObj(ev.item);
      if (item?.type === "function_call") {
        state.needReasoningBreak = false;
        const idx = state.toolCount++;
        const callId = asStr(item.call_id) || asStr(item.id) || `call_${idx}`;
        const itemId = asStr(item.id);
        callIndexByKey.set(callId, idx);
        if (itemId) callIndexByKey.set(itemId, idx);
        if (typeof ev.output_index === "number") callIndexByKey.set(`idx:${ev.output_index}`, idx);
        const initialArgs = typeof item.arguments === "string" ? item.arguments : "";
        if (initialArgs) toolArgsSent.add(idx);
        emitDelta({
          tool_calls: [
            {
              index: idx,
              id: callId,
              type: "function",
              function: {
                name: asStr(item.name),
                arguments: initialArgs,
              },
            },
          ],
        });
      }
      return;
    }
    if (type === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
      if (state.toolCount === 0) return;
      const key =
        asStr(ev.call_id) ||
        asStr(ev.item_id) ||
        (typeof ev.output_index === "number" ? `idx:${ev.output_index}` : "");
      const idx = callIndexByKey.get(key) ?? Math.max(0, state.toolCount - 1);
      if (ev.delta.length > 0) toolArgsSent.add(idx);
      emitDelta({
        tool_calls: [{ index: idx, function: { arguments: ev.delta } }],
      });
      return;
    }
    if (
      type === "response.function_call_arguments.done" &&
      typeof ev.arguments === "string" &&
      ev.arguments.length > 0 &&
      state.toolCount > 0
    ) {
      const key =
        asStr(ev.call_id) ||
        asStr(ev.item_id) ||
        (typeof ev.output_index === "number" ? `idx:${ev.output_index}` : "");
      const idx = callIndexByKey.get(key) ?? Math.max(0, state.toolCount - 1);
      if (!toolArgsSent.has(idx)) {
        toolArgsSent.add(idx);
        emitDelta({
          tool_calls: [{ index: idx, function: { arguments: ev.arguments } }],
        });
      }
      return;
    }
    if (
      type === "response.completed" ||
      type === "response.done" ||
      type === "response.incomplete"
    ) {
      state.finished = true;
      const respObj = asObj(ev.response);
      if (respObj && !state.emittedText && state.toolCount === 0) {
        emitExtractedParts(respObj);
      }
      const usage = responsesUsageToChatUsage(asObj(respObj?.usage) ?? asObj(ev.usage));
      const finishReason =
        type === "response.incomplete" ? "length" : state.toolCount > 0 ? "tool_calls" : "stop";
      emitChunk([{ index: 0, delta: {}, finish_reason: finishReason }]);
      if (usage) emitChunk([], usage);
      ctrlRef.enqueue(enc.encode("data: [DONE]\n\n"));
      return;
    }
    if (type === "response.failed" || type === "error") {
      const errObj = asObj(asObj(ev.response)?.error) ?? asObj(ev.error);
      const msg = asStr(errObj?.message) || asStr(ev.message) || "Upstream Responses API error.";
      ctrlRef.error(new Error(msg));
    }
  });

  const xform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      ctrlRef = ctrl;
      if (!sawAnySseEvent && rawFallbackBuf.length < 262_144) {
        rawFallbackBuf += rawDec.decode(chunk, { stream: true });
      }
      sse.push(chunk);
    },
    flush(ctrl) {
      ctrlRef = ctrl;
      sse.flush();
      if (!state.finished) {
        let fallbackUsage: Obj | undefined;
        if (!sawAnySseEvent) {
          rawFallbackBuf += rawDec.decode();
          const trimmed = rawFallbackBuf.trim();
          if (trimmed.startsWith("{")) {
            try {
              const parsed = asObj(JSON.parse(trimmed));
              if (parsed) {
                if (asStr(parsed.id)) state.id = asStr(parsed.id);
                if (asStr(parsed.model)) state.model = asStr(parsed.model);
                emitExtractedParts(parsed);
                fallbackUsage = responsesUsageToChatUsage(asObj(parsed.usage));
              }
            } catch {
              // Ignore non-JSON trailing text.
            }
          }
        }
        emitChunk([
          { index: 0, delta: {}, finish_reason: state.toolCount > 0 ? "tool_calls" : "stop" },
        ]);
        if (fallbackUsage) emitChunk([], fallbackUsage);
        ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      }
    },
  });

  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("content-type", "text/event-stream; charset=utf-8");
  return new Response(res.body.pipeThrough(xform), { status: res.status, headers });
}

async function translateResponsesJsonToChatSse(
  res: Response,
  reqModel: string,
  now: () => number = () => Date.now(),
): Promise<Response> {
  const rawText = await res.text();
  const trimmed = rawText.trimStart();
  // Some Responses endpoints emit SSE frames even without a text/event-stream content-type header.
  if (trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    return translateResponsesSseToChatSse(
      new Response(rawText, { status: res.status, headers: res.headers }),
      reqModel,
      now,
    );
  }
  const created = Math.floor(now() / 1000);
  let parsed: Obj | null = null;
  try {
    parsed = asObj(JSON.parse(rawText));
  } catch {
    const headers = new Headers(res.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(rawText, { status: res.status, headers });
  }
  const id = asStr(parsed?.id) || `chatcmpl-resp-${randomUUID().slice(0, 8)}`;
  const model = asStr(parsed?.model) || reqModel;
  const extracted = parsed
    ? extractResponsesOutputParts(parsed)
    : { content: "", reasoning: "", toolCalls: [] };
  const usage = responsesUsageToChatUsage(asObj(parsed?.usage));
  const frames: string[] = [];
  let sentRole = false;
  if (extracted.reasoning) {
    sentRole = true;
    frames.push(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", reasoning_content: extracted.reasoning },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }
  if (extracted.content) {
    const delta: Obj = {
      ...(!sentRole ? { role: "assistant" } : {}),
      content: extracted.content,
    };
    sentRole = true;
    frames.push(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta,
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }
  extracted.toolCalls.forEach((tc, idx) => {
    const fn = asObj(tc.function);
    const delta: Obj = {
      ...(!sentRole ? { role: "assistant" } : {}),
      tool_calls: [
        {
          index: idx,
          id: asStr(tc.id) || `call_${idx}`,
          type: "function",
          function: { name: asStr(fn?.name), arguments: asStr(fn?.arguments) },
        },
      ],
    };
    sentRole = true;
    frames.push(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    );
  });
  frames.push(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: extracted.toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
    })}\n\n`,
  );
  if (usage) {
    frames.push(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [],
        usage,
      })}\n\n`,
    );
  }
  frames.push("data: [DONE]\n\n");
  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("content-type", "text/event-stream; charset=utf-8");
  return new Response(frames.join(""), { status: res.status, headers });
}

async function translateResponsesJsonToChatJson(
  res: Response,
  reqModel: string,
): Promise<Response> {
  const rawText = await res.text();
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    return translateResponsesSseToChatSse(
      new Response(rawText, { status: res.status, headers: res.headers }),
      reqModel,
    );
  }
  let parsed: Obj | null = null;
  try {
    parsed = asObj(JSON.parse(rawText));
  } catch {
    return new Response(rawText, { status: res.status, headers: res.headers });
  }
  if (!parsed || Array.isArray(parsed.choices)) {
    return new Response(rawText, { status: res.status, headers: res.headers });
  }
  const { content, reasoning, toolCalls } = extractResponsesOutputParts(parsed);
  const usage = responsesUsageToChatUsage(asObj(parsed.usage));
  const chatBody: Obj = {
    id: asStr(parsed.id) || `chatcmpl-resp-${randomUUID().slice(0, 8)}`,
    object: "chat.completion",
    model: asStr(parsed.model) || reqModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    ...(usage ? { usage } : {}),
  };
  const headers = new Headers(res.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(chatBody), { status: res.status, headers });
}

function mergeScannedUsage(cur: ScannedSseUsage | null, next: ScannedSseUsage): ScannedSseUsage {
  if (!cur) return next;
  const serverCompletionMs = next.serverCompletionMs ?? cur.serverCompletionMs ?? null;
  return {
    tokensIn: next.tokensIn ?? cur.tokensIn,
    tokensOut: next.tokensOut ?? cur.tokensOut,
    cachedIn: next.cachedIn ?? cur.cachedIn,
    cacheWriteIn: next.cacheWriteIn ?? cur.cacheWriteIn,
    reasoning: next.reasoning ?? cur.reasoning,
    costUsd: next.costUsd ?? cur.costUsd,
    ...(serverCompletionMs !== null ? { serverCompletionMs } : {}),
  };
}

function extractStopReason(frame: Obj): string | null {
  const choices = Array.isArray(frame.choices) ? frame.choices : [];
  const first = asObj(choices[0]);
  const fr = asStr(first?.finish_reason).trim();
  if (fr) return fr;
  const deltaStop = asStr(asObj(frame.delta)?.stop_reason).trim();
  if (deltaStop) return deltaStop;
  const respStatus = asStr(asObj(frame.response)?.status).trim();
  if (respStatus === "completed" || respStatus === "incomplete") return respStatus;
  return null;
}

function hasOutputDelta(frame: Obj): boolean {
  const choices = Array.isArray(frame.choices) ? frame.choices : [];
  const delta = asObj(asObj(choices[0])?.delta);
  if (delta) {
    if (typeof delta.content === "string" && delta.content.length > 0) return true;
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0)
      return true;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
  }
  return false;
}

/**
 * Creates an in-memory `fetch` interceptor passed to `createFxbot({ fetch })`.
 *
 * - Handles `GET .../models` directly from Thermite's `providerStore` (zero upstream call).
 * - Routes bridged requests targeting `https://thermy-bridge.thermite.internal/provider/<id>/...`
 *   through Control's `ProviderAuthCoordinator`, SSRF/redirect guards, persistent Anthropic
 *   Messages shim (preserving OAuth Bearer + thinking signatures), Responses API translation
 *   for `chatgpt_plan`/`grok_plan`/`openai_responses`, Vertex SA baseUrl + token resolution,
 *   `dailySpendCapUsd` enforcement, and real SSE/JSON usage telemetry (`role: "thermy"`).
 * - Stores ZERO real API keys or OAuth refresh tokens in `thermy_fxbot`.
 * - Enforces strict public-IP SSRF + redirect validation on any non-bridge outbound URL.
 */
export function createThermyLlmFetch(opts: ThermyLlmBridgeOptions): typeof fetch {
  const baseFetch = opts.baseFetch ?? globalThis.fetch;
  const now = opts.now ?? (() => Date.now());
  const anthTransportStore = new AsyncLocalStorage<{ transport: AnthTransport }>();
  const anthShims = new Map<string, AnthShimFetch>();
  const vertexTokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

  let trackedDayStartMs = Math.floor(now() / DAY_MS) * DAY_MS;
  let localDaySpendUsd = 0;

  const currentDayStartMs = () => Math.floor(now() / DAY_MS) * DAY_MS;
  const addLocalSpend = (costUsd: number | null) => {
    if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0) return;
    const dayStart = currentDayStartMs();
    if (dayStart !== trackedDayStartMs) {
      trackedDayStartMs = dayStart;
      localDaySpendUsd = 0;
    }
    localDaySpendUsd += costUsd;
  };

  const getLocalSpend = (dayStart: number): number => {
    if (dayStart !== trackedDayStartMs) {
      trackedDayStartMs = dayStart;
      localDaySpendUsd = 0;
    }
    return localDaySpendUsd;
  };

  const getAnthShim = (providerId: string, effort?: string): AnthShimFetch => {
    const key = `${providerId}:${effort ?? ""}`;
    const cached = anthShims.get(key);
    if (cached) return cached;
    if (anthShims.size >= MAX_CACHED_ANTH_SHIMS) {
      const oldest = anthShims.keys().next().value;
      if (oldest !== undefined) anthShims.delete(oldest);
    }
    const shim = createAnthropicMessagesFetch(
      async (url, init) => {
        const ctx = anthTransportStore.getStore();
        if (!ctx) {
          throw new ThermiteError("INTERNAL", "Anthropic transport context unavailable.");
        }
        return ctx.transport(String(url), init);
      },
      {
        ...(effort ? { effort } : {}),
        ...(opts.onLog ? { onError: opts.onLog } : {}),
      },
    );
    anthShims.set(key, shim);
    return shim;
  };

  const safeProviderFetch = async (
    rawUrl: string,
    reqInit: RequestInit,
    allowHttpLan: boolean,
  ): Promise<Response> => {
    const safeUrl = assertSafeProviderUrl(rawUrl, allowHttpLan);
    const dnsCheck = await verifySafeProviderHost(safeUrl, opts.resolveHost);
    if (!dnsCheck.ok) {
      throw new ThermiteError("INTERNAL", dnsCheck.error);
    }
    const res = await baseFetch(safeUrl, { ...reqInit, redirect: "manual" });
    return assertNoRedirectResponse(res);
  };

  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    const bridge = parseBridgeTarget(rawUrl);
    if (!bridge) {
      if (await opts.isOfflineMode?.()) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Outbound network request blocked while Offline Mode is enabled (${rawUrl}).`,
        );
      }
      // Any non-bridge outbound fetch (e.g. remote HTTP/SSE MCP server) must pass SSRF + redirect checks.
      const method = (init?.method ?? "GET").toUpperCase();
      if ((method === "GET" || method === "HEAD") && init?.body == null) {
        const flatHeaders: Record<string, string> = {};
        if (init?.headers) {
          new Headers(init.headers).forEach((v, k) => {
            flatHeaders[k] = v;
          });
        }
        const { response } = await fetchSafePublicHttps(rawUrl, {
          method,
          headers: flatHeaders,
          fetch: baseFetch,
          ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
          allowLoopback: false,
          ...(init?.signal ? { signal: init.signal } : {}),
        });
        return response;
      }
      const safeUrl = await assertSafePublicHttpsUrl(rawUrl, {
        allowLoopback: false,
        ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
      });
      const res = await baseFetch(safeUrl, { ...init, redirect: "manual" });
      return assertNoRedirectResponse(res);
    }

    const provider = await opts.providerStore.getProvider(bridge.providerId);
    if (!provider?.enabled) {
      throw new ThermiteError(
        "NOT_FOUND",
        `Thermy provider "${bridge.providerId}" is not configured or disabled.`,
      );
    }

    // Handle GET .../models locally from Thermite's providerStore + zero-network cache peek (zero upstream call, zero bogus telemetry).
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && MODELS_PATH_RE.test(bridge.suffix)) {
      const cachedModels = opts.providerModelCache?.peekModels(provider.id);
      const cachedById = new Map((cachedModels ?? []).map((m) => [m.id, m]));
      const modelIds = resolveProviderModelList(provider, cachedModels);
      return Response.json({
        object: "list",
        data: modelIds.map((id) => buildThermyModelListEntry(provider, id, cachedById.get(id))),
      });
    }

    // Enforce dailySpendCapUsd before issuing any billable model call.
    const capUsd = await opts.getDailySpendCapUsd?.();
    if (typeof capUsd === "number" && Number.isFinite(capUsd) && capUsd >= 0) {
      const dayStartMs = currentDayStartMs();
      let spentToday: number;
      if (opts.getDailySpendUsd) {
        await opts.llmStore?.flush().catch(() => undefined);
        spentToday = await opts.getDailySpendUsd(dayStartMs);
      } else {
        spentToday = getLocalSpend(dayStartMs);
      }
      if (spentToday >= capUsd) {
        throw new ThermiteError(
          "RATE_LIMITED",
          `Thermy daily spend cap ($${capUsd.toFixed(2)}) reached ($${spentToday.toFixed(4)} spent today).`,
        );
      }
    }

    const rawReqBody = decodeBodyText(init?.body);
    let parsedReqBody: Obj | null = null;
    if (rawReqBody) {
      try {
        parsedReqBody = asObj(JSON.parse(rawReqBody));
      } catch {
        parsedReqBody = null;
      }
    }
    const modelId =
      parsedReqBody && typeof parsedReqBody.model === "string" && parsedReqBody.model.trim()
        ? parsedReqBody.model.trim()
        : extractModelId(init);
    const nonceInfo = parsedReqBody
      ? extractAndStripThermyTurnNonce(parsedReqBody)
      : { nonce: undefined, stripped: false };
    const sessionMarkerInfo = parsedReqBody
      ? extractAndStripThermySessionMarker(parsedReqBody)
      : { sessionId: undefined, stripped: false };
    const turnOverride = nonceInfo.nonce ? opts.resolveTurnOverride?.(nonceInfo.nonce) : undefined;
    const isToolFreeCompaction =
      parsedReqBody !== null &&
      Array.isArray(parsedReqBody.messages) &&
      (!Array.isArray(parsedReqBody.tools) || parsedReqBody.tools.length === 0);
    const wireEffort = asStr(parsedReqBody?.reasoning_effort).trim() || undefined;
    const configuredEffort = (await opts.getEffort?.())?.trim() || undefined;
    const overrideEffort = turnOverride?.effort?.trim() || undefined;
    const resolvedEffort = turnOverride
      ? overrideEffort && overrideEffort !== "default"
        ? overrideEffort
        : configuredEffort
      : isToolFreeCompaction
        ? (wireEffort ?? "low")
        : (wireEffort ?? configuredEffort);
    const telemetryPurpose: ThermyTurnPurpose =
      turnOverride?.purpose ?? (isToolFreeCompaction ? "thermy_compact" : "thermy");

    let reqBodyModified = nonceInfo.stripped || sessionMarkerInfo.stripped;
    if (
      parsedReqBody &&
      typeof parsedReqBody.reasoning_effort === "string" &&
      !parsedReqBody.reasoning_effort.trim()
    ) {
      delete parsedReqBody.reasoning_effort;
      reqBodyModified = true;
    }
    const cachedModels = opts.providerModelCache?.peekModels(provider.id);
    const supportsReasoning = modelSupportsReasoningEffort(modelId, cachedModels);
    const isStandardOpenAiChat =
      provider.apiShape !== "anthropic_messages" &&
      !isResponsesProvider(provider) &&
      CHAT_COMPLETIONS_PATH_RE.test(bridge.suffix);
    if (
      parsedReqBody &&
      isStandardOpenAiChat &&
      resolvedEffort &&
      resolvedEffort !== "default" &&
      resolvedEffort !== "off" &&
      resolvedEffort !== "none" &&
      !parsedReqBody.reasoning_effort &&
      supportsReasoning
    ) {
      parsedReqBody.reasoning_effort = resolvedEffort;
      reqBodyModified = true;
    }
    const effectiveInit: RequestInit =
      parsedReqBody && reqBodyModified
        ? { ...init, body: JSON.stringify(parsedReqBody) }
        : { ...init };

    const startedAtMs = now();
    const requestId = `thermy_${randomUUID().slice(0, 16)}`;
    const allowHttpLan = provider.authKind === "local_http";

    const resolveCredentials = async (forceRefresh: boolean): Promise<ProviderCredentials> => {
      if (opts.authCoordinator) {
        return (await opts.authCoordinator.resolveFreshCredentials(provider, { forceRefresh }))
          .creds;
      }
      const creds = await opts.providerStore.resolveCredentials(provider.id);
      if (provider.authKind === "service_account" && creds.serviceAccount && !creds.accessToken) {
        const cached = vertexTokenCache.get(provider.id);
        if (!forceRefresh && cached && cached.expiresAt - 60_000 > now()) {
          return { ...creds, accessToken: cached.accessToken, expiresAt: cached.expiresAt };
        }
        const minted = await exchangeServiceAccountToken(creds.serviceAccount, {
          fetch: (u, i) => safeProviderFetch(String(u), i ?? {}, false),
          now,
        });
        vertexTokenCache.set(provider.id, minted);
        return { ...creds, accessToken: minted.accessToken, expiresAt: minted.expiresAt };
      }
      return creds;
    };

    const executeWithAuth = async (forceRefresh: boolean): Promise<Response> => {
      const creds = await resolveCredentials(forceRefresh);
      const realBase = resolveProviderBaseUrl(provider, creds);
      const token = creds.accessToken ?? creds.apiKey;
      const isGwOrPlan =
        provider.apiShape === "gateway" ||
        provider.authKind === "gateway" ||
        provider.authKind === "chatgpt_plan" ||
        provider.authKind === "grok_plan";
      const isOpenCodeGo = !isGwOrPlan && isOpenCodeGoProvider({ kind: provider.kind });
      const stabilizeOpenCodeGoSse = isOpenCodeGo && provider.apiShape === "openai_chat";
      const openCodeUserAgent = isOpenCodeGo
        ? formatOpenCodeGoUserAgent(THERMITE_VERSION)
        : undefined;
      const incomingHeaders = new Headers(init?.headers);
      const openCodeSessionRaw = isOpenCodeGo
        ? turnOverride?.sessionId?.trim() ||
          sessionMarkerInfo.sessionId?.trim() ||
          (await opts.getSessionId?.())?.trim() ||
          incomingHeaders.get("x-session-id")?.trim() ||
          incomingHeaders.get("session-id")?.trim() ||
          (nonceInfo.nonce ? `thermy-${nonceInfo.nonce}` : "") ||
          requestId
        : undefined;
      const applyOpenCodeGoHeaders = (headers: Headers): void => {
        if (!isOpenCodeGo) return;
        if (openCodeSessionRaw && !headers.has(OPENCODE_GO_SESSION_HEADER)) {
          headers.set(OPENCODE_GO_SESSION_HEADER, formatOpenCodeSessionId(openCodeSessionRaw));
        }
        if (openCodeUserAgent && !headers.has("user-agent")) {
          headers.set("user-agent", openCodeUserAgent);
        }
      };

      const buildBaseHeaders = (includeAuth: boolean): Headers => {
        const headers = new Headers(init?.headers);
        headers.delete("authorization");
        headers.delete("x-api-key");
        for (const [k, v] of Object.entries(provider.headers)) {
          headers.set(k, v);
        }
        if (!includeAuth) return headers;
        if (provider.apiShape === "anthropic_messages") {
          if (creds.apiKey) {
            headers.set("x-api-key", creds.apiKey);
          } else if (creds.accessToken) {
            headers.set("authorization", `Bearer ${creds.accessToken}`);
          }
          if (!headers.has("anthropic-version")) {
            headers.set("anthropic-version", "2023-06-01");
          }
        } else if (provider.authKind === "chatgpt_plan") {
          if (token) headers.set("authorization", `Bearer ${token}`);
          const acct = creds.accountId?.trim() || extractChatgptAccountId(token);
          if (acct) headers.set("chatgpt-account-id", acct);
          if (!headers.has("openai-beta")) headers.set("OpenAI-Beta", "responses=experimental");
          if (!headers.has("originator")) headers.set("originator", "codex_cli_rs");
        } else if (provider.authKind === "grok_plan") {
          if (token) headers.set("authorization", `Bearer ${token}`);
          const uid = creds.accountId?.trim() || extractGrokUserId(token);
          if (uid) {
            headers.set("x-grok-user-id", uid);
            headers.set("x-userid", uid);
          }
        } else if (token) {
          headers.set("authorization", `Bearer ${token}`);
        }
        applyOpenCodeGoHeaders(headers);
        return headers;
      };

      if (provider.apiShape === "anthropic_messages") {
        // Persist ONE shim instance per (providerId, effort) so thinking signatures survive turns,
        // and apply real auth headers inside the inner transport so OAuth Bearer is never rewritten to x-api-key.
        const shim = getAnthShim(provider.id, resolvedEffort);
        const shimHeaders = buildBaseHeaders(false);
        if (reqBodyModified) shimHeaders.delete("content-length");
        const targetUrl = `${realBase}${bridge.suffix}`;
        const transport: AnthTransport = async (u, i) => {
          const finalHeaders = new Headers(i.headers);
          finalHeaders.delete("authorization");
          finalHeaders.delete("x-api-key");
          for (const [k, v] of Object.entries(provider.headers)) {
            finalHeaders.set(k, v);
          }
          if (creds.apiKey) {
            finalHeaders.set("x-api-key", creds.apiKey);
          } else if (creds.accessToken) {
            finalHeaders.set("authorization", `Bearer ${creds.accessToken}`);
          }
          if (!finalHeaders.has("anthropic-version")) {
            finalHeaders.set("anthropic-version", "2023-06-01");
          }
          applyOpenCodeGoHeaders(finalHeaders);
          return safeProviderFetch(u, { ...i, headers: finalHeaders }, allowHttpLan);
        };
        return anthTransportStore.run({ transport }, () =>
          shim(targetUrl, { ...effectiveInit, headers: shimHeaders }),
        );
      }

      if (isResponsesProvider(provider) && CHAT_COMPLETIONS_PATH_RE.test(bridge.suffix)) {
        const parsedBody = parsedReqBody;
        if (parsedBody) {
          const isChatgptPlan = provider.authKind === "chatgpt_plan";
          const isGrokPlan = provider.authKind === "grok_plan";
          const wantsStream = parsedBody.stream !== false;
          const translatedBody = translateChatToResponsesReq(parsedBody, resolvedEffort, {
            isChatgptPlan,
            isGrokPlan,
            supportsReasoning,
          });
          const headers = buildBaseHeaders(true);
          headers.delete("content-length");
          headers.set("content-type", "application/json");
          if (wantsStream) headers.set("accept", "text/event-stream");
          const respUrl = `${realBase}/responses`;
          const upstream = await safeProviderFetch(
            respUrl,
            { ...effectiveInit, method: "POST", headers, body: JSON.stringify(translatedBody) },
            allowHttpLan,
          );
          if (!upstream.ok) return upstream;
          const ct = upstream.headers.get("content-type") ?? "";
          if (wantsStream) {
            if (/application\/json/i.test(ct)) {
              return translateResponsesJsonToChatSse(upstream, modelId, now);
            }
            return translateResponsesSseToChatSse(upstream, modelId, now);
          }
          if (/text\/event-stream/i.test(ct)) {
            return translateResponsesSseToChatSse(upstream, modelId, now);
          }
          return translateResponsesJsonToChatJson(upstream, modelId);
        }
      }

      const headers = buildBaseHeaders(true);
      if (reqBodyModified) headers.delete("content-length");
      const targetUrl = `${realBase}${bridge.suffix}`;
      const res = await safeProviderFetch(targetUrl, { ...effectiveInit, headers }, allowHttpLan);
      return stabilizeOpenCodeGoSse ? stabilizeOpenCodeGoSseStream(res) : res;
    };

    const emitTelemetry = (params: {
      httpStatus: number | null;
      retryAttempt: number;
      ttftMs: number | null;
      durationMs: number;
      usage: ScannedSseUsage | null;
      stopReason: string | null;
      errorMessage: string | null;
      responseBody?: Record<string, unknown> | null;
    }) => {
      const tokensIn = Math.max(0, Math.round(params.usage?.tokensIn ?? 0));
      const tokensOut = Math.max(0, Math.round(params.usage?.tokensOut ?? 0));
      const cacheReadTokens = Math.max(0, Math.round(params.usage?.cachedIn ?? 0));
      const cacheWriteTokens = Math.max(0, Math.round(params.usage?.cacheWriteIn ?? 0));
      const reasoningTokens = Math.max(0, Math.round(params.usage?.reasoning ?? 0));
      const costUsd = resolveEffectiveModelCostUsd({
        reportedCostUsd: params.usage?.costUsd ?? null,
        modelId,
        authKind: provider.authKind,
        apiShape: provider.apiShape,
        tokensIn,
        tokensOut,
        cacheReadTokens,
        cacheWriteTokens,
        modelSubscriptionCostWithApiPricing: true,
      });
      addLocalSpend(costUsd);
      opts.llmStore?.record({
        requestId,
        runId: "thermy",
        role: "thermy",
        sessionId: "thermy",
        providerId: provider.id,
        modelId,
        apiShape: provider.apiShape,
        purpose: telemetryPurpose,
        retryAttempt: params.retryAttempt,
        httpStatus: params.httpStatus,
        startedAtMs,
        ttftMs: params.ttftMs,
        durationMs: Math.max(0, Math.round(params.durationMs)),
        ...(params.usage?.serverCompletionMs !== undefined
          ? { serverCompletionMs: params.usage.serverCompletionMs }
          : {}),
        tokensIn,
        tokensOut,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        costUsd,
        stopReason: params.stopReason,
        errorMessage: params.errorMessage,
        requestBody: parsedReqBody,
        responseBody: params.responseBody ?? null,
      });
    };

    let response: Response;
    let retryAttempt = 0;
    try {
      response = await executeWithAuth(false);
      if (
        (response.status === 401 || response.status === 403) &&
        opts.authCoordinator &&
        provider.authKind !== "api_key"
      ) {
        retryAttempt = 1;
        await response.body?.cancel().catch(() => undefined);
        response = await executeWithAuth(true);
      }
      if (response.ok) {
        await opts.authCoordinator?.recordSuccess(provider.id).catch(() => undefined);
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await opts.authCoordinator?.recordFailure(provider.id, err).catch(() => undefined);
      emitTelemetry({
        httpStatus: null,
        retryAttempt,
        ttftMs: null,
        durationMs: now() - startedAtMs,
        usage: null,
        stopReason: null,
        errorMessage,
        responseBody: { error: errorMessage },
      });
      throw err;
    }

    if (!response.ok) {
      emitTelemetry({
        httpStatus: response.status,
        retryAttempt,
        ttftMs: null,
        durationMs: now() - startedAtMs,
        usage: null,
        stopReason: null,
        errorMessage: `HTTP ${response.status}`,
        responseBody: { error: `HTTP ${response.status}` },
      });
      return response;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (/text\/event-stream/i.test(contentType) && response.body) {
      let scanned: ScannedSseUsage | null = null;
      let ttftMs: number | null = null;
      let stopReason: string | null = null;
      let recordedOnce = false;
      let cancelled = false;
      let sawDone = false;
      let doneFallbackTimer: ReturnType<typeof setTimeout> | null = null;

      // Bounded response reassembly so Token & LLM Request Analytics / Explorer can inspect Thermy turns.
      const sseDec = new TextDecoder();
      const capEnc = new TextEncoder();
      let sseLineBuf = "";
      let capturedText = "";
      let capturedReasoning = "";
      let capturedBytes = 0;
      let captureTruncated = false;
      const capturedTools = new Map<string, { id: string; name: string; arguments: string }>();

      const takeBounded = (delta: string): string => {
        if (!delta) return "";
        const rem = MAX_THERMY_RESPONSE_CAPTURE_BYTES - capturedBytes;
        if (rem <= 0) {
          captureTruncated = true;
          return "";
        }
        const bytes = capEnc.encode(delta);
        if (bytes.byteLength <= rem) {
          capturedBytes += bytes.byteLength;
          return delta;
        }
        captureTruncated = true;
        capturedBytes = MAX_THERMY_RESPONSE_CAPTURE_BYTES;
        return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, rem));
      };

      const buildSseResponseBody = (): Record<string, unknown> | null => {
        const toolCalls = [...capturedTools.values()];
        if (!capturedText && !capturedReasoning && toolCalls.length === 0 && !scanned) return null;
        return {
          ...(capturedText ? { text: capturedText } : {}),
          ...(capturedReasoning ? { reasoning: capturedReasoning } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(scanned ? { usage: scanned } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(captureTruncated ? { truncated: true } : {}),
        };
      };

      const clearDoneTimer = () => {
        if (doneFallbackTimer) {
          clearTimeout(doneFallbackTimer);
          doneFallbackTimer = null;
        }
      };

      const finish = (errorMessage: string | null = null) => {
        if (recordedOnce) return;
        recordedOnce = true;
        clearDoneTimer();
        emitTelemetry({
          httpStatus: response.status,
          retryAttempt,
          ttftMs,
          durationMs: now() - startedAtMs,
          usage: scanned,
          stopReason,
          errorMessage,
          responseBody: buildSseResponseBody(),
        });
      };

      const handleSseFrame = (frame: Obj) => {
        if (ttftMs === null && hasOutputDelta(frame)) {
          ttftMs = Math.max(0, now() - startedAtMs);
        }
        const choices = Array.isArray(frame.choices) ? frame.choices : [];
        const delta = asObj(asObj(choices[0])?.delta);
        if (delta) {
          const content = asStr(delta.content);
          if (content) capturedText += takeBounded(content);
          const reasoning = asStr(delta.reasoning_content) || asStr(delta.reasoning);
          if (reasoning) capturedReasoning += takeBounded(reasoning);
          if (Array.isArray(delta.tool_calls)) {
            for (const rawTc of delta.tool_calls) {
              const tc = asObj(rawTc);
              if (!tc) continue;
              const fn = asObj(tc.function);
              const idx = typeof tc.index === "number" ? tc.index : capturedTools.size;
              const key = `idx:${idx}`;
              const prev = capturedTools.get(key) ?? { id: "", name: "", arguments: "" };
              if (asStr(tc.id)) prev.id = asStr(tc.id);
              if (asStr(fn?.name)) prev.name = asStr(fn?.name);
              if (typeof fn?.arguments === "string" && fn.arguments) {
                prev.arguments += takeBounded(fn.arguments);
              }
              capturedTools.set(key, prev);
            }
          }
        }
        const sr = extractStopReason(frame);
        if (sr) stopReason = sr;
        const u =
          asObj(frame.usage) ??
          asObj(asObj(frame.message)?.usage) ??
          asObj(asObj(frame.response)?.usage);
        const serverCompletionMs = extractServerCompletionMs(frame);
        if (u || serverCompletionMs !== null) {
          const base: ScannedSseUsage = u
            ? extractUsageObject(u)
            : {
                tokensIn: null,
                tokensOut: null,
                cachedIn: null,
                cacheWriteIn: null,
                reasoning: null,
                costUsd: null,
              };
          scanned = mergeScannedUsage(
            scanned,
            serverCompletionMs !== null ? { ...base, serverCompletionMs } : base,
          );
        }
      };

      const parseSseLine = (line: string) => {
        const raw = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!raw) return;
        if (raw === "[DONE]") {
          sawDone = true;
          return;
        }
        try {
          const parsed = asObj(JSON.parse(raw));
          if (parsed) handleSseFrame(parsed);
        } catch {
          // Ignore malformed/non-JSON SSE data frames.
        }
      };

      const pushSseChunk = (chunk: Uint8Array) => {
        const lines = (sseLineBuf + sseDec.decode(chunk, { stream: true })).split(/\r?\n/);
        sseLineBuf = lines.pop() ?? "";
        for (const l of lines) parseSseLine(l);
      };

      const flushSseLines = () => {
        const tail = sseLineBuf + sseDec.decode();
        sseLineBuf = "";
        if (tail) parseSseLine(tail);
      };

      const tee = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctrl) {
          try {
            pushSseChunk(chunk);
          } catch {
            // Never disrupt streaming output on SSE usage parse failure.
          }
          if (!cancelled) {
            try {
              ctrl.enqueue(chunk);
            } catch (err) {
              if (!isControllerClosedError(err)) throw err;
              cancelled = true;
            }
          }
          // Record immediately on `data: [DONE]` because libfx stops reading at `[DONE]`
          // on long-lived agents without waiting for HTTP/2 EOF or calling cancel().
          if (sawDone && !recordedOnce) {
            finish(null);
          } else if (
            !recordedOnce &&
            scanned !== null &&
            stopReason !== null &&
            !doneFallbackTimer
          ) {
            doneFallbackTimer = setTimeout(() => {
              finish(null);
            }, SSE_DONE_FALLBACK_MS);
            doneFallbackTimer.unref?.();
          }
        },
        flush() {
          try {
            flushSseLines();
          } catch {
            // Ignore trailing SSE frame parse errors.
          }
          finish(null);
        },
        cancel() {
          cancelled = true;
          finish(null);
        },
      });

      return new Response(response.body.pipeThrough(tee), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    // Non-streaming JSON response: extract usage, stop_reason & body immediately and preserve body for caller.
    if (/application\/json/i.test(contentType)) {
      const bodyText = await response.text();
      let usage: ScannedSseUsage | null = null;
      let stopReason: string | null = null;
      let responseBody: Record<string, unknown> | null = null;
      try {
        const parsed = asObj(JSON.parse(bodyText));
        if (parsed) {
          const u = asObj(parsed.usage);
          if (u) usage = extractUsageObject(u);
          stopReason = extractStopReason(parsed);
          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          const msg = asObj(asObj(choices[0])?.message);
          if (msg) {
            const text = asStr(msg.content);
            const toolCalls = Array.isArray(msg.tool_calls)
              ? msg.tool_calls
                  .map((rawTc) => {
                    const tc = asObj(rawTc);
                    const fn = asObj(tc?.function);
                    return fn
                      ? {
                          id: asStr(tc?.id),
                          name: asStr(fn.name),
                          arguments:
                            typeof fn.arguments === "string"
                              ? fn.arguments
                              : JSON.stringify(fn.arguments ?? {}),
                        }
                      : null;
                  })
                  .filter(Boolean)
              : [];
            responseBody = {
              ...(text ? { text } : {}),
              ...(toolCalls.length > 0 ? { toolCalls } : {}),
              ...(usage ? { usage } : {}),
              ...(stopReason ? { stopReason } : {}),
            };
          } else {
            responseBody = parsed;
          }
        }
      } catch {
        // Non-JSON or malformed JSON body: leave usage null.
      }
      const durationMs = Math.max(0, now() - startedAtMs);
      emitTelemetry({
        httpStatus: response.status,
        retryAttempt,
        ttftMs: durationMs,
        durationMs,
        usage,
        stopReason,
        errorMessage: null,
        responseBody,
      });
      return new Response(bodyText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    const durationMs = Math.max(0, now() - startedAtMs);
    emitTelemetry({
      httpStatus: response.status,
      retryAttempt,
      ttftMs: null,
      durationMs,
      usage: null,
      stopReason: null,
      errorMessage: null,
      responseBody: null,
    });
    return response;
  };
}
