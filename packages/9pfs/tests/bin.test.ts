import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encode, NOTAG, R, T } from "../src/proto.ts";

// The CLI as a process: the argument surface is validated before anything is
// served, and a bare invocation speaks one session on stdin/stdout.

const SERVER = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

const run = (args: readonly string[], input?: Uint8Array) =>
  spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", SERVER, ...args],
    { ...(input !== undefined ? { input: Buffer.from(input) } : {}), timeout: 30_000 },
  );

test("transport flags are validated before anything is served", () => {
  const cases: readonly (readonly [readonly string[], string])[] = [
    [["--stdio", "--tcp", "19564"], "--stdio cannot be combined"],
    [["--stdio", "--ws", "19565"], "--stdio cannot be combined"],
    [["--token", "secret"], "--token requires --ws"],
    [["--host", "127.0.0.1"], "--host requires --tcp or --ws"],
  ];
  for (const [args, why] of cases) {
    const r = run(args);
    assert.notEqual(r.status, 0, why);
    assert.ok(r.stderr.toString().includes(why), why);
    assert.match(r.stderr.toString(), /usage: thermite-9pfs/);
  }
});

test("with no transport flag the server speaks one session on stdin/stdout", () => {
  const r = run([], encode({ type: T.version, tag: NOTAG, msize: 8192, version: "9P2000" }));
  assert.equal(r.status, 0, r.stderr.toString());
  const out = r.stdout as Buffer;
  assert.ok(out.length >= 11, "an Rversion came back");
  assert.equal(out[4], R.version, "the reply is an Rversion");
  assert.equal(out.readUInt32LE(7), 8192, "msize is the client's offer, capped");
});
