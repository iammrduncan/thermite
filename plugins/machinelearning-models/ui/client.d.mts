export type OrganizedModelFile<
  T extends { path: string; sizeBytes: number } = { path: string; sizeBytes: number },
> = T & {
  isWeight: boolean;
};

export type ModelShardGroup<
  T extends { path: string; sizeBytes: number } = { path: string; sizeBytes: number },
> = {
  key: string;
  label: string;
  totalBytes: number;
  files: OrganizedModelFile<T>[];
};

export function organizeModelFiles<T extends { path: string; sizeBytes: number }>(
  rawFiles: readonly T[],
): {
  shardGroups: ModelShardGroup<T>[];
  files: OrganizedModelFile<T>[];
  allSorted: OrganizedModelFile<T>[];
};

export function registerMachineLearningModelsUi(runtime?: unknown): () => void;
