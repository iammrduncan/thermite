// 9P over raw TCP: the transport a Plan 9 client dials with srv, whether it
// runs in a Plan 9 kernel, a drawterm, or plan9web's Node machine.
//
// A connection is a stream of 9P frames, and a session is abandoned by
// closing it when framing itself is impossible.

import net from "node:net";
import { Session } from "./engine.ts";
import type { Node } from "./fs.ts";
import { encode } from "./proto.ts";

export type Listening = { port: number; close: () => void };

export const serveTcp = (opts: {
  host: string;
  port: number;
  // Refused beyond this many concurrent connections; default 128.
  maxConnections?: number;
  // One fresh backing store per connection: a writable namespace belongs
  // to the session, while the grafted device tree is a view shared by all.
  root: () => { root: Node; store?: ConstructorParameters<typeof Session>[0]["store"] };
  onLog?: (e: unknown, ctx: string) => void;
}): Promise<Listening> =>
  new Promise((resolve, reject) => {
    let live = 0;
    const max = opts.maxConnections ?? 128;
    const server = net.createServer((socket) => {
      if (live >= max) {
        socket.destroy();
        return;
      }
      live += 1;
      socket.on("close", () => {
        live -= 1;
      });
      const { root, store } = opts.root();
      const session = new Session({
        root,
        ...(store !== undefined ? { store } : {}),
        send: (m) => socket.write(encode(m)),
        onLog: opts.onLog,
      });
      socket.on("data", (d: Buffer) => {
        try {
          session.input(new Uint8Array(d));
        } catch (e) {
          opts.onLog?.(e, "tcp");
          socket.destroy();
        }
      });
      socket.on("error", () => socket.destroy());
      // A dropped connection releases what its fids hold: a device
      // allocation, a running measurement.
      socket.on("close", () => session.close());
    });
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : opts.port;
      resolve({ port, close: () => server.close() });
    });
  });
