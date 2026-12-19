import http.client
import socket
import threading
import unittest

from openlabs_preview_probe_server import MARKER, ProbeHandler, ProbeServer


class PreviewProbeServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ProbeServer(("127.0.0.1", 0), ProbeHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def test_http_probe_contains_only_public_marker(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        connection.request("GET", "/preview/health?capability=fixture")
        response = connection.getresponse()
        body = response.read()
        self.assertEqual(response.status, 200)
        self.assertEqual(body, MARKER)
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(response.getheader("Referrer-Policy"), "no-referrer")
        self.assertEqual(response.getheader("X-Preview-Probe"), "sandbox")
        connection.close()

    def test_preview_document_supports_opaque_routing_prefix(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        connection.request("GET", "/opaque/preview/")
        response = connection.getresponse()
        body = response.read()
        self.assertEqual(response.status, 200)
        self.assertIn(b"OpenLabs preview probe", body)
        self.assertEqual(response.getheader("Referrer-Policy"), "no-referrer")
        connection.close()

    def test_websocket_probe_upgrades_and_returns_fixed_marker(self):
        client = socket.create_connection(("127.0.0.1", self.port), timeout=2)
        client.sendall(
            (
                "GET /preview/ws?capability=fixture HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Version: 13\r\n"
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
            ).encode("ascii")
        )
        response = bytearray()
        while not response.endswith(b"\r\n\r\n"):
            response.extend(client.recv(1))
        self.assertTrue(response.startswith(b"HTTP/1.1 101"))
        self.assertIn(b"X-Preview-Probe: sandbox\r\n", response)

        payload = b"go"
        mask = b"abcd"
        masked = bytes(value ^ mask[i % 4] for i, value in enumerate(payload))
        client.sendall(bytes([0x81, 0x80 | len(payload)]) + mask + masked)
        first, second = client.recv(2)
        self.assertEqual(first & 0x0F, 1)
        length = second & 0x7F
        self.assertEqual(client.recv(length), b"OPENLABS_PREVIEW_WS_OK")
        client.sendall(bytes([0x88, 0x80]) + b"wxyz")
        client.close()


if __name__ == "__main__":
    unittest.main()
