import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { THERMITE_VERSION } from "@thermite/core";
import type { ThermiteClient } from "@thermite/core/client";
import {
  GitBranchIcon,
  KeyRoundIcon,
  PlusIcon,
  PuzzleIcon,
  ServerIcon,
  ShieldIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import * as Api from "./api.ts";
import { ProviderPanel } from "./ProviderPanel.tsx";
import * as Bridge from "./plugin-bridge.ts";
import { FieldInput, FieldSelect, Row, Rows, useAsync, useForm } from "./ui.tsx";

const TABS = [
  { id: "providers", label: "Providers", icon: KeyRoundIcon },
  { id: "git", label: "Git", icon: GitBranchIcon },
  { id: "tokens", label: "Policy tokens", icon: ShieldIcon },
  { id: "plugins", label: "Plugins", icon: PuzzleIcon },
  { id: "system", label: "System", icon: ServerIcon },
] as const;

type GitMode = "push" | "pr" | "tag" | "none";
type TokKind = "operator_token" | "delegated_agent" | "ci_token";
type TokProf = "viewer" | "operator" | "autonomous_delegate" | "owner";
type Feedback = { setErr: (m: string) => void; setNote: (m: string) => void };
const GIT_OPTS = [
  { value: "none", label: "none (local bundles only)" },
  "push",
  "pr",
  "tag",
] as const;

function ProvidersTab({ setErr }: Feedback) {
  const [tests, setTests] = useState<Record<string, Api.ProviderTestResult>>({});
  const [testingId, setTestingId] = useState("");
  const view = useAsync(async () => {
    const [c, l] = await Promise.all([Api.getProviderCatalog(), Api.listProviders()]);
    return { cat: c.providers, list: l.providers };
  });
  const list = view.data?.list ?? [];

  const onTest = (p: Api.ProviderRecord) => () => {
    setErr("");
    setTestingId(p.id);
    const body = { providerId: p.id, kind: p.kind, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) };
    void Api.testProvider(body)
      .then(
        (r) => setTests((m) => ({ ...m, [p.id]: r })),
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setTestingId(""));
  };
  const onRm = (id: string) => () => {
    setErr("");
    void Api.removeProvider(id).then(
      () => view.reload(),
      (e) => setErr(Api.errMsg(e)),
    );
  };

  return (
    <>
      <M.Group
        title="Connected providers"
        about="Model endpoints on Control. Keys are sealed and never returned."
      >
        {view.loading ? (
          <M.Loading what="Loading providers" />
        ) : view.error ? (
          <M.Failure said={view.error} again={() => void view.reload()} />
        ) : !list.length ? (
          <M.Nothing>No providers connected yet. Choose one below.</M.Nothing>
        ) : (
          <Rows>
            {list.map((p) => {
              const r = tests[p.id];
              const extra = r && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <M.Chip tone={r.ok ? "good" : "wrong"}>
                    {r.ok ? `OK · ${r.latencyMs} ms` : "Failed"}
                  </M.Chip>
                  <span className="text-soft">
                    {r.ok ? `${r.models?.length ?? 0} models` : (r.error ?? "Check config.")}
                  </span>
                </div>
              );
              const acts = (
                <>
                  <M.Act disabled={testingId === p.id} onClick={onTest(p)}>
                    {testingId === p.id ? "Testing..." : "Test"}
                  </M.Act>
                  <M.Act look="red" onClick={onRm(p.id)}>
                    Remove
                  </M.Act>
                </>
              );
              return (
                <Row
                  key={p.id}
                  title={p.name}
                  tag={p.kind}
                  chip={[p.hasSecret ? "good" : "none", p.hasSecret ? "Key sealed" : "Keyless"]}
                  meta={p.baseUrl}
                  actions={acts}
                  extra={extra}
                />
              );
            })}
          </Rows>
        )}
      </M.Group>
      <P.Separator />
      <M.Group title="Add provider" about="Connect a hosted API or local/LAN server.">
        <ProviderPanel
          catalog={view.data?.cat ?? null}
          loading={view.loading}
          error={view.error}
          onRetry={() => void view.reload()}
          onConnected={view.reload}
        />
      </M.Group>
    </>
  );
}

function GitTab({ client, setErr, setNote }: { client: ThermiteClient } & Feedback) {
  const f = useForm({ mode: "none" as GitMode, remote: "origin" });
  const [saving, setSaving] = useState(false);
  const view = useAsync(async () => {
    const g = ((await client.call("settings.get", { section: "git" })).settings.git ??
      {}) as Api.GitSettings;
    f.set({ mode: g.mode ?? "none", remote: g.remote ?? "origin" });
    return g;
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErr("");
    setNote("");
    const git = { mode: f.values.mode, remote: f.values.remote.trim() || "origin" };
    void client
      .call("settings.update", { patch: { git } })
      .then(
        () => setNote("Git preferences saved."),
        (er) => setErr(Api.errMsg(er)),
      )
      .finally(() => setSaving(false));
  };

  return (
    <M.Group title="Git sync" about="Control how promoted champions sync back to your repository.">
      {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
      <M.Form onSubmit={onSubmit}>
        <FieldSelect f={f.bind("mode", "On champion promotion")} options={GIT_OPTS} />
        <FieldInput f={f.bind("remote", "Remote name")} ph="origin" />
        <M.Acts>
          <M.Act look="main" type="submit" disabled={saving}>
            {saving ? "Saving..." : "Save Git settings"}
          </M.Act>
        </M.Acts>
      </M.Form>
    </M.Group>
  );
}

function TokensTab({ client, setErr }: { client: ThermiteClient } & Feedback) {
  const f = useForm({
    label: "",
    kind: "operator_token" as TokKind,
    profile: "operator" as TokProf,
  });
  const [dlg, setDlg] = useState({ open: false, busy: false, err: "", secret: "" });
  const view = useAsync(
    async () => (await client.call("tokens.list", { includeRevoked: false })).grants,
  );
  const grants = view.data ?? [];

  const setOpen = (open: boolean) => {
    if (!open) f.reset();
    setDlg({ open, busy: false, err: "", secret: "" });
  };
  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    setDlg((d) => ({ ...d, busy: true, err: "" }));
    const { label, kind, profile } = f.values;
    void client.call("tokens.create", { label: label.trim(), principalKind: kind, profile }).then(
      async (r) => {
        setDlg({ open: true, busy: false, err: "", secret: r.token });
        await view.reload();
      },
      (er) => setDlg((d) => ({ ...d, busy: false, err: Api.errMsg(er) })),
    );
  };
  const onRevoke = (grantId: string) => () => {
    setErr("");
    void client.call("tokens.revoke", { grantId }).then(
      () => view.reload(),
      (e) => setErr(Api.errMsg(e)),
    );
  };

  return (
    <M.Group
      title="Policy tokens"
      about="Scoped grants for CLI, CI, and delegated agents. Active secrets are never displayed."
    >
      <M.Acts>
        <M.Act look="main" icon={PlusIcon} onClick={() => setOpen(true)}>
          Create token
        </M.Act>
      </M.Acts>
      {view.loading ? (
        <M.Loading what="Loading tokens" />
      ) : view.error ? (
        <M.Failure said={view.error} again={() => void view.reload()} />
      ) : !grants.length ? (
        <M.Nothing>No active policy tokens minted yet.</M.Nothing>
      ) : (
        <Rows>
          {grants.map((g) => {
            const caps = g.capabilities.includes("*")
              ? "all capabilities"
              : `${g.capabilities.length} capabilities`;
            const meta = `${caps}${g.expiresAt ? ` · expires ${g.expiresAt}` : ""}`;
            return (
              <Row
                key={g.id}
                title={g.label}
                tag={g.principalKind}
                chip={[g.revoked ? "none" : "good", g.revoked ? "Revoked" : "Active"]}
                meta={meta}
                actions={
                  <M.Act look="red" disabled={Boolean(g.revoked)} onClick={onRevoke(g.id)}>
                    Revoke
                  </M.Act>
                }
              />
            );
          })}
        </Rows>
      )}
      <M.ResponsiveDialog
        open={dlg.open}
        onOpenChange={setOpen}
        title="Create policy token"
        description="Mint a scoped bearer token. Copy it now; it cannot be shown again."
      >
        {!dlg.secret ? (
          <M.Form onSubmit={onCreate}>
            <FieldInput f={f.bind("label", "Label")} req ph="ci-runner" />
            <FieldSelect
              f={f.bind("kind", "Principal kind")}
              options={["operator_token", "delegated_agent", "ci_token"]}
            />
            <FieldSelect
              f={f.bind("profile", "Capability profile")}
              options={["viewer", "operator", "autonomous_delegate", "owner"]}
            />
            {dlg.err && <M.FormError>{dlg.err}</M.FormError>}
            <M.Acts>
              <M.Act type="button" onClick={() => setOpen(false)}>
                Cancel
              </M.Act>
              <M.Act look="main" type="submit" disabled={dlg.busy}>
                {dlg.busy ? "Minting..." : "Create token"}
              </M.Act>
            </M.Acts>
          </M.Form>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-soft">
              Copy this token now. Once closed, it cannot be retrieved.
            </p>
            <M.SecretValue value={dlg.secret} label="policy token" />
            <M.Acts>
              <M.Act look="main" type="button" onClick={() => setOpen(false)}>
                Done
              </M.Act>
            </M.Acts>
          </div>
        )}
      </M.ResponsiveDialog>
    </M.Group>
  );
}

function PluginsTab({ client, setErr }: { client: ThermiteClient } & Feedback) {
  const f = useForm({ source: "" });
  const [busy, setBusy] = useState(false);
  const uiTabs = Bridge.usePluginTabs();
  const view = useAsync(async () => (await client.call("plugins.list", {})).plugins);
  const plugins = view.data ?? [];

  const onInstall = (e: FormEvent) => {
    e.preventDefault();
    const source = f.values.source.trim();
    if (!source) return;
    setBusy(true);
    setErr("");
    void client
      .call("plugins.install", { source })
      .then(
        async () => {
          f.reset();
          await view.reload();
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
        },
        (er) => setErr(Api.errMsg(er)),
      )
      .finally(() => setBusy(false));
  };
  const onUninstall = (pluginName: string) => () => {
    setErr("");
    void client.call("plugins.uninstall", { pluginName }).then(
      async () => {
        Bridge.unregisterPlugin(pluginName);
        window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
        await view.reload();
      },
      (e) => setErr(Api.errMsg(e)),
    );
  };

  return (
    <>
      <M.Group title="Installed plugins" about="Control plugins and bundled extensions.">
        <M.Form onSubmit={onInstall}>
          <FieldInput
            f={f.bind("source", "Install from source")}
            req
            ph="@thermite/plugin-example"
          />
          <M.Acts>
            <M.Act look="main" type="submit" disabled={busy || !f.values.source.trim()}>
              {busy ? "Installing..." : "Install plugin"}
            </M.Act>
          </M.Acts>
        </M.Form>
        {view.loading ? (
          <M.Loading what="Loading plugins" />
        ) : view.error ? (
          <M.Failure said={view.error} again={() => void view.reload()} />
        ) : !plugins.length ? (
          <M.Nothing>No plugins installed in Control.</M.Nothing>
        ) : (
          <Rows>
            {plugins.map((p) => (
              <Row
                key={p.name}
                title={p.name}
                tag={`v${p.version}`}
                chip={[p.enabled ? "good" : "none", p.enabled ? "Enabled" : "Disabled"]}
                meta={p.description}
                actions={
                  <M.Act look="red" onClick={onUninstall(p.name)}>
                    Uninstall
                  </M.Act>
                }
              />
            ))}
          </Rows>
        )}
      </M.Group>
      <P.Separator />
      <M.Group
        title="UI plugin tabs"
        about="Dynamic tabs registered on window.__THERMITE_PLUGIN_RUNTIME__."
      >
        {!uiTabs.length ? (
          <M.Nothing>No UI plugin tabs registered in this session.</M.Nothing>
        ) : (
          <Rows>
            {uiTabs.map((t) => (
              <Row
                key={t.id}
                title={t.label}
                meta={t.pluginName}
                actions={
                  <M.Act look="text" href={`#/plugins/${encodeURIComponent(t.id)}`}>
                    Open
                  </M.Act>
                }
              />
            ))}
          </Rows>
        )}
      </M.Group>
    </>
  );
}

function SystemTab({ onRestart, setErr }: { onRestart: () => Promise<void> } & Feedback) {
  const [busy, setBusy] = useState(false);
  const view = useAsync(Api.getHealth);
  const h = view.data;
  const restart = () => {
    setBusy(true);
    setErr("");
    void onRestart().catch((e) => {
      setErr(Api.errMsg(e));
      setBusy(false);
    });
  };
  return (
    <>
      <M.Group title="Control health" about="Live server status and version.">
        {view.loading ? (
          <M.Loading what="Checking Control health" />
        ) : view.error || !h ? (
          <M.Failure
            said={view.error || "Could not load Control health."}
            again={() => void view.reload()}
          />
        ) : (
          <M.Facts
            facts={[
              { label: "UI version", value: `v${THERMITE_VERSION}` },
              {
                label: "Control",
                value: (
                  <M.Chip tone={h.ok ? "good" : "wrong"}>
                    {h.ok ? `Healthy · v${h.version}` : "Unhealthy"}
                  </M.Chip>
                ),
              },
              { label: "NATS bus", value: h.natsUrl },
              { label: "WS fallback", value: h.wsFallbackUrl },
            ]}
          />
        )}
        <M.Acts>
          <M.Act disabled={busy} onClick={restart}>
            {busy ? "Opening onboarding..." : "Restart onboarding"}
          </M.Act>
        </M.Acts>
      </M.Group>
      <P.Separator />
      <M.Group title="CLI maintenance" about="Host lifecycle commands for updates and backups.">
        <div className="flex flex-col gap-2">
          <div className="rounded-md border bg-sidebar px-3 py-2">
            <M.CopyId id="thermite update" label="update command" />
          </div>
          <div className="rounded-md border bg-sidebar px-3 py-2">
            <M.CopyId id="thermite backup --out thermite-backup.sql" label="backup command" />
          </div>
        </div>
      </M.Group>
    </>
  );
}

export function SetupView({
  client,
  onRestartOnboarding,
}: {
  client: ThermiteClient;
  onRestartOnboarding: () => Promise<void>;
}) {
  const extra = Bridge.usePluginSlots("setup.section").filter(
    (s) => !TABS.some((t) => t.id === s.id),
  );
  const [rawTab, setTab] = useState<string>(() => Bridge.readSetupTab() ?? "providers");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fb: Feedback = { setErr: setError, setNote: setNotice };
  const activeSlot = extra.find((s) => s.id === rawTab);
  const tab = TABS.some((t) => t.id === rawTab) || activeSlot ? rawTab : "providers";
  const items = [
    ...TABS,
    ...extra.map((s) => ({ id: s.id, label: s.label ?? s.pluginName, icon: s.icon ?? PuzzleIcon })),
  ];
  const onSelect = (id: string) => {
    setTab(id);
    setError("");
    setNotice("");
  };
  const header = (
    <div className="border-b px-4 py-4 md:px-10">
      <h1 className="font-semibold">Setup</h1>
    </div>
  );

  return (
    <M.SettingsShell
      label="Setup"
      items={items}
      activeId={tab}
      onSelect={onSelect}
      error={error}
      header={header}
    >
      {notice && (
        <p role="status" className="text-sm font-semibold text-good">
          {notice}
        </p>
      )}
      {tab === "providers" && <ProvidersTab {...fb} />}
      {tab === "git" && <GitTab client={client} {...fb} />}
      {tab === "tokens" && <TokensTab client={client} {...fb} />}
      {tab === "plugins" && <PluginsTab client={client} {...fb} />}
      {tab === "system" && <SystemTab onRestart={onRestartOnboarding} {...fb} />}
      {activeSlot?.render({
        client,
        pluginId: activeSlot.id,
        navigate: (h) => Bridge.goPluginHash(h, onSelect),
      })}
    </M.SettingsShell>
  );
}
