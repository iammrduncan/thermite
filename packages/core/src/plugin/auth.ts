import type { DoorAuth } from "../api/types.ts";
import type { RouteReq, RouteRes } from "./types.ts";

type P<X> = Promise<X>;
type R<X> = Readonly<X>;
type StrMap = R<Record<string, string>>;

export type AuthResolveRequest = R<{
  headers: StrMap;
  remoteAddress?: string;
  nowMs: number;
  viaWebPairing?: boolean;
}>;

export type AuthStatusExtension = R<{
  hasOwner?: boolean;
  username?: string;
  displayName?: string;
  avatarUrl?: string;
  extra?: R<Record<string, unknown>>;
}>;

export type AuthProvider = R<{
  id: string;
  version: string;
  readonly supportsMultiUser?: boolean;
  resolveSession(req: AuthResolveRequest): P<DoorAuth | null> | DoorAuth | null;
  getStatusExtension?(
    req: AuthResolveRequest,
    auth: DoorAuth | null,
  ): P<AuthStatusExtension | null> | AuthStatusExtension | null;
  handleAuthRoute?(req: RouteReq): P<RouteRes | null> | RouteRes | null;
}>;

export type AuthPlugin = AuthProvider;
