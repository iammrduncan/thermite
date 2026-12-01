import { ThermiteError } from "@thermite/core/errors";
import * as TS from "./tailscale.ts";
import * as WG from "./wireguard.ts";

export * from "./tailscale.ts";
export * from "./wireguard.ts";

type S = string;
type R<T> = Readonly<T>;
type Hooks = R<{ tailscale?: TS.TailscaleProbeOptions; wireguard?: WG.WireGuardPrivilegeOptions }>;
type D = { tailscale: TS.TailscaleProbeResult; wireguard: WG.WireGuardPrivilegeStatus };
export type OverlayDiagnostics = R<D>;
type Req = { controlUrl: S; machineId?: S; config?: Record<S, unknown>; signal?: AbortSignal };
export type RunnerTransportRequest = R<Req>;
type Lbl = "Tailscale" | "WireGuard";
export type ActiveOverlayTransport = R<{
  transportLabel: Lbl;
  natsUrlOverride?: S;
  close(): Promise<void>;
}>;

export async function diagnoseOverlayTransports(opts?: Hooks): Promise<OverlayDiagnostics> {
  const [tailscale, wireguard] = await Promise.all([
    TS.probeTailscale(opts?.tailscale),
    WG.checkWireGuardPrivilege(opts?.wireguard),
  ]);
  return { tailscale, wireguard };
}

export async function createRunnerTransport(
  opts: RunnerTransportRequest,
  hooks?: Hooks,
): Promise<ActiveOverlayTransport> {
  const cfg = opts.config ?? {};
  const str = (k: S) => (typeof cfg[k] === "string" && cfg[k].trim() ? cfg[k].trim() : undefined);
  const [mode, ov] = [
    str("mode") === "tailscale" ? "tailscale" : "wireguard",
    str("natsUrlOverride"),
  ];
  const close = async () => {};
  const mk = (transportLabel: Lbl): ActiveOverlayTransport => ({
    transportLabel,
    ...(ov ? { natsUrlOverride: ov } : {}),
    close,
  });
  if (mode === "tailscale") {
    let st = await TS.probeTailscale(hooks?.tailscale);
    const keyFile = typeof cfg.authKeyFile === "string" ? cfg.authKeyFile : undefined;
    if (!st.running && keyFile !== undefined) {
      await TS.bringUpTailscaleWithAuthKeyFile(keyFile, hooks?.tailscale);
      st = await TS.probeTailscale(hooks?.tailscale);
    }
    if (!st.running) throw new ThermiteError("CONFLICT", st.diagnostic ?? "Tailscale offline.");
    return mk("Tailscale");
  }
  const tunnelIp = str("controlTunnelIp");
  if (tunnelIp) WG.assertStrictHostCidr(tunnelIp, "controlTunnelIp");
  if (cfg.assumeInterfaceUp !== true) {
    const iface = str("interfaceName");
    const wgO = { ...hooks?.wireguard, ...(iface ? { interfaceName: iface } : {}) };
    const priv = await WG.checkWireGuardPrivilege(wgO);
    if (!priv.privileged)
      throw new ThermiteError("FORBIDDEN", `${priv.message}\n${priv.sudoCommands.join("\n")}`);
    if (!priv.wgInstalled || !priv.wgQuickInstalled)
      throw new ThermiteError("CONFLICT", priv.message);
  }
  return mk("WireGuard");
}

export const runnerTransportFactory = createRunnerTransport;
export default createRunnerTransport;
