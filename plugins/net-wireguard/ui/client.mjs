// Zero-bare-import browser ESM module served at /v1/plugins/net-wireguard/ui.js.
// Uses window.__THERMITE_PLUGIN_RUNTIME__ ({ React, magnesium, client, registerSlot }).

const BOX =
  "min-w-0 max-w-full overflow-x-auto rounded-md border bg-sidebar px-3 py-2 font-mono text-xs";
const BAR = "min-w-0 break-words rounded-md border bg-sidebar px-3 py-2 text-xs text-soft";
const ROW = "flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs";
const NOTE =
  "CLI-assisted overlays only — zero bundled wireguard-go/boringtun, zero silent sudo, strict /32 AllowedIPs. Non-root: Tailscale userspace or Phase A WebRTC P2P.";
const FIELDS = [
  ["peerPublicKey", "Runner public key", "44-char wg genkey | wg pubkey.", "Curve25519 key"],
  ["allowedIpCidr", "Runner /32 CIDR", "Strict IPv4 /32 only.", "198.51.100.2/32"],
  [
    "label",
    "Label (optional)",
    "Optional friendly name written as a comment in the generated WireGuard peer stanza (for example, gpu-wg-01).",
    "gpu-wg-01",
  ],
  ["controlEndpoint", "Control endpoint", "host:port (optional).", "203.0.113.10:51820"],
];

async function api(method, path, body) {
  const headers = body
    ? { accept: "application/json", "content-type": "application/json" }
    : { accept: "application/json" };
  const opts = {
    method,
    credentials: "same-origin",
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
  const res = await fetch(path, opts);
  const txt = await res.text();
  let data = { message: txt };
  try {
    data = txt ? JSON.parse(txt) : {};
  } catch {}
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  return data;
}

function makeSetup(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;
  const initF = {
    peerPublicKey: "",
    allowedIpCidr: "198.51.100.2/32",
    label: "",
    controlEndpoint: "",
  };
  return function NetWireguardSetup({ navigate } = {}) {
    const [s, setS] = useState({
      ts: null,
      p2pTsUrl: "",
      wg: null,
      busy: "",
      err: "",
      copied: false,
    });
    const [f, setF] = useState(initF);
    const set = useCallback((p) => setS((c) => ({ ...c, ...p })), []);
    const run = useCallback(
      async (busy, fn) => {
        set({ busy, err: "" });
        try {
          set(await fn());
        } catch (e) {
          set({ err: e instanceof Error ? e.message : String(e) });
        } finally {
          set({ busy: "" });
        }
      },
      [set],
    );
    const probe = useCallback(
      () =>
        run("ts", async () => {
          const ts = await api("GET", "/v1/net/tailscale/probe");
          let p2pTsUrl = "";
          if (ts?.inContainer && !ts?.installed) {
            try {
              const p2p = await api("GET", "/v1/p2p/status");
              p2pTsUrl = p2p?.endpoints?.tailscaleUrl ?? "";
            } catch {
              // p2p-webrtc plugin may be disabled; host Tailscale URL is optional here.
            }
          }
          return { ts, p2pTsUrl };
        }),
      [run],
    );
    useEffect(() => void probe(), [probe]);
    const gen = () => {
      const b = { peerPublicKey: f.peerPublicKey.trim(), allowedIpCidr: f.allowedIpCidr.trim() };
      if (f.label.trim()) b.label = f.label.trim();
      if (f.controlEndpoint.trim()) b.controlEndpoint = f.controlEndpoint.trim();
      return run("wg", async () => ({ wg: await api("POST", "/v1/net/wireguard/peer-config", b) }));
    };
    const copy = (txt) => {
      if (!txt) return;
      void M.copyText(txt).then((ok) => {
        if (!ok) return;
        set({ copied: true });
        setTimeout(() => set({ copied: false }), 2_000);
      });
    };
    const { ts, p2pTsUrl, wg, busy, err, copied } = s;
    const isContainerHostOverlay = Boolean(ts?.inContainer && !ts?.installed);
    const tone = isContainerHostOverlay
      ? p2pTsUrl
        ? "good"
        : "none"
      : ts?.running
        ? "good"
        : ts?.installed
          ? "warn"
          : "none";
    const stTxt = !ts
      ? "Probing…"
      : isContainerHostOverlay
        ? "Control runs inside a container; Tailscale runs on the host."
        : `${ts.backendState}${ts.selfDnsName ? ` · ${ts.selfDnsName}` : ""}`;
    const rows = (ts?.peers ?? []).map((p, i) => {
      const path = !p.online ? "Offline" : p.direct === false ? "DERP" : "Direct";
      const c1 = h(M.Named, { key: "n", name: p.hostName || "(unnamed)", sub: p.dnsName ?? "" });
      const c2 = h(M.Mono, { key: "ip" }, (p.ips ?? []).join(", "));
      return {
        key: `${p.hostName || "p"}-${i}`,
        cells: [c1, c2, h("span", { key: "s", className: "text-xs text-soft" }, path)],
      };
    });
    const btn = (p, lbl) => h(M.Act, { type: "button", ...p }, lbl);
    const tsBtn = btn(
      { disabled: busy === "ts", onClick: () => void probe() },
      busy === "ts" ? "Probing…" : "Refresh",
    );
    const tsHdr = h(
      "div",
      { className: ROW },
      h(
        "span",
        { className: "flex min-w-0 items-center gap-2 break-words" },
        h(M.Dot, { tone, className: "size-1.5 shrink-0" }),
        stTxt,
      ),
      tsBtn,
    );
    const tsGrid = rows.length
      ? h(
          "div",
          { className: "min-w-0 max-w-full overflow-x-auto" },
          h(M.Grid, {
            label: "Tailscale peers",
            columns: "minmax(0,1fr) minmax(0,1fr) 90px",
            heads: ["Host", "IPs", "Path"],
            rows,
          }),
        )
      : h(M.Nothing, null, "No Tailscale peers.");
    const fields = FIELDS.map(([k, label, help, placeholder]) => {
      const inp = h(M.TextInput, {
        value: f[k],
        placeholder,
        onChange: (e) => setF({ ...f, [k]: e.target.value }),
      });
      return h(M.Field, { key: k, label, ...(help ? { help } : {}) }, inp);
    });
    const genBtn = btn(
      { look: "main", disabled: busy === "wg", onClick: () => void gen() },
      busy === "wg" ? "Generating…" : "Generate thermite0.conf",
    );
    const cpBtn = btn(
      { onClick: () => copy(wg?.config) },
      copied ? "Copied" : "Copy thermite0.conf",
    );
    const wgOut =
      wg &&
      h(
        "div",
        { className: "flex min-w-0 max-w-full flex-col gap-2" },
        h("pre", { className: BOX }, wg.config),
        h(M.Acts, null, cpBtn),
        h("pre", { className: BOX }, (wg.setupCommands ?? []).join("\n")),
        wg.privilege &&
          h("p", { className: "break-words text-xs text-soft" }, wg.privilege.message),
      );
    const diag = isContainerHostOverlay
      ? h(
          "div",
          { className: `${BAR} ${ROW}` },
          h(
            "span",
            { className: "min-w-0 break-words" },
            p2pTsUrl
              ? h(
                  rt.React.Fragment,
                  null,
                  "Configured host Tailscale URL: ",
                  h("code", { className: "break-all font-mono" }, p2pTsUrl),
                )
              : "No host Tailscale URL saved yet — set it in Setup › P2P Runners so runners can join directly over Tailscale.",
          ),
          navigate &&
            h(
              M.Act,
              {
                look: "text",
                type: "button",
                onClick: () => navigate("#/setup/p2p-runners"),
              },
              "P2P Runners →",
            ),
        )
      : ts?.diagnostic &&
        h(
          "p",
          { className: "min-w-0 break-words rounded-md border px-3 py-2 text-xs text-soft" },
          ts.diagnostic,
        );
    const g1 = h(
      M.Group,
      { title: "Tailscale Live Probe", about: "Read-only tailscale status --json." },
      tsHdr,
      diag,
      !isContainerHostOverlay && tsGrid,
    );
    const g2 = h(
      M.Group,
      {
        title: "WireGuard /32 Peer Generator",
        about: "Strict /32 AllowedIPs — zero private keys stored.",
      },
      ...fields,
      h(M.Acts, null, genBtn),
      wgOut,
    );
    return h(
      "div",
      { className: "flex min-w-0 flex-col gap-6" },
      err && h(M.Wrong, { said: err }),
      h("p", { className: BAR }, NOTE),
      g1,
      g2,
    );
  };
}

export function registerNetWireguardUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};
  const [Setup, h, M] = [makeSetup(rt), rt.React.createElement, rt.magnesium.parts];
  const u1 = rt.registerSlot({
    id: "net-wireguard",
    slot: "setup.section",
    label: "WireGuard & Tailscale",
    pluginName: "net-wireguard",
    order: 60,
    render: (c) => h(Setup, c),
  });
  const add = ({ navigate, onClose }) => {
    const go = () => {
      onClose?.();
      navigate?.("#/setup/net-wireguard");
    };
    const b = h(M.Act, { look: "text", type: "button", onClick: go }, "WireGuard & Tailscale →");
    return h(
      "div",
      { className: `${BAR} ${ROW}` },
      h("span", null, "WireGuard (/32) & Tailscale via CLI."),
      b,
    );
  };
  const u2 = rt.registerSlot({
    id: "net-wireguard-add-machine",
    slot: "compute.add_machine",
    pluginName: "net-wireguard",
    order: 50,
    render: add,
  });
  return () => {
    u1();
    u2();
  };
}
if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__)
  registerNetWireguardUi(window.__THERMITE_PLUGIN_RUNTIME__);
