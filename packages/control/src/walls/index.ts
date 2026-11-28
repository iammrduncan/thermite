import type { WallBoundary, WallPlugin } from "@thermite/core/plugin";

export * from "./jail.ts";
export * from "./ssrf.ts";
export * from "./virtual-bash.ts";
export * from "./wall-microsandbox.ts";
export * from "./wall-os.ts";
export * from "./wall-tools.ts";
export * from "./worktree.ts";

type Req = { localShell?: boolean; externalCli?: boolean; preferredOrder?: readonly string[] };
export type WallSelectionRequirements = Readonly<Req>;
const STR: Record<WallBoundary, number> = { microvm: 4, container: 3, os: 2, wasm: 1, app: 0 };
const rank = (w: WallPlugin, pref?: readonly string[]) => {
  const i = pref?.findIndex((p) => p === w.id || p === w.capabilities.boundary) ?? -1;
  return i >= 0 ? 1000 - i : STR[w.capabilities.boundary];
};
export async function selectWallPlugin(walls: readonly WallPlugin[], req: Readonly<Req> = {}) {
  const ok = walls
    .filter((w) => !req.localShell || w.capabilities.localShell)
    .filter((w) => !req.externalCli || w.capabilities.externalCli)
    .sort((a, b) => rank(b, req.preferredOrder) - rank(a, req.preferredOrder));
  for (const w of ok) if ((await w.probeAvailable()).ok) return w;
  return null;
}
