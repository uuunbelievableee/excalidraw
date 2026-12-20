#!/usr/bin/env python3
"""Offline TLS/authentication regression for the session-to-editor probe."""

from __future__ import annotations

import json
import os
import ssl
import subprocess
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from openlabs_session_gateway_probe import ProbeFailure, run_comparison


class ProbeFlowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.cert = self.root / "probe-cert.pem"
        self.key = self.root / "probe-key.pem"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=127.0.0.1",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-keyout",
                str(self.key),
                "-out",
                str(self.cert),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.session_status = 200
        self.direct_preview_status = 200
        self.gateway_editor_status = 200
        self.access_key = "a" * 64
        self.gateway_password = "fixture-gateway-password-2026"

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def send(self, status, body=b"", headers=()):
                self.send_response(status)
                for name, value in headers:
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.server.role == "board":
                    self.send(200, b"<form name='accessKey'></form>")
                    return
                if self.server.role == "preview":
                    query = urlsplit(self.path).query
                    if query != "cap=fixture-capability":
                        self.send(403, b"preview capability missing")
                    elif self.server.test.direct_preview_status != 200:
                        self.send(
                            self.server.test.direct_preview_status,
                            b"upstream unavailable",
                        )
                    else:
                        self.send(
                            200,
                            b"<!doctype html><title>code-server login</title>",
                            [("Content-Type", "text/html; charset=utf-8")],
                        )
                    return
                if self.headers.get("Cookie", "").startswith(
                    "__Host-gateway-session=fixture-session"
                ):
                    if self.server.test.gateway_editor_status != 200:
                        self.send(self.server.test.gateway_editor_status, b"upstream unavailable")
                        return
                    body = b"<!doctype html><title>code-server login</title>"
                    self.send(200, body, [("Content-Type", "text/html; charset=utf-8")])
                else:
                    body = (
                        b'<form><input type="hidden" name="challenge" '
                        b'value="fixture-challenge-with-enough-length"></form>'
                    )
                    self.send(
                        401,
                        body,
                        [
                            ("Content-Type", "text/html; charset=utf-8"),
                            (
                                "Set-Cookie",
                                "__Host-gateway-origin=fixture-origin; Path=/; Secure; HttpOnly",
                            ),
                        ],
                    )

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                if self.server.role == "board":
                    if self.path.endswith("access=1"):
                        form = parse_qs(body.decode())
                        if form.get("accessKey") != [self.server.test.access_key]:
                            self.send(401)
                            return
                        self.send(
                            200,
                            b"authorized",
                            [
                                (
                                    "Set-Cookie",
                                    "__Host-ai-builder-editor=fixture-app; Path=/; Secure; HttpOnly; SameSite=Strict",
                                )
                            ],
                        )
                        return
                    if self.headers.get("Cookie") != "__Host-ai-builder-editor=fixture-app":
                        self.send(401, b'{"error":"access_required"}', [("Content-Type", "application/json")])
                        return
                    if self.server.test.session_status != 200:
                        self.send(
                            self.server.test.session_status,
                            b'{"error":"session_unavailable"}',
                            [("Content-Type", "application/json")],
                        )
                        return
                    gateway = self.server.test.gateway_origin
                    expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
                    response = json.dumps(
                        {
                            "status": "ready",
                            "provider": "same-site-gateway",
                            "previewUrl": gateway + "/",
                            "expiresAt": expires,
                        }
                    ).encode()
                    self.server.test.request_id = self.headers.get(
                        "X-Vscode-Session-Request-Id"
                    )
                    self.send(200, response, [("Content-Type", "application/json")])
                    return
                form = parse_qs(body.decode())
                if (
                    self.headers.get("Origin") != self.server.test.gateway_origin
                    or self.headers.get("Cookie") != "__Host-gateway-origin=fixture-origin"
                    or form.get("password") != [self.server.test.gateway_password]
                ):
                    self.send(403)
                    return
                self.send(
                    303,
                    b"",
                    [
                        ("Location", "/"),
                        (
                            "Set-Cookie",
                            "__Host-gateway-session=fixture-session; Path=/; Secure; HttpOnly; SameSite=Strict",
                        ),
                    ],
                )

        def start(role):
            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            server.role = role
            server.test = self
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(certfile=str(self.cert), keyfile=str(self.key))
            server.socket = tls.wrap_socket(server.socket, server_side=True)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            return server, thread

        self.board_server, self.board_thread = start("board")
        self.preview_server, self.preview_thread = start("preview")
        self.gateway_server, self.gateway_thread = start("gateway")
        self.board_origin = f"https://127.0.0.1:{self.board_server.server_port}"
        self.gateway_origin = f"https://127.0.0.1:{self.gateway_server.server_port}"
        self.preview_url = (
            f"https://127.0.0.1:{self.preview_server.server_port}/"
            "?cap=fixture-capability"
        )
        self.preview_expiry = (
            datetime.now(timezone.utc) + timedelta(minutes=5)
        ).isoformat()
        self.request_id = None
        self.env_file = self.root / "local.env"
        self.env_file.write_text(
            "\n".join(
                (
                    f"VSCODE_SESSION_ORIGIN={self.board_origin}",
                    f"VSCODE_SESSION_ACCESS_KEY={self.access_key}",
                    f"VSCODE_GATEWAY_PUBLIC_URL={self.gateway_origin}/",
                    f"VSCODE_GATEWAY_ACCESS_PASSWORD={self.gateway_password}",
                    f"VSCODE_GATEWAY_CONTROL_CA_FILE={self.cert}",
                    f"GATEWAY_BOARD_ORIGIN={self.board_origin}",
                )
            )
            + "\n",
            encoding="utf-8",
        )
        os.chmod(self.env_file, 0o600)

    def tearDown(self):
        for server in (self.board_server, self.preview_server, self.gateway_server):
            server.shutdown()
            server.server_close()
        for thread in (self.board_thread, self.preview_thread, self.gateway_thread):
            thread.join(timeout=2)
        self.temp.cleanup()

    def test_normal_authorization_session_response_and_editor_http(self):
        result = run_comparison(
            str(self.env_file), self.preview_url, self.preview_expiry, str(self.cert)
        )
        self.assertTrue(result["passed"])
        self.assertTrue(result["directPreviewReady"])
        self.assertEqual(result["sessionApiHttpStatus"], 200)
        self.assertEqual(result["gatewayEditorHttpStatus"], 200)
        self.assertEqual(result["decision"], "both_paths_ready")
        self.assertEqual(result["requestId"], self.request_id)
        self.assertNotIn(self.access_key, json.dumps(result))
        self.assertNotIn(self.gateway_password, json.dumps(result))

    def test_first_session_api_failure_is_returned_with_request_id(self):
        self.session_status = 503
        with self.assertRaises(ProbeFailure) as caught:
            run_comparison(
                str(self.env_file), self.preview_url, self.preview_expiry, str(self.cert)
            )
        result = caught.exception.safe_result()
        self.assertEqual(result["stage"], "session_api")
        self.assertEqual(result["reason"], "session_unavailable")
        self.assertEqual(result["httpStatus"], 503)
        self.assertRegex(result["requestId"], r"^[a-f0-9]{32}$")
        self.assertEqual(result["directPreviewHttpStatus"], 200)
        self.assertTrue(result["directPreviewReady"])

    def test_direct_success_and_gateway_failure_are_distinguished(self):
        self.gateway_editor_status = 502
        with self.assertRaises(ProbeFailure) as caught:
            run_comparison(
                str(self.env_file), self.preview_url, self.preview_expiry, str(self.cert)
            )
        result = caught.exception.safe_result()
        self.assertEqual(result["stage"], "gateway_editor_http")
        self.assertEqual(result["reason"], "editor_http_rejected")
        self.assertEqual(result["httpStatus"], 502)
        self.assertRegex(result["requestId"], r"^[a-f0-9]{32}$")
        self.assertEqual(result["directPreviewHttpStatus"], 200)
        self.assertTrue(result["directPreviewReady"])
        self.assertEqual(result["decision"], "direct_ready_gateway_failed")

    def test_both_502_responses_are_distinguished_from_gateway_only_failure(self):
        self.direct_preview_status = 502
        self.gateway_editor_status = 502
        with self.assertRaises(ProbeFailure) as caught:
            run_comparison(
                str(self.env_file), self.preview_url, self.preview_expiry, str(self.cert)
            )
        result = caught.exception.safe_result()
        self.assertEqual(result["stage"], "gateway_editor_http")
        self.assertEqual(result["httpStatus"], 502)
        self.assertEqual(result["directPreviewHttpStatus"], 502)
        self.assertFalse(result["directPreviewReady"])
        self.assertEqual(result["decision"], "both_paths_failed")

    def test_direct_failure_with_gateway_success_is_distinguished(self):
        self.direct_preview_status = 502
        result = run_comparison(
            str(self.env_file), self.preview_url, self.preview_expiry, str(self.cert)
        )
        self.assertFalse(result["passed"])
        self.assertEqual(result["directPreviewHttpStatus"], 502)
        self.assertFalse(result["directPreviewReady"])
        self.assertEqual(result["gatewayEditorHttpStatus"], 200)
        self.assertTrue(result["gatewayEditorReady"])
        self.assertEqual(result["decision"], "direct_failed_gateway_ready")


if __name__ == "__main__":
    unittest.main()
