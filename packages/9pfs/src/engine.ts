// The 9P2000 session: feed it bytes, replies come out on send(). Sans-I/O —
// the engine never imports node:*, so the same session runs over stdio, TCP,
// or a WebSocket. The engine owns fids, permissions, DMEXCL bookkeeping,
// readdir encoding, flush, and the session FSM; the tree owns behavior.

import { Err, FsError } from "./errors.ts";
import {
  type MemFs,
  type Node,
  type OpenBits,
  type OpenFile,
  RootView,
  verboseTree,
} from "./fs.ts";
import {
  DMEXCL,
  decode,
  decodeWstat,
  IOHDRSZ,
  MAXMSIZE,
  MINMSIZE,
  type Msg,
  NOFID,
  NOTAG,
  OEXCL,
  ORCLOSE,
  ORDWR,
  OREAD,
  OTRUNC,
  OWRITE,
  opName,
  ProtoError,
  type Qid,
  R,
  type Stat,
  statBytes,
  T,
  VERSION,
  type Wstat,
} from "./proto.ts";

export type SessionOpts = {
  // The tree every session shares, and the memory store behind it (for the
  // .verbose/blocks accounting); the session serves a per-session root view.
  root: Node;
  store?: MemFs;
  maxMsize?: number;
  // A client may pipeline; beyond this many unanswered requests, further
  // ones are refused in band rather than allowed to pile up. Default 256.
  maxInflight?: number;
  // A session that cannot go on (a frame whose size header is impossible
  // before any version is negotiated) abandons the connection by throwing
  // out of input(); the transport closes it.
  send: (m: Msg) => void;
  onLog?: (e: unknown, ctx: string) => void;
};

// A fid's walked position: the chain of nodes from the root, so ".." can walk
// back up and rename/remove/wstat can find the containing directory.
type Step = { readonly name: string; readonly node: Node };

type Fid = {
  user: string;
  steps: readonly Step[];
  open: OpenFile | undefined;
  openMode: number; // the Topen/Tcreate access mode while open
  rclose: boolean;
};

const VERBOSE = `${VERSION}+verbose`;

// DMEXCL is a property of the file, not of a session: a grafted device tree
// is shared by every connection, so an exclusive open is held process-wide.
const excl = new WeakMap<Node, number>();

const MODEBITS = OREAD | OWRITE | ORDWR | OTRUNC | ORCLOSE | OEXCL;

const OACCESS = 3; // the two access-class bits: OREAD, OWRITE, ORDWR

const openBits = (mode: number): OpenBits | undefined => {
  if ((mode & ~MODEBITS) !== 0) return undefined;
  const access = mode & OACCESS;
  if (access === OACCESS) return undefined; // OREAD|OWRITE is not an access class
  return {
    read: access === OREAD || access === ORDWR,
    write: access === OWRITE || access === ORDWR,
    trunc: (mode & OTRUNC) !== 0,
  };
};

const can = (user: string, stat: Stat, want: "r" | "w" | "x"): boolean => {
  const shift = user === stat.uid ? 6 : user === stat.gid ? 3 : 0;
  const bit = want === "r" ? 4 : want === "w" ? 2 : 1;
  return ((stat.mode >> shift) & bit) !== 0;
};

const fidNode = (f: Fid): Node => (f.steps[f.steps.length - 1] as Step).node;
const fidParent = (f: Fid): Node | undefined =>
  f.steps.length >= 2 ? (f.steps[f.steps.length - 2] as Step).node : undefined;
const fidName = (f: Fid): string => (f.steps[f.steps.length - 1] as Step).name;

// Every Rerror goes through Session.err: the canonical v9fs literal always,
// the ': detail' tail only when the session negotiated 9P2000+verbose.

export class Session {
  private readonly send: (m: Msg) => void;
  private readonly log: (e: unknown, ctx: string) => void;

  private buf = new Uint8Array(0);
  private negotiated = false;
  private verbose = false;
  private readonly maxMsize: number;
  private msize: number;
  private readonly maxInflight: number;
  private readonly fids = new Map<number, Fid>();
  private readonly inflight = new Map<number, AbortController>();

  private readonly root: Node;
  // Built once, the first time a session negotiates verbose: qid paths must
  // stay stable for the life of the session.
  private overlay: Node | undefined;

  constructor(o: SessionOpts) {
    const store = o.store;
    this.root = store ? new RootView(o.root, () => this.overlayFor(store)) : o.root;
    this.send = o.send;
    this.log = o.onLog ?? (() => {});
    // A caller may cap a session below the protocol maximum, never above it.
    this.maxMsize = Math.max(MINMSIZE, Math.min(MAXMSIZE, o.maxMsize ?? MAXMSIZE));
    this.msize = this.maxMsize;
    this.maxInflight = Math.max(1, o.maxInflight ?? 256);
  }

  // err is the one Rerror path: canonical literal always, ': detail' tail
  // only under a session that negotiated 9P2000+verbose.
  private err(e: unknown, tag: number): Msg {
    let canon: string;
    let detail: string | undefined;
    let e_bare = false;
    if (e instanceof FsError) {
      canon = e.canon;
      detail = e.detail;
      e_bare = e.bare;
    } else {
      canon = "Input/output error";
      detail = e instanceof Error ? e.message : String(e);
    }
    // Before a version is negotiated there is no mode to consult, and the
    // detail is what tells a client which message was refused.
    const withDetail = !e_bare && (this.verbose || !this.negotiated) && detail;
    const ename = withDetail ? `${canon}: ${detail}` : canon;
    return { type: R.error, tag, ename };
  }

  // The .verbose subtree, built the first time a session negotiates the
  // verbose capability and kept: its qid paths must stay stable.
  private overlayFor(store: MemFs): Node | undefined {
    if (!this.verbose) return undefined;
    this.overlay ??= verboseTree(store);
    return this.overlay;
  }

  // ---- wire in ----

  input(bytes: Uint8Array): void {
    const merged = new Uint8Array(this.buf.length + bytes.length);
    merged.set(this.buf);
    merged.set(bytes, this.buf.length);
    this.buf = merged;
    for (;;) {
      if (this.buf.length < 4) return;
      const size = frameSize(this.buf);
      const limit = this.negotiated ? this.msize : MAXMSIZE;
      if (size < 7 || size > limit) {
        // Before a version is negotiated there is no session to answer in:
        // the connection is abandoned. After one, a size header that cannot
        // be a frame is refused in-band, costs its own four bytes, and the
        // session goes on.
        if (!this.negotiated) throw new Error(`frame size ${size} outside 7..${limit}`);
        const detail =
          size < 7
            ? `frame too small (frame_size=${size}, minimum=7)`
            : `message larger than negotiated msize (frame_size=${size}, msize=${limit})`;
        this.send(this.err(Err.badArg(detail), NOTAG));
        this.buf = this.buf.subarray(4);
        continue;
      }
      if (this.buf.length < size) return;
      const frame = this.buf.subarray(0, size);
      this.buf = this.buf.subarray(size);
      let m: Msg;
      try {
        m = decode(frame, this.negotiated ? this.msize : undefined);
      } catch (e) {
        // A well-framed message whose body is malformed is refused in-band:
        // Rerror, and the session survives. Only broken framing (size
        // headers) ends the session. The decoder says which canonical applies.
        const tag = (frame[5] as number) | ((frame[6] as number) << 8);
        const fe =
          e instanceof ProtoError
            ? new FsError(e.canon, e.message)
            : Err.badArg("malformed message body");
        this.send(this.err(fe, tag));
        continue;
      }
      this.dispatch(m);
    }
  }

  // A transport calls close when its connection ends: pending requests are
  // aborted and every fid is released — a use-allocation a dropped client
  // would otherwise hold forever, a measurement no one will read again.
  close(): void {
    for (const ac of this.inflight.values()) ac.abort();
    this.inflight.clear();
    const fids = [...this.fids.values()];
    this.fids.clear();
    for (const fid of fids) {
      fid.open?.abort?.();
      void this.releaseFid(fid).catch((e) => this.log(e, "close"));
    }
  }

  // ---- dispatch & replies ----

  private dispatch(m: Msg): void {
    // The session FSM: nothing but Tversion before Tversion.
    if (m.type !== T.version && !this.negotiated) {
      this.send(this.err(Err.badArg(`no version negotiated (op=${opName(m.type)})`), m.tag));
      return;
    }
    if (m.type !== T.version && m.tag === NOTAG) {
      // NOTAG says "no outstanding request": only the version handshake may use it.
      this.send(
        this.err(
          Err.badArg(`NOTAG reserved for Tversion (op=${opName(m.type)}, tag=NOTAG)`),
          m.tag,
        ),
      );
      return;
    }
    switch (m.type) {
      case T.version:
        this.onVersion(m);
        break;
      case T.auth:
        this.send(this.err(Err.noSys(`no authentication (op=Tauth, afid=${m.afid})`), m.tag));
        break;
      case T.attach:
        this.onAttach(m);
        break;
      case T.flush:
        this.onFlush(m);
        break;
      case T.walk:
        this.onWalk(m);
        break;
      case T.open:
        void this.run(m, (ac) => this.onOpen(m, ac.signal));
        break;
      case T.create:
        void this.run(m, () => this.onCreate(m));
        break;
      case T.read:
        void this.run(m, (ac) => this.onRead(m, ac.signal));
        break;
      case T.write:
        void this.run(m, () => this.onWrite(m));
        break;
      case T.clunk:
        void this.run(m, () => this.onClunk(m));
        break;
      case T.remove:
        this.onRemove(m);
        break;
      case T.stat:
        this.onStat(m);
        break;
      case T.wstat:
        this.onWstat(m);
        break;
      default:
        // Every request type has a case above; a reply type never reaches here.
        return;
    }
  }

  // run wraps an async handler with flush-aware reply suppression and error
  // mapping, so pipelined requests can be in flight together.
  private async run(m: Msg, f: (ac: AbortController) => Promise<Msg>): Promise<void> {
    if (this.inflight.size >= this.maxInflight) {
      this.send(this.err(Err.io(`too many requests in flight (op=${opName(m.type)})`), m.tag));
      return;
    }
    const ac = new AbortController();
    this.inflight.set(m.tag, ac);
    try {
      const reply = await f(ac);
      if (!ac.signal.aborted) this.send(reply);
    } catch (e) {
      if (!ac.signal.aborted) this.send(this.err(e, m.tag));
    } finally {
      this.inflight.delete(m.tag);
    }
  }

  // ---- the handlers ----

  private onVersion(m: { tag: number; msize: number; version: string }): void {
    if (m.tag !== NOTAG) {
      this.send(this.err(Err.badArg(`Tversion must use NOTAG (op=Tversion, tag=${m.tag})`), m.tag));
      return;
    }
    // A second Tversion resets the session: every fid is released and every
    // pending request is aborted first.
    for (const ac of this.inflight.values()) ac.abort();
    this.inflight.clear();
    for (const fid of this.fids.values()) {
      void this.releaseFid(fid).catch((e) => this.log(e, "reset"));
    }
    this.fids.clear();
    this.negotiated = false;
    this.verbose = false;
    // The version string is a base plus '+'-separated capabilities: the base
    // must be 9P2000 (a dotted extension downgrades to it), 'verbose' is
    // honored wherever it appears, and unknown capabilities are ignored.
    const [base, ...caps] = m.version.split("+");
    const baseOk = base === VERSION || base?.startsWith(`${VERSION}.`) === true;
    // A server may never answer with an msize above the client's offer, so
    // one below the minimum is refused outright rather than raised.
    if (baseOk && m.msize < MINMSIZE) {
      this.send(
        this.err(Err.badArg(`msize ${m.msize} below the minimum ${MINMSIZE} (op=Tversion)`), m.tag),
      );
      return;
    }
    const version = baseOk ? (caps.includes("verbose") ? VERBOSE : VERSION) : "unknown";
    const msize = version === "unknown" ? m.msize : Math.min(m.msize, this.maxMsize);
    if (version !== "unknown") {
      this.msize = msize;
      this.verbose = version === VERBOSE;
      this.negotiated = true;
    }
    this.send({ type: R.version, tag: NOTAG, msize, version });
  }

  private onAttach(m: { tag: number; fid: number; afid: number; uname: string }): void {
    if (this.fids.has(m.fid)) {
      this.send(this.err(Err.badArg(`fid ${m.fid} already bound (op=Tattach)`), m.tag));
      return;
    }
    if (m.afid !== NOFID) {
      this.send(this.err(Err.noSys(`no authentication (op=Tattach, afid=${m.afid})`), m.tag));
      return;
    }
    const user = m.uname === "" ? "none" : m.uname;
    const steps: Step[] = [{ name: "/", node: this.root }];
    this.fids.set(m.fid, { user, steps, open: undefined, openMode: 0, rclose: false });
    this.send({ type: R.attach, tag: m.tag, qid: this.root.stat.qid });
  }

  private onFlush(m: { tag: number; oldtag: number }): void {
    this.inflight.get(m.oldtag)?.abort();
    this.send({ type: R.flush, tag: m.tag });
  }

  private onWalk(m: { tag: number; fid: number; newfid: number; wname: readonly string[] }): void {
    const fid = this.fids.get(m.fid);
    if (!fid) {
      this.send(this.err(Err.badfd(`unknown fid ${m.fid} (op=Twalk)`), m.tag));
      return;
    }
    if (m.newfid === NOFID) {
      this.send(this.err(Err.badArg(`newfid cannot be NOFID (op=Twalk, newfid=NOFID)`), m.tag));
      return;
    }
    if (m.wname.length === 0) {
      if (m.newfid !== m.fid && this.fids.has(m.newfid)) {
        this.send(this.err(Err.badArg(`newfid ${m.newfid} already in use (op=Twalk)`), m.tag));
        return;
      }
      this.fids.set(m.newfid, { ...fid, steps: [...fid.steps] });
      this.send({ type: R.walk, tag: m.tag, wqid: [] });
      return;
    }
    let steps = [...fid.steps];
    const wqid: Qid[] = [];
    for (const name of m.wname) {
      if (name.includes("\0")) {
        this.send(this.err(Err.badChar(`embedded nul in wname (op=Twalk)`), m.tag));
        return;
      }
      if (name === "" || name === "." || name.includes("/")) {
        // The detail names the offending component: the empty name, the
        // single dot, or the slash.
        const what = name === "" ? "empty wname" : "illegal wname";
        const which = name.includes("/") ? "/" : name;
        this.send(this.err(Err.badChar(`${what} (op=Twalk, wname=${which})`), m.tag));
        return;
      }
      if (name === "..") {
        // Dot-dot pops toward the root, and clamps at the root.
        if (steps.length > 1) steps = steps.slice(0, -1);
        const cur = steps[steps.length - 1] as Step;
        wqid.push(cur.node.stat.qid);
        continue;
      }
      const at = steps[steps.length - 1] as Step;
      if (!at.node.dir) {
        this.failWalk(wqid, m, Err.notDir("walk into a file"));
        return;
      }
      if (!can(fid.user, at.node.stat, "x")) {
        this.send(this.err(Err.perm(`walk through ${at.node.stat.name}`), m.tag));
        return;
      }
      const node = at.node.dir.lookup(name);
      if (!node) {
        this.failWalk(wqid, m, Err.noExist(`walk: ${name}`));
        return;
      }
      steps.push({ name, node });
      wqid.push(node.stat.qid);
    }
    if (m.newfid !== m.fid && this.fids.has(m.newfid)) {
      this.send(this.err(Err.badArg(`newfid ${m.newfid} already in use (op=Twalk)`), m.tag));
      return;
    }
    this.fids.set(m.newfid, { user: fid.user, steps, open: undefined, openMode: 0, rclose: false });
    this.send({ type: R.walk, tag: m.tag, wqid });
  }

  // A walk that stops partway answers with the qids that resolved (newfid
  // stays unbound); one that fails on the first name is a plain Rerror.
  private failWalk(wqid: readonly Qid[], m: { tag: number }, e: FsError): void {
    if (wqid.length === 0) {
      this.send(this.err(e, m.tag));
      return;
    }
    this.send({ type: R.walk, tag: m.tag, wqid: [...wqid] });
  }

  private async onOpen(
    m: { tag: number; fid: number; mode: number },
    signal: AbortSignal,
  ): Promise<Msg> {
    const fid = this.fids.get(m.fid);
    if (!fid) throw Err.badfd(`unknown fid ${m.fid} (op=Topen)`);
    if (fid.open) throw Err.badfd(`fid ${m.fid} already open (op=Topen, state=open)`);
    const bits = openBits(m.mode);
    if (!bits) throw Err.badArg(`open mode 0x${m.mode.toString(16)} (op=Topen)`);
    const node = fidNode(fid);
    if (node.dir) {
      if (bits.write) throw Err.isDir("a directory opens read-only");
      if (bits.trunc) throw Err.isDir("OTRUNC on a directory");
      if ((m.mode & ORCLOSE) !== 0) throw Err.isDir("ORCLOSE on a directory");
    }
    const denied = (how: string): FsError =>
      node.pinned ? Err.pinned("Permission denied") : Err.perm(`open ${node.stat.name} for ${how}`);
    if (bits.read && !can(fid.user, node.stat, "r")) throw denied("read");
    if (bits.write && !can(fid.user, node.stat, "w")) throw denied("write");
    if ((m.mode & ORCLOSE) !== 0) {
      const parent = fidParent(fid);
      if (parent && !can(fid.user, parent.stat, "w"))
        throw Err.perm(`ORCLOSE needs write on ${parent.stat.name}`);
    }
    if ((node.stat.mode & DMEXCL) !== 0) {
      const held = excl.get(node) ?? 0;
      if (held > 0) throw Err.inUse(`exclusive open of ${node.stat.name}`);
      excl.set(node, held + 1);
    }
    signal.throwIfAborted();
    let file: OpenFile;
    try {
      file = await node.open(bits);
    } catch (e) {
      this.unhold(node);
      throw e;
    }
    if (signal.aborted) {
      void file.close().catch((e) => this.log(e, "open abort"));
      this.unhold(node);
      throw Err.io("interrupted");
    }
    // The fid may have been clunked while the open was in flight: a handle
    // installed on it now would be unreachable, so release it instead.
    if (this.fids.get(m.fid) !== fid) {
      void file.close().catch((e) => this.log(e, "open clunked"));
      this.unhold(node);
      throw Err.badfd(`fid ${m.fid} clunked during open (op=Topen)`);
    }
    fid.open = file;
    fid.openMode = m.mode;
    fid.rclose = (m.mode & ORCLOSE) !== 0;
    return {
      type: R.open,
      tag: m.tag,
      qid: node.stat.qid,
      iounit: Math.max(0, this.msize - IOHDRSZ),
    };
  }

  private async onCreate(m: {
    tag: number;
    fid: number;
    name: string;
    perm: number;
    mode: number;
  }): Promise<Msg> {
    const fid = this.fids.get(m.fid);
    if (!fid) throw Err.badfd(`unknown fid ${m.fid} (op=Tcreate)`);
    const dir = fidNode(fid);
    if (!dir.dir) throw Err.notDir(`fid ${m.fid} is a regular file (op=Tcreate)`);
    // Tcreate turns its fid into the new file, so the fid must not be open:
    // a client creating inside a directory it holds open clones a fresh fid
    // to that directory first, as the Plan 9 kernel's namec does.
    if (fid.open) throw Err.badfd(`fid ${m.fid} already open (op=Tcreate, state=open)`);
    const bits = openBits(m.mode);
    if (!bits) throw Err.badArg(`open mode 0x${m.mode.toString(16)} (op=Tcreate)`);
    if (!can(fid.user, dir.stat, "w")) {
      throw dir.pinned ? Err.pinned("Permission denied") : Err.perm(`create in ${dir.stat.name}`);
    }
    const node = dir.dir.create(m.name, m.perm);
    node.stat.uid = fid.user;
    node.stat.gid = fid.user;
    node.stat.muid = fid.user;
    if ((m.perm & DMEXCL) !== 0) excl.set(node, 1);
    try {
      fid.open = await node.open(bits);
    } catch (e) {
      this.unhold(node);
      // The create succeeded but the open failed: unlink what was made.
      dir.dir.remove(m.name);
      throw e;
    }
    fid.steps = [...fid.steps, { name: m.name, node }];
    fid.openMode = m.mode;
    fid.rclose = (m.mode & ORCLOSE) !== 0;
    return {
      type: R.create,
      tag: m.tag,
      qid: node.stat.qid,
      iounit: Math.max(0, this.msize - IOHDRSZ),
    };
  }

  private async onRead(
    m: { tag: number; fid: number; offset: bigint; count: number },
    signal: AbortSignal,
  ): Promise<Msg> {
    if (m.offset > 0x7fff_ffff_ffff_ffffn)
      throw Err.badArg(`offset out of range (op=Tread, offset=${m.offset})`);
    const fid = this.fids.get(m.fid);
    if (!fid) throw Err.badfd(`unknown fid ${m.fid} (op=Tread)`);
    if (!fid.open) throw Err.badfd(`fid ${m.fid} not open (op=Tread, state=walked)`);
    if ((fid.openMode & OACCESS) === OWRITE)
      throw Err.badfd(`fid ${m.fid} was opened write-only (op=Tread, mode=write-only)`);
    const node = fidNode(fid);
    const count = Math.min(m.count, Math.max(0, this.msize - IOHDRSZ));
    if (node.dir) {
      return { type: R.read, tag: m.tag, data: this.readdir(node, m.offset, count) };
    }
    const data = await fid.open?.read(m.offset, count, signal);
    if (!data || data.length > count) throw Err.io("read beyond count");
    return { type: R.read, tag: m.tag, data };
  }

  // A directory read serves a listing rebuilt at each read, so removes and
  // creates between paginated reads are seen, and the offset must land on an
  // entry boundary of the listing as it stands now.
  private readdir(node: Node, off: bigint, count: number): Uint8Array {
    const dir = node.dir;
    if (!dir) throw Err.notDir("readdir on a file");
    const stats = dir.children().map((c) => statBytes(c.stat));
    const bounds = new Set<number>();
    let at = 0;
    for (const s of stats) {
      bounds.add(at);
      at += s.length;
    }
    bounds.add(at);
    const o = Number(off);
    if (o < 0 || o > at) throw Err.badArg(`directory offset ${off}`);
    if (!bounds.has(o)) throw Err.badArg(`directory offset ${off} not on an entry boundary`);
    const out: Uint8Array[] = [];
    let total = 0;
    let n = 0;
    for (const s of stats) {
      if (n < o) {
        n += s.length;
        continue;
      }
      if (total + s.length > count) break;
      out.push(s);
      total += s.length;
      n += s.length;
    }
    const data = new Uint8Array(total);
    let p = 0;
    for (const s of out) {
      data.set(s, p);
      p += s.length;
    }
    return data;
  }

  private async onWrite(m: {
    tag: number;
    fid: number;
    offset: bigint;
    data: Uint8Array;
  }): Promise<Msg> {
    if (m.offset > 0x7fff_ffff_ffff_ffffn)
      throw Err.badArg(`offset out of range (op=Twrite, offset=${m.offset})`);
    const fid = this.fids.get(m.fid);
    if (!fid) throw Err.badfd(`unknown fid ${m.fid} (op=Twrite)`);
    if (!fid.open) throw Err.badfd(`fid ${m.fid} not open (op=Twrite, state=walked)`);
    if ((fid.openMode & OACCESS) === OREAD)
      throw Err.badfd(`fid ${m.fid} was opened read-only (op=Twrite, mode=read-only)`);
    const node = fidNode(fid);
    if (node.dir) throw Err.isDir("write to a directory");
    if (m.data.length > Math.max(0, this.msize - IOHDRSZ))
      throw Err.toobig(`write of ${m.data.length} bytes over the msize`);
    const n = await fid.open?.write(m.offset, m.data);
    if (n === undefined || n < 0) throw Err.io("write failed");
    return { type: R.write, tag: m.tag, count: n };
  }

  private async onClunk(m: { tag: number; fid: number }): Promise<Msg> {
    const fid = this.fids.get(m.fid);
    if (!fid) throw Err.badfd(`unknown fid ${m.fid} (op=Tclunk)`);
    this.fids.delete(m.fid);
    await this.releaseFid(fid);
    return { type: R.clunk, tag: m.tag };
  }

  private async releaseFid(fid: Fid): Promise<void> {
    if (fid.open) {
      await fid.open.close().catch((e) => this.log(e, "close"));
      this.unhold(fidNode(fid));
    }
    if (fid.rclose) {
      const parent = fidParent(fid);
      const name = fidName(fid);
      parent?.dir?.remove(name);
    }
  }

  private unhold(node: Node): void {
    if (!(node.stat.mode & DMEXCL) && !excl.has(node)) return;
    const held = (excl.get(node) ?? 1) - 1;
    if (held <= 0) excl.delete(node);
    else excl.set(node, held);
  }

  private onRemove(m: { tag: number; fid: number }): void {
    const fid = this.fids.get(m.fid);
    if (!fid) {
      this.send(this.err(Err.badfd(`unknown fid ${m.fid} (op=Tremove)`), m.tag));
      return;
    }
    // Tremove clunks the fid whether the removal succeeds or fails.
    this.fids.delete(m.fid);
    void this.releaseFid(fid).catch((e) => this.log(e, "remove"));
    const parent = fidParent(fid);
    if (!parent?.dir) {
      this.send(this.err(Err.perm("remove of the root"), m.tag));
      return;
    }
    try {
      if (!can(fid.user, parent.stat, "w")) {
        throw parent.pinned
          ? Err.pinned("Permission denied")
          : Err.perm(`remove in ${parent.stat.name}`);
      }
      parent.dir.remove(fidName(fid));
      this.send({ type: R.remove, tag: m.tag });
    } catch (e) {
      this.send(this.err(e, m.tag));
    }
  }

  private onStat(m: { tag: number; fid: number }): void {
    const fid = this.fids.get(m.fid);
    if (!fid) {
      this.send(this.err(Err.badfd(`unknown fid ${m.fid} (op=Tstat)`), m.tag));
      return;
    }
    this.send({ type: R.stat, tag: m.tag, stat: { ...fidNode(fid).stat } });
  }

  private onWstat(m: { tag: number; fid: number; stat: Stat }): void {
    const fid = this.fids.get(m.fid);
    if (!fid) {
      this.send(this.err(Err.badfd(`unknown fid ${m.fid} (op=Twstat)`), m.tag));
      return;
    }
    const w = decodeWstat(m.stat);
    try {
      const touched = Object.keys(w).length > 0;
      if (touched && fid.user !== fidNode(fid).stat.uid)
        throw Err.perm(`wstat by ${fid.user} of ${fidNode(fid).stat.uid}'s file`);
      if (w.name !== undefined) {
        const parent = fidParent(fid);
        if (!parent?.dir) throw Err.perm("rename of the root");
        parent.dir.rename(fidName(fid), w.name);
        fid.steps = [...fid.steps.slice(0, -1), { name: w.name, node: fidNode(fid) }];
      }
      const rest: Wstat = { ...w };
      delete rest.name;
      if (Object.keys(rest).length > 0) fidNode(fid).wstat(rest);
      this.send({ type: R.wstat, tag: m.tag });
    } catch (e) {
      this.send(this.err(e, m.tag));
    }
  }
}

const frameSize = (b: Uint8Array): number =>
  ((b[0] as number) |
    ((b[1] as number) << 8) |
    ((b[2] as number) << 16) |
    ((b[3] as number) * 0x1_00_00_00)) >>>
  0;
