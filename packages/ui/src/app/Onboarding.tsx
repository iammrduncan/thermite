import * as M from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Mark, Thermy } from "../brand/index.ts";
import * as Api from "./api.ts";
import { LocalRunnerCard } from "./LocalRunnerCard.tsx";
import { ProviderPanel } from "./ProviderPanel.tsx";
import {
  clampResourceAllocation,
  defaultResourceAllocation,
  ResourceAllocationPicker,
} from "./ResourceAllocationPicker.tsx";
import { FieldInput, useAsync, useForm } from "./ui.tsx";

type Props = {
  auth: Api.AuthStatus;
  onboarding: Api.OnboardingState;
  client: ThermiteClient;
  onAuthenticated: () => Promise<void>;
  onOnboardingChange: (next: Api.OnboardingState) => void;
  onComplete: (hash: string) => void;
};

export function Onboarding({
  auth,
  onboarding,
  client,
  onAuthenticated,
  onOnboardingChange,
  onComplete,
}: Props) {
  const step = !auth.authenticated ? 1 : onboarding.step === 3 ? 3 : 2;
  const creds = useForm({ u: "owner", p: "" });
  const custom = useForm({ name: "", repo: "", yaml: "" });
  const [demo, setDemo] = useState<Api.DemoLoginInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [allocation, setAllocation] = useState<Api.ResourceAllocation>({});
  const allocTouched = useRef(false);

  useEffect(() => {
    if (auth.hasOwner && !auth.authenticated) void Api.getDevDemoLogin().then(setDemo);
  }, [auth.hasOwner, auth.authenticated]);

  const provs = useAsync(async () => {
    if (step !== 2 || !auth.authenticated) return null;
    const [c, l] = await Promise.all([Api.getProviderCatalog(), Api.listProviders()]);
    return { cat: c.providers, list: l.providers };
  }, `${step}:${auth.authenticated}`);

  const compute = useAsync(async () => {
    if (step !== 3 || !auth.authenticated) return null;
    const [localHost, m, r] = await Promise.all([
      Api.getLocalHost().catch(() => null),
      client.call("machines.list", {}).catch(() => ({ machines: [] })),
      client.call("runs.list", {}).catch(() => ({ runs: [] })),
    ]);
    return { localHost, machines: m.machines, runs: r.runs };
  }, `${step}:${auth.authenticated}`);

  useEffect(() => {
    if (!compute.data) return;
    const machines = compute.data.machines;
    const fallback = compute.data.localHost?.host?.devices;
    const currentRuns = compute.data.runs;
    if (!allocTouched.current) {
      setAllocation(defaultResourceAllocation(machines, fallback, { runs: currentRuns }));
    } else {
      setAllocation((prev) => clampResourceAllocation(prev, machines, fallback, currentRuns));
    }
  }, [compute.data]);

  const onAllocationChange = (next: Api.ResourceAllocation) => {
    allocTouched.current = true;
    setAllocation(next);
  };

  const run = (fn: () => Promise<void>) => {
    setBusy(true);
    setErr("");
    void fn()
      .catch((e) => setErr(Api.errMsg(e)))
      .finally(() => setBusy(false));
  };
  const save = async (next: Api.OnboardingState) => {
    await client.call("settings.update", { patch: { onboarding: next } });
    onOnboardingChange(next);
  };
  const launch = async (name: string, yaml: string, repoUrl?: string) => {
    const cmp = await client.call("campaigns.create", {
      name,
      yaml,
      ...(repoUrl ? { repoUrl } : {}),
    });
    const resources =
      allocation.cpuCores !== undefined || allocation.memoryMb !== undefined
        ? allocation
        : defaultResourceAllocation(
            compute.data?.machines ?? [],
            compute.data?.localHost?.host?.devices,
            { runs: compute.data?.runs ?? [] },
          );
    const r = await client.call("runs.start", {
      campaignId: cmp.campaignId,
      live: true,
      ...(Object.keys(resources).length > 0 ? { resources } : {}),
    });
    await save({ step: 3, completed: true, skippedProvider: skippedP, skippedCampaign: false });
    onComplete(`#/runs/${encodeURIComponent(r.runId)}`);
  };

  const provList = provs.data?.list ?? [];
  const onlineMachines = compute.data?.machines.filter((m) => m.status === "online").length ?? 0;
  const skippedP = onboarding.skippedProvider ?? false;
  const title =
    step === 1
      ? auth.hasOwner
        ? "Sign in to Thermite"
        : "Create owner account"
      : step === 2
        ? "Connect a model provider"
        : "Start your first campaign";

  const onAuth = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      const [u, p] = [creds.values.u.trim(), creds.values.p];
      if (auth.hasOwner) await Api.loginOwner(u, p);
      else await Api.bootstrapOwner(u, p);
      creds.set({ p: "" });
      await onAuthenticated();
    });
  };
  const onDev = () =>
    demo &&
    run(async () => {
      await Api.loginOwner(demo.username, demo.password);
      await onAuthenticated();
    });
  const toStep =
    (s: 2 | 3, sp = skippedP) =>
    () =>
      run(() => save({ step: s, completed: false, skippedProvider: sp, skippedCampaign: false }));
  const onProviderConnected = async () => {
    setBusy(true);
    setErr("");
    try {
      await save({ step: 3, completed: false, skippedProvider: false, skippedCampaign: false });
    } catch (e) {
      setErr(Api.errMsg(e));
      await provs.reload();
    } finally {
      setBusy(false);
    }
  };
  const onSample = () =>
    run(async () => {
      const s = await Api.getMatmulSample();
      await launch(s.name, s.yaml);
    });
  const onCustom = (e: FormEvent) => {
    e.preventDefault();
    run(() =>
      launch(custom.values.name.trim(), custom.values.yaml, custom.values.repo.trim() || undefined),
    );
  };
  const onSkipAll = () =>
    run(async () => {
      await save({ step: 3, completed: true, skippedProvider: skippedP, skippedCampaign: true });
      onComplete("#/home");
    });

  const isReturningLogin = step === 1 && auth.hasOwner;

  return (
    <M.Lone
      kind={step === 1 ? "form" : "detail"}
      art={step === 1 ? <Thermy size="large" follow /> : undefined}
      brand={step === 1 ? undefined : <Mark />}
      name="Thermite"
      sentence={title}
    >
      {!isReturningLogin && (
        <M.StepFlow
          compact
          label="Onboarding steps"
          data-testid="onboarding-step-flow"
          steps={[
            { id: "account", label: "Account", status: step > 1 ? "done" : "active" },
            {
              id: "provider",
              label: "Provider",
              status: step > 2 ? "done" : step === 2 ? "active" : "pending",
            },
            { id: "campaign", label: "Campaign", status: step === 3 ? "active" : "pending" },
          ]}
        />
      )}
      {step === 1 && (
        <M.Form onSubmit={onAuth}>
          <FieldInput
            f={creds.bind(
              "u",
              "Username",
              auth.hasOwner
                ? "Your Thermite owner account username."
                : "Username for the initial Thermite owner account (for example, owner).",
            )}
            req
            ac="username"
          />
          <FieldInput
            f={creds.bind(
              "p",
              "Password",
              auth.hasOwner ? "Owner password." : "At least 8 characters.",
            )}
            req
            secret
            min={auth.hasOwner ? 1 : 8}
            ac={auth.hasOwner ? "current-password" : "new-password"}
          />
          {err && <M.FormError>{err}</M.FormError>}
          <M.Acts>
            {demo && (
              <M.Act look="text" type="button" disabled={busy} onClick={onDev}>
                Use dev login
              </M.Act>
            )}
            <M.Act look="main" type="submit" disabled={busy}>
              {busy ? "Signing in..." : auth.hasOwner ? "Sign in" : "Create account"}
            </M.Act>
          </M.Acts>
        </M.Form>
      )}
      {step === 2 && (
        <div className="flex flex-col gap-4">
          {provList.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {provList.map((p) => (
                <M.Chip key={p.id} tone="good">
                  {p.name}
                </M.Chip>
              ))}
            </div>
          )}
          <ProviderPanel
            catalog={provs.data?.cat ?? null}
            loading={provs.loading}
            error={provs.error}
            onRetry={() => void provs.reload()}
            onConnected={onProviderConnected}
          />
          {err && <M.FormError>{err}</M.FormError>}
          <M.Acts>
            <M.Act type="button" disabled={busy} onClick={toStep(3, true)}>
              Skip for now
            </M.Act>
            <M.Act
              look={provList.length > 0 ? "main" : undefined}
              type="button"
              disabled={busy}
              onClick={toStep(3, provList.length === 0)}
            >
              Continue
            </M.Act>
          </M.Acts>
        </div>
      )}
      {step === 3 && (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-soft">
            Launch the built-in CPU matmul sample or bring your own campaign YAML.
          </p>
          {compute.data?.localHost?.available ? (
            <LocalRunnerCard localHost={compute.data.localHost} onRefresh={compute.reload} />
          ) : onlineMachines > 0 ? (
            <p className="text-xs text-quiet">
              {onlineMachines} compute {onlineMachines === 1 ? "machine" : "machines"} online.
            </p>
          ) : null}
          <ResourceAllocationPicker
            compact
            machines={compute.data?.machines ?? []}
            fallbackDevices={compute.data?.localHost?.host?.devices}
            runs={compute.data?.runs ?? []}
            value={allocation}
            onChange={onAllocationChange}
            disabled={busy}
          />
          {err && <M.FormError>{err}</M.FormError>}
          <M.Acts>
            <M.Act look="main" type="button" disabled={busy} onClick={onSample}>
              {busy ? "Launching..." : "Launch matmul-cpu sample"}
            </M.Act>
          </M.Acts>
          <M.Fold title="Use your own repo or YAML">
            <M.Form onSubmit={onCustom}>
              <FieldInput
                f={custom.bind(
                  "name",
                  "Campaign name",
                  "Short display name for this campaign in the sidebar and run history.",
                )}
                req
                ph="my-campaign"
              />
              <FieldInput
                f={custom.bind(
                  "repo",
                  "Repository URL (optional)",
                  "HTTPS or SSH Git repository URL to mirror and optimize; leave blank for a self-contained or research YAML.",
                )}
                ph="https://github.com/org/repo"
              />
              <FieldInput
                f={custom.bind(
                  "yaml",
                  "Campaign YAML",
                  "Full thermite.yaml specification defining mode, target device pool, commands, and scoring metric.",
                )}
                req
                rows={5}
                mono
              />
              <M.Acts>
                <M.Act look="main" type="submit" disabled={busy}>
                  Create & Start Run
                </M.Act>
              </M.Acts>
            </M.Form>
          </M.Fold>
          <M.Acts>
            <M.Act look="text" type="button" disabled={busy} onClick={toStep(2)}>
              Back
            </M.Act>
            <M.Act type="button" disabled={busy} onClick={onSkipAll}>
              Skip for now
            </M.Act>
          </M.Acts>
        </div>
      )}
    </M.Lone>
  );
}
