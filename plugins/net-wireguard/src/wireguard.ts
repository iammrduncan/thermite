import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  badInput,
  clampTimeoutMs,
  defaultExecFile,
  type ExecFileImpl,
  isEnoent,
} from "./tailscale.ts";

type S = string;
type B = boolean;
type R<T> = Readonly<T>;
const [WG_KEY_RE, IFACE_RE] = [/^[A-Za-z0-9+/]{43}=$/, /^[A-Za-z0-9][A-Za-z0-9_-]{0,14}$/];
const [OCTET_RE, PORT_RE] = [/^(?:0|[1-9]\d{0,2})$/, /^[1-9]\d{0,4}$/];
const HOST_LBL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
export const RUNNER_PRIVATE_KEY_PLACEHOLDER = "<RUNNER_PRIVATE_KEY_FROM_wg_genkey>";
export const WIREGUARD_ALTERNATIVES = ["tailscale userspace", "Phase A WebRTC P2P"] as const;

export type WireGuardKeypair = R<{ publicKey: S; privateKey: S }>;
type W1 = { peerPublicKey: S; allowedIpCidr: S; controlPublicKey: S; controlTunnelIp: S };
type W2 = { controlEndpoint?: S; interfaceName?: S; label?: S; endpointHint?: S };
export type WireGuardPeerConfigParams = R<W1 & W2 & { persistentKeepalive?: number }>;
type WR = { interfaceName: S; config: S; controlPeerSnippet: S; setupCommands: readonly S[] };
export type WireGuardPeerConfigResult = R<WR>;
type PO1 = { interfaceName?: S; geteuidImpl?: () => number; execFileImpl?: ExecFileImpl };
type PO2 = { readFileImpl?: (p: S) => Promise<S>; platform?: NodeJS.Platform; timeoutMs?: number };
export type WireGuardPrivilegeOptions = R<PO1 & PO2>;
type PS1 = { privileged: B; isRoot: B; hasCapNetAdmin: B; wgInstalled: B; wgQuickInstalled: B };
type PS2 = { message: S; sudoCommands: readonly S[]; alternatives: typeof WIREGUARD_ALTERNATIVES };
export type WireGuardPrivilegeStatus = R<PS1 & PS2>;

export function generateWireGuardKeypair(): WireGuardKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const x = (publicKey.export({ format: "jwk" }) as { x?: S }).x ?? "";
  const d = (privateKey.export({ format: "jwk" }) as { d?: S }).d ?? "";
  const [pub, priv] = [Buffer.from(x, "base64url"), Buffer.from(d, "base64url")];
  if (pub.byteLength !== 32 || priv.byteLength !== 32) badInput("Curve25519 keygen failed.");
  return { publicKey: pub.toString("base64"), privateKey: priv.toString("base64") };
}

export function isValidWireGuardKey(key: S): B {
  if (typeof key !== "string" || key.length !== 44 || !WG_KEY_RE.test(key)) return false;
  const buf = Buffer.from(key, "base64");
  return buf.byteLength === 32 && buf.toString("base64") === key && buf.some((b) => b !== 0);
}

export function assertNoIniInjection(value: S, field: S): S {
  if (typeof value !== "string" || /[\r\n[\]=]/.test(value)) badInput(`Bad "${field}" (CRLF/INI).`);
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) badInput(`Control char in "${field}".`);
  }
  return value;
}

export function assertSafeInterfaceName(name: S): S {
  assertNoIniInjection(name, "interfaceName");
  if (!IFACE_RE.test(name)) badInput(`Invalid interfaceName "${name}".`);
  return name;
}

export function assertSafeEndpoint(ep: S, field: S): S {
  assertNoIniInjection(ep, field);
  if (ep !== ep.trim()) badInput(`Whitespace in ${field}.`);
  const parts = ep.split(":");
  const [host = "", portStr = ""] = parts;
  const port = PORT_RE.test(portStr) ? Number(portStr) : 0;
  if (parts.length !== 2 || !Number.isInteger(port) || port < 1 || port > 65535)
    badInput(`Invalid ${field}.`);
  if (
    !host ||
    host.length > 253 ||
    host.includes("..") ||
    host.startsWith("-") ||
    host.startsWith(".") ||
    host.endsWith(".")
  ) {
    badInput(`Invalid host in ${field}.`);
  }
  const labels = host.split(".");
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    const octs = labels.map(Number);
    if (
      labels.some((o, i) => !OCTET_RE.test(o) || (octs[i] ?? 256) > 255) ||
      (octs[0] ?? 0) === 0 ||
      (octs[0] ?? 255) >= 224
    ) {
      badInput(`Invalid IPv4 host in ${field}.`);
    }
    return ep;
  }
  const last = labels.at(-1) ?? "";
  if (labels.some((l) => !HOST_LBL_RE.test(l)) || /^\d+$/.test(last))
    badInput(`Invalid host in ${field}.`);
  return ep;
}

export function assertStrictHostCidr(cidr: S, field = "allowedIpCidr"): S {
  assertNoIniInjection(cidr, field);
  if (cidr !== cidr.trim()) badInput(`Whitespace in ${field}.`);
  if (cidr.includes("::") || cidr.endsWith("/0")) badInput(`${field} forbids 0.0.0.0/0 and ::/0.`);
  const [ip = "", mask = "", extra] = cidr.split("/");
  if (extra !== undefined || mask !== "32") badInput(`${field} "${cidr}" requires /32 mask.`);
  const octs = ip.split(".");
  if (octs.length !== 4 || octs.some((o) => !OCTET_RE.test(o) || Number(o) > 255)) {
    badInput(`Invalid IPv4 in ${field}.`);
  }
  const first = Number(octs[0]);
  if (first === 0 || first === 127 || first >= 224) {
    badInput(`${field} forbids unspecified, loopback, multicast, and broadcast addresses.`);
  }
  return cidr;
}

export function buildWireGuardPeerConfig(p: WireGuardPeerConfigParams): WireGuardPeerConfigResult {
  if (!isValidWireGuardKey(p.peerPublicKey)) badInput("Invalid runner peerPublicKey.");
  if (!isValidWireGuardKey(p.controlPublicKey)) badInput("Invalid Control publicKey.");
  const allowedIp = assertStrictHostCidr(p.allowedIpCidr, "allowedIpCidr");
  const ctrlIp = assertStrictHostCidr(p.controlTunnelIp, "controlTunnelIp");
  if (allowedIp === ctrlIp) badInput("allowedIpCidr must not match controlTunnelIp.");
  const iface = assertSafeInterfaceName(p.interfaceName ?? "thermite0");
  const ctrlEp = p.controlEndpoint ? assertSafeEndpoint(p.controlEndpoint, "controlEndpoint") : "";
  const epHint = p.endpointHint ? assertSafeEndpoint(p.endpointHint, "endpointHint") : "";
  const label = p.label ? assertNoIniInjection(p.label, "label") : "";
  if (label && label !== label.trim()) badInput('Whitespace in "label".');
  const ka = p.persistentKeepalive ?? 25;
  if (typeof ka !== "number" || !Number.isInteger(ka) || ka < 0 || ka > 65535) {
    badInput("persistentKeepalive must be an integer in 0..65535.");
  }
  const hdr = `# Generated by Thermite (/32 tunnel to Control — never 0.0.0.0/0)\n${label ? `# Runner: ${label}\n` : ""}`;
  const ifc = `[Interface]\nPrivateKey = ${RUNNER_PRIVATE_KEY_PLACEHOLDER}\nAddress = ${allowedIp}\n\n`;
  const pr = `[Peer]\nPublicKey = ${p.controlPublicKey}\n${ctrlEp ? `Endpoint = ${ctrlEp}\n` : ""}AllowedIPs = ${ctrlIp}\nPersistentKeepalive = ${ka}\n`;
  const controlPeerSnippet = `[Peer]\n${label ? `# ${label}\n` : ""}PublicKey = ${p.peerPublicKey}\n${epHint ? `Endpoint = ${epHint}\n` : ""}AllowedIPs = ${allowedIp}\n`;
  const setupCommands = [
    `wg genkey | tee ${iface}.key | wg pubkey`,
    `chmod 600 ${iface}.key ${iface}.conf`,
    `sudo install -m 600 ${iface}.conf /etc/wireguard/${iface}.conf`,
    `sudo wg-quick up ${iface}`,
  ];
  return { interfaceName: iface, config: hdr + ifc + pr, controlPeerSnippet, setupCommands };
}

const hasBin = (exec: ExecFileImpl, bin: S, args: readonly S[], timeout: number) =>
  exec(bin, args, { timeout, shell: false, maxBuffer: 256 * 1024 }).then(
    () => true,
    (e) => !isEnoent(e),
  );

export async function checkWireGuardPrivilege(
  opts?: WireGuardPrivilegeOptions,
): Promise<WireGuardPrivilegeStatus> {
  const iface = assertSafeInterfaceName(opts?.interfaceName ?? "thermite0");
  const [plat, exec] = [opts?.platform ?? process.platform, opts?.execFileImpl ?? defaultExecFile];
  const ms = clampTimeoutMs(opts?.timeoutMs, 1_500);
  const isRoot = (opts?.geteuidImpl ?? (() => process.geteuid?.() ?? -1))() === 0;
  let hasCapNetAdmin = false;
  if (!isRoot && plat === "linux" && (opts?.readFileImpl || !opts?.geteuidImpl)) {
    try {
      const rd = opts?.readFileImpl ?? ((p: S) => readFile(p, "utf8"));
      const m = /^CapEff:\s*([0-9a-fA-F]+)/m.exec(await rd("/proc/self/status"));
      if (m?.[1]) hasCapNetAdmin = (BigInt(`0x${m[1]}`) & (1n << 12n)) !== 0n;
    } catch {}
  }
  const [wgInstalled, wgQuickInstalled] = await Promise.all([
    hasBin(exec, "wg", ["--version"], ms),
    hasBin(exec, "wg-quick", ["-h"], ms),
  ]);
  const privileged = isRoot || hasCapNetAdmin;
  const sudoCommands = [
    `sudo install -m 600 ${iface}.conf /etc/wireguard/${iface}.conf`,
    `sudo wg-quick up ${iface}`,
  ];
  const miss = [!wgInstalled && "wg", !wgQuickInstalled && "wg-quick"].filter(Boolean).join(", ");
  const message = !privileged
    ? `WireGuard needs root/CAP_NET_ADMIN for ${iface}. Never runs sudo or bundles wireguard-go/boringtun; run sudo manually or use tailscale userspace / Phase A WebRTC P2P.`
    : miss
      ? `Privileged, but missing WireGuard CLI (${miss}).`
      : `WireGuard CLI ready for ${iface}.`;
  const flags = { privileged, isRoot, hasCapNetAdmin, wgInstalled, wgQuickInstalled };
  return { ...flags, message, sudoCommands, alternatives: WIREGUARD_ALTERNATIVES };
}
