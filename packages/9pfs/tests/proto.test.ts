import assert from "node:assert/strict";
import test from "node:test";
import {
  DMAPPEND,
  DMDIR,
  DMEXCL,
  decode,
  encode,
  type Msg,
  NOFID,
  NOTAG,
  nullWstat,
  opName,
  ProtoError,
  QTDIR,
  R,
  type Stat,
  statBytes,
  T,
} from "../src/proto.ts";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

const qid = { type: QTDIR, vers: 0, path: 2n };
const stat: Stat = {
  type: 0,
  dev: 0,
  qid,
  mode: (DMDIR | 0o755) >>> 0,
  atime: 1,
  mtime: 2,
  length: 0n,
  name: "dir",
  uid: "adm",
  gid: "adm",
  muid: "adm",
};

test("message numbering follows 9P2000: Terror is the illegal placeholder", () => {
  assert.equal(T.version, 100);
  assert.equal(R.version, 101);
  assert.equal(T.auth, 102);
  assert.equal(T.attach, 104);
  assert.equal(R.attach, 105);
  assert.equal(R.error, 107);
  assert.equal(T.flush, 108);
  assert.equal(R.flush, 109);
  assert.equal(T.walk, 110);
  assert.equal(R.wstat, 127);
  assert.equal(opName(R.error), "Rerror");
  assert.equal(opName(106), "Terror");
});

test("every message round-trips through encode and decode", () => {
  const msgs: readonly Msg[] = [
    { type: T.version, tag: NOTAG, msize: 8192, version: "9P2000" },
    { type: R.version, tag: NOTAG, msize: 8192, version: "9P2000+verbose" },
    { type: T.auth, tag: 1, afid: NOFID, uname: "cptaffe", aname: "" },
    { type: R.auth, tag: 1, aqid: qid },
    { type: T.attach, tag: 2, fid: 1, afid: NOFID, uname: "cptaffe", aname: "" },
    { type: R.attach, tag: 2, qid },
    { type: R.error, tag: 3, ename: "No such file or directory" },
    { type: T.flush, tag: 4, oldtag: 3 },
    { type: R.flush, tag: 4 },
    { type: T.walk, tag: 5, fid: 1, newfid: 2, wname: ["a", "b"] },
    { type: R.walk, tag: 5, wqid: [qid, { type: 0, vers: 1, path: 3n }] },
    { type: T.open, tag: 6, fid: 2, mode: 0 },
    { type: R.open, tag: 6, qid, iounit: 8168 },
    { type: T.create, tag: 7, fid: 2, name: "f", perm: 0o644, mode: 2 },
    { type: R.create, tag: 7, qid, iounit: 0 },
    { type: T.read, tag: 8, fid: 2, offset: 0n, count: 100 },
    { type: R.read, tag: 8, data: new Uint8Array([1, 2, 3]) },
    { type: T.write, tag: 9, fid: 2, offset: 4n, data: new Uint8Array([9]) },
    { type: R.write, tag: 9, count: 1 },
    { type: T.clunk, tag: 10, fid: 2 },
    { type: R.clunk, tag: 10 },
    { type: T.remove, tag: 11, fid: 2 },
    { type: R.remove, tag: 11 },
    { type: T.stat, tag: 12, fid: 1 },
    { type: R.stat, tag: 12, stat },
    { type: T.wstat, tag: 13, fid: 1, stat: nullWstat() },
    { type: R.wstat, tag: 13 },
  ];
  for (const m of msgs) {
    const wire = encode(m);
    assert.equal(wire.length, new DataView(wire.buffer).getUint32(0, true));
    assert.deepEqual(decode(wire), m, `round-trip of ${opName(m.type)}`);
  }
});

test("a qid is type, then version, then path, each little-endian", () => {
  const wire = encode({
    type: R.attach,
    tag: 1,
    qid: { type: 0x80, vers: 0x01020304, path: 0x0102030405060708n },
  });
  // size[4] type[1] tag[2], then the 13-byte qid
  assert.equal(hex(wire.subarray(7, 20)), "80" + "04030201" + "0807060504030201");
});

test("a stat is sized twice: the inner size counts the fields, the outer adds the header", () => {
  const body = statBytes(stat);
  const le16 = (b: Uint8Array, at: number): number => {
    assert.ok(at + 2 <= b.length);
    return (b[at] as number) | ((b[at + 1] as number) << 8);
  };
  const inner = le16(body, 0);
  assert.equal(inner, body.length - 2);
  assert.equal(inner, 47 + Buffer.byteLength("dir") + 3 + 3 + 3);
  const wire = encode({ type: R.stat, tag: 1, stat });
  // size[4] type[1] tag[2], then the outer n[2]
  const outer = le16(wire, 7);
  assert.equal(outer, body.length);
  assert.equal(outer, inner + 2);
  const back = decode(wire);
  if (back.type !== R.stat) throw new Error("expected an Rstat");
  assert.deepEqual(back.stat, stat);
});

test("a stat body with trailing bytes is refused, whatever carries it", () => {
  const msgs: readonly Msg[] = [
    { type: R.stat, tag: 1, stat },
    { type: T.wstat, tag: 2, fid: 1, stat: nullWstat() },
  ];
  for (const m of msgs) {
    const wire = encode(m);
    const padded = Uint8Array.from([...wire, 0]);
    for (let i = 0; i < 4; i++) padded[i] = ((wire.length + 1) >>> (8 * i)) & 0xff;
    assert.throws(
      () => decode(padded),
      (e: unknown) => e instanceof ProtoError,
      `trailing bytes after the stat of ${opName(m.type)}`,
    );
  }
});

test("the stat sentinels mean leave the field alone", () => {
  const n = nullWstat();
  assert.equal(n.mode, 0xffffffff);
  assert.equal(n.length, 0xffff_ffff_ffff_ffffn);
  const round = decode(encode({ type: T.wstat, tag: 1, fid: 1, stat: n }));
  if (round.type !== T.wstat) throw new Error("expected a Twstat");
  assert.equal(round.stat.name, "");
  assert.equal(round.stat.length, 0xffff_ffff_ffff_ffffn);
});

test("decode refuses trailing bytes, naming the message and the extra count", () => {
  const wire = encode({ type: T.stat, tag: 1, fid: 1 });
  const padded = Uint8Array.from([...wire, 0x42]);
  const size = padded.length;
  for (let i = 0; i < 4; i++) padded[i] = (size >>> (8 * i)) & 0xff;
  assert.throws(() => decode(padded), /trailing bytes after Tstat body \(op=Tstat, extra=1\)/);
});

test("decode refuses a body that runs out mid-field as an i/o error", () => {
  // Twalk claiming five names, with nothing after the count
  const frame = Buffer.from("110000006e020001000000020000000500", "hex");
  assert.throws(
    () => decode(new Uint8Array(frame)),
    (e: unknown) => {
      const err = e as { canon?: string };
      return err.canon === "Input/output error";
    },
  );
});

test("decode refuses invalid UTF-8, naming the field", () => {
  const frame = Buffer.from("1700000068010000000000ffffffff0400ff7573650000", "hex");
  assert.throws(
    () => decode(new Uint8Array(frame)),
    /invalid UTF-8 in uname \(op=Tattach, field=uname\)/,
  );
});

test("a Twrite count above the negotiated msize is refused before its body is read", () => {
  const count = 100_000;
  const frame = Buffer.alloc(7 + 16);
  frame.writeUInt32LE(frame.length, 0);
  frame[4] = T.write;
  frame.writeUInt32LE(count, 7 + 12);
  assert.throws(
    () => decode(new Uint8Array(frame), 8192),
    /write would exceed msize \(op=Twrite, count=100000, msize=8192\)/,
  );
});

test("mode flags encode as the high bits of a u32", () => {
  assert.equal(DMDIR, 0x80000000);
  assert.equal(DMAPPEND, 0x40000000);
  assert.equal(DMEXCL, 0x20000000);
});
