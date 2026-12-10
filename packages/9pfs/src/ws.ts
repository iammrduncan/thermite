// 9P over a WebSocket: the shape plan9web's own browser kernel is served at
// /9p on its site, and the same framing virgil uses for its ws:// targets.
//
// One 9P frame per binary WebSocket message. If a token is given, the
// upgrade must carry it as `Authorization: Bearer <token>`.

import http from "node:http";
import type net from "node:net";
import process from "node:process";
import { type WebSocket, WebSocketServer } from "ws";
import { Session } from "./engine.ts";
import type { Node } from "./fs.ts";
import { encode } from "./proto.ts";

export type WsListening = { port: number; close: () => void };

export const serveWs = async (opts: {
  host: string;
  port: number;
  // A connection is a fresh writable namespace over a shared device view.
  root: () => { root: Node; store?: ConstructorParameters<typeof Session>[0]["store"] };
  // An optional bearer token, the way a relay authenticates a client.
  token?: string;
  // Refused beyond this many concurrent connections; default 128.
  maxConnections?: number;
  onLog?: (e: unknown, ctx: string) => void;
}): Promise<WsListening> => {
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  let live = 0;
  const max = opts.maxConnections ?? 128;
  const wss = new WebSocketServer({
    server,
    perMessageDeflate: false,
    verifyClient: (info, done) => {
      if (live >= max) {
        done(false, 503, "too many connections");
        return;
      }
      if (opts.token !== undefined) {
        if (info.req.headers.authorization !== `Bearer ${opts.token}`) {
          done(false, 401, "unauthorized");
          return;
        }
      }
      // Counted at accept, so a handshake racing the cap cannot overshoot;
      // the connection's close gives the slot back.
      live += 1;
      done(true);
    },
  });
  wss.on("connection", (ws: WebSocket) => {
    ws.on("close", () => {
      live -= 1;
    });
    const { root, store } = opts.root();
    const session = new Session({
      root,
      ...(store !== undefined ? { store } : {}),
      send: (m) => ws.send(encode(m), { binary: true }),
      onLog: opts.onLog,
    });
    ws.binaryType = "arraybuffer";
    ws.on("message", (d: Buffer | ArrayBuffer, isBinary: boolean) => {
      if (!isBinary) {
        ws.close(1002, "9P protocol botch");
        return;
      }
      try {
        session.input(d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d));
      } catch (e) {
        opts.onLog?.(e, "ws");
        ws.close(1002, "9P protocol botch");
      }
    });
    ws.on("error", () => ws.close());
    // A dropped connection releases what its fids hold: a device
    // allocation, a running measurement.
    ws.on("close", () => session.close());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  const addr = server.address() as net.AddressInfo | null;
  const port = addr?.port ?? opts.port;
  return {
    port,
    close: () => {
      // The ws server owns its sockets; close the whole listener.
      void wss.close();
      server.close(() => process.nextTick(() => {}));
    },
  };
};
