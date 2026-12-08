import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArchiveIcon,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  GitCommitHorizontalIcon,
  InfoIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App } from "../App.tsx";
import { Mark } from "../brand/index.ts";
import type { MockControlController } from "./mock-control.ts";
import {
  BASELINE_PHASE_ID,
  BASELINE_TABS,
  defaultToggleValues,
  type MockupPhaseCatalogResponse,
  type MockupPhaseManifest,
  type MockupPhaseMockModule,
  type ResolvedPhaseNote,
  resolveManifestNote,
  resolvePhaseTabId,
  serializeToggleValues,
} from "./phase-types.ts";
import { MOCKUP_SCENARIOS, type MockupScenarioId } from "./scenarios.ts";

type ViewportMode = "full" | "1440" | "390";
type ThemeMode = "light" | "dark";

const HASH_SYNC_MESSAGE = "thermite-mockup-hash";

function applyDocumentTheme(theme: ThemeMode) {
  try {
    window.localStorage.setItem("thermite-theme", theme);
  } catch {
    // Ignore storage errors in sandboxed/file origins.
  }
  const root = document.documentElement;
  root.classList.remove("light", "dark");
  root.classList.add(theme);
}

function buildEmbedSrc(opts: {
  scenario: MockupScenarioId;
  theme: ThemeMode;
  hash: string;
  toggles: Readonly<Record<string, string>>;
  seq: number;
}): string {
  const url = new URL(window.location.href);
  url.searchParams.set("embed", "1");
  url.searchParams.set("scenario", opts.scenario);
  url.searchParams.set("theme", opts.theme);
  url.searchParams.set("seq", String(opts.seq));
  const serializedToggles = serializeToggleValues(opts.toggles);
  if (serializedToggles) {
    url.searchParams.set("toggles", serializedToggles);
  } else {
    url.searchParams.delete("toggles");
  }
  url.hash = opts.hash || "#/";
  return url.toString();
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function scenarioDotClass(scenario: MockupScenarioId): string {
  if (scenario === "attention-needed") return "bg-needs";
  if (scenario === "fresh-install") return "bg-idle";
  return "bg-good";
}

function CompactToggleGroup<T extends string>({
  label,
  prefix,
  value,
  onChange,
  options,
}: {
  label: string;
  prefix?: string;
  value: T;
  onChange: (next: T) => void;
  options: readonly { readonly value: T; readonly label: string }[];
}) {
  return (
    <fieldset className="inline-flex shrink-0 items-center gap-0.5 rounded-sm border border-border bg-background p-0.5">
      <legend className="sr-only">{label}</legend>
      {prefix ? (
        <span className="px-1 font-mono text-[10px] whitespace-nowrap text-muted-foreground">
          {prefix}
        </span>
      ) : null}
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`h-6 rounded-sm px-1.5 text-[11px] whitespace-nowrap transition-colors ${
              active
                ? "bg-muted font-semibold text-foreground"
                : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </fieldset>
  );
}

function PhaseNotesDrawer({
  phase,
  note,
  routeHash,
  scenario,
  scenarioLabel,
  toggles,
  onClose,
}: {
  phase: MockupPhaseManifest | null;
  note: ResolvedPhaseNote | null;
  routeHash: string;
  scenario: MockupScenarioId;
  scenarioLabel: string;
  toggles: Readonly<Record<string, string>>;
  onClose: () => void;
}) {
  if (!phase || !note) {
    return (
      <section
        id="mockup-notes-panel"
        data-testid="mockup-notes-panel"
        aria-label="Phase mockup notes"
        className="border-b border-border bg-card px-3.5 py-2.5 text-xs text-card-foreground"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">Live v1 (no patch)</span>
            <span className="text-muted-foreground">
              Select an active or archived phase from the Phase dropdown to load its commit-pinned
              real-app UI patch and phase-specific screen notes.
            </span>
          </div>
          <M.Act
            type="button"
            look="plain"
            onClick={onClose}
            title="Collapse notes (I)"
            className="h-6 px-1.5 text-xs"
          >
            <XIcon className="size-3.5" aria-hidden="true" />
            <span className="sr-only">Collapse notes</span>
          </M.Act>
        </div>
      </section>
    );
  }

  const activeToggleBadges = (phase.toggles ?? []).map((t) => {
    const val = toggles[t.id] ?? t.defaultValue;
    const optLabel = t.options.find((o) => o.value === val)?.label ?? val;
    return `${t.label}: ${optLabel}`;
  });

  return (
    <section
      id="mockup-notes-panel"
      data-testid="mockup-notes-panel"
      aria-label="Selected phase tab and state description"
      className="max-h-[42vh] overflow-y-auto border-b border-border bg-card px-3.5 py-2.5 text-xs text-card-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="inline-flex items-center gap-1 rounded-sm border border-border bg-surface-header px-1.5 py-0.5 font-mono text-[10px] font-semibold text-foreground">
            {phase.status === "completed" ? (
              <>
                <ArchiveIcon className="size-3 text-muted-foreground" aria-hidden="true" />
                <span>Archived{phase.archivedAt ? ` · ${phase.archivedAt}` : ""}</span>
              </>
            ) : (
              <>
                <span className="size-1.5 rounded-full bg-brand-accent" aria-hidden="true" />
                <span>Active phase</span>
              </>
            )}
          </span>
          <span className="font-semibold text-foreground">{note.title}</span>
          {note.wave || note.req ? (
            <span className="font-mono text-[11px] font-semibold text-brand-accent">
              {[note.wave, note.req].filter(Boolean).join(" · ")}
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span
              className={`inline-block size-1.5 rounded-full ${scenarioDotClass(scenario)}`}
              aria-hidden="true"
            />
            <span>{scenarioLabel}</span>
          </span>
          {activeToggleBadges.map((b) => (
            <span key={b} className="font-mono text-[11px] text-muted-foreground">
              {b}
            </span>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {phase.baseCommit ? (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
              <GitCommitHorizontalIcon className="size-3.5" aria-hidden="true" />
              <span>{phase.baseCommit.slice(0, 8)} + ui.patch</span>
            </span>
          ) : null}
          <span className="font-mono text-[11px] text-muted-foreground">{routeHash || "#/"}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{phase.phaseDoc}</span>
          <M.Act
            type="button"
            look="plain"
            onClick={onClose}
            title="Collapse notes (I)"
            className="h-6 px-1.5 text-xs"
          >
            <XIcon className="size-3.5" aria-hidden="true" />
            <span className="sr-only">Collapse notes</span>
          </M.Act>
        </div>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
        <span>Surface: {note.surface}</span>
        {note.slots.length > 0 ? <span>Slots: {note.slots.join(", ")}</span> : null}
      </div>

      {note.openQuestion ? (
        <div className="mt-2 flex flex-wrap items-baseline gap-2 rounded-sm border border-needs-edge bg-needs-card px-2.5 py-1.5">
          <span className="font-mono text-[10px] font-semibold tracking-wide text-needs uppercase">
            Gate 5 decision
          </span>
          <span className="text-foreground">{note.openQuestion}</span>
        </div>
      ) : null}

      <div className="mt-2.5 grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="min-w-0 space-y-1">
          <div className="font-mono text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
            {note.unchanged ? "Status in this phase" : "What changes in this phase"}
          </div>
          <p className="leading-relaxed text-foreground">{note.whatChanges}</p>
        </div>

        <div className="min-w-0 space-y-1">
          <div className="font-mono text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
            Why this slot &amp; design
          </div>
          <p className="leading-relaxed text-muted-foreground">{note.why}</p>
        </div>

        <div className="min-w-0 space-y-1">
          <div className="font-mono text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
            What to verify
          </div>
          <ul className="list-disc space-y-0.5 pl-4 leading-relaxed text-muted-foreground">
            {note.checks.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

export function MockupShell({
  controller,
  phase,
  phaseMock,
  initialScenario,
  initialTheme,
  initialToggles,
  initialNotesOpen = false,
}: {
  controller: MockControlController;
  phase: MockupPhaseManifest | null;
  phaseMock: MockupPhaseMockModule;
  initialScenario: MockupScenarioId;
  initialTheme: ThemeMode;
  initialToggles: Readonly<Record<string, string>>;
  initialNotesOpen?: boolean;
}) {
  const activePhaseId = phase?.id ?? BASELINE_PHASE_ID;
  const [catalog, setCatalog] = useState<MockupPhaseCatalogResponse | null>(null);
  const [scenario, setScenario] = useState<MockupScenarioId>(initialScenario);
  const [toggles, setToggles] = useState<Record<string, string>>(() => ({
    ...defaultToggleValues(phase),
    ...initialToggles,
  }));
  const [viewport, setViewport] = useState<ViewportMode>("full");
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  const [barHidden, setBarHidden] = useState(false);
  const [notesOpen, setNotesOpen] = useState(initialNotesOpen);
  const [resetSeq, setResetSeq] = useState(0);
  const [routeHash, setRouteHash] = useState<string>(() => {
    if (window.location.hash) return window.location.hash;
    return phase?.tabs[0]?.hash ?? "#/";
  });
  const [embedSeedHash, setEmbedSeedHash] = useState<string>(() => routeHash);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const canUseIframe = typeof window !== "undefined" && window.location.protocol !== "file:";
  const usingIframe = viewport !== "full" && canUseIframe;

  // Fetch live active + archived phase list from `scripts/mockup-server.mjs`.
  useEffect(() => {
    if (!canUseIframe) return;
    let alive = true;
    fetch("/__mockup/phases")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: MockupPhaseCatalogResponse | null) => {
        if (alive && data && Array.isArray(data.active) && Array.isArray(data.archived)) {
          setCatalog(data);
        }
      })
      .catch(() => {
        // Standalone/offline bundle — dropdown falls back to current phase only.
      });
    return () => {
      alive = false;
    };
  }, [canUseIframe]);

  // Apply phase's first tab route if URL opened with empty hash.
  useEffect(() => {
    if (!window.location.hash && routeHash && routeHash !== "#/") {
      window.location.hash = routeHash;
    }
  }, [routeHash]);

  // Install active phase mock API overrides + real plugin slots whenever toggles/scenario/reset change.
  useEffect(() => {
    const overrides = phaseMock.createRouteOverrides?.(toggles) ?? [];
    controller.setRouteOverrides(overrides);
    const cleanup = phaseMock.installRuntime?.({ toggles, scenario, controller, resetSeq });
    return () => {
      cleanup?.();
      controller.setRouteOverrides([]);
    };
  }, [controller, phaseMock, resetSeq, scenario, toggles]);

  useEffect(() => {
    const onHash = () => setRouteHash(window.location.hash || "#/");
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Sync navigation inside the real 1440/390 iframe back up to parent tabs & Notes drawer.
  useEffect(() => {
    if (!usingIframe) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return;
      const data = event.data as { type?: unknown; hash?: unknown } | null;
      if (data?.type !== HASH_SYNC_MESSAGE || typeof data.hash !== "string") return;
      const nextHash = data.hash || "#/";
      setRouteHash(nextHash);
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, "", nextHash);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [usingIframe]);

  // Keyboard shortcuts: H hides/restores bar, I or ? toggles Notes.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) return;
      if (event.key === "h" || event.key === "H") {
        event.preventDefault();
        setBarHidden((prev) => !prev);
      } else if (event.key === "i" || event.key === "I" || event.key === "?") {
        event.preventDefault();
        setBarHidden(false);
        setNotesOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handlePhaseSelect = useCallback(
    (nextPhaseId: string) => {
      if (!canUseIframe || nextPhaseId === activePhaseId) return;
      const params = new URLSearchParams();
      params.set("theme", theme);
      params.set("scenario", scenario);
      if (notesOpen) params.set("notes", "1");
      window.location.assign(`/phase/${encodeURIComponent(nextPhaseId)}/?${params.toString()}`);
    },
    [activePhaseId, canUseIframe, notesOpen, scenario, theme],
  );

  const handleNavigate = useCallback(
    (nextHash: string) => {
      setRouteHash(nextHash);
      if (usingIframe && iframeRef.current?.contentWindow) {
        iframeRef.current.contentWindow.location.hash = nextHash;
        if (window.location.hash !== nextHash) {
          window.history.replaceState(null, "", nextHash);
        }
        return;
      }
      if (window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      }
    },
    [usingIframe],
  );

  const handleToggleChange = useCallback(
    (toggleId: string, value: string) => {
      setToggles((prev) => {
        const next = { ...prev, [toggleId]: value };
        controller.setRouteOverrides(phaseMock.createRouteOverrides?.(next) ?? []);
        return next;
      });
      setEmbedSeedHash(routeHash);
      setResetSeq((n) => n + 1);
    },
    [controller, phaseMock, routeHash],
  );

  const handleScenarioChange = useCallback(
    (next: MockupScenarioId) => {
      controller.reset(next);
      controller.setRouteOverrides(phaseMock.createRouteOverrides?.(toggles) ?? []);
      phaseMock.resetRuntime?.({ toggles, scenario: next, controller });
      setScenario(next);
      setEmbedSeedHash(routeHash);
      setResetSeq((n) => n + 1);
    },
    [controller, phaseMock, routeHash, toggles],
  );

  const handleReset = useCallback(() => {
    controller.reset(scenario);
    controller.setRouteOverrides(phaseMock.createRouteOverrides?.(toggles) ?? []);
    phaseMock.resetRuntime?.({ toggles, scenario, controller });
    setEmbedSeedHash(routeHash);
    setResetSeq((n) => n + 1);
  }, [controller, phaseMock, routeHash, scenario, toggles]);

  const handleThemeChange = useCallback(
    (next: ThemeMode) => {
      applyDocumentTheme(next);
      setTheme(next);
      setEmbedSeedHash(routeHash);
    },
    [routeHash],
  );

  const handleViewportChange = useCallback(
    (next: ViewportMode) => {
      setEmbedSeedHash(routeHash);
      setViewport(next);
    },
    [routeHash],
  );

  const visibleTabs = phase ? phase.tabs : BASELINE_TABS;
  const activeTabId = useMemo(() => resolvePhaseTabId(phase, routeHash), [phase, routeHash]);
  const currentNote = useMemo(() => {
    if (!phase) return null;
    return resolveManifestNote(phase, { routeHash, activeTabId, scenario, toggles });
  }, [activeTabId, phase, routeHash, scenario, toggles]);

  const scenarioMeta = useMemo(
    () => MOCKUP_SCENARIOS.find((s) => s.id === scenario) ?? MOCKUP_SCENARIOS[0],
    [scenario],
  );
  const toggleSignature = serializeToggleValues(toggles);

  const activeEntries =
    catalog?.active ??
    (phase && phase.status !== "completed"
      ? [
          {
            id: phase.id,
            title: phase.title,
            summary: phase.summary,
            phaseDoc: phase.phaseDoc,
            baseCommit: phase.baseCommit,
            status: "active" as const,
            hasPatch: true,
          },
        ]
      : []);
  const archivedEntries =
    catalog?.archived ??
    (phase && phase.status === "completed"
      ? [
          {
            id: phase.id,
            title: phase.title,
            summary: phase.summary,
            phaseDoc: phase.phaseDoc,
            baseCommit: phase.baseCommit,
            status: "completed" as const,
            hasPatch: true,
          },
        ]
      : []);

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-background text-foreground">
      {!barHidden ? (
        <div className="pointer-events-auto relative z-[60] shrink-0">
          <header
            data-testid="mockup-preview-bar"
            role="toolbar"
            aria-label="Mockup preview controls"
            className="flex min-h-10 max-w-full items-center gap-1 overflow-x-auto border-b border-border bg-surface-header px-2 py-1 text-xs"
          >
            <div className="inline-flex shrink-0 items-center" title="Thermite Real-App Mockup">
              <Mark className="size-4" />
            </div>

            <M.Select
              aria-label="Select mockup phase"
              data-testid="mockup-phase-select"
              value={activePhaseId}
              disabled={!canUseIframe}
              onChange={(e) => handlePhaseSelect(e.target.value)}
              className="w-auto max-w-[175px] min-w-[140px] shrink-0 [&_select]:h-7 [&_select]:py-0 [&_select]:text-[11px] [&_select]:font-medium"
            >
              {activeEntries.length > 0 ? (
                <P.NativeSelectOptGroup label="Active phases">
                  {activeEntries.map((p) => (
                    <P.NativeSelectOption key={p.id} value={p.id}>
                      {p.title}
                    </P.NativeSelectOption>
                  ))}
                </P.NativeSelectOptGroup>
              ) : null}
              {archivedEntries.length > 0 ? (
                <P.NativeSelectOptGroup label="Archived (completed)">
                  {archivedEntries.map((p) => (
                    <P.NativeSelectOption key={p.id} value={p.id}>
                      [Archived] {p.title}
                    </P.NativeSelectOption>
                  ))}
                </P.NativeSelectOptGroup>
              ) : null}
              <P.NativeSelectOption value={BASELINE_PHASE_ID}>
                Live v1 (no patch)
              </P.NativeSelectOption>
            </M.Select>

            <div
              role="tablist"
              aria-label="Phase mockup views"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-sm border border-border bg-background p-0.5"
            >
              {visibleTabs.map((tab) => {
                const selected = activeTabId === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    data-mockup-tab={tab.id}
                    aria-selected={selected}
                    onClick={() => handleNavigate(tab.hash)}
                    className={`h-6 shrink-0 rounded-sm px-1.5 text-[11px] whitespace-nowrap transition-colors ${
                      selected
                        ? "bg-muted font-semibold text-foreground shadow-[inset_0_-2px_0_var(--brand-accent)]"
                        : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {(phase?.toggles ?? []).map((t) => (
              <CompactToggleGroup
                key={t.id}
                label={t.label}
                prefix={t.label}
                value={toggles[t.id] ?? t.defaultValue}
                onChange={(val) => handleToggleChange(t.id, val)}
                options={t.options}
              />
            ))}

            <div className="flex shrink-0 items-center gap-1">
              <M.Select
                aria-label="Mockup scenario"
                value={scenario}
                onChange={(e) => handleScenarioChange(e.target.value as MockupScenarioId)}
                className="w-auto min-w-[98px] shrink-0 [&_select]:h-7 [&_select]:py-0 [&_select]:text-[11px]"
              >
                {MOCKUP_SCENARIOS.map((s) => (
                  <P.NativeSelectOption key={s.id} value={s.id}>
                    {s.label}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <M.Act
                type="button"
                look="plain"
                onClick={handleReset}
                title="Reset in-memory mockup state"
                aria-label="Reset in-memory mockup state"
                className="h-7 shrink-0 px-1.5 text-[11px]"
              >
                <RotateCcwIcon className="size-3.5" aria-hidden="true" />
              </M.Act>
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1">
              <M.Act
                type="button"
                look="plain"
                data-testid="mockup-notes-toggle"
                aria-expanded={notesOpen}
                aria-controls="mockup-notes-panel"
                onClick={() => setNotesOpen((prev) => !prev)}
                title="Toggle phase notes for selected tab and state (I)"
                className={`h-7 shrink-0 gap-1 px-2 text-[11px] ${
                  notesOpen ? "bg-muted font-semibold text-foreground" : ""
                }`}
              >
                <InfoIcon className="size-3.5" aria-hidden="true" />
                <span>Notes</span>
                <ChevronDownIcon
                  className={`size-3 transition-transform ${notesOpen ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </M.Act>

              <CompactToggleGroup
                label="Viewport width"
                value={viewport}
                onChange={handleViewportChange}
                options={[
                  { value: "full", label: "Full" },
                  { value: "1440", label: "1440" },
                  { value: "390", label: "390" },
                ]}
              />

              <CompactToggleGroup
                label="Color theme"
                value={theme}
                onChange={handleThemeChange}
                options={[
                  { value: "light", label: "Light" },
                  { value: "dark", label: "Dark" },
                ]}
              />

              <M.Act
                type="button"
                look="plain"
                onClick={() => setBarHidden(true)}
                title="Hide preview bar (H)"
                className="h-7 shrink-0 gap-1 px-1.5 text-[11px]"
              >
                <EyeOffIcon className="size-3.5" aria-hidden="true" />
                <span>Hide</span>
              </M.Act>
            </div>
          </header>

          {notesOpen ? (
            <PhaseNotesDrawer
              phase={phase}
              note={currentNote}
              routeHash={routeHash}
              scenario={scenario}
              scenarioLabel={scenarioMeta?.label ?? scenario}
              toggles={toggles}
              onClose={() => setNotesOpen(false)}
            />
          ) : null}
        </div>
      ) : (
        <div className="pointer-events-auto fixed bottom-3 left-3 z-[60]">
          <M.Act
            type="button"
            look="plain"
            data-testid="mockup-restore-bar"
            onClick={() => setBarHidden(false)}
            title="Show preview bar (H)"
            className="h-7 bg-card px-2.5 text-xs shadow-sm"
          >
            <EyeIcon className="size-3.5" aria-hidden="true" />
            <span>Show preview bar (H)</span>
          </M.Act>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-auto bg-background">
        {viewport === "full" ? (
          <div className="mockup-app-stage h-full min-h-0 min-w-0 flex-1 overflow-hidden">
            <App
              key={`full-${activePhaseId}-${scenario}-${theme}-${toggleSignature}-${resetSeq}`}
            />
          </div>
        ) : canUseIframe ? (
          <div className="flex min-h-full w-full items-start justify-center bg-surface-header p-4">
            <iframe
              ref={iframeRef}
              key={`frame-${viewport}-${activePhaseId}-${scenario}-${theme}-${toggleSignature}-${resetSeq}`}
              title={`Thermite real-app preview (${viewport}px)`}
              src={buildEmbedSrc({
                scenario,
                theme,
                hash: embedSeedHash,
                toggles,
                seq: resetSeq,
              })}
              style={{
                width: viewport === "390" ? "390px" : "1440px",
                height: viewport === "390" ? "844px" : "900px",
              }}
              className="shrink-0 rounded-md border border-border bg-background"
            />
          </div>
        ) : (
          <div className="flex min-h-full w-full justify-center bg-surface-header p-4">
            <div
              style={{
                width: viewport === "390" ? "390px" : "1440px",
                height: viewport === "390" ? "844px" : "900px",
              }}
              className="mockup-app-stage shrink-0 overflow-hidden rounded-md border border-border bg-background"
            >
              <App
                key={`file-${viewport}-${activePhaseId}-${scenario}-${theme}-${toggleSignature}-${resetSeq}`}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
