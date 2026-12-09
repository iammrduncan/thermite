#!/usr/bin/env python3
"""Thermite in-wall Jupyter ZMQ <-> Unix domain socket bridge.

Mounted read-only at /opt/thermite-nb/bridge.py inside notebook containers
(or invoked directly on --wall host). Requires only Python 3 stdlib +
jupyter_client/pyzmq (zero JupyterLab on runners, zero open TCP ports).
"""

import argparse
import base64
import datetime
import json
import os
import secrets
import signal
import socket
import sys
import threading
import time

# Read and IMMEDIATELY scrub the bridge auth token before importing or spawning
# any user-visible kernel machinery so cells can never inspect it via os.environ.
_BRIDGE_TOKEN = os.environ.pop("THERMITE_NB_BRIDGE_TOKEN", "")


def _json_default(obj):
    if isinstance(obj, (datetime.datetime, datetime.date)):
        return obj.isoformat()
    if isinstance(obj, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(obj)).decode("ascii")
    return str(obj)


class UnixJsonConn:
    """Thread-safe NDJSON writer / line reader over a Unix domain socket."""

    def __init__(self, sock_path: str):
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.connect(sock_path)
        self._rfile = self._sock.makefile("rb")
        self._lock = threading.Lock()
        self._closed = False

    def send(self, payload: dict) -> None:
        raw = (json.dumps(payload, default=_json_default, separators=(",", ":")) + "\n").encode(
            "utf-8"
        )
        with self._lock:
            if not self._closed:
                self._sock.sendall(raw)

    def recv(self):
        line = self._rfile.readline()
        if not line:
            return None
        return json.loads(line.decode("utf-8"))

    def close(self) -> None:
        with self._lock:
            self._closed = True
            try:
                self._sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self._sock.close()
            except OSError:
                pass


def _pump_sockets(src: socket.socket, dst: socket.socket) -> None:
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        for s in (dst, src):
            try:
                s.shutdown(socket.SHUT_WR)
            except OSError:
                pass


def _start_local_egress_bridge(egress_sock_path: str):
    """Bridges container-local 127.0.0.1:<ephemeral> TCP -> runner Unix egress socket."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(64)
    port = srv.getsockname()[1]

    def _serve():
        while True:
            try:
                client, _ = srv.accept()
            except OSError:
                break

            def _handle(conn: socket.socket):
                upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    upstream.connect(egress_sock_path)
                except OSError:
                    conn.close()
                    upstream.close()
                    return
                t1 = threading.Thread(target=_pump_sockets, args=(conn, upstream), daemon=True)
                t2 = threading.Thread(target=_pump_sockets, args=(upstream, conn), daemon=True)
                t1.start()
                t2.start()
                t1.join()
                t2.join()
                for s in (conn, upstream):
                    try:
                        s.close()
                    except OSError:
                        pass

            threading.Thread(target=_handle, args=(client,), daemon=True).start()

    threading.Thread(target=_serve, daemon=True).start()
    return srv, port


def _kernel_pid(km) -> int | None:
    prov = getattr(km, "provisioner", None)
    proc = getattr(prov, "process", None) if prov is not None else None
    if proc is None:
        proc = getattr(km, "kernel", None)
    pid = getattr(proc, "pid", None)
    return int(pid) if isinstance(pid, int) and pid > 0 else None


def _encode_buffers(buffers) -> list[str]:
    out = []
    for buf in buffers or ():
        out.append(base64.b64encode(bytes(buf)).decode("ascii"))
    return out


def _decode_buffers(encoded) -> list[bytes]:
    out = []
    for item in encoded or ():
        if isinstance(item, str):
            out.append(base64.b64decode(item.encode("ascii")))
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Thermite notebook kernel bridge")
    parser.add_argument("--sock", required=True, help="Path to runner Unix domain socket")
    parser.add_argument("--kernel", default="python3", help="Jupyter kernel spec name")
    parser.add_argument("--egress-sock", default="", help="Optional Unix socket for filtered HTTP egress")
    args = parser.parse_args()

    if not _BRIDGE_TOKEN:
        sys.stderr.write("THERMITE_NB_BRIDGE_TOKEN is required\n")
        return 2

    conn = UnixJsonConn(args.sock)
    conn.send({"type": "auth", "token": _BRIDGE_TOKEN, "pid": os.getpid()})
    ack = conn.recv()
    if not isinstance(ack, dict) or ack.get("type") != "auth_ok":
        sys.stderr.write("Bridge authentication rejected by runner\n")
        conn.close()
        return 3

    kernel_env = dict(os.environ)
    kernel_env.pop("THERMITE_NB_BRIDGE_TOKEN", None)

    egress_srv = None
    if args.egress_sock and os.path.exists(args.egress_sock):
        egress_srv, proxy_port = _start_local_egress_bridge(args.egress_sock)
        proxy_url = f"http://127.0.0.1:{proxy_port}"
        kernel_env["HTTP_PROXY"] = proxy_url
        kernel_env["HTTPS_PROXY"] = proxy_url
        kernel_env["http_proxy"] = proxy_url
        kernel_env["https_proxy"] = proxy_url
        kernel_env["NO_PROXY"] = "localhost,127.0.0.1"
        kernel_env["no_proxy"] = "localhost,127.0.0.1"

    try:
        import zmq
        from jupyter_client import KernelManager
    except Exception as exc:
        conn.send({"type": "error", "code": "KERNEL_SPEC_MISSING", "detail": str(exc)})
        conn.close()
        return 4

    km = KernelManager(kernel_name=args.kernel)
    km.ip = "127.0.0.1"
    km.transport = "tcp"
    km.session.key = secrets.token_bytes(32)
    km.start_kernel(env=kernel_env)

    kc = km.client()
    kc.start_channels()
    try:
        kc.wait_for_ready(timeout=30)
    except Exception as exc:
        conn.send({"type": "error", "code": "KERNEL_START_TIMEOUT", "detail": str(exc)})
        km.shutdown_kernel(now=True)
        conn.close()
        return 5

    stop_event = threading.Event()
    restarting = threading.Event()
    channel_lock = threading.Lock()
    state = {"kc": kc}

    def _channel_sockets():
        cur = state["kc"]
        return (
            ("iopub", cur.iopub_channel.socket),
            ("shell", cur.shell_channel.socket),
            ("stdin", cur.stdin_channel.socket),
            ("control", cur.control_channel.socket),
        )

    def _poll_loop():
        while not stop_event.is_set():
            if restarting.is_set():
                time.sleep(0.02)
                continue
            with channel_lock:
                pairs = _channel_sockets()
                session = state["kc"].session
            poller = zmq.Poller()
            sock_to_name = {}
            for name, zsock in pairs:
                if zsock is not None and not zsock.closed:
                    poller.register(zsock, zmq.POLLIN)
                    sock_to_name[zsock] = name
            try:
                events = dict(poller.poll(timeout=50))
            except zmq.ZMQError:
                time.sleep(0.02)
                continue
            for zsock, ev in events.items():
                if not (ev & zmq.POLLIN):
                    continue
                ch_name = sock_to_name.get(zsock)
                if not ch_name:
                    continue
                try:
                    _ident, msg = session.recv(zsock, mode=zmq.NOBLOCK)
                except Exception:
                    continue
                if not msg:
                    continue
                conn.send(
                    {
                        "type": "msg",
                        "channel": ch_name,
                        "header": msg.get("header") or {},
                        "parent_header": msg.get("parent_header") or {},
                        "metadata": msg.get("metadata") or {},
                        "content": msg.get("content") or {},
                        "buffers": _encode_buffers(msg.get("buffers")),
                    }
                )
            if not restarting.is_set() and not km.is_alive() and not stop_event.is_set():
                conn.send({"type": "kernel_died", "kernel_pid": _kernel_pid(km)})
                stop_event.set()
                break

    poll_thread = threading.Thread(target=_poll_loop, daemon=True)
    poll_thread.start()

    def _on_sigterm(_signum, _frame):
        stop_event.set()

    def _on_sigint(_signum, _frame):
        try:
            if not stop_event.is_set() and not restarting.is_set():
                km.interrupt_kernel()
        except Exception:
            pass

    signal.signal(signal.SIGTERM, _on_sigterm)
    signal.signal(signal.SIGINT, _on_sigint)

    conn.send({"type": "ready", "kernel_pid": _kernel_pid(km), "kernel_name": args.kernel})

    try:
        while not stop_event.is_set():
            frame = conn.recv()
            if frame is None:
                break
            ftype = frame.get("type")
            if ftype == "msg":
                ch = frame.get("channel")
                if ch not in ("shell", "control", "stdin"):
                    continue
                with channel_lock:
                    cur = state["kc"]
                    zsock = getattr(cur, f"{ch}_channel").socket
                    msg_dict = {
                        "header": frame.get("header") or {},
                        "parent_header": frame.get("parent_header") or {},
                        "metadata": frame.get("metadata") or {},
                        "content": frame.get("content") or {},
                    }
                    cur.session.send(zsock, msg_dict, buffers=_decode_buffers(frame.get("buffers")))
            elif ftype == "interrupt":
                km.interrupt_kernel()
                conn.send({"type": "ack", "op": "interrupt"})
            elif ftype == "restart":
                restarting.set()
                try:
                    with channel_lock:
                        state["kc"].stop_channels()
                        km.restart_kernel(now=False)
                        next_kc = km.client()
                        next_kc.start_channels()
                        next_kc.wait_for_ready(timeout=30)
                        state["kc"] = next_kc
                finally:
                    restarting.clear()
                conn.send({"type": "restarted", "kernel_pid": _kernel_pid(km)})
            elif ftype == "ping":
                conn.send({"type": "pong", "kernel_pid": _kernel_pid(km), "alive": km.is_alive()})
            elif ftype == "shutdown":
                break
    finally:
        stop_event.set()
        try:
            with channel_lock:
                state["kc"].stop_channels()
        except Exception:
            pass
        try:
            if km.is_alive():
                km.shutdown_kernel(now=False)
        except Exception:
            try:
                km.shutdown_kernel(now=True)
            except Exception:
                pass
        if egress_srv is not None:
            try:
                egress_srv.close()
            except OSError:
                pass
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
