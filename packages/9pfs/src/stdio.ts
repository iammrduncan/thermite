// 9P over stdin/stdout: each frame is a byte on the stream, exactly as the
// protocol draws it. This is the transport the conformance runner uses to
// spawn the server as a child process.

import process from "node:process";
import { Session, type SessionOpts } from "./engine.ts";
import type { Node } from "./fs.ts";
import { encode } from "./proto.ts";

export const serveStdio = (root: Node, opts: Partial<SessionOpts> = {}): Session => {
  const session = new Session({
    root,
    ...opts,
    send: (m) => process.stdout.write(encode(m)),
  });
  process.stdin.on("data", (d: Buffer) => {
    try {
      session.input(new Uint8Array(d));
    } catch (e) {
      (opts.onLog ?? (() => {}))(e, "stdio");
      process.exit(0);
    }
  });
  process.stdin.on("end", () => session.close());
  process.stdin.resume();
  return session;
};
