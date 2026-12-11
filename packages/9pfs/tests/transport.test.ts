import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import WebSocket from "ws";
import { MemFs } from "../src/fs.ts";
import { serveTcp } from "../src/tcp.ts";
import { serveWs } from "../src/ws.ts";

// The transports are real sockets, so the limits they enforce are tested with
// real ones: beyond the connection cap a dial is refused, and a slot freed
// serves again. A connection counts as live only when it completes the 9P
// version exchange, so a refusal is a silence, not an error string.

const root = () => ({ root: new MemFs().root });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// A Tversion frame: msize 8192, version "9P2000", tag NOTAG.
const TVERSION = Buffer.of(19, 0, 0, 0, 100, 255, 255, 0, 32, 0, 0, 6, 0, 57, 80, 50, 48, 48, 48);
const isRversion = (d: Buffer): boolean => d.length >= 7 && d[4] === 101;

// Open a connection and complete the version exchange; the socket stays open.
const openSession = (port: number): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    s.setTimeout(2000, () => {
      s.destroy();
      reject(new Error("version exchange timed out"));
    });
    s.once("error", reject);
    s.once("data", (d: Buffer) => {
      if (isRversion(d)) {
        s.setTimeout(0);
        resolve(s);
      } else {
        s.destroy();
        reject(new Error("not an Rversion"));
      }
    });
    s.once("connect", () => s.write(TVERSION));
  });

// Whether a dial can still complete a version exchange.
const canOpen = async (port: number): Promise<boolean> => {
  try {
    const s = await openSession(port);
    s.destroy();
    return true;
  } catch {
    return false;
  }
};

test("beyond the TCP connection cap a dial is refused, and a freed slot serves", async () => {
  const listening = await serveTcp({ host: "127.0.0.1", port: 0, maxConnections: 2, root });
  try {
    const a = await openSession(listening.port);
    const b = await openSession(listening.port);
    assert.equal(await canOpen(listening.port), false, "the third connection is refused");
    a.destroy();
    await sleep(100);
    assert.equal(await canOpen(listening.port), true, "a freed slot serves again");
    b.destroy();
  } finally {
    listening.close();
  }
});

test("beyond the WebSocket connection cap an upgrade is refused, and a freed slot serves", async () => {
  const listening = await serveWs({ host: "127.0.0.1", port: 0, maxConnections: 2, root });
  try {
    const openWs = (): Promise<WebSocket> =>
      new Promise((resolve, reject) => {
        const w = new WebSocket(`ws://127.0.0.1:${listening.port}/9p`);
        w.once("open", () => resolve(w));
        w.once("error", reject);
      });
    const a = await openWs();
    const b = await openWs();
    await assert.rejects(openWs(), "the third upgrade is refused");
    a.close();
    await sleep(100);
    const c = await openWs();
    assert.ok(c, "a freed slot serves again");
    b.close();
    c.close();
  } finally {
    listening.close();
  }
});
