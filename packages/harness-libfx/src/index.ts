import { FxFencedError, type JournalRecord, type Persistence } from "libfx";
import { LIBFX_PIN } from "./guards.ts";

const G1 = { pin: LIBFX_PIN, requiresAnthropicMessagesShim: true } as const;
const G2 = { requiresCustomEffortFetchShim: false, requiresHostToolCap: true } as const;
const G3 = { customEffortRequiresListedModel: true, nativeOpenAiNestedUsage: true } as const;
const G4 = { requiresSseUsageScanner: true, requiresLoopbackLanRewrite: true } as const;
const G5 = { requiresFetchBudgetAndStallGuards: true, coercesTypedToolArgs: true } as const;
const G6 = {
  hostToolHardLimitBytes: 64 * 1024,
  recommendedHostToolCapBytes: 60 * 1024,
  instructionsHardLimitBytes: 64 * 1024,
  recommendedInstructionsCapBytes: 60 * 1024,
} as const;
export const LIBFX_GAP_PROFILE = { ...G1, ...G2, ...G3, ...G4, ...G5, ...G6 } as const;

export type LibfxGapProfile = typeof LIBFX_GAP_PROFILE;
type EntryMeta = Readonly<{ idempotencyKey: string; barrier: boolean }>;
export type StoredJournalEntry = JournalRecord & EntryMeta;
type Cp = Readonly<{ through: string; data: Uint8Array }>;
type AppendIn = Parameters<Persistence["append"]>[0];

export function createInMemoryPersistence() {
  const records: StoredJournalEntry[] = [];
  const s = {
    records: records as readonly StoredJournalEntry[],
    checkpoint: null as Cp | null,
    head: null as string | null,
    async load() {
      const cp = s.checkpoint;
      const idx = cp ? records.findIndex((r) => r.cursor === cp.through) + 1 : 0;
      const journal = records.slice(idx).map((r) => ({ cursor: r.cursor, data: r.data.slice() }));
      const chk = cp ? { checkpoint: { through: cp.through, data: cp.data.slice() } } : {};
      return { ...chk, journal, head: s.head };
    },
    async append({ expected, idempotencyKey, data, barrier }: AppendIn) {
      const dup = records.find((r) => r.idempotencyKey === idempotencyKey);
      if (dup) return { cursor: dup.cursor };
      if (expected !== s.head) throw new FxFencedError(`fenced: ${expected} !== ${s.head}`);
      const cursor = String(records.length + 1);
      records.push({ cursor, idempotencyKey, data: data.slice(), barrier });
      s.head = cursor;
      return { cursor };
    },
    async saveCheckpoint({ through, data }: Cp) {
      s.checkpoint = { through, data: data.slice() };
    },
  };
  return s satisfies Persistence;
}

export type InMemoryPersistence = ReturnType<typeof createInMemoryPersistence>;
export * as chatgptSignIn from "libfx/chatgpt";
export * as grokSignIn from "libfx/grok";
export * from "./anthropic-shim.ts";
export * from "./guards.ts";
export * from "./harness.ts";
export * from "./llm-capture.ts";
export * from "./pg-persistence.ts";
export * from "./sse-usage.ts";
export * from "./transport-errors.ts";
