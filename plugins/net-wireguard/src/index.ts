import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import * as P from "@thermite/core/plugin";
import { z } from "zod";
import * as TS from "./tailscale.ts";
import * as WG from "./wireguard.ts";

export * from "./runner-adapter.ts";

type S = string;
type Alts = ["tailscale userspace", "Phase A WebRTC P2P"];
const [s, b, o, arr] = [z.string(), z.boolean(), z.object, z.array];
const [os, ob, ss, lim] = [s.optional(), b.optional(), arr(s), (n: number) => s.min(1).max(n)];
const TsPeer = o({ hostName: s, dnsName: os, ips: ss, online: b, direct: ob });
const ts1 = { installed: b, running: b, backendState: s, selfDnsName: os, selfIps: ss };
const ts2 = {
  peers: arr(TsPeer),
  userspaceRecommended: b,
  binary: os,
  diagnostic: os,
  inContainer: ob,
};
const TsOut = o({ ...ts1, ...ts2 });
const pv1 = { privileged: b, isRoot: b, hasCapNetAdmin: b, wgInstalled: b, wgQuickInstalled: b };
const alts = z.tuple([z.literal("tailscale userspace"), z.literal("Phase A WebRTC P2P")]);
const WgPriv = o({ ...pv1, message: s, sudoCommands: ss, alternatives: alts });
const wi1 = { peerPublicKey: lim(64), allowedIpCidr: lim(32), label: lim(128).optional() };
const wi2 = { machineId: lim(128).optional(), endpointHint: lim(256).optional() };
const wi3 = { interfaceName: lim(15).optional(), controlEndpoint: lim(256).optional() };
const WgIn = o({ ...wi1, ...wi2, ...wi3, controlTunnelIp: lim(32).optional() });
const wo1 = { peerId: s, label: s, machineId: os, peerPublicKey: s, allowedIpCidr: s };
const wo2 = { controlPublicKey: s, controlTunnelIp: s, controlEndpoint: os, interfaceName: s };
const wo3 = { config: s, controlPeerSnippet: s, setupCommands: ss, privilege: WgPriv };
const WgOut = o({ ...wo1, ...wo2, ...wo3, createdAt: s });

type O1 = { tailscale?: TS.TailscaleProbeOptions; wireguard?: WG.WireGuardPrivilegeOptions };
export type NetWireguardPluginOptions = Readonly<
  O1 & { controlEndpoint?: S; controlTunnelIp?: S; interfaceName?: S }
>;
const read = (p: S) => readFileSync(new URL(p, import.meta.url), "utf8");
export const NET_WIREGUARD_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(read("../plugin.json")),
);
const [INIT_SQL, UI_JS] = [read("../migrations/001_init.sql"), read("../ui/client.mjs")];
const Q_UPSERT = `INSERT INTO plugin_net_wireguard.peers (peer_id,machine_id,label,public_key,allowed_ip_cidr,endpoint_hint)
  VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (public_key) DO UPDATE SET
  machine_id=COALESCE(EXCLUDED.machine_id,plugin_net_wireguard.peers.machine_id), label=EXCLUDED.label,
  allowed_ip_cidr=EXCLUDED.allowed_ip_cidr, endpoint_hint=COALESCE(EXCLUDED.endpoint_hint,plugin_net_wireguard.peers.endpoint_hint)
  WHERE plugin_net_wireguard.peers.revoked_at IS NULL RETURNING peer_id,created_at`;
const qSql = <T extends Record<S, unknown>>(sql: P.PluginSql, q: S, p?: readonly unknown[]) => {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe().");
  return sql.unsafe<T>(q, p);
};
const isUniqueViolation = (e: unknown): boolean =>
  Boolean(e && typeof e === "object" && "code" in e && e.code === "23505");
const rawClean = (v: S, field: S): S => {
  if (v !== v.trim() || !v) TS.badInput(`Invalid whitespace in "${field}".`);
  return v;
};
const peerIdFor = (k: S) =>
  `wg_${createHash("sha256").update(k, "utf8").digest("hex").slice(0, 16)}`;
const UI_HDR = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};
const tsM = {
  name: "net.tailscale_probe",
  summary: "Inspect Tailscale status.",
  capability: "net-wireguard:read" as const,
};
const wgM = {
  name: "net.wireguard_peer_config",
  summary: "Register WireGuard /32 peer.",
  capability: "net-wireguard:manage" as const,
};
const tsD = {
  ...tsM,
  idempotent: true,
  mcp: { readOnly: true },
  http: { method: "GET" as const, path: "/v1/net/tailscale/probe" },
  input: o({}),
  output: TsOut,
};
const wgD = {
  ...wgM,
  idempotent: true,
  http: { method: "POST" as const, path: "/v1/net/wireguard/peer-config" },
  input: WgIn,
  output: WgOut,
};

export function createNetWireguardPlugin(opts?: NetWireguardPluginOptions) {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    for (const st of INIT_SQL.split(";")
      .map((x) => x.trim())
      .filter(Boolean))
      await qSql(t.sql, st);
    const saved = await t.secrets.get("control_wireguard_keypair_v1");
    const keys: WG.WireGuardKeypair = saved ? JSON.parse(saved) : WG.generateWireGuardKeypair();
    if (!saved) await t.secrets.set("control_wireguard_keypair_v1", JSON.stringify(keys));
    const defIface = opts?.interfaceName ?? (t.settings.interfaceName?.trim() || "thermite0");
    const defTun =
      opts?.controlTunnelIp ?? (t.settings.controlTunnelIp?.trim() || "198.51.100.1/32");
    const defEp = opts?.controlEndpoint ?? (t.settings.controlEndpoint?.trim() || undefined);
    t.route("GET", "/ui.js", () => ({ status: 200, headers: UI_HDR, body: UI_JS }), {
      auth: "public",
    });
    t.registerActions([
      definePluginAction(tsD, async () => {
        const r = await TS.probeTailscale(opts?.tailscale);
        const peers = r.peers.map((p) => ({ ...p, ips: [...p.ips] }));
        return { ...r, selfIps: [...r.selfIps], peers };
      }),
      definePluginAction(wgD, async (inp, ctx) => {
        if (ctx.auth.viaWebPairing)
          throw new ThermiteError("FORBIDDEN", "Blocked via web pairing.");
        const peerPublicKey = rawClean(inp.peerPublicKey, "peerPublicKey");
        const allowedIpCidr = rawClean(inp.allowedIpCidr, "allowedIpCidr");
        const label =
          inp.label !== undefined
            ? WG.assertNoIniInjection(rawClean(inp.label, "label"), "label")
            : "runner-peer";
        const mid =
          inp.machineId !== undefined
            ? WG.assertNoIniInjection(rawClean(inp.machineId, "machineId"), "machineId")
            : "";
        const hint =
          inp.endpointHint !== undefined ? rawClean(inp.endpointHint, "endpointHint") : undefined;
        const ctrlEp =
          inp.controlEndpoint !== undefined
            ? rawClean(inp.controlEndpoint, "controlEndpoint")
            : defEp;
        const controlTunnelIp =
          inp.controlTunnelIp !== undefined
            ? rawClean(inp.controlTunnelIp, "controlTunnelIp")
            : defTun;
        const interfaceName =
          inp.interfaceName !== undefined ? rawClean(inp.interfaceName, "interfaceName") : defIface;
        const base = {
          peerPublicKey,
          allowedIpCidr,
          controlPublicKey: keys.publicKey,
          controlTunnelIp,
        };
        const epOpt = {
          ...(ctrlEp ? { controlEndpoint: ctrlEp } : {}),
          ...(hint ? { endpointHint: hint } : {}),
        };
        const built = WG.buildWireGuardPeerConfig({ ...base, ...epOpt, interfaceName, label });
        const pid = peerIdFor(peerPublicKey);
        const prior = await qSql<{ revoked_at: unknown }>(
          t.sql,
          "SELECT revoked_at FROM plugin_net_wireguard.peers WHERE public_key=$1",
          [peerPublicKey],
        );
        if (prior[0]?.revoked_at) {
          throw new ThermiteError("FORBIDDEN", "WireGuard peer public key has been revoked.");
        }
        const args = [pid, mid || null, label, peerPublicKey, allowedIpCidr, hint ?? null];
        let rows: { peer_id: S; created_at: unknown }[];
        try {
          rows = await qSql<{ peer_id: S; created_at: unknown }>(t.sql, Q_UPSERT, args);
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new ThermiteError(
              "CONFLICT",
              `Allowed IP "${allowedIpCidr}" is already assigned to another active peer.`,
            );
          }
          throw err;
        }
        if (rows.length === 0) {
          throw new ThermiteError("FORBIDDEN", "WireGuard peer public key has been revoked.");
        }
        const priv = await WG.checkWireGuardPrivilege({
          ...opts?.wireguard,
          interfaceName: built.interfaceName,
        });
        const rawTs = rows[0]?.created_at;
        const createdAt = rawTs ? new Date(String(rawTs)).toISOString() : new Date().toISOString();
        const meta = {
          peerId: String(rows[0]?.peer_id ?? pid),
          label,
          ...(mid ? { machineId: mid } : {}),
        };
        const ep = {
          ...(ctrlEp ? { controlEndpoint: ctrlEp } : {}),
          interfaceName: built.interfaceName,
        };
        const { config, controlPeerSnippet, setupCommands } = built;
        const privilege = {
          ...priv,
          sudoCommands: [...priv.sudoCommands],
          alternatives: [...priv.alternatives] as Alts,
        };
        return {
          ...meta,
          ...base,
          ...ep,
          config,
          controlPeerSnippet,
          setupCommands: [...setupCommands],
          privilege,
          createdAt,
        };
      }),
    ]);
    t.provide({
      controlPublicKey: keys.publicKey,
      probeTailscale: () => TS.probeTailscale(opts?.tailscale),
      checkWireGuardPrivilege: () => WG.checkWireGuardPrivilege(opts?.wireguard),
    });
    return async () => {};
  };
  return { manifest: NET_WIREGUARD_MANIFEST, setup };
}
