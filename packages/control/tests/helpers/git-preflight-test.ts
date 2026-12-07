import { parseGitRemoteUrl, validateSafeRepoUrl } from "@thermite/core/git";
import type { GitPreflightCache, RemoteAccessProbeResult } from "../../src/git/index.ts";

/**
 * Deterministic offline GitPreflightCache for legacy unit tests that use synthetic
 * RFC 2606 / example remote URLs (e.g. `https://example.test/parity.git`) to test
 * non-Git Control surfaces (RBAC, KB, steering, credential matching).
 *
 * P2 Git lifecycle tests (`p2-git-lifecycle.test.ts`, `p2-control.test.ts`) MUST NOT
 * use this mock — they exercise the real `createGitPreflightCache()` + `probeRemoteAccess()`.
 */
export function createMockGitPreflightCache(opts?: {
  readable?: boolean;
  pushable?: boolean;
}): GitPreflightCache {
  const readable = opts?.readable ?? true;
  const pushable = opts?.pushable ?? false;

  const makeResult = (
    repoUrl: string | undefined | null,
    requireRemotePush?: boolean,
  ): RemoteAccessProbeResult => {
    const trimmed = repoUrl?.trim() ?? "";
    if (!trimmed) {
      const blocked = Boolean(requireRemotePush);
      return {
        readable: true,
        pushable: false,
        resolvedGitMode: "internal_managed",
        pushCheckMethod: "none",
        warnings: blocked ? ["Remote push is required, but no repository URL was configured."] : [],
        detail: "No repository URL configured; using internal managed repository.",
        ...(blocked
          ? {
              error: "Remote push is required, but no repository URL was configured.",
              blockedByRequireRemotePush: true,
            }
          : {}),
        checkedAt: Date.now(),
      };
    }
    const valid = validateSafeRepoUrl(trimmed);
    if (!valid.ok) {
      return {
        readable: false,
        pushable: false,
        resolvedGitMode: "internal_mirror",
        pushCheckMethod: "none",
        warnings: [valid.error],
        detail: valid.error,
        error: valid.error,
        checkedAt: Date.now(),
      };
    }
    const parsed = parseGitRemoteUrl(trimmed);
    const pushCheckMethod =
      parsed?.transport === "local"
        ? "local_fs"
        : parsed?.transport === "ssh"
          ? "ssh_receive_pack"
          : "https_receive_pack";
    const resolvedGitMode = pushable ? "remote_push" : "internal_mirror";
    const blocked = Boolean(requireRemotePush && !pushable);
    return {
      readable,
      pushable,
      resolvedGitMode,
      pushCheckMethod,
      warnings: blocked
        ? ["Remote push is required, but the upstream repository rejected push access."]
        : [],
      detail: pushable
        ? "Mock remote is readable and pushable."
        : "Mock remote is readable (internal mirror).",
      ...(blocked
        ? {
            error: "Remote push is required, but the upstream repository rejected push access.",
            blockedByRequireRemotePush: true,
          }
        : {}),
      checkedAt: Date.now(),
    };
  };

  return {
    async probe(repoUrl, _auth, probeOpts) {
      return makeResult(repoUrl, probeOpts?.requireRemotePush);
    },
    get() {
      return undefined;
    },
    invalidate() {},
    clear() {},
    get size() {
      return 0;
    },
  };
}
