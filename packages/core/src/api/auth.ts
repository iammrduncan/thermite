import { isInternalPrincipal } from "../policy/index.ts";
import type { DoorAuth } from "./types.ts";

/**
 * Pure Sans-I/O check matching Control's interactive owner-session credential boundary:
 * requires an active, non-revoked `owner_session` grant backed by a browser session (`session:*`)
 * or local loopback-dev session (`loopback-dev`), never a Bearer token (`token:*`) or internal
 * run principal (`run_worker` / `run_advisor`).
 */
export function isOwnerSessionAuth(auth: DoorAuth | null | undefined): boolean {
  return Boolean(
    auth?.grant &&
      !auth.grant.revoked &&
      !isInternalPrincipal(auth.callerKind) &&
      auth.grant.principalKind === "owner_session" &&
      !auth.principalId.startsWith("token:") &&
      (auth.grant.id.startsWith("session:") || auth.grant.id === "loopback-dev"),
  );
}

/**
 * Interactive owner browser session connected directly to Control (excluding WebRTC/Web-Pairing
 * relayed sessions where `viaWebPairing === true`).
 */
export function isDirectOwnerSessionAuth(auth: DoorAuth | null | undefined): boolean {
  return isOwnerSessionAuth(auth) && auth?.viaWebPairing !== true;
}
