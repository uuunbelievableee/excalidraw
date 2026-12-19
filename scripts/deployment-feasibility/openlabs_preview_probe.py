#!/usr/bin/env python3
"""Start the no-data probe on an already-started, identity-pinned sandbox."""

import base64
import getpass
import hashlib
import shlex
import subprocess
import sys
from pathlib import Path


EXPECTED_CREATED_AT = "2026-12-14T18:35:59.828644+00:00"
PROBE_PORT = 8091
PROBE_SOURCE = Path(__file__).with_name("openlabs_preview_probe_server.py")
CLIENT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CLIENT_DIR))
from openlabs_sandbox import OpenLabs  # noqa: E402


def abort():
    print(
        "PREVIEW_PROBE_ABORTED: identity/service/clipboard check failed; "
        "no capability URL was displayed.",
        file=sys.stderr,
    )
    return 1


def main():
    token = getpass.getpass("Lab Token (hidden input): ")
    try:
        client = OpenLabs(token=token)
        status = client.status()
        sandbox_data = status.get("sandbox") or {}
        if (
            sandbox_data.get("createdAt") != EXPECTED_CREATED_AT
            or sandbox_data.get("state") != "started"
        ):
            return abort()

        sandbox = client.get()
        if not sandbox or sandbox.created_at != EXPECTED_CREATED_AT:
            return abort()

        source = PROBE_SOURCE.read_bytes()
        source_hash = hashlib.sha256(source).hexdigest()
        remote_path = f"/tmp/openlabs-preview-probe-{source_hash[:16]}.py"
        encoded_source = base64.b64encode(source).decode("ascii")
        write_command = (
            "python3 -c "
            + shlex.quote(
                "import base64,pathlib;"
                f"p=pathlib.Path({remote_path!r});"
                f"p.write_bytes(base64.b64decode({encoded_source!r}));"
                "p.chmod(0o700)"
            )
        )
        launch_command = (
            "python3 -u "
            + shlex.quote(remote_path)
            + " > /dev/null 2>&1 &"
        )
        result = sandbox.process.exec(
            write_command + " && " + launch_command,
            timeout=10,
            background=True,
        )
        if result.exit_code not in (None, 0) or result.pid is None:
            return abort()

        readiness_source = """import time, urllib.request
deadline = time.monotonic() + 8
while time.monotonic() < deadline:
    try:
        response = urllib.request.urlopen("http://127.0.0.1:8091/health", timeout=1)
        if (response.status == 200 and response.read() == b"OPENLABS_PREVIEW_PROBE_OK"
                and response.headers.get("X-Preview-Probe") == "sandbox"):
            raise SystemExit(0)
    except Exception:
        time.sleep(0.25)
raise SystemExit(1)
"""
        readiness = "python3 -c " + shlex.quote(readiness_source)
        health = sandbox.process.exec(readiness, timeout=10)
        if health.exit_code != 0:
            return abort()

        # This is one preview-issuance POST. On an ambiguous error, do not retry.
        preview = sandbox.get_preview_link(PROBE_PORT)
        url = preview.url
        if (
            preview.port != PROBE_PORT
            or not isinstance(url, str)
            or not url.startswith("https://")
            or not preview.expires_at
        ):
            return abort()

        subprocess.run(["/usr/bin/pbcopy"], input=url.encode(), check=True)
        if subprocess.run(["/usr/bin/pbpaste"], capture_output=True, check=True).stdout != url.encode():
            return abort()
        del url
        print(
            "PREVIEW_PROBE_READY: fixed sandbox verified; no-data HTTP/WS "
            f"probe ready on port {PROBE_PORT}; capability copied privately; "
            f"expiresAt={preview.expires_at}"
        )
        return 0
    except Exception:
        return abort()
    finally:
        token = ""


if __name__ == "__main__":
    raise SystemExit(main())
