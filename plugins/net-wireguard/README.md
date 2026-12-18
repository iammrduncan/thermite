# `net-wireguard`

CLI-assisted Tailscale inspection and least-privilege `/32` WireGuard peer configuration plugin with zero bundled VPN binaries (`@thermite/plugin-net-wireguard`).

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "net-wireguard"`, `version: "1.0.0"`, `minThermite: "1.0.0"`, Control entry `./src/index.ts`, Runner entry `./src/runner-adapter.ts`, UI page `./ui/client.mjs`, `uiEntry: "/v1/plugins/net-wireguard/ui.js"`, migrations `./migrations`.
- **Control actions (`ActionDef`) & capabilities:**
  - `net.tailscale_probe` (`GET /v1/net/tailscale/probe`, capability `net-wireguard:read`, idempotent, MCP `readOnly: true`) — runs read-only `tailscale status --json` and returns `{ installed, running, backendState, selfDnsName?, selfIps, peers, userspaceRecommended, binary?, diagnostic?, inContainer? }`. When Control runs inside a container without host `tailscale` CLI access (`/.dockerenv`, `/run/.containerenv`, or `THERMITE_IN_CONTAINER=1`), reports `inContainer: true` with a calm host-overlay diagnostic instead of recommending `tailscaled` inside the container, and surfaces any configured host `tailscaleUrl` from `p2p-webrtc` in Setup › **WireGuard & Tailscale**.
  - `net.wireguard_peer_config` (`POST /v1/net/wireguard/peer-config`, capability `net-wireguard:manage`, idempotent) — validates and persists a runner Curve25519 public key and strict `/32` IPv4 CIDR, returning `thermite0.conf`, a Control `[Peer]` snippet, `setupCommands`, and local privilege diagnostics.
- **Provided API (`t.provide`):** `{ controlPublicKey, probeTailscale, checkWireGuardPrivilege }`.
- **Runner transport adapter (`./runner`):** Exports `createRunnerTransport` (also `runnerTransportFactory` and `default`) plus `diagnoseOverlayTransports`, `probeTailscale`, `bringUpTailscaleWithAuthKeyFile`, `buildWireGuardPeerConfig`, and `checkWireGuardPrivilege`.
- **Postgres schema (`plugin_net_wireguard`):** [`migrations/001_init.sql`](./migrations/001_init.sql) creates `plugin_net_wireguard.peers` (`peer_id`, `machine_id`, `label`, `public_key UNIQUE`, `allowed_ip_cidr`, `endpoint_hint`, `created_at`, `revoked_at`) and partial unique index `plugin_net_wireguard_active_cidr_idx` on `allowed_ip_cidr WHERE revoked_at IS NULL`. Control's Curve25519 keypair is persisted in plugin secrets (`control_wireguard_keypair_v1`).
- **UI slots (`uiSlots`):** Serves `/v1/plugins/net-wireguard/ui.js` (`registerNetWireguardUi`), registering `setup.section` (`id: "net-wireguard"`, `#/setup/net-wireguard`) for live Tailscale probing and `/32` WireGuard config generation, plus `compute.add_machine` (`id: "net-wireguard-add-machine"`).
- **Zero idle cost & zero bundled daemons:** Never ships `wireguard-go`, `boringtun`, or `tailscaled`. System CLIs are invoked only on demand; when disabled, no routes, tables, or UI slots load.

## Requirements

- Node.js `>= 22.19`.
- **Tailscale mode:** `tailscale` CLI installed on `PATH` (or `/Applications/Tailscale.app/Contents/MacOS/Tailscale` on macOS).
- **WireGuard mode:** `wg` and `wg-quick` (`wireguard-tools`) installed on hosts using WireGuard, plus `root` or Linux `CAP_NET_ADMIN` to bring up the kernel interface manually.

## Configuration & usage

### Plugin settings (`plugin.json`)

| Setting | Default | Description |
| --- | --- | --- |
| `controlEndpoint` | *(unset)* | Control WireGuard UDP endpoint `host:port` (for example `203.0.113.10:51820`). |
| `controlTunnelIp` | `"198.51.100.1/32"` | Control WireGuard `/32` tunnel IPv4 CIDR. |
| `interfaceName` | `"thermite0"` | WireGuard interface name for `wg-quick` (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,14}$/`). |

### Exports & runner transport config (`src/index.ts`, `src/runner-adapter.ts`)

- Control exports: `createNetWireguardPlugin(opts?: NetWireguardPluginOptions)`, `NET_WIREGUARD_MANIFEST`.
- Runner & validation exports: `createRunnerTransport` (`runnerTransportFactory`, `default`), `diagnoseOverlayTransports`, `probeTailscale`, `parseTailscaleStatusJson`, `bringUpTailscaleWithAuthKeyFile`, `generateWireGuardKeypair`, `buildWireGuardPeerConfig`, `checkWireGuardPrivilege`, `isValidWireGuardKey`, `assertStrictHostCidr`, `assertSafeEndpoint`, `assertSafeInterfaceName`, `assertNoIniInjection`.
- `createRunnerTransport` reads `opts.config`: `mode` (`"wireguard"` default or `"tailscale"`), `authKeyFile` (Tailscale bring-up when offline), `controlTunnelIp` (validated `/32`), `interfaceName`, `assumeInterfaceUp: true` (skip local privilege probe when pre-configured), and `natsUrlOverride`.

### Control & runner usage

```ts
import { createNetWireguardPlugin } from "./plugins/net-wireguard/src/index.ts";

const plugin = createNetWireguardPlugin({
  controlEndpoint: "203.0.113.10:51820",
  controlTunnelIp: "198.51.100.1/32",
  interfaceName: "thermite0",
});
await pluginHost.load({ ...plugin, sql: pluginSql, secrets });
```

1. **Generate a runner keypair on the runner:** `wg genkey | tee thermite0.key | wg pubkey` (the private key stays on the runner).
2. **Register the runner peer** via Setup › **WireGuard & Tailscale** or `POST /v1/net/wireguard/peer-config` with `{ peerPublicKey, allowedIpCidr: "198.51.100.2/32", label: "gpu-wg-01" }`.
3. **Apply on both hosts manually:** replace `<RUNNER_PRIVATE_KEY_FROM_wg_genkey>` in the generated `thermite0.conf`, run `chmod 600 thermite0.key thermite0.conf`, `sudo install -m 600 thermite0.conf /etc/wireguard/thermite0.conf`, and `sudo wg-quick up thermite0`, and add `controlPeerSnippet` to Control's WireGuard config.
4. **Runner Tailscale auth-key bring-up:** `bringUpTailscaleWithAuthKeyFile("/path/to/ts-auth.key")` (also invoked by `p2p-webrtc` when running `thermite join --pair <tok> --via tailscale --tailscale-auth-key-file <0600-path>`).

## Security & operational notes

- **Strict `/32` `AllowedIPs` (never full-tunnel):** `assertStrictHostCidr` enforces IPv4 `/32` host routes only; it rejects `0.0.0.0/0`, `::/0`, wider CIDR masks, loopback (`127/8`), unspecified (`0/8`), multicast/broadcast (`>= 224`), and collisions with `controlTunnelIp`. `plugin_net_wireguard_active_cidr_idx` prevents assigning one `/32` to two active peers, and revoked public keys are rejected with `FORBIDDEN`.
- **Zero silent `sudo` & non-root guidance:** Thermite never executes `sudo`. `checkWireGuardPrivilege` checks `geteuid()` and Linux `/proc/self/status` `CapEff` bit 12 (`CAP_NET_ADMIN`). On unprivileged hosts or containers without `/dev/net/tun`, diagnostics provide manual `sudo` steps and non-root alternatives: Tailscale userspace (`tailscaled -tun=userspace-networking --socks5-server=127.0.0.1:1055` with `ALL_PROXY=socks5://127.0.0.1:1055`) or [`plugins/p2p-webrtc`](../p2p-webrtc/README.md).
- **Subprocess & INI safety:** Every `tailscale`, `wg`, and `wg-quick` invocation uses `execFile` with `shell: false`, bounded `maxBuffer`, and timeout clamped to `<= 5000 ms` (`MAX_CLI_TIMEOUT_MS`). All config fields reject CR/LF, `[`, `]`, `=`, and control characters (`assertNoIniInjection`).
- **Key & web-pairing isolation:** `bringUpTailscaleWithAuthKeyFile` refuses symlinks, non-regular files, leading `-` paths, and any POSIX group/world permission bits (requires `0600`), passing `--auth-key=file:<path>` rather than a literal key argument. Runner WireGuard private keys never leave the runner. `net.wireguard_peer_config` is blocked via web pairing (`ctx.auth.viaWebPairing`).

## Testing

```sh
node scripts/test.mjs plugins/net-wireguard/tests/net-wireguard.test.ts
npx tsc --noEmit -p plugins/net-wireguard/tsconfig.json
```
