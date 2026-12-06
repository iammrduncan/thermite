import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  diffStreamConfig,
  formatBytes,
  formatDurationSec,
  IMMUTABLE_STREAM_FIELDS,
  JETSTREAM_STREAMS,
  MAX_DUPLICATE_WINDOW_SEC,
  MAX_JOB_PAYLOAD_BYTES,
  MAX_STREAM_AGE_SEC,
  mergeStreamOverride,
  NS_PER_SEC,
  normalizeStreamSpec,
  parseBytes,
  parseDurationSec,
  type StreamOverridePatch,
  StreamOverridePatchSchema,
  validateStreamOverride,
} from "../src/bus/index.ts";

const [KiB, MiB, GiB] = [1_024, 1_048_576, 1_073_741_824] as const;
const [EVENTS, JOBS, LIVE] = [
  normalizeStreamSpec(JETSTREAM_STREAMS.EVENTS),
  normalizeStreamSpec(JETSTREAM_STREAMS.JOBS),
  normalizeStreamSpec(JETSTREAM_STREAMS.LIVE),
] as const;

const check = (
  name: "EVENTS" | "JOBS" | "LIVE",
  patch: StreamOverridePatch,
  extra?: { currentBytes?: number; serverMaxPayloadBytes?: number; allowHistoryDiscard?: boolean },
) =>
  validateStreamOverride({
    name,
    patch,
    currentEffective: name === "EVENTS" ? EVENTS : name === "JOBS" ? JOBS : LIVE,
    ...extra,
  });

describe("normalizeStreamSpec, mergeStreamOverride & diffStreamConfig", () => {
  it("normalizes canonical JETSTREAM_STREAMS defaults and diffs mutable overrides", () => {
    assert.deepEqual(EVENTS, {
      name: "EVENTS",
      subjects: ["t.run.*.ev.*", "t.run.*.attempt.*", "t.run.*.need.*", "t.machine.*.ev.*"],
      retention: "limits",
      storage: "file",
      discard: "new",
      discardNewPerSubject: false,
      compression: "s2",
      maxAgeSec: 0,
      maxBytes: -1,
      maxMsgsPerSubject: -1,
      maxMsgSizeBytes: -1,
      duplicateWindowSec: 0,
    });
    assert.deepEqual(JOBS, {
      name: "JOBS",
      subjects: ["t.machine.*.job.dispatch", "t.machine.*.ctrl.dispatch", "t.machine.*.job.result"],
      retention: "workqueue",
      storage: "file",
      discard: "new",
      discardNewPerSubject: true,
      compression: "none",
      maxAgeSec: 604_800,
      maxBytes: -1,
      maxMsgsPerSubject: 256,
      maxMsgSizeBytes: MAX_JOB_PAYLOAD_BYTES,
      duplicateWindowSec: 604_800,
    });
    assert.deepEqual(LIVE, {
      name: "LIVE",
      subjects: ["t.run.*.live.*", "t.machine.*.job.*.live", "t.need.*.live", "t.live.*.*"],
      retention: "limits",
      storage: "file",
      discard: "old",
      discardNewPerSubject: false,
      compression: "none",
      maxAgeSec: 3_600,
      maxBytes: 256 * MiB,
      maxMsgsPerSubject: 1_000,
      maxMsgSizeBytes: -1,
      duplicateWindowSec: 0,
    });

    const merged = mergeStreamOverride(LIVE, { maxAgeSec: 7_200, maxBytes: 512 * MiB });
    assert.deepEqual(diffStreamConfig(LIVE, merged), [
      { field: "maxAgeSec", before: 3_600, after: 7_200 },
      { field: "maxBytes", before: 256 * MiB, after: 512 * MiB },
    ]);
  });
});

describe("validateStreamOverride — universal, cross-field & per-stream guardrails", () => {
  it("supports integer-second durations > 104.25d up to 10y with exact ns round-trip", () => {
    for (const sec of [180 * 86_400, 365 * 86_400, MAX_STREAM_AGE_SEC]) {
      const r = check("EVENTS", { maxAgeSec: sec }, { allowHistoryDiscard: true });
      assert.equal(r.ok, true, r.errors.join("; "));
      assert.equal((sec * NS_PER_SEC) / NS_PER_SEC, sec);
    }
    assert.equal(
      check("EVENTS", { maxAgeSec: MAX_STREAM_AGE_SEC + 1 }, { allowHistoryDiscard: true }).ok,
      false,
    );
    assert.equal(check("EVENTS", { duplicateWindowSec: MAX_DUPLICATE_WINDOW_SEC + 1 }).ok, false);
  });

  it("rejects immutable/unknown fields, floats, 0 sentinels, and cross-field NATS 10052/max_payload violations", () => {
    for (const field of IMMUTABLE_STREAM_FIELDS) {
      const bad = { [field]: "x" } as unknown as StreamOverridePatch;
      assert.equal(StreamOverridePatchSchema.safeParse(bad).success, false);
      const r = check("LIVE", bad);
      assert.equal(r.ok, false);
      assert.match(r.errors[0] ?? "", /Immutable stream field/i);
    }
    assert.match(
      check("LIVE", { maxMsgs: 100 } as unknown as StreamOverridePatch).errors[0] ?? "",
      /Unknown/,
    );
    for (const p of [{ maxBytes: 0 }, { maxMsgsPerSubject: 0 }, { maxMsgSizeBytes: 0 }]) {
      assert.equal(check("EVENTS", p).ok, false);
    }
    assert.equal(check("LIVE", { maxAgeSec: 3600.5 }).ok, false);

    assert.ok(check("JOBS", { maxAgeSec: 86_400 }).errors.some((e) => e.includes("10052")));
    assert.equal(check("JOBS", { maxAgeSec: 86_400, duplicateWindowSec: 86_400 }).ok, true);

    assert.ok(check("LIVE", { maxAgeSec: 60 }).errors.some((e) => e.includes("120s")));
    const live60 = check("LIVE", { maxAgeSec: 60, duplicateWindowSec: 60 });
    assert.equal(live60.ok, true);
    assert.ok(live60.warnings.some((w) => /immediately purge/i.test(w)));

    assert.ok(
      check("EVENTS", { maxMsgSizeBytes: 2 * MiB }, { serverMaxPayloadBytes: MiB }).errors.some(
        (e) => e.includes("server.maxPayloadBytes"),
      ),
    );
    assert.equal(
      check("EVENTS", { maxMsgSizeBytes: 2 * MiB }, { serverMaxPayloadBytes: 4 * MiB }).ok,
      true,
    );
    assert.ok(
      check("EVENTS", { maxMsgSizeBytes: 2 * MiB }).warnings.some((w) => /max_payload/i.test(w)),
    );
  });

  it("enforces EVENTS, JOBS, and LIVE per-stream invariants and warnings", () => {
    // EVENTS
    for (const p of [{ maxBytes: 100 * MiB }, { maxMsgsPerSubject: 5_000 }]) {
      assert.ok(
        check("EVENTS", p, { allowHistoryDiscard: true }).errors.some((e) =>
          /split-brain/i.test(e),
        ),
      );
    }
    assert.equal(check("EVENTS", { discard: "old", maxBytes: 100 * MiB }).ok, false);
    assert.equal(check("EVENTS", { maxAgeSec: 86_400 }).ok, false);
    assert.equal(
      check(
        "EVENTS",
        { discard: "old", maxBytes: 40 * MiB },
        { currentBytes: 50 * MiB, allowHistoryDiscard: true },
      ).ok,
      false,
    );
    const evOk = check(
      "EVENTS",
      { discard: "old", maxBytes: 100 * MiB },
      { currentBytes: 50 * MiB, allowHistoryDiscard: true },
    );
    assert.equal(evOk.ok, true);
    assert.ok(evOk.warnings.some((w) => /immediately purge/i.test(w)));
    assert.equal(check("EVENTS", { maxMsgSizeBytes: 64 * KiB - 1 }).ok, false);
    assert.equal(check("EVENTS", { maxMsgSizeBytes: 64 * KiB }).ok, true);
    assert.equal(check("EVENTS", { maxAgeSec: 3_599 }, { allowHistoryDiscard: true }).ok, false);
    assert.ok(
      check("EVENTS", { compression: "none" }).warnings.some((w) => /newly written/i.test(w)),
    );

    // JOBS
    for (const p of [
      { discard: "old" },
      { discardNewPerSubject: false },
      { maxMsgsPerSubject: -1 },
      { maxMsgsPerSubject: 15 },
      { maxBytes: 16 * MiB - 1 },
      { duplicateWindowSec: 0 },
      { duplicateWindowSec: 59 },
      { maxMsgSizeBytes: MiB - 1 },
    ] as const) {
      assert.equal(check("JOBS", p).ok, false);
    }
    for (const p of [
      { maxMsgsPerSubject: 16 },
      { maxBytes: 16 * MiB },
      { maxBytes: -1 },
      { duplicateWindowSec: 60 },
      { maxMsgSizeBytes: -1 },
    ] as const) {
      assert.equal(check("JOBS", p).ok, true);
    }
    const jobsWarn = check(
      "JOBS",
      { maxMsgSizeBytes: 2 * MiB, compression: "s2" },
      { serverMaxPayloadBytes: 4 * MiB },
    );
    assert.equal(jobsWarn.ok, true);
    assert.ok(jobsWarn.warnings.some((w) => /MAX_JOB_PAYLOAD_BYTES|1 MiB/i.test(w)));
    assert.ok(jobsWarn.warnings.some((w) => /newly written/i.test(w)));

    // LIVE
    for (const p of [
      { discard: "new" },
      { discardNewPerSubject: true },
      { maxAgeSec: 0 },
      { maxAgeSec: 59, duplicateWindowSec: 59 },
      { maxAgeSec: 7 * 86_400 + 1 },
      { maxBytes: -1 },
      { maxBytes: 16 * MiB - 1 },
      { maxBytes: 16 * GiB + 1 },
      { maxMsgsPerSubject: -1 },
      { maxMsgsPerSubject: 99 },
      { maxMsgSizeBytes: 64 * KiB - 1 },
    ] as const) {
      assert.equal(check("LIVE", p).ok, false);
    }
    const liveWide = check(
      "LIVE",
      {
        maxAgeSec: 7 * 86_400,
        maxBytes: 16 * GiB,
        maxMsgsPerSubject: 2_000,
        maxMsgSizeBytes: 64 * KiB,
      },
      { serverMaxPayloadBytes: MiB },
    );
    assert.equal(liveWide.ok, true);
    assert.equal(liveWide.warnings.length, 0);
    const liveTight = check("LIVE", {
      maxBytes: 16 * MiB,
      maxMsgsPerSubject: 100,
      compression: "s2",
    });
    assert.equal(liveTight.ok, true);
    assert.ok(liveTight.warnings.some((w) => /immediately purge/i.test(w)));
    assert.ok(liveTight.warnings.some((w) => /CPU/i.test(w) && /newly written/i.test(w)));
  });
});

describe("duration & byte formatters/parsers", () => {
  it("formats and parses durations and bytes losslessly and rejects malformed values", () => {
    for (const [sec, str] of [
      [0, "Unlimited"],
      [45, "45s"],
      [90, "90s"],
      [900, "15m"],
      [3_600, "1h"],
      [604_800, "7d"],
      [180 * 86_400, "180d"],
    ] as const) {
      assert.equal(formatDurationSec(sec), str);
      assert.equal(parseDurationSec(str), sec);
    }
    assert.equal(parseDurationSec("0"), 0);
    assert.equal(parseDurationSec("  Unlimited "), 0);
    assert.equal(parseDurationSec("1.5h"), 5_400);
    assert.equal(parseDurationSec("1.1h"), 3_960);
    assert.equal(parseDurationSec("10y"), MAX_STREAM_AGE_SEC);
    for (const bad of ["", "  ", "-10s", "1.5s", "abc", "7d extra", "10q"])
      assert.equal(parseDurationSec(bad), null);

    for (const [b, str] of [
      [-1, "Unlimited"],
      [0, "0 B"],
      [512, "512 B"],
      [64 * KiB, "64 KiB"],
      [MiB, "1 MiB"],
      [1.5 * MiB, "1.5 MiB"],
      [256 * MiB, "256 MiB"],
      [16 * GiB, "16 GiB"],
    ] as const) {
      assert.equal(formatBytes(b), str);
      assert.equal(parseBytes(str), b);
    }
    assert.equal(parseBytes("-1"), -1);
    assert.equal(parseBytes("256mb"), 256 * MiB);
    for (const bad of ["", "  ", "-2", "-16 MiB", "1.5 B", "abc", "16 XB"])
      assert.equal(parseBytes(bad), null);
  });
});
