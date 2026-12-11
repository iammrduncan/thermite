// The 9P session's fid and exclusive-open bookkeeping, as a Quint model of
// exactly the interleavings example-based tests cannot enumerate: an open is
// begun, and a clunk or a reset lands before the open finishes.
//
// Verify:
//   npx --yes @informalsystems/quint verify --main session \
//     --invariant inv packages/9pfs/spec/session.qnt
//
// The model mirrors engine.ts where it matters:
//   - Topen on the exclusive node RESERVES it when the open starts, not when
//     the open finishes (the reservation is excl in the model).
//   - A clunk or reset may land while the open is in flight. A finish on a
//     dead fid must release the reservation and never install the handle.
//     (Remove that guard from finishOpenDead and inv breaks — the orphaned
//     handle leak the engine's unit tests found.)
//   - A clunk of an open fid releases the device; a clunk of a merely bound
//     fid does not touch the reservation, which the in-flight open releases
//     itself at its own finish.
//
// State: fids bound but not open; fids holding an open handle; opens in
// flight; excl, the exclusive node's holders (reserved or installed).

module session {
  var fids: Set[int]
  var opened: Set[int]
  var pending: Set[int]
  var excl: int

  action init = all {
    fids' = Set(),
    opened' = Set(),
    pending' = Set(),
    excl' = 0,
  }

  // Tattach: bind a fresh fid.
  action attach(fid: int): bool = all {
    fid > 0,
    not(fids.union(opened).union(pending).contains(fid)),
    fids' = fids.union(Set(fid)),
    opened' = opened,
    pending' = pending,
    excl' = excl,
  }

  // Topen begins: reserve the exclusive node, remember the open is in flight.
  action beginOpen(fid: int): bool = all {
    fids.contains(fid),
    not(opened.union(pending).contains(fid)),
    excl == 0,
    fids' = fids,
    opened' = opened,
    pending' = pending.union(Set(fid)),
    excl' = excl + 1,
  }

  // The open finishes on a fid that is still bound: the reservation becomes
  // the installed handle, and the holder count stays as it was.
  action finishOpenLive(fid: int): bool = all {
    pending.contains(fid),
    fids.contains(fid),
    fids' = fids,
    opened' = opened.union(Set(fid)),
    pending' = pending.exclude(Set(fid)),
    excl' = excl,
  }

  // The open finishes on a fid that was clunked or reset away: release the
  // reservation, and never install the handle anywhere.
  action finishOpenDead(fid: int): bool = all {
    pending.contains(fid),
    not(fids.contains(fid)),
    fids' = fids,
    opened' = opened,
    pending' = pending.exclude(Set(fid)),
    excl' = excl - 1,
  }

  // Tclunk of an open fid: release the device with the fid.
  action clunkOpen(fid: int): bool = all {
    opened.contains(fid),
    fids' = fids.exclude(Set(fid)),
    opened' = opened.exclude(Set(fid)),
    pending' = pending,
    excl' = excl - 1,
  }

  // Tclunk of a bound (or in-flight) fid: the reservation, if any, is the
  // pending open's to release at its own finish.
  action clunkBound(fid: int): bool = all {
    fids.union(pending).contains(fid),
    not(opened.contains(fid)),
    fids' = fids.exclude(Set(fid)),
    opened' = opened,
    pending' = pending,
    excl' = excl,
  }

  // A second Tversion, or a torn-down connection: everything goes.
  action reset = all {
    fids' = Set(),
    opened' = Set(),
    pending' = Set(),
    excl' = 0,
  }

  // One step: any enabled transition. `any` is the nondeterministic choice.
  action step = any {
    attach(1),
    attach(2),
    beginOpen(1),
    beginOpen(2),
    finishOpenLive(1),
    finishOpenLive(2),
    finishOpenDead(1),
    finishOpenDead(2),
    clunkOpen(1),
    clunkOpen(2),
    clunkBound(1),
    clunkBound(2),
    reset,
  }

  // The invariants the engine owes its clients:
  //   excl bounds the exclusive node to one holder at a time, reserved or
  //   installed; an installed handle is always on a live fid (no orphans);
  //   and the bookkeeping agrees with what the sets say it holds.
  val inv = and {
    excl >= 0,
    excl <= 1,
    size(opened.exclude(fids)) == 0,
    excl == size(pending) + size(opened),
  }
}
