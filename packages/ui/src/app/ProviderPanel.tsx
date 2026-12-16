import {
  DeviceCodePanel,
  ProviderCatalog,
  type ProviderCatalogEntry,
  type ProviderConnectPayload,
} from "@iammrduncan/magnesium/providers";
import { useEffect, useRef, useState } from "react";
import * as Api from "./api.ts";

type Props = {
  catalog: readonly ProviderCatalogEntry[] | null;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onConnected: (p: Api.ProviderRecord) => void | Promise<void>;
};

type SignInWay = "device" | "redirect" | "paste";
type SignInReq = { seq: number; way?: SignInWay };

export function ProviderSignInFlow({
  entry,
  providerId,
  providerName,
  autoStart: autoStartOverride,
  onConnected,
}: {
  entry: ProviderCatalogEntry;
  providerId?: string;
  providerName?: string;
  autoStart?: boolean;
  onConnected: (p: Api.ProviderRecord) => void | Promise<void>;
}) {
  const autoStart = autoStartOverride ?? (entry.connect === "device" || Boolean(providerId));
  const [req, setReq] = useState<SignInReq>(() => ({ seq: autoStart ? 1 : 0 }));
  const [signIn, setSignIn] = useState<Api.ProviderSignInState | null>(null);
  const [loading, setLoading] = useState(autoStart);
  const [error, setError] = useState("");

  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const settledRef = useRef(false);
  const finishingRef = useRef(false);
  const activeSessionIdRef = useRef<string | null>(null);
  const stopPollRef = useRef<(() => void) | null>(null);

  const launch = (way?: SignInWay) => {
    setError("");
    setSignIn(null);
    setLoading(true);
    setReq((prev) => ({ seq: prev.seq + 1, ...(way ? { way } : {}) }));
  };

  useEffect(() => {
    if (req.seq === 0) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeId: string | null = null;
    settledRef.current = false;
    finishingRef.current = false;
    activeSessionIdRef.current = null;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    stopPollRef.current = clearTimer;

    const cancelActive = () => {
      if (activeId && !settledRef.current) {
        const id = activeId;
        activeId = null;
        void Api.cancelProviderSignIn(id).catch(() => {});
      }
    };

    const schedulePoll = (id: string, delayMs: number, expiresAt: number) => {
      if (cancelled || settledRef.current) return;
      if (Date.now() >= expiresAt + 5000) return;
      clearTimer();
      timer = setTimeout(
        () => {
          timer = undefined;
          void poll(id, delayMs, expiresAt);
        },
        Math.max(1000, delayMs),
      );
    };

    const poll = async (id: string, delayMs: number, expiresAt: number) => {
      if (cancelled || settledRef.current) return;
      try {
        const res = await Api.pollProviderSignIn(id);
        if (cancelled || settledRef.current) return;
        if (res.status === "done" && res.provider) {
          settledRef.current = true;
          activeId = null;
          activeSessionIdRef.current = null;
          clearTimer();
          await onConnectedRef.current(res.provider);
          return;
        }
        if (res.status === "error") {
          if (finishingRef.current) return;
          activeId = null;
          clearTimer();
          setError(res.error || "Sign-in failed.");
          return;
        }
        const nextDelay = res.signIn?.intervalMs ?? delayMs;
        const nextExpires = res.signIn?.expiresAt ?? expiresAt;
        schedulePoll(id, nextDelay, nextExpires);
      } catch (err) {
        if (cancelled || settledRef.current || finishingRef.current) return;
        clearTimer();
        setError(Api.errMsg(err));
      }
    };

    void (async () => {
      try {
        const { signIn: started } = await Api.startProviderSignIn({
          kind: entry.id,
          ...(providerId ? { providerId } : {}),
          name: providerName ?? entry.name,
          callbackOrigin: window.location.origin,
          ...(req.way ? { way: req.way } : {}),
        });
        if (cancelled) {
          void Api.cancelProviderSignIn(started.id).catch(() => {});
          return;
        }
        activeId = started.id;
        activeSessionIdRef.current = started.id;
        setSignIn(started);
        setLoading(false);
        schedulePoll(started.id, started.intervalMs ?? 3000, started.expiresAt);
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        setError(Api.errMsg(err));
      }
    })();

    return () => {
      cancelled = true;
      clearTimer();
      if (stopPollRef.current === clearTimer) stopPollRef.current = null;
      activeSessionIdRef.current = null;
      cancelActive();
    };
  }, [entry.id, entry.name, providerId, providerName, req]);

  const handleSubmitCode = async (code: string) => {
    if (!signIn || settledRef.current) return;
    const id = signIn.id;
    finishingRef.current = true;
    try {
      const res = await Api.finishProviderSignIn(id, code);
      if (settledRef.current) return;
      settledRef.current = true;
      activeSessionIdRef.current = null;
      stopPollRef.current?.();
      await onConnectedRef.current(res.provider);
    } catch (err) {
      if (activeSessionIdRef.current === id) {
        stopPollRef.current?.();
        setError(Api.errMsg(err));
      }
    } finally {
      finishingRef.current = false;
    }
  };

  return (
    <DeviceCodePanel
      providerName={providerName ?? entry.name}
      appName="Thermite"
      signIn={signIn}
      started={req.seq > 0}
      loading={loading}
      error={error}
      onStart={() => launch()}
      onRetry={() => launch(signIn?.way)}
      onSwitchToPaste={signIn?.supportsPasteFallback ? () => launch("paste") : undefined}
      onSwitchToDevice={signIn?.supportsDeviceFallback ? () => launch("device") : undefined}
      onSubmitCode={handleSubmitCode}
    />
  );
}

function buildConnectBody(
  payload: ProviderConnectPayload,
  entry: ProviderCatalogEntry,
): Api.ConnectProviderBody {
  const baseUrl = payload.baseUrl?.trim();
  const apiKey = payload.apiKey?.trim();
  const serviceAccount = payload.serviceAccount?.trim();
  const config: Record<string, unknown> = {};
  if (payload.fields) {
    for (const [k, v] of Object.entries(payload.fields)) {
      const trimmed = v.trim();
      if (trimmed) config[k] = trimmed;
    }
  }
  if (payload.modelIds?.length) config.modelIds = payload.modelIds;
  if (
    typeof payload.contextWindow === "number" &&
    Number.isFinite(payload.contextWindow) &&
    payload.contextWindow > 0
  ) {
    config.contextWindow = payload.contextWindow;
  }

  return {
    kind: payload.kind,
    name: payload.name.trim() || entry.name,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(serviceAccount ? { serviceAccount } : {}),
    ...(Object.keys(config).length > 0 ? { config } : {}),
  };
}

export function ProviderPanel({ catalog, loading, error, onRetry, onConnected }: Props) {
  const [catalogKey, setCatalogKey] = useState(0);

  const handleConnected = async (provider: Api.ProviderRecord) => {
    await onConnected(provider);
    setCatalogKey((k) => k + 1);
  };

  const handleConnect = async (payload: ProviderConnectPayload, entry: ProviderCatalogEntry) => {
    const { provider } = await Api.connectProvider(buildConnectBody(payload, entry));
    await handleConnected(provider);
  };

  return (
    <ProviderCatalog
      key={catalogKey}
      providers={catalog}
      loading={loading}
      error={error}
      onRetry={onRetry}
      allowLanHttp={true}
      appName="Thermite"
      onConnect={handleConnect}
      renderSignIn={(entry) => (
        <ProviderSignInFlow key={entry.id} entry={entry} onConnected={handleConnected} />
      )}
    />
  );
}
