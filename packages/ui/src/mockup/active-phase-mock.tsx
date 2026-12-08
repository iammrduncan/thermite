import type { MockupPhaseMockModule } from "./phase-types.ts";

/**
 * Baseline no-op mock hooks. When `scripts/mockup-server.mjs` builds a phase
 * from `docs/plan/v1/mockups/<slug>/`, it replaces this file in the scratch
 * staging tree with that phase's optional `mock.ts`.
 */
export const phaseMock: MockupPhaseMockModule = {};

export default phaseMock;
