# Thermite Stateless WebRTC Signaling Relay

Minimal, auditable, stateless signaling relay shared by **`plugins/p2p-webrtc`** (remote runners) and separate **`plugins/web-pairing`** (browser remote access). Completely opaque to whether a joining peer is a runner or a browser.

Both runtimes — the **Cloudflare Worker + Durable Object** (`src/worker.ts`) and the **self-hostable Node 22 server** (`src/node-relay.ts`) — share the exact same pure Sans-I/O rules in `src/protocol.ts`.

## Privacy & Abuse Invariants

User data, code, prompts, NATS traffic, and Git packfiles **never** transit this relay:

- **Hard frame size cap (`4096` UTF-8 bytes):** Any frame over `4096` bytes is rejected and closed immediately with `1009 Message Too Big`.
- **Ephemeral RAM TTL (`60_000 ms`):** Idle or unmatched room and peer entries expire after `60s`. Zero disk, SQLite, KV, R2, or D1 persistence.
- **Per-session message cap (`32` messages):** Each `(roomId, peerId)` handshake session is capped at `32` relayed signaling messages (`offer`, `answer`, `ice`, `close`) to prevent covert low-bandwidth tunneling.
- **Per-IP sliding-window rate limit:** Bounds connection rate, concurrent sockets, and message rate per IP without logging client IPs.
- **Zero payload logging:** Never logs SDP offers/answers, ICE candidates, opaque encrypted envelopes, room IDs, or client IP addresses.
- **Zero TURN / media / data relay:** Signaling drops out of the path as soon as direct WebRTC ICE connects (`turnHosted: false`).
- **Control slot exclusivity & takeover protection:** Exactly one active `"control"` socket per `roomId`. Unauthenticated replacement of a live `"control"` socket is rejected (`control_occupied`, `1008`); a reconnecting Control may either supply the same ephemeral `controlSecret` chosen on registration to replace a stale socket seamlessly, or reconnect after the previous socket closes or expires. Multiple `"peer"` sockets with distinct `peerId` values can handshake with Control concurrently.

## Endpoints

- `GET /health` returns:
  ```json
  {
    "ok": true,
    "mode": "stateless-signal-only",
    "maxFrameBytes": 4096,
    "roomTtlMs": 60000,
    "turnHosted": false
  }
  ```
- WebSocket upgrade at `/signal` or `/v1/signal` (pass `?roomId=<roomId>` or `/signal/<roomId>` for Cloudflare Worker Durable Object routing; Node relay also accepts `roomId` on the initial `register` frame).

## Wire Protocol (JSON UTF-8, `<= 4096` bytes)

`roomId` must match `^[0-9a-f]{64}$` (e.g. `sha256(controlPubKey)`) or 22–64 char base64url (`^[A-Za-z0-9_-]{22,64}$`). `peerId` matches `^[A-Za-z0-9._-]{1,64}$`.

```jsonc
// Register as Control or Peer (must be the first frame on a connection)
{ "type": "register", "roomId": "<hex64|b64url>", "role": "control", "peerId": "control", "authNonce": "..." }

// Relay SDP or opaque encrypted envelope between Peer and Control
{ "type": "offer",  "roomId": "<id>", "from": "<peerId>", "to": "control", "sdp": "...", "pubKey": "...", "sig": "..." }
{ "type": "answer", "roomId": "<id>", "from": "control",  "to": "<peerId>", "payload": "<opaque-aead-box>" }
{ "type": "ice",    "roomId": "<id>", "from": "<peerId>", "to": "control", "candidate": "..." }

// Explicit teardown once direct WebRTC ICE connects
{ "type": "close",  "roomId": "<id>", "from": "<peerId>", "to": "control", "reason": "ice_connected" }
```

Peers may only signal Control (star topology); Control routes messages to individual peers by `to`.

## Self-Hosting with Node 22

Requires Node.js 22.19+ and `ws` (already installed in the repository root `node_modules`).

```sh
HOST=0.0.0.0 PORT=8787 node --experimental-strip-types --disable-warning=ExperimentalWarning deploy/signal-relay/src/node-relay.ts
```

Programmatic usage (self-hosted wrappers and integration tests):

```ts
import { startSignalRelayServer } from "./src/node-relay.ts";

const relay = await startSignalRelayServer({ host: "127.0.0.1", port: 0 });
// relay.url -> "ws://127.0.0.1:<port>/signal"
// relay.httpUrl -> "http://127.0.0.1:<port>"
await relay.close();
```

Place TLS termination (for example Caddy or Nginx serving `wss://signal.example/signal`) in front of the Node process in production and set `TRUST_PROXY=1` only when running behind a trusted reverse proxy that sets `X-Forwarded-For`.

## Deploying to Cloudflare Workers (Free Tier)

`wrangler.toml` configures a free-tier Durable Object (`SignalRoomDO`) using the WebSocket Hibernation API with zero storage writes and observability disabled:

```sh
cd deploy/signal-relay
npx wrangler deploy
```

Attach a custom domain (such as `signal.example`) in the Cloudflare dashboard rather than committing account IDs or private routes to `wrangler.toml`.

## Verification

```sh
npx tsc --noEmit -p deploy/signal-relay/tsconfig.json
node --experimental-strip-types --disable-warning=ExperimentalWarning --test deploy/signal-relay/tests/signal-relay.test.ts
```
