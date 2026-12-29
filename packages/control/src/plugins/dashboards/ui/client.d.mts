export declare function formatDimensionValue(
  dim: string,
  raw: unknown,
  labelMaps?: Record<string, Record<string, string>>,
): string;
export declare function createStatQueryBatcher(
  client: {
    call: (action: string, input: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  },
  opts?: { maxMeasures?: number },
): {
  query(spec: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<unknown>;
};
export declare function loadDashboardLabelMaps(
  client: {
    call: (action: string, input: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  },
  opts?: { force?: boolean; nowMs?: number; ttlMs?: number },
): Promise<{
  machineNameById: Record<string, string>;
  runNameById: Record<string, string>;
  campaignNameById: Record<string, string>;
  providerNameById: Record<string, string>;
}>;
export declare function registerDashboardsUi(runtime?: unknown): () => void;
