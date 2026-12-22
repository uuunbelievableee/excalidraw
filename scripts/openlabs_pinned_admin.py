"""Read status or stop only the pinned OpenLabs sandbox; never create/delete."""

import json
import sys
import time

import openlabs_credentials as credentials
from openlabs_experiment_controller import _obtain_lab_token, _notify_operator, copy_existing_code_server_password
from openlabs_runtime import EXPECTED, OpenLabs


def read_snapshot(client):
    data = client._call("GET", "/sandbox")
    sandbox = data.get("sandbox") or {}
    usage = data.get("usage") or {}
    created_at = sandbox.get("createdAt")
    if created_at != EXPECTED:
        raise RuntimeError("sandbox_identity_mismatch; no write was sent")
    used = usage.get("usedSeconds")
    limit = usage.get("limitSeconds")
    result = {
        "createdAt": created_at,
        "state": sandbox.get("state"),
        "usedSeconds": used,
        "limitSeconds": limit,
        "remainingSeconds": limit - used
        if isinstance(used, int) and isinstance(limit, int)
        else None,
    }
    return result


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in {
        "status",
        "stop",
        "copy-code-server-password",
    }:
        print(
            "Usage: python3 scripts/openlabs_pinned_admin.py "
            "status|stop|copy-code-server-password",
            file=sys.stderr,
        )
        return 2

    token = ''
    try:
        if sys.argv[1] == 'copy-code-server-password' and sys.platform == 'darwin':
            saved = credentials.load('code-server-password', credentials.SANDBOX_SCOPE)
            if saved is not None:
                credentials.copy_value(saved, notify=lambda: _notify_operator('L1：code-server 密码已复制', '仅在对应 code-server 登录页粘贴并提交。'))
                return 0
        token = _obtain_lab_token()
        client = OpenLabs(token)
        snapshot = read_snapshot(client)
        print(json.dumps(snapshot, ensure_ascii=False))

        if sys.argv[1] == "status":
            return 0

        if sys.argv[1] == "copy-code-server-password":
            if snapshot["state"] != "started":
                print("PASSWORD_COPY_ABORTED: pinned sandbox is not started.", file=sys.stderr)
                return 2
            copy_existing_code_server_password(client, use_keychain=sys.platform == 'darwin')
            print("PASSWORD_COPIED: pinned credential verified; value not displayed.")
            return 0

        state = snapshot["state"]
        if state == "stopped":
            print("STOP_CONFIRMED: already stopped; no stop request sent.")
            return 0
        if state != "started":
            print("STOP_ABORTED: unexpected state; no stop request sent.", file=sys.stderr)
            return 2

        # Exactly one stop POST. On an ambiguous result, reconcile with GET only.
        try:
            client._call("POST", "/sandbox/stop")
        except Exception:
            pass

        for attempt in range(5):
            if attempt:
                time.sleep(1)
            snapshot = read_snapshot(client)
            print(json.dumps(snapshot, ensure_ascii=False))
            if snapshot["state"] == "stopped":
                print("STOP_CONFIRMED: stopped state verified by GET.")
                return 0
            if snapshot["state"] != "started":
                break

        print("STOP_UNCONFIRMED: marker and sandbox were not modified further.", file=sys.stderr)
        return 2
    except Exception:
        # Runtime exceptions intentionally omit request details and credentials.
        print("OPENLABS_CHECK_FAILED: no secret or response body was logged.", file=sys.stderr)
        return 1
    finally:
        token = ""


if __name__ == "__main__":
    sys.exit(main())
