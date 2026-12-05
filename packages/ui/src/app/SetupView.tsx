import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
import { THERMITE_VERSION } from "@thermite/core";
import type { ThermiteClient } from "@thermite/core/client";
import {
  GitBranchIcon,
  KeyRoundIcon,
  PaletteIcon,
  PlusIcon,
  PuzzleIcon,
  ServerIcon,
  ShieldIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Mark } from "../brand/index.ts";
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
  { id: "appearance", label: "Appearance", icon: PaletteIcon },
  { id: "system", label: "System", icon: ServerIcon },
] as const;

type ColorMode = "system" | "light" | "dark";
const COLOR_MODE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

type SwatchSpec = { hex: string; label: string };

const DEFAULT_LIGHT_SWATCHES: readonly SwatchSpec[] = [
  { hex: "#ffffff", label: "Background" },
  { hex: "#f6f6f6", label: "Card" },
  { hex: "#f2f2f2", label: "Header" },
  { hex: "#b83c0a", label: "Accent" },
];

const DEFAULT_DARK_SWATCHES: readonly SwatchSpec[] = [
  { hex: "#0a0a0a", label: "Background" },
  { hex: "#171717", label: "Card" },
  { hex: "#202020", label: "Header" },
  { hex: "#f0712a", label: "Accent" },
];

function readActiveThemePlugin(settings: Record<string, unknown>): string | null {
  const theme = settings.theme;
  if (!theme || typeof theme !== "object") return null;
  const plugin = (theme as { plugin?: unknown }).plugin;
  return typeof plugin === "string" && plugin ? plugin : null;
}

function formatThemeModes(modes?: readonly ("light" | "dark")[]): string {
  if (!modes || modes.length === 0 || (modes.includes("light") && modes.includes("dark"))) {
    return "Light & Dark";
  }
  return modes[0] === "dark" ? "Dark only" : "Light only";
}

function swatchesFromThemeMeta(swatches?: Api.ThemeMeta["swatches"]): SwatchSpec[] {
  if (!swatches) return [];
  const items: SwatchSpec[] = [{ hex: swatches.bg, label: "Background" }];
  if (swatches.card) items.push({ hex: swatches.card, label: "Card" });
  items.push({ hex: swatches.fg, label: "Foreground" });
  items.push({ hex: swatches.accent, label: "Accent" });
  return items;
}

function ThemeSwatches({ swatches }: { swatches: readonly SwatchSpec[] }) {
  if (!swatches.length) return null;
  return (
    <div className="flex items-center gap-1.5" aria-hidden="true">
      {swatches.map((s) => (
        <span
          key={`${s.label}-${s.hex}`}
          title={`${s.label}: ${s.hex}`}
          className="size-4 rounded-sm border border-foreground/15"
          style={{ backgroundColor: s.hex }}
        />
      ))}
    </div>
  );
}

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
  if (raw === "theme") return "appearance";
  return raw;
}

function ProvidersTab({ setErr, setNote }: Feedback) {
  const [tests, setTests] = useState<Record<string, Api.ProviderTestResult>>({});
  const [testingId, setTestingId] = useState("");
  const [savingId, setSavingId] = useState("");
  const [editingEpId, setEditingEpId] = useState("");
  const [epDraft, setEpDraft] = useState("");
  const [epErr, setEpErr] = useState("");
  const [savingEpId, setSavingEpId] = useState("");
  const view = useAsync(async () => {
    const [c, l] = await Promise.all([Api.getProviderCatalog(), Api.listProviders()]);
    return { cat: c.providers, list: l.providers };
  });
  const list = view.data?.list ?? [];
  const cat = view.data?.cat ?? null;

  const onPatch = (id: string, patch: Api.UpdateProviderPatch) => {
    setErr("");
    setNote("");
    setSavingId(id);
    void Api.updateProvider(id, patch)
      .then(
        () => view.refresh(),
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setSavingId(""));
  };

  const openEditEndpoint = (p: Api.ProviderRecord) => {
    if (editingEpId === p.id) {
      setEditingEpId("");
      setEpErr("");
      return;
    }
    setEditingEpId(p.id);
    setEpDraft(p.baseUrl ?? "");
    setEpErr("");
  };

  const onSaveEndpoint = (p: Api.ProviderRecord) => (e: FormEvent) => {
    e.preventDefault();
    const nextUrl = epDraft.trim();
    if (!nextUrl) {
      setEpErr("Enter a valid http:// or https:// endpoint URL.");
      return;
    }
    try {
      const parsed = new URL(nextUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setEpErr("Endpoint URL must start with http:// or https://.");
        return;
      }
    } catch {
      setEpErr("Enter a valid http:// or https:// endpoint URL.");
      return;
    }
    setErr("");
    setNote("");
    setEpErr("");
    setSavingEpId(p.id);
    void Api.updateProviderEndpoint(p.id, nextUrl)
      .then(
        async () => {
          setEditingEpId("");
          setEpErr("");
          setTests((m) => {
            if (!(p.id in m)) return m;
            const next = { ...m };
            delete next[p.id];
            return next;
          });
          await view.refresh();
          setNote(`Updated endpoint for ${p.name}.`);
        },
        (er) => setEpErr(Api.errMsg(er)),
      )
      .finally(() => setSavingEpId(""));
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
              const isEditingEp = editingEpId === p.id;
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
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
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
                        disabled={savingEpId === p.id}
                        onClick={() => openEditEndpoint(p)}
                      >
                        {isEditingEp ? "Close" : "Edit endpoint"}
                      </P.Button>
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
                  {isEditingEp && (
                    <form
                      onSubmit={onSaveEndpoint(p)}
                      className="flex flex-col gap-2 rounded-sm border bg-sidebar/50 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <label htmlFor={`ep-${p.id}`} className="font-medium text-foreground">
                          Endpoint base URL
                        </label>
                        <span className="truncate font-mono text-quiet">
                          Current: {p.baseUrl || "provider default"}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <M.TextInput
                          id={`ep-${p.id}`}
                          value={epDraft}
                          onChange={(e) => {
                            setEpDraft(e.target.value);
                            if (epErr) setEpErr("");
                          }}
                          placeholder="https://api.example.com/v1"
                          className="min-w-[220px] flex-1 font-mono text-xs"
                          disabled={savingEpId === p.id}
                        />
                        <P.Button
                          type="submit"
                          size="xs"
                          disabled={savingEpId === p.id || !epDraft.trim()}
                        >
                          {savingEpId === p.id ? "Saving..." : "Save"}
                        </P.Button>
                        <P.Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={savingEpId === p.id}
                          onClick={() => {
                            setEditingEpId("");
                            setEpErr("");
                          }}
                        >
                          Cancel
                        </P.Button>
                      </div>
                      {epErr && <M.FormError>{epErr}</M.FormError>}
                    </form>
                  )}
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
        <FieldSelect
          f={f.bind(
            "mode",
            "On champion promotion",
            "Choose how Control publishes promoted champions: keep local bundles only, push a branch, open a pull request, or push a git tag.",
          )}
          options={GIT_OPTS}
        />
        <FieldInput
          f={f.bind(
            "remote",
            "Remote name",
            "Git remote name on the mirrored repository used when pushing branches, tags, or pull requests (typically origin).",
          )}
          ph="origin"
        />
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
        <div className="border-b bg-surface-header px-3 py-1.5 text-[11.5px] text-quiet sm:hidden">
          Swipe horizontally to compare all roles →
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b bg-surface-header text-[11.5px] font-semibold text-quiet">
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
              <tr className="bg-surface-header">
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
              <tr className="bg-surface-header/70">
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
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-2.5">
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
            <FieldInput
              f={f.bind(
                "label",
                "Label",
                "Human-readable name for this token shown in the active tokens list and audit log (for example, ci-runner).",
              )}
              req
              ph="ci-runner"
            />
            <FieldSelect
              f={f.bind(
                "kind",
                "Principal kind",
                "Caller identity recorded on requests: operator_token for humans, delegated_agent for external orchestrators, or ci_token for automation.",
              )}
              options={["operator_token", "delegated_agent", "ci_token"]}
            />
            <FieldSelect
              f={f.bind(
                "profile",
                "Capability profile",
                "Permission tier for this token; see the role matrix above. Internal run workers remain structurally blocked from the Door and Judge.",
              )}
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

function PluginsTab({ client, setErr, setNote }: { client: ThermiteClient } & Feedback) {
  const f = useForm({ source: "" });
  const [busy, setBusy] = useState(false);
  const [installErr, setInstallErr] = useState("");
  const [installingSource, setInstallingSource] = useState("");
  const [togglingName, setTogglingName] = useState("");
  const [uninstallingName, setUninstallingName] = useState("");
  const [applyingThemeName, setApplyingThemeName] = useState("");
  const uiTabs = Bridge.usePluginTabs();
  const view = useAsync(async () => {
    const [listRes, settingsRes] = await Promise.all([
      client.call("plugins.list", {}),
      client
        .call("settings.get", { section: "theme" })
        .catch(() => ({ settings: {} as Record<string, unknown> })),
    ]);
    return {
      ...listRes,
      activeTheme: readActiveThemePlugin(settingsRes.settings),
    };
  });
  const plugins = view.data?.plugins ?? [];
  const activeTheme = view.data?.activeTheme ?? null;
  const installedNames = new Set(plugins.map((p) => p.name));
  const available = (view.data?.available ?? []).filter(
    (a) => !a.installed && !installedNames.has(a.name),
  );

  const installFromSource = (source: string, fromForm: boolean) => {
    const trimmed = source.trim();
    if (!trimmed) return;
    setErr("");
    setNote("");
    setInstallErr("");
    if (fromForm) setBusy(true);
    else setInstallingSource(trimmed);
    void client
      .call("plugins.install", { source: trimmed })
      .then(
        async (res) => {
          if (fromForm) f.reset();
          await view.reload();
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
          setNote(`Installed ${res.name} v${res.version}.`);
        },
        (er) => setInstallErr(Api.errMsg(er)),
      )
      .finally(() => {
        if (fromForm) setBusy(false);
        else setInstallingSource("");
      });
  };

  const onInstall = (e: FormEvent) => {
    e.preventDefault();
    installFromSource(f.values.source, true);
  };

  const onApplyTheme = (p: Api.PluginSummary) => () => {
    setErr("");
    setNote("");
    setInstallErr("");
    setApplyingThemeName(p.name);
    void client
      .call("settings.update", { patch: { theme: { plugin: p.name } } })
      .then(
        async () => {
          window.dispatchEvent(
            new CustomEvent("thermite:theme-changed", {
              detail: { plugin: p.name, cssEntry: p.cssEntry ?? null },
            }),
          );
          await view.refresh();
          setNote(`Applied ${p.theme?.label ?? p.name} theme.`);
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setApplyingThemeName(""));
  };

  const onToggleEnabled = (p: Api.PluginSummary) => () => {
    setErr("");
    setNote("");
    setInstallErr("");
    setTogglingName(p.name);
    const nextEnabled = !p.enabled;
    const wasActiveTheme = activeTheme === p.name;
    void Api.setPluginEnabled(p.name, nextEnabled)
      .then(
        async () => {
          if (!nextEnabled) Bridge.unregisterPlugin(p.name);
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
          if (!nextEnabled && wasActiveTheme) {
            window.dispatchEvent(
              new CustomEvent("thermite:theme-changed", { detail: { plugin: null } }),
            );
          }
          await view.reload();
          setNote(`${p.name} ${nextEnabled ? "enabled" : "disabled"}.`);
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setTogglingName(""));
  };

  const onUninstall = (pluginName: string) => () => {
    setErr("");
    setNote("");
    setInstallErr("");
    setUninstallingName(pluginName);
    const wasActiveTheme = activeTheme === pluginName;
    void client
      .call("plugins.uninstall", { pluginName })
      .then(
        async () => {
          Bridge.unregisterPlugin(pluginName);
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
          if (wasActiveTheme) {
            window.dispatchEvent(
              new CustomEvent("thermite:theme-changed", { detail: { plugin: null } }),
            );
          }
          await view.reload();
          setNote(`Uninstalled ${pluginName}.`);
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setUninstallingName(""));
  };

  return (
    <>
      <M.Group
        title="Installed plugins"
        about="Disabled plugins load zero processes and zero UI bytes. Enabled UI plugins mount strictly into bounded Magnesium slots."
      >
        <M.Form onSubmit={onInstall}>
          <FieldInput
            f={f.bind(
              "source",
              "Install from source",
              "Bundled plugin slug (for example, net-wireguard), npm package name (for example, @thermite/plugin-example), or a local filesystem path on Control.",
            )}
            req
            ph="net-wireguard or @thermite/plugin-example"
          />
          {installErr && <M.FormError>{installErr}</M.FormError>}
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
            {plugins.map((p) => {
              const isToggling = togglingName === p.name;
              const isRemoving = uninstallingName === p.name;
              const isApplying = applyingThemeName === p.name;
              const rowBusy = isToggling || isRemoving || isApplying;
              const isTheme = Boolean(p.theme || p.cssEntry);
              const isActiveTheme = isTheme && p.enabled && activeTheme === p.name;
              return (
                <div
                  key={p.name}
                  className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <M.PluginIcon iconKey={`com.usethermite/${p.name}`} size={32} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="font-mono text-[13.5px] font-semibold text-foreground">
                          {p.name}
                        </strong>
                        <span className="font-mono text-xs text-quiet">v{p.version}</span>
                        <M.Status tone={p.enabled ? "good" : "none"}>
                          {p.enabled ? "Enabled" : "Disabled"}
                        </M.Status>
                        {isTheme && (
                          <P.Badge variant="outline" className="text-[11px] text-soft">
                            Theme
                          </P.Badge>
                        )}
                        {isActiveTheme && (
                          <P.Badge
                            variant="outline"
                            className="border-brand-accent/40 text-[11px] text-brand-accent"
                          >
                            Active
                          </P.Badge>
                        )}
                        {p.seededByDefault && (
                          <P.Badge variant="outline" className="text-[11px] text-quiet">
                            Default
                          </P.Badge>
                        )}
                      </div>
                      {p.description && <p className="mt-1 text-xs text-soft">{p.description}</p>}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isTheme && p.enabled && !isActiveTheme && (
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={rowBusy}
                        onClick={onApplyTheme(p)}
                      >
                        {isApplying ? "Applying..." : "Apply"}
                      </P.Button>
                    )}
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={rowBusy}
                      onClick={onToggleEnabled(p)}
                    >
                      {isToggling
                        ? p.enabled
                          ? "Disabling..."
                          : "Enabling..."
                        : p.enabled
                          ? "Disable"
                          : "Enable"}
                    </P.Button>
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={rowBusy}
                      onClick={onUninstall(p.name)}
                      className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                    >
                      {isRemoving ? "Removing..." : "Uninstall"}
                    </P.Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </M.Group>
      <P.Separator />
      <M.Group
        title="Available bundled plugins"
        about="Optional plugins bundled with Control. Install any plugin in one click; nothing runs until installed."
      >
        {view.loading ? (
          <M.Loading what="Loading bundled plugins" />
        ) : view.error ? (
          <M.Failure said={view.error} again={() => void view.reload()} />
        ) : !available.length ? (
          <M.Nothing>All bundled plugins are currently installed.</M.Nothing>
        ) : (
          <div className="divide-y overflow-hidden rounded-md border bg-card">
            {available.map((a) => {
              const source = a.source || a.name;
              const isInstalling = installingSource === source;
              const isTheme = Boolean(a.theme || a.cssEntry);
              return (
                <div
                  key={a.name}
                  className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <M.PluginIcon iconKey={`com.usethermite/${a.name}`} size={32} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="font-mono text-[13.5px] font-semibold text-foreground">
                          {a.name}
                        </strong>
                        <span className="font-mono text-xs text-quiet">v{a.version}</span>
                        {isTheme && (
                          <P.Badge variant="outline" className="text-[11px] text-soft">
                            Theme
                          </P.Badge>
                        )}
                        {a.seededByDefault && (
                          <P.Badge variant="outline" className="text-[11px] text-quiet">
                            Default
                          </P.Badge>
                        )}
                      </div>
                      {a.description && <p className="mt-1 text-xs text-soft">{a.description}</p>}
                    </div>
                  </div>
                  <P.Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={isInstalling || Boolean(installingSource) || busy}
                    onClick={() => installFromSource(source, false)}
                  >
                    {isInstalling ? "Installing..." : "Install"}
                  </P.Button>
                </div>
              );
            })}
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
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <M.PluginIcon iconKey={`com.usethermite/${t.pluginName}`} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-semibold text-foreground">
                      {t.label}
                    </div>
                    <div className="font-mono text-xs text-quiet">{t.pluginName}</div>
                  </div>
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

function AppearanceTab({
  client,
  colorMode,
  onColorModeChange,
  onOpenPlugins,
  setErr,
  setNote,
}: {
  client: ThermiteClient;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  onOpenPlugins: () => void;
} & Feedback) {
  const [applyingSlug, setApplyingSlug] = useState<string | null>(null);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);

  const view = useAsync(async () => {
    const [settingsRes, pluginsRes] = await Promise.all([
      client
        .call("settings.get", { section: "theme" })
        .catch(() => ({ settings: {} as Record<string, unknown> })),
      client.call("plugins.list", {}),
    ]);
    return {
      activePlugin: readActiveThemePlugin(settingsRes.settings),
      plugins: pluginsRes.plugins,
      available: pluginsRes.available ?? [],
    };
  });

  useEffect(() => {
    const onRefresh = () => void view.refresh();
    window.addEventListener("thermite:plugins-changed", onRefresh);
    window.addEventListener("thermite:theme-changed", onRefresh);
    return () => {
      window.removeEventListener("thermite:plugins-changed", onRefresh);
      window.removeEventListener("thermite:theme-changed", onRefresh);
    };
  }, [view.refresh]);

  const plugins = view.data?.plugins ?? [];
  const installedNames = new Set(plugins.map((p) => p.name));
  const enabledThemePlugins = plugins.filter((p) => p.enabled && Boolean(p.theme || p.cssEntry));
  const availableThemes = (view.data?.available ?? []).filter(
    (a) => !a.installed && !installedNames.has(a.name) && Boolean(a.theme),
  );
  const rawActive = view.data?.activePlugin ?? null;
  const activeThemePlugin = enabledThemePlugins.find((p) => p.name === rawActive) ?? null;
  const activePlugin = activeThemePlugin?.name ?? null;
  const singleThemeMode =
    activeThemePlugin?.theme?.modes?.length === 1 ? activeThemePlugin.theme.modes[0] : null;

  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDarkPreview = colorMode === "dark" || (colorMode === "system" && prefersDark);
  const defaultSwatches = isDarkPreview ? DEFAULT_DARK_SWATCHES : DEFAULT_LIGHT_SWATCHES;
  const busy = applyingSlug !== null || installingSlug !== null;

  const applyTheme = (plugin: string | null, cssEntry?: string, label?: string) => {
    setErr("");
    setNote("");
    setApplyingSlug(plugin ?? "__default__");
    void client
      .call("settings.update", { patch: { theme: { plugin } } })
      .then(
        async () => {
          window.dispatchEvent(
            new CustomEvent("thermite:theme-changed", {
              detail: { plugin, cssEntry: cssEntry ?? null },
            }),
          );
          await view.refresh();
          setNote(plugin ? `Applied ${label ?? plugin} theme.` : "Switched to Thermite (Default).");
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setApplyingSlug(null));
  };

  const installAndApplyTheme = (item: Api.PluginCatalogItem) => {
    setErr("");
    setNote("");
    setInstallingSlug(item.name);
    const source = item.source || item.name;
    void (async () => {
      try {
        await client.call("plugins.install", { source });
        try {
          await client.call("settings.update", { patch: { theme: { plugin: item.name } } });
        } catch (err) {
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
          await view.reload();
          setErr(Api.errMsg(err));
          return;
        }
        await view.reload();
        window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
        window.dispatchEvent(
          new CustomEvent("thermite:theme-changed", { detail: { plugin: item.name } }),
        );
        setNote(`Installed and applied ${item.theme?.label ?? item.name} theme.`);
      } catch (err) {
        setErr(Api.errMsg(err));
      } finally {
        setInstallingSlug(null);
      }
    })();
  };

  return (
    <>
      <M.Group
        title="Color mode"
        about="Choose whether Thermite follows your system setting or stays in Light or Dark mode on this browser."
      >
        <div className="flex flex-col gap-2">
          <M.Segmented
            label="Color mode"
            options={COLOR_MODE_OPTIONS}
            chosen={colorMode}
            onChoose={onColorModeChange}
          />
          <p className="text-xs text-quiet">
            Stored per browser and shared across the main app and Docs &amp; API.
          </p>
          {singleThemeMode && activeThemePlugin && (
            <p className="text-xs text-quiet">
              {activeThemePlugin.theme?.label ?? activeThemePlugin.name} defines a {singleThemeMode}{" "}
              palette only; Color mode applies to dual-mode themes.
            </p>
          )}
        </div>
      </M.Group>
      <P.Separator />
      <M.Group
        title="Theme"
        about="Workspace theme applied across all browsers and Docs & API. Theme plugins are pure CSS tokens with zero JavaScript."
      >
        {view.loading ? (
          <M.Loading what="Loading themes" />
        ) : view.error ? (
          <M.Failure said={view.error} again={() => void view.reload()} />
        ) : (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button
                type="button"
                aria-pressed={activePlugin === null}
                disabled={busy}
                onClick={() => applyTheme(null)}
                className={
                  activePlugin === null
                    ? "flex flex-col gap-3 rounded-md border border-brand-accent bg-card p-3.5 text-left ring-1 ring-brand-accent/40 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                    : "flex flex-col gap-3 rounded-md border bg-card p-3.5 text-left outline-none transition-colors hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Mark className="size-7 shrink-0" />
                    <div className="min-w-0">
                      <div className="truncate text-[13.5px] font-semibold text-foreground">
                        Thermite (Default)
                      </div>
                      <div className="text-[11px] text-quiet">Built-in</div>
                    </div>
                  </div>
                  {activePlugin === null && (
                    <P.Badge
                      variant="outline"
                      className="shrink-0 border-brand-accent/40 text-[11px] text-brand-accent"
                    >
                      Active
                    </P.Badge>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <ThemeSwatches swatches={defaultSwatches} />
                  <span className="text-[11px] text-quiet">
                    {applyingSlug === "__default__" ? "Applying..." : "Light & Dark"}
                  </span>
                </div>
              </button>

              {enabledThemePlugins.map((p) => {
                const isActive = activePlugin === p.name;
                const label = p.theme?.label ?? p.name;
                const swatches = swatchesFromThemeMeta(p.theme?.swatches);
                return (
                  <button
                    key={p.name}
                    type="button"
                    aria-pressed={isActive}
                    disabled={busy}
                    onClick={() => applyTheme(p.name, p.cssEntry, label)}
                    className={
                      isActive
                        ? "flex flex-col gap-3 rounded-md border border-brand-accent bg-card p-3.5 text-left ring-1 ring-brand-accent/40 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                        : "flex flex-col gap-3 rounded-md border bg-card p-3.5 text-left outline-none transition-colors hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                    }
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <M.PluginIcon iconKey={`com.usethermite/${p.name}`} size={28} />
                        <div className="min-w-0">
                          <div className="truncate text-[13.5px] font-semibold text-foreground">
                            {label}
                          </div>
                          <div className="truncate font-mono text-[11px] text-quiet">{p.name}</div>
                        </div>
                      </div>
                      {isActive && (
                        <P.Badge
                          variant="outline"
                          className="shrink-0 border-brand-accent/40 text-[11px] text-brand-accent"
                        >
                          Active
                        </P.Badge>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <ThemeSwatches swatches={swatches} />
                      <span className="text-[11px] text-quiet">
                        {applyingSlug === p.name ? "Applying..." : formatThemeModes(p.theme?.modes)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {availableThemes.length > 0 && (
              <div className="flex flex-col gap-2.5">
                <div className="text-xs font-semibold text-soft">Available bundled themes</div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {availableThemes.map((a) => {
                    const label = a.theme?.label ?? a.name;
                    const swatches = swatchesFromThemeMeta(a.theme?.swatches);
                    const isInstalling = installingSlug === a.name;
                    return (
                      <div
                        key={a.name}
                        className="flex flex-col justify-between gap-3 rounded-md border bg-card p-3.5"
                      >
                        <div className="flex flex-col gap-2">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <M.PluginIcon iconKey={`com.usethermite/${a.name}`} size={28} />
                            <div className="min-w-0">
                              <div className="truncate text-[13.5px] font-semibold text-foreground">
                                {label}
                              </div>
                              <div className="truncate font-mono text-[11px] text-quiet">
                                {a.name}
                              </div>
                            </div>
                          </div>
                          {a.description && (
                            <p className="text-xs leading-relaxed text-soft">{a.description}</p>
                          )}
                        </div>
                        <div className="flex items-end justify-between gap-2 pt-1">
                          <div className="flex flex-col gap-1">
                            <ThemeSwatches swatches={swatches} />
                            <span className="whitespace-nowrap text-[11px] text-quiet">
                              {formatThemeModes(a.theme?.modes)}
                            </span>
                          </div>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="shrink-0"
                            disabled={busy}
                            onClick={() => installAndApplyTheme(a)}
                          >
                            {isInstalling ? "Installing..." : "Install & apply"}
                          </P.Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <p className="text-xs text-quiet">
              Want to install a custom or third-party theme plugin? Open{" "}
              <M.TextLink
                href="#/setup/plugins"
                onClick={(e) => {
                  e.preventDefault();
                  onOpenPlugins();
                }}
              >
                Setup › Plugins
              </M.TextLink>{" "}
              to install from a package name or local path.
            </p>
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
  colorMode,
  onColorModeChange,
  onRestartOnboarding,
}: {
  client: ThermiteClient;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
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
  const items: M.SettingsNavItem[] = [
    ...TABS,
    ...extra.map((s) => ({
      id: s.id,
      label: s.label ?? s.pluginName,
      ...(s.icon ? { icon: s.icon } : { iconKey: `com.usethermite/${s.pluginName}` }),
    })),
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
          meta="Providers, git sync, policy grants, plugins, appearance, and control health"
        />
      }
    >
      {notice && (
        <M.Callout tone="good" className="py-2.5">
          <span className="text-sm font-semibold text-good">{notice}</span>
        </M.Callout>
      )}
      {tab === "providers" && <ProvidersTab {...fb} />}
      {tab === "git" && <GitTab client={client} {...fb} />}
      {tab === "tokens" && <TokensTab client={client} {...fb} />}
      {tab === "plugins" && <PluginsTab client={client} {...fb} />}
      {tab === "appearance" && (
        <AppearanceTab
          client={client}
          colorMode={colorMode}
          onColorModeChange={onColorModeChange}
          onOpenPlugins={() => onSelect("plugins")}
          {...fb}
        />
      )}
      {tab === "system" && <SystemTab onRestart={onRestartOnboarding} {...fb} />}
      {activeSlot?.render({
        client,
        pluginId: activeSlot.id,
        navigate: (h) => Bridge.goPluginHash(h, onSelect),
      })}
    </M.SettingsShell>
  );
}
