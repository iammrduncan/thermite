// 9P2000 wire codec, Sans-I/O: encode(Msg) -> bytes, decode(bytes) -> Msg.
// Every decode is strict — a frame that is malformed in any way (short body,
// trailing bytes, invalid UTF-8, an oversized string that overruns the frame)
// throws ProtoError and the session is the caller's to end. The conformance
// corpus grades exactly this, so nothing here is lenient by accident.

export const NOTAG = 0xffff;
export const NOFID = 0xffffffff;
export const MAXWELEM = 16;
export const VERSION = "9P2000";
export const IOHDRSZ = 24;
// The largest msize a session will agree to, and the v9fs minimum: below it
// an msize cannot frame even a 16-qid Rwalk.
export const MAXMSIZE = 1 << 20;
export const MINMSIZE = 4096;

export const QTDIR = 0x80;
export const QTAPPEND = 0x40;
export const QTEXCL = 0x20;
export const QTMOUNT = 0x10;
export const QTAUTH = 0x08;
export const QTTMP = 0x04;

export const DMDIR = 0x80000000;
export const DMAPPEND = 0x40000000;
export const DMEXCL = 0x20000000;
export const DMTMP = 0x04000000;
export const DMREAD = 0o4;
export const DMWRITE = 0o2;
export const DMEXEC = 0o1;
export const DMPERM = 0o777;

export const OREAD = 0x0;
export const OWRITE = 0x1;
export const ORDWR = 0x2;
export const OTRUNC = 0x10;
export const ORCLOSE = 0x40;
export const OEXCL = 0x1000;

// Message types, by the 9P2000 numbering: each even type is a request, the
// type after it its reply, and 106 (Terror) is the illegal placeholder.
export const T = {
  version: 100,
  auth: 102,
  attach: 104,
  flush: 108,
  walk: 110,
  open: 112,
  create: 114,
  read: 116,
  write: 118,
  clunk: 120,
  remove: 122,
  stat: 124,
  wstat: 126,
} as const;

export const R = {
  version: 101,
  auth: 103,
  attach: 105,
  error: 107,
  flush: 109,
  walk: 111,
  open: 113,
  create: 115,
  read: 117,
  write: 119,
  clunk: 121,
  remove: 123,
  stat: 125,
  wstat: 127,
} as const;

export type Qid = { readonly path: bigint; readonly vers: number; readonly type: number };

export type Stat = {
  type: number;
  dev: number;
  qid: Qid;
  mode: number;
  atime: number;
  mtime: number;
  length: bigint;
  name: string;
  uid: string;
  gid: string;
  muid: string;
};

// The wstat sentinels (stat(5)) are resolved by decodeWstat: absent fields are undefined.
export type Wstat = {
  mode?: number;
  atime?: number;
  mtime?: number;
  length?: bigint;
  name?: string;
  uid?: string;
  gid?: string;
  muid?: string;
};

export type Msg =
  | { type: 100; tag: number; msize: number; version: string }
  | { type: 101; tag: number; msize: number; version: string }
  | { type: 102; tag: number; afid: number; uname: string; aname: string }
  | { type: 103; tag: number; aqid: Qid }
  | { type: 104; tag: number; fid: number; afid: number; uname: string; aname: string }
  | { type: 105; tag: number; qid: Qid }
  | { type: 107; tag: number; ename: string }
  | { type: 108; tag: number; oldtag: number }
  | { type: 109; tag: number }
  | {
      type: 110;
      tag: number;
      fid: number;
      newfid: number;
      wname: readonly string[];
    }
  | { type: 111; tag: number; wqid: readonly Qid[] }
  | { type: 112; tag: number; fid: number; mode: number }
  | { type: 113; tag: number; qid: Qid; iounit: number }
  | { type: 114; tag: number; fid: number; name: string; perm: number; mode: number }
  | { type: 115; tag: number; qid: Qid; iounit: number }
  | { type: 116; tag: number; fid: number; offset: bigint; count: number }
  | { type: 117; tag: number; data: Uint8Array }
  | { type: 118; tag: number; fid: number; offset: bigint; data: Uint8Array }
  | { type: 119; tag: number; count: number }
  | { type: 120; tag: number; fid: number }
  | { type: 121; tag: number }
  | { type: 122; tag: number; fid: number }
  | { type: 123; tag: number }
  | { type: 124; tag: number; fid: number }
  | { type: 125; tag: number; stat: Stat }
  | { type: 126; tag: number; fid: number; stat: Stat }
  | { type: 127; tag: number };

// A decode failure carries the canonical error it maps to: a body that runs
// out mid-field is an i/o error, a well-framed body with the wrong shape is
// an invalid argument.
// The wire name of a message type, for error details.
export const opName = (type: number): string =>
  (
    ({
      100: "Tversion",
      101: "Rversion",
      102: "Tauth",
      103: "Rauth",
      104: "Tattach",
      105: "Rattach",
      106: "Terror",
      107: "Rerror",
      108: "Tflush",
      109: "Rflush",
      110: "Twalk",
      111: "Rwalk",
      112: "Topen",
      113: "Ropen",
      114: "Tcreate",
      115: "Rcreate",
      116: "Tread",
      117: "Rread",
      118: "Twrite",
      119: "Rwrite",
      120: "Tclunk",
      121: "Rclunk",
      122: "Tremove",
      123: "Rremove",
      124: "Tstat",
      125: "Rstat",
      126: "Twstat",
      127: "Rwstat",
    }) as Record<number, string>
  )[type] ?? `type ${type}`;

export class ProtoError extends Error {
  readonly canon: string;
  constructor(detail: string, canon = "Invalid argument") {
    super(detail);
    this.name = "ProtoError";
    this.canon = canon;
  }
}

const EIO = "Input/output error";

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

const assert = (ok: boolean, detail: string, canon?: string): void => {
  if (!ok) throw new ProtoError(detail, canon);
};

// ---- strict decode ----

class Reader {
  private off = 0;
  op = "";
  private readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  get left(): number {
    return this.buf.length - this.off;
  }
  u8(): number {
    assert(this.left >= 1, "frame ends mid-field", EIO);
    const v = this.buf[this.off];
    this.off += 1;
    return v as number;
  }
  u16(): number {
    assert(this.left >= 2, "frame ends mid-field", EIO);
    const b = this.buf;
    const v = (b[this.off] as number) | ((b[this.off + 1] as number) << 8);
    this.off += 2;
    return v;
  }
  u32(): number {
    assert(this.left >= 4, "frame ends mid-field", EIO);
    const b = this.buf;
    const v =
      ((b[this.off] as number) |
        ((b[this.off + 1] as number) << 8) |
        ((b[this.off + 2] as number) << 16) |
        ((b[this.off + 3] as number) * 0x1_00_00_00)) >>>
      0;
    this.off += 4;
    return v;
  }
  u64(): bigint {
    const lo = BigInt(this.u32());
    const hi = BigInt(this.u32());
    return lo | (hi << 32n);
  }
  str(field: string): string {
    const n = this.u16();
    assert(this.left >= n, `${field} length overruns frame (op=${this.op}, field=${field})`, EIO);
    const bytes = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    try {
      return decoder.decode(bytes);
    } catch {
      throw new ProtoError(`invalid UTF-8 in ${field} (op=${this.op}, field=${field})`);
    }
  }
  bytes(n: number): Uint8Array {
    assert(this.left >= n, "data length overruns frame", EIO);
    const v = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  end(): void {
    assert(
      this.left === 0,
      `trailing bytes after ${this.op} body (op=${this.op}, extra=${this.left})`,
    );
  }
}

const qidOf = (r: Reader): Qid => ({ type: r.u8(), vers: r.u32(), path: r.u64() });

const readVersion = (r: Reader): { msize: number; version: string } => {
  const msize = r.u32();
  const version = r.str("version");
  r.end();
  return { msize, version };
};

// decode parses one whole frame. limit is the session's negotiated msize
// (absent before negotiation): a Twrite count above it is refused unread.
export function decode(frame: Uint8Array, limit?: number): Msg {
  assert(frame.length >= 7, "frame too short for a header");
  const size =
    ((frame[0] as number) |
      ((frame[1] as number) << 8) |
      ((frame[2] as number) << 16) |
      ((frame[3] as number) * 0x1_00_00_00)) >>>
    0;
  assert(size === frame.length, "size header disagrees with frame length");
  const r = new Reader(frame.subarray(7));
  r.op = opName(frame[4] as number);
  const tag = (frame[5] as number) | ((frame[6] as number) << 8);
  switch (frame[4] as number) {
    case T.version: {
      const { msize, version } = readVersion(r);
      return { type: 100, tag, msize, version };
    }
    case R.version: {
      const { msize, version } = readVersion(r);
      return { type: 101, tag, msize, version };
    }
    case T.auth: {
      const afid = r.u32();
      const uname = r.str("uname");
      const aname = r.str("aname");
      r.end();
      return { type: 102, tag, afid, uname, aname };
    }
    case R.auth: {
      const aqid = qidOf(r);
      r.end();
      return { type: 103, tag, aqid };
    }
    case T.attach: {
      const fid = r.u32();
      const afid = r.u32();
      const uname = r.str("uname");
      const aname = r.str("aname");
      r.end();
      return { type: 104, tag, fid, afid, uname, aname };
    }
    case R.attach: {
      const qid = qidOf(r);
      r.end();
      return { type: 105, tag, qid };
    }
    case R.error: {
      const ename = r.str("ename");
      r.end();
      return { type: 107, tag, ename };
    }
    case T.flush: {
      const oldtag = r.u16();
      r.end();
      return { type: 108, tag, oldtag };
    }
    case R.flush:
      r.end();
      return { type: 109, tag };
    case T.walk: {
      const fid = r.u32();
      const newfid = r.u32();
      const nwname = r.u16();
      assert(nwname <= MAXWELEM, `walk names=${nwname} max=${MAXWELEM} (op=Twalk)`);
      const wname: string[] = [];
      for (let i = 0; i < nwname; i++) wname.push(r.str("wname"));
      r.end();
      return { type: 110, tag, fid, newfid, wname };
    }
    case R.walk: {
      const nwqid = r.u16();
      const wqid: Qid[] = [];
      for (let i = 0; i < nwqid; i++) wqid.push(qidOf(r));
      r.end();
      return { type: 111, tag, wqid };
    }
    case T.open: {
      const fid = r.u32();
      const mode = r.u8();
      r.end();
      return { type: 112, tag, fid, mode };
    }
    case R.open: {
      const qid = qidOf(r);
      const iounit = r.u32();
      r.end();
      return { type: 113, tag, qid, iounit };
    }
    case T.create: {
      const fid = r.u32();
      const name = r.str("name");
      const perm = r.u32();
      const mode = r.u8();
      r.end();
      return { type: 114, tag, fid, name, perm, mode };
    }
    case R.create: {
      const qid = qidOf(r);
      const iounit = r.u32();
      r.end();
      return { type: 115, tag, qid, iounit };
    }
    case T.read: {
      const fid = r.u32();
      const offset = r.u64();
      const count = r.u32();
      assert(count <= 0x7fffffff, `count out of range (op=Tread, count=${count})`);
      r.end();
      return { type: 116, tag, fid, offset, count };
    }
    case R.read: {
      const count = r.u32();
      const data = r.bytes(count);
      r.end();
      return { type: 117, tag, data };
    }
    case T.write: {
      const fid = r.u32();
      const offset = r.u64();
      const count = r.u32();
      // An undeliverable count is refused before the body is consulted;
      // then fewer bytes than count claims is an overrun, more are trailing.
      const ceiling = limit ?? MAXMSIZE;
      assert(
        count <= ceiling,
        `write would exceed msize (op=Twrite, count=${count}, msize=${ceiling})`,
      );
      assert(count <= r.left, `write count overruns the body (op=Twrite, count=${count})`, EIO);
      const data = r.bytes(count);
      r.end();
      return { type: 118, tag, fid, offset, data };
    }
    case R.write: {
      const count = r.u32();
      r.end();
      return { type: 119, tag, count };
    }
    case T.clunk: {
      const fid = r.u32();
      r.end();
      return { type: 120, tag, fid };
    }
    case R.clunk:
      r.end();
      return { type: 121, tag };
    case T.remove: {
      const fid = r.u32();
      r.end();
      return { type: 122, tag, fid };
    }
    case R.remove:
      r.end();
      return { type: 123, tag };
    case T.stat: {
      const fid = r.u32();
      r.end();
      return { type: 124, tag, fid };
    }
    case R.stat: {
      const stat = readStat(r);
      r.end();
      return { type: 125, tag, stat };
    }
    case T.wstat: {
      const fid = r.u32();
      const stat = readStat(r);
      r.end();
      return { type: 126, tag, fid, stat };
    }
    case R.wstat:
      r.end();
      return { type: 127, tag };
    default:
      throw new ProtoError(`unknown message type ${frame[4] as number}`);
  }
}

// ---- encode ----

class Writer {
  private buf: number[] = [];
  raw(...bs: number[]): void {
    this.buf.push(...bs);
  }
  u8(v: number): void {
    this.buf.push(v & 0xff);
  }
  u16(v: number): void {
    this.buf.push(v & 0xff, (v >> 8) & 0xff);
  }
  u32(v: number): void {
    this.buf.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  }
  u64(v: bigint): void {
    let x = BigInt.asUintN(64, v);
    for (let i = 0; i < 8; i++) {
      this.buf.push(Number(x & 0xffn));
      x >>= 8n;
    }
  }
  str(s: string): void {
    const b = encoder.encode(s);
    assert(b.length <= 0xffff, "string longer than 65535 bytes");
    this.u16(b.length);
    this.buf.push(...b);
  }
  bytes(b: Uint8Array): void {
    for (const x of b) this.buf.push(x);
  }
  out(type: number, tag: number): Uint8Array {
    const body = this.buf;
    const size = body.length + 7;
    assert(size <= 0xffffffff, "message larger than a 9P size header");
    return Uint8Array.from([
      size & 0xff,
      (size >> 8) & 0xff,
      (size >> 16) & 0xff,
      (size >>> 24) & 0xff,
      type,
      tag & 0xff,
      (tag >> 8) & 0xff,
      ...body,
    ]);
  }
}

const w = (type: number, tag: number, f: (o: Writer) => void): Uint8Array => {
  const o = new Writer();
  f(o);
  return o.out(type, tag);
};

const putQid = (o: Writer, q: Qid): void => {
  o.u8(q.type);
  o.u32(q.vers);
  o.u64(q.path);
};

export const encode = (m: Msg): Uint8Array => {
  switch (m.type) {
    case 100:
    case 101:
      return w(m.type, m.tag, (o) => {
        o.u32(m.msize);
        o.str(m.version);
      });
    case 102:
      return w(m.type, m.tag, (o) => {
        o.u32(m.afid);
        o.str(m.uname);
        o.str(m.aname);
      });
    case 103:
      return w(m.type, m.tag, (o) => putQid(o, m.aqid));
    case 104:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        o.u32(m.afid);
        o.str(m.uname);
        o.str(m.aname);
      });
    case 105:
      return w(m.type, m.tag, (o) => putQid(o, m.qid));
    case 107:
      return w(m.type, m.tag, (o) => o.str(m.ename));
    case 108:
      return w(m.type, m.tag, (o) => o.u16(m.oldtag));
    case 109:
      return w(m.type, m.tag, () => {});
    case 110:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        o.u32(m.newfid);
        o.u16(m.wname.length);
        for (const n of m.wname) o.str(n);
      });
    case 111:
      return w(m.type, m.tag, (o) => {
        o.u16(m.wqid.length);
        for (const q of m.wqid) putQid(o, q);
      });
    case 112:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        o.u8(m.mode);
      });
    case 113:
    case 115:
      return w(m.type, m.tag, (o) => {
        putQid(o, m.qid);
        o.u32(m.iounit);
      });
    case 114:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        o.str(m.name);
        o.u32(m.perm);
        o.u8(m.mode);
      });
    case 116:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        o.u64(m.offset);
        o.u32(m.count);
      });
    case 117:
      return w(m.type, m.tag, (o) => {
        o.u32(m.data.length);
        o.bytes(m.data);
      });
    case 118:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        o.u64(m.offset);
        o.u32(m.data.length);
        o.bytes(m.data);
      });
    case 119:
      return w(m.type, m.tag, (o) => o.u32(m.count));
    case 120:
    case 122:
    case 124:
      return w(m.type, m.tag, (o) => o.u32(m.fid));
    case 121:
    case 123:
    case 127:
      return w(m.type, m.tag, () => {});
    case 125:
      return w(m.type, m.tag, (o) => {
        const b = statBytes(m.stat);
        o.u16(b.length); // the outer n[2]: the whole stat, inner size header included
        o.bytes(b);
      });
    case 126:
      return w(m.type, m.tag, (o) => {
        o.u32(m.fid);
        const b = statBytes(m.stat);
        o.u16(b.length);
        o.bytes(b);
      });
  }
};

// ---- stat ----

export const readStat = (r: Reader): Stat => {
  // The outer n[2] counts the whole stat including the inner size header;
  // the inner size[2] counts only the fields after it.
  const n = r.u16();
  assert(n >= 49, "stat size smaller than the fixed fields");
  const body = new Reader(r.bytes(n));
  const inner = body.u16();
  assert(inner === n - 2, "stat inner size disagrees with the outer size", EIO);
  const stat: Stat = {
    type: body.u16(),
    dev: body.u32(),
    qid: qidOf(body),
    mode: body.u32(),
    atime: body.u32(),
    mtime: body.u32(),
    length: body.u64(),
    name: body.str("name"),
    uid: body.str("uid"),
    gid: body.str("gid"),
    muid: body.str("muid"),
  };
  body.end();
  return stat;
};

const putStat = (o: Writer, s: Stat): void => {
  const nb = encoder.encode(s.name);
  const ub = encoder.encode(s.uid);
  const gb = encoder.encode(s.gid);
  const mb = encoder.encode(s.muid);
  const size = 47 + nb.length + ub.length + gb.length + mb.length;
  assert(size <= 0xffff, "stat larger than 65535 bytes");
  o.u16(size);
  o.u16(s.type);
  o.u32(s.dev);
  putQid(o, s.qid);
  o.u32(s.mode);
  o.u32(s.atime);
  o.u32(s.mtime);
  o.u64(s.length);
  o.str(s.name);
  o.str(s.uid);
  o.str(s.gid);
  o.str(s.muid);
};

// statBytes is the encoding used inside directory reads: the stat alone,
// without Rstat's n[2] prefix (that prefix is added by the reply, and its
// value is the same two bytes the stat starts with).
export const statBytes = (s: Stat): Uint8Array => {
  const o = new Writer();
  putStat(o, s);
  return o.out(0, 0).subarray(7);
};

// decodeWstat resolves the stat(5) sentinels: (u32)~0, (u64)~0 and the empty
// string mean "leave the field alone". Type, dev and the qid are never
// writable through Twstat and are ignored outright.
const N32 = 0xffffffff;
const N64 = 0xffff_ffff_ffff_ffffn;

export const decodeWstat = (s: Stat): Wstat => {
  const w: Wstat = {};
  if (s.mode !== N32) w.mode = s.mode;
  if (s.atime !== N32) w.atime = s.atime;
  if (s.mtime !== N32) w.mtime = s.mtime;
  if (s.length !== N64) w.length = s.length;
  if (s.name !== "") w.name = s.name;
  if (s.uid !== "") w.uid = s.uid;
  if (s.gid !== "") w.gid = s.gid;
  if (s.muid !== "") w.muid = s.muid;
  return w;
};

// The stat a Twstat sends to mean "don't touch": every writable field at its sentinel.
export const nullWstat = (): Stat => ({
  type: 0xffff,
  dev: 0xffffffff,
  qid: { path: N64, vers: 0xffffffff, type: 0xff },
  mode: N32,
  atime: N32,
  mtime: N32,
  length: N64,
  name: "",
  uid: "",
  gid: "",
  muid: "",
});
