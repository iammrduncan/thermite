import * as M from "@iammrduncan/magnesium/parts";
import {
  ProviderCatalog,
  type ProviderCatalogEntry,
  ProviderMark,
} from "@iammrduncan/magnesium/providers";
import { ArrowLeftIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import * as Api from "./api.ts";
import { FieldInput, useForm } from "./ui.tsx";

type Props = {
  catalog: readonly ProviderCatalogEntry[] | null;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onConnected: (p: Api.ProviderRecord) => void | Promise<void>;
};

export function ProviderPanel({ catalog, loading, error, onRetry, onConnected }: Props) {
  const [picked, setPicked] = useState<ProviderCatalogEntry | null>(null);
  const f = useForm({ name: "", baseUrl: "", apiKey: "", sa: "" });
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [res, setRes] = useState<Api.ProviderTestResult | null>(null);
  const [err, setErr] = useState("");

  const onPick = (entry: ProviderCatalogEntry) => {
    setPicked(entry);
    f.reset({ name: entry.name, baseUrl: entry.baseUrl ?? "" });
    setRes(null);
    setErr("");
  };

  if (!picked) {
    return (
      <ProviderCatalog
        providers={catalog}
        loading={loading}
        error={error}
        onRetry={onRetry}
        appName="Thermite"
        onPick={onPick}
      />
    );
  }

  const [isSA, isUrl, keyless] = [
    picked.connect === "service-account",
    picked.connect === "url",
    Boolean(picked.keyless),
  ];
  const [url, key] = [f.values.baseUrl.trim(), f.values.apiKey.trim()];

  const onTest = () => {
    setBusy("test");
    setErr("");
    setRes(null);
    void Api.testProvider({
      kind: picked.id,
      ...(url ? { baseUrl: url } : {}),
      ...(key ? { apiKey: key } : {}),
    })
      .then(setRes, (e) => setErr(Api.errMsg(e)))
      .finally(() => setBusy(null));
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setBusy("save");
    setErr("");
    const body = {
      kind: picked.id,
      name: f.values.name.trim() || picked.name,
      ...(url ? { baseUrl: url } : {}),
      ...(isSA ? { serviceAccount: f.values.sa.trim() } : key ? { apiKey: key } : {}),
    };
    void Api.connectProvider(body)
      .then(
        async ({ provider }) => {
          setPicked(null);
          await onConnected(provider);
        },
        (er) => setErr(Api.errMsg(er)),
      )
      .finally(() => setBusy(null));
  };

  return (
    <div className="flex flex-col gap-4">
      <button
        type="button"
        onClick={() => setPicked(null)}
        className="inline-flex items-center gap-1 self-start text-sm text-quiet hover:text-foreground"
      >
        <ArrowLeftIcon className="size-4" /> All providers
      </button>
      <div className="flex items-center gap-3">
        <ProviderMark entry={picked} size={36} />
        <div className="min-w-0">
          <p className="truncate font-semibold">{picked.name}</p>
          <p className="truncate text-xs text-soft">{picked.about}</p>
        </div>
      </div>
      <M.Form onSubmit={onSubmit}>
        <FieldInput f={f.bind("name", "Display name")} ph={picked.name} />
        {(isUrl || Boolean(picked.baseUrl)) && (
          <FieldInput
            f={f.bind("baseUrl", isUrl ? "Base URL" : "Base URL (optional)")}
            req={isUrl}
            ph={picked.baseUrl ?? "http://127.0.0.1:11434/v1"}
          />
        )}
        {isSA ? (
          <FieldInput f={f.bind("sa", "Service account JSON")} req rows={4} mono />
        ) : (
          <FieldInput
            f={f.bind("apiKey", keyless ? "API key (optional)" : "API key")}
            req={!keyless}
            secret
            ph={keyless ? "Optional for local servers" : "Paste provider key"}
          />
        )}
        {res && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <M.Chip tone={res.ok ? "good" : "wrong"}>
              {res.ok ? `Reachable · ${res.latencyMs} ms` : "Connection failed"}
            </M.Chip>
            <span className="text-soft">
              {res.ok
                ? `${res.models?.length ?? 0} models detected`
                : (res.error ?? "Check credentials.")}
            </span>
          </div>
        )}
        {err && <M.FormError>{err}</M.FormError>}
        <M.Acts>
          {!isSA && (
            <M.Act type="button" disabled={busy !== null} onClick={onTest}>
              {busy === "test" ? "Testing..." : "Test connection"}
            </M.Act>
          )}
          <M.Act type="submit" look="main" disabled={busy !== null}>
            {busy === "save" ? "Connecting..." : "Connect provider"}
          </M.Act>
        </M.Acts>
      </M.Form>
    </div>
  );
}
