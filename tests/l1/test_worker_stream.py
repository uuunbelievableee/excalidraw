"""Exercise the standard library HTTP reader with synthetic worker streams."""
import gzip
import http.client
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from scripts.l1 import review_admin as admin


class WorkerStreamTests(unittest.TestCase):
    def setUp(self):
        self.d = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="l1-review-"))).resolve()
        admin.private(self.d/"worker", {"host": admin.PROJECT+"-abc-unbelievable1.vercel.app"})
        admin.private(self.d/"worker-key", "fixture")
        admin.private(self.d/"automation", "fixture")
        self.connection = self.enterContext(patch.object(admin.http.client, "HTTPSConnection")).return_value
        self.enterContext(patch.object(admin.ssl, "create_default_context"))
        self.capture = {"mode": "production", "action": "capture"}

    def respond(self, wire):
        sock = Mock()
        sock.makefile.return_value = io.BytesIO(b"HTTP/1.1 200 OK\r\n"+wire)
        response = http.client.HTTPResponse(sock)
        response.begin()
        self.connection.getresponse.return_value = response

    def chunks(self, *parts, complete=True):
        body = b"".join(b"%X\r\n" % len(part) + part + b"\r\n" for part in parts)
        self.respond(b"Transfer-Encoding: chunked\r\n\r\n" + body + (b"0\r\n\r\n" if complete else b""))

    def test_heartbeat_and_complete_large_reply_in_one_request(self):
        payload = {"ok": True, "files": {"01.png": "A"*4666668}}
        encoded = json.dumps(payload).encode()
        self.chunks(*([b" "*2048+b"\n"] * 40), encoded[:3], encoded[3:])
        self.assertEqual(admin.control(self.d, self.capture), payload)
        self.assertEqual(self.connection.request.call_args.args[3]["Accept-Encoding"], "identity")
        self.connection.request.assert_called_once()
        self.connection.close.assert_called_once()

    def test_interrupted_chunk_cannot_be_retried_or_mistaken_for_success(self):
        self.chunks(b"\n", b'{"ok":true}', complete=False)
        with self.assertRaises(http.client.IncompleteRead):
            admin.control(self.d, {"mode": "production", "action": "timing"})
        self.connection.request.assert_called_once()
        self.connection.close.assert_called_once()

    def test_public_probe_uses_the_same_identity_stream(self):
        self.chunks(b" "*2048+b"\n", b'{"padding":"', b"A"*1048576, b'"}')
        result = admin.control(self.d, {"mode": "production", "action": "probe"})
        self.assertTrue(result["padding"] == "A"*1048576)
        self.assertEqual(self.connection.request.call_args.args[3]["Accept-Encoding"], "identity")
        self.connection.request.assert_called_once()

    def test_total_timeout_is_not_extended_by_heartbeats(self):
        self.chunks(b"\n", b'{"ok":true}')
        with patch("time.monotonic", side_effect=[0, 2, 12]):
            with self.assertRaisesRegex(ValueError, "worker deadline"):
                admin.control(self.d, self.capture, timeout=10)
        self.connection.request.assert_called_once()
        self.connection.close.assert_called_once()

    def test_gzip_compatibility_and_size_limit(self):
        def response(data):
            blob = gzip.compress(data)
            self.respond(b"Content-Encoding: gzip\r\nContent-Length: %d\r\n\r\n" % len(blob) + blob)

        response(b' \n{"ok":true}')
        self.assertTrue(admin.control(self.d, self.capture)["ok"])
        response(b" "*5_000_001)
        with self.assertRaisesRegex(ValueError, "worker size"):
            admin.control(self.d, self.capture)
        response(b'{"ok":true}')
        self.assertTrue(admin.control(self.d, {"mode": "automation", "action": "capture"})["ok"])
        self.assertEqual(self.connection.request.call_args.args[3]["Accept-Encoding"], "gzip")

    def test_incomplete_content_length_rejected_even_if_json_parses(self):
        self.respond(b'Content-Length: 30\r\n\r\n{"ok":true}')
        with self.assertRaisesRegex(ValueError, "incomplete worker response"):
            admin.control(self.d, self.capture)
        self.connection.request.assert_called_once()
