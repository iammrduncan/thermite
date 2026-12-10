import assert from "node:assert/strict";
import test from "node:test";
import { Session } from "../src/engine.ts";
import { MemFs, type Node, type OpenFile } from "../src/fs.ts";
import { encode, type Msg, NOFID, NOTAG, QTDIR, R, T } from "../src/proto.ts";

// A session wired to an in-memory pipe: requests go in, replies come out in
// the order the session produces them.
const harness = (
  opts: { root?: Node; store?: MemFs; user?: string; maxMsize?: number; maxInflight?: number } = {},
) => {
  const store = opts.store ?? new MemFs({ now: () => 1_000 });
  // Handlers for open, create, read and clunk resolve asynchronously, and a
  // client is free to pipeline, so each request waits for the reply that
  // carries its own tag rather than for the next reply on the wire.
  let nextTag = 0;
  const waiters = new Map<number, (m: Msg) => void>();
  const stray: Msg[] = [];
  const session = new Session({
    root: opts.root ?? store.root,
    store,
    ...(opts.maxMsize !== undefined ? { maxMsize: opts.maxMsize } : {}),
    ...(opts.maxInflight !== undefined ? { maxInflight: opts.maxInflight } : {}),
    send: (m) => {
      const w = waiters.get(m.tag);
      if (w) {
        waiters.delete(m.tag);
        w(m);
      } else {
        stray.push(m);
      }
    },
  });
  const ask = (m: Msg): Promise<Msg> => {
    const tag = m.tag === NOTAG ? NOTAG : ++nextTag;
    const reply = new Promise<Msg>((resolve) => waiters.set(tag, resolve));
    session.input(encode({ ...m, tag } as Msg));
    return reply;
  };
  const version = (v = "9P2000", msize = 8192): Promise<Msg> =>
    ask({ type: T.version, tag: NOTAG, msize, version: v });
  const attach = (fid = 1, uname = opts.user ?? "cptaffe"): Promise<Msg> =>
    ask({ type: T.attach, tag: 0, fid, afid: NOFID, uname, aname: "" });
  return {
    ask,
    version,
    attach,
    store,
    session,
    stray,
  };
};

const ename = (m: Msg): string => (m.type === R.error ? m.ename : "");

// A DMEXCL file whose open waits on a gate the test controls, counting the
// closes so a test can see whether the session released what it produced.
const gatedExclusive = (): { node: Node; letGo: () => void; closes: () => number } => {
  let letGo: () => void = () => {};
  const gate = new Promise<void>((resolve) => (letGo = resolve));
  let closes = 0;
  const node: Node = {
    dir: undefined,
    stat: {
      type: 0,
      dev: 0,
      qid: { path: 999n, vers: 0, type: 0x20 },
      mode: (0o444 | 0x20000000) >>> 0,
      atime: 0,
      mtime: 0,
      length: 0n,
      name: "gated",
      uid: "adm",
      gid: "adm",
      muid: "adm",
    },
    async open(): Promise<OpenFile> {
      await gate;
      return {
        iounit: 0,
        async read(): Promise<Uint8Array> {
          return new Uint8Array(0);
        },
        async write(): Promise<number> {
          throw new Error("read-only");
        },
        async close(): Promise<void> {
          closes += 1;
        },
      };
    },
    wstat(): void {},
  };
  return { node, letGo, closes: () => closes };
};

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("the handshake plan9web's mount driver issues negotiates cleanly", async () => {
  const h = harness();
  // kernel/src/kernel/mnt.ts: VERSION 9P2000, MSIZE 16 KiB + IOHDRSZ, NOTAG, then an attach with afid NOFID
  const v = await h.version("9P2000", 16 * 1024 + 24);
  assert.equal(v.type, R.version);
  if (v.type !== R.version) return;
  assert.equal(v.version, "9P2000");
  assert.equal(v.msize, 16 * 1024 + 24);
  const a = await h.attach(0, "cptaffe");
  assert.equal(a.type, R.attach);
  if (a.type === R.attach) assert.equal(a.qid.type, QTDIR);
});

test("nothing but Tversion is served before a version is negotiated", async () => {
  const h = harness();
  const r = await h.ask({ type: T.attach, tag: 1, fid: 1, afid: NOFID, uname: "u", aname: "" });
  assert.equal(ename(r as Msg), "Invalid argument: no version negotiated (op=Tattach)");
});

test("the version string is a base plus capabilities; unknown capabilities are ignored", async () => {
  const h = harness();
  for (const offered of ["9P2000+verbose+relay", "9P2000+invalid+verbose"]) {
    const v = await h.version(offered);
    assert.equal(v.type === R.version && v.version, "9P2000+verbose", offered);
  }
  // A dotted extension downgrades to the base; an unknown base is "unknown".
  const dotted = await h.version("9P2000.u");
  assert.equal(dotted.type === R.version && dotted.version, "9P2000");
  const odd = await h.version("9P9000");
  assert.equal(odd.type === R.version && odd.version, "unknown");
});

test("a sub-minimum msize is refused, and a huge one is never exceeded", async () => {
  const h = harness();
  const low = await h.version("9P2000", 10);
  assert.equal(low.type, R.error, "an msize may be capped, never raised");
  assert.match(ename(low as Msg), /^Invalid argument: msize 10 below the minimum/);
  // The refusal left the session un-negotiated, so a proper handshake follows.
  const ok = await h.version("9P2000", 8192);
  assert.equal(ok.type, R.version);
  const high = await h.version("9P2000", 0xffff_ffff);
  assert.equal(high.type === R.version && high.msize, 1 << 20);
});

test("an advertised maxMsize caps the negotiated msize", async () => {
  const h = harness({ maxMsize: 8192 });
  const v = await h.version("9P2000", 16 * 1024 + 24);
  assert.equal(v.type === R.version && v.msize, 8192);
});

test("beyond the in-flight cap a request is refused, and the cap frees as replies drain", async () => {
  const h = harness({ maxInflight: 2 });
  await h.version();
  await h.attach(1);
  for (const fid of [2, 3, 4]) {
    await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: fid, wname: [] });
  }
  // Three opens pipelined in one synchronous burst: the third lands against
  // a full in-flight table and is refused in band.
  const opens = await Promise.all(
    [2, 3, 4].map((fid) => h.ask({ type: T.open, tag: 0, fid, mode: 0 })),
  );
  const refused = opens.filter((r) => r.type === R.error);
  assert.equal(refused.length, 1, `one refusal among ${opens.length} opens`);
  assert.match(ename(refused[0] as Msg), /^Input\/output error/);
  // The refused fid was never opened, so it serves once the table has room.
  for (const fid of [2, 3]) await h.ask({ type: T.clunk, tag: 0, fid });
  const again = await h.ask({ type: T.open, tag: 0, fid: 4, mode: 0 });
  assert.equal(again.type, R.open, "the cap freed as replies drained");
});

test("there is no authentication: Tauth is unimplemented and a real afid is refused", async () => {
  const h = harness();
  await h.version();
  const auth = await h.ask({ type: T.auth, tag: 1, afid: 2, uname: "u", aname: "" });
  assert.equal(ename(auth as Msg), "Function not implemented");
  const a = await h.ask({ type: T.attach, tag: 0, fid: 1, afid: 2, uname: "u", aname: "" });
  assert.equal(ename(a), "Function not implemented");
});

test("files are created, written, read back, and renamed under the attaching user", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  const c = await h.ask({ type: T.create, tag: 2, fid: 1, name: "notes", perm: 0o666, mode: 2 });
  assert.equal(c.type, R.create);
  // 0666 in a 0777 root keeps its read/write bits
  if (c.type !== R.create) return;
  const w = await h.ask({
    type: T.write,
    tag: 3,
    fid: 1,
    offset: 0n,
    data: new TextEncoder().encode("hello"),
  });
  assert.equal(w.type === R.write && w.count, 5);
  const r = await h.ask({ type: T.read, tag: 4, fid: 1, offset: 1n, count: 10 });
  assert.equal(r.type === R.read && new TextDecoder().decode(r.data), "ello");
  const s = await h.ask({ type: T.stat, tag: 5, fid: 1 });
  if (s.type !== R.stat) throw new Error("expected Rstat");
  assert.deepEqual(
    [s.stat.uid, s.stat.gid, s.stat.name, s.stat.length],
    ["cptaffe", "cptaffe", "notes", 5n],
  );
  const n = await h.ask({ type: T.wstat, tag: 6, fid: 1, stat: { ...s.stat, name: "renamed" } });
  assert.equal(n.type, R.wstat);
  const again = await h.ask({ type: T.stat, tag: 7, fid: 1 });
  assert.equal(again.type === R.stat && again.stat.name, "renamed");
});

test("a walk resolves a path, climbs with .., clones with no names, and reports a missing name", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  // Two directories, the second inside the first. Tcreate turns the fid it
  // names into the new entry and leaves it open, so a client that keeps
  // creating clones a fresh fid to the directory first, as the kernel does.
  const dir = (0o755 | 0x80000000) >>> 0;
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: [] });
  await h.ask({ type: T.create, tag: 0, fid: 2, name: "a", perm: dir, mode: 0 });
  // The refused form: creating again on the fid that now names a
  assert.equal(
    ename(
      await h.ask({ type: T.create, tag: 0, fid: 2, name: "b", perm: dir, mode: 0 }),
    ).startsWith("Bad file descriptor"),
    true,
  );
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["a"] });
  await h.ask({ type: T.create, tag: 0, fid: 2, name: "b", perm: dir, mode: 0 });
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  const down = (await h.ask({ type: T.walk, tag: 5, fid: 1, newfid: 3, wname: ["a", "b"] })) as Msg;
  assert.equal(down.type === R.walk && down.wqid.length, 2);
  const up = (await h.ask({ type: T.walk, tag: 6, fid: 3, newfid: 4, wname: [".."] })) as Msg;
  // .. from a/b lands on a, whose qid was the first step of the way down
  assert.equal(up.type === R.walk && up.wqid[0]?.path, down.type === R.walk && down.wqid[0]?.path);
  const clone = (await h.ask({ type: T.walk, tag: 7, fid: 1, newfid: 5, wname: [] })) as Msg;
  assert.equal(clone.type === R.walk && clone.wqid.length, 0);
  const missing = (await h.ask({
    type: T.walk,
    tag: 8,
    fid: 1,
    newfid: 6,
    wname: ["nope"],
  })) as Msg;
  assert.equal(ename(missing), "No such file or directory");
});

test("permissions follow the attaching user: another user cannot write a 0600 file", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  await h.ask({ type: T.create, tag: 2, fid: 1, name: "secret", perm: 0o600, mode: 2 });
  await h.ask({ type: T.clunk, tag: 3, fid: 1 });
  await h.attach(100, "nobody");
  const w = (await h.ask({
    type: T.walk,
    tag: 4,
    fid: 100,
    newfid: 101,
    wname: ["secret"],
  })) as Msg;
  assert.equal(w.type, R.walk);
  const o = (await h.ask({ type: T.open, tag: 5, fid: 101, mode: 1 })) as Msg;
  assert.equal(ename(o), "Permission denied");
});

test("a DMEXCL file admits one open at a time and is released by clunk", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  const c = await h.ask({
    type: T.create,
    tag: 2,
    fid: 1,
    name: "lock",
    perm: 0o600 | 0x20000000,
    mode: 0,
  });
  assert.equal(c.type, R.create);
  if (c.type !== R.create) return;
  assert.equal(c.qid.type & 0x20, 0x20, "an exclusive file's qid carries QTEXCL");
  // Opening the same fid twice is an FSM error; exclusivity shows on a second
  // fid that walks to the same file.
  const twice = await h.ask({ type: T.open, tag: 0, fid: 1, mode: 0 });
  assert.equal(ename(twice).startsWith("Bad file descriptor"), true);
  await h.attach(9);
  await h.ask({ type: T.walk, tag: 0, fid: 9, newfid: 8, wname: ["lock"] });
  const busy = await h.ask({ type: T.open, tag: 0, fid: 8, mode: 0 });
  assert.equal(busy.type === R.error && busy.ename.startsWith("Device or resource busy"), true);
  await h.ask({ type: T.clunk, tag: 0, fid: 1 });
  const again = await h.ask({ type: T.open, tag: 0, fid: 8, mode: 0 });
  assert.equal(again.type, R.open, "clunking the holder released the exclusive file");
});

test("a DMAPPEND file writes at its end whatever the offset", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  const c = await h.ask({
    type: T.create,
    tag: 2,
    fid: 1,
    name: "log",
    perm: 0o600 | 0x40000000,
    mode: 2,
  });
  if (c.type !== R.create) throw new Error("expected Rcreate");
  assert.equal(c.qid.type & 0x40, 0x40, "an append-only file's qid carries QTAPPEND");
  await h.ask({ type: T.write, tag: 3, fid: 1, offset: 0n, data: new TextEncoder().encode("a") });
  await h.ask({
    type: T.write,
    tag: 4,
    fid: 1,
    offset: 9_999n,
    data: new TextEncoder().encode("b"),
  });
  const r = await h.ask({ type: T.read, tag: 5, fid: 1, offset: 0n, count: 10 });
  assert.equal(r.type === R.read && new TextDecoder().decode(r.data), "ab");
});

test("directory reads are whole stat entries, and a bad offset is refused", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  // Each create rebinds its fid, so the root is cloned onto a fresh fid for
  // every file made in it.
  for (const name of ["x", "yy"]) {
    await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: [] });
    await h.ask({ type: T.create, tag: 0, fid: 2, name, perm: 0o644, mode: 2 });
    await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  }
  const o = await h.ask({ type: T.open, tag: 5, fid: 1, mode: 0 });
  assert.equal(o.type, R.open);
  const first = await h.ask({ type: T.read, tag: 6, fid: 1, offset: 0n, count: 1 });
  // one byte of room is not enough for a whole entry
  assert.equal(first.type === R.read && first.data.length, 0);
  const all = await h.ask({ type: T.read, tag: 7, fid: 1, offset: 0n, count: 8192 });
  if (all.type !== R.read) throw new Error("expected Rread");
  // Each entry is its outer size, then that many bytes; walking them by
  // their own sizes consumes the whole listing exactly.
  let at = 0;
  let entries = 0;
  while (at < all.data.length) {
    const len = (all.data[at] as number) | ((all.data[at + 1] as number) << 8);
    at += 2 + len;
    entries += 1;
  }
  assert.equal(at, all.data.length);
  assert.equal(entries, 2);
  // An offset that is not the start of an entry is refused
  const mid = await h.ask({ type: T.read, tag: 8, fid: 1, offset: 3n, count: 8192 });
  assert.equal(mid.type, R.error);
});

test("Tremove clunks its fid whether or not the removal succeeds", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  const root = (await h.ask({ type: T.remove, tag: 1, fid: 1 })) as Msg;
  assert.equal(root.type, R.error);
  const gone = (await h.ask({ type: T.clunk, tag: 2, fid: 1 })) as Msg;
  assert.equal(ename(gone).startsWith("Bad file descriptor"), true);
});

test("a size header that cannot be a frame abandons an un-negotiated session", () => {
  // Before a version there is no session to answer in: the transport closes.
  const h1 = harness();
  assert.throws(() => h1.session.input(Uint8Array.of(0, 0, 0, 0)), /frame size 0 outside/);
  const h2 = harness();
  assert.throws(() => h2.session.input(Uint8Array.of(6, 0, 0, 0)), /frame size 6 outside/);
});

test("after negotiation an impossible size header is refused in band and the session survives", async () => {
  const h = harness();
  await h.version("9P2000+verbose", 8192);
  await h.attach(1);
  const le32 = (n: number): number[] => [
    n & 0xff,
    (n >>> 8) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 24) & 0xff,
  ];
  // Each bad header costs its own four bytes, and the session goes on.
  for (const size of [0, 6, 9000, 0xffff_ffff]) h.session.input(Uint8Array.of(...le32(size)));
  const refusals = h.stray.filter((m) => m.type === R.error && m.tag === NOTAG);
  assert.equal(refusals.length, 4, "each impossible header was refused once");
  for (const m of refusals) assert.match(ename(m), /^Invalid argument/);
  assert.match(ename(refusals[0] as Msg), /frame too small/);
  assert.match(ename(refusals[2] as Msg), /larger than negotiated msize/);
  const next = await h.ask({ type: T.stat, tag: 1, fid: 1 });
  assert.equal(next.type, R.stat, "the session survived");
});

test("a second Tversion releases every fid and starts the session over", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  await h.version();
  const gone = (await h.ask({ type: T.stat, tag: 1, fid: 1 })) as Msg;
  assert.equal(ename(gone).startsWith("Bad file descriptor"), true);
});

test("a second Tversion aborts a pending open and releases what it produced", async () => {
  const store = new MemFs({ now: () => 1_000 });
  const { node, letGo, closes } = gatedExclusive();
  store.graft("gated", node);
  const h = harness({ store, root: store.root });
  await h.version();
  await h.attach(1);
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gated"] });
  // The open is in flight (no waiter registered, so any reply lands in stray).
  h.session.input(encode({ type: T.open, tag: 5, fid: 2, mode: 0 } as Msg));
  await h.version();
  letGo();
  await tick();
  assert.equal(
    h.stray.find((m) => m.tag === 5),
    undefined,
    "no Ropen for the aborted request",
  );
  assert.equal(closes(), 1, "the handle the open produced was released");
  // The exclusive hold is gone: a fresh fid opens the same file.
  await h.attach(3);
  await h.ask({ type: T.walk, tag: 0, fid: 3, newfid: 4, wname: ["gated"] });
  const again = await h.ask({ type: T.open, tag: 0, fid: 4, mode: 0 });
  assert.equal(again.type, R.open);
});

test("a Tclunk that lands while its open is in flight releases what the open produced", async () => {
  const store = new MemFs({ now: () => 1_000 });
  const { node, letGo, closes } = gatedExclusive();
  store.graft("gated", node);
  const h = harness({ store, root: store.root });
  await h.version();
  await h.attach(1);
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gated"] });
  h.session.input(encode({ type: T.open, tag: 5, fid: 2, mode: 0 } as Msg));
  await h.ask({ type: T.clunk, tag: 6, fid: 2 });
  letGo();
  await tick();
  const refusal = h.stray.find((m) => m.tag === 5);
  assert.equal(refusal?.type, R.error, "the open is refused, not answered");
  // A plain session answers with the bare canonical literal.
  assert.match(ename(refusal as Msg), /^Bad file descriptor/);
  assert.equal(closes(), 1);
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 3, wname: ["gated"] });
  const again = await h.ask({ type: T.open, tag: 0, fid: 3, mode: 0 });
  assert.equal(again.type, R.open);
});

test("closing the session releases every open handle", async () => {
  const store = new MemFs({ now: () => 1_000 });
  const { node, letGo, closes } = gatedExclusive();
  store.graft("gated", node);
  const h = harness({ store, root: store.root });
  await h.version();
  await h.attach(1);
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gated"] });
  letGo();
  const open = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(open.type, R.open);
  h.session.close();
  await tick();
  assert.equal(closes(), 1);
});

test("an exclusive open is process-wide: a second session is refused until the first clunks", async () => {
  const store = new MemFs({ now: () => 1_000 });
  const { node, letGo } = gatedExclusive();
  store.graft("gated", node);
  const a = harness({ store, root: store.root });
  const b = harness({ store, root: store.root });
  for (const h of [a, b]) {
    await h.version();
    await h.attach(1);
    await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gated"] });
  }
  letGo();
  const held = await a.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(held.type, R.open);
  const busy = await b.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(busy.type === R.error && busy.ename.startsWith("Device or resource busy"), true);
  await a.ask({ type: T.clunk, tag: 0, fid: 2 });
  const freed = await b.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(freed.type, R.open, "the first session's clunk freed the file");
});

test("a malformed body is refused in band and the session survives", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  const stat = encode({ type: T.stat, tag: 9, fid: 1 });
  const padded = Uint8Array.from([...stat, 0]);
  const size = padded.length;
  for (let i = 0; i < 4; i++) padded[i] = (size >>> (8 * i)) & 0xff;
  h.session.input(padded);
  // The malformed frame is refused under its own tag, and the next
  // well-formed request is still answered: the session survived.
  const refusal = h.stray.find((m) => m.tag === 9);
  assert.match(ename(refusal as Msg), /^Invalid argument/);
  const next = await h.ask({ type: T.stat, tag: 10, fid: 1 });
  assert.equal(next.type, R.stat);
});

test("the .verbose subtree exists only for a verbose session and is reserved otherwise", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  const hidden = (await h.ask({
    type: T.walk,
    tag: 2,
    fid: 1,
    newfid: 2,
    wname: [".verbose"],
  })) as Msg;
  assert.equal(ename(hidden), "No such file or directory");
  const shadow = (await h.ask({
    type: T.create,
    tag: 3,
    fid: 1,
    name: ".verbose",
    perm: 0o644,
    mode: 2,
  })) as Msg;
  assert.equal(ename(shadow), "File exists");
  await h.version("9P2000+verbose");
  await h.attach(1);
  const shown = (await h.ask({
    type: T.walk,
    tag: 4,
    fid: 1,
    newfid: 3,
    wname: [".verbose", "blocks", "size"],
  })) as Msg;
  assert.equal(shown.type === R.walk && shown.wqid.length, 3);
  const o = await h.ask({ type: T.open, tag: 5, fid: 3, mode: 0 });
  if (o.type !== R.open) throw new Error(`expected Ropen, got ${ename(o)}`);
  const r = await h.ask({ type: T.read, tag: 6, fid: 3, offset: 0n, count: 64 });
  assert.equal(r.type === R.read && new TextDecoder().decode(r.data), "65536\n");
});

test("a file is sparse: a write 2 GiB out costs one block and a hole reads as zeros", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  await h.ask({ type: T.create, tag: 2, fid: 1, name: "big", perm: 0o644, mode: 2 });
  const far = 2 ** 31 + 5;
  await h.ask({ type: T.write, tag: 3, fid: 1, offset: BigInt(far), data: new Uint8Array([7]) });
  const s = await h.ask({ type: T.stat, tag: 4, fid: 1 });
  assert.equal(s.type === R.stat && s.stat.length, BigInt(far + 1));
  const hole = await h.ask({ type: T.read, tag: 5, fid: 1, offset: 0n, count: 16 });
  assert.equal(hole.type === R.read && hole.data.every((b) => b === 0), true);
  const byte = await h.ask({ type: T.read, tag: 6, fid: 1, offset: BigInt(far), count: 1 });
  assert.equal(byte.type === R.read && byte.data[0], 7);
  assert.equal(h.store.allocatedBlocks, 1);
});

test("a truncate to a petabyte is refused as too large, and removing a file frees its blocks", async () => {
  const h = harness();
  await h.version();
  await h.attach(1);
  await h.ask({ type: T.create, tag: 2, fid: 1, name: "f", perm: 0o644, mode: 2 });
  await h.ask({ type: T.write, tag: 3, fid: 1, offset: 0n, data: new Uint8Array(10) });
  assert.equal(h.store.allocatedBlocks, 1);
  const s = await h.ask({ type: T.stat, tag: 4, fid: 1 });
  if (s.type !== R.stat) throw new Error("expected Rstat");
  const tooBig = await h.ask({
    type: T.wstat,
    tag: 5,
    fid: 1,
    stat: { ...s.stat, length: 999_999_999_999_999n },
  });
  assert.equal(ename(tooBig), "File too large");
  const rm = await h.ask({ type: T.remove, tag: 6, fid: 1 });
  assert.equal(rm.type, R.remove);
  assert.equal(h.store.allocatedBlocks, 0);
});
