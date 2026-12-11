import assert from "node:assert/strict";
import test from "node:test";
import { Session } from "../src/engine.ts";
import { MemFs, type Node } from "../src/fs.ts";
import { buildNatsTree, type NatsClient } from "../src/nats.ts";
import { encode, type Msg, NOFID, NOTAG, R, T } from "../src/proto.ts";

// The bus as files, against a client that records what the tree did: publish
// captures, subscribe delivers on demand, request answers from a responder.
// Each test builds its own client and session, as the engine and device
// tests do — the runner runs tests concurrently, and a bus is nothing if not
// shared state. With NATS_URL set, one more test runs the same roundtrip
// against a live server.

const ename = (m: Msg): string => (m.type === R.error ? m.ename : "");

type Sub = { subject: string; queue?: string; onMessage(data: Uint8Array): void };

const fakeNats = () => {
  const subs: Sub[] = [];
  const published: { subject: string; data: Uint8Array }[] = [];
  const requests: { subject: string; data: Uint8Array; timeoutMs: number }[] = [];
  let responder:
    | ((subject: string, data: Uint8Array, timeoutMs: number) => Uint8Array | Error)
    | undefined;
  const client: NatsClient = {
    publish(subject, data) {
      published.push({ subject, data });
    },
    subscribe(subject, opts) {
      const s: Sub = {
        subject,
        ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
        onMessage: opts.onMessage,
      };
      subs.push(s);
      return {
        unsubscribe() {
          const i = subs.indexOf(s);
          if (i >= 0) subs.splice(i, 1);
        },
      };
    },
    async request(subject, data, timeoutMs) {
      requests.push({ subject, data, timeoutMs });
      if (responder === undefined) throw new Error(`no responders for ${subject}`);
      const r = responder(subject, data, timeoutMs);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return {
    client,
    subs,
    published,
    requests,
    setResponder(fn: typeof responder) {
      responder = fn;
    },
  };
};

// The harness of engine.test.ts, with the tree grafted into the store as the
// server's connectionStore does.
type Harness = {
  ask: (m: Msg) => Promise<Msg>;
  session: Session;
  store: MemFs;
};

const boot = (client: NatsClient): Harness => {
  let nextTag = 0;
  const waiters = new Map<number, (m: Msg) => void>();
  const store = new MemFs();
  store.graft("nats", buildNatsTree(client));
  const session = new Session({
    root: store.root,
    send: (m) => {
      const w = waiters.get(m.tag);
      if (w) {
        waiters.delete(m.tag);
        w(m);
      }
    },
  });
  const ask = (m: Msg): Promise<Msg> => {
    const tag = m.tag === NOTAG ? NOTAG : ++nextTag;
    const reply = new Promise<Msg>((resolve) => waiters.set(tag, resolve));
    session.input(encode({ ...m, tag } as Msg));
    return reply;
  };
  const h: Harness = { ask, session, store };
  return h;
};

const attach = async (h: Harness): Promise<void> => {
  const v = await h.ask({ type: T.version, tag: NOTAG, msize: 8192, version: "9P2000+verbose" });
  assert.equal(v.type, R.version);
  const a = await h.ask({
    type: T.attach,
    tag: 0,
    fid: 1,
    afid: NOFID,
    uname: "cptaffe",
    aname: "",
  });
  assert.equal(a.type, R.attach);
};

const u8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (d: Uint8Array): string => new TextDecoder().decode(d);

const walk = (h: Harness, path: readonly string[], newfid: number): Promise<Msg> =>
  h.ask({ type: T.walk, tag: 0, fid: 1, newfid, wname: [...path] });

test("a pub file publishes each write and cannot be read", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  const w = await walk(h, ["nats", "pub", "t.test.demo"], 2);
  assert.equal(w.type, R.walk);
  const o = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 1 });
  assert.equal(o.type, R.open);
  const wr = await h.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: u8('{"hi":1}') });
  assert.equal(wr.type, R.write);
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  assert.deepEqual(
    fake.published.map((p) => [p.subject, str(p.data)]),
    [["t.test.demo", '{"hi":1}']],
  );
  // The file is write-only: a fresh fid's read open is refused.
  const w2 = await walk(h, ["nats", "pub", "t.test.demo"], 3);
  assert.equal(w2.type, R.walk);
  const o2 = await h.ask({ type: T.open, tag: 0, fid: 3, mode: 0 });
  assert.equal(o2.type, R.error);
  assert.match(ename(o2 as Msg), /^Permission denied/);
  await h.ask({ type: T.clunk, tag: 0, fid: 3 });
});

test("a sub file streams messages as lines, and clunk unsubscribes", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  const w = await walk(h, ["nats", "sub", "t.test.demo"], 2);
  assert.equal(w.type, R.walk);
  assert.equal(fake.subs.length, 0);
  const o = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(o.type, R.open);
  assert.equal(fake.subs.length, 1);
  const sub = fake.subs[0] as Sub;
  sub.onMessage(u8("hello"));
  sub.onMessage(u8("two\n"));
  const r1 = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(str(r1.type === R.read ? r1.data : new Uint8Array(0)), "hello\ntwo\n");
  sub.onMessage(u8("three"));
  // "three" is five bytes, the line six: a count of five leaves the '\n'.
  const r3 = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 10n, count: 5 });
  assert.equal(str(r3.type === R.read ? r3.data : new Uint8Array(0)), "three");
  const r4 = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 15n, count: 100 });
  assert.equal(str(r4.type === R.read ? r4.data : new Uint8Array(0)), "\n");
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  assert.equal(fake.subs.length, 0, "clunk unsubscribed");
});

test("a rewind of a live stream is refused", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  await walk(h, ["nats", "sub", "t.test.rewind"], 2);
  await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  (fake.subs[0] as Sub).onMessage(u8("x"));
  const r1 = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(r1.type, R.read);
  const r2 = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(r2.type, R.error);
  assert.match(ename(r2 as Msg), /cannot be rewound/);
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
});

test("a flush interrupts a blocked sub read and the session goes on", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  await walk(h, ["nats", "sub", "t.test.flush"], 2);
  await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  // A read with no message in flight blocks: flush it, and the next
  // request still answers.
  h.session.input(encode({ type: T.read, tag: 40, fid: 2, offset: 0n, count: 100 } as Msg));
  const f = await h.ask({ type: T.flush, tag: 0, oldtag: 40 });
  assert.equal(f.type, R.flush);
  (fake.subs[0] as Sub).onMessage(u8("after"));
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(str(r.type === R.read ? r.data : new Uint8Array(0)), "after\n");
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
});

test("a queue file subscribes in the group", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  const w = await walk(h, ["nats", "queue", "g1", "t.test.queue"], 2);
  assert.equal(w.type, R.walk);
  await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(fake.subs[fake.subs.length - 1]?.queue, "g1");
  (fake.subs[fake.subs.length - 1] as Sub).onMessage(u8("queued"));
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(str(r.type === R.read ? r.data : new Uint8Array(0)), "queued\n");
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
});

test("a req file answers a write with the reply the same fid reads", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  fake.setResponder((_s, data) => u8(`echo:${str(data)}`));
  const w = await walk(h, ["nats", "req", "t.test.echo"], 2);
  assert.equal(w.type, R.walk);
  const o = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
  assert.equal(o.type, R.open);
  const wr = await h.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: u8("ping") });
  assert.equal(wr.type, R.write);
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(str(r.type === R.read ? r.data : new Uint8Array(0)), "echo:ping");
  // The answer stays readable until the next request.
  const r2 = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(str(r2.type === R.read ? r2.data : new Uint8Array(0)), "echo:ping");
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  assert.deepEqual(
    fake.requests.map((q) => [q.subject, str(q.data)]),
    [["t.test.echo", "ping"]],
  );
});

test("a req file's reply reaches a later open, as the CLI's write and read are", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  fake.setResponder((_s, data) => u8(`echo:${str(data)}`));
  // `9p write` and `9p read` are separate connections: the answer must live
  // on the file, not the open, for the idiom to work.
  const w = await walk(h, ["nats", "req", "t.test.echo"], 2);
  assert.equal(w.type, R.walk);
  await h.ask({ type: T.open, tag: 0, fid: 2, mode: 1 });
  const wr = await h.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: u8("ping") });
  assert.equal(wr.type, R.write);
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  const w2 = await walk(h, ["nats", "req", "t.test.echo"], 3);
  assert.equal(w2.type, R.walk);
  await h.ask({ type: T.open, tag: 0, fid: 3, mode: 0 });
  const r = await h.ask({ type: T.read, tag: 0, fid: 3, offset: 0n, count: 100 });
  assert.equal(str(r.type === R.read ? r.data : new Uint8Array(0)), "echo:ping");
  await h.ask({ type: T.clunk, tag: 0, fid: 3 });
});

test("no responders is an error a read shows", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  fake.setResponder(undefined);
  await walk(h, ["nats", "req", "t.test.missing"], 2);
  await h.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
  const wr = await h.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: u8("anyone?") });
  assert.equal(wr.type, R.write);
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 100 });
  assert.equal(r.type, R.error);
  assert.match(ename(r as Msg), /no responders for t\.test\.missing/);
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
});

test("invalid subjects do not exist, the roots list, and valid ones do", async () => {
  const fake = fakeNats();
  const h = boot(fake.client);
  await attach(h);
  // A bad subject stops the walk partway: nats and pub resolve, the subject
  // does not, and the engine answers the partial walk without binding the fid.
  for (const bad of ["t..x", "a*b.c", "a.b>c", "t.x.*y"]) {
    const w = await walk(h, ["nats", "pub", bad], 2);
    assert.equal(w.type, R.walk, `${bad} should not exist`);
    assert.ok(
      w.type === R.walk && w.wqid.length < 3,
      `${bad} stopped the walk at ${w.type === R.walk ? w.wqid.length : "?"} of 3`,
    );
  }
  const q = await walk(h, ["nats", "queue", "bad.group", "t.x"], 2);
  assert.equal(q.type, R.walk);
  assert.ok(q.type === R.walk && q.wqid.length < 4, "a dotted group stopped the walk");
  // The root holds the grafted tree; the synthetic directories' own listings
  // are empty, but every valid subject still resolves. The listing is stat
  // records, so the check is that the name is carried, not split by lines.
  const o = await h.ask({ type: T.open, tag: 0, fid: 1, mode: 0 });
  assert.equal(o.type, R.open);
  const r = await h.ask({ type: T.read, tag: 0, fid: 1, offset: 0n, count: 8192 });
  assert.ok(
    r.type === R.read && str(r.data).includes("nats"),
    `the root listing carries nats: ${JSON.stringify(str(r.type === R.read ? r.data : new Uint8Array(0)))}`,
  );
  const w = await walk(h, ["nats", "pub", "t.demo.ok"], 2);
  assert.equal(w.type, R.walk);
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
});

// The live roundtrip, when NATS_URL names a server: publish to a sub, and
// request/reply through it, with the tree over the real client.
{
  const url = process.env.NATS_URL;
  if (url === undefined || url === "") {
    test("the bus as files against a live NATS", () => {
      test.skip("NATS_URL is not set; set it to run the live roundtrip");
    });
  } else {
    test("the bus as files against a live NATS", { timeout: 60_000 }, async () => {
      const { connectNats } = await import("../src/nats-connect.ts");
      const responder = await connectNats({ url });
      responder.nc.subscribe("t.test.9pfs.echo", {
        callback: (_err, m) => void m.respond(m.data),
      });
      const gateway = await connectNats({ url });
      const h = boot(gateway.client);
      await attach(h);

      // publish reaches a subscription the tree holds
      await walk(h, ["nats", "sub", "t.test.9pfs.live"], 2);
      await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
      const pw = await walk(h, ["nats", "pub", "t.test.9pfs.live"], 3);
      assert.equal(pw.type, R.walk);
      await h.ask({ type: T.open, tag: 0, fid: 3, mode: 1 });
      await h.ask({
        type: T.write,
        tag: 0,
        fid: 3,
        offset: 0n,
        data: u8('{"live":true}'),
      });
      const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 8192 });
      assert.equal(r.type, R.read);
      assert.equal(str(r.type === R.read ? r.data : new Uint8Array(0)), '{"live":true}\n');
      await h.ask({ type: T.clunk, tag: 0, fid: 2 });
      await h.ask({ type: T.clunk, tag: 0, fid: 3 });

      // request/reply through the responder subscription
      await walk(h, ["nats", "req", "t.test.9pfs.echo"], 2);
      await h.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
      await h.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: u8("roundtrip") });
      const reply = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 8192 });
      assert.equal(str(reply.type === R.read ? reply.data : new Uint8Array(0)), "roundtrip");
      await h.ask({ type: T.clunk, tag: 0, fid: 2 });

      await responder.nc.close();
      await gateway.nc.close();
    });
  }
}
