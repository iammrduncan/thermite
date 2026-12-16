import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

type MockProviderExt = Record<string, unknown> & {
  id: string;
  kind: string;
  name: string;
  authKind: string;
  apiShape: string;
  baseUrl: string | null;
  defaultModel?: string;
  defaultEffort?: string;
  modelIds?: string[];
  enabled: boolean;
  isDefault: boolean;
  hasSecret: boolean;
  authStatus?: "valid" | "refreshable" | "expiring" | "expired" | "reauth_required" | "none";
  tokenExpiresAt?: string;
  canRefresh?: boolean;
  authError?: string;
  authCheckedAt?: string;
  createdAt: string;
  updatedAt: string;
};

type SignInSession = {
  id: string;
  kind: string;
  providerId?: string;
  way: "device" | "redirect" | "paste";
  expiresAt: number;
};

const activeSignIns = new Map<string, SignInSession>();

function isoOffset(minsAgo: number): string {
  return new Date(Date.now() - minsAgo * 60_000).toISOString();
}

function isoAhead(hoursAhead: number): string {
  return new Date(Date.now() + hoursAhead * 3_600_000).toISOString();
}

function buildSeededProviders(preset: string): MockProviderExt[] {
  const isExpiredPreset = preset !== "refreshable" && preset !== "all-healthy";
  const isRefreshablePreset = preset === "refreshable";

  const chatgpt: MockProviderExt = {
    id: "prov_chatgpt",
    kind: "openai-chatgpt",
    name: "ChatGPT Plan",
    authKind: "chatgpt_plan",
    apiShape: "plan",
    baseUrl: null,
    defaultModel: "gpt-5.4",
    defaultEffort: "high",
    modelIds: ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2"],
    enabled: true,
    isDefault: true,
    hasSecret: true,
    authStatus: isExpiredPreset
      ? "reauth_required"
      : isRefreshablePreset
        ? "refreshable"
        : "valid",
    tokenExpiresAt: isExpiredPreset
      ? isoOffset(95)
      : isRefreshablePreset
        ? isoOffset(12)
        : isoAhead(18),
    canRefresh: !isExpiredPreset,
    ...(isExpiredPreset
      ? {
          authError:
            "ChatGPT token refresh failed (HTTP 400: invalid_grant) — sign in again to restore model access.",
          authCheckedAt: isoOffset(4),
        }
      : { authCheckedAt: isoOffset(2) }),
    createdAt: isoOffset(4_320),
    updatedAt: isoOffset(15),
  };

  const grok: MockProviderExt = {
    id: "prov_grok",
    kind: "grok",
    name: "Grok Plan",
    authKind: "grok_plan",
    apiShape: "plan",
    baseUrl: null,
    defaultModel: "grok-4",
    modelIds: ["grok-4", "grok-3"],
    enabled: true,
    isDefault: false,
    hasSecret: true,
    authStatus: "valid",
    tokenExpiresAt: isoAhead(22),
    canRefresh: true,
    authCheckedAt: isoOffset(8),
    createdAt: isoOffset(2_880),
    updatedAt: isoOffset(30),
  };

  const anthropic: MockProviderExt = {
    id: "prov_anthropic",
    kind: "anthropic",
    name: "Anthropic",
    authKind: "api_key",
    apiShape: "anthropic_messages",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-6",
    modelIds: ["claude-opus-4-6", "claude-sonnet-4-6"],
    enabled: true,
    isDefault: false,
    hasSecret: true,
    authStatus: isExpiredPreset ? "reauth_required" : "valid",
    canRefresh: false,
    ...(isExpiredPreset
      ? {
          authError: "HTTP 401: invalid x-api-key. Update the sealed API key to restore access.",
          authCheckedAt: isoOffset(6),
        }
      : { authCheckedAt: isoOffset(5) }),
    createdAt: isoOffset(4_320),
    updatedAt: isoOffset(120),
  };

  const local: MockProviderExt = {
    id: "prov_local",
    kind: "llamacpp",
    name: "llama.cpp (Local)",
    authKind: "local_http",
    apiShape: "openai_chat",
    baseUrl: "http://127.0.0.1:8080/v1",
    defaultModel: "qwen3-coder-32b",
    modelIds: ["qwen3-coder-32b", "deepseek-r1-distill-32b"],
    enabled: true,
    isDefault: false,
    hasSecret: false,
    authStatus: "none",
    canRefresh: false,
    createdAt: isoOffset(1_440),
    updatedAt: isoOffset(60),
  };

  return [chatgpt, grok, anthropic, local];
}

function seedStateObject(
  state: Record<string, unknown>,
  scenario: string,
  toggles: Readonly<Record<string, string>>,
): void {
  activeSignIns.clear();
  if (scenario === "fresh-install") return;
  const preset = String(toggles.authPreset ?? "expired-and-rejected");

  (state as unknown as { providers: MockProviderExt[] }).providers = buildSeededProviders(preset);

  // Ensure catalog includes openai-chatgpt & grok with signIn metadata for DeviceCodePanel.
  const catalog = (state as unknown as { providerCatalog: Array<Record<string, unknown>> })
    .providerCatalog;
  if (Array.isArray(catalog)) {
    const ensureEntry = (entry: Record<string, unknown>) => {
      const idx = catalog.findIndex((c) => c.id === entry.id);
      if (idx >= 0) catalog[idx] = { ...catalog[idx], ...entry };
      else catalog.unshift(entry);
    };
    ensureEntry({
      id: "openai-chatgpt",
      name: "ChatGPT Plan",
      about: "Use your ChatGPT Plus/Pro/Team subscription via device-code sign-in.",
      group: "sign-in",
      connect: "device",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      models: "list",
      order: 1,
      signIn: true,
      defaultModels: ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2"],
    });
    ensureEntry({
      id: "grok",
      name: "Grok Plan",
      about: "Use your Grok subscription via device-code sign-in.",
      group: "sign-in",
      connect: "device",
      authKind: "grok_plan",
      apiShape: "plan",
      models: "list",
      order: 2,
      signIn: true,
      defaultModels: ["grok-4", "grok-3"],
    });
  }

  // Seed a paused run blocked on provider_auth for Tab 3.
  const runs = state.runs as unknown as Record<string, Record<string, unknown>>;
  runs.run_auth_paused_demo = {
    runId: "run_auth_paused_demo",
    campaignId: "camp_auth_paused_demo",
    campaignName: "kernel-sm80-qualify",
    mode: "goal",
    status: "paused",
    live: false,
    createdAt: isoOffset(180),
    gitOnChampion: "none",
    attemptsCount: 6,
    promotedCount: 2,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 1,
    assignedMachineName: "gpu-node-a",
    assignedDeviceLabel: "NVIDIA H100 80GB",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: "Paused · 2 / 4 goals met",
    hasRepository: true,
    gitMode: "internal_mirror",
    config: {
      mode: "goal",
      live: false,
      models: {
        default: { providerId: "prov_chatgpt", providerKind: "openai-chatgpt", modelId: "gpt-5.4" },
      },
      gitPolicy: { onChampion: "none" },
    },
    infraCrashStreak: 0,
    lanes: [],
    directives: [],
    usage: {
      calls: 19,
      inputTokens: 92_400,
      outputTokens: 11_200,
      cacheReadTokens: 54_000,
      cacheWriteTokens: 2_100,
      costUsd: 0,
    },
  };

  const needs = (state as unknown as { needs: Array<Record<string, unknown>> }).needs;
  if (Array.isArray(needs)) {
    const filtered = needs.filter((n) => n.needId !== "need_auth_expired_demo");
    filtered.unshift({
      needId: "need_auth_expired_demo",
      runId: "run_auth_paused_demo",
      kind: "model_error",
      status: "open",
      summary:
        "Provider auth failed for ChatGPT Plan (ChatGPT token refresh failed with HTTP 400: invalid_grant). Sign in again in Setup, then resume.",
      createdAt: isoOffset(4),
      scope: { runId: "run_auth_paused_demo" },
    });
    (state as unknown as { needs: Array<Record<string, unknown>> }).needs = filtered;
  }

  const eventsByRun = (
    state as unknown as { eventsByRun?: Record<string, Array<Record<string, unknown>>> }
  ).eventsByRun;
  if (eventsByRun) {
    eventsByRun.run_auth_paused_demo = [
      {
        seq: 1,
        runId: "run_auth_paused_demo",
        type: "run.status_changed",
        at: isoOffset(4),
        payload: { status: "paused", reason: "provider_auth" },
      },
    ];
  }

  // Avoid spurious 404 console errors from unserved plugin UI bundles in isolated mockups.
  const plugins = (state as unknown as { plugins?: Array<{ uiEntry?: string }> }).plugins;
  if (Array.isArray(plugins)) {
    for (const p of plugins) {
      if (p.uiEntry) delete p.uiEntry;
    }
  }
  state.__providerAuthSeedKey = `${scenario}:${preset}`;
}

function seedState(ctx: MockupPhaseRuntimeContext): void {
  const state = ctx.controller.getState() as unknown as Record<string, unknown>;
  const key = `${ctx.scenario}:${String(ctx.toggles.authPreset ?? "expired-and-rejected")}`;
  if (state.__providerAuthSeedKey === key) return;
  seedStateObject(state, ctx.scenario, ctx.toggles);
}

function healProvider(
  providers: MockProviderExt[],
  providerId: string,
  extra?: Partial<MockProviderExt>,
): MockProviderExt | null {
  const idx = providers.findIndex((p) => p.id === providerId);
  if (idx < 0) return null;
  const cur = providers[idx];
  if (!cur) return null;
  const { authError: _drop, ...rest } = cur;
  const next: MockProviderExt = {
    ...rest,
    hasSecret: true,
    authStatus: "valid",
    authCheckedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...extra,
  };
  providers[idx] = next;
  return next;
}

const mock: MockupPhaseMockModule = {
  installRuntime(ctx) {
    seedState(ctx);
    return undefined;
  },
  resetRuntime(ctx) {
    const state = ctx.controller.getState() as unknown as Record<string, unknown>;
    delete state.__providerAuthSeedKey;
    seedState(ctx);
  },
  createRouteOverrides(toggles) {
    const preset = String(toggles?.authPreset ?? "expired-and-rejected");
    return [
      (ctx) => {
        const rawState = ctx.state as unknown as Record<string, unknown>;
        const scenario =
          Array.isArray(ctx.state.providers) &&
          ctx.state.providers.length === 0 &&
          Object.keys(ctx.state.runs).length === 0
            ? "fresh-install"
            : "active-lab";
        const key = `${scenario}:${preset}`;
        if (rawState.__providerAuthSeedKey !== key) {
          seedStateObject(rawState, scenario, { authPreset: preset });
        }
        const providers = ctx.state.providers as unknown as MockProviderExt[];

        if (ctx.method === "POST" && ctx.pathname === "/v1/providers/signin/start") {
          const body = (ctx.body ?? {}) as {
            kind?: string;
            providerId?: string;
            way?: "device" | "redirect" | "paste";
          };
          const kind = String(body.kind ?? "openai-chatgpt");
          const way = body.way ?? "device";
          const id = `si_mock_${Date.now().toString(36)}`;
          const expiresAt = Date.now() + 10 * 60_000;
          activeSignIns.set(id, { id, kind, providerId: body.providerId, way, expiresAt });
          const isGrok = kind === "grok";
          const verificationUrl = isGrok
            ? "https://accounts.x.ai/device"
            : "https://auth.openai.com/codex/device";
          return {
            body: {
              signIn: {
                id,
                kind,
                way,
                expiresAt,
                intervalMs: 4000,
                supportsPasteFallback: true,
                supportsDeviceFallback: way === "paste",
                ...(way === "device"
                  ? {
                      userCode: isGrok ? "GROK-4829" : "WXYZ-7890",
                      verificationUrl,
                      url: verificationUrl,
                    }
                  : {
                      url: `${verificationUrl}?response_type=code&client_id=mock_client`,
                    }),
              },
            },
          };
        }

        const pollMatch =
          ctx.method === "GET" ? /^\/v1\/providers\/signin\/([^/]+)$/.exec(ctx.pathname) : null;
        if (pollMatch) {
          const sid = decodeURIComponent(pollMatch[1] ?? "");
          const sess = activeSignIns.get(sid);
          if (!sess) {
            return {
              status: 404,
              body: { error: { code: "NOT_FOUND", message: "Sign-in session not found." } },
            };
          }
          return { body: { status: "pending" } };
        }

        const finishMatch =
          ctx.method === "POST"
            ? /^\/v1\/providers\/signin\/([^/]+)\/finish$/.exec(ctx.pathname)
            : null;
        if (finishMatch) {
          const sid = decodeURIComponent(finishMatch[1] ?? "");
          const sess = activeSignIns.get(sid);
          if (!sess) {
            return {
              status: 404,
              body: { error: { code: "NOT_FOUND", message: "Sign-in session not found." } },
            };
          }
          activeSignIns.delete(sid);
          const targetId =
            sess.providerId ?? providers.find((p) => p.kind === sess.kind)?.id ?? "prov_chatgpt";
          const updated = healProvider(providers, targetId, {
            canRefresh: true,
            tokenExpiresAt: isoAhead(24),
          });
          if (!updated) {
            return {
              status: 404,
              body: { error: { code: "NOT_FOUND", message: `Provider "${targetId}" not found.` } },
            };
          }
          return { body: { status: "done", provider: updated } };
        }

        const cancelMatch =
          ctx.method === "DELETE" ? /^\/v1\/providers\/signin\/([^/]+)$/.exec(ctx.pathname) : null;
        if (cancelMatch) {
          const sid = decodeURIComponent(cancelMatch[1] ?? "");
          activeSignIns.delete(sid);
          return { body: { cancelled: true } };
        }

        const credMatch =
          ctx.method === "PATCH"
            ? /^\/v1\/providers\/([^/]+)\/credentials$/.exec(ctx.pathname)
            : null;
        if (credMatch) {
          const pid = decodeURIComponent(credMatch[1] ?? "");
          const updated = healProvider(providers, pid);
          if (!updated) {
            return {
              status: 404,
              body: { error: { code: "NOT_FOUND", message: `Provider "${pid}" not found.` } },
            };
          }
          return { body: { provider: updated } };
        }

        if (ctx.method === "POST" && ctx.pathname === "/v1/providers/test") {
          const body = (ctx.body ?? {}) as { providerId?: string };
          const pid = body.providerId ? String(body.providerId) : "";
          const cur = providers.find((p) => p.id === pid);
          if (cur?.authStatus === "reauth_required") {
            return {
              body: {
                ok: false,
                latencyMs: 142,
                error: cur.authError ?? "HTTP 401: Unauthorized",
                authStatus: "reauth_required",
              },
            };
          }
          if (cur?.authStatus === "refreshable") {
            healProvider(providers, cur.id, { canRefresh: true, tokenExpiresAt: isoAhead(24) });
            return {
              body: {
                ok: true,
                latencyMs: 184,
                refreshed: true,
                authStatus: "valid",
                models: (cur.modelIds ?? ["gpt-5.4"]).map((id) => ({ id })),
              },
            };
          }
          return {
            body: {
              ok: true,
              latencyMs: 96,
              authStatus: cur?.hasSecret ? "valid" : "none",
              models: (cur?.modelIds ?? ["default-model"]).map((id) => ({ id })),
            },
          };
        }

        return null;
      },
    ];
  },
};

export default mock;
