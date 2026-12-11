# thermite-9pfs — the devices of this machine as a 9P file system

A strict 9P2000 (styx) file server over Thermite's device abstraction: every
device the plugins probe becomes a directory under `devices/`, and every file
in it is one plugin call — nothing invented. Sessions negotiate `9P2000`
(with an optional `+verbose` capability), answer with the canonical v9fs
error literals, and refuse malformed frames rather than guessing.

## In practice

Acme over the mount, in plan9web's browser — the device as a directory,
its probe, its live telemetry, and a measurement answered in a win:

![Acme: thermite mounted over WebSocket](acme.png)

The Plan 9 way: srv the server, and the hardware is files (transcripts
trimmed; a plan9web namespace against the compose stack's WebSocket — jq
is in plan9web's own bin):

    $ mkdir /n/thermite
    $ srv -mc ws!127.0.0.1:19565!9p thermite /n/thermite
    $ cat /n/thermite/devices/cpu-0/info | jq
    {
      "id": "cpu-0",
      "kind": "cpu",
      "name": "unknown (6 cores)",
      "cpuCores": 6,
      "memoryBytes": 8232710144,
      "capabilities": [
        "cpu",
        "arm64"
      ],
      "plugin": "device-cpu"
    }

The whole job lifecycle fits in one rc block — the block's stdin is the
`use` file, so the device is held exactly while the block runs, and even
the `drained` check inside it reports the allocation (demos/job.rc):

    $ { cat /n/thermite/devices/cpu-0/drained
        echo '{"command":["/bin/sh","-c","uname -srm"]}' \
          > /n/thermite/devices/cpu-0/measure
        cat /n/thermite/devices/cpu-0/measure
      } < /n/thermite/devices/cpu-0/use
    {"drained":false,"detail":"device allocated"}
    {"id":"cpu-0","ok":true,"exitCode":0}
    $ echo the block ended: cpu-0 is released
    the block ended: cpu-0 is released

Two clients, one device — the second refused while the first holds, served
the moment it releases (demos/contend.rc):

    $ srv -mc ws!127.0.0.1:19565!9p thermite /n/a
    $ srv -mc ws!127.0.0.1:19565!9p thermite /n/b
    $ { sleep 3 } < /n/a/devices/cpu-0/use &
    $ sleep 1; cat /n/b/devices/cpu-0/use
    cat: can't open /n/b/devices/cpu-0/use: ... Device or resource busy
    $ sleep 3; cat /n/b/devices/cpu-0/use
    {"THERMITE_DEVICE_IDS":"cpu-0"}

From plan9port, without mounting anything — one command per connection
over TCP, and the `l` in the stat line flags `use` exclusive (DMEXCL):

    $ 9p -n -a tcp!127.0.0.1!19564 ls /devices
    cpu-0
    $ 9p -n -a tcp!127.0.0.1!19564 stat /devices/cpu-0/use
    'use' 'thermite' 'thermite' 'thermite' q (0001000000000003 0 l) m 04000000444 ...
    $ echo '{"command":["/bin/sh","-c","uname -s"]}' \
      | 9p -n -a tcp!127.0.0.1!19564 write /devices/cpu-0/measure
    $ 9p -n -a tcp!127.0.0.1!19564 read /devices/cpu-0/measure | jq
    {
      "id": "cpu-0",
      "ok": true,
      "exitCode": 0
    }

## The tree

    /devices/<id>/info      probe(): the device's description, one JSON line
    /devices/<id>/status    telemetry(): utilization, temperature, memory
    /devices/<id>/drained   checkDrained(): whether the device is quiescent
    /devices/<id>/use       allocate(): an open holds the device (DMEXCL), the
                            first read is the job environment, clunk releases
    /devices/<id>/measure   measure(): write {"command": [...], "timeoutMs": n},
                            then read the result once it has finished

Everything else at the mount root is the connection's own writable scratch,
in memory. Device files are read-only and owned by `thermite`; `measure` is
the one file a session writes. A measurement runs in the server's
environment — the command executes as the server user, and its last stdout
line, if a JSON object of numbers, comes back as the measurement's metrics,
the same shape a harness parses from a measurement stream.

These are the calls the management interface already consumes, not new
operations: the runner ships the same `probe()` at enrollment (machines
show those `DeviceInfo` records in the UI), its heartbeat ships the same
`telemetry()`, its worker gates each job on the same `checkDrained()` and
parses each job's last stdout line with the same `parseLastLineMetrics`.
The tree exposes the device plane as files; the campaign plane above it —
runs, trials, judges — stays where the UI keeps it.

## The bus as files

With `--nats URL` the server also connects to a NATS bus and serves it as a
tree at `/nats` — srv(4)'s idea, applied to a message bus: the bus's own
primitives were already file-shaped. A subject is one file name, dots and
all (a 9P walk cannot tell a directory from a last component, so the tree
is flat where srv's is); wildcards are file names like any other, because
the walk does no globbing.

    /nats/pub/<subject>            write-only: each write publishes a message
    /nats/sub/<subject>            open subscribes; each read blocks for the
                                   next message, '\n' ending each so `cat`
                                   streams them as lines; clunk unsubscribes
    /nats/queue/<group>/<subject>  as sub, in the queue group
    /nats/req/<subject>            write the request, read the reply — it
                                   blocks until the reply, and the answer
                                   stays on the file, so `9p write` and
                                   `9p read` (two connections) both see it

    $ 9p -n -a tcp!host!19664 write /nats/req/t.demo.echo <<< 'ping'
    $ 9p -n -a tcp!host!19664 read /nats/req/t.demo.echo
    echo:ping

The directories list nothing: core NATS has no registry of subjects, so `ls`
is empty and every valid subject exists by construction. Delivery is
at-most-once, as the bus is — a message published while no sub file is open
is not seen, and a live stream cannot be rewound. `--nats-nkey SEED`
authenticates to the bus; `--nats-timeout MS` bounds a request (default
5000). A request with no responder is an error the read shows, by the
server's 503 no-responders signal.

For thermite's own bus, the subjects are already file-shaped:
`t.run.<id>.live.<src>` streams a run's live events,
`t.machine.<id>.hb` a machine's heartbeats, `t.machine.<id>.job.dispatch`
carries a dispatch. With the bus mounted, a shell watches the fleet as
files — and it is the same mount as the devices, one namespace for both.
When the bus is authenticated, the server needs a principal: give it an
NKey with `--nats-nkey`, as a runner's.

## Running it

    thermite-9pfs [--stdio] [--tcp PORT] [--host ADDR] [--ws PORT] [--token TOKEN] [--demo] [--devices ID,ID]

With no transport flag, one session runs on stdin/stdout. `--demo` adds the
labelled demo device to the probed hardware; `--devices` serves only the
listed device ids. Defaults worth knowing: 128 connections per listener, 256
in-flight requests per session, 16 K blocks of 64 KiB scratch per connection.

The full stack — control, authenticated NATS JetStream, PostgreSQL, and this
server, every port on 127.0.0.1:

    docker compose -f deploy/compose.9p.yaml up --build -d

serves raw 9P on tcp://127.0.0.1:19564 and one frame per binary message at
ws://127.0.0.1:19565/9p.

## Mounting, and the demos

The scripts in `demos/` assume the tree is already mounted, per their header
comments — the `srv` line belongs outside them. Mount once, then run the
scripts that use what you need. From plan9web's Node machine, against the
compose stack's WebSocket:

    mkdir /n/thermite
    srv -mc ws!127.0.0.1:19565!9p thermite /n/thermite
    rc /demos/probe.rc

`srv -m` mounts read-only; `srv -mc` also allows creates at the mount root,
which Plan 9 refuses without the flag and which the scratch namespace wants.
`contend.rc` is the one demo that needs the srv line twice — one mount per
client, at `/n/a` and `/n/b`. Mounts are per-process namespaces: a `srv`
in one shell does not reach another, so a mount made in a win window stays
in that window's rc — for Acme to see the tree, srv in the shell that
execs acme.

From plan9port instead, one command per connection over TCP:

    9p -n -a tcp!127.0.0.1!19564 ls /devices
    9p -n -a tcp!127.0.0.1!19564 read /devices/cpu-0/info
    9p -n -a tcp!127.0.0.1!19564 stat /devices/cpu-0/use
    9p -n -a tcp!127.0.0.1!19564 read /devices/cpu-0/use
    echo '{"command":["/bin/sh","-c","uname -s"]}' \
      | 9p -n -a tcp!127.0.0.1!19564 write /devices/cpu-0/measure
    9p -n -a tcp!127.0.0.1!19564 read /devices/cpu-0/measure

(`-n`: mount without authentication, which is what this server answers to
Tauth.)

| script | use |
| --- | --- |
| probe.rc | inventory: every probed device with its description |
| job.rc | the whole job lifecycle in one block: check drained, hold cpu-0 for exactly the block, measure, release |
| contend.rc | two clients, one device: the second is refused while the first holds |
| metrics.rc | a measurement's last stdout line is the metrics object a harness parses |
| onemeasure.rc | one measurement at a time: a second command is refused while one runs |
| watch.rc | poll live telemetry: every cat is a fresh plugin call |
| scratch.rc | the per-connection writable namespace: create, read, rename, remove |

## Tests

    VIRGIL=path/to/virgil node scripts/test.mjs 'packages/9pfs/tests/*.test.ts'

Conformance (virgil's 9P2000 corpus): 196/196 over TCP; the WebSocket port
runs the 166 tests its transport can carry. The demos are tested too, through
plan9web's Node machine against a server spawned from source — set PLAN9WEB
to its checkout (default `~/src/plan9web`) or those tests skip. The session's
fid and exclusive-open interleavings are additionally model-checked:

    npx --yes @informalsystems/quint verify --main session \
      --invariant inv packages/9pfs/spec/session.qnt

which proves, over all interleavings of attach, open-begin, open-finish,
clunk, and reset: the exclusive node has at most one holder at a time, an
installed handle is always on a live fid, and the bookkeeping agrees with
the fids it tracks.

## Security

Every port binds to 127.0.0.1, and that is the trust boundary: `measure`
executes commands as the server user, so reachability is authorization.
The WebSocket has an optional bearer token (`--token`); TCP has none. Where
a real gate belongs: Plan 9 authenticates at mount time — Tauth against
factotum before the attach, the way fossil fronts an auth server — and
per-operation enforcement is only permission bits, which this server already
applies from the attach's uname. So an auth hook belongs at the attach (or
per-connection, for WebSocket relays); plan9web's mount driver never issues
Tauth at all, so its clients rely on the connection-level gate. Until one
exists, keep the ports on loopback.
