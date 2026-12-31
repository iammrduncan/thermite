import { type AvatarLook, LookEditor, normalizeAvatarLook } from "@iammrduncan/magnesium/avatars";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
import { THERMITE_VERSION } from "@thermite/core";
import type { ThermiteClient } from "@thermite/core/client";
import { isRemoteGitUrl } from "@thermite/core/git";
import {
  ArrowUpCircleIcon,
  CheckIcon,
  CopyIcon,
  GitBranchIcon,
  KeyRoundIcon,
  LockIcon,
  PaletteIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldIcon,
  UsersIcon,
  WifiOffIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
  DEFAULT_THERMY_LOOK,
  Mark,
  setThermyAvatarLook,
  useThermyAvatarLook,
} from "../brand/index.ts";
import * as Api from "./api.ts";
import * as MP from "./ModelPicker.tsx";
import { ProviderPanel, ProviderSignInFlow } from "./ProviderPanel.tsx";
import * as Bridge from "./plugin-bridge.ts";
import { FieldInput, useAsync, useForm } from "./ui.tsx";

const TABS = [
  { id: "providers", label: "Providers", icon: KeyRoundIcon },
  { id: "git", label: "Git & Sync", icon: GitBranchIcon },
  { id: "tokens", label: "Policy & Grants", icon: ShieldIcon },
  { id: "users", label: "User accounts", icon: UsersIcon },
  { id: "plugins", label: "Plugins", icon: PuzzleIcon },
  { id: "appearance", label: "Appearance", icon: PaletteIcon },
  { id: "system", label: "System", icon: ServerIcon },
] as const;

type ColorMode = "system" | "light" | "dark";
export type UiSurfaceStyle = "cozy" | "glass" | "crisp";
const THEME_SURFACE_STORAGE_KEY = "thermite-theme-surface";
const LEGACY_UI_STYLE_STORAGE_KEY = "thermite-ui-style";

const COLOR_MODE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

type SwatchSpec = { hex: string; label: string };

export const SURFACE_STYLE_OPTIONS: ReadonlyArray<{
  readonly id: UiSurfaceStyle;
  readonly label: string;
  readonly tag: string;
  readonly about: string;
  readonly lightSwatches: readonly SwatchSpec[];
  readonly darkSwatches: readonly SwatchSpec[];
}> = [
  {
    id: "cozy",
    label: "Cozy",
    tag: "Default",
    about:
      "Airy alabaster canvas (charcoal-slate in dark), pure elevated cards with subtle depth, softer corners, and generous whitespace.",
    lightSwatches: [
      { hex: "#f2f4f7", label: "Canvas" },
      { hex: "#ffffff", label: "Card" },
      { hex: "#f6f8fa", label: "Header" },
      { hex: "#b83c0a", label: "Accent" },
    ],
    darkSwatches: [
      { hex: "#1c2028", label: "Canvas" },
      { hex: "#282e38", label: "Card" },
      { hex: "#333a47", label: "Header" },
      { hex: "#f0712a", label: "Accent" },
    ],
  },
  {
    id: "glass",
    label: "Glass",
    tag: "Frosted",
    about:
      "Neutral translucent panes with specular rims over an atmospheric mist backdrop. Disables blur under reduced transparency and High Contrast.",
    lightSwatches: [
      { hex: "#e2edf8", label: "Backdrop" },
      { hex: "#f8fafc", label: "Frosted card" },
      { hex: "#e8eef5", label: "Frosted bar" },
      { hex: "#b83c0a", label: "Accent" },
    ],
    darkSwatches: [
      { hex: "#141a26", label: "Backdrop" },
      { hex: "#212938", label: "Frosted card" },
      { hex: "#2d3748", label: "Frosted bar" },
      { hex: "#f0712a", label: "Accent" },
    ],
  },
  {
    id: "crisp",
    label: "Crisp",
    tag: "Classic",
    about:
      "Flat 1 px hairline precision with pure neutral surfaces and tight 4 / 6 / 8 px corner geometry.",
    lightSwatches: [
      { hex: "#ffffff", label: "Background" },
      { hex: "#f6f6f6", label: "Sidebar" },
      { hex: "#f2f2f2", label: "Header" },
      { hex: "#b83c0a", label: "Accent" },
    ],
    darkSwatches: [
      { hex: "#0a0a0a", label: "Background" },
      { hex: "#171717", label: "Card" },
      { hex: "#202020", label: "Header" },
      { hex: "#f0712a", label: "Accent" },
    ],
  },
];

const AVATAR_MOTION_OPTIONS = [
  { value: "follow", label: "Follow cursor" },
  { value: "busy", label: "Working" },
  { value: "waiting", label: "Waiting" },
  { value: "asleep", label: "Asleep" },
] as const;

type AvatarMotionMode = (typeof AVATAR_MOTION_OPTIONS)[number]["value"];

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

function readThemeObject(settings: Record<string, unknown>): Record<string, unknown> {
  const theme = settings.theme;
  if (!theme || typeof theme !== "object" || Array.isArray(theme)) return {};
  return theme as Record<string, unknown>;
}

function readActiveThemePlugin(settings: Record<string, unknown>): string | null {
  const plugin = readThemeObject(settings).plugin;
  return typeof plugin === "string" && plugin ? plugin : null;
}

export function readActiveThemeSurface(settings: Record<string, unknown>): UiSurfaceStyle {
  const surface = readThemeObject(settings).surface;
  return surface === "crisp" || surface === "glass" || surface === "cozy" ? surface : "cozy";
}

export function readActiveThemeAvatar(settings: Record<string, unknown>): AvatarLook | null {
  const raw = readThemeObject(settings).avatar;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return normalizeAvatarLook(
    raw as Partial<Record<keyof AvatarLook, unknown>>,
    DEFAULT_THERMY_LOOK,
  );
}

function readCachedThemeSurface(): UiSurfaceStyle {
  if (typeof window === "undefined") return "cozy";
  try {
    const raw =
      window.localStorage.getItem(THEME_SURFACE_STORAGE_KEY) ||
      window.localStorage.getItem(LEGACY_UI_STYLE_STORAGE_KEY);
    return raw === "crisp" || raw === "glass" || raw === "cozy" ? raw : "cozy";
  } catch {
    return "cozy";
  }
}

function applyThemeSurfaceDom(surface: UiSurfaceStyle) {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.dataset.uiStyle !== surface) {
      root.setAttribute("data-theme-switching", "");
      root.dataset.uiStyle = surface;
      void root.offsetHeight;
      root.removeAttribute("data-theme-switching");
    }
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_SURFACE_STORAGE_KEY, surface);
      window.localStorage.removeItem(LEGACY_UI_STYLE_STORAGE_KEY);
    } catch {
      // Storage unavailable; DOM attribute still applies for current session.
    }
  }
}

function isDefaultThermyLook(look: AvatarLook): boolean {
  return (
    look.shape === DEFAULT_THERMY_LOOK.shape &&
    look.color === DEFAULT_THERMY_LOOK.color &&
    look.mood === DEFAULT_THERMY_LOOK.mood &&
    look.head === DEFAULT_THERMY_LOOK.head &&
    look.face === DEFAULT_THERMY_LOOK.face &&
    look.outfit === DEFAULT_THERMY_LOOK.outfit &&
    look.tint === DEFAULT_THERMY_LOOK.tint
  );
}

export function formatThemeTraits(theme?: Api.ThemeMeta): string {
  const modes = formatThemeModes(theme?.modes);
  return theme?.gpuEffect ? `${modes} · Canvas / GPU effect` : modes;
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
  if (raw === "user-accounts") return "users";
  return raw;
}

function ProviderSamplingRow({
  provider,
  disabled,
  onPatch,
  onError,
}: {
  provider: Api.ProviderRecord;
  disabled: boolean;
  onPatch: (id: string, patch: Api.UpdateProviderPatch) => void;
  onError: (msg: string) => void;
}) {
  const [tempDraft, setTempDraft] = useState(
    provider.temperature !== undefined ? String(provider.temperature) : "",
  );
  const [topPDraft, setTopPDraft] = useState(
    provider.topP !== undefined ? String(provider.topP) : "",
  );
  const effortId = useId();
  const tempId = useId();
  const topPId = useId();

  useEffect(() => {
    setTempDraft(provider.temperature !== undefined ? String(provider.temperature) : "");
  }, [provider.temperature]);

  useEffect(() => {
    setTopPDraft(provider.topP !== undefined ? String(provider.topP) : "");
  }, [provider.topP]);

  const commitTemp = () => {
    const t = tempDraft.trim();
    if (!t) {
      if (provider.temperature !== undefined) onPatch(provider.id, { temperature: null });
      return;
    }
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || n > 2) {
      onError("Temperature must be a number between 0 and 2.");
      setTempDraft(provider.temperature !== undefined ? String(provider.temperature) : "");
      return;
    }
    if (n !== provider.temperature) onPatch(provider.id, { temperature: n });
  };

  const commitTopP = () => {
    const t = topPDraft.trim();
    if (!t) {
      if (provider.topP !== undefined) onPatch(provider.id, { topP: null });
      return;
    }
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0 || n > 1) {
      onError("Top P must be a number greater than 0 and at most 1.");
      setTopPDraft(provider.topP !== undefined ? String(provider.topP) : "");
      return;
    }
    if (n !== provider.topP) onPatch(provider.id, { topP: n });
  };

  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-2"
      data-testid={`provider-sampling-${provider.id}`}
    >
      <div className="flex items-center gap-1.5">
        <label htmlFor={effortId} className="shrink-0 text-xs font-medium text-soft">
          Default effort
        </label>
        <M.Select
          id={effortId}
          value={provider.defaultEffort ?? "default"}
          disabled={disabled}
          onChange={(e) => {
            const v = e.target.value as Api.ReasoningEffort;
            onPatch(provider.id, { defaultEffort: v === "default" ? null : v });
          }}
          className="w-28 [&_select]:h-7 [&_select]:text-xs"
        >
          {MP.EFFORT_OPTIONS.map((opt) => (
            <P.NativeSelectOption key={opt.value} value={opt.value}>
              {opt.label}
            </P.NativeSelectOption>
          ))}
        </M.Select>
      </div>
      <div className="flex items-center gap-1.5">
        <label htmlFor={tempId} className="shrink-0 text-xs font-medium text-soft">
          Temp
        </label>
        <M.TextInput
          id={tempId}
          type="number"
          min={0}
          max={2}
          step={0.1}
          value={tempDraft}
          disabled={disabled}
          placeholder="auto"
          onChange={(e) => setTempDraft(e.target.value)}
          onBlur={commitTemp}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitTemp();
            }
          }}
          className="h-7 w-20 font-mono text-xs tabular-nums"
        />
      </div>
      <div className="flex items-center gap-1.5">
        <label htmlFor={topPId} className="shrink-0 text-xs font-medium text-soft">
          Top P
        </label>
        <M.TextInput
          id={topPId}
          type="number"
          min={0.01}
          max={1}
          step={0.05}
          value={topPDraft}
          disabled={disabled}
          placeholder="auto"
          onChange={(e) => setTopPDraft(e.target.value)}
          onBlur={commitTopP}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitTopP();
            }
          }}
          className="h-7 w-20 font-mono text-xs tabular-nums"
        />
      </div>
    </div>
  );
}

type ProviderAuthPresentation = Readonly<{
  tone: M.Tone;
  label: string;
  meta?: string;
  alert?: Readonly<{ tone: "wrong" | "needs"; text: string }>;
  needsAttention: boolean;
}>;

function readReauthProviderParam(): string {
  const h = window.location.hash || "";
  const qIdx = h.indexOf("?");
  if (qIdx < 0) return "";
  return new URLSearchParams(h.slice(qIdx + 1)).get("reauth")?.trim() ?? "";
}

function formatTokenExpiryShort(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return undefined;
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return "Expired";
  const hours = Math.round(diffMs / 3_600_000);
  if (hours < 1) {
    const mins = Math.max(1, Math.round(diffMs / 60_000));
    return `Expires in ${mins}m`;
  }
  if (hours < 48) return `Expires in ${hours}h`;
  const days = Math.round(hours / 24);
  return `Expires in ${days}d`;
}

function supportsProviderSignIn(
  p: Api.ProviderRecord,
  catEntry?: Api.ProviderCatalogItem,
): boolean {
  return (
    p.authKind === "chatgpt_plan" ||
    p.authKind === "grok_plan" ||
    Boolean(catEntry?.signIn) ||
    catEntry?.connect === "device"
  );
}

export function supportsProviderKeyUpdate(
  p: Pick<Api.ProviderRecord, "authKind" | "hasSecret">,
  catEntry?: Pick<Api.ProviderCatalogItem, "connect">,
): boolean {
  if (p.authKind === "chatgpt_plan" || p.authKind === "grok_plan") return false;
  if (p.authKind === "service_account" || p.authKind === "api_key") return true;
  if (p.authKind === "gateway") return catEntry?.connect !== "device";
  if (p.authKind === "local_http") return true;
  return catEntry?.connect === "key";
}

function describeProviderAuth(
  p: Api.ProviderRecord,
  catEntry?: Api.ProviderCatalogItem,
): ProviderAuthPresentation {
  const canSignIn = supportsProviderSignIn(p, catEntry);
  const isOAuth =
    p.authKind === "chatgpt_plan" ||
    p.authKind === "grok_plan" ||
    (canSignIn && (p.authKind === "gateway" || Boolean(p.tokenExpiresAt) || Boolean(p.canRefresh)));
  const status = p.authStatus;
  if (status === "reauth_required") {
    return {
      tone: "wrong",
      label: isOAuth ? "Sign-in expired" : "Key rejected",
      alert: {
        tone: "wrong",
        text:
          p.authError ||
          (isOAuth
            ? "Sign-in session expired or was revoked. Sign in again to restore model access."
            : "Provider rejected the sealed credentials. Update the key to restore access."),
      },
      needsAttention: true,
    };
  }
  if (status === "expired") {
    return {
      tone: "wrong",
      label: "Sign-in expired",
      alert: {
        tone: "wrong",
        text: p.authError || "Access token expired. Sign in again to restore model access.",
      },
      needsAttention: true,
    };
  }
  if (status === "expiring") {
    return {
      tone: "needs",
      label: "Expiring soon",
      meta: formatTokenExpiryShort(p.tokenExpiresAt),
      alert: {
        tone: "needs",
        text: "Access token expires soon and cannot auto-refresh. Sign in again to avoid interrupting runs.",
      },
      needsAttention: true,
    };
  }
  if (status === "refreshable") {
    return {
      tone: "working",
      label: "Auto-refresh ready",
      meta: "Refreshes automatically on next request",
      needsAttention: false,
    };
  }
  if (status === "none" || !p.hasSecret) {
    return { tone: "none", label: "Keyless", needsAttention: false };
  }
  return {
    tone: "good",
    label: isOAuth ? "Signed in" : "Key sealed",
    meta: p.canRefresh ? "Auto-refresh active" : formatTokenExpiryShort(p.tokenExpiresAt),
    needsAttention: false,
  };
}

export function ProvidersTab({ setErr, setNote }: Feedback) {
  const [tests, setTests] = useState<Record<string, Api.ProviderTestResult>>({});
  const [testingId, setTestingId] = useState("");
  const [savingId, setSavingId] = useState("");
  const [editingEpId, setEditingEpId] = useState("");
  const [epDraft, setEpDraft] = useState("");
  const [epErr, setEpErr] = useState("");
  const [savingEpId, setSavingEpId] = useState("");
  const [reauthId, setReauthId] = useState("");
  const [updatingKeyId, setUpdatingKeyId] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [keyErr, setKeyErr] = useState("");
  const [savingKeyId, setSavingKeyId] = useState("");
  const [pricingOverride, setPricingOverride] = useState<Api.PricingSettings | null>(null);
  const [savingPricing, setSavingPricing] = useState(false);
  const consumedReauthParamRef = useRef("");
  const view = useAsync(async () => {
    const [c, l, pricingSettings] = await Promise.all([
      Api.getProviderCatalog(),
      Api.listProviders(),
      Api.getSettings(Api.PRICING_SETTING_KEY)
        .then((res) => Api.resolvePricingSettings(res.settings[Api.PRICING_SETTING_KEY]))
        .catch(() => Api.DEFAULT_PRICING_SETTINGS),
    ]);
    return { cat: c.providers, list: l.providers, pricing: pricingSettings };
  });
  const list = view.data?.list ?? [];
  const cat = view.data?.cat ?? null;
  const pricingSettings = pricingOverride ?? view.data?.pricing ?? Api.DEFAULT_PRICING_SETTINGS;

  const onToggleSubscriptionPricing = (next: boolean) => {
    const prev = pricingSettings;
    setErr("");
    setNote("");
    setSavingPricing(true);
    setPricingOverride({ modelSubscriptionCostWithApiPricing: next });
    void Api.updateSettings({
      patch: { [Api.PRICING_SETTING_KEY]: { modelSubscriptionCostWithApiPricing: next } },
    })
      .then(
        (res) => {
          const resolved = Api.resolvePricingSettings(res.settings[Api.PRICING_SETTING_KEY]);
          setPricingOverride(resolved);
          setNote(
            resolved.modelSubscriptionCostWithApiPricing
              ? "Subscription plans now estimate cost using public API pricing."
              : "Subscription plans now report cost as unmetered.",
          );
        },
        (e) => {
          setPricingOverride(prev);
          setErr(Api.errMsg(e));
        },
      )
      .finally(() => setSavingPricing(false));
  };

  useEffect(() => {
    const applyHashReauth = () => {
      const targetId = readReauthProviderParam();
      if (!targetId || consumedReauthParamRef.current === targetId || !list.length) return;
      const target = list.find((p) => p.id === targetId);
      if (!target) return;
      consumedReauthParamRef.current = targetId;
      const entry = cat?.find((c) => c.id === target.kind);
      setEditingEpId("");
      setEpErr("");
      if (supportsProviderSignIn(target, entry)) {
        setUpdatingKeyId("");
        setKeyErr("");
        setReauthId(target.id);
      } else if (supportsProviderKeyUpdate(target, entry)) {
        setReauthId("");
        setKeyDraft("");
        setKeyErr("");
        setUpdatingKeyId(target.id);
      }
    };
    applyHashReauth();
    window.addEventListener("hashchange", applyHashReauth);
    return () => window.removeEventListener("hashchange", applyHashReauth);
  }, [list, cat]);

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
    setReauthId("");
    setUpdatingKeyId("");
    setKeyErr("");
    setEditingEpId(p.id);
    setEpDraft(p.baseUrl ?? "");
    setEpErr("");
  };

  const toggleReauth = (p: Api.ProviderRecord) => {
    if (reauthId === p.id) {
      setReauthId("");
      return;
    }
    setEditingEpId("");
    setEpErr("");
    setUpdatingKeyId("");
    setKeyErr("");
    setReauthId(p.id);
  };

  const toggleUpdateKey = (p: Api.ProviderRecord) => {
    if (updatingKeyId === p.id) {
      setUpdatingKeyId("");
      setKeyDraft("");
      setKeyErr("");
      return;
    }
    setEditingEpId("");
    setEpErr("");
    setReauthId("");
    setKeyDraft("");
    setKeyErr("");
    setUpdatingKeyId(p.id);
  };

  const onSaveCredentials = (p: Api.ProviderRecord) => (e: FormEvent) => {
    e.preventDefault();
    const secret = keyDraft.trim();
    const isServiceAccount = p.authKind === "service_account";
    if (!secret) {
      setKeyErr(
        isServiceAccount ? "Paste the service-account JSON credentials." : "Enter an API key.",
      );
      return;
    }
    setErr("");
    setNote("");
    setKeyErr("");
    setSavingKeyId(p.id);
    const body = isServiceAccount ? { serviceAccount: secret } : { apiKey: secret };
    void Api.updateProviderCredentials(p.id, body)
      .then(
        async () => {
          setUpdatingKeyId("");
          setKeyDraft("");
          setKeyErr("");
          MP.invalidateProviderModelsCache(p.id);
          setTests((m) => {
            if (!(p.id in m)) return m;
            const next = { ...m };
            delete next[p.id];
            return next;
          });
          await view.refresh();
          setNote(
            p.hasSecret
              ? `Updated credentials for ${p.name}. Active runs and defaults preserved.`
              : `Added API key for ${p.name}. Active runs and defaults preserved.`,
          );
        },
        (er) => setKeyErr(Api.errMsg(er)),
      )
      .finally(() => setSavingKeyId(""));
  };

  const onReauthDone = async (p: Api.ProviderRecord) => {
    setReauthId("");
    setErr("");
    MP.invalidateProviderModelsCache(p.id);
    setTests((m) => {
      if (!(p.id in m)) return m;
      const next = { ...m };
      delete next[p.id];
      return next;
    });
    await view.refresh();
    setNote(`Signed in again to ${p.name}. Credentials updated in place.`);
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
          MP.invalidateProviderModelsCache(p.id);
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
        async (r) => {
          setTests((m) => ({ ...m, [p.id]: r }));
          if (r.ok && r.refreshed) MP.invalidateProviderModelsCache(p.id);
          await view.refresh();
        },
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
              const catEntry = cat?.find((c) => c.id === p.kind);
              const auth = describeProviderAuth(p, catEntry);
              const canSignIn = supportsProviderSignIn(p, catEntry);
              const canUpdateKey = supportsProviderKeyUpdate(p, catEntry);
              const isEditingEp = editingEpId === p.id;
              const isReauthing = reauthId === p.id;
              const isUpdatingKey = updatingKeyId === p.id;
              const attentionBtnCls =
                "border-brand-accent/50 text-brand-accent hover:bg-brand-accent/10 hover:text-brand-accent";
              const signInEntry: Api.ProviderCatalogItem = catEntry ?? {
                id: p.kind,
                name: p.name,
                about: "",
                group: "sign-in",
                connect: "device",
                signIn: true,
              };
              const sublineParts = [p.baseUrl, auth.meta].filter(Boolean);
              return (
                <div
                  key={p.id}
                  data-testid={`provider-row-${p.id}`}
                  className="flex flex-col gap-2.5 px-4 py-3"
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span className="mt-0.5 shrink-0">
                        <ProviderMark entry={MP.providerMarkEntry(p, cat)} size={20} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <strong className="min-w-0 break-words text-[13.5px] font-semibold text-foreground">
                            {p.name}
                          </strong>
                          <P.Badge variant="outline" className="font-mono text-[11px]">
                            {p.kind}
                          </P.Badge>
                          <span data-testid={`provider-auth-status-${p.id}`}>
                            <M.Status tone={auth.tone}>{auth.label}</M.Status>
                          </span>
                          {list.length > 1 && p.isDefault && (
                            <P.Badge
                              variant="outline"
                              className="border-brand-accent/40 text-[11px] text-brand-accent"
                            >
                              Workspace default
                            </P.Badge>
                          )}
                        </div>
                        {sublineParts.length > 0 && (
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-quiet">
                            {p.baseUrl && <span className="truncate font-mono">{p.baseUrl}</span>}
                            {p.baseUrl && auth.meta && <span aria-hidden="true">·</span>}
                            {auth.meta && <span>{auth.meta}</span>}
                          </div>
                        )}
                      </div>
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
                      {canSignIn && (
                        <P.Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid={`provider-reauth-btn-${p.id}`}
                          onClick={() => toggleReauth(p)}
                          className={
                            auth.needsAttention && !isReauthing ? attentionBtnCls : undefined
                          }
                        >
                          {isReauthing ? "Close" : "Sign in again"}
                        </P.Button>
                      )}
                      {canUpdateKey && (
                        <P.Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid={`provider-update-key-btn-${p.id}`}
                          disabled={savingKeyId === p.id}
                          onClick={() => toggleUpdateKey(p)}
                          className={
                            auth.needsAttention && !canSignIn && !isUpdatingKey
                              ? attentionBtnCls
                              : undefined
                          }
                        >
                          {isUpdatingKey
                            ? "Close"
                            : p.authKind === "service_account"
                              ? "Update credentials"
                              : p.hasSecret
                                ? "Update key"
                                : "Add key"}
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
                  {auth.alert && !isReauthing && !isUpdatingKey && (
                    <div
                      data-testid={`provider-auth-alert-${p.id}`}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-sm border px-3 py-2 text-xs ${
                        auth.alert.tone === "wrong"
                          ? "border-wrong-edge bg-wrong-tint/40 text-wrong"
                          : "border-needs-edge bg-needs-tint/40 text-needs"
                      }`}
                    >
                      <span className="min-w-0 flex-1 break-words">{auth.alert.text}</span>
                      {(canSignIn || canUpdateKey) && (
                        <P.Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => (canSignIn ? toggleReauth(p) : toggleUpdateKey(p))}
                          className="shrink-0 bg-card text-foreground"
                        >
                          {canSignIn
                            ? "Sign in again"
                            : p.authKind === "service_account"
                              ? "Update credentials"
                              : p.hasSecret
                                ? "Update key"
                                : "Add key"}
                        </P.Button>
                      )}
                    </div>
                  )}
                  {isReauthing && (
                    <div
                      data-testid={`provider-reauth-panel-${p.id}`}
                      className="flex flex-col gap-2.5 rounded-sm border bg-sidebar/50 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-foreground">
                            Sign in again · {p.name}
                          </div>
                          <div className="text-xs text-quiet">
                            Updates sealed credentials in place — active runs and model defaults are
                            preserved.
                          </div>
                        </div>
                        <P.Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setReauthId("")}
                        >
                          Cancel
                        </P.Button>
                      </div>
                      <ProviderSignInFlow
                        key={`reauth-${p.id}`}
                        entry={signInEntry}
                        providerId={p.id}
                        providerName={p.name}
                        autoStart
                        onConnected={() => onReauthDone(p)}
                      />
                    </div>
                  )}
                  {isUpdatingKey && (
                    <form
                      data-testid={`provider-update-key-panel-${p.id}`}
                      onSubmit={onSaveCredentials(p)}
                      className="flex flex-col gap-2 rounded-sm border bg-sidebar/50 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <label htmlFor={`cred-${p.id}`} className="font-medium text-foreground">
                          {p.authKind === "service_account"
                            ? "New service-account JSON"
                            : p.hasSecret
                              ? "New API key"
                              : "API key"}
                        </label>
                        <span className="text-quiet">
                          {p.hasSecret
                            ? "Replaces sealed secret in place — active runs and defaults are preserved."
                            : "Seals an API key in place for Bearer authentication — active runs and defaults are preserved."}
                        </span>
                      </div>
                      {p.authKind === "service_account" ? (
                        <M.TextArea
                          id={`cred-${p.id}`}
                          rows={4}
                          value={keyDraft}
                          onChange={(e) => {
                            setKeyDraft(e.target.value);
                            if (keyErr) setKeyErr("");
                          }}
                          placeholder='{"type":"service_account","client_email":"...","private_key":"..."}'
                          className="w-full font-mono text-base sm:text-xs"
                          disabled={savingKeyId === p.id}
                        />
                      ) : (
                        <M.TextInput
                          id={`cred-${p.id}`}
                          type="password"
                          autoComplete="off"
                          value={keyDraft}
                          onChange={(e) => {
                            setKeyDraft(e.target.value);
                            if (keyErr) setKeyErr("");
                          }}
                          placeholder={p.hasSecret ? "Paste new API key..." : "Paste API key..."}
                          className="w-full min-w-0 max-w-none font-mono text-base sm:min-w-[220px] sm:flex-1 sm:text-xs"
                          disabled={savingKeyId === p.id}
                        />
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <P.Button
                          type="submit"
                          size="xs"
                          variant="outline"
                          disabled={savingKeyId === p.id || !keyDraft.trim()}
                        >
                          {savingKeyId === p.id ? "Saving..." : "Save credentials"}
                        </P.Button>
                        <P.Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={savingKeyId === p.id}
                          onClick={() => {
                            setUpdatingKeyId("");
                            setKeyDraft("");
                            setKeyErr("");
                          }}
                        >
                          Cancel
                        </P.Button>
                      </div>
                      {keyErr && <M.FormError>{keyErr}</M.FormError>}
                    </form>
                  )}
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
                          className="w-full min-w-0 max-w-none font-mono text-base sm:min-w-[220px] sm:flex-1 sm:text-xs"
                          disabled={savingEpId === p.id}
                        />
                        <P.Button
                          type="submit"
                          size="xs"
                          variant="outline"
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
                  <ProviderSamplingRow
                    provider={p}
                    disabled={savingId === p.id}
                    onPatch={onPatch}
                    onError={setErr}
                  />
                  {r && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <M.Status tone={r.ok ? "good" : "wrong"}>
                        {r.ok
                          ? `Connected · ${r.latencyMs} ms${r.refreshed ? " · token refreshed" : ""}`
                          : "Check failed"}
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
        <div
          data-testid="provider-subscription-pricing-row"
          className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border bg-card px-4 py-3"
        >
          <div className="min-w-0 flex-1">
            <label
              htmlFor="providers-subscription-pricing-switch"
              className="block cursor-pointer text-[13px] font-semibold text-foreground"
            >
              Use API price to model cost for subscription-based plans
            </label>
            <p className="mt-0.5 text-xs leading-relaxed text-quiet">
              Applies public API token pricing (such as OpenAI rates for ChatGPT/Codex plans) across
              runs, Explorer, and Dashboards so you can gauge cost scale.
            </p>
          </div>
          <div className="shrink-0">
            <P.Switch
              id="providers-subscription-pricing-switch"
              data-testid="providers-subscription-pricing-switch"
              checked={pricingSettings.modelSubscriptionCostWithApiPricing}
              disabled={savingPricing}
              onCheckedChange={onToggleSubscriptionPricing}
              aria-label="Use API price to model cost for subscription-based plans"
            />
          </div>
        </div>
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

export type GitCredAddTab = "https_pat" | "generate_ssh" | "paste_ssh";

const ADD_GIT_CRED_TABS = [
  { value: "https_pat", label: "HTTPS Token (PAT)" },
  { value: "generate_ssh", label: "Generate SSH Deploy Key" },
  { value: "paste_ssh", label: "Paste SSH Key" },
] as const;

type ForgeOption = "auto" | Api.GitForge;

const FORGE_OPTIONS: readonly { value: ForgeOption; label: string }[] = [
  { value: "auto", label: "Auto-detect from host" },
  { value: "github", label: "GitHub" },
  { value: "gitlab", label: "GitLab" },
  { value: "gitea", label: "Gitea / Forgejo" },
  { value: "generic", label: "Generic Git server" },
];

export function formatGitCredentialKind(kind: Api.GitCredentialKind): string {
  return kind === "https_pat" ? "HTTPS PAT" : "SSH Key";
}

export function formatGitCredentialScope(
  cred: Pick<Api.GitCredentialSummary, "host" | "pathPrefix">,
): string {
  return cred.pathPrefix ? `${cred.host}/${cred.pathPrefix}` : cred.host;
}

export function inferGitForgeFromHost(rawHost: string): Api.GitForge | null {
  const host = Api.normalizeGitHost(rawHost);
  if (!host) return null;
  if (host === "github.com" || host === "ssh.github.com" || host.endsWith(".github.com")) {
    return "github";
  }
  if (host === "gitlab.com" || host === "altssh.gitlab.com" || host.endsWith(".gitlab.com")) {
    return "gitlab";
  }
  if (host === "codeberg.org" || host.startsWith("gitea.") || host.includes(".gitea.")) {
    return "gitea";
  }
  return null;
}

export function formatGitTestSummary(result: Api.TestGitCredentialResult): string {
  if (!result.ok) {
    return result.error?.trim() || "Connection failed.";
  }
  const branch = result.defaultBranch?.trim() || "HEAD";
  const count =
    typeof result.refCount === "number" && Number.isFinite(result.refCount) ? result.refCount : 0;
  const refsLabel = `${count} ${count === 1 ? "ref" : "refs"}`;
  return `Connected · ${branch} · ${refsLabel} (${result.latencyMs}ms)`;
}

export function defaultTestRepoPlaceholder(
  cred: Pick<Api.GitCredentialSummary, "kind" | "host" | "pathPrefix">,
): string {
  const path = cred.pathPrefix
    ? cred.pathPrefix.includes("/")
      ? cred.pathPrefix
      : `${cred.pathPrefix}/repo`
    : "org/repo";
  return cred.kind === "ssh_key"
    ? `git@${cred.host}:${path}.git`
    : `https://${cred.host}/${path}.git`;
}

function CopyPublicKeyBlock({
  publicKey,
  fingerprint,
  knownHostsPinned,
  testId,
}: {
  publicKey: string | null;
  fingerprint: string | null;
  knownHostsPinned?: boolean;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (!publicKey && !fingerprint) return null;

  const onCopy = () => {
    if (!publicKey) return;
    void M.copyText(publicKey).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div
      data-testid={testId}
      className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-border bg-sidebar/50 px-3 py-2"
    >
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span className="font-medium text-foreground">SSH public key</span>
          {fingerprint && (
            <span className="break-all font-mono text-[11px] text-quiet">{fingerprint}</span>
          )}
        </div>
        {publicKey && (
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onCopy}
            className="h-6 shrink-0 self-start gap-1.5 px-2 text-xs sm:self-auto"
          >
            {copied ? (
              <>
                <CheckIcon className="size-3 text-good" aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <CopyIcon className="size-3" aria-hidden="true" />
                Copy public key
              </>
            )}
          </P.Button>
        )}
      </div>
      {publicKey && (
        <code className="block break-all font-mono text-[11.5px] leading-relaxed text-soft select-all">
          {publicKey}
        </code>
      )}
      {knownHostsPinned && (
        <span className="text-[11px] text-quiet">
          Pinned known_hosts active (StrictHostKeyChecking=yes)
        </span>
      )}
    </div>
  );
}

type GitCredMetaState = {
  name: string;
  host: string;
  pathPrefix: string;
  forge: ForgeOption;
};

function GitCredentialMetaFields({
  idPrefix,
  values,
  onPatch,
  disabled,
  namePlaceholder = "GitHub PAT",
  compact = false,
}: {
  idPrefix: string;
  values: GitCredMetaState;
  onPatch: (patch: Partial<GitCredMetaState>) => void;
  disabled: boolean;
  namePlaceholder?: string;
  compact?: boolean;
}) {
  return (
    <div
      className={
        compact ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : "grid grid-cols-1 gap-4 sm:grid-cols-2"
      }
    >
      <M.Field
        label={compact ? "Name" : "Credential name"}
        help="Label shown in Setup and New Campaign selectors (for example, GitHub org PAT)."
        htmlFor={`${idPrefix}-name`}
      >
        <M.TextInput
          id={`${idPrefix}-name`}
          required
          value={values.name}
          disabled={disabled}
          onChange={(e) => onPatch({ name: e.target.value })}
          placeholder={namePlaceholder}
          className="max-w-none text-base sm:text-sm"
        />
      </M.Field>
      <M.Field
        label="Host"
        help="Exact Git host bound to this credential (for example, github.com or gitlab.example.com). Credentials are never sent to other hosts."
        htmlFor={`${idPrefix}-host`}
      >
        <M.TextInput
          id={`${idPrefix}-host`}
          required
          value={values.host}
          disabled={disabled}
          onChange={(e) => onPatch({ host: e.target.value })}
          placeholder="github.com"
          className="max-w-none font-mono text-base sm:text-xs"
        />
      </M.Field>
      <M.Field
        label={compact ? "Path prefix (optional)" : "Org or repo path prefix (optional)"}
        help="Restrict auto-matching to repositories under this org or org/repo path. Longer prefixes take priority over host-wide defaults."
        htmlFor={`${idPrefix}-prefix`}
      >
        <M.TextInput
          id={`${idPrefix}-prefix`}
          value={values.pathPrefix}
          disabled={disabled}
          onChange={(e) => onPatch({ pathPrefix: e.target.value })}
          placeholder="my-org or my-org/repo"
          className="max-w-none font-mono text-base sm:text-xs"
        />
      </M.Field>
      <M.Field
        label={compact ? "Forge" : "Forge (optional)"}
        help="Forge type used for default HTTPS usernames and pull/merge request APIs."
        htmlFor={`${idPrefix}-forge`}
      >
        <M.Select
          id={`${idPrefix}-forge`}
          value={values.forge}
          disabled={disabled}
          onChange={(e) => onPatch({ forge: e.target.value as ForgeOption })}
          className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
        >
          {FORGE_OPTIONS.map((o) => (
            <P.NativeSelectOption key={o.value} value={o.value}>
              {o.label}
            </P.NativeSelectOption>
          ))}
        </M.Select>
      </M.Field>
    </div>
  );
}

type EditGitCredDraft = GitCredMetaState & {
  username: string;
  token: string;
  privateKey: string;
  passphrase: string;
  clearPassphrase: boolean;
  knownHosts: string;
  apiBase: string;
  isDefault: boolean;
};

function createEditDraft(cred: Api.GitCredentialSummary): EditGitCredDraft {
  return {
    name: cred.name,
    host: cred.host,
    pathPrefix: cred.pathPrefix ?? "",
    forge: cred.forge ?? "auto",
    username: cred.username ?? "",
    token: "",
    privateKey: "",
    passphrase: "",
    clearPassphrase: false,
    knownHosts: cred.knownHosts ?? "",
    apiBase: cred.apiBase ?? "",
    isDefault: cred.isDefault,
  };
}

export type GitCredentialsPanelProps = Readonly<{
  credentials: readonly Api.GitCredentialSummary[];
  loading: boolean;
  error: string;
  onReload: () => void;
  onUpdated: (note: string) => void | Promise<void>;
  onError: (msg: string) => void;
  initialTestResults?: Readonly<Record<string, Api.TestGitCredentialResult>>;
  initialTestingDrawerId?: string;
  initialEditingId?: string;
  newlyGenerated?: Api.GitCredentialSummary | null;
  onDismissGenerated?: () => void;
}>;

export function GitCredentialsPanel({
  credentials,
  loading,
  error,
  onReload,
  onUpdated,
  onError,
  initialTestResults,
  initialTestingDrawerId = "",
  initialEditingId = "",
  newlyGenerated = null,
  onDismissGenerated,
}: GitCredentialsPanelProps) {
  const idPrefix = useId();
  const [testResults, setTestResults] = useState<Record<string, Api.TestGitCredentialResult>>(() =>
    initialTestResults ? { ...initialTestResults } : {},
  );
  const [testingDrawerId, setTestingDrawerId] = useState(initialTestingDrawerId);
  const [testRepoUrls, setTestRepoUrls] = useState<Record<string, string>>({});
  const [testErrs, setTestErrs] = useState<Record<string, string>>({});
  const [testingId, setTestingId] = useState("");
  const [editingId, setEditingId] = useState(initialEditingId);
  const [editDraft, setEditDraft] = useState<EditGitCredDraft | null>(() => {
    if (!initialEditingId) return null;
    const found = credentials.find((c) => c.id === initialEditingId);
    return found ? createEditDraft(found) : null;
  });
  const [editErr, setEditErr] = useState("");
  const [savingEditId, setSavingEditId] = useState("");
  const [removingId, setRemovingId] = useState("");

  const toggleTestDrawer = (cred: Api.GitCredentialSummary) => {
    if (testingDrawerId === cred.id) {
      setTestingDrawerId("");
      return;
    }
    setEditingId("");
    setEditDraft(null);
    setEditErr("");
    setTestingDrawerId(cred.id);
    setTestErrs((prev) => ({ ...prev, [cred.id]: "" }));
  };

  const toggleEditDrawer = (cred: Api.GitCredentialSummary) => {
    if (editingId === cred.id) {
      setEditingId("");
      setEditDraft(null);
      setEditErr("");
      return;
    }
    setTestingDrawerId("");
    setEditingId(cred.id);
    setEditDraft(createEditDraft(cred));
    setEditErr("");
  };

  const onRunTest = (cred: Api.GitCredentialSummary) => (e: FormEvent) => {
    e.preventDefault();
    const rawUrl = (testRepoUrls[cred.id] ?? "").trim();
    const safe = Api.validateSafeRepoUrl(rawUrl);
    if (!safe.ok) {
      setTestErrs((prev) => ({ ...prev, [cred.id]: safe.error }));
      return;
    }
    const expectedTransport = cred.kind === "https_pat" ? "https" : "ssh";
    if (safe.parsed.transport !== expectedTransport) {
      setTestErrs((prev) => ({
        ...prev,
        [cred.id]: `${formatGitCredentialKind(cred.kind)} credentials can only test ${expectedTransport.toUpperCase()} repository URLs.`,
      }));
      return;
    }
    if (!Api.hostsMatchWithAliases(cred.host, safe.parsed.host, safe.parsed.port)) {
      setTestErrs((prev) => ({
        ...prev,
        [cred.id]: `Repository host "${safe.parsed.host}" does not match credential host "${cred.host}".`,
      }));
      return;
    }
    setTestErrs((prev) => ({ ...prev, [cred.id]: "" }));
    onError("");
    setTestingId(cred.id);
    void Api.testGitCredential({ credentialId: cred.id, repoUrl: rawUrl })
      .then(
        (res) => setTestResults((prev) => ({ ...prev, [cred.id]: res })),
        (er) => setTestErrs((prev) => ({ ...prev, [cred.id]: Api.errMsg(er) })),
      )
      .finally(() => setTestingId(""));
  };

  const onSaveEdit = (cred: Api.GitCredentialSummary) => (e: FormEvent) => {
    e.preventDefault();
    if (!editDraft) return;
    const name = editDraft.name.trim();
    const host = Api.normalizeGitHost(editDraft.host);
    if (!name) {
      setEditErr("Credential name is required.");
      return;
    }
    if (!host) {
      setEditErr("Host is required (for example, github.com).");
      return;
    }
    const pathPrefix = Api.normalizePathPrefix(editDraft.pathPrefix);
    const forge: Api.GitForge | null =
      editDraft.forge === "auto" ? inferGitForgeFromHost(host) : editDraft.forge;
    const patch: Api.UpdateGitCredentialInput = {
      name,
      host,
      pathPrefix,
      forge,
      isDefault: editDraft.isDefault,
      ...(cred.kind === "https_pat"
        ? {
            username: editDraft.username.trim() || null,
            apiBase: editDraft.apiBase.trim() || null,
            ...(editDraft.token.trim() ? { token: editDraft.token.trim() } : {}),
          }
        : {
            knownHosts: editDraft.knownHosts.trim() || null,
            ...(editDraft.privateKey.trim() ? { privateKey: editDraft.privateKey.trim() } : {}),
            ...(editDraft.clearPassphrase
              ? { passphrase: null }
              : editDraft.passphrase
                ? { passphrase: editDraft.passphrase }
                : {}),
          }),
    };
    setEditErr("");
    onError("");
    setSavingEditId(cred.id);
    void Api.updateGitCredential(cred.id, patch)
      .then(
        async () => {
          setEditingId("");
          setEditDraft(null);
          setTestResults((prev) => {
            if (!(cred.id in prev)) return prev;
            const next = { ...prev };
            delete next[cred.id];
            return next;
          });
          await onUpdated(`Updated Git credential "${name}".`);
        },
        (er) => setEditErr(Api.errMsg(er)),
      )
      .finally(() => setSavingEditId(""));
  };

  const onRemove = (cred: Api.GitCredentialSummary) => () => {
    onError("");
    setRemovingId(cred.id);
    void Api.deleteGitCredential(cred.id)
      .then(
        async () => {
          if (editingId === cred.id) {
            setEditingId("");
            setEditDraft(null);
          }
          if (testingDrawerId === cred.id) {
            setTestingDrawerId("");
          }
          if (newlyGenerated?.id === cred.id) {
            onDismissGenerated?.();
          }
          setTestResults((prev) => {
            if (!(cred.id in prev)) return prev;
            const next = { ...prev };
            delete next[cred.id];
            return next;
          });
          await onUpdated(`Removed Git credential "${cred.name}".`);
        },
        (er) => onError(Api.errMsg(er)),
      )
      .finally(() => setRemovingId(""));
  };

  return (
    <div data-testid="git-credentials-panel" className="flex min-w-0 flex-col gap-4">
      <M.Callout
        tone="neutral"
        data-testid="git-credentials-security-note"
        className="px-3.5 py-2.5"
      >
        <span className="text-xs text-soft">
          Credentials are <strong className="font-medium text-foreground">AES-256-GCM</strong>{" "}
          sealed on Control, never returned to the browser or MCP, and never exposed to workers or
          runners.
        </span>
      </M.Callout>

      {newlyGenerated?.sshPublicKey && (
        <M.Callout
          tone="good"
          title={`Ed25519 deploy key ready: ${newlyGenerated.name}`}
          data-testid="generated-ssh-key-callout"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <P.Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setTestingDrawerId(newlyGenerated.id);
                  setEditingId("");
                  setEditDraft(null);
                }}
              >
                Test on repo
              </P.Button>
              {onDismissGenerated && (
                <P.Button type="button" size="xs" variant="ghost" onClick={onDismissGenerated}>
                  Dismiss
                </P.Button>
              )}
            </div>
          }
        >
          <div className="flex min-w-0 flex-col gap-2 pt-1">
            <p className="text-xs text-soft">
              Add this public key to your repository&apos;s Deploy Keys on{" "}
              <span className="font-mono text-foreground">{newlyGenerated.host}</span> (enable write
              access if pushing champions). The private key stays sealed on Control.
            </p>
            <CopyPublicKeyBlock
              publicKey={newlyGenerated.sshPublicKey}
              fingerprint={newlyGenerated.fingerprint}
              knownHostsPinned={Boolean(newlyGenerated.knownHosts)}
              testId="generated-ssh-pubkey-block"
            />
          </div>
        </M.Callout>
      )}

      {loading ? (
        <M.Loading what="Loading Git credentials" />
      ) : error ? (
        <M.Failure said={error} again={onReload} />
      ) : credentials.length === 0 ? (
        <M.Nothing>
          No Git credentials saved yet. Public repositories clone without credentials; add an HTTPS
          token or SSH deploy key below for private repositories or champion sync.
        </M.Nothing>
      ) : (
        <div
          data-testid="git-credentials-list"
          className="divide-y overflow-hidden rounded-md border bg-card"
        >
          {credentials.map((cred) => {
            const isTestingOpen = testingDrawerId === cred.id;
            const isEditing = editingId === cred.id && editDraft !== null;
            const testRes = testResults[cred.id];
            const testErr = testErrs[cred.id] ?? "";
            const isTestBusy = testingId === cred.id;
            const isEditBusy = savingEditId === cred.id;
            const isRemoving = removingId === cred.id;
            const scope = formatGitCredentialScope(cred);
            const metaParts = [
              scope,
              ...(cred.forge ? [cred.forge] : []),
              ...(cred.kind === "https_pat" && cred.username ? [`user: ${cred.username}`] : []),
              ...(cred.apiBase ? [`api: ${cred.apiBase}`] : []),
            ];

            return (
              <div
                key={cred.id}
                data-testid={`git-cred-row-${cred.id}`}
                className="flex min-w-0 flex-col gap-2.5 px-4 py-3"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="truncate text-[13.5px] font-semibold text-foreground">
                        {cred.name}
                      </strong>
                      <P.Badge variant="outline" className="font-mono text-[11px]">
                        {formatGitCredentialKind(cred.kind)}
                      </P.Badge>
                      <M.Status tone={cred.hasSecret ? "good" : "needs"}>
                        {cred.hasSecret ? "Secret sealed" : "Secret missing"}
                      </M.Status>
                      {cred.isDefault && (
                        <P.Badge
                          variant="outline"
                          className="border-brand-accent/40 text-[11px] text-brand-accent"
                        >
                          Default
                        </P.Badge>
                      )}
                    </div>
                    <div className="mt-0.5 break-all font-mono text-xs text-quiet">
                      {metaParts.join(" · ")}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isRemoving || isEditBusy}
                      onClick={() => toggleTestDrawer(cred)}
                    >
                      {isTestingOpen ? "Close test" : "Test"}
                    </P.Button>
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isRemoving || isTestBusy}
                      onClick={() => toggleEditDrawer(cred)}
                    >
                      {isEditing ? "Close" : "Edit / Rotate"}
                    </P.Button>
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isRemoving || isEditBusy || isTestBusy}
                      onClick={onRemove(cred)}
                      className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                    >
                      {isRemoving ? "Removing..." : "Remove"}
                    </P.Button>
                  </div>
                </div>

                {cred.kind === "ssh_key" && (cred.sshPublicKey || cred.fingerprint) && (
                  <CopyPublicKeyBlock
                    publicKey={cred.sshPublicKey}
                    fingerprint={cred.fingerprint}
                    knownHostsPinned={Boolean(cred.knownHosts)}
                    testId={`git-cred-ssh-pub-${cred.id}`}
                  />
                )}

                {isTestingOpen && (
                  <form
                    onSubmit={onRunTest(cred)}
                    data-testid={`git-cred-test-drawer-${cred.id}`}
                    className="flex min-w-0 flex-col gap-2 rounded-sm border border-border bg-sidebar/50 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <label
                        htmlFor={`${idPrefix}-test-url-${cred.id}`}
                        className="font-medium text-foreground"
                      >
                        Test on repository
                      </label>
                      <span className="break-all font-mono text-quiet">Host: {scope}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <M.TextInput
                        id={`${idPrefix}-test-url-${cred.id}`}
                        value={testRepoUrls[cred.id] ?? ""}
                        onChange={(e) => {
                          const val = e.target.value;
                          setTestRepoUrls((prev) => ({ ...prev, [cred.id]: val }));
                          if (testErr) setTestErrs((prev) => ({ ...prev, [cred.id]: "" }));
                        }}
                        placeholder={defaultTestRepoPlaceholder(cred)}
                        className="w-full min-w-0 max-w-none font-mono text-base sm:min-w-[220px] sm:flex-1 sm:text-xs"
                        disabled={isTestBusy}
                      />
                      <P.Button
                        type="submit"
                        size="xs"
                        variant="outline"
                        disabled={isTestBusy || !(testRepoUrls[cred.id] ?? "").trim()}
                      >
                        {isTestBusy ? "Testing..." : "Run ls-remote"}
                      </P.Button>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isTestBusy}
                        onClick={() => setTestingDrawerId("")}
                      >
                        Cancel
                      </P.Button>
                    </div>
                    <p className="text-[11px] text-quiet">
                      Runs <span className="font-mono">git ls-remote</span> on Control without
                      cloning files to disk.
                    </p>
                    {testErr && <M.FormError>{testErr}</M.FormError>}
                  </form>
                )}

                {isEditing && editDraft && (
                  <form
                    onSubmit={onSaveEdit(cred)}
                    data-testid={`git-cred-edit-form-${cred.id}`}
                    className="flex min-w-0 flex-col gap-3 rounded-sm border border-border bg-sidebar/50 p-3"
                  >
                    <GitCredentialMetaFields
                      idPrefix={`${idPrefix}-edit-${cred.id}`}
                      values={editDraft}
                      onPatch={(patch) => setEditDraft((d) => (d ? { ...d, ...patch } : d))}
                      disabled={isEditBusy}
                      compact
                    />

                    {cred.kind === "https_pat" ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <M.Field
                          label="Rotate personal access token (optional)"
                          help="Enter a new token to replace the sealed secret, or leave blank to keep the existing token."
                          htmlFor={`${idPrefix}-edit-token-${cred.id}`}
                        >
                          <M.SecretInput
                            id={`${idPrefix}-edit-token-${cred.id}`}
                            label="personal access token"
                            value={editDraft.token}
                            disabled={isEditBusy}
                            placeholder="Leave blank to keep existing sealed token"
                            onChange={(e) =>
                              setEditDraft((d) => (d ? { ...d, token: e.target.value } : d))
                            }
                            className="max-w-none text-base sm:text-sm"
                          />
                        </M.Field>
                        <M.Field
                          label="HTTPS username (optional)"
                          help="Defaults to x-access-token for GitHub/Gitea or oauth2 for GitLab when blank."
                          htmlFor={`${idPrefix}-edit-user-${cred.id}`}
                        >
                          <M.TextInput
                            id={`${idPrefix}-edit-user-${cred.id}`}
                            value={editDraft.username}
                            disabled={isEditBusy}
                            placeholder="x-access-token"
                            onChange={(e) =>
                              setEditDraft((d) => (d ? { ...d, username: e.target.value } : d))
                            }
                            className="max-w-none font-mono text-base sm:text-xs"
                          />
                        </M.Field>
                        <div className="sm:col-span-2">
                          <M.Field
                            label="Forge API base URL (optional)"
                            help="Custom API base URL for self-hosted GitHub Enterprise, GitLab, or Gitea PR/MR sync."
                            htmlFor={`${idPrefix}-edit-api-${cred.id}`}
                          >
                            <M.TextInput
                              id={`${idPrefix}-edit-api-${cred.id}`}
                              value={editDraft.apiBase}
                              disabled={isEditBusy}
                              placeholder="https://git.example.com/api/v4"
                              onChange={(e) =>
                                setEditDraft((d) => (d ? { ...d, apiBase: e.target.value } : d))
                              }
                              className="max-w-none font-mono text-base sm:text-xs"
                            />
                          </M.Field>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-3">
                        <M.Field
                          label="Rotate SSH private key (optional)"
                          help="Paste a new OpenSSH or PEM private key to rotate the sealed secret, or leave blank to keep the current key."
                          htmlFor={`${idPrefix}-edit-priv-${cred.id}`}
                        >
                          <M.TextArea
                            id={`${idPrefix}-edit-priv-${cred.id}`}
                            rows={3}
                            spellCheck={false}
                            autoComplete="off"
                            value={editDraft.privateKey}
                            disabled={isEditBusy}
                            placeholder="Leave blank to keep existing sealed private key"
                            onChange={(e) =>
                              setEditDraft((d) => (d ? { ...d, privateKey: e.target.value } : d))
                            }
                            className="max-w-none font-mono text-base sm:text-xs"
                          />
                        </M.Field>
                        <M.Field
                          label="Rotate key passphrase (optional)"
                          help="Leave blank to keep the existing passphrase, or check Clear below to remove it."
                          htmlFor={`${idPrefix}-edit-pass-${cred.id}`}
                        >
                          <M.SecretInput
                            id={`${idPrefix}-edit-pass-${cred.id}`}
                            label="SSH key passphrase"
                            value={editDraft.passphrase}
                            disabled={isEditBusy || editDraft.clearPassphrase}
                            placeholder="Leave blank to keep existing passphrase"
                            onChange={(e) =>
                              setEditDraft((d) => (d ? { ...d, passphrase: e.target.value } : d))
                            }
                            className="max-w-none text-base sm:text-sm"
                          />
                        </M.Field>
                        <div className="flex items-center gap-2 text-xs text-soft">
                          <P.Checkbox
                            id={`${idPrefix}-edit-clear-pass-${cred.id}`}
                            checked={editDraft.clearPassphrase}
                            disabled={isEditBusy}
                            onCheckedChange={(checked) =>
                              setEditDraft((d) =>
                                d
                                  ? {
                                      ...d,
                                      clearPassphrase: checked === true,
                                      ...(checked === true ? { passphrase: "" } : {}),
                                    }
                                  : d,
                              )
                            }
                          />
                          <label
                            htmlFor={`${idPrefix}-edit-clear-pass-${cred.id}`}
                            className="cursor-pointer select-none"
                          >
                            Clear saved passphrase
                          </label>
                        </div>
                        <M.Field
                          label="Pinned known_hosts (optional)"
                          help="Supply host key line(s) to enforce StrictHostKeyChecking=yes; leave blank for accept-new."
                          htmlFor={`${idPrefix}-edit-kh-${cred.id}`}
                        >
                          <M.TextArea
                            id={`${idPrefix}-edit-kh-${cred.id}`}
                            rows={2}
                            spellCheck={false}
                            value={editDraft.knownHosts}
                            disabled={isEditBusy}
                            placeholder="github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5..."
                            onChange={(e) =>
                              setEditDraft((d) => (d ? { ...d, knownHosts: e.target.value } : d))
                            }
                            className="max-w-none font-mono text-base sm:text-xs"
                          />
                        </M.Field>
                      </div>
                    )}

                    <div className="flex items-center gap-2 text-xs text-soft">
                      <P.Checkbox
                        id={`${idPrefix}-edit-def-${cred.id}`}
                        checked={editDraft.isDefault}
                        disabled={isEditBusy}
                        onCheckedChange={(checked) =>
                          setEditDraft((d) => (d ? { ...d, isDefault: checked === true } : d))
                        }
                      />
                      <label
                        htmlFor={`${idPrefix}-edit-def-${cred.id}`}
                        className="cursor-pointer select-none"
                      >
                        Default credential for this host
                      </label>
                    </div>

                    {editErr && <M.FormError>{editErr}</M.FormError>}

                    <div className="flex flex-wrap items-center gap-2">
                      <P.Button type="submit" size="xs" variant="outline" disabled={isEditBusy}>
                        {isEditBusy ? "Saving..." : "Save changes"}
                      </P.Button>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isEditBusy}
                        onClick={() => {
                          setEditingId("");
                          setEditDraft(null);
                          setEditErr("");
                        }}
                      >
                        Cancel
                      </P.Button>
                    </div>
                  </form>
                )}

                {testRes && (
                  <div
                    data-testid={`git-cred-test-result-${cred.id}`}
                    className="flex flex-wrap items-center gap-2 text-xs"
                  >
                    <M.Status tone={testRes.ok ? "good" : "wrong"}>
                      {testRes.ok ? formatGitTestSummary(testRes) : "Connection failed"}
                    </M.Status>
                    {testRes.ok && testRes.headCommit && (
                      <span className="font-mono text-quiet">{testRes.headCommit.slice(0, 7)}</span>
                    )}
                    {!testRes.ok && (
                      <span className="break-words text-wrong">
                        {testRes.error ?? "Check repository URL and credential scope."}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export type AddGitCredentialFormProps = Readonly<{
  initialTab?: GitCredAddTab;
  onCreated: (cred: Api.GitCredentialSummary, generated: boolean) => void | Promise<void>;
}>;

export function AddGitCredentialForm({
  initialTab = "https_pat",
  onCreated,
}: AddGitCredentialFormProps) {
  const idPrefix = useId();
  const [tab, setTab] = useState<GitCredAddTab>(initialTab);
  const [name, setName] = useState("");
  const [host, setHost] = useState("github.com");
  const [pathPrefix, setPathPrefix] = useState("");
  const [forge, setForge] = useState<ForgeOption>("auto");
  const [username, setUsername] = useState("");
  const [token, setToken] = useState("");
  const [apiBase, setApiBase] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [knownHosts, setKnownHosts] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formErr, setFormErr] = useState("");

  const resetSecrets = () => {
    setToken("");
    setPrivateKey("");
    setPassphrase("");
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const normHost = Api.normalizeGitHost(host);
    if (!trimmedName) {
      setFormErr("Credential name is required.");
      return;
    }
    if (!normHost) {
      setFormErr("Host is required (for example, github.com).");
      return;
    }
    if (tab === "https_pat" && !token.trim()) {
      setFormErr("Personal access token is required.");
      return;
    }
    if (tab === "paste_ssh" && !privateKey.trim()) {
      setFormErr("SSH private key is required.");
      return;
    }

    const normPrefix = Api.normalizePathPrefix(pathPrefix);
    const resolvedForge: Api.GitForge | null =
      forge === "auto" ? inferGitForgeFromHost(normHost) : forge;

    const payload: Api.CreateGitCredentialInput =
      tab === "https_pat"
        ? {
            name: trimmedName,
            kind: "https_pat",
            host: normHost,
            pathPrefix: normPrefix,
            forge: resolvedForge,
            username: username.trim() || null,
            token: token.trim(),
            apiBase: apiBase.trim() || null,
            isDefault,
          }
        : tab === "generate_ssh"
          ? {
              name: trimmedName,
              kind: "ssh_key",
              host: normHost,
              pathPrefix: normPrefix,
              forge: resolvedForge,
              generateSshKey: true,
              knownHosts: knownHosts.trim() || null,
              isDefault,
            }
          : {
              name: trimmedName,
              kind: "ssh_key",
              host: normHost,
              pathPrefix: normPrefix,
              forge: resolvedForge,
              privateKey: privateKey.trim(),
              ...(passphrase ? { passphrase } : {}),
              knownHosts: knownHosts.trim() || null,
              isDefault,
            };

    setFormErr("");
    setSubmitting(true);
    void Api.createGitCredential(payload)
      .then(
        async ({ credential }) => {
          setName("");
          setPathPrefix("");
          setUsername("");
          setApiBase("");
          setKnownHosts("");
          setIsDefault(false);
          resetSecrets();
          await onCreated(credential, tab === "generate_ssh");
        },
        (er) => setFormErr(Api.errMsg(er)),
      )
      .finally(() => setSubmitting(false));
  };

  return (
    <div
      data-testid="add-git-credential-form"
      className="flex min-w-0 flex-col gap-4 rounded-md border bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-2">
        <span className="text-xs font-semibold text-foreground">Credential method</span>
        <M.Segmented
          label="Credential method"
          options={ADD_GIT_CRED_TABS}
          chosen={tab}
          onChoose={(next) => {
            setTab(next);
            setFormErr("");
          }}
        />
      </div>

      {tab === "generate_ssh" && (
        <p className="text-xs leading-relaxed text-soft">
          Generates a fresh Ed25519 keypair on Control, seals the private key with AES-256-GCM, and
          immediately displays the public key and fingerprint to add as a repository deploy key.
        </p>
      )}

      <M.Form onSubmit={onSubmit}>
        <GitCredentialMetaFields
          idPrefix={`${idPrefix}-add`}
          values={{ name, host, pathPrefix, forge }}
          onPatch={(patch) => {
            if (patch.name !== undefined) setName(patch.name);
            if (patch.host !== undefined) setHost(patch.host);
            if (patch.pathPrefix !== undefined) setPathPrefix(patch.pathPrefix);
            if (patch.forge !== undefined) setForge(patch.forge);
          }}
          disabled={submitting}
          namePlaceholder={
            tab === "https_pat"
              ? "GitHub PAT"
              : tab === "generate_ssh"
                ? "Repo deploy key"
                : "GitLab SSH key"
          }
        />

        {tab === "https_pat" && (
          <div className="flex flex-col gap-4">
            <M.Field
              label="Personal access token"
              help="Sealed with AES-256-GCM on Control and injected via GIT_CONFIG_COUNT scoped to this host so redirects never leak credentials."
              htmlFor={`${idPrefix}-add-token`}
            >
              <M.SecretInput
                id={`${idPrefix}-add-token`}
                label="personal access token"
                required
                value={token}
                disabled={submitting}
                onChange={(e) => setToken(e.target.value)}
                placeholder="ghp_... or github_pat_..."
                className="max-w-none text-base sm:text-sm"
              />
            </M.Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <M.Field
                label="HTTPS username (optional)"
                help="Leave blank to use the forge default (x-access-token for GitHub/Gitea, oauth2 for GitLab)."
                htmlFor={`${idPrefix}-add-username`}
              >
                <M.TextInput
                  id={`${idPrefix}-add-username`}
                  value={username}
                  disabled={submitting}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="x-access-token"
                  className="max-w-none font-mono text-base sm:text-xs"
                />
              </M.Field>

              <M.Field
                label="Forge API base URL (optional)"
                help="Only needed for self-hosted GitHub Enterprise, GitLab, or Gitea instances when opening pull or merge requests."
                htmlFor={`${idPrefix}-add-apibase`}
              >
                <M.TextInput
                  id={`${idPrefix}-add-apibase`}
                  value={apiBase}
                  disabled={submitting}
                  onChange={(e) => setApiBase(e.target.value)}
                  placeholder="https://git.example.com/api/v4"
                  className="max-w-none font-mono text-base sm:text-xs"
                />
              </M.Field>
            </div>
          </div>
        )}

        {tab === "paste_ssh" && (
          <div className="flex flex-col gap-4">
            <M.Field
              label="SSH private key"
              help="OpenSSH or PEM private key sealed on Control and written only to a 0700 ephemeral directory removed immediately after each Git command."
              htmlFor={`${idPrefix}-add-privkey`}
            >
              <M.TextArea
                id={`${idPrefix}-add-privkey`}
                required
                rows={4}
                spellCheck={false}
                autoComplete="off"
                value={privateKey}
                disabled={submitting}
                onChange={(e) => setPrivateKey(e.target.value)}
                placeholder="Paste your OpenSSH or PEM private key"
                className="max-w-none font-mono text-base sm:text-xs"
              />
            </M.Field>

            <M.Field
              label="Key passphrase (optional)"
              help="Optional passphrase for encrypted SSH private keys. Delivered via an ephemeral SSH_ASKPASS helper and scrubbed from output."
              htmlFor={`${idPrefix}-add-passphrase`}
            >
              <M.SecretInput
                id={`${idPrefix}-add-passphrase`}
                label="SSH key passphrase"
                value={passphrase}
                disabled={submitting}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Leave blank if key is unencrypted"
                className="max-w-none text-base sm:text-sm"
              />
            </M.Field>
          </div>
        )}

        {(tab === "generate_ssh" || tab === "paste_ssh") && (
          <M.Field
            label="Pinned known_hosts (optional)"
            help="Optional SSH host key line(s). When supplied, Control enforces StrictHostKeyChecking=yes; when blank, Control uses accept-new."
            htmlFor={`${idPrefix}-add-knownhosts`}
          >
            <M.TextArea
              id={`${idPrefix}-add-knownhosts`}
              rows={2}
              spellCheck={false}
              value={knownHosts}
              disabled={submitting}
              onChange={(e) => setKnownHosts(e.target.value)}
              placeholder="github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5..."
              className="max-w-none font-mono text-base sm:text-xs"
            />
          </M.Field>
        )}

        <div className="flex items-center gap-2 text-xs text-soft">
          <P.Checkbox
            id={`${idPrefix}-add-default`}
            checked={isDefault}
            disabled={submitting}
            onCheckedChange={(checked) => setIsDefault(checked === true)}
          />
          <label htmlFor={`${idPrefix}-add-default`} className="cursor-pointer select-none">
            Set as default credential for this host
          </label>
        </div>

        {formErr && <M.FormError>{formErr}</M.FormError>}

        <M.Acts>
          <M.Act look="main" type="submit" disabled={submitting}>
            {submitting
              ? tab === "generate_ssh"
                ? "Generating..."
                : "Saving..."
              : tab === "https_pat"
                ? "Save HTTPS token"
                : tab === "generate_ssh"
                  ? "Generate Ed25519 deploy key"
                  : "Save SSH key"}
          </M.Act>
        </M.Acts>
      </M.Form>
    </div>
  );
}

export function GitTab({ client, setErr, setNote }: { client: ThermiteClient } & Feedback) {
  const f = useForm({ mode: "none" as GitMode, remote: "origin" });
  const [saving, setSaving] = useState(false);
  const [newlyGenerated, setNewlyGenerated] = useState<Api.GitCredentialSummary | null>(null);

  const settingsView = useAsync(async () => {
    const g = ((await client.call("settings.get", { section: "git" })).settings.git ??
      {}) as Api.GitSettings;
    f.set({ mode: g.mode ?? "none", remote: g.remote ?? "origin" });
    return g;
  });

  const credsView = useAsync(async () => (await Api.listGitCredentials()).credentials);

  const onSubmitSettings = (e: FormEvent) => {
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

  const modeBind = f.bind(
    "mode",
    "On champion promotion",
    "Choose how Control publishes promoted champions: keep local bundles only, push a branch, open a pull request, or push a git tag.",
  );
  const remoteBind = f.bind(
    "remote",
    "Remote name",
    "Git remote name on the mirrored repository used when pushing branches, tags, or pull requests (typically origin).",
  );

  return (
    <>
      <M.Group
        title="Git credentials"
        about="Host- and path-scoped HTTPS tokens and SSH deploy keys used by Control to mirror private repositories and sync champions."
      >
        <GitCredentialsPanel
          credentials={credsView.data ?? []}
          loading={credsView.loading}
          error={credsView.error}
          onReload={() => void credsView.reload()}
          onUpdated={async (msg) => {
            setErr("");
            setNote(msg);
            await credsView.refresh();
          }}
          onError={setErr}
          newlyGenerated={newlyGenerated}
          onDismissGenerated={() => setNewlyGenerated(null)}
        />
      </M.Group>

      <P.Separator />

      <M.Group
        title="Add Git credential"
        about="Save an HTTPS personal access token, generate an Ed25519 deploy key on Control, or paste an existing SSH private key."
      >
        <AddGitCredentialForm
          onCreated={async (cred, generated) => {
            setErr("");
            if (generated) setNewlyGenerated(cred);
            setNote(
              generated
                ? `Generated Ed25519 deploy key "${cred.name}". Copy the public key above and add it to your repository.`
                : `Saved Git credential "${cred.name}".`,
            );
            await credsView.reload();
          }}
        />
      </M.Group>

      <P.Separator />

      <M.Group
        title="Champion sync defaults"
        about="Control how promoted champions sync back to your repository by default."
      >
        {settingsView.error && (
          <M.Failure said={settingsView.error} again={() => void settingsView.reload()} />
        )}
        <M.Form onSubmit={onSubmitSettings}>
          <M.Field label={modeBind.label} help={modeBind.help} htmlFor={modeBind.id}>
            <M.Select
              id={modeBind.id}
              value={modeBind.value}
              onChange={(e) => modeBind.onChange(e.target.value as GitMode)}
              className="[&_select]:text-base sm:[&_select]:text-sm"
            >
              {GIT_OPTS.map((o) => {
                const [v, text] = typeof o === "string" ? [o, o] : [o.value, o.label];
                return (
                  <P.NativeSelectOption key={v} value={v}>
                    {text}
                  </P.NativeSelectOption>
                );
              })}
            </M.Select>
          </M.Field>
          <M.Field label={remoteBind.label} help={remoteBind.help} htmlFor={remoteBind.id}>
            <M.TextInput
              id={remoteBind.id}
              value={remoteBind.value}
              onChange={(e) => remoteBind.onChange(e.target.value)}
              placeholder="origin"
              className="text-base sm:text-sm"
            />
          </M.Field>
          <M.Acts>
            <M.Act look="plain" type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save Git settings"}
            </M.Act>
          </M.Acts>
        </M.Form>
      </M.Group>
    </>
  );
}

export function parsePolicyScopeIds(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function formatKbCollectionKindLabel(kind: Api.KbCollectionKind): string {
  if (kind === "private") return "Private";
  if (kind === "shared") return "General";
  return "Campaign";
}

function sortCollectionsForTokenScope(
  collections: readonly Api.KbCollection[],
): Api.KbCollection[] {
  const rank = (k: Api.KbCollectionKind) => (k === "private" ? 0 : k === "shared" ? 1 : 2);
  return [...collections].sort((a, b) => {
    const d = rank(a.kind) - rank(b.kind);
    return d !== 0 ? d : a.name.localeCompare(b.name);
  });
}

export type CreatePolicyTokenPayload = Readonly<{
  label: string;
  principalKind: TokKind;
  profile: TokProf;
  scope?: Api.CreateTokenInput["scope"];
}>;

export function CreatePolicyTokenForm({
  collections,
  busy,
  error,
  onCancel,
  onSubmit,
  initialCollectionIds = [],
}: {
  collections: readonly Api.KbCollection[];
  busy: boolean;
  error: string;
  onCancel: () => void;
  onSubmit: (payload: CreatePolicyTokenPayload) => void;
  initialCollectionIds?: readonly string[];
}) {
  const idPrefix = useId();
  const [label, setLabel] = useState("");
  const [principalKind, setPrincipalKind] = useState<TokKind>("delegated_agent");
  const [profile, setProfile] = useState<TokProf>("operator");
  const [campaignIdsText, setCampaignIdsText] = useState("");
  const [runIdsText, setRunIdsText] = useState("");
  const [selectedCollectionIds, setSelectedCollectionIds] = useState<string[]>([
    ...initialCollectionIds,
  ]);
  const [manualCollectionIdsText, setManualCollectionIdsText] = useState("");

  const orderedCollections = sortCollectionsForTokenScope(collections);

  const toggleCollection = (collectionId: string) => {
    setSelectedCollectionIds((prev) =>
      prev.includes(collectionId)
        ? prev.filter((id) => id !== collectionId)
        : [...prev, collectionId],
    );
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const campaignIds = parsePolicyScopeIds(campaignIdsText);
    const runIds = parsePolicyScopeIds(runIdsText);
    const collectionIds = parsePolicyScopeIds(
      [...selectedCollectionIds, ...parsePolicyScopeIds(manualCollectionIdsText)].join(","),
    );
    const scope: Api.CreateTokenInput["scope"] =
      campaignIds.length || runIds.length || collectionIds.length
        ? {
            ...(campaignIds.length ? { campaignIds } : {}),
            ...(runIds.length ? { runIds } : {}),
            ...(collectionIds.length ? { collectionIds } : {}),
          }
        : undefined;
    onSubmit({
      label: label.trim(),
      principalKind,
      profile,
      ...(scope ? { scope } : {}),
    });
  };

  return (
    <M.Form onSubmit={handleSubmit} data-testid="create-policy-token-form">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <M.Field
          label="Label"
          help="Human-readable name shown in the active tokens list and audit log (for example, thermy-ops)."
          htmlFor={`${idPrefix}-label`}
        >
          <M.TextInput
            id={`${idPrefix}-label`}
            required
            disabled={busy}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="thermy-ops"
            className="max-w-none font-mono text-base sm:text-xs"
          />
        </M.Field>
        <M.Field
          label="Principal kind"
          help="Caller identity recorded on requests: delegated_agent for external orchestrators, operator_token for humans, or ci_token for automation."
          htmlFor={`${idPrefix}-kind`}
        >
          <M.Select
            id={`${idPrefix}-kind`}
            disabled={busy}
            value={principalKind}
            onChange={(e) => setPrincipalKind(e.target.value as TokKind)}
            className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
          >
            <P.NativeSelectOption value="delegated_agent">delegated_agent</P.NativeSelectOption>
            <P.NativeSelectOption value="operator_token">operator_token</P.NativeSelectOption>
            <P.NativeSelectOption value="ci_token">ci_token</P.NativeSelectOption>
          </M.Select>
        </M.Field>
      </div>

      <M.Field
        label="Capability profile"
        help="Permission tier for this token; tokens remain immutable once minted. Internal run workers stay structurally blocked from the Door and Judge."
        htmlFor={`${idPrefix}-profile`}
      >
        <M.Select
          id={`${idPrefix}-profile`}
          disabled={busy}
          value={profile}
          onChange={(e) => setProfile(e.target.value as TokProf)}
          className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
        >
          <P.NativeSelectOption value="viewer">viewer (runs:read, kb:read)</P.NativeSelectOption>
          <P.NativeSelectOption value="operator">
            operator (runs:*, compute:*, kb:read/write)
          </P.NativeSelectOption>
          <P.NativeSelectOption value="autonomous_delegate">
            autonomous_delegate (full API/MCP + kb:*)
          </P.NativeSelectOption>
          <P.NativeSelectOption value="owner">owner</P.NativeSelectOption>
        </M.Select>
      </M.Field>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <M.Field
          label="Scope: campaignIds (optional)"
          help="Comma-separated campaign IDs this token may access."
          htmlFor={`${idPrefix}-campaigns`}
        >
          <M.TextInput
            id={`${idPrefix}-campaigns`}
            disabled={busy}
            value={campaignIdsText}
            onChange={(e) => setCampaignIdsText(e.target.value)}
            placeholder="cmp_01, cmp_02"
            className="max-w-none font-mono text-base sm:text-xs"
          />
        </M.Field>
        <M.Field
          label="Scope: runIds (optional)"
          help="Leave empty for all runs within scoped campaigns."
          htmlFor={`${idPrefix}-runs`}
        >
          <M.TextInput
            id={`${idPrefix}-runs`}
            disabled={busy}
            value={runIdsText}
            onChange={(e) => setRunIdsText(e.target.value)}
            placeholder="run_01"
            className="max-w-none font-mono text-base sm:text-xs"
          />
        </M.Field>
      </div>

      <div className="flex flex-col gap-2" data-testid="create-token-collections-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">
            Scope: KB collections{" "}
            <span className="font-mono text-[11px] font-normal text-quiet">
              (PolicyScope.collectionIds · kb:read / kb:write)
            </span>
          </span>
          {selectedCollectionIds.length > 0 && (
            <span className="font-mono text-[11px] text-quiet tabular-nums">
              {selectedCollectionIds.length} selected
            </span>
          )}
        </div>
        {orderedCollections.length > 0 ? (
          <div className="grid max-h-44 grid-cols-1 gap-1.5 overflow-y-auto rounded-md border border-border bg-sidebar/50 p-2 sm:grid-cols-2">
            {orderedCollections.map((col) => {
              const checked = selectedCollectionIds.includes(col.collectionId);
              const cbId = `${idPrefix}-col-${col.collectionId}`;
              return (
                <div
                  key={col.collectionId}
                  data-testid={`create-token-col-${col.collectionId}`}
                  className="flex items-center gap-2 rounded-sm border border-border bg-background px-2.5 py-1.5 text-xs hover:bg-muted/50"
                >
                  <P.Checkbox
                    id={cbId}
                    checked={checked}
                    disabled={busy}
                    onCheckedChange={() => toggleCollection(col.collectionId)}
                  />
                  <label
                    htmlFor={cbId}
                    className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-1.5 select-none"
                  >
                    <span className="truncate font-mono text-[11.5px] font-medium text-foreground">
                      {col.name}
                    </span>
                    <P.Badge
                      variant="outline"
                      className={
                        col.kind === "private"
                          ? "shrink-0 border-needs-edge bg-needs-tint font-mono text-[10px] text-needs"
                          : "shrink-0 font-mono text-[10px]"
                      }
                    >
                      {formatKbCollectionKindLabel(col.kind)}
                    </P.Badge>
                  </label>
                </div>
              );
            })}
          </div>
        ) : (
          <M.TextInput
            aria-label="Scope KB collection IDs"
            disabled={busy}
            value={manualCollectionIdsText}
            onChange={(e) => setManualCollectionIdsText(e.target.value)}
            placeholder="Comma-separated collection IDs (optional)"
            className="max-w-none font-mono text-base sm:text-xs"
          />
        )}
        <p className="text-[11.5px] text-quiet">
          Private vaults (for example, <span className="font-mono">thermy-memory</span>) are only
          reachable by tokens explicitly scoped via <span className="font-mono">collectionIds</span>
          . Tokens scoped solely to <span className="font-mono">collectionIds</span> cannot invoke
          non-KB campaign or run actions.
        </p>
      </div>

      {error && <M.FormError>{error}</M.FormError>}
      <M.Acts>
        <M.Act type="button" onClick={onCancel}>
          Cancel
        </M.Act>
        <M.Act look="main" type="submit" disabled={busy}>
          {busy ? "Minting..." : "Create token"}
        </M.Act>
      </M.Acts>
    </M.Form>
  );
}

export function PolicyTokensPanel({
  grants,
  collections,
  loading,
  error,
  onReload,
  onCreateOpen,
  onRevoke,
}: {
  grants: readonly Api.PolicyGrant[];
  collections: readonly Api.KbCollection[];
  loading: boolean;
  error: string;
  onReload: () => void;
  onCreateOpen: () => void;
  onRevoke: (grantId: string) => void;
}) {
  const collectionById = new Map(collections.map((c) => [c.collectionId, c]));

  return (
    <div className="overflow-hidden rounded-md border bg-card" data-testid="policy-tokens-panel">
      <div className="flex flex-col gap-2 border-b bg-surface-header px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <strong className="block text-[13px] font-semibold text-foreground">
            Active API / MCP PolicyGrant tokens
          </strong>
          <span className="block text-xs text-quiet">
            Tokens are immutable once minted. Active secrets are never displayed again after
            creation.
          </span>
        </div>
        <M.Act
          look="main"
          icon={PlusIcon}
          onClick={onCreateOpen}
          className="shrink-0 self-start sm:self-auto"
        >
          Create token
        </M.Act>
      </div>

      {loading ? (
        <div className="p-4">
          <M.Loading what="Loading tokens" />
        </div>
      ) : error ? (
        <div className="p-4">
          <M.Failure said={error} again={onReload} />
        </div>
      ) : !grants.length ? (
        <div className="px-4 py-4 text-xs text-quiet">
          No active policy tokens minted yet. Create one to grant API, MCP, or private KB vault
          access.
        </div>
      ) : (
        <div className="divide-y">
          {grants.map((g) => {
            const capsText = g.capabilities.includes("*")
              ? "all capabilities (*)"
              : g.capabilities.join(", ");
            const campaignIds = g.scope?.campaignIds ?? [];
            const runIds = g.scope?.runIds ?? [];
            const collectionIds = g.scope?.collectionIds ?? [];
            const hasExplicitScope =
              campaignIds.length > 0 || runIds.length > 0 || collectionIds.length > 0;

            return (
              <div
                key={g.id}
                data-testid={`policy-token-row-${g.id}`}
                className="flex flex-col gap-2.5 px-4 py-3 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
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
                  <div
                    title={capsText}
                    className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-quiet"
                  >
                    {g.capabilities.includes("*") ? (
                      <span className="font-mono text-[11px] whitespace-nowrap">
                        all capabilities (*)
                      </span>
                    ) : (
                      g.capabilities.map((cap, idx) => (
                        <span key={cap} className="font-mono text-[11px] whitespace-nowrap">
                          {cap}
                          {idx < g.capabilities.length - 1 ? "," : ""}
                        </span>
                      ))
                    )}
                    {g.expiresAt && (
                      <span className="whitespace-nowrap">· expires {g.expiresAt}</span>
                    )}
                  </div>
                  <div
                    data-testid={`policy-token-scope-${g.id}`}
                    className="flex flex-wrap items-center gap-1.5 pt-0.5"
                  >
                    <span className="text-[11px] text-quiet">PolicyScope:</span>
                    {!hasExplicitScope ? (
                      <span className="font-medium text-soft">Workspace-wide (non-private)</span>
                    ) : (
                      <>
                        {campaignIds.map((cid) => (
                          <P.Badge
                            key={`cmp-${cid}`}
                            variant="outline"
                            className="font-mono text-[10.5px]"
                          >
                            campaign: {cid}
                          </P.Badge>
                        ))}
                        {runIds.map((rid) => (
                          <P.Badge
                            key={`run-${rid}`}
                            variant="outline"
                            className="font-mono text-[10.5px]"
                          >
                            run: {rid}
                          </P.Badge>
                        ))}
                        {collectionIds.map((colId) => {
                          const col = collectionById.get(colId);
                          const isPrivate = col?.kind === "private";
                          const label = col
                            ? `${col.name} (${formatKbCollectionKindLabel(col.kind)})`
                            : colId;
                          return (
                            <P.Badge
                              key={`col-${colId}`}
                              variant="outline"
                              data-testid={`policy-token-col-${g.id}-${colId}`}
                              className={
                                isPrivate
                                  ? "border-needs-edge bg-needs-tint font-mono text-[10.5px] text-needs"
                                  : "font-mono text-[10.5px]"
                              }
                            >
                              kb: {label}
                            </P.Badge>
                          );
                        })}
                      </>
                    )}
                  </div>
                </div>
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={Boolean(g.revoked)}
                  onClick={() => onRevoke(g.id)}
                  className="shrink-0 self-start border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong sm:self-auto"
                >
                  Revoke
                </P.Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function TokensTab({ client, setErr }: { client: ThermiteClient } & Feedback) {
  const [dlg, setDlg] = useState({ open: false, busy: false, err: "", secret: "" });
  const view = useAsync(async () => {
    const [tokRes, kbRes] = await Promise.all([
      Api.listTokens({ includeRevoked: false }, client),
      Api.listKbCollections({}, client).catch(() => ({ collections: [] as Api.KbCollection[] })),
    ]);
    return { grants: tokRes.grants, collections: kbRes.collections };
  });
  const grants = view.data?.grants ?? [];
  const collections = view.data?.collections ?? [];

  const setOpen = (open: boolean) => {
    setDlg({ open, busy: false, err: "", secret: "" });
  };
  const onCreate = (payload: CreatePolicyTokenPayload) => {
    setDlg((d) => ({ ...d, busy: true, err: "" }));
    void Api.createToken(payload, client).then(
      async (r) => {
        setDlg({ open: true, busy: false, err: "", secret: r.token });
        await view.reload();
      },
      (er) => setDlg((d) => ({ ...d, busy: false, err: Api.errMsg(er) })),
    );
  };
  const onRevoke = (grantId: string) => {
    setErr("");
    void Api.revokeToken(grantId, client).then(
      () => view.reload(),
      (e) => setErr(Api.errMsg(e)),
    );
  };

  return (
    <M.Group
      title="Delegation & PolicyGrant tokens"
      about="Grant operators or external orchestrators scoped API/MCP autonomy and explicit private KB vault access while keeping internal run workers walled from the Door and Judge."
    >
      <PolicyTokensPanel
        grants={grants}
        collections={collections}
        loading={view.loading}
        error={view.error ?? ""}
        onReload={() => void view.reload()}
        onCreateOpen={() => setOpen(true)}
        onRevoke={onRevoke}
      />

      {/* Role capability & KB isolation matrix folded below Active tokens */}
      <M.Fold title="Role capability & KB isolation matrix">
        <div className="overflow-hidden rounded-md border bg-card" data-testid="policy-role-matrix">
          <div className="border-b bg-surface-header px-3 py-1.5 text-[11.5px] text-quiet sm:hidden">
            Swipe horizontally to compare all roles
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[460px] border-collapse text-left text-[11.5px] sm:min-w-0">
              <thead>
                <tr className="border-b bg-surface-header text-[11px] font-semibold text-quiet">
                  <th scope="col" className="px-2.5 py-2 font-semibold">
                    Profile
                  </th>
                  <th scope="col" className="px-2.5 py-2 font-semibold">
                    Campaigns &amp; Compute
                  </th>
                  <th scope="col" className="px-2.5 py-2 font-semibold">
                    KB &amp; Private Vaults
                  </th>
                  <th scope="col" className="px-2.5 py-2 font-semibold">
                    Judge Isolation
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y text-foreground">
                <tr>
                  <td className="px-2.5 py-2 font-semibold">owner</td>
                  <td className="px-2.5 py-2 text-good">Full</td>
                  <td className="px-2.5 py-2 text-good">Full (interactive session)</td>
                  <td className="px-2.5 py-2 text-soft">External to worker</td>
                </tr>
                <tr className="bg-surface-header">
                  <td className="px-2.5 py-2 font-mono font-semibold text-brand-accent">
                    autonomous_delegate
                  </td>
                  <td className="px-2.5 py-2 text-good">Full API / MCP (no owner creds)</td>
                  <td className="px-2.5 py-2">
                    <span className="font-mono">kb:read/write</span>{" "}
                    <span className="text-quiet">(private via collectionIds)</span>
                  </td>
                  <td className="px-2.5 py-2 text-soft">External to worker</td>
                </tr>
                <tr>
                  <td className="px-2.5 py-2 font-semibold">operator</td>
                  <td className="px-2.5 py-2">
                    <span className="text-good">Start / Steer / Compute</span>{" "}
                    <span className="text-quiet">(escalates promote)</span>
                  </td>
                  <td className="px-2.5 py-2">
                    <span className="font-mono">kb:read/write</span>{" "}
                    <span className="text-quiet">(scoped)</span>
                  </td>
                  <td className="px-2.5 py-2 text-soft">External to worker</td>
                </tr>
                <tr>
                  <td className="px-2.5 py-2 font-semibold">viewer</td>
                  <td className="px-2.5 py-2 text-quiet">Read only</td>
                  <td className="px-2.5 py-2 text-quiet">
                    <span className="font-mono">kb:read</span> (scoped)
                  </td>
                  <td className="px-2.5 py-2 text-soft">External to worker</td>
                </tr>
                <tr className="bg-surface-header/70">
                  <td className="px-2.5 py-2 font-mono font-semibold">run_worker / advisor</td>
                  <td className="px-2.5 py-2 text-wrong">403 Blocked</td>
                  <td className="px-2.5 py-2 text-wrong">Private vaults blocked</td>
                  <td className="px-2.5 py-2 font-semibold">Cannot read/write Judge</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </M.Fold>

      <M.ResponsiveDialog
        open={dlg.open}
        onOpenChange={setOpen}
        title="Create policy token"
        description="Mint a scoped PolicyGrant bearer token. Tokens are immutable once minted; copy it now."
      >
        {!dlg.secret ? (
          <CreatePolicyTokenForm
            collections={collections}
            busy={dlg.busy}
            error={dlg.err}
            onCancel={() => setOpen(false)}
            onSubmit={onCreate}
          />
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

export function isSafeExternalUrl(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function hasPluginUpdate(plugin: Api.PluginSummary, offlineMode: boolean): boolean {
  if (!plugin.updateAvailable || !plugin.latestVersion) return false;
  if (plugin.core || plugin.bundled) return false;
  if (plugin.compatible === false) return false;
  if (offlineMode && plugin.updateSource !== "local" && plugin.updateSource !== "bundled") {
    return false;
  }
  return true;
}

export function InstalledPluginsSection({
  plugins,
  offlineMode,
  activeTheme,
  warning,
  loading,
  error,
  onReload,
  togglingName,
  uninstallingName,
  applyingThemeName,
  updatingName,
  updatingAll,
  restartNotes,
  onUpdatePlugin,
  onUpdateAll,
  onApplyTheme,
  onToggleEnabled,
  onUninstall,
}: {
  plugins: readonly Api.PluginSummary[];
  offlineMode: boolean;
  activeTheme: string | null;
  warning?: string;
  loading: boolean;
  error: string;
  onReload: () => void;
  togglingName: string;
  uninstallingName: string;
  applyingThemeName: string;
  updatingName: string;
  updatingAll: boolean;
  restartNotes: Readonly<Record<string, string>>;
  onUpdatePlugin: (plugin: Api.PluginSummary) => () => void;
  onUpdateAll: () => void;
  onApplyTheme: (plugin: Api.PluginSummary) => () => void;
  onToggleEnabled: (plugin: Api.PluginSummary) => () => void;
  onUninstall: (pluginName: string) => () => void;
}) {
  const outdatedPlugins = plugins.filter((p) => hasPluginUpdate(p, offlineMode));

  return (
    <>
      {offlineMode && (
        <M.Callout tone="info" data-testid="plugins-offline-notice" className="py-2.5">
          <span className="inline-flex items-center gap-2 text-xs text-foreground">
            <WifiOffIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
            <span>
              Fully offline mode active — external plugin registry update checks are paused (0
              outbound requests).
            </span>
          </span>
        </M.Callout>
      )}
      {outdatedPlugins.length > 0 && (
        <M.Callout
          tone="needs"
          data-testid="plugins-updates-banner"
          className="py-2.5"
          action={
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="plugins-update-all-btn"
              disabled={updatingAll || Boolean(updatingName)}
              onClick={onUpdateAll}
              className="border-needs-edge text-needs hover:bg-needs-tint hover:text-needs"
            >
              <ArrowUpCircleIcon className="size-3.5" aria-hidden="true" />
              {updatingAll ? "Updating..." : `Update all (${outdatedPlugins.length})`}
            </P.Button>
          }
        >
          <div className="text-xs">
            <strong className="text-foreground">
              {outdatedPlugins.length} plugin {outdatedPlugins.length === 1 ? "update" : "updates"}{" "}
              available
            </strong>{" "}
            <span className="text-soft">— verified in-place upgrades are ready to install.</span>
          </div>
        </M.Callout>
      )}
      {!offlineMode && warning && (
        <M.Callout tone="neutral" data-testid="plugins-registry-warning" className="py-2">
          <span className="text-xs text-soft">{warning}</span>
        </M.Callout>
      )}
      {loading ? (
        <M.Loading what="Loading plugins" />
      ) : error ? (
        <M.Failure said={error} again={onReload} />
      ) : !plugins.length ? (
        <M.Nothing>No plugins installed in Control.</M.Nothing>
      ) : (
        <div className="divide-y overflow-hidden rounded-md border bg-card">
          {plugins.map((p) => {
            const isToggling = togglingName === p.name;
            const isRemoving = uninstallingName === p.name;
            const isApplying = applyingThemeName === p.name;
            const hasUpdate = hasPluginUpdate(p, offlineMode);
            const isUpdating = updatingName === p.name || (updatingAll && hasUpdate);
            const rowBusy = isToggling || isRemoving || isApplying || isUpdating;
            const isTheme = Boolean(p.theme || p.cssEntry);
            const isActiveTheme = isTheme && p.enabled && activeTheme === p.name;
            const restartNote = restartNotes[p.name] ?? "";
            const needsRestart = Boolean(restartNote || p.restartRecommended);
            const safeChangelogUrl = isSafeExternalUrl(p.changelogUrl);
            const incompatibleUpdate =
              !hasUpdate &&
              !offlineMode &&
              Boolean(p.updateAvailable && p.latestVersion && p.compatible === false);
            return (
              <div
                key={p.name}
                data-testid={`plugin-row-${p.name}`}
                className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <M.PluginIcon iconKey={`com.usethermite/${p.name}`} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-mono text-[13.5px] font-semibold text-foreground">
                        {p.name}
                      </strong>
                      <span
                        data-testid={`plugin-version-${p.name}`}
                        className="font-mono text-xs text-quiet"
                      >
                        {hasUpdate ? `v${p.version} → v${p.latestVersion}` : `v${p.version}`}
                      </span>
                      {hasUpdate && (
                        <M.Status tone="needs" data-testid={`plugin-update-status-${p.name}`}>
                          v{p.latestVersion} available
                        </M.Status>
                      )}
                      {incompatibleUpdate && (
                        <M.Status tone="none" data-testid={`plugin-incompatible-status-${p.name}`}>
                          v{p.latestVersion} requires Thermite {p.minThermite ?? "newer"}
                        </M.Status>
                      )}
                      {needsRestart && (
                        <M.Status tone="needs" data-testid={`plugin-restart-status-${p.name}`}>
                          Restart recommended
                        </M.Status>
                      )}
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
                      {p.core ? (
                        <P.Badge
                          variant="outline"
                          data-testid={`plugin-core-badge-${p.name}`}
                          className="text-[11px] text-quiet"
                        >
                          Core
                        </P.Badge>
                      ) : p.seededByDefault ? (
                        <P.Badge variant="outline" className="text-[11px] text-quiet">
                          Default
                        </P.Badge>
                      ) : null}
                      <PluginTierBadge name={p.name} tier={p.tier} />
                    </div>
                    {p.description && <p className="mt-1 text-xs text-soft">{p.description}</p>}
                    {hasUpdate && (p.updateSummary || safeChangelogUrl) && (
                      <p
                        className="mt-1 text-xs text-needs"
                        data-testid={`plugin-update-summary-${p.name}`}
                      >
                        {p.updateSummary
                          ? `v${p.latestVersion}: ${p.updateSummary}`
                          : `Update to v${p.latestVersion} available.`}
                        {safeChangelogUrl && (
                          <>
                            {" "}
                            <a
                              href={safeChangelogUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-testid={`plugin-changelog-link-${p.name}`}
                              className="font-medium underline underline-offset-2 hover:text-foreground"
                            >
                              Changelog
                            </a>
                          </>
                        )}
                      </p>
                    )}
                    {needsRestart && (
                      <p
                        className="mt-1 text-xs text-needs"
                        data-testid={`plugin-restart-note-${p.name}`}
                      >
                        {restartNote || "Restart Control to finish applying this plugin update."}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                  {hasUpdate && (
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid={`plugin-update-btn-${p.name}`}
                      disabled={rowBusy || updatingAll}
                      onClick={onUpdatePlugin(p)}
                      className="border-needs-edge text-needs hover:bg-needs-tint hover:text-needs"
                    >
                      <RefreshCwIcon
                        className={isUpdating ? "size-3 animate-spin" : "size-3"}
                        aria-hidden="true"
                      />
                      {isUpdating ? "Updating..." : `Update to v${p.latestVersion}`}
                    </P.Button>
                  )}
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
                  {!p.core && (
                    <>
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
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

export function PluginTierBadge({
  name,
  tier,
}: {
  name: string;
  tier?: Api.PluginSummary["tier"];
}) {
  if (tier === "pro") {
    return (
      <P.Badge
        variant="outline"
        data-testid={`plugin-tier-badge-${name}`}
        className="border-brand-accent/40 text-[11px] text-brand-accent"
      >
        Pro
      </P.Badge>
    );
  }
  if (tier === "enterprise") {
    return (
      <P.Badge
        variant="outline"
        data-testid={`plugin-tier-badge-${name}`}
        className="border-working-edge text-[11px] text-working"
      >
        Enterprise
      </P.Badge>
    );
  }
  return null;
}

export function AvailablePluginsSection({
  available,
  loading,
  error,
  onReload,
  installingSource,
  busy,
  onInstall,
}: {
  available: readonly Api.PluginCatalogItem[];
  loading: boolean;
  error: string | null;
  onReload: () => void;
  installingSource: string;
  busy: boolean;
  onInstall: (source: string) => void;
}) {
  if (loading) return <M.Loading what="Loading plugins" />;
  if (error) return <M.Failure said={error} again={onReload} />;
  if (!available.length) {
    return <M.Nothing>All available plugins are currently installed.</M.Nothing>;
  }
  return (
    <div className="divide-y overflow-hidden rounded-md border bg-card">
      {available.map((a) => {
        const source = a.source || a.name;
        const isInstalling = installingSource === source;
        const isTheme = Boolean(a.theme || a.cssEntry);
        const isCommercial = a.tier === "pro" || a.tier === "enterprise";
        const isInstallable = a.installable !== false && !isCommercial;
        return (
          <div
            key={a.name}
            data-testid={`available-plugin-row-${a.name}`}
            className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <M.PluginIcon iconKey={`com.usethermite/${a.name}`} size={32} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="font-mono text-[13.5px] font-semibold text-foreground">
                    {a.name}
                  </strong>
                  {isInstallable && (
                    <span className="font-mono text-xs text-quiet">v{a.version}</span>
                  )}
                  <PluginTierBadge name={a.name} tier={a.tier} />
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
            {isInstallable && (
              <div className="flex shrink-0 items-center">
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid={`plugin-install-btn-${a.name}`}
                  disabled={isInstalling || Boolean(installingSource) || busy}
                  onClick={() => onInstall(source)}
                >
                  {isInstalling ? "Installing..." : "Install"}
                </P.Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PluginsTab({ client, setErr, setNote }: { client: ThermiteClient } & Feedback) {
  const f = useForm({ source: "", ref: "", gitCredentialId: "" });
  const [busy, setBusy] = useState(false);
  const [installErr, setInstallErr] = useState("");
  const [installingSource, setInstallingSource] = useState("");
  const [togglingName, setTogglingName] = useState("");
  const [uninstallingName, setUninstallingName] = useState("");
  const [applyingThemeName, setApplyingThemeName] = useState("");
  const [updatingName, setUpdatingName] = useState("");
  const [updatingAll, setUpdatingAll] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [restartNotes, setRestartNotes] = useState<Record<string, string>>({});
  const forceRefreshRef = useRef(false);
  const uiTabs = Bridge.usePluginTabs();
  const view = useAsync(async () => {
    const refresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    const [listRes, settingsRes, regRes, credsRes] = await Promise.all([
      Api.listPlugins(client, refresh ? { refresh: true } : {}),
      client
        .call("settings.get", { section: "theme" })
        .catch(() => ({ settings: {} as Record<string, unknown> })),
      Api.getSettings("registries", client).catch(() => ({
        settings: {} as Record<string, unknown>,
      })),
      Api.listGitCredentials().catch(() => ({ credentials: [] as Api.GitCredentialSummary[] })),
    ]);
    const regs = Api.resolveSystemRegistriesSettings(regRes.settings.registries);
    return {
      ...listRes,
      activeTheme: readActiveThemePlugin(settingsRes.settings),
      offlineMode: listRes.offlineMode ?? regs.offlineMode,
      gitCredentials: credsRes.credentials,
    };
  });
  const plugins = view.data?.plugins ?? [];
  const gitCredentials = view.data?.gitCredentials ?? [];
  const activeTheme = view.data?.activeTheme ?? null;
  const offlineMode = Boolean(view.data?.offlineMode);
  const isGitSource = isRemoteGitUrl(f.values.source);
  const credBind = f.bind(
    "gitCredentialId",
    "Git credential (optional)",
    "Used for private repositories. Auto-matches saved credentials by host when unset.",
  );
  const outdatedPlugins = plugins.filter((p) => hasPluginUpdate(p, offlineMode));
  const installedNames = new Set(plugins.map((p) => p.name));
  const available = (view.data?.available ?? []).filter(
    (a) => !a.installed && !installedNames.has(a.name),
  );

  const onCheckUpdates = () => {
    if (offlineMode || checkingUpdates) return;
    setErr("");
    setNote("");
    setInstallErr("");
    setCheckingUpdates(true);
    forceRefreshRef.current = true;
    void view
      .refresh()
      .catch((e) => setErr(Api.errMsg(e)))
      .finally(() => setCheckingUpdates(false));
  };

  const onUpdatePlugin = (p: Api.PluginSummary) => () => {
    setErr("");
    setNote("");
    setInstallErr("");
    setUpdatingName(p.name);
    void Api.updatePlugin(client, { name: p.name })
      .then(async (body) => {
        if (body.restartRecommended) {
          setRestartNotes((prev) => ({
            ...prev,
            [p.name]: "Restart Control to finish applying this plugin update.",
          }));
        }
        await view.reload();
        window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
        setNote(
          body.restartRecommended
            ? `Updated ${body.name} to v${body.version} (restart Control to finish applying).`
            : body.updated
              ? `Updated ${body.name} to v${body.version}.`
              : `${body.name} is already up to date (v${body.version}).`,
        );
      })
      .catch((e) => setErr(Api.errMsg(e)))
      .finally(() => setUpdatingName(""));
  };

  const onUpdateAll = () => {
    if (!outdatedPlugins.length) return;
    setErr("");
    setNote("");
    setInstallErr("");
    setUpdatingAll(true);
    void (async () => {
      const updatedNames: string[] = [];
      const nextRestart: Record<string, string> = {};
      const failures: string[] = [];
      for (const p of outdatedPlugins) {
        try {
          const res = await Api.updatePlugin(client, { name: p.name });
          updatedNames.push(res.name);
          if (res.restartRecommended) {
            nextRestart[p.name] = "Restart Control to finish applying this plugin update.";
          }
        } catch (e) {
          failures.push(`${p.name}: ${Api.errMsg(e)}`);
        }
      }
      if (Object.keys(nextRestart).length > 0) {
        setRestartNotes((prev) => ({ ...prev, ...nextRestart }));
      }
      await view.reload();
      window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
      if (failures.length > 0) {
        setErr(failures.join("; "));
      }
      if (updatedNames.length > 0) {
        const restartCount = Object.keys(nextRestart).length;
        setNote(
          restartCount > 0
            ? `Updated ${updatedNames.length} plugin${updatedNames.length === 1 ? "" : "s"} (restart Control to finish applying ${restartCount === 1 ? "1 update" : `${restartCount} updates`}).`
            : `Updated ${updatedNames.length} plugin${updatedNames.length === 1 ? "" : "s"}.`,
        );
      }
    })().finally(() => setUpdatingAll(false));
  };

  const installFromSource = (source: string, fromForm: boolean) => {
    const trimmed = source.trim();
    if (!trimmed) return;
    setErr("");
    setNote("");
    setInstallErr("");
    if (fromForm) setBusy(true);
    else setInstallingSource(trimmed);
    const gitOpts =
      fromForm && isRemoteGitUrl(trimmed)
        ? {
            ...(f.values.ref.trim() ? { ref: f.values.ref.trim() } : {}),
            ...(f.values.gitCredentialId ? { gitCredentialId: f.values.gitCredentialId } : {}),
          }
        : {};
    void client
      .call("plugins.install", { source: trimmed, ...gitOpts })
      .then(
        async (res) => {
          if (fromForm) f.reset();
          if (res.restartRecommended) {
            setRestartNotes((prev) => ({
              ...prev,
              [res.name]:
                res.note ?? "Restart Control to finish applying this plugin installation.",
            }));
          }
          await view.reload();
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
          const shortSha = res.commitSha ? ` (${res.commitSha.slice(0, 7)})` : "";
          setNote(
            res.restartRecommended
              ? `Installed ${res.name} v${res.version}${shortSha} (restart Control to finish applying).`
              : `Installed ${res.name} v${res.version}${shortSha}.`,
          );
        },
        (er) => {
          const msg = Api.errMsg(er);
          setInstallErr(msg);
          if (!fromForm) setErr(msg);
        },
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
              "Plugin slug (for example, net-wireguard) or Git repository URL (https://github.com/org/plugin or git@host:org/plugin.git).",
            )}
            req
            ph="net-wireguard or https://github.com/org/thermite-plugin"
          />
          {isGitSource && (
            <div className="grid gap-3 sm:grid-cols-2" data-testid="plugins-git-install-fields">
              <FieldInput
                f={f.bind(
                  "ref",
                  "Git ref (optional)",
                  "Branch, tag, or commit SHA. Leave blank for the default branch.",
                )}
                ph="main or v1.0.0"
              />
              <M.Field label={credBind.label} help={credBind.help} htmlFor={credBind.id}>
                <M.Select
                  id={credBind.id}
                  value={credBind.value}
                  onChange={(e) => credBind.onChange(e.target.value)}
                  className="[&_select]:text-base sm:[&_select]:text-sm"
                >
                  <P.NativeSelectOption value="">
                    Auto-match saved credentials (or public)
                  </P.NativeSelectOption>
                  {gitCredentials.map((cred) => (
                    <P.NativeSelectOption key={cred.id} value={cred.id}>
                      {`${cred.name} (${cred.kind === "https_pat" ? "HTTPS PAT" : "SSH key"} · ${cred.host}${cred.pathPrefix ? `/${cred.pathPrefix}` : ""})`}
                    </P.NativeSelectOption>
                  ))}
                </M.Select>
              </M.Field>
            </div>
          )}
          {installErr && <M.FormError>{installErr}</M.FormError>}
          <M.Acts>
            {!offlineMode && (
              <P.Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="plugins-check-updates-btn"
                disabled={checkingUpdates || updatingAll || Boolean(updatingName)}
                onClick={onCheckUpdates}
              >
                <RefreshCwIcon
                  className={checkingUpdates ? "size-3.5 animate-spin" : "size-3.5"}
                  aria-hidden="true"
                />
                {checkingUpdates ? "Checking..." : "Check for updates"}
              </P.Button>
            )}
            <M.Act look="main" type="submit" disabled={busy || !f.values.source.trim()}>
              {busy ? "Installing..." : "Install plugin"}
            </M.Act>
          </M.Acts>
        </M.Form>
        <InstalledPluginsSection
          plugins={plugins}
          offlineMode={offlineMode}
          activeTheme={activeTheme}
          warning={view.data?.warning}
          loading={view.loading}
          error={view.error}
          onReload={() => void view.reload()}
          togglingName={togglingName}
          uninstallingName={uninstallingName}
          applyingThemeName={applyingThemeName}
          updatingName={updatingName}
          updatingAll={updatingAll}
          restartNotes={restartNotes}
          onUpdatePlugin={onUpdatePlugin}
          onUpdateAll={onUpdateAll}
          onApplyTheme={onApplyTheme}
          onToggleEnabled={onToggleEnabled}
          onUninstall={onUninstall}
        />
      </M.Group>
      <P.Separator />
      <M.Group
        title="Available plugins"
        about="Optional open-source plugins bundled with Control, plus Thermite Pro and Enterprise plugins. Nothing runs until installed."
      >
        <AvailablePluginsSection
          available={available}
          loading={view.loading}
          error={view.error}
          onReload={() => void view.reload()}
          installingSource={installingSource}
          busy={busy}
          onInstall={(source) => installFromSource(source, false)}
        />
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

export interface AppearanceThemeViewData {
  rawTheme: Record<string, unknown>;
  activePlugin: string | null;
  activeSurface: UiSurfaceStyle;
  activeAvatar: AvatarLook | null;
  plugins: readonly Api.PluginSummary[];
  available: readonly Api.PluginCatalogItem[];
}

export function AppearanceTab({
  client,
  colorMode,
  onColorModeChange,
  onOpenPlugins,
  setErr,
  setNote,
  initialData,
}: {
  client: ThermiteClient;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  onOpenPlugins: () => void;
  initialData?: AppearanceThemeViewData;
} & Feedback) {
  const liveAvatarLook = useThermyAvatarLook();
  const [applyingSlug, setApplyingSlug] = useState<string | null>(null);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const [applyingSurface, setApplyingSurface] = useState<UiSurfaceStyle | null>(null);
  const [surfaceOverride, setSurfaceOverride] = useState<UiSurfaceStyle | null>(null);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [motionMode, setMotionMode] = useState<AvatarMotionMode>("follow");
  const [pokeSeq, setPokeSeq] = useState(0);
  const avatarSaveSeqRef = useRef(0);
  const inFlightMutationsRef = useRef(0);

  const view = useAsync<AppearanceThemeViewData>(
    async () => {
      const [settingsRes, pluginsRes] = await Promise.all([
        client
          .call("settings.get", { section: "theme" })
          .catch(() => ({ settings: {} as Record<string, unknown> })),
        client.call("plugins.list", {}),
      ]);
      const rawTheme = readThemeObject(settingsRes.settings);
      const activeSurface = readActiveThemeSurface(settingsRes.settings);
      const activeAvatar = readActiveThemeAvatar(settingsRes.settings);
      if (inFlightMutationsRef.current === 0) {
        applyThemeSurfaceDom(activeSurface);
        setThermyAvatarLook(activeAvatar);
      }
      return {
        rawTheme,
        activePlugin: readActiveThemePlugin(settingsRes.settings),
        activeSurface,
        activeAvatar,
        plugins: pluginsRes.plugins,
        available: pluginsRes.available ?? [],
      };
    },
    0,
    initialData,
  );

  useEffect(() => {
    const onRefresh = (ev: Event) => {
      const detail = (ev as CustomEvent<{ fromAppearanceTab?: boolean }>).detail;
      if (detail?.fromAppearanceTab) return;
      void view.refresh();
    };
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
    (a) =>
      !a.installed && !installedNames.has(a.name) && a.installable !== false && Boolean(a.theme),
  );
  const rawActive = view.data?.activePlugin ?? null;
  const activeThemePlugin = enabledThemePlugins.find((p) => p.name === rawActive) ?? null;
  const activePlugin = activeThemePlugin?.name ?? null;
  const activeSurface = surfaceOverride ?? view.data?.activeSurface ?? readCachedThemeSurface();
  const singleThemeMode =
    activeThemePlugin?.theme?.modes?.length === 1 ? activeThemePlugin.theme.modes[0] : null;
  const existingTheme = view.data?.rawTheme ?? {};
  const isCustomAvatar = !isDefaultThermyLook(liveAvatarLook);
  const latestThemeBase: Record<string, unknown> = {
    ...existingTheme,
    plugin: activePlugin,
    surface: activeSurface,
    ...(isCustomAvatar ? { avatar: liveAvatarLook } : {}),
  };

  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDarkPreview = colorMode === "dark" || (colorMode === "system" && prefersDark);
  const defaultSwatches = isDarkPreview ? DEFAULT_DARK_SWATCHES : DEFAULT_LIGHT_SWATCHES;
  const busy = applyingSlug !== null || installingSlug !== null;

  const applySurface = (nextSurface: UiSurfaceStyle, label: string) => {
    if (applyingSurface === nextSurface) return;
    const prevSurface = activeSurface;
    setErr("");
    setNote("");
    setApplyingSurface(nextSurface);
    setSurfaceOverride(nextSurface);
    applyThemeSurfaceDom(nextSurface);
    window.dispatchEvent(
      new CustomEvent("thermite:theme-changed", {
        detail: { surface: nextSurface, fromAppearanceTab: true },
      }),
    );
    inFlightMutationsRef.current += 1;
    void client
      .call("settings.update", {
        patch: { theme: { ...latestThemeBase, surface: nextSurface } },
      })
      .then(
        async () => {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          await view.refresh();
          setSurfaceOverride(null);
          setNote(`Switched surface style to ${label}.`);
        },
        (e) => {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          applyThemeSurfaceDom(prevSurface);
          setSurfaceOverride(null);
          window.dispatchEvent(
            new CustomEvent("thermite:theme-changed", {
              detail: { surface: prevSurface, fromAppearanceTab: true },
            }),
          );
          setErr(Api.errMsg(e));
        },
      )
      .finally(() => setApplyingSurface(null));
  };

  const applyTheme = (plugin: string | null, cssEntry?: string, label?: string) => {
    setErr("");
    setNote("");
    setApplyingSlug(plugin ?? "__default__");
    inFlightMutationsRef.current += 1;
    void client
      .call("settings.update", { patch: { theme: { ...latestThemeBase, plugin } } })
      .then(
        async () => {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          window.dispatchEvent(
            new CustomEvent("thermite:theme-changed", {
              detail: { plugin, cssEntry: cssEntry ?? null, fromAppearanceTab: true },
            }),
          );
          await view.refresh();
          setNote(plugin ? `Applied ${label ?? plugin} theme.` : "Switched to Thermite (Default).");
        },
        (e) => {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          setErr(Api.errMsg(e));
        },
      )
      .finally(() => setApplyingSlug(null));
  };

  const installAndApplyTheme = (item: Api.PluginCatalogItem) => {
    setErr("");
    setNote("");
    setInstallingSlug(item.name);
    const source = item.source || item.name;
    inFlightMutationsRef.current += 1;
    void (async () => {
      try {
        await client.call("plugins.install", { source });
        try {
          await client.call("settings.update", {
            patch: { theme: { ...latestThemeBase, plugin: item.name } },
          });
        } catch (err) {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
          await view.reload();
          setErr(Api.errMsg(err));
          return;
        }
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        await view.reload();
        window.dispatchEvent(new CustomEvent("thermite:plugins-changed"));
        window.dispatchEvent(
          new CustomEvent("thermite:theme-changed", {
            detail: { plugin: item.name, fromAppearanceTab: true },
          }),
        );
        setNote(`Installed and applied ${item.theme?.label ?? item.name} theme.`);
      } catch (err) {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        setErr(Api.errMsg(err));
      } finally {
        setInstallingSlug(null);
      }
    })();
  };

  const saveAvatar = (nextLook: AvatarLook | null) => {
    const seq = ++avatarSaveSeqRef.current;
    setErr("");
    if (nextLook === null) setNote("");
    setAvatarSaving(true);
    setThermyAvatarLook(nextLook);
    window.dispatchEvent(
      new CustomEvent("thermite:theme-changed", {
        detail: { avatar: nextLook, fromAppearanceTab: true },
      }),
    );
    inFlightMutationsRef.current += 1;
    void client
      .call("settings.update", {
        patch: { theme: { ...latestThemeBase, avatar: nextLook } },
      })
      .then(
        async () => {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          if (seq !== avatarSaveSeqRef.current) return;
          await view.refresh();
          if (nextLook === null) {
            setNote("Reset Thermy to Blue Flame default.");
          }
        },
        (e) => {
          inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
          if (seq !== avatarSaveSeqRef.current) return;
          setErr(Api.errMsg(e));
        },
      )
      .finally(() => {
        if (seq === avatarSaveSeqRef.current) {
          setAvatarSaving(false);
        }
      });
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
        title="Surface style"
        about="Choose Magnesium's surface materiality across every view and Docs & API. Composes orthogonally with any color theme."
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3" data-testid="surface-style-picker">
          {SURFACE_STYLE_OPTIONS.map((item) => {
            const active = activeSurface === item.id;
            const swatches = isDarkPreview ? item.darkSwatches : item.lightSwatches;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`surface-option-${item.id}`}
                aria-pressed={active}
                disabled={applyingSurface !== null}
                onClick={() => applySurface(item.id, item.label)}
                className={
                  active
                    ? "flex cursor-pointer flex-col justify-between gap-3 rounded-md border border-brand-accent bg-card p-3.5 text-left ring-1 ring-brand-accent/40 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                    : "flex cursor-pointer flex-col justify-between gap-3 rounded-md border bg-card p-3.5 text-left outline-none transition-colors hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                }
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13.5px] font-semibold text-foreground">
                      {item.label}
                    </span>
                    <P.Badge
                      variant="outline"
                      className={
                        active
                          ? "shrink-0 border-brand-accent/40 text-[11px] text-brand-accent"
                          : "shrink-0 text-[11px] text-quiet"
                      }
                    >
                      {applyingSurface === item.id ? "Applying..." : active ? "Active" : item.tag}
                    </P.Badge>
                  </div>
                  <p className="text-xs leading-relaxed text-soft">{item.about}</p>
                </div>
                <ThemeSwatches swatches={swatches} />
              </button>
            );
          })}
        </div>
      </M.Group>
      <P.Separator />
      <M.Group
        title="Color theme"
        about="Workspace color palette applied across all browsers and Docs & API. Theme plugins are CSS tokens; one marked Canvas / GPU effect also runs JavaScript in your browser to draw behind the app."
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
                    <Mark size={28} still className="size-7 shrink-0" />
                    <div className="min-w-0">
                      <div className="truncate text-[13.5px] font-semibold text-foreground">
                        Thermite (Default)
                      </div>
                      <div className="text-[11px] text-quiet">Warm Orange · Built-in</div>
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
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <ThemeSwatches swatches={defaultSwatches} />
                  <span className="min-w-0 text-[11px] leading-snug text-quiet">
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
                        ? "flex min-w-0 flex-col gap-3 rounded-md border border-brand-accent bg-card p-3.5 text-left ring-1 ring-brand-accent/40 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                        : "flex min-w-0 flex-col gap-3 rounded-md border bg-card p-3.5 text-left outline-none transition-colors hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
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
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <ThemeSwatches swatches={swatches} />
                      <span className="min-w-0 break-words text-[11px] leading-snug text-quiet">
                        {applyingSlug === p.name ? "Applying..." : formatThemeTraits(p.theme)}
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
                        className="flex min-w-0 flex-col justify-between gap-3 rounded-md border bg-card p-3.5"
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
                        <div className="flex flex-wrap items-end justify-between gap-2 pt-1">
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <ThemeSwatches swatches={swatches} />
                            <span className="min-w-0 break-words text-[11px] leading-snug text-quiet">
                              {formatThemeTraits(a.theme)}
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
      <P.Separator />
      <M.Group
        title="Thermy avatar"
        about="Customize Thermy with Magnesium's shared SVG avatar studio. Updates the live sidebar mark and sign-in mascot immediately."
      >
        <div
          data-mg-surface="card"
          data-testid="magnesium-avatar-studio"
          className="@container flex flex-col gap-4 rounded-md border bg-card p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-quiet">Preview:</span>
              <M.Segmented
                small
                label="Avatar animation preview"
                options={AVATAR_MOTION_OPTIONS}
                chosen={motionMode}
                onChoose={setMotionMode}
              />
            </div>
            <div className="flex items-center gap-2">
              {avatarSaving && (
                <span className="text-xs text-quiet" role="status">
                  Saving...
                </span>
              )}
              <P.Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setMotionMode("follow");
                  setPokeSeq((n) => n + 1);
                }}
                className="h-8 px-2.5 text-xs"
              >
                Poke Thermy
              </P.Button>
            </div>
          </div>
          <LookEditor
            look={liveAvatarLook}
            onChange={(next) => saveAvatar(next)}
            name="Thermy"
            busy={motionMode === "busy"}
            waiting={motionMode === "waiting"}
            asleep={motionMode === "asleep"}
            pokeSignal={pokeSeq}
          >
            <P.Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="thermy-avatar-reset"
              disabled={!isCustomAvatar || avatarSaving}
              onClick={() => saveAvatar(null)}
            >
              Reset to Blue Flame
            </P.Button>
          </LookEditor>
        </div>
      </M.Group>
    </>
  );
}

const SYSTEM_REGISTRY_META: Readonly<
  Record<Api.SystemRegistryKey, Readonly<{ label: string; subtitle: string }>>
> = {
  templates: { label: "Templates", subtitle: "Bundled examples/ fallback" },
  plugins: { label: "Plugins", subtitle: "Local installed plugins/" },
  updates: { label: "Updates", subtitle: "Release version check" },
};

type RegistryUrlDrafts = Record<Api.SystemRegistryKey, string>;

function draftsFromRegistrySettings(settings: Api.SystemRegistriesSettings): RegistryUrlDrafts {
  return {
    templates: settings.templates.url,
    plugins: settings.plugins.url,
    updates: settings.updates.url,
  };
}

export type SystemRegistriesCardProps = Readonly<{
  settings: Api.SystemRegistriesSettings;
  saving?: boolean;
  error?: string;
  notice?: string;
  initialEditUrls?: boolean;
  onSave: (patch: Api.SystemRegistriesSettingsPatch) => void | Promise<void>;
}>;

export function SystemRegistriesCard({
  settings,
  saving = false,
  error = "",
  notice = "",
  initialEditUrls = false,
  onSave,
}: SystemRegistriesCardProps) {
  const idPrefix = useId();
  const [showUrls, setShowUrls] = useState(initialEditUrls);
  const [urlDrafts, setUrlDrafts] = useState<RegistryUrlDrafts>(() =>
    draftsFromRegistrySettings(settings),
  );
  const [urlErrors, setUrlErrors] = useState<Partial<Record<Api.SystemRegistryKey, string>>>({});

  const templatesUrl = settings.templates.url;
  const pluginsUrl = settings.plugins.url;
  const updatesUrl = settings.updates.url;

  useEffect(() => {
    setUrlDrafts({ templates: templatesUrl, plugins: pluginsUrl, updates: updatesUrl });
    setUrlErrors({});
  }, [templatesUrl, pluginsUrl, updatesUrl]);

  const activeCount = Api.countActiveSystemRegistries(settings);
  const hasDirtyUrls = Api.SYSTEM_REGISTRY_KEYS.some(
    (key) => urlDrafts[key].trim() !== settings[key].url,
  );

  const handleOfflineToggle = (checked: boolean) => {
    void onSave({ offlineMode: checked });
  };

  const handleEntryToggle = (key: Api.SystemRegistryKey, checked: boolean) => {
    void onSave({ [key]: { enabled: checked } });
  };

  const handleResetUrl = (key: Api.SystemRegistryKey) => {
    const defaultUrl = Api.DEFAULT_SYSTEM_REGISTRIES[key];
    setUrlDrafts((prev) => ({ ...prev, [key]: defaultUrl }));
    setUrlErrors((prev) => ({ ...prev, [key]: "" }));
    if (settings[key].url !== defaultUrl) {
      void onSave({ [key]: { url: defaultUrl } });
    }
  };

  const handleDiscardDrafts = () => {
    setUrlDrafts(draftsFromRegistrySettings(settings));
    setUrlErrors({});
  };

  const handleSaveUrls = (e: FormEvent) => {
    e.preventDefault();
    const nextErrors: Partial<Record<Api.SystemRegistryKey, string>> = {};
    const patch: Partial<Record<Api.SystemRegistryKey, { url: string }>> = {};

    for (const key of Api.SYSTEM_REGISTRY_KEYS) {
      const trimmed = urlDrafts[key].trim();
      if (trimmed === settings[key].url) continue;
      if (!Api.isValidRegistryUrl(trimmed)) {
        nextErrors[key] =
          "Enter a valid http:// or https:// URL without embedded credentials or spaces.";
        continue;
      }
      patch[key] = { url: trimmed };
    }

    if (Object.keys(nextErrors).length > 0) {
      setUrlErrors(nextErrors);
      return;
    }
    setUrlErrors({});
    if (Object.keys(patch).length > 0) {
      void onSave(patch);
    }
  };

  const offlineSwitchId = `${idPrefix}-offline`;

  return (
    <section
      aria-label="System Registries"
      data-testid="system-registries-card"
      className="flex min-w-0 flex-col gap-3"
    >
      {error && (
        <M.Callout tone="wrong" className="py-2.5" data-testid="system-registries-error">
          {error}
        </M.Callout>
      )}
      {notice && !error && (
        <M.Callout tone="good" className="py-2.5" data-testid="system-registries-notice">
          {notice}
        </M.Callout>
      )}
      <form
        noValidate
        onSubmit={handleSaveUrls}
        className="overflow-hidden rounded-md border bg-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="text-[13.5px] font-semibold text-foreground">System Registries</h3>
            <P.Badge
              variant="outline"
              data-testid="system-registries-status-badge"
              className={
                settings.offlineMode
                  ? "border-needs-edge bg-needs-card text-[11px] font-medium text-needs"
                  : "text-[11px] font-medium text-soft"
              }
            >
              {settings.offlineMode
                ? "Offline · local only"
                : `Online · ${activeCount}/${Api.SYSTEM_REGISTRY_KEYS.length} active`}
            </P.Badge>
          </div>
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="system-registries-edit-urls-btn"
            aria-expanded={showUrls}
            disabled={saving}
            onClick={() => {
              setShowUrls((open) => !open);
              setUrlErrors({});
            }}
          >
            {showUrls ? "Hide custom URLs" : "Edit custom URLs"}
          </P.Button>
        </div>

        <div
          data-testid="system-registries-offline-row"
          className="flex flex-wrap items-center justify-between gap-3 border-b bg-background px-4 py-3"
        >
          <div className="min-w-0 flex-1">
            <label
              htmlFor={offlineSwitchId}
              className="block cursor-pointer text-[13px] font-semibold text-foreground"
            >
              Fully offline mode (disable all external registry checks)
            </label>
            <p className="mt-0.5 text-xs leading-relaxed text-quiet">
              Stops all outbound template, plugin, and update fetches. Thermite uses only locally
              bundled templates and installed plugins.
            </p>
          </div>
          <div className="shrink-0">
            <P.Switch
              id={offlineSwitchId}
              data-testid="system-registries-offline-switch"
              checked={settings.offlineMode}
              disabled={saving}
              onCheckedChange={handleOfflineToggle}
              aria-label="Fully offline mode (disable all external registry checks)"
            />
          </div>
        </div>

        <ul aria-label="System registries" className="m-0 list-none divide-y p-0">
          {Api.SYSTEM_REGISTRY_KEYS.map((key) => {
            const meta = SYSTEM_REGISTRY_META[key];
            const entry = settings[key];
            const defaultUrl = Api.DEFAULT_SYSTEM_REGISTRIES[key];
            const isCustom = entry.url !== defaultUrl;
            const draftUrl = urlDrafts[key];
            const hasAnyCustom = draftUrl.trim() !== defaultUrl || isCustom;
            const effEnabled = Api.isSystemRegistryActive(settings, key);
            const switchId = `${idPrefix}-switch-${key}`;
            const urlInputId = `${idPrefix}-url-${key}`;
            const rowErr = urlErrors[key] ?? "";
            const statusTone: M.StatusTone = settings.offlineMode
              ? "none"
              : !entry.enabled
                ? "none"
                : isCustom
                  ? "working"
                  : "good";
            const statusLabel = settings.offlineMode
              ? "Offline"
              : !entry.enabled
                ? "Disabled"
                : isCustom
                  ? "Custom URL"
                  : "Active";

            return (
              <li
                key={key}
                data-testid={`system-registry-row-${key}`}
                className="flex flex-col gap-2.5 px-4 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div
                    className={
                      settings.offlineMode ? "min-w-0 flex-1 opacity-60" : "min-w-0 flex-1"
                    }
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <label
                        htmlFor={switchId}
                        className={
                          settings.offlineMode
                            ? "text-[13px] font-semibold text-quiet"
                            : "cursor-pointer text-[13px] font-semibold text-foreground"
                        }
                      >
                        {meta.label}
                      </label>
                      {isCustom && (
                        <P.Badge
                          variant="outline"
                          data-testid={`system-registry-custom-pill-${key}`}
                          className="border-working-edge bg-working-tint text-[11px] font-medium text-working"
                        >
                          Custom mirror
                        </P.Badge>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-quiet">{meta.subtitle}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <M.Status tone={statusTone}>{statusLabel}</M.Status>
                    <P.Switch
                      id={switchId}
                      data-testid={`system-registry-switch-${key}`}
                      checked={effEnabled}
                      disabled={saving || settings.offlineMode}
                      onCheckedChange={(checked) => handleEntryToggle(key, checked)}
                      aria-label={`Enable ${meta.label} registry`}
                    />
                  </div>
                </div>

                {showUrls && (
                  <div
                    data-testid={`system-registry-url-panel-${key}`}
                    className="flex flex-col gap-1.5 rounded-sm border bg-sidebar/50 p-2.5"
                  >
                    <label htmlFor={urlInputId} className="text-xs font-medium text-soft">
                      Source URL (override with mirror / local)
                    </label>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <M.TextInput
                        id={urlInputId}
                        type="url"
                        inputMode="url"
                        data-testid={`system-registry-url-input-${key}`}
                        value={draftUrl}
                        disabled={saving || !effEnabled}
                        aria-invalid={Boolean(rowErr)}
                        aria-label={`${meta.label} source URL`}
                        placeholder={defaultUrl}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setUrlDrafts((prev) => ({ ...prev, [key]: nextVal }));
                          if (urlErrors[key]) {
                            setUrlErrors((prev) => ({ ...prev, [key]: "" }));
                          }
                        }}
                        className="w-full max-w-none min-w-0 flex-1 font-mono text-base sm:text-xs md:text-xs"
                      />
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`system-registry-reset-${key}`}
                        disabled={saving || settings.offlineMode || !hasAnyCustom}
                        onClick={() => handleResetUrl(key)}
                        className="shrink-0 self-start sm:self-auto"
                      >
                        Reset
                      </P.Button>
                    </div>
                    {rowErr && <M.FormError>{rowErr}</M.FormError>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {showUrls && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-surface-header px-4 py-2.5">
            <span className="min-w-0 flex-1 text-xs text-quiet">
              Custom URLs must use http:// or https:// without embedded credentials.
            </span>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {hasDirtyUrls && (
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={saving}
                  onClick={handleDiscardDrafts}
                >
                  Cancel
                </P.Button>
              )}
              <P.Button
                type="submit"
                size="xs"
                variant="default"
                data-testid="system-registries-save-urls-btn"
                disabled={saving || settings.offlineMode || !hasDirtyUrls}
              >
                {saving ? "Saving..." : "Save URLs"}
              </P.Button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}

export function ControlUpdatesSection({
  updates,
  checking = false,
  onCheckNow,
}: {
  updates: Pick<
    Api.SystemUpdatesResult,
    "offlineMode" | "control" | "controlUpgradeCommand" | "warning"
  >;
  checking?: boolean;
  onCheckNow?: () => void;
}) {
  const controlCmd =
    updates.control.upgradeCommand || updates.controlUpgradeCommand || "thermite update";
  const safeNotesUrl = isSafeExternalUrl(updates.control.notesUrl);
  const feedPaused = !updates.offlineMode && updates.control.registrySource === "offline";

  return (
    <M.Group
      title="Control updates"
      about="Release status and upgrade command for this Control service."
    >
      <div className="flex flex-col gap-3" data-testid="system-updates-card">
        {updates.offlineMode ? (
          <M.Callout tone="info" data-testid="system-updates-offline" className="py-2.5">
            <span className="inline-flex items-center gap-2 text-xs text-foreground">
              <WifiOffIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
              <span>
                Fully offline mode — external Control release checks are paused (0 outbound
                requests). Running Control v{updates.control.current}.
              </span>
            </span>
          </M.Callout>
        ) : feedPaused ? (
          <M.Status tone="none" data-testid="system-updates-paused">
            Control v{updates.control.current} · release checks disabled
          </M.Status>
        ) : updates.control.updateAvailable && updates.control.latest ? (
          <M.Callout tone="needs" data-testid="system-updates-available" className="py-2.5">
            <div className="flex flex-col gap-2 text-xs text-foreground">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span>
                  <strong>
                    Control v{updates.control.current} → v{updates.control.latest} available
                  </strong>{" "}
                  <span className="text-soft">— upgrade Control on the host:</span>
                </span>
                {safeNotesUrl && (
                  <a
                    href={safeNotesUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="system-updates-notes-link"
                    className="font-medium text-needs underline underline-offset-2 hover:text-foreground"
                  >
                    Release notes
                  </a>
                )}
              </div>
              <div className="rounded-sm border bg-background px-2.5 py-1.5">
                <M.CopyId id={controlCmd} label="Control update command" />
              </div>
            </div>
          </M.Callout>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <M.Status tone="good" data-testid="system-updates-current">
              Control v{updates.control.current} is up to date
            </M.Status>
            {onCheckNow && (
              <P.Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="system-check-updates-btn"
                disabled={checking}
                onClick={onCheckNow}
              >
                <RefreshCwIcon
                  className={checking ? "size-3 animate-spin" : "size-3"}
                  aria-hidden="true"
                />
                {checking ? "Checking..." : "Check now"}
              </P.Button>
            )}
          </div>
        )}
        {!updates.offlineMode && updates.warning && (
          <p className="text-xs text-quiet" data-testid="system-updates-warning">
            {updates.warning}
          </p>
        )}
      </div>
    </M.Group>
  );
}

function SystemTab({ client }: { client: ThermiteClient }) {
  const view = useAsync(Api.getHealth);
  const regView = useAsync(async () => {
    const res = await Api.getSettings("registries", client);
    return Api.resolveSystemRegistriesSettings(res.settings.registries);
  });
  const forceRefreshUpdatesRef = useRef(false);
  const updatesView = useAsync(async () => {
    const refresh = forceRefreshUpdatesRef.current;
    forceRefreshUpdatesRef.current = false;
    return Api.getSystemUpdates(client, refresh ? { refresh: true } : {}).catch(() => null);
  });
  const [savingRegs, setSavingRegs] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [regErr, setRegErr] = useState("");
  const [regNote, setRegNote] = useState("");
  const h = view.data;

  const handleCheckUpdates = () => {
    if (checkingUpdates || updatesView.data?.offlineMode) return;
    setCheckingUpdates(true);
    forceRefreshUpdatesRef.current = true;
    void updatesView.refresh().finally(() => setCheckingUpdates(false));
  };

  const handleSaveRegistries = async (patch: Api.SystemRegistriesSettingsPatch) => {
    setSavingRegs(true);
    setRegErr("");
    setRegNote("");
    try {
      await Api.updateSettings({ patch: { registries: patch } }, client);
      await Promise.all([regView.refresh(), updatesView.refresh()]);
      if (patch.offlineMode === true) {
        setRegNote("Fully offline mode enabled. All external registry checks are paused.");
      } else if (patch.offlineMode === false) {
        setRegNote("Online registry checks re-enabled.");
      } else {
        setRegNote("Saved system registry settings.");
      }
    } catch (err) {
      setRegErr(Api.errMsg(err));
    } finally {
      setSavingRegs(false);
    }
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
      </M.Group>
      <P.Separator />
      {updatesView.data && (
        <>
          <ControlUpdatesSection
            updates={updatesView.data}
            checking={checkingUpdates}
            onCheckNow={handleCheckUpdates}
          />
          <P.Separator />
        </>
      )}
      {regView.loading && !regView.data ? (
        <M.Loading what="Loading system registries" />
      ) : regView.error && !regView.data ? (
        <M.Failure said={regView.error} again={() => void regView.reload()} />
      ) : (
        <SystemRegistriesCard
          settings={regView.data ?? Api.resolveSystemRegistriesSettings()}
          saving={savingRegs}
          error={regErr}
          notice={regNote}
          onSave={handleSaveRegistries}
        />
      )}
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

export type UserAccountsAuthStatus = Api.AuthStatus & {
  multiUserAuth?: boolean;
};

const PREVIEW_ACCOUNTS = [
  { email: "owner@lab.example", role: "Owner", auth: "Local", status: "Active" },
  { email: "researcher@lab.example", role: "Operator", auth: "SSO (OIDC)", status: "Active" },
  { email: "reviewer@lab.example", role: "Viewer", auth: "SSO (SAML)", status: "Active" },
  { email: "ci-runner@lab.example", role: "Delegate", auth: "SCIM", status: "Active" },
] as const;

export function UserAccountsTab({
  client,
  authStatus,
  pluginSlot,
  onNavigate,
  onSelectSetupTab,
}: {
  client: ThermiteClient;
  authStatus?: UserAccountsAuthStatus | null;
  pluginSlot?: Bridge.PluginSlotSpec;
  onNavigate?: (hash: string) => void;
  onSelectSetupTab?: (id: string) => void;
}) {
  const authView = useAsync(async (): Promise<UserAccountsAuthStatus | null> => {
    if (authStatus !== undefined) return authStatus;
    try {
      return (await Api.getAuthStatus()) as UserAccountsAuthStatus;
    } catch {
      return null;
    }
  });
  const effectiveAuth = authStatus !== undefined ? authStatus : (authView.data ?? null);

  if (pluginSlot) {
    return (
      <Bridge.PluginErrorBoundary key={pluginSlot.id} pluginName={pluginSlot.pluginName}>
        <SetupSlotBody
          slot={pluginSlot}
          client={client}
          onSelect={onSelectSetupTab ?? (() => {})}
        />
      </Bridge.PluginErrorBoundary>
    );
  }

  if (effectiveAuth?.multiUserAuth === true) {
    return (
      <M.Group
        title="User accounts"
        about="Multi-user authentication is active for this workspace."
      >
        <div
          data-testid="setup-users-plugin-active"
          className="flex flex-col gap-3 rounded-md border bg-card p-4"
        >
          <M.Status tone="good">Managed by active authentication plugin</M.Status>
          <p className="text-sm text-soft">
            Workspace user accounts, roles, and SSO sessions are provided by the enabled
            authentication plugin.
          </p>
        </div>
      </M.Group>
    );
  }

  return (
    <M.Group
      title="User accounts"
      about="Workspace users, role-based access control, and single sign-on."
    >
      <div
        data-testid="setup-users-oss-gate"
        className="relative min-h-[320px] overflow-hidden rounded-md border bg-card"
      >
        <div aria-hidden="true" className="pointer-events-none select-none opacity-70 blur-sm">
          <div className="grid grid-cols-4 gap-3 border-b bg-surface-header px-4 py-2.5 text-xs font-medium text-quiet">
            <span>User</span>
            <span>Role</span>
            <span>Auth</span>
            <span>Status</span>
          </div>
          <div className="divide-y">
            {PREVIEW_ACCOUNTS.map((acct) => (
              <div
                key={acct.email}
                className="grid grid-cols-4 items-center gap-3 px-4 py-3 text-sm"
              >
                <span className="truncate font-mono text-xs text-foreground">{acct.email}</span>
                <span className="text-xs text-soft">{acct.role}</span>
                <span className="text-xs text-quiet">{acct.auth}</span>
                <span>
                  <M.Status tone="good">{acct.status}</M.Status>
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="absolute inset-0 flex items-center justify-center bg-background/60 p-4 backdrop-blur-[2px]">
          <div className="flex w-full max-w-md flex-col gap-3 rounded-md border bg-card p-5 shadow-sm">
            <div className="flex items-center gap-2">
              <LockIcon className="size-4 shrink-0 text-brand-accent" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                Multi-user accounts &amp; SSO/RBAC
              </h3>
            </div>
            <p className="text-sm text-soft">
              This workspace is running in open-source single-owner mode. Multi-user accounts and
              SSO/RBAC require{" "}
              <strong className="font-semibold text-foreground">
                Thermite Pro (&lt; $10M revenue)
              </strong>{" "}
              or <strong className="font-semibold text-foreground">Enterprise</strong>.
            </p>
            <div className="pt-1">
              <span data-testid="setup-users-edit-profile-action">
                <M.Act
                  look="main"
                  href="#/profile"
                  onClick={
                    onNavigate
                      ? (e) => {
                          e.preventDefault();
                          onNavigate("#/profile");
                        }
                      : undefined
                  }
                >
                  Edit Owner Profile &amp; Password
                </M.Act>
              </span>
            </div>
          </div>
        </div>
      </div>
    </M.Group>
  );
}

function SetupSlotBody({
  slot,
  client,
  onSelect,
}: {
  slot: Bridge.PluginSlotSpec;
  client: ThermiteClient;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      {slot.render({
        client,
        pluginId: slot.id,
        navigate: (h) => Bridge.goPluginHash(h, onSelect),
      })}
    </>
  );
}

export function SetupView({
  client,
  colorMode,
  onColorModeChange,
}: {
  client: ThermiteClient;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
}) {
  const allSetupSlots = Bridge.usePluginSlots("setup.section");
  const usersPluginSlot = allSetupSlots.find((s) => s.id === "users" || s.id === "user-accounts");
  const extra = allSetupSlots.filter(
    (s) => !TABS.some((t) => t.id === s.id) && s.id !== "user-accounts",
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
      size={tab === "plugins" || tab === "appearance" ? "wide" : (activeSlot?.width ?? "default")}
      header={
        <M.WorkbenchBar
          title="Setup"
          meta="Providers, git sync, policy grants, user accounts, plugins, appearance, and control health"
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
      {tab === "users" && (
        <UserAccountsTab client={client} pluginSlot={usersPluginSlot} onSelectSetupTab={onSelect} />
      )}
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
      {tab === "system" && <SystemTab client={client} />}
      {activeSlot && (
        <Bridge.PluginErrorBoundary key={activeSlot.id} pluginName={activeSlot.pluginName}>
          <SetupSlotBody slot={activeSlot} client={client} onSelect={onSelect} />
        </Bridge.PluginErrorBoundary>
      )}
    </M.SettingsShell>
  );
}
