// Property tests: generated inputs against invariants, rather than one
// example at a time. The generator is a tiny seeded PRNG, so every run is
// reproducible; set SEED to sweep a different corpus. One line per property:
//
//   codec    encode then decode is the identity, for every message shape
//   framing  no prefix of a frame decodes, and no frame tolerates tail bytes
//   msize    a negotiation reply never raises the client's offer
//   sparse   writes preserve every byte, holes read as zeros, blocks are exact
//   walk     a walk resolves exactly the tree the operations built

import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { Session } from "../src/engine.ts";
import { type DirOps, MemFs, type Node } from "../src/fs.ts";
import {
  DMDIR,
  decode,
  encode,
  MAXMSIZE,
  MINMSIZE,
  type Msg,
  NOFID,
  NOTAG,
  opName,
  ProtoError,
  type Qid,
  R,
  type Stat,
  T,
} from "../src/proto.ts";

let seed = Number(process.env.SEED ?? 0x2f6e2b1) >>> 0 || 1;
const rnd = (): number => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
};
const int = (n: number): number => (n > 0 ? rnd() % n : 0);
const pick = <T>(xs: readonly T[]): T => {
  if (xs.length === 0) throw new Error("pick of an empty corpus");
  return xs[int(xs.length)] as T;
};
const u64 = (): bigint => (BigInt(rnd()) << 32n) | BigInt(rnd());

const WORDS = [
  "",
  "a",
  "cpu-0",
  "thermite",
  "αβγ",
  "😀",
  "9P2000+verbose",
  "ünïcodé",
  "x".repeat(80),
];
const text = (): string => pick(WORDS);
const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, () => rnd() & 0xff);
const qid = (): Qid => ({ type: int(256), vers: rnd(), path: u64() });
const stat = (): Stat => ({
  type: rnd() & 0xffff,
  dev: rnd(),
  qid: qid(),
  mode: rnd() >>> 0,
  atime: rnd(),
  mtime: rnd(),
  length: u64(),
  name: text(),
  uid: text(),
  gid: text(),
  muid: text(),
});

const TYPES = [
  T.version,
  R.version,
  T.auth,
  R.auth,
  T.attach,
  R.attach,
  R.error,
  T.flush,
  R.flush,
  T.walk,
  R.walk,
  T.open,
  R.open,
  T.create,
  R.create,
  T.read,
  R.read,
  T.write,
  R.write,
  T.clunk,
  R.clunk,
  T.remove,
  R.remove,
  T.stat,
  R.stat,
  T.wstat,
  R.wstat,
];

const msg = (): Msg => {
  const tag = int(0x1_0000);
  switch (pick(TYPES)) {
    case T.version:
      return {
        type: T.version,
        tag,
        msize: rnd(),
        version: pick(["9P2000", "9P2000+verbose", "9P9000", "9P2000.u"]),
      };
    case R.version:
      return {
        type: R.version,
        tag,
        msize: rnd(),
        version: pick(["9P2000", "9P2000+verbose", "unknown"]),
      };
    case T.auth:
      return { type: T.auth, tag, afid: rnd(), uname: text(), aname: text() };
    case R.auth:
      return { type: R.auth, tag, aqid: qid() };
    case T.attach:
      return { type: T.attach, tag, fid: rnd(), afid: rnd(), uname: text(), aname: text() };
    case R.attach:
      return { type: R.attach, tag, qid: qid() };
    case R.error:
      return { type: R.error, tag, ename: text() };
    case T.flush:
      return { type: T.flush, tag, oldtag: int(0x1_0000) };
    case R.flush:
      return { type: R.flush, tag };
    case T.walk:
      return {
        type: T.walk,
        tag,
        fid: rnd(),
        newfid: rnd(),
        wname: Array.from({ length: int(17) }, text),
      };
    case R.walk:
      return { type: R.walk, tag, wqid: Array.from({ length: int(17) }, qid) };
    case T.open:
      // The mode byte is u8 on the wire; larger values would not round-trip.
      return { type: T.open, tag, fid: rnd(), mode: int(256) };
    case R.open:
      return { type: R.open, tag, qid: qid(), iounit: rnd() };
    case T.create:
      return { type: T.create, tag, fid: rnd(), name: text(), perm: rnd() >>> 0, mode: int(256) };
    case R.create:
      return { type: R.create, tag, qid: qid(), iounit: rnd() };
    case T.read:
      // The strict codec refuses a count above INT32_MAX, so the corpus stays
      // inside the contract; the boundary has its own test below.
      return { type: T.read, tag, fid: rnd(), offset: u64(), count: int(0x8000_0000) };
    case R.read:
      return { type: R.read, tag, data: bytes(int(200)) };
    case T.write:
      return { type: T.write, tag, fid: rnd(), offset: u64(), data: bytes(int(200)) };
    case R.write:
      return { type: R.write, tag, count: rnd() };
    case T.clunk:
      return { type: T.clunk, tag, fid: rnd() };
    case R.clunk:
      return { type: R.clunk, tag };
    case T.remove:
      return { type: T.remove, tag, fid: rnd() };
    case R.remove:
      return { type: R.remove, tag };
    case T.stat:
      return { type: T.stat, tag, fid: rnd() };
    case R.stat:
      return { type: R.stat, tag, stat: stat() };
    case T.wstat:
      return { type: T.wstat, tag, fid: rnd(), stat: stat() };
    default:
      return { type: R.wstat, tag };
  }
};

// A session wired to an in-memory pipe, for the properties that speak 9P.
const pipe = (root?: Node): { ask: (m: Msg) => Promise<Msg> } => {
  let nextTag = 0;
  const waiters = new Map<number, (m: Msg) => void>();
  const session = new Session({
    root: root ?? new MemFs().root,
    send: (m) => {
      const w = waiters.get(m.tag);
      if (w) {
        waiters.delete(m.tag);
        w(m);
      }
    },
  });
  return {
    ask: (m) => {
      const tag = m.tag === NOTAG ? NOTAG : ++nextTag;
      const reply = new Promise<Msg>((resolve) => waiters.set(tag, resolve));
      session.input(encode({ ...m, tag } as Msg));
      return reply;
    },
  };
};

test("encode then decode is the identity for every message shape", () => {
  for (let i = 0; i < 500; i++) {
    const m = msg();
    const wire = encode(m);
    assert.equal(
      new DataView(wire.buffer, wire.byteOffset, 4).getUint32(0, true),
      wire.length,
      `size header of ${opName(m.type)}`,
    );
    assert.deepEqual(decode(wire), m, `round-trip of ${opName(m.type)}`);
  }
});

test("a Tread count at the INT32 boundary is the last that decodes", () => {
  const ok = encode({ type: T.read, tag: 1, fid: 2, offset: 0n, count: 0x7fff_ffff });
  assert.deepEqual(decode(ok), { type: T.read, tag: 1, fid: 2, offset: 0n, count: 0x7fff_ffff });
  const over = encode({ type: T.read, tag: 1, fid: 2, offset: 0n, count: 0x8000_0000 });
  assert.throws(
    () => decode(over),
    (e: unknown) => e instanceof ProtoError && /count out of range/.test(e.message),
    "an undeliverable count is refused before its body is consulted",
  );
});

test("no prefix of a frame decodes, and no frame tolerates tail bytes", () => {
  for (let i = 0; i < 120; i++) {
    const m = msg();
    const wire = encode(m);
    const cut = int(wire.length);
    assert.throws(
      () => decode(wire.subarray(0, cut)),
      (e: unknown) => e instanceof Error,
      `a ${cut}-byte prefix of ${opName(m.type)}`,
    );
    for (const tail of [1, 2, 3]) {
      const padded = Uint8Array.of(...wire, ...bytes(tail));
      const size = wire.length + tail;
      for (let b = 0; b < 4; b++) padded[b] = (size >>> (8 * b)) & 0xff;
      assert.throws(
        () => decode(padded),
        (e: unknown) => e instanceof ProtoError,
        `tail bytes on ${opName(m.type)}`,
      );
    }
  }
});

test("a negotiation reply never raises the client's offer", async () => {
  for (let i = 0; i < 200; i++) {
    const h = pipe();
    const offer = i < 40 ? int(MINMSIZE) : rnd();
    const v = await h.ask({ type: T.version, tag: NOTAG, msize: offer, version: "9P2000" });
    if (offer < MINMSIZE) {
      assert.equal(v.type, R.error, `offer ${offer} refused`);
      const ok = await h.ask({ type: T.version, tag: NOTAG, msize: 8192, version: "9P2000" });
      assert.equal(ok.type, R.version, "a refused handshake leaves the session fresh");
    } else {
      if (v.type !== R.version) throw new Error(`expected Rversion for offer ${offer}`);
      assert.ok(v.msize <= offer, `reply ${v.msize} raised offer ${offer}`);
      assert.ok(v.msize >= MINMSIZE && v.msize <= MAXMSIZE, `reply ${v.msize} out of range`);
    }
  }
});

test("sparse writes preserve every byte, holes read as zeros, and blocks are exact", async () => {
  const LEN = 1 << 18; // 256 KiB, four 64 KiB blocks
  for (let iter = 0; iter < 25; iter++) {
    const store = new MemFs({ now: () => 1 });
    const dir = store.root.dir;
    assert.ok(dir);
    const node = dir.create("f", 0o600);
    const file = await node.open({ read: true, write: true, trunc: false });
    const model = new Uint8Array(LEN);
    const buckets = new Set<number>();
    let end = 0;
    for (let w = 0; w < 1 + int(24); w++) {
      const off = int(LEN - 64);
      const data = bytes(1 + int(64));
      assert.equal(await file.write(BigInt(off), data), data.length);
      model.set(data, off);
      for (let b = Math.floor(off / 65536); b <= Math.floor((off + data.length - 1) / 65536); b++)
        buckets.add(b);
      end = Math.max(end, off + data.length);
    }
    const all = await file.read(0n, LEN, new AbortController().signal);
    assert.equal(all.length, end);
    assert.deepEqual(all, model.subarray(0, end));
    assert.equal(node.stat.length, BigInt(end));
    assert.equal(store.allocatedBlocks, buckets.size, "one block per 64 KiB bucket touched");
  }
});

test("a walk resolves exactly the tree the operations built", async () => {
  const ALPHABET = "abcdefghij0123456789_-";
  const name = (): string =>
    ALPHABET.charAt(int(ALPHABET.length)) + ALPHABET.charAt(int(ALPHABET.length));
  for (let iter = 0; iter < 20; iter++) {
    const store = new MemFs({ now: () => 1 });
    const leaves: { path: string[]; qid: bigint }[] = [];
    const build = (node: Node, path: string[], depth: number): void => {
      const ops: DirOps | undefined = node.dir;
      if (!ops) throw new Error("build entered a file");
      for (let c = 0; c < 1 + int(4); c++) {
        const nm = name();
        if (ops.lookup(nm)) continue;
        const isDir = depth > 0 && int(2) === 0;
        const made = ops.create(nm, isDir ? (0o755 | DMDIR) >>> 0 : 0o600);
        const p = [...path, nm];
        leaves.push({ path: p, qid: made.stat.qid.path });
        if (isDir) build(made, p, depth - 1);
      }
    };
    build(store.root, [], 3);
    const h = pipe(store.root);
    await h.ask({ type: T.version, tag: NOTAG, msize: 8192, version: "9P2000" });
    await h.ask({ type: T.attach, tag: 0, fid: 1, afid: NOFID, uname: "u", aname: "" });
    for (const leaf of leaves) {
      const w = await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: leaf.path });
      if (w.type !== R.walk) throw new Error(`walk failed: ${leaf.path.join("/")}`);
      assert.equal(w.wqid.length, leaf.path.length, leaf.path.join("/"));
      assert.equal(w.wqid.at(-1)?.path, leaf.qid, leaf.path.join("/"));
      await h.ask({ type: T.clunk, tag: 0, fid: 2 });
    }
    // A name that is not in the tree stops the walk short of it.
    for (let i = 0; i < 10; i++) {
      const base = pick(leaves);
      const path = [...base.path, `nope${int(1000)}`];
      const w = await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 3, wname: path });
      if (w.type === R.error) continue;
      assert.equal(w.type, R.walk);
      assert.ok(w.wqid.length < path.length, "the walk stopped before the missing name");
    }
  }
});
