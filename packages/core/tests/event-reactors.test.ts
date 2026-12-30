import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isThermiteError } from "../src/errors.ts";
import type { StoredEvent } from "../src/machine/index.ts";
import {
  computeReactorRetryDelayMs,
  createContiguousWatermarkTracker,
  createEventReactorCircuitBreaker,
  createPluginHost,
  DEFAULT_PLUGIN_BREAKS,
  EVENT_REACTOR_BOUNDS,
  EVENT_REACTOR_DEFAULTS,
  EVENT_REACTOR_ID_RE,
  EventReactorSkipError,
  type EventReactorSpec,
  MAX_REACTION_DEPTH,
  MAX_REACTOR_COOLDOWN_MS,
  normalizeEventReactorSpec,
  PERSISTED_EVENT_TYPES,
  type PluginHostEventReactorBridge,
  reactorInterestedEventTypes,
  reactorMatchesCancelOn,
  reactorMatchesEvent,
  resolveReactorCancelKeys,
  resolveReactorCancelOnKeys,
  resolveReactorDedupeKey,
} from "../src/plugin/index.ts";

const makeManifest = (name: string) => ({
  name,
  version: "1.0.0",
  description: `Plugin ${name}`,
  license: "Apache-2.0",
  extensions: {
    "com.usethermite": {
      minThermite: "1.0.0",
    },
  },
});

const makeNeedOpened = (seq: number, needId: string, runId = "run-1"): StoredEvent => ({
  seq,
  at: 1_000 + seq,
  event: {
    type: "need.opened",
    runId,
    needId,
    kind: "audit_hold",
    scope: {},
    summary: `Need ${needId}`,
  },
});

const makeNeedResolved = (seq: number, needId: string, runId = "run-1"): StoredEvent => ({
  seq,
  at: 1_000 + seq,
  event: {
    type: "need.resolved",
    needId,
    runId,
    resolution: "approve",
    actor: { principalId: "owner-1", principalKind: "owner_session" },
  },
});

const makeRunStatusChanged = (
  seq: number,
  runId: string,
  status: "running" | "paused" | "completed" | "closed",
): StoredEvent => ({
  seq,
  at: 1_000 + seq,
  event: {
    type: "run.status_changed",
    runId,
    status,
    reason: "test",
    actor: { principalId: "owner-1", principalKind: "owner_session" },
  },
});

describe("EventReactor Sans-I/O spec validation & clamps", () => {
  it("validates ids, persisted event types, optional self-prefix, and clamps numeric bounds", () => {
    assert.equal(DEFAULT_PLUGIN_BREAKS.length, 0);
    assert.equal(MAX_REACTION_DEPTH, 2);
    assert.equal(EVENT_REACTOR_ID_RE.test("inbox-briefing"), true);
    assert.equal((PERSISTED_EVENT_TYPES as readonly string[]).includes("machine.heartbeat"), false);
    assert.equal((PERSISTED_EVENT_TYPES as readonly string[]).includes("clock.tick"), false);
    assert.equal((PERSISTED_EVENT_TYPES as readonly string[]).includes("need.opened"), true);

    const spec: EventReactorSpec = {
      id: "inbox-briefing",
      events: ["need.opened", "need.opened"],
      cancelOn: {
        events: ["need.resolved", "run.status_changed"],
        keys: (s) =>
          s.event.type === "need.resolved"
            ? [`need:${s.event.needId}`]
            : s.event.type === "run.status_changed" &&
                (s.event.status === "closed" || s.event.status === "completed")
              ? [`run:${s.event.runId}`]
              : [],
      },
      concurrency: 99,
      maxQueueSize: 999,
      timeoutMs: 100,
      maxRetries: 99,
      retryBaseMs: 999_999,
      failureThreshold: 0,
      cooldownMs: 9_999_999,
      cursor: {
        load: async () => null,
        save: async () => {},
        catchUpBatchSize: 5_000,
      },
      handle: async () => {},
    };

    const norm = normalizeEventReactorSpec(spec, "thermy");
    assert.equal(norm.id, "inbox-briefing");
    assert.equal(norm.qualifiedId, "thermy:inbox-briefing");
    assert.deepEqual(norm.events, ["need.opened"]);
    assert.equal(norm.concurrency, EVENT_REACTOR_BOUNDS.concurrency.max);
    assert.equal(norm.maxQueueSize, EVENT_REACTOR_BOUNDS.maxQueueSize.max);
    assert.equal(norm.timeoutMs, EVENT_REACTOR_BOUNDS.timeoutMs.min);
    assert.equal(norm.maxRetries, EVENT_REACTOR_BOUNDS.maxRetries.max);
    assert.equal(norm.retryBaseMs, EVENT_REACTOR_BOUNDS.retryBaseMs.max);
    assert.equal(norm.failureThreshold, EVENT_REACTOR_BOUNDS.failureThreshold.min);
    assert.equal(norm.cooldownMs, MAX_REACTOR_COOLDOWN_MS);
    assert.equal(norm.cursor?.initialPosition, EVENT_REACTOR_DEFAULTS.initialPosition);
    assert.equal(norm.cursor?.catchUpBatchSize, EVENT_REACTOR_BOUNDS.catchUpBatchSize.max);

    assert.deepEqual(reactorInterestedEventTypes(norm), [
      "need.opened",
      "need.resolved",
      "run.status_changed",
    ]);

    // Self-prefixed id ("thermy:inbox-briefing") is accepted and canonicalized without double-prefixing
    const prefixed = normalizeEventReactorSpec(
      { ...spec, id: "thermy:home-briefing", events: "*" },
      "thermy",
    );
    assert.equal(prefixed.id, "home-briefing");
    assert.equal(prefixed.qualifiedId, "thermy:home-briefing");
    assert.equal(reactorInterestedEventTypes(prefixed), "*");
    assert.equal(reactorMatchesEvent(prefixed, "attempt.promoted"), true);

    // Lower clamps
    const low = normalizeEventReactorSpec({
      id: "low_bounds",
      events: ["need.opened"],
      concurrency: 0,
      maxQueueSize: 0,
      timeoutMs: 9_999_999,
      maxRetries: -4,
      cursor: {
        load: async () => 0,
        save: async () => {},
        initialPosition: "beginning",
        catchUpBatchSize: 0,
      },
      handle: async () => {},
    });
    assert.equal(low.concurrency, EVENT_REACTOR_BOUNDS.concurrency.min);
    assert.equal(low.maxQueueSize, EVENT_REACTOR_BOUNDS.maxQueueSize.min);
    assert.equal(low.timeoutMs, EVENT_REACTOR_BOUNDS.timeoutMs.max);
    assert.equal(low.maxRetries, EVENT_REACTOR_BOUNDS.maxRetries.min);
    assert.equal(low.cursor?.initialPosition, "beginning");
    assert.equal(low.cursor?.catchUpBatchSize, EVENT_REACTOR_BOUNDS.catchUpBatchSize.min);

    // Invalid ids rejected
    for (const badId of [
      "",
      "BadCaps",
      "1starts-with-digit",
      "has spaces",
      "other:inbox-briefing",
      `a${"b".repeat(64)}`,
    ]) {
      assert.throws(
        () =>
          normalizeEventReactorSpec(
            { id: badId, events: ["need.opened"], handle: async () => {} },
            "thermy",
          ),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
        `expected bad id "${badId}" to fail validation`,
      );
    }

    // Ephemeral / empty / unknown event types rejected
    for (const badEvents of [
      [],
      ["machine.heartbeat"],
      ["clock.tick"],
      ["nonexistent.event"],
    ] as unknown as readonly (readonly never[])[]) {
      assert.throws(
        () =>
          normalizeEventReactorSpec({
            id: "bad-events",
            events: badEvents,
            handle: async () => {},
          }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }

    // Ephemeral event inside cancelOn rejected
    assert.throws(
      () =>
        normalizeEventReactorSpec({
          id: "bad-cancel",
          events: ["need.opened"],
          cancelOn: { events: ["clock.tick" as never], keys: () => [] },
          handle: async () => {},
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

    // NaN / Infinity rejected
    assert.throws(
      () =>
        normalizeEventReactorSpec({
          id: "nan-val",
          events: ["need.opened"],
          concurrency: Number.NaN,
          handle: async () => {},
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
  });
});

describe("ContiguousWatermarkTracker (out-of-order, filter=false, spillover clamp)", () => {
  it("advances contiguously under out-of-order concurrent completions", () => {
    const t = createContiguousWatermarkTracker(5);
    assert.equal(t.watermark, 5);

    t.track(10);
    t.track(11);
    t.track(12);
    assert.equal(t.pendingCount, 3);

    // Out-of-order completions cannot leap past seq 10
    assert.equal(t.settle(12), 5);
    assert.equal(t.settle(11), 5);
    assert.deepEqual(t.snapshot().pendingSeqs, [10]);
    assert.deepEqual(t.snapshot().settledAboveWatermark, [11, 12]);

    // Settling 10 jumps contiguously straight to 12
    assert.equal(t.settle(10), 12);
    assert.equal(t.pendingCount, 0);
    assert.deepEqual(t.snapshot().settledAboveWatermark, []);
  });

  it("settles filter === false immediately without settling in-flight pending seqs", () => {
    const t = createContiguousWatermarkTracker(0);
    assert.equal(t.settleImmediate(4), 4);

    // seq 5 is pending, seq 6 is filtered out immediately, seq 7 is pending
    t.track(5);
    assert.equal(t.settleImmediate(6), 4);
    t.track(7);

    // Calling settleImmediate on an already-pending seq MUST NOT settle it prematurely
    assert.equal(t.settleImmediate(7), 4);
    assert.equal(t.pendingCount, 2);

    // Completing 5 advances through 6 (filtered) and stops before 7
    assert.equal(t.settle(5), 6);
    assert.equal(t.settle(7), 7);
  });

  it("clamps watermark <= spilledFromSeq - 1 throughout spillover and releases cleanly on recovery", () => {
    const t = createContiguousWatermarkTracker(5);
    t.track(6);
    t.track(7);
    assert.equal(t.markSpilled(8), 8);
    assert.equal(t.markSpilled(12), 8); // preserves minimum spilled seq

    // Even if a live seq above spillover settles, watermark stays clamped <= 7
    assert.equal(t.settleImmediate(10), 5);
    assert.equal(t.settle(6), 6);
    assert.equal(t.settle(7), 7);
    assert.equal(t.watermark, 7);
    assert.equal(t.spilledFromSeq, 8);

    // Spillover recovery tracks seq 8 & 9 and advances spillover to 11
    t.track(8);
    t.track(9);
    assert.equal(t.setSpillover(11), 7);
    assert.equal(t.settle(8), 8);
    assert.equal(t.settle(9), 10); // 10 was already settled and <= 11 - 1

    // Clearing spillover allows further advancement
    assert.equal(t.setSpillover(null), 10);
    assert.equal(t.spilledFromSeq, null);
    assert.equal(t.settleImmediate(15), 15);
  });
});

describe("Multi-key cancelKeys / cancelOn, circuit breaker & EventReactorSkipError", () => {
  it("resolves dedupe keys, multi-tag cancelKeys, and cancelOn matchers cleanly", () => {
    const spec = normalizeEventReactorSpec({
      id: "inbox-briefing",
      events: ["need.opened"],
      key: (s) => (s.event.type === "need.opened" ? `need:${s.event.needId}` : ""),
      cancelKeys: (s) =>
        s.event.type === "need.opened" ? [`need:${s.event.needId}`, `run:${s.event.runId}`] : [],
      cancelOn: {
        events: ["need.resolved", "run.status_changed"],
        keys: (s) => {
          if (s.event.type === "need.resolved") return [`need:${s.event.needId}`];
          if (
            s.event.type === "run.status_changed" &&
            (s.event.status === "closed" || s.event.status === "completed")
          ) {
            return [`run:${s.event.runId}`];
          }
          return [];
        },
      },
      handle: async () => {},
    });

    const opened = makeNeedOpened(10, "n-1", "run-A");
    assert.equal(resolveReactorDedupeKey(spec, opened), "need:n-1");
    assert.deepEqual(resolveReactorCancelKeys(spec, opened), ["need:n-1", "run:run-A"]);

    assert.equal(reactorMatchesCancelOn(spec, "need.resolved"), true);
    assert.equal(reactorMatchesCancelOn(spec, "attempt.promoted"), false);
    assert.deepEqual(resolveReactorCancelOnKeys(spec, makeNeedResolved(11, "n-1", "run-A")), [
      "need:n-1",
    ]);
    assert.deepEqual(
      resolveReactorCancelOnKeys(spec, makeRunStatusChanged(12, "run-A", "paused")),
      [],
    );
    assert.deepEqual(
      resolveReactorCancelOnKeys(spec, makeRunStatusChanged(13, "run-A", "closed")),
      ["run:run-A"],
    );
  });

  it("computes exponential retry delays, trips/recovers/resets circuit breaker, and constructs EventReactorSkipError", () => {
    assert.equal(computeReactorRetryDelayMs(2_000, 1), 2_000);
    assert.equal(computeReactorRetryDelayMs(2_000, 2), 4_000);
    assert.equal(computeReactorRetryDelayMs(2_000, 3), 8_000);
    assert.equal(computeReactorRetryDelayMs(500_000, 5), MAX_REACTOR_COOLDOWN_MS);

    const cb = createEventReactorCircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000 });
    assert.equal(cb.isOpen(1_000), false);
    assert.equal(cb.recordFailure(1_000).tripped, false);
    assert.equal(cb.recordFailure(2_000).tripped, false);
    const trip1 = cb.recordFailure(3_000);
    assert.equal(trip1.tripped, true);
    assert.equal(trip1.cooldownMs, 60_000);
    assert.equal(trip1.openUntilMs, 63_000);
    assert.equal(cb.isOpen(62_999), true);
    assert.equal(cb.remainingCooldownMs(60_000), 3_000);
    assert.equal(cb.isOpen(63_000), false);

    // Failing probe re-trips with doubled cooldown
    const trip2 = cb.recordFailure(63_000);
    assert.equal(trip2.tripped, true);
    assert.equal(trip2.cooldownMs, 120_000);
    assert.equal(cb.isOpen(100_000), true);

    // reset() clears circuit immediately
    cb.reset();
    assert.equal(cb.isOpen(100_000), false);
    assert.deepEqual(cb.snapshot(), { consecutiveFailures: 0, trips: 0, openUntilMs: null });

    // recordSuccess() clears streak
    cb.recordFailure(101_000);
    cb.recordFailure(102_000);
    cb.recordSuccess();
    assert.equal(cb.recordFailure(103_000).tripped, false);

    const skip = new EventReactorSkipError("no_provider");
    assert.ok(skip instanceof Error);
    assert.equal(skip.name, "EventReactorSkipError");
    assert.equal(skip.reason, "no_provider");
    assert.equal(new EventReactorSkipError("   ").reason, "skipped");
  });
});

describe("PluginHost registerEventReactor, unload pre-cleanup drain & emitEvent error isolation", () => {
  it("drains plugin reactors before rec.cleanup during unload and isolates throwing onEvent subscribers", async () => {
    const order: string[] = [];
    const disposed: string[] = [];
    const eventErrors: Array<{ pluginName: string; eventType: string; message: string }> = [];
    const receivedByB: string[] = [];

    const bridge: PluginHostEventReactorBridge = {
      register(pluginName, spec, signal) {
        order.push(`register:${pluginName}:${spec.id}`);
        signal.addEventListener("abort", () => order.push(`signal-aborted:${pluginName}`), {
          once: true,
        });
        return {
          dispose: () => {
            disposed.push(spec.qualifiedId);
            order.push(`dispose:${spec.qualifiedId}`);
          },
          cancelByKey: async () => {},
          resetCircuit: () => {},
        };
      },
      async drainPlugin(pluginName, opts) {
        order.push(`drain-start:${pluginName}:${opts?.graceMs}`);
        await Promise.resolve();
        order.push(`drain-end:${pluginName}`);
      },
    };

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
      eventReactors: bridge,
      onEventError: ({ pluginName, eventType, error }) => {
        eventErrors.push({
          pluginName,
          eventType,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });

    await host.load({
      manifest: makeManifest("alpha"),
      setup(t) {
        t.onEvent("need.opened", () => {
          throw new Error("alpha boom");
        });
        t.registerEventReactor({
          id: "watch",
          events: ["need.opened"],
          handle: async () => {},
        });
        // Duplicate reactor id in same plugin fails with CONFLICT
        assert.throws(
          () =>
            t.registerEventReactor({
              id: "alpha:watch",
              events: ["need.opened"],
              handle: async () => {},
            }),
          (e) => isThermiteError(e) && e.code === "CONFLICT",
        );
        return async () => {
          order.push("cleanup:alpha");
        };
      },
    });

    await host.load({
      manifest: makeManifest("beta"),
      setup(t) {
        t.onEvent("need.opened", (ev) => {
          receivedByB.push(ev.needId);
        });
      },
    });

    // Bug #3 regression proof: alpha throwing MUST NOT starve beta
    await host.emitEvent(makeNeedOpened(1, "need-42").event);
    assert.deepEqual(receivedByB, ["need-42"]);
    assert.equal(eventErrors.length, 1);
    assert.deepEqual(eventErrors[0], {
      pluginName: "alpha",
      eventType: "need.opened",
      message: "alpha boom",
    });

    // Unload drains reactors BEFORE rec.cleanup and undo/dispose
    await host.unload("alpha");
    assert.deepEqual(order, [
      "register:alpha:watch",
      "signal-aborted:alpha",
      "drain-start:alpha:3000",
      "drain-end:alpha",
      "cleanup:alpha",
      "dispose:alpha:watch",
    ]);
    assert.deepEqual(disposed, ["alpha:watch"]);
    assert.equal(host.eventReactors.has("alpha:watch"), false);
  });
});
