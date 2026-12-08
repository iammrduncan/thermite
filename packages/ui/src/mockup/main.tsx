import { takePageNonce } from "@iammrduncan/magnesium/lib/nonce";
import { Alone, Failure } from "@iammrduncan/magnesium/parts";
import { Component, type ReactNode, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import "./mockup.css";
import { App } from "../App.tsx";
import activePhaseJson from "./active-phase.json";
import activePhaseMock from "./active-phase-mock.tsx";
import { MockupShell } from "./MockupShell.tsx";
import { installMockControlRuntime, type MockControlController } from "./mock-control.ts";
import {
  type MockupPhaseManifest,
  type MockupPhaseMockModule,
  parseToggleValues,
} from "./phase-types.ts";
import { MOCKUP_SCENARIOS, type MockupScenarioId } from "./scenarios.ts";

class Fault extends Component<{ children: ReactNode }, { fault: string }> {
  override state = { fault: "" };

  static getDerivedStateFromError(error: unknown) {
    return { fault: error instanceof Error ? error.message : String(error) };
  }

  override render() {
    if (!this.state.fault) return this.props.children;
    return (
      <Alone>
        <Failure
          said={`The mockup hit an error: ${this.state.fault}. Reload the page.`}
          again={() => location.reload()}
        />
      </Alone>
    );
  }
}

function parseScenarioParam(raw: string | null, fallback?: MockupScenarioId): MockupScenarioId {
  const hit = MOCKUP_SCENARIOS.find((s) => s.id === raw);
  return hit ? hit.id : (fallback ?? "active-lab");
}

function resolveInitialTheme(raw: string | null): "light" | "dark" {
  if (raw === "dark" || raw === "light") {
    try {
      window.localStorage.setItem("thermite-theme", raw);
    } catch {
      // Ignore storage errors on restricted origins.
    }
    document.documentElement.classList.remove("light", "dark");
    document.documentElement.classList.add(raw);
    return raw;
  }
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function installEmbedHashBridge() {
  if (window.parent === window || window.location.protocol === "file:") return;
  const notify = () => {
    window.parent.postMessage(
      { type: "thermite-mockup-hash", hash: window.location.hash || "#/" },
      window.location.origin,
    );
  };
  window.addEventListener("hashchange", notify);
  notify();
}

function EmbeddedMockupApp({
  phaseMock,
  controller,
  scenario,
  toggles,
}: {
  phaseMock: MockupPhaseMockModule;
  controller: MockControlController;
  scenario: MockupScenarioId;
  toggles: Readonly<Record<string, string>>;
}) {
  useEffect(() => {
    const cleanup = phaseMock.installRuntime?.({ toggles, scenario, controller });
    return () => {
      cleanup?.();
    };
  }, [controller, phaseMock, scenario, toggles]);

  return <App />;
}

takePageNonce();

const activePhase = activePhaseJson as MockupPhaseManifest | null;
const phaseMock = activePhaseMock as MockupPhaseMockModule;

const params = new URLSearchParams(window.location.search);
const isEmbed = params.get("embed") === "1";
const initialScenario = parseScenarioParam(params.get("scenario"), activePhase?.defaultScenario);
const initialTheme = resolveInitialTheme(params.get("theme"));
const initialToggles = parseToggleValues(activePhase, params.get("toggles"));
const initialNotesOpen = params.get("notes") === "1";

if (!isEmbed && !window.location.hash && activePhase?.tabs[0]?.hash) {
  window.location.hash = activePhase.tabs[0].hash;
}

const controller = installMockControlRuntime({
  scenario: initialScenario,
  routeOverrides: phaseMock.createRouteOverrides?.(initialToggles) ?? [],
});
if (isEmbed) {
  installEmbedHashBridge();
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Fault>
        {isEmbed ? (
          <EmbeddedMockupApp
            phaseMock={phaseMock}
            controller={controller}
            scenario={initialScenario}
            toggles={initialToggles}
          />
        ) : (
          <MockupShell
            controller={controller}
            phase={activePhase}
            phaseMock={phaseMock}
            initialScenario={initialScenario}
            initialTheme={initialTheme}
            initialToggles={initialToggles}
            initialNotesOpen={initialNotesOpen}
          />
        )}
      </Fault>
    </StrictMode>,
  );
}
