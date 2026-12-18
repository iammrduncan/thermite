// Zero-bare-import browser ESM module served at /v1/plugins/p2p-webrtc/ui.js.
// Reads React, Magnesium parts, client, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const SIG = "wss://signal.usethermite.com";
const ZERO_RELAY_COPY =
  "Cloudflare Worker stateless signal server (not a data/TURN relay) · <= 4 KiB ICE/SDP handshakes only · 60s RAM TTL · Zero TURN hosted on Thermite servers.";
const BOX =
  "block min-w-0 max-w-full overflow-x-auto wrap-anywhere rounded-md border bg-sidebar px-3 py-2 font-mono text-xs leading-relaxed";
const ADDR_ROWS = [
  ["lanUrl", "Local network (LAN IP)", "Control HTTP URL on LAN.", "http://203.0.113.10:8800"],
  [
    "publicUrl",
    "Public / Reverse Proxy URL",
    "Optional HTTPS URL for Direct WSS.",
    "https://control.example",
  ],
  [
    "tailscaleUrl",
    "Tailscale address",
    "Optional tailnet MagicDNS or IP URL.",
    "http://control-wg.example:8800",
  ],
  ["wireguardUrl", "WireGuard address", "Optional /32 tunnel URL.", "http://198.51.100.1:8800"],
];

const isLoopbackUrl = (raw) => {
  if (!raw) return false;
  try {
    const h = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      h === "127.0.0.1" ||
      h.startsWith("127.") ||
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h === "::1"
    );
  } catch {
    return false;
  }
};
const buildJoinCmd = (inst, joinUrl, tarEnv, args) => {
  if (inst === "cli") return `thermite join ${args}`;
  if (inst === "macos") return `curl -fsSL ${joinUrl} | ${tarEnv}sh -s -- ${args}`;
  return `curl -fsSL ${joinUrl} | sudo ${tarEnv}sh -s -- ${args}`;
};
const INSTALL_OPTS = [
  { value: "linux", label: "Linux (sudo)" },
  { value: "macos", label: "macOS" },
  { value: "cli", label: "CLI installed" },
];
const errMsg = (e) => (e instanceof Error ? e.message : String(e));
const maskTok = (cmd, tok, on) =>
  on && tok ? cmd.replace(tok, `${tok.slice(0, 12)}••••••••`) : cmd;
const fmtCountdown = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
const summary = (ep, sig) =>
  [
    ep?.lanUrl && `LAN (${ep.lanUrl})`,
    ep?.publicUrl && `Public (${ep.publicUrl})`,
    ep?.tailscaleUrl && `Tailscale (${ep.tailscaleUrl})`,
    ep?.wireguardUrl && `WireGuard (${ep.wireguardUrl})`,
    ep?.includeLocalhost && "Localhost",
    `WebRTC P2P (${sig === SIG ? "signal.usethermite.com" : sig})`,
  ]
    .filter(Boolean)
    .join(" · ");

async function apiJson(method, path, body) {
  const init = {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = await fetch(path, init);
  const text = await res.text();
  let data = {};
  try {
    if (text) data = JSON.parse(text);
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const m = data?.error?.message || data?.message || `HTTP ${res.status}`;
    throw new Error(m);
  }
  return data;
}

function makeSetup(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;
  return function P2pSetupSection() {
    const [st, setSt] = useState(null);
    const [peers, setPeers] = useState([]);
    const [ep, setEp] = useState({});
    const [sigMode, setSigMode] = useState("default");
    const [sigUrl, setSigUrl] = useState(SIG);
    const [turnOn, setTurnOn] = useState(false);
    const [turnUrl, setTurnUrl] = useState("");
    const [udpPortRange, setUdpPortRange] = useState("");
    const [err, setErr] = useState("");
    const [note, setNote] = useState("");
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
      try {
        const [s, p] = await Promise.all([
          apiJson("GET", "/v1/p2p/status"),
          apiJson("GET", "/v1/p2p/peers"),
        ]);
        setSt(s);
        setPeers(p.peers ?? []);
        setEp(s.endpoints ?? {});
        setSigUrl(s.signalingUrl || SIG);
        setSigMode(s.signalingUrl && s.signalingUrl !== SIG ? "self" : "default");
        setTurnOn(Boolean(s.turnUrl));
        setTurnUrl(s.turnUrl ?? "");
        setUdpPortRange(s.udpPortRange ?? "");
      } catch (e) {
        setErr(errMsg(e));
      }
    }, []);
    useEffect(() => {
      void load();
    }, [load]);

    const detect = async () => {
      setErr("");
      try {
        const s = await apiJson("GET", "/v1/p2p/status");
        setSt(s);
        const d = s.detectedEndpoints ?? { lanUrls: [] };
        const bridges = d.containerBridgeUrls ?? [];
        setEp((c) => ({
          ...c,
          lanUrl: c.lanUrl || d.lanUrls?.[0] || "",
          publicUrl: c.publicUrl || d.publicUrl || "",
          tailscaleUrl: c.tailscaleUrl || d.tailscaleUrl || "",
          wireguardUrl: c.wireguardUrl || d.wireguardUrl || "",
        }));
        if (s.inContainer && bridges.length > 0 && (d.lanUrls ?? []).length === 0) {
          setNote(
            `Control is running in a container (${bridges[0]} is internal) — enter your host LAN, Tailscale, or Public HTTPS URL.`,
          );
        } else {
          setNote(`Detected ${(d.lanUrls ?? []).length} LAN interface(s).`);
        }
      } catch (e) {
        setErr(errMsg(e));
      }
    };

    const save = async (kind) => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        // H7: send explicit null for cleared fields so previously saved addresses are removed.
        const endpoints = {
          lanUrl: ep.lanUrl?.trim() || null,
          publicUrl: ep.publicUrl?.trim() || null,
          tailscaleUrl: ep.tailscaleUrl?.trim() || null,
          wireguardUrl: ep.wireguardUrl?.trim() || null,
          includeLocalhost: Boolean(ep.includeLocalhost),
        };
        const patch =
          kind === "addr"
            ? { endpoints }
            : {
                signalingUrl: sigMode === "default" ? SIG : sigUrl.trim(),
                turnUrl: turnOn ? turnUrl.trim() || null : null,
                udpPortRange: udpPortRange.trim() || null,
              };
        await apiJson("PATCH", "/v1/p2p/network", patch);
        await load();
        setNote(kind === "addr" ? "Control addresses saved." : "Signaling & NAT settings saved.");
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const revoke = (peerId) => {
      void apiJson("DELETE", `/v1/p2p/peers/${encodeURIComponent(peerId)}`).then(
        () => load(),
        (e) => setErr(errMsg(e)),
      );
    };

    return h(
      "div",
      { className: "flex min-w-0 flex-col gap-6" },
      err && h(M.Wrong, { said: err }),
      note && h("p", { role: "status", className: "text-sm font-semibold text-good" }, note),
      h(
        "p",
        { className: "rounded-md border bg-sidebar px-3 py-2 text-xs text-soft" },
        h("strong", null, "Zero-Data-Relay Guarantee: "),
        ZERO_RELAY_COPY,
      ),
      h(
        M.Group,
        {
          title: "Control Addresses & Hostnames",
          about: "Auto-filled into every Easy pairing token.",
        },
        h(
          M.Acts,
          null,
          h(M.Act, { type: "button", onClick: () => void detect() }, "Detect local interfaces"),
        ),
        st?.inContainer &&
          (st?.detectedEndpoints?.containerBridgeUrls?.length ?? 0) > 0 &&
          !ep.lanUrl &&
          !ep.publicUrl &&
          !ep.tailscaleUrl &&
          h(
            "p",
            { className: "rounded-md border bg-sidebar px-3 py-2 text-xs text-soft" },
            `Control is running in a container (${st.detectedEndpoints.containerBridgeUrls[0]} is internal) — enter your host LAN, Tailscale, or Public HTTPS URL below.`,
          ),
        ...ADDR_ROWS.map(([k, l, help, ph]) =>
          h(
            M.Field,
            { key: k, label: l, help },
            h(M.TextInput, {
              value: ep[k] ?? "",
              placeholder: ph,
              onChange: (e) => setEp({ ...ep, [k]: e.target.value }),
            }),
          ),
        ),
        h(
          "label",
          { className: "inline-flex items-center gap-2 text-sm" },
          h("input", {
            type: "checkbox",
            checked: Boolean(ep.includeLocalhost),
            onChange: (e) => setEp({ ...ep, includeLocalhost: e.target.checked }),
          }),
          `Include localhost (${st?.detectedEndpoints?.localhostUrl ?? "http://127.0.0.1:8800"})`,
        ),
        h(
          M.Acts,
          null,
          h(
            M.Act,
            { look: "main", type: "button", disabled: busy, onClick: () => void save("addr") },
            "Save addresses",
          ),
        ),
      ),
      h(
        M.Group,
        { title: "Signaling Endpoint", about: ZERO_RELAY_COPY },
        h(M.Segmented, {
          label: "Signaling mode",
          chosen: sigMode,
          onChoose: (v) => {
            setSigMode(v);
            if (v === "default") setSigUrl(SIG);
          },
          options: [
            { value: "default", label: "Default stateless" },
            { value: "self", label: "Self-hosted override" },
          ],
        }),
        sigMode === "default"
          ? h("code", { className: BOX }, SIG)
          : h(
              M.Field,
              {
                label: "Self-hosted signaling URL",
                help: "Point Control and runners at your own stateless signal server (handshake only, not a data relay).",
              },
              h(M.TextInput, {
                value: sigUrl,
                placeholder: "wss://signal.your-domain.example",
                onChange: (e) => setSigUrl(e.target.value),
              }),
            ),
        h(
          "label",
          { className: "inline-flex items-center gap-2 text-sm" },
          h("input", {
            type: "checkbox",
            checked: turnOn,
            onChange: (e) => setTurnOn(e.target.checked),
          }),
          "Self-hosted TURN URL (optional, strictly user-owned — disabled by default)",
        ),
        turnOn &&
          h(
            M.Field,
            {
              label: "Your self-hosted TURN server URL",
              help: "Thermite never hosts TURN; DTLS + Noise stays end-to-end encrypted.",
            },
            h(M.TextInput, {
              value: turnUrl,
              placeholder: "turns:turn.your-domain.example:5349",
              onChange: (e) => setTurnUrl(e.target.value),
            }),
          ),
        h(
          M.Field,
          {
            label: "UDP port / range (optional)",
            help: "Single port (e.g. 49160, enables single-port ICE UDP mux — default in deploy/compose.yaml) or range MIN-MAX (<= 256 ports).",
          },
          h(M.TextInput, {
            value: udpPortRange,
            placeholder: "49160 or 49160-49191",
            onChange: (e) => setUdpPortRange(e.target.value),
          }),
        ),
        h(
          M.Acts,
          null,
          h(
            M.Act,
            { look: "main", type: "button", disabled: busy, onClick: () => void save("sig") },
            "Save settings",
          ),
        ),
      ),
      h(
        M.Group,
        {
          title: `Paired runners (${peers.length})`,
          about:
            "One-time pairing tokens are never stored. Only verified Ed25519 fingerprints persist.",
        },
        !peers.length
          ? h(M.Nothing, null, "No paired runners yet.")
          : h(
              "div",
              { className: "min-w-0 overflow-x-auto" },
              h(M.Grid, {
                label: "Paired runners",
                columns: "minmax(0,1fr) minmax(0,1fr) 120px 88px",
                heads: ["Runner", "Ed25519 fingerprint", "Last transport", "Action"],
                rows: peers.map((p) => ({
                  key: p.peerId,
                  cells: [
                    h(M.Named, {
                      key: "n",
                      name: p.label,
                      sub: p.lastSeenAt ? `Seen ${p.lastSeenAt}` : "Paired",
                    }),
                    h(M.Mono, { key: "f" }, p.fingerprint),
                    h(
                      "span",
                      { key: "t", className: "text-xs text-soft" },
                      p.lastTransport ?? "WebRTC P2P",
                    ),
                    h(
                      M.Act,
                      { key: "a", look: "red", type: "button", onClick: () => revoke(p.peerId) },
                      "Revoke",
                    ),
                  ],
                })),
              }),
            ),
      ),
    );
  };
}

function makeAddMachine(rt) {
  const { createElement: h, useState, useEffect, useCallback, useRef } = rt.React;
  const M = rt.magnesium.parts;
  return function P2pAddMachineSlot({ client, navigate, onClose, onRefresh }) {
    const [mode, setMode] = useState("easy");
    const [inst, setInst] = useState("linux");
    const [adv, setAdv] = useState("direct");
    const [directChoice, setDirectChoice] = useState("");
    const [tsMode, setTsMode] = useState("direct");
    const [st, setSt] = useState(null);
    const [pair, setPair] = useState(null);
    const [directTok, setDirectTok] = useState(null);
    const [secsLeft, setSecsLeft] = useState(null);
    const [masked, setMasked] = useState(true);
    const [copied, setCopied] = useState(false);
    const [err, setErr] = useState("");
    const [joined, setJoined] = useState("");
    const knownIdsRef = useRef(null);

    const mintPair = useCallback(async () => {
      setErr("");
      try {
        const [s, tk] = await Promise.all([
          apiJson("GET", "/v1/p2p/status"),
          apiJson("POST", "/v1/p2p/pair-tokens", { label: `runner-${Date.now().toString(36)}` }),
        ]);
        setSt(s);
        setPair(tk);
        const expMs = Date.parse(tk.expiresAt);
        setSecsLeft(
          Number.isFinite(expMs) ? Math.max(0, Math.floor((expMs - Date.now()) / 1000)) : 900,
        );
      } catch (e) {
        setErr(errMsg(e));
      }
    }, []);

    // M7: mint a real one-time direct join token instead of printing literal "<join-token>".
    const mintDirect = useCallback(async () => {
      setErr("");
      try {
        const res = await client.call("machines.token_create", {
          label: `runner-${Date.now().toString(36)}`,
          ttlSeconds: 900,
        });
        setDirectTok(res);
      } catch (e) {
        setErr(errMsg(e));
      }
    }, [client]);

    useEffect(() => {
      void mintPair();
      void client.call("machines.list", {}).then(
        (r) => {
          knownIdsRef.current = new Set((r.machines ?? []).map((m) => m.machineId));
        },
        () => {},
      );
    }, [mintPair, client]);

    const hasTailscaleUrl = Boolean(st?.endpoints?.tailscaleUrl);
    const usesDirectTok =
      mode === "advanced" &&
      (adv === "direct" || (adv === "tailscale" && hasTailscaleUrl && tsMode === "direct"));

    useEffect(() => {
      if (usesDirectTok && !directTok) void mintDirect();
    }, [usesDirectTok, directTok, mintDirect]);

    // M7: live 1s expiry countdown for the minted pair token.
    useEffect(() => {
      if (!pair?.expiresAt) return;
      const expMs = Date.parse(pair.expiresAt);
      if (!Number.isFinite(expMs)) return;
      const tick = () => setSecsLeft(Math.max(0, Math.floor((expMs - Date.now()) / 1000)));
      tick();
      const t = setInterval(tick, 1_000);
      return () => clearInterval(t);
    }, [pair?.expiresAt]);

    // M7: track known machineIds and STOP polling as soon as a new machine joins.
    useEffect(() => {
      if (joined) return;
      const t = setInterval(() => {
        if (!knownIdsRef.current) return;
        void client.call("machines.list", {}).then(
          (r) => {
            const added = (r.machines ?? []).find((m) => !knownIdsRef.current.has(m.machineId));
            if (!added) return;
            knownIdsRef.current.add(added.machineId);
            setJoined(`${added.name}${added.transport ? ` via ${added.transport}` : ""}`);
            onRefresh?.();
          },
          () => {},
        );
      }, 3_000);
      return () => clearInterval(t);
    }, [client, joined, onRefresh]);

    const browserOrigin =
      typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8800";
    const directOptions = [];
    const seenDirect = new Set();
    const addDirectOpt = (value, label, url) => {
      const clean = url?.trim();
      if (!clean || seenDirect.has(clean)) return;
      seenDirect.add(clean);
      directOptions.push({ value, label, url: clean });
    };
    addDirectOpt("tailscale", "Tailscale", st?.endpoints?.tailscaleUrl);
    addDirectOpt("public", "Public", st?.endpoints?.publicUrl);
    addDirectOpt("lan", "LAN", st?.endpoints?.lanUrl);
    addDirectOpt("wireguard", "WireGuard", st?.endpoints?.wireguardUrl);
    if (!directOptions.length || !isLoopbackUrl(browserOrigin)) {
      addDirectOpt("origin", "Browser URL", browserOrigin);
    }
    const activeDirectOpt = directOptions.find((o) => o.value === directChoice) ??
      directOptions[0] ?? { value: "origin", label: "Browser URL", url: browserOrigin };
    const directBase = activeDirectOpt.url;

    const pairJoinUrl = pair?.joinScriptUrl || "https://usethermite.com/join.sh";
    const pairTarEnv = pair?.appTarballUrl ? `THERMITE_APP_TARBALL_URL=${pair.appTarballUrl} ` : "";
    const easyCmd = pair
      ? buildJoinCmd(inst, pairJoinUrl, pairTarEnv, `--pair ${pair.pairToken}`)
      : "";

    const advDirectUrl =
      adv === "tailscale" && hasTailscaleUrl && tsMode === "direct"
        ? st.endpoints.tailscaleUrl
        : directBase;
    const advUsesDirect =
      adv === "direct" || (adv === "tailscale" && hasTailscaleUrl && tsMode === "direct");
    const advTok = advUsesDirect ? (directTok?.token ?? "") : (pair?.pairToken ?? "");
    const advJoinUrl =
      (advUsesDirect ? directTok?.joinScriptUrl : pair?.joinScriptUrl) ||
      "https://usethermite.com/join.sh";
    const advTarball = advUsesDirect ? directTok?.appTarballUrl : pair?.appTarballUrl;
    const advTarEnv = advTarball ? `THERMITE_APP_TARBALL_URL=${advTarball} ` : "";
    const advCmd = advUsesDirect
      ? directTok
        ? buildJoinCmd(inst, advJoinUrl, advTarEnv, `${advDirectUrl} --token ${directTok.token}`)
        : ""
      : pair
        ? buildJoinCmd(inst, advJoinUrl, advTarEnv, `--via ${adv} --pair ${pair.pairToken}`)
        : "";
    const copy = (txt) => {
      if (!txt) return;
      void M.copyText(txt).then((ok) => {
        if (!ok) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      });
    };
    const goSetup = () => {
      onClose?.();
      navigate?.("#/setup/p2p-runners");
    };

    return h(
      "div",
      { className: "flex min-w-0 flex-col gap-4" },
      h(M.Segmented, {
        label: "Connection mode",
        chosen: mode,
        onChoose: setMode,
        options: [
          { value: "easy", label: "Easy · Auto / P2P" },
          { value: "advanced", label: "Advanced · Direct / VPN" },
        ],
      }),
      err && h(M.Wrong, { said: err }),
      mode === "easy"
        ? h(
            rt.React.Fragment,
            null,
            h(
              "p",
              { className: "text-xs text-soft" },
              "Tries configured Control addresses first, then direct P2P WebRTC — zero user data touches Thermite's servers.",
            ),
            h(
              "div",
              {
                className:
                  "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-sidebar px-3 py-2 text-xs",
              },
              h(
                "span",
                { className: "min-w-0 break-words text-soft" },
                h("strong", null, "Auto-filled from Setup: "),
                summary(st?.endpoints, st?.signalingUrl ?? SIG),
              ),
              h(M.Act, { look: "text", type: "button", onClick: goSetup }, "Edit hostnames →"),
            ),
            h(
              "div",
              { className: "flex min-w-0 flex-wrap items-center justify-between gap-2" },
              h(M.Segmented, {
                label: "Target machine install mode",
                small: true,
                chosen: inst,
                onChoose: setInst,
                options: INSTALL_OPTS,
              }),
              secsLeft !== null &&
                h(
                  "span",
                  { className: "font-mono text-xs text-quiet tabular-nums" },
                  secsLeft > 0
                    ? `One-time · expires in ${fmtCountdown(secsLeft)} · never shown again`
                    : "Token expired — mint a new token",
                ),
            ),
            h(
              "code",
              { className: BOX },
              pair ? maskTok(easyCmd, pair.pairToken, masked) : "Minting one-time pairing command…",
            ),
            h(
              M.Acts,
              null,
              h(
                M.Act,
                { type: "button", onClick: () => setMasked((v) => !v) },
                masked ? "Show" : "Mask",
              ),
              h(M.Act, { type: "button", onClick: () => void mintPair() }, "New token"),
              h(
                M.Act,
                { look: "main", type: "button", disabled: !pair, onClick: () => copy(easyCmd) },
                copied ? "Copied" : "Copy command",
              ),
            ),
            h(
              "p",
              { role: "status", className: "flex items-center gap-2 text-xs text-soft" },
              h(M.Dot, { tone: joined ? "good" : "working", className: "size-1.5" }),
              joined ? `Connected: ${joined}` : "Waiting for machine to connect…",
            ),
          )
        : h(
            rt.React.Fragment,
            null,
            h(
              "div",
              { className: "flex min-w-0 flex-wrap items-center justify-between gap-2" },
              h(M.Segmented, {
                label: "Advanced transport",
                small: true,
                chosen: adv,
                onChoose: setAdv,
                options: [
                  { value: "direct", label: "Direct Network" },
                  { value: "tailscale", label: "Tailscale" },
                  { value: "wireguard", label: "WireGuard" },
                ],
              }),
              h(M.Segmented, {
                label: "Target machine install mode",
                small: true,
                chosen: inst,
                onChoose: setInst,
                options: INSTALL_OPTS,
              }),
            ),
            adv === "direct" &&
              directOptions.length > 1 &&
              h(M.Segmented, {
                label: "Control URL",
                small: true,
                chosen: activeDirectOpt.value,
                onChoose: setDirectChoice,
                options: directOptions.map((o) => ({ value: o.value, label: o.label })),
              }),
            adv === "direct" &&
              isLoopbackUrl(directBase) &&
              h(
                "p",
                {
                  className:
                    "flex items-center gap-2 rounded-md border border-needs-edge bg-needs-card px-3 py-2 text-xs text-soft",
                },
                h(M.Dot, { tone: "warn", className: "size-1.5 shrink-0" }),
                "This URL points to localhost and only works on the Control host. Save a LAN, Tailscale, or Public HTTPS URL in Setup › P2P Runners.",
              ),
            adv === "tailscale" &&
              (hasTailscaleUrl
                ? h(M.Segmented, {
                    label: "Tailscale join mode",
                    small: true,
                    chosen: tsMode,
                    onChoose: setTsMode,
                    options: [
                      { value: "direct", label: "Direct HTTPS/WSS" },
                      { value: "pair", label: "Pair token" },
                    ],
                  })
                : h(
                    "p",
                    { className: "rounded-md border bg-sidebar px-3 py-2 text-xs text-soft" },
                    "Save your Control Tailscale URL in Setup › P2P Runners to enable 1-step direct HTTPS/WSS join over Tailscale.",
                  )),
            h(
              "code",
              { className: BOX },
              advCmd ? maskTok(advCmd, advTok, masked) : "Minting one-time join command…",
            ),
            h(
              M.Acts,
              null,
              h(M.Act, { look: "text", type: "button", onClick: goSetup }, "Edit hostnames →"),
              h(
                M.Act,
                { type: "button", onClick: () => setMasked((v) => !v) },
                masked ? "Show" : "Mask",
              ),
              h(
                M.Act,
                {
                  type: "button",
                  onClick: () => void (advUsesDirect ? mintDirect() : mintPair()),
                },
                "New token",
              ),
              h(
                M.Act,
                { look: "main", type: "button", disabled: !advCmd, onClick: () => copy(advCmd) },
                copied ? "Copied" : "Copy command",
              ),
            ),
          ),
    );
  };
}

export function registerP2pWebrtcUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};
  const Setup = makeSetup(rt);
  const Add = makeAddMachine(rt);
  const u1 = rt.registerSlot({
    id: "p2p-runners",
    slot: "setup.section",
    label: "P2P Runners",
    pluginName: "p2p-webrtc",
    order: 50,
    render: (c) => rt.React.createElement(Setup, c),
  });
  const u2 = rt.registerSlot({
    id: "p2p-webrtc-add-machine",
    slot: "compute.add_machine",
    pluginName: "p2p-webrtc",
    order: 10,
    render: (c) => rt.React.createElement(Add, c),
  });
  return () => {
    u1();
    u2();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerP2pWebrtcUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
