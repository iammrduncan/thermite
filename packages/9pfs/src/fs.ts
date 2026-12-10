// The tree a 9P session walks: nodes with stats, dirs with children, opens
// with read/write/close. The engine owns the protocol (fids, permission
// checks, DMEXCL bookkeeping, readdir encoding); a node owns its behavior.
// The in-memory tree below is the whole writable surface the conformance
// corpus exercises; the thermite device tree composes the same interface
// around DevicePlugin probes.

import { Err, type FsError } from "./errors.ts";
import type { Stat, Wstat } from "./proto.ts";
import { DMAPPEND, DMDIR, DMEXCL, DMTMP, QTDIR } from "./proto.ts";

export type Now = () => number; // seconds

export type OpenBits = { read: boolean; write: boolean; trunc: boolean };

export interface OpenFile {
  readonly iounit: number;
  read(off: bigint, count: number, signal: AbortSignal): Promise<Uint8Array>;
  write(off: bigint, data: Uint8Array): Promise<number>;
  close(): Promise<void>;
  // Called when the connection is torn down rather than clunked, for a
  // handle that owns work the client is no longer there to see through.
  abort?(): void;
}

export interface DirOps {
  lookup(name: string): Node | undefined;
  children(): readonly Node[];
  create(name: string, perm: number): Node;
  remove(name: string): void;
  rename(name: string, to: string): void;
}

export interface Node {
  readonly stat: Stat;
  readonly dir: DirOps | undefined;
  open(bits: OpenBits): Promise<OpenFile>;
  wstat(w: Wstat): void;
  // Called when the last directory link to the node goes away, so a node
  // that holds resources (a file's blocks) can give them back.
  unlink?(): void;
  // A server-owned synthetic: readable, never writable, and its refusals
  // are the bare canonical strings.
  readonly pinned?: boolean;
}

// ---- shared helpers ----

export const checkName = (name: string): void => {
  if (name === "" || name === "." || name === "..")
    throw Err.badChar(`name ${JSON.stringify(name)}`);
  if (name.includes("/") || name.includes("\0")) throw Err.badChar(`name ${JSON.stringify(name)}`);
  for (const c of name) {
    if (c.charCodeAt(0) < 32 || c === "\x7f")
      throw Err.badChar(`control character in name ${JSON.stringify(name)}`);
  }
};

export const qidType = (mode: number): number => {
  let t = 0;
  if (mode & DMDIR) t |= QTDIR;
  if (mode & DMAPPEND) t |= 0x40;
  if (mode & DMEXCL) t |= 0x20;
  if (mode & DMTMP) t |= 0x04;
  return t;
};

const touch = (stat: Stat, now: number): void => {
  stat.atime = now;
  stat.mtime = now;
  stat.qid = { ...stat.qid, vers: (stat.qid.vers + 1) >>> 0 };
};

const wstatCommon = (stat: Stat, w: Wstat): void => {
  if (w.uid !== undefined) stat.uid = w.uid;
  if (w.gid !== undefined) stat.gid = w.gid;
  if (w.muid !== undefined) stat.muid = w.muid;
  if (w.atime !== undefined) stat.atime = w.atime;
  if (w.mtime !== undefined) stat.mtime = w.mtime;
};

// ---- the in-memory tree ----

// The whole memory tree will hold at most this many blocks of file data.
export const MAX_BLOCKS = 1 << 14;

export class MemFs {
  private nextPath = 1n;
  readonly now: Now;
  readonly root: Node;
  private usedBlocks = 0;

  // Block accounting, for the .verbose/blocks introspection files.
  get allocatedBlocks(): number {
    return this.usedBlocks;
  }
  get maximumBlocks(): number {
    return MAX_BLOCKS;
  }
  acquireBlock(): boolean {
    if (this.usedBlocks >= MAX_BLOCKS) return false;
    this.usedBlocks += 1;
    return true;
  }
  releaseBlock(): void {
    this.usedBlocks = Math.max(0, this.usedBlocks - 1);
  }

  constructor(opts: { now?: Now; uid?: string; gid?: string; mode?: number } = {}) {
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    const stat: Stat = {
      type: 0,
      dev: 0,
      qid: { path: ++this.nextPath, vers: 0, type: QTDIR },
      mode: DMDIR | (opts.mode ?? 0o777),
      atime: this.now(),
      mtime: this.now(),
      length: 0n,
      name: "/",
      uid: opts.uid ?? "adm",
      gid: opts.gid ?? "adm",
      muid: opts.uid ?? "adm",
    };
    this.root = new MemDir(stat, this);
  }

  newPath(): bigint {
    return ++this.nextPath;
  }

  // Mount a synthetic subtree (the thermite device tree) into this tree at
  // name under the root. Grafted directories are read-only by nature; any
  // writes go through the shared MemFs.
  graft(name: string, sub: Node): void {
    if (name === ".verbose") throw Err.exist("reserved synthetic name");
    (this.root as MemDir).graft(name, sub);
  }
}

class MemDir implements Node {
  readonly dir: DirOps = this;
  private readonly kids = new Map<string, Node>();
  readonly stat: Stat;
  private readonly fs: MemFs;
  constructor(stat: Stat, fs: MemFs) {
    this.stat = stat;
    this.fs = fs;
  }

  lookup(name: string): Node | undefined {
    return this.kids.get(name);
  }
  children(): readonly Node[] {
    return [...this.kids.values()];
  }
  create(name: string, perm: number): Node {
    checkName(name);
    if (this.kids.has(name)) throw Err.exist(name);
    // A new entry's read/write bits are ANDed with the parent directory's;
    // the execute bits pass through. Directories use the whole 0777 class.
    const mask = perm & DMDIR ? 0o777 : 0o666;
    const mode = (perm & (~mask | (this.stat.mode & mask))) >>> 0;
    const isDir = (mode & DMDIR) !== 0;
    const stat: Stat = {
      type: 0,
      dev: 0,
      qid: { path: this.fs.newPath(), vers: 0, type: qidType(mode) },
      mode,
      atime: this.fs.now(),
      mtime: this.fs.now(),
      length: 0n,
      name,
      uid: this.stat.uid,
      gid: this.stat.gid,
      muid: this.stat.uid,
    };
    const node: Node = isDir ? new MemDir(stat, this.fs) : new MemFile(stat, this.fs);
    this.kids.set(name, node);
    touch(this.stat, this.fs.now());
    return node;
  }
  remove(name: string): void {
    const node = this.kids.get(name);
    if (!node) throw Err.noExist(`remove: ${name}`);
    if (node.dir && node.dir.children().length > 0) throw Err.notEmpty(`remove: ${name}`);
    this.kids.delete(name);
    node.unlink?.();
    touch(this.stat, this.fs.now());
  }
  // A grafted subtree: present for walks, never for create or unlink.
  graft(name: string, sub: Node): void {
    checkName(name);
    if (this.kids.has(name)) throw Err.exist(`a graft collides with ${name}`);
    this.kids.set(name, sub);
    touch(this.stat, this.fs.now());
  }
  rename(name: string, to: string): void {
    if (to === name) return;
    checkName(to);
    const node = this.kids.get(name);
    if (!node) throw Err.noExist(`rename: ${name}`);
    if (this.kids.has(to)) throw Err.exist(`rename onto ${to}`);
    this.kids.delete(name);
    node.stat.name = to;
    this.kids.set(to, node);
    touch(this.stat, this.fs.now());
  }
  async open(): Promise<OpenFile> {
    // Directory reads are served by the engine; opening a dir is only refused
    // when the engine asks for write bits, which it checks before calling.
    return {
      iounit: 0,
      async read(): Promise<Uint8Array> {
        throw Err.isDir("read of a directory handle");
      },
      async write(): Promise<number> {
        throw Err.isDir("write of a directory handle");
      },
      async close(): Promise<void> {},
    };
  }
  wstat(w: Wstat): void {
    if (w.length !== undefined && w.length !== this.stat.length)
      throw Err.isDir("length of a directory");
    wstatCommon(this.stat, w);
    if (w.mode !== undefined) {
      if ((w.mode & DMDIR) === 0) throw Err.isDir("a directory must stay a directory");
      this.stat.mode = ((w.mode & ~DMDIR) >>> 0) | DMDIR;
    }
  }
}

// A file's data is held in sparse blocks, so a write 2 GiB out costs one
// block and a hole reads as zeros; the length is kept apart from the blocks.
const BLOCK = 1 << 16;
const MAX_FILE_SIZE = 1n << 40n;

class MemFile implements Node {
  readonly dir = undefined;
  private readonly blocks = new Map<number, Uint8Array>();
  private len = 0n;
  readonly stat: Stat;
  private readonly fs: MemFs;
  constructor(stat: Stat, fs: MemFs) {
    this.stat = stat;
    this.fs = fs;
  }

  private blockAt(i: number): Uint8Array {
    let b = this.blocks.get(i);
    if (!b) {
      if (!this.fs.acquireBlock()) throw Err.noSpace("the file store is full");
      b = new Uint8Array(BLOCK);
      this.blocks.set(i, b);
    }
    return b;
  }

  private dropBlock(i: number): void {
    if (this.blocks.delete(i)) this.fs.releaseBlock();
  }

  private readAt(off: number, count: number): Uint8Array {
    const end = Math.min(off + count, Number(this.len));
    if (off >= end) return new Uint8Array(0);
    const out = new Uint8Array(end - off);
    let at = off;
    while (at < end) {
      const bi = Math.floor(at / BLOCK);
      const inBlock = at - bi * BLOCK;
      const n = Math.min(BLOCK - inBlock, end - at);
      const b = this.blocks.get(bi);
      if (b) out.set(b.subarray(inBlock, inBlock + n), at - off);
      at += n;
    }
    return out;
  }

  private writeAt(at: number, data: Uint8Array): void {
    let from = 0;
    while (from < data.length) {
      const bi = Math.floor(at / BLOCK);
      const inBlock = at - bi * BLOCK;
      const n = Math.min(BLOCK - inBlock, data.length - from);
      this.blockAt(bi).set(data.subarray(from, from + n), inBlock);
      at += n;
      from += n;
    }
    if (BigInt(at) > this.len) {
      this.len = BigInt(at);
      this.stat.length = this.len;
    }
  }

  private truncate(n: bigint): void {
    if (n > MAX_FILE_SIZE) throw Err.toobig(`length ${n} above ${MAX_FILE_SIZE}`);
    if (n === this.len) return;
    const keep = Math.ceil(Number(n) / BLOCK);
    for (const bi of [...this.blocks.keys()]) if (bi >= keep) this.dropBlock(bi);
    const tail = Number(n % BigInt(BLOCK));
    const last = this.blocks.get(keep - 1);
    if (last && tail !== 0 && n < this.len) last.fill(0, tail);
    if (n === 0n) for (const bi of [...this.blocks.keys()]) this.dropBlock(bi);
    this.len = n;
    this.stat.length = n;
    touch(this.stat, this.fs.now());
  }

  // Blocks are released when the file is unlinked; a fid still holding the
  // file open keeps reading what it has already buffered.
  unlink(): void {
    for (const bi of [...this.blocks.keys()]) this.dropBlock(bi);
  }
  async open(bits: OpenBits): Promise<OpenFile> {
    const file = this;
    const fs = this.fs;
    if (bits.trunc && this.len > 0n) {
      for (const bi of [...this.blocks.keys()]) this.dropBlock(bi);
      this.len = 0n;
      this.stat.length = 0n;
      touch(this.stat, fs.now());
    }
    return {
      iounit: 0,
      async read(off, count, signal): Promise<Uint8Array> {
        signal.throwIfAborted();
        if (off > MAX_FILE_SIZE) throw Err.badArg(`read offset ${off}`);
        return file.readAt(Number(off), count);
      },
      async write(off, data): Promise<number> {
        const at = (file.stat.mode & DMAPPEND) !== 0 ? Number(file.len) : Number(off);
        if (at < 0) throw Err.negOff(`write offset ${at}`);
        if (BigInt(at + data.length) > MAX_FILE_SIZE)
          throw Err.toobig("write beyond the file size limit");
        file.writeAt(at, data);
        touch(file.stat, fs.now());
        return data.length;
      },
      async close(): Promise<void> {},
    };
  }
  wstat(w: Wstat): void {
    if (w.length !== undefined) {
      if (w.length < 0n) throw Err.negOff(`wstat length ${w.length}`);
      this.truncate(w.length);
    }
    wstatCommon(this.stat, w);
    if (w.mode !== undefined) {
      if (w.mode & DMDIR) throw Err.isDir("a file must stay a file");
      this.stat.mode = w.mode >>> 0;
      this.stat.qid = { ...this.stat.qid, type: qidType(w.mode) };
      touch(this.stat, this.fs.now());
    }
  }
}

// ---- read-only view nodes ----

export class StaticFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  readonly pinned: boolean;
  private readonly bytes: () => Uint8Array;
  constructor(stat: Stat, bytes: () => Uint8Array, pinned = false) {
    this.stat = stat;
    this.bytes = bytes;
    this.pinned = pinned;
  }
  async open(): Promise<OpenFile> {
    const data = this.bytes();
    const refuse = (): FsError => this.refusal();
    return {
      iounit: 0,
      async read(off, count): Promise<Uint8Array> {
        const o = Number(off);
        if (o < 0 || o >= data.length) return new Uint8Array(0);
        return data.subarray(o, Math.min(o + count, data.length));
      },
      async write(): Promise<number> {
        throw refuse();
      },
      async close(): Promise<void> {},
    };
  }
  wstat(): void {
    throw this.refusal();
  }
  private refusal(): FsError {
    return this.pinned ? Err.pinned("Permission denied") : Err.perm("write to a read-only file");
  }
}

export class StaticDir implements Node {
  readonly dir: DirOps;
  readonly stat: Stat;
  readonly pinned: boolean;
  constructor(stat: Stat, entries: readonly Node[], pinned = false) {
    this.stat = stat;
    this.pinned = pinned;
    const refuse = (detail: string): FsError =>
      pinned ? Err.pinned("Permission denied") : Err.perm(detail);
    this.dir = {
      lookup: (name) => entries.find((e) => e.stat.name === name),
      children: () => entries,
      create: () => {
        throw refuse("create in a read-only directory");
      },
      remove: () => {
        throw refuse("remove from a read-only directory");
      },
      rename: () => {
        throw refuse("rename in a read-only directory");
      },
    };
  }
  async open(): Promise<OpenFile> {
    return {
      iounit: 0,
      async read(): Promise<Uint8Array> {
        throw Err.isDir("read of a directory handle");
      },
      async write(): Promise<number> {
        throw Err.isDir("write of a directory handle");
      },
      async close(): Promise<void> {},
    };
  }
  wstat(): void {
    throw this.pinned
      ? Err.pinned("Permission denied")
      : Err.perm("wstat on a read-only directory");
  }
}

export const VERSION_REPORT = "thermite-9pfs/0.1.0 styx/215";

// A session's view of the root: the shared tree, plus the server-owned
// .verbose subtree, which only a session that negotiated the verbose
// capability can walk.
const numberFile = (fs: MemFs, name: string, value: () => number): Node => {
  const stat: Stat = {
    type: 0,
    dev: 0,
    qid: { path: fs.newPath(), vers: 0, type: 0 },
    mode: 0o444,
    atime: fs.now(),
    mtime: fs.now(),
    length: 0n,
    name,
    uid: "adm",
    gid: "adm",
    muid: "adm",
  };
  return new StaticFile(stat, () => new TextEncoder().encode(`${value()}\n`), true);
};

export const verboseTree = (fs: MemFs): Node => {
  const mk = (name: string, entries: readonly Node[]): Node => {
    const stat: Stat = {
      type: 0,
      dev: 0,
      qid: { path: fs.newPath(), vers: 0, type: QTDIR },
      mode: DMDIR | 0o555,
      atime: fs.now(),
      mtime: fs.now(),
      length: 0n,
      name,
      uid: "adm",
      gid: "adm",
      muid: "adm",
    };
    return new StaticDir(stat, entries, true);
  };
  const blocks = mk("blocks", [
    numberFile(fs, "size", () => BLOCK),
    numberFile(fs, "allocated", () => fs.allocatedBlocks),
    numberFile(fs, "maximum", () => fs.maximumBlocks),
  ]);
  // The version report, shaped like an HTTP User-Agent: this implementation
  // and the protocol corpora it targets, with each corpus's tick.
  const version = new StaticFile(
    {
      type: 0,
      dev: 0,
      qid: { path: fs.newPath(), vers: 0, type: 0 },
      mode: 0o444,
      atime: fs.now(),
      mtime: fs.now(),
      length: 0n,
      name: "version",
      uid: "adm",
      gid: "adm",
      muid: "adm",
    },
    () => new TextEncoder().encode(`${VERSION_REPORT}\n`),
    true,
  );
  return mk(".verbose", [blocks, version]);
};

export class RootView implements Node {
  readonly stat: Stat;
  readonly dir: DirOps;
  private readonly shared: Node;
  private readonly overlay: () => Node | undefined;
  constructor(shared: Node, overlay: () => Node | undefined) {
    this.shared = shared;
    this.overlay = overlay;
    this.stat = shared.stat;
    this.dir = {
      lookup: (name) => {
        if (name === ".verbose") return this.overlay();
        return shared.dir?.lookup(name);
      },
      children: () => {
        const extra = overlay();
        return extra ? [...(shared.dir?.children() ?? []), extra] : (shared.dir?.children() ?? []);
      },
      create: (name, perm) => {
        if (name === ".verbose") throw Err.exist("reserved synthetic name");
        const made = shared.dir?.create(name, perm);
        if (!made) throw Err.noCreate("create at the root");
        return made;
      },
      remove: (name) => {
        if (name === ".verbose") throw Err.pinned("Permission denied");
        shared.dir?.remove(name);
      },
      rename: (name, to) => {
        if (name === ".verbose" || to === ".verbose") throw Err.pinned("Permission denied");
        shared.dir?.rename(name, to);
      },
    };
  }
  open(bits: OpenBits): Promise<OpenFile> {
    return this.shared.open(bits);
  }
  wstat(w: Wstat): void {
    this.shared.wstat(w);
  }
}
