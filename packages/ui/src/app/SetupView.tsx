import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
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
import * as MP from "./ModelPicker.tsx";
import { ProviderPanel } from "./ProviderPanel.tsx";
import * as Bridge from "./plugin-bridge.ts";
import { FieldInput, FieldSelect, useAsync, useForm } from "./ui.tsx";

const TABS = [
  { id: "providers", label: "Providers", icon: KeyRoundIcon },
  { id: "git", label: "Git & Sync", icon: GitBranchIcon },
  { id: "tokens", label: "Policy & Grants", icon: ShieldIcon },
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

function normalizeTabId(raw: string | null): string {
  if (!raw) return "providers";
  if (raw === "policy") return "tokens";
  return raw;
}

function ProvidersTab({ setErr }: Feedback) {
  const [tests, setTests] = useState<Record<string, Api.ProviderTestResult>>({});
  const [testingId, setTestingId] = useState("");
  const [savingId, setSavingId] = useState("");
  const view = useAsync(async () => {
    const [c, l] = await Promise.all([Api.getProviderCatalog(), Api.listProviders()]);
    return { cat: c.providers, list: l.providers };
  });
  const list = view.data?.list ?? [];
  const cat = view.data?.cat ?? null;

  const onPatch = (id: string, patch: Api.UpdateProviderPatch) => {
    setErr("");
    setSavingId(id);
    void Api.updateProvider(id, patch)
      .then(
        () => view.refresh(),
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setSavingId(""));
  };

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
        title="Model providers"
        about="Catalogue-driven model endpoints on Control. Secrets are sealed and never returned."
      >
        {view.loading ? (
          <M.Loading what="Loading providers" />
        ) : view.error ? (
          <M.Failure said={view.error} again={() => void view.reload()} />
        ) : !list.length ? (
          <M.Nothing>No providers connected yet. Choose one below.</M.Nothing>
        ) : (
          <div className="divide-y overflow-hidden rounded-md border bg-card">
            {list.map((p) => {
              const r = tests[p.id];
              return (
                <div key={p.id} className="flex flex-col gap-2 px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ProviderMark entry={MP.providerMarkEntry(p, cat)} size={20} />
                        <strong className="truncate text-[13.5px] font-semibold text-foreground">
                          {p.name}
                        </strong>
                        <P.Badge variant="outline" className="font-mono text-[11px]">
                          {p.kind}
                        </P.Badge>
                        <M.Status tone={p.hasSecret ? "good" : "none"}>
                          {p.hasSecret ? "Key sealed" : "Keyless"}
                        </M.Status>
                        {list.length > 1 && p.isDefault && (
                          <P.Badge
                            variant="outline"
                            className="border-brand-accent/40 text-[11px] text-brand-accent"
                          >
                            Workspace default
                          </P.Badge>
                        )}
                      </div>
                      {p.baseUrl && (
                        <div className="mt-0.5 truncate font-mono text-xs text-quiet">
                          {p.baseUrl}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {list.length > 1 && !p.isDefault && (
                        <P.Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={savingId === p.id}
                          onClick={() => onPatch(p.id, { setAsWorkspaceDefault: true })}
                        >
                          Set default
                        </P.Button>
                      )}
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={testingId === p.id}
                        onClick={onTest(p)}
                      >
                        {testingId === p.id ? "Testing..." : "Test"}
                      </P.Button>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={onRm(p.id)}
                        className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                      >
                        Remove
                      </P.Button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 border-t pt-2">
                    <span className="shrink-0 text-xs font-medium text-soft">Default model</span>
                    <MP.ProviderModelBox
                      pv={p}
                      cat={cat}
                      value={p.defaultModel ?? ""}
                      placeholder={MP.defaultModelFor(p, cat) || "Pick default model"}
                      allowClear
                      clearLabel="Use provider default"
                      disabled={savingId === p.id}
                      refreshBtn
                      onChange={(m) => onPatch(p.id, { defaultModel: m || null })}
                    />
                  </div>
                  {r && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <M.Status tone={r.ok ? "good" : "wrong"}>
                        {r.ok ? `Connected · ${r.latencyMs} ms` : "Check failed"}
                      </M.Status>
                      <span className="text-soft">
                        {r.ok ? `${r.models?.length ?? 0} models` : (r.error ?? "Check config.")}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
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
    <M.Group
      title="Git & sync"
      about="Control how promoted champions sync back to your repository."
    >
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
      title="Delegation & PolicyGrant tokens"
      about="Grant operators or external orchestrators scoped API/MCP autonomy while keeping internal run workers walled from the Door and Judge."
    >
      {/* Role capability matrix matching mockup Screen 6b */}
      <div className="overflow-hidden rounded-md border bg-card">
        <div className="border-b bg-sidebar px-3 py-1.5 text-[11.5px] text-quiet sm:hidden">
          Swipe horizontally to compare all roles →
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b bg-sidebar/50 text-[11.5px] font-semibold text-quiet">
                <th scope="col" className="px-3 py-2 font-semibold">
                  Role / Profile
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Campaigns &amp; Promote
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Compute &amp; Settings
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Plugins &amp; Tokens
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Judge Isolation
                </th>
              </tr>
            </thead>
            <tbody className="divide-y text-foreground">
              <tr>
                <td className="px-3 py-2 font-semibold">owner</td>
                <td className="px-3 py-2 text-good">Full</td>
                <td className="px-3 py-2 text-good">Full</td>
                <td className="px-3 py-2 text-good">Full</td>
                <td className="px-3 py-2 text-soft">External to worker</td>
              </tr>
              <tr className="bg-sidebar shadow-[inset_2px_0_0_var(--brand-accent)]">
                <td className="px-3 py-2 font-mono font-semibold text-brand-accent">
                  autonomous_delegate
                </td>
                <td className="px-3 py-2 text-good">100% Full</td>
                <td className="px-3 py-2 text-good">100% Full + terminal</td>
                <td className="px-3 py-2 text-quiet">Opt-in via custom grant</td>
                <td className="px-3 py-2 text-soft">External to worker</td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold">operator</td>
                <td className="px-3 py-2">
                  <span className="text-good">Start / Steer / Rejudge</span>{" "}
                  <span className="text-quiet">(escalates promote)</span>
                </td>
                <td className="px-3 py-2">
                  <span className="text-good">Compute manage</span>{" "}
                  <span className="text-quiet">/ Settings read</span>
                </td>
                <td className="px-3 py-2 text-quiet">None</td>
                <td className="px-3 py-2 text-soft">External to worker</td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold">viewer</td>
                <td className="px-3 py-2 text-quiet">Read only</td>
                <td className="px-3 py-2 text-quiet">Read only</td>
                <td className="px-3 py-2 text-quiet">None</td>
                <td className="px-3 py-2 text-soft">External to worker</td>
              </tr>
              <tr className="bg-sidebar/70">
                <td className="px-3 py-2 font-mono font-semibold">run_worker / advisor</td>
                <td className="px-3 py-2 text-wrong">Structurally blocked</td>
                <td className="px-3 py-2 text-wrong">Structurally blocked</td>
                <td className="px-3 py-2 text-wrong">Structurally blocked</td>
                <td className="px-3 py-2 font-semibold">Cannot read or write Judge</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* Active PolicyGrant tokens card */}
      <div className="overflow-hidden rounded-md border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-sidebar/50 px-4 py-2.5">
          <div className="min-w-0">
            <strong className="block text-[13px] font-semibold text-foreground">
              Active API / MCP PolicyGrant tokens
            </strong>
            <span className="text-xs text-quiet">
              Active secrets are never displayed again after creation
            </span>
          </div>
          <M.Act look="main" icon={PlusIcon} onClick={() => setOpen(true)}>
            Create token
          </M.Act>
        </div>

        {view.loading ? (
          <div className="p-4">
            <M.Loading what="Loading tokens" />
          </div>
        ) : view.error ? (
          <div className="p-4">
            <M.Failure said={view.error} again={() => void view.reload()} />
          </div>
        ) : !grants.length ? (
          <div className="px-4 py-4 text-xs text-quiet">
            No active policy tokens minted yet. Create one to grant API or MCP access.
          </div>
        ) : (
          <div className="divide-y">
            {grants.map((g) => {
              const caps = g.capabilities.includes("*")
                ? "all capabilities"
                : `${g.capabilities.length} capabilities`;
              return (
                <div
                  key={g.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-mono text-[13px] font-semibold text-foreground">
                        {g.label}
                      </strong>
                      <P.Badge variant="outline" className="font-mono text-[11px]">
                        {g.principalKind}
                      </P.Badge>
                      <M.Status tone={g.revoked ? "none" : "good"}>
                        {g.revoked ? "Revoked" : "Active"}
                      </M.Status>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-quiet">
                      <span className="font-mono">{caps}</span>
                      {g.expiresAt && <span>· expires {g.expiresAt}</span>}
                    </div>
                  </div>
                  <P.Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={Boolean(g.revoked)}
                    onClick={onRevoke(g.id)}
                    className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                  >
                    Revoke
                  </P.Button>
                </div>
              );
            })}
          </div>
        )}
      </div>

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
            <M.SecretValue
              value={dlg.secret}
              label="policy token"
              className="w-full justify-between py-1.5"
            />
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
      <M.Group
        title="Plugin manager"
        about="Disabled plugins load zero processes and zero UI bytes. Enabled UI plugins mount strictly into bounded Magnesium slots."
      >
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
          <div className="divide-y overflow-hidden rounded-md border bg-card">
            {plugins.map((p) => (
              <div
                key={p.name}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="font-mono text-[13.5px] font-semibold text-foreground">
                      {p.name}
                    </strong>
                    <span className="font-mono text-xs text-quiet">v{p.version}</span>
                    <M.Status tone={p.enabled ? "good" : "none"}>
                      {p.enabled ? "Enabled" : "Disabled"}
                    </M.Status>
                  </div>
                  {p.description && <p className="mt-1 text-xs text-soft">{p.description}</p>}
                </div>
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={onUninstall(p.name)}
                  className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                >
                  Uninstall
                </P.Button>
              </div>
            ))}
          </div>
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
          <div className="divide-y overflow-hidden rounded-md border bg-card">
            {uiTabs.map((t) => (
              <div
                key={t.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-semibold text-foreground">
                    {t.label}
                  </div>
                  <div className="font-mono text-xs text-quiet">{t.pluginName}</div>
                </div>
                <M.Act look="text" href={`#/plugins/${encodeURIComponent(t.id)}`}>
                  Open
                </M.Act>
              </div>
            ))}
          </div>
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
              {
                label: "UI version",
                value: <span className="font-mono">v{THERMITE_VERSION}</span>,
              },
              {
                label: "Control",
                value: (
                  <M.Status tone={h.ok ? "good" : "wrong"}>
                    {h.ok ? `Healthy · v${h.version}` : "Unhealthy"}
                  </M.Status>
                ),
              },
              { label: "NATS bus", value: <span className="font-mono text-xs">{h.natsUrl}</span> },
              {
                label: "WS fallback",
                value: <span className="font-mono text-xs">{h.wsFallbackUrl}</span>,
              },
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
  const [rawTab, setTab] = useState<string>(() => normalizeTabId(Bridge.readSetupTab()));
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
    setTab(normalizeTabId(id));
    setError("");
    setNotice("");
  };

  return (
    <M.SettingsShell
      label="Setup"
      items={items}
      activeId={tab}
      onSelect={onSelect}
      error={error}
      header={
        <M.WorkbenchBar
          title="Setup"
          meta="Providers, git sync, policy grants, plugins, and control health"
        />
      }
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
