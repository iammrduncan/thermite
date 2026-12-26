export const THERMITE_VERSION = "1.0.0-alpha.1" as const;

export const PACKAGE = {
  name: "@thermite/core",
  version: THERMITE_VERSION,
} as const;

export * from "./api/index.ts";
export * from "./bus/index.ts";
export * from "./campaign/index.ts";
export * from "./client.ts";
export * from "./errors.ts";
export * from "./git/index.ts";
export * from "./kb/index.ts";
export * from "./machine/index.ts";
export * from "./net/index.ts";
export * from "./plugin/index.ts";
export * from "./policy/index.ts";
export * from "./providers/index.ts";
export * from "./registries.ts";
export * from "./telemetry/index.ts";
