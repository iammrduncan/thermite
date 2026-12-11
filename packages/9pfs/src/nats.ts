// The NATS bus as a 9P tree: publish, subscribe, queue and request/reply as
// files, the way srv(4) makes a connection a file. A subject is one file
// name, dots and all — a 9P walk cannot tell a directory from the last
// component of one, so the tree stays flat where srv's is, and the walk does
// no globbing, so wildcards are names like any other:
//
//   /nats/pub/<subject>            write-only: each write publishes a message
//   /nats/sub/<subject>            open subscribes; each read blocks for the
//                                  next message, a stream file as /dev/mouse
//                                  is, '\n' ending each so cat streams lines;
//                                  clunk unsubscribes
//   /nats/queue/<group>/<subject>  as sub, in the queue group
//   /nats/req/<subject>            write the request, read the reply — the
//                                  measure idiom, the bus's request/reply
//
// The directories list nothing: core NATS has no registry of subjects, so
// `ls` is empty and every valid subject exists by construction. Delivery is
// at-most-once, as the bus is: a message published while no sub file is open
// is not seen, and a live stream cannot be rewound.

import { Err } from "./errors.ts";
import { type DirOps, type Node, type OpenFile, StaticDir } from "./fs.ts";
import { DMDIR, QTDIR, type Stat } from "./proto.ts";

// The client surface the tree needs, so tests can fake it and the server can
// adapt any client.
export type NatsSubscription = { unsubscribe(): void };
export interface NatsClient {
  publish(subject: string, data: Uint8Array): void;
  subscribe(
    subject: string,
    opts: { queue?: string; onMessage(data: Uint8Array): void },
  ): NatsSubscription;
  request(subject: string, data: Uint8Array, timeoutMs: number): Promise<Uint8Array>;
}

export type NatsTreeOptions = {
  // A request's timeout, in milliseconds. Default 5000.
  readonly requestTimeoutMs?: number;
};

// Nats qid paths come from a range above the device tree's (device.ts), so
// one server can graft both trees without two files sharing a qid.
let nextNatsPath = 0x2_0000_0000_0000n;

const statOf = (name: string, mode: number, type: number): Stat => ({
  type: 0,
  dev: 0,
  qid: { path: nextNatsPath++, vers: 0, type },
  mode,
  atime: 0,
  mtime: 0,
  length: 0n,
  name,
  uid: "thermite",
  gid: "thermite",
  muid: "thermite",
});

// A subject is valid as NATS sees one: tokens between the dots, each a whole
// '*' or none at all, '>' only as the last token, no spaces or control
// characters — as thermite's bus subjects are (core/bus/principals.ts).
const subjectError = (name: string): string | undefined => {
  const tokens = name.split(".");
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t === "") return "empty subject token";
    if (/[\s\x00-\x1f\x7f]/.test(t)) return "control character in subject";
    if (t.includes("*") && t !== "*") return "* is a whole subject token";
    if (t.includes(">")) return "> is the last subject token, whole";
  }
  return undefined;
};

// A queue group is one file name between the queue and the subject: a token
// without a dot, which would end the group's name ambiguously.
const groupError = (name: string): string | undefined => {
  if (name.includes(".")) return "a queue group is one token, without dots";
  return subjectError(name);
};

const withLine = (d: Uint8Array): Uint8Array => {
  if (d[d.length - 1] === 10) return d;
  const out = new Uint8Array(d.length + 1);
  out.set(d);
  out[d.length] = 10;
  return out;
};

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

// A pub file is only written: each Twrite is one publish, as a message is.
class PubFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  private readonly client: NatsClient;
  private readonly subject: string;
  constructor(subject: string, client: NatsClient) {
    this.stat = statOf(subject, 0o222, 0);
    this.subject = subject;
    this.client = client;
  }
  async open(): Promise<OpenFile> {
    const file = this;
    return {
      iounit: 0,
      async read(): Promise<Uint8Array> {
        throw Err.perm("a pub file is written");
      },
      async write(_off, data): Promise<number> {
        file.client.publish(file.subject, data);
        return data.length;
      },
      async close(): Promise<void> {},
    };
  }
  wstat(): void {
    throw Err.perm("a pub file is not written through wstat");
  }
}

// A stream file is the subscription: open subscribes, read serves the next
// message — the bytes flow as one endless file, '\n' ending each message —
// and clunk unsubscribes. Offsets must walk forward; the stream is live.
class StreamFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  private readonly client: NatsClient;
  private readonly subject: string;
  private readonly queue: string | undefined;
  constructor(subject: string, client: NatsClient, queue?: string) {
    this.stat = statOf(subject, 0o444, 0);
    this.subject = subject;
    this.queue = queue;
    this.client = client;
  }
  async open(): Promise<OpenFile> {
    const file = this;
    let cur: Uint8Array | null = null;
    let served = 0; // the file offset of cur[0]
    let wake: (() => void) | undefined;
    let gone = false;
    const deliver = (data: Uint8Array): void => {
      cur = cur === null ? withLine(data) : concat(cur, withLine(data));
      if (wake !== undefined) {
        const w = wake;
        wake = undefined;
        w();
      }
    };
    const sub = file.client.subscribe(file.subject, {
      ...(file.queue !== undefined ? { queue: file.queue } : {}),
      onMessage: deliver,
    });
    return {
      iounit: 0,
      async read(off, count, signal): Promise<Uint8Array> {
        const o = Number(off);
        for (;;) {
          if (gone) throw Err.io(`the subscription for ${file.subject} is gone`);
          // Offsets are checked before blocking, so a stale offset into an
          // empty buffer is refused rather than waiting for a message.
          if (o < served) throw Err.badArg(`a live stream cannot be rewound (offset ${off})`);
          if (o > served + (cur?.length ?? 0))
            throw Err.badArg(`stream offset ${off} skips messages`);
          if (cur !== null && cur.length > 0) {
            const at = o - served;
            const out = cur.subarray(at, Math.min(at + count, cur.length));
            served = served + at + out.length;
            cur = cur.subarray(at + out.length);
            return out;
          }
          if (signal.aborted) throw Err.io("interrupted");
          // Block for the next message; a flush or a clunk wakes the wait.
          const onAbort = () => {
            if (wake !== undefined) {
              const w = wake;
              wake = undefined;
              w();
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          signal.removeEventListener("abort", onAbort);
          signal.throwIfAborted();
        }
      },
      async write(): Promise<number> {
        throw Err.perm("a sub file is read");
      },
      async close(): Promise<void> {
        gone = true;
        sub.unsubscribe();
        if (wake !== undefined) {
          const w = wake;
          wake = undefined;
          w();
        }
      },
    };
  }
  wstat(): void {
    throw Err.perm("a sub file is not written through wstat");
  }
}

// A req file is one request/reply: the write fires the request and returns,
// the read blocks for the reply — and the answer lives on the file, as
// measure's does, so a later open reads it too (`9p write` then `9p read`
// are separate connections). No responders is an error a read shows, until
// the next request replaces it.
class ReqFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  private readonly client: NatsClient;
  private readonly subject: string;
  private readonly timeoutMs: number;
  private flight: Promise<void> | null = null;
  private result: Uint8Array | null = null;
  private failure: unknown = null;
  constructor(subject: string, client: NatsClient, timeoutMs: number) {
    this.stat = statOf(subject, 0o666, 0);
    this.subject = subject;
    this.client = client;
    this.timeoutMs = timeoutMs;
  }
  async open(): Promise<OpenFile> {
    const file = this;
    return {
      iounit: 0,
      async read(off, count, signal): Promise<Uint8Array> {
        const o = Number(off);
        if (file.flight !== null) {
          await file.flight;
          signal.throwIfAborted();
        }
        if (file.failure !== null) throw file.failure;
        const result = file.result;
        if (result === null) return new Uint8Array(0);
        if (o < 0 || o >= result.length) return new Uint8Array(0);
        return result.subarray(o, Math.min(o + count, result.length));
      },
      async write(_off, data): Promise<number> {
        if (file.flight !== null)
          throw Err.inUse(`a request is already in flight for ${file.subject}`);
        file.result = null;
        file.failure = null;
        file.flight = file.client.request(file.subject, data, file.timeoutMs).then(
          (r: Uint8Array) => {
            file.result = r;
          },
          (e: unknown) => {
            file.failure = e;
          },
        );
        return data.length;
      },
      async close(): Promise<void> {},
    };
  }
  wstat(): void {
    throw Err.perm("a req file is written by writing a request to it");
  }
}

// A directory whose every valid subject exists: lookup makes the file and
// keeps it, so a re-walk of a subject answers the same node and qid — a req
// file's reply lives on the node, and a client that walks again reads what
// the first walk's write asked for. The listing is empty (the bus has no
// registry), and nothing is created or removed through it. An invalid name
// does not exist, as any other would.
class SubjectDir implements Node {
  readonly dir: DirOps;
  readonly stat: Stat;
  private readonly make: (subject: string) => Node;
  private readonly validate: (name: string) => string | undefined;
  private readonly files = new Map<string, Node>();
  constructor(
    name: string,
    validate: (name: string) => string | undefined,
    make: (subject: string) => Node,
  ) {
    this.stat = statOf(name, (0o555 | DMDIR) >>> 0, QTDIR);
    this.validate = validate;
    this.make = make;
    this.dir = {
      lookup: (n) => {
        if (this.validate(n) !== undefined) return undefined;
        const known = this.files.get(n);
        if (known !== undefined) return known;
        const made = this.make(n);
        this.files.set(n, made);
        return made;
      },
      children: () => [],
      create: () => {
        throw Err.perm("subjects are not created");
      },
      remove: () => {
        throw Err.perm("subjects are not removed");
      },
      rename: () => {
        throw Err.perm("subjects are not renamed");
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
    throw Err.perm("wstat on a read-only directory");
  }
}

// A queue directory: one file name for the group, the subject as the next,
// so /nats/queue/<group>/<subject> joins the group and subscribes.
class QueueDir implements Node {
  readonly dir: DirOps;
  readonly stat: Stat;
  private readonly client: NatsClient;
  constructor(name: string, client: NatsClient) {
    this.stat = statOf(name, (0o555 | DMDIR) >>> 0, QTDIR);
    this.client = client;
    this.dir = {
      lookup: (group) =>
        groupError(group) === undefined
          ? new SubjectDir(group, subjectError, (s) => new StreamFile(s, this.client, group))
          : undefined,
      children: () => [],
      create: () => {
        throw Err.perm("queue groups are not created");
      },
      remove: () => {
        throw Err.perm("queue groups are not removed");
      },
      rename: () => {
        throw Err.perm("queue groups are not renamed");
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
    throw Err.perm("wstat on a read-only directory");
  }
}

export const buildNatsTree = (client: NatsClient, opts: NatsTreeOptions = {}): Node =>
  new StaticDir(
    statOf("nats", (0o555 | DMDIR) >>> 0, QTDIR),
    [
      new SubjectDir("pub", subjectError, (s) => new PubFile(s, client)),
      new SubjectDir("sub", subjectError, (s) => new StreamFile(s, client)),
      new QueueDir("queue", client),
      new SubjectDir(
        "req",
        subjectError,
        (s) => new ReqFile(s, client, opts.requestTimeoutMs ?? 5000),
      ),
    ],
    true,
  );
