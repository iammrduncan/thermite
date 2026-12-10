// Canonical error strings: Linux v9fs's exact-match literals from
// fs/9p/error.c — the contract a 9P2000 server is graded against, and what
// a v9fs kernel client maps to errno. Anything else reads as EIO. Every
// factory takes the verbose-mode detail tail; the canonical literal is the
// bare ename on a plain 9P2000 session.

export class FsError extends Error {
  readonly canon: string;
  readonly detail?: string;
  // A pinned ename: some answers (the server-owned .verbose subtree) are
  // exactly the canonical literal, whatever the session negotiated.
  readonly bare: boolean;
  constructor(canon: string, detail?: string, bare = false) {
    super(detail ? `${canon}: ${detail}` : canon);
    this.name = "FsError";
    this.canon = canon;
    this.detail = detail;
    this.bare = bare;
  }
}

const mk =
  (canon: string) =>
  (detail?: string): FsError =>
    new FsError(canon, detail);

export const Err = {
  noExist: mk("No such file or directory"),
  exist: mk("File exists"),
  notDir: mk("Not a directory"),
  isDir: mk("Is a directory"),
  badChar: mk("Invalid argument"),
  badArg: mk("Invalid argument"),
  perm: mk("Permission denied"),
  inUse: mk("Device or resource busy"),
  io: mk("Input/output error"),
  toobig: mk("File too large"),
  noSpace: mk("No space left on device"),
  badfd: mk("Bad file descriptor"),
  notEmpty: mk("Directory not empty"),
  noSys: mk("Function not implemented"),
  noCreate: mk("Operation not permitted"),
  negOff: mk("Invalid argument"),
  // The refusal for a server-owned synthetic, never carrying a detail.
  pinned: (canon: string) => new FsError(canon, undefined, true),
} as const;
