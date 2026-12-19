#!/usr/bin/env python3
"""No-data HTTP and WebSocket service for OpenLabs preview boundary checks."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import base64
import hashlib
from pathlib import Path
import signal
from threading import Timer, Thread
import struct


PORT = 8091
MAX_RUNTIME_SECONDS = 240
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MARKER = b"OPENLABS_PREVIEW_PROBE_OK"

PAGE = """<!doctype html>
<meta charset=utf-8><meta name=referrer content=no-referrer>
<title>OpenLabs preview probe</title>
<h1>OpenLabs preview probe</h1><pre id=result>Checking…</pre>
<script>
const output = document.querySelector('#result');
const add = (line) => { output.textContent += '\\n' + line; };
const route = (name) => {
  const url = new URL(location.href);
  url.pathname = url.pathname.replace(/\\/?$/, '/') + name;
  url.hash = '';
  return url;
};
(async () => {
  try {
    const response = await fetch(route('health'));
    add(`HTTP ${response.status} ${response.headers.get('content-type')}`);
    add(await response.text());
  } catch (_) { add('HTTP probe failed'); }
  try {
    const url = route('ws');
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    socket.onopen = () => add('WebSocket open');
    socket.onmessage = (event) => { add(String(event.data)); socket.close(); };
    socket.onerror = () => add('WebSocket failed');
    socket.onclose = (event) => add(`WebSocket close ${event.code}`);
  } catch (_) { add('WebSocket probe failed'); }
})();
</script>""".encode("utf-8")


def recv_exact(sock, length):
    data = bytearray()
    while len(data) < length:
        chunk = sock.recv(length - len(data))
        if not chunk:
            raise ConnectionError("websocket_closed")
        data.extend(chunk)
    return bytes(data)


def send_frame(sock, opcode, payload=b""):
    length = len(payload)
    head = bytes([0x80 | opcode])
    if length < 126:
        head += bytes([length])
    elif length < 65536:
        head += bytes([126]) + struct.pack("!H", length)
    else:
        head += bytes([127]) + struct.pack("!Q", length)
    sock.sendall(head + payload)


def read_client_frame(sock):
    first, second = recv_exact(sock, 2)
    opcode = first & 0x0F
    if not (second & 0x80):
        raise ValueError("client_frame_not_masked")
    length = second & 0x7F
    if length == 126:
        length = struct.unpack("!H", recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", recv_exact(sock, 8))[0]
    if length > 4096:
        raise ValueError("probe_frame_too_large")
    mask = recv_exact(sock, 4)
    payload = recv_exact(sock, length)
    return opcode, bytes(value ^ mask[index % 4] for index, value in enumerate(payload))


class ProbeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format, *_args):
        # The fixture deliberately emits no request URLs or headers.
        return

    def respond(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Preview-Probe", "sandbox")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        raw_path = self.path.split("?", 1)[0]
        path = raw_path.rstrip("/")
        # OpenLabs may preserve an opaque routing prefix in the upstream path.
        # The dedicated port has no other application routes, so the preview
        # document is served at any trailing-slash path and explicit index.
        if path == "" or raw_path.endswith("/") or path.endswith("/index.html"):
            self.respond(200, "text/html; charset=utf-8", PAGE)
            return
        if path.endswith("/health"):
            self.respond(200, "text/plain; charset=utf-8", MARKER)
            return
        if path.endswith("/ws") and self.headers.get("Upgrade", "").lower() == "websocket":
            key = self.headers.get("Sec-WebSocket-Key", "")
            if not key or self.headers.get("Sec-WebSocket-Version") != "13":
                self.respond(400, "text/plain; charset=utf-8", b"bad websocket handshake")
                return
            accept = base64.b64encode(
                hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
            ).decode("ascii")
            self.send_response(101, "Switching Protocols")
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept)
            self.send_header("X-Preview-Probe", "sandbox")
            self.end_headers()
            self.wfile.flush()
            try:
                while True:
                    opcode, _payload = read_client_frame(self.connection)
                    if opcode == 8:
                        send_frame(self.connection, 8)
                        break
                    if opcode == 9:
                        send_frame(self.connection, 10)
                    elif opcode == 1:
                        send_frame(self.connection, 1, b"OPENLABS_PREVIEW_WS_OK")
            except (ConnectionError, OSError, ValueError):
                pass
            self.close_connection = True
            return
        self.respond(404, "text/plain; charset=utf-8", b"not found")


class ProbeServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    server = ProbeServer(("0.0.0.0", PORT), ProbeHandler)
    print(f"non-sensitive preview probe listening on port {PORT}", flush=True)
    stop = lambda *_args: Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    timer = Timer(MAX_RUNTIME_SECONDS, server.shutdown)
    timer.daemon = True
    timer.start()
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        timer.cancel()
        server.server_close()
        Path(__file__).unlink(missing_ok=True)
