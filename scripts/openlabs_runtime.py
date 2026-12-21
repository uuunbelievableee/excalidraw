"""Bounded recovery for the existing OpenLabs workspace; never auto-create."""
import json
import os
import socket
import ssl
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from openlabs_sandbox import OpenLabs as OfficialOpenLabs, Sandbox, OpenLabsError, DEFAULT_API

EXPECTED = "2026-12-14T18:35:59.828644+00:00"
MARKER = Path.home() / ".local/state/ai-builder-excalidraw/generations/80580ffed806159f/resumed-this-run"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class OpenLabsRequestFailure(RuntimeError):
    """Safe request metadata; never retain a URL, headers or response body."""
    def __init__(self, reason, *, http_status=None, transport=None):
        super().__init__(reason)
        self.reason = reason
        self.http_status = http_status
        self.transport = transport


def _transport_kind(error):
    cause = error.reason if isinstance(error, urllib.error.URLError) else error
    if isinstance(cause, ssl.SSLError):
        return "tls"
    if isinstance(cause, socket.timeout):
        return "timeout"
    if isinstance(cause, socket.gaierror):
        return "dns"
    if isinstance(cause, ConnectionError):
        return "connection"
    return "network"


class OpenLabs(OfficialOpenLabs):
    def __init__(self, token=None):
        super().__init__(token, api_url=DEFAULT_API)

    def _once(self, method, path, body, timeout):
        req = urllib.request.Request(self.api + path,
            data=json.dumps(body).encode() if body is not None else None,
            method=method, headers={"Authorization": "Bearer " + self.token,
                                   "Content-Type": "application/json"})
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=timeout) as response:
            data = response.read(262145)
            if len(data) > 262144:
                raise RuntimeError("response_too_large")
            return json.loads(data or b"{}")

    def _call(self, method, path, body=None, timeout=10):
        if (method, path) not in {("GET", "/sandbox"), ("POST", "/sandbox"),
                ("POST", "/sandbox/stop"), ("POST", "/sandbox/exec"),
                ("POST", "/sandbox/preview")}:
            raise RuntimeError("operation_not_allowed")
        attempts = 3 if method == "GET" else 1
        for attempt in range(attempts):
            try:
                return self._once(method, path, body, min(timeout, 10 if method == "GET" else 40))
            except urllib.error.HTTPError as error:
                raise OpenLabsRequestFailure("http_request_failed", http_status=error.code) from None
            except (urllib.error.URLError, ssl.SSLError, socket.timeout, ConnectionError) as error:
                if attempt + 1 == attempts:
                    raise OpenLabsRequestFailure("network_retries_exhausted", transport=_transport_kind(error)) from None
                time.sleep(attempt + 1)

    def create(self, wait=True, timeout=60):
        # Verify again immediately before the only POST; absence must never create.
        current = self.get()
        if not current or current.created_at != EXPECTED or current.state not in ("stopped", "started"):
            raise RuntimeError("existing_sandbox_identity_or_state_mismatch")
        if current.state == "started":
            return current
        MARKER.parent.mkdir(parents=True, exist_ok=True)
        MARKER.touch(mode=0o600)
        try:
            self._call("POST", "/sandbox")
        except Exception:
            # A lost response is ambiguous: reconcile via GET, never replay POST.
            pass
        deadline = time.monotonic() + min(timeout, 60)
        for _ in range(12):
            current = self.get()
            if not current or current.created_at != EXPECTED:
                raise RuntimeError("sandbox_identity_changed")
            if current.state == "started":
                return current
            if current.state in ("error", "build_failed", "deleted") or time.monotonic() >= deadline:
                break
            time.sleep(2)
        raise RuntimeError("resume_not_confirmed")


def cleanup(client):
    stop_attempted = False
    for _ in range(5):
        current = client.get()
        if not current or current.created_at != EXPECTED:
            raise RuntimeError("cleanup_identity_changed")
        if current.state == "stopped":
            MARKER.unlink(missing_ok=True)
            return
        if current.state == "started" and not stop_attempted:
            stop_attempted = True
            try:
                current.stop()
            except Exception:
                pass
        time.sleep(1)
    raise RuntimeError("stop_not_confirmed_marker_retained")


if __name__ == "__main__":
    try:
        client = OpenLabs()
        if sys.argv[1] == "resume":
            client.create()
            print("Existing sandbox resumed and identity verified.")
        elif sys.argv[1] == "cleanup":
            cleanup(client)
            print("Sandbox stopped; recovery marker cleared.")
    except Exception:
        print("OpenLabs operation unconfirmed; no write retry; recovery marker retained.", file=sys.stderr)
        sys.exit(1)
