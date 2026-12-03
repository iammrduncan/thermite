import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  ActivityIcon,
  BookMarkedIcon,
  BookOpenIcon,
  CpuIcon,
  FlaskConicalIcon,
  HomeIcon,
  type LucideIcon,
  MoonIcon,
  PlusIcon,
  SettingsIcon,
  SunIcon,
} from "lucide-react";
import {
  Component,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Api from "./app/api.ts";
import { CampaignsView } from "./app/CampaignsView.tsx";
import { ComputeView } from "./app/ComputeView.tsx";
import { ExplorerView } from "./app/ExplorerView.tsx";
import { HomeView, type SidebarSnapshot } from "./app/HomeView.tsx";
import { KnowledgeView } from "./app/KnowledgeView.tsx";
import { Onboarding } from "./app/Onboarding.tsx";
import { ProfileView } from "./app/ProfileView.tsx";
import {
  installPluginRuntimeBridge,
  loadModule,
  type PluginTabSpec,
  unregisterPlugin,
  usePluginTabs,
} from "./app/plugin-bridge.ts";
import { RunView } from "./app/RunView.tsx";
import { SetupView } from "./app/SetupView.tsx";
import { formatRunSidebarWord, sortRunsActiveFirst } from "./app/ui.tsx";
import { Mark } from "./brand/index.ts";
import "./portal/theme.css";

const THEME_KEY = "thermite-theme";
const SIMPLE = new Set(["onboarding", "compute", "knowledge", "campaigns", "setup", "profile"]);

function PluginNavLine({ tab, chosen }: { tab: PluginTabSpec; chosen: boolean }) {
  const { setOpenMobile } = P.useSidebar();
  const href = `#/plugins/${encodeURIComponent(tab.id)}`;
  if (tab.icon) {
    return (
      <M.NavLine href={href} icon={tab.icon as LucideIcon} label={tab.label} chosen={chosen} />
    );
  }
  return (
    <a
      href={href}
      onClick={() => setOpenMobile(false)}
      aria-current={chosen ? "page" : undefined}
      className={
        chosen
          ? "flex h-8.5 w-full items-center gap-2.5 rounded-sm bg-chosen px-2.5 text-left text-[13.5px] font-semibold text-foreground outline-none transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
          : "flex h-8.5 w-full items-center gap-2.5 rounded-sm px-2.5 text-left text-[13.5px] text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      }
    >
      <span className="inline-flex w-4 flex-none justify-center">
        <M.PluginIcon iconKey={`com.usethermite/${tab.pluginName}`} size={16} />
      </span>
      <span className="min-w-0 flex-1 truncate">{tab.label}</span>
    </a>
  );
}

type Route =
  | { kind: "onboarding" | "home" | "compute" | "knowledge" | "campaigns" | "profile" }
  | { kind: "explorer"; runId?: string }
  | { kind: "setup"; section?: string }
  | { kind: "run"; runId: string }
  | { kind: "plugin"; pluginId: string };

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseHash(raw: string): Route {
  const stripped = raw.replace(/^#\/?/, "");
  const hashCut = stripped.split("#", 1)[0] ?? "";
  const qIdx = hashCut.indexOf("?");
  const path = (qIdx >= 0 ? hashCut.slice(0, qIdx) : hashCut).replace(/\/+$/, "");
  const query = qIdx >= 0 ? hashCut.slice(qIdx + 1) : "";

  if (path === "explorer") {
    const run = new URLSearchParams(query).get("run")?.trim();
    return run ? { kind: "explorer", runId: run } : { kind: "explorer" };
  }
  if (path === "campaigns/new") {
    return { kind: "campaigns" };
  }
  if (SIMPLE.has(path)) {
    return {
      kind: path as "onboarding" | "compute" | "knowledge" | "campaigns" | "setup" | "profile",
    };
  }
  if (path.startsWith("setup/") && path.length > 6) {
    const seg = path.slice(6).split("/", 1)[0] ?? "";
    return seg ? { kind: "setup", section: safeDecode(seg) } : { kind: "setup" };
  }
  if (path.startsWith("runs/") && path.length > 5) {
    return { kind: "run", runId: safeDecode(path.slice(5)) };
  }
  if (path.startsWith("plugins/") && path.length > 8) {
    return { kind: "plugin", pluginId: safeDecode(path.slice(8)) };
  }
  return { kind: "home" };
}

function readTheme(): { mode: "system" | "light" | "dark"; isDark: boolean } {
  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const saved = typeof window !== "undefined" ? window.localStorage.getItem(THEME_KEY) : null;
  return saved === "light" || saved === "dark"
    ? { mode: saved, isDark: saved === "dark" }
    : { mode: "system", isDark: prefersDark };
}

class PluginErrorBoundary extends Component<
  { pluginName: string; children: ReactNode },
  { error: string }
> {
  override state = { error: "" };
  static getDerivedStateFromError(error: unknown) {
    return { error: Api.errMsg(error) };
  }
  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <M.Wrong said={`Plugin "${this.props.pluginName}" crashed: ${this.state.error}`}>
        <M.Act onClick={() => this.setState({ error: "" })}>Retry plugin</M.Act>
      </M.Wrong>
    );
  }
}

function PluginBody({ tab, client }: { tab: PluginTabSpec; client: ThermiteClient }) {
  return <>{tab.render({ client, pluginId: tab.id })}</>;
}

function PluginTabHost({
  tab,
  client,
}: {
  tab: PluginTabSpec | undefined;
  client: ThermiteClient;
}) {
  if (!tab)
    return (
      <M.Screen kind="tool" title="Plugin">
        <M.Empty
          action={
            <M.Act look="main" href="#/setup">
              Open setup
            </M.Act>
          }
        >
          No UI plugin tab is registered under this route.
        </M.Empty>
      </M.Screen>
    );
  return (
    <M.Screen kind="tool" title={tab.label} sentence={`Provided by ${tab.pluginName}.`}>
      <PluginErrorBoundary key={tab.id} pluginName={tab.pluginName}>
        <PluginBody tab={tab} client={client} />
      </PluginErrorBoundary>
    </M.Screen>
  );
}

export function App() {
  const client = useMemo(() => Api.createAppClient(), []);
  const pluginTabs = usePluginTabs();
  const [theme, setTheme] = useState(readTheme);
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [auth, setAuth] = useState<Api.AuthStatus | null>(null);
  const [onboarding, setOnboarding] = useState<Api.OnboardingState>({});
  const [bootErr, setBootErr] = useState("");
  const [openNeeds, setOpenNeeds] = useState(0);
  const [onlineMachines, setOnlineMachines] = useState(0);
  const [recentRuns, setRecentRuns] = useState<Api.RunSummary[]>([]);

  const activePluginUi = useRef(new Map<string, string>());
  const everLoadedEntries = useRef(new Set<string>());
  const pluginLoadGen = useRef(0);
  const sidebarSyncSeq = useRef(0);

  const syncSidebar = useCallback(() => {
    const seq = ++sidebarSyncSeq.current;
    void Promise.all([
      client.call("runs.list", {}).catch(() => null),
      client.call("machines.list", {}).catch(() => null),
      client.call("needs.list", { status: "open" }).catch(() => null),
    ]).then(([runsRes, machinesRes, needsRes]) => {
      if (seq !== sidebarSyncSeq.current) return;
      if (runsRes) setRecentRuns(sortRunsActiveFirst(runsRes.runs).slice(0, 8));
      if (machinesRes) {
        setOnlineMachines(machinesRes.machines.filter((m) => m.status === "online").length);
      }
      if (needsRes) setOpenNeeds(needsRes.needs.length);
    });
  }, [client]);

  const applySidebarSnapshot = useCallback((snap: SidebarSnapshot) => {
    setOpenNeeds(snap.openNeeds);
    setOnlineMachines(snap.onlineMachines);
    setRecentRuns(sortRunsActiveFirst(snap.runs).slice(0, 8));
  }, []);

  useEffect(() => {
    installPluginRuntimeBridge(client);
  }, [client]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    syncSidebar();
    const onChanged = () => syncSidebar();
    window.addEventListener("thermite:runs-changed", onChanged);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") syncSidebar();
    }, 15_000);
    return () => {
      window.removeEventListener("thermite:runs-changed", onChanged);
      window.clearInterval(timer);
    };
  }, [auth?.authenticated, syncSidebar]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    if (route.kind === "run" || route.kind === "campaigns" || route.kind === "compute") {
      syncSidebar();
    }
  }, [auth?.authenticated, route, syncSidebar]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    installPluginRuntimeBridge(client);
    let cancelled = false;
    let syncSeq = 0;

    const syncPluginUi = () => {
      const seq = ++syncSeq;
      void client
        .call("plugins.list", {})
        .then(({ plugins }) => {
          if (cancelled || seq !== syncSeq) return;
          const enabled = new Map<string, string>();
          for (const p of plugins) {
            const entry = p.uiEntry;
            if (p.enabled && entry?.startsWith("/v1/plugins/")) {
              enabled.set(p.name, entry);
            }
          }
          for (const [name, prevEntry] of [...activePluginUi.current.entries()]) {
            if (enabled.get(name) !== prevEntry) {
              unregisterPlugin(name);
              activePluginUi.current.delete(name);
            }
          }
          for (const [name, entry] of enabled) {
            if (activePluginUi.current.get(name) === entry) continue;
            activePluginUi.current.set(name, entry);
            const sep = entry.includes("?") ? "&" : "?";
            const moduleUrl = everLoadedEntries.current.has(entry)
              ? `${entry}${sep}reload=${++pluginLoadGen.current}`
              : entry;
            everLoadedEntries.current.add(entry);
            void loadModule(moduleUrl).catch((err) => {
              if (activePluginUi.current.get(name) === entry) {
                activePluginUi.current.delete(name);
              }
              console.error(`Failed to load plugin UI "${name}" (${moduleUrl}):`, err);
            });
          }
        })
        .catch((err) => {
          if (!cancelled && seq === syncSeq) console.error("Failed to list plugins:", err);
        });
    };

    syncPluginUi();
    window.addEventListener("thermite:plugins-changed", syncPluginUi);
    return () => {
      cancelled = true;
      window.removeEventListener("thermite:plugins-changed", syncPluginUi);
    };
  }, [client, auth?.authenticated]);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme-switching", "");
    root.classList.toggle("light", theme.mode === "light");
    root.classList.toggle(
      "dark",
      theme.mode === "dark" || (theme.mode === "system" && theme.isDark),
    );
    void root.offsetHeight;
    root.removeAttribute("data-theme-switching");
    if (theme.mode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) =>
      setTheme((p) => (p.mode === "system" ? { mode: "system", isDark: e.matches } : p));
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme.mode, theme.isDark]);

  useEffect(() => {
    const sync = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const navigate = useCallback((hash: string) => {
    window.location.hash = hash;
    setRoute(parseHash(hash));
  }, []);

  const loadSession = useCallback(
    async (fromAuth = false) => {
      setBootErr("");
      try {
        const status = await Api.getAuthStatus();
        setAuth(status);
        if (!status.authenticated) {
          setOnboarding({});
          return;
        }
        const [setRes, needsRes, runsRes, machinesRes] = await Promise.all([
          client
            .call("settings.get", { section: "onboarding" })
            .catch(() => ({ settings: {} as Record<string, unknown> })),
          client.call("needs.list", { status: "open" }).catch(() => ({ needs: [] })),
          client.call("runs.list", {}).catch(() => ({ runs: [] })),
          client.call("machines.list", {}).catch(() => ({ machines: [] })),
        ]);
        const ob = (setRes.settings.onboarding ?? {}) as Api.OnboardingState;
        setOnboarding(ob);
        setOpenNeeds(needsRes.needs.length);
        setOnlineMachines(machinesRes.machines.filter((m) => m.status === "online").length);
        setRecentRuns(sortRunsActiveFirst(runsRes.runs).slice(0, 8));
        if (fromAuth) navigate(ob.completed ? "#/home" : "#/onboarding");
        else if (
          ob.completed === false ||
          (ob.completed === undefined &&
            !status.noAuthLoopback &&
            (!window.location.hash || window.location.hash === "#/"))
        ) {
          navigate("#/onboarding");
        }
      } catch (e) {
        setBootErr(Api.errMsg(e));
      }
    },
    [client, navigate],
  );

  useEffect(() => void loadSession(false), [loadSession]);

  const toggleTheme = () => {
    const nextDark = !theme.isDark;
    const nextMode = nextDark ? "dark" : "light";
    window.localStorage.setItem(THEME_KEY, nextMode);
    setTheme({ mode: nextMode, isDark: nextDark });
  };
  const signOut = () =>
    void Api.logoutOwner()
      .catch(() => {})
      .then(() => loadSession(false))
      .then(() => navigate("#/onboarding"));
  const handleProfileUpdated = useCallback((profile: Api.OwnerProfile) => {
    setAuth((prev) => {
      if (!prev) return prev;
      const { displayName: _prevDisplayName, ...rest } = prev;
      return {
        ...rest,
        username: profile.username,
        ...(profile.displayName ? { displayName: profile.displayName } : {}),
        avatarUrl: profile.avatarUrl,
      };
    });
  }, []);
  const restartOnboarding = async () => {
    const next: Api.OnboardingState = { step: 2, completed: false };
    await client.call("settings.update", { patch: { onboarding: next } });
    setOnboarding(next);
    navigate("#/onboarding");
  };

  if (bootErr)
    return (
      <M.Alone>
        <M.Failure said={bootErr} again={() => void loadSession(false)} />
      </M.Alone>
    );
  if (!auth)
    return (
      <M.Alone>
        <M.Loading what="Connecting to Thermite Control" />
      </M.Alone>
    );
  if (!auth.authenticated || route.kind === "onboarding") {
    return (
      <Onboarding
        auth={auth}
        onboarding={onboarding}
        client={client}
        onAuthenticated={() => loadSession(true)}
        onOnboardingChange={setOnboarding}
        onComplete={navigate}
      />
    );
  }

  return (
    <M.Frame
      name="Thermite"
      brand={<Mark />}
      home="#/home"
      nav={
        <>
          <M.NavLine
            href="#/home"
            icon={HomeIcon}
            label="Home"
            chosen={route.kind === "home"}
            end={openNeeds > 0 ? <M.Count>{openNeeds}</M.Count> : undefined}
          />
          <M.NavLine
            href="#/compute"
            icon={CpuIcon}
            label="Compute"
            chosen={route.kind === "compute"}
            end={onlineMachines > 0 ? <M.Count tone="none">{onlineMachines}</M.Count> : undefined}
          />
          <M.NavLine
            href="#/knowledge"
            icon={BookOpenIcon}
            label="Knowledge"
            chosen={route.kind === "knowledge"}
          />
          <M.NavLine
            href="#/explorer"
            icon={ActivityIcon}
            label="Explorer"
            chosen={route.kind === "explorer"}
            end={<span className="text-[11px] text-quiet">core</span>}
          />
          <M.NavDivider />
          <M.NavLine
            href="#/campaigns"
            icon={FlaskConicalIcon}
            label="Campaigns"
            chosen={route.kind === "campaigns"}
            beside={{
              href: "#/campaigns/new",
              icon: PlusIcon,
              label: "New campaign",
              title: "New campaign",
            }}
          />
          {recentRuns.length > 0 && (
            <M.NavList>
              {recentRuns.map((r) => (
                <M.NavItem
                  key={r.runId}
                  href={`#/runs/${encodeURIComponent(r.runId)}`}
                  tone={r.openNeedsCount ? "needs" : Api.runTone(r.status)}
                  label={r.campaignName || r.runId}
                  word={formatRunSidebarWord(r)}
                  chosen={route.kind === "run" && route.runId === r.runId}
                />
              ))}
            </M.NavList>
          )}
          {pluginTabs.length > 0 && (
            <>
              <M.NavDivider />
              {pluginTabs.map((t) => (
                <PluginNavLine
                  key={`p-${t.id}`}
                  tab={t}
                  chosen={route.kind === "plugin" && route.pluginId === t.id}
                />
              ))}
            </>
          )}
        </>
      }
      foot={
        <>
          <M.NavLine
            href="#/setup"
            icon={SettingsIcon}
            label="Setup"
            chosen={route.kind === "setup"}
          />
          <button
            type="button"
            onClick={toggleTheme}
            className="flex h-8.5 w-full items-center gap-2.5 rounded-sm px-2.5 text-left text-[13.5px] text-soft outline-none transition-colors hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="inline-flex w-4 flex-none justify-center text-quiet">
              {theme.isDark ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
            </span>
            <span className="min-w-0 flex-1 truncate">
              {theme.isDark ? "Light theme" : "Dark theme"}
            </span>
          </button>
          <M.NavLine out icon={BookMarkedIcon} label="Docs & API" href="/docs" />
          <M.NavAccount
            name={auth.displayName || auth.username || auth.principalId || "Owner"}
            avatarUrl={auth.avatarUrl}
            href="#/profile"
            chosen={route.kind === "profile"}
            version="v1.0"
            onSignOut={signOut}
          />
        </>
      }
    >
      {route.kind === "home" && (
        <HomeView
          client={client}
          onNeedsCount={setOpenNeeds}
          onSidebarSync={applySidebarSnapshot}
        />
      )}
      {route.kind === "compute" && <ComputeView client={client} />}
      {route.kind === "knowledge" && <KnowledgeView client={client} />}
      {route.kind === "explorer" && (
        <ExplorerView client={client} initialRunId={route.runId} onNavigate={navigate} />
      )}
      {route.kind === "campaigns" && <CampaignsView client={client} onNavigate={navigate} />}
      {route.kind === "run" && (
        <RunView runId={route.runId} client={client} onRunsChanged={syncSidebar} />
      )}
      {route.kind === "profile" && (
        <ProfileView auth={auth} onProfileUpdated={handleProfileUpdated} onSignOut={signOut} />
      )}
      {route.kind === "setup" && (
        <SetupView
          key={route.section ?? "setup"}
          client={client}
          onRestartOnboarding={restartOnboarding}
        />
      )}
      {route.kind === "plugin" && (
        <PluginTabHost tab={pluginTabs.find((t) => t.id === route.pluginId)} client={client} />
      )}
    </M.Frame>
  );
}
