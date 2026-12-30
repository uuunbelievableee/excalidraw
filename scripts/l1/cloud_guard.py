"""Independent stop guard for one exclusive, resume-only browser exercise."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time

if __package__:
    from . import guard
else:
    import guard


ACTIVE_SECONDS = 780
CLOSE_SECONDS = 120
PENDING_GRACE = 90
ROOT = Path(__file__).resolve().parents[2]


def identity(data):
    """The account exposes a creation timestamp, not a permanent machine ID."""
    machine = data.get("sandbox") if isinstance(data, dict) else None
    value = machine.get("createdAt") if isinstance(machine, dict) else None
    if not isinstance(value, str) or not value or value != value.strip():
        raise ValueError("Missing machine identifier")
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def snapshot(client):
    # Reuse the fixed GET and /stop transport. No start or delete endpoint.
    data = client._request()
    digest = identity(data)
    usage = data.get("usage")
    used = usage.get("usedSeconds") if isinstance(usage, dict) else None
    if type(used) is not int or used < 0:
        used = None
    return digest, data["sandbox"].get("state"), used


def publish(path, payload):
    temporary = path.with_suffix(".tmp")
    with os.fdopen(os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
        json.dump(payload, out)
    temporary.replace(path)


def revoke(directory, production=False):
    # Do not wait on Vercel, and do not inherit the credential input pipe.
    close = (["scripts/l1/production_review.py", "--close", "--dir"] if production
             else ["scripts/l1/close_review.py"])
    return subprocess.Popen(
        [sys.executable, "-B", *close, str(directory)],
        cwd=ROOT, start_new_session=True, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def stop_and_verify(client, target, issued, cutoff, result):
    # An interrupted click can still arrive after the first stopped reads.
    # The Preview is single-use and will not resume after a completed start.
    elapsed = max(0, time.time() - issued)
    grace = time.monotonic() + max(0, PENDING_GRACE - elapsed)
    saw_started = False
    consecutive = 0
    while time.monotonic() < cutoff:
        try:
            digest, state, used = snapshot(client)
            if digest != target:
                # The account-wide stop endpoint must not touch another machine.
                result["sameMachine"] = False
                return
            result["sameMachine"] = True
            if state == "stopped":
                consecutive += 1
                if consecutive >= 2 and (saw_started or time.monotonic() >= grace):
                    result["stopped"] = True
                    result["usedAfter"] = used
                    if used is not None:
                        if used >= result["usedBefore"]:
                            result["usageDelta"] = used - result["usedBefore"]
                        return
            else:
                result["stopped"] = False
                consecutive = 0
                if state == "started":
                    saw_started = True
                    client.stop()
        except guard.REQUEST_ERRORS:
            # A transition, timeout or lost stop response requires a fresh GET.
            consecutive = 0
        time.sleep(2)


def shutdown(client, directory, target, finish_by, result, production=False):
    ready = directory / "ready.json"
    try:
        ready.unlink(missing_ok=True)
    except OSError:
        # A local filesystem issue must never suppress the independent stop.
        result["localError"] = True
    try:
        issued = (directory / "start.pending").stat().st_mtime
    except FileNotFoundError:
        if not production:
            return
        # The worker can be retired even if the operator died before minting a
        # ticket. No start marker means no authority to stop a running machine.
        issued = None
    except OSError:
        # Check conservatively if we cannot read the in-flight marker.
        issued = time.time()
        result["localError"] = True
    result["pending"] = issued is not None
    closer = None
    try:
        closer = revoke(directory, production)
    except (OSError, subprocess.SubprocessError):
        pass
    # Reserve time for the last pair of five-second provider requests.
    if result["pending"]:
        stop_and_verify(client, target, issued, finish_by - 14, result)
    if closer:
        try:
            result["closed"] = closer.wait(timeout=max(0, finish_by - time.monotonic() - 1)) == 0
        except subprocess.TimeoutExpired:
            # A slow cleanup may still succeed. Never claim success on timeout.
            pass


def supervise(client, directory, parent, target, cancelled, *, production=False):
    info = directory.lstat()
    if (
        not directory.is_absolute() or not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700
        or any((directory / name).exists() for name in ("ready.json", "start.pending", "result.json"))
    ):
        raise ValueError("Expected private, unused guard directory")
    # Atomic claim prevents two guards being launched in the same run directory.
    os.close(os.open(directory / "guard.lock", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    result = {
        "stopped": False, "usedBefore": None, "usedAfter": None,
        "sameMachine": False, "closed": False, "pending": False,
        "usageDelta": None, "reason": "preflight",
    }
    deadline = time.time() + ACTIVE_SECONDS
    end = time.monotonic() + ACTIVE_SECONDS

    def reason():
        if cancelled():
            return "signal"
        if os.getppid() != parent:
            return "orphaned"
        if time.monotonic() >= end or time.time() >= deadline:
            return "deadline"
        return None

    try:
        if reason():
            return False
        digest, state, used = snapshot(client)
        if digest != target or state != "stopped" or used is None or used >= 10800 or reason():
            return False
        result["usedBefore"] = used
        try:
            publish(directory / "ready.json", {
                "pid": os.getpid(), "deadlineMs": int(deadline * 1000),
                "identity": digest, "usedSeconds": used,
            })
            while not (why := reason()):
                time.sleep(0.25)
            result["reason"] = why
        finally:
            finish_by = min(end, time.monotonic()) + CLOSE_SECONDS
            shutdown(client, directory, target, finish_by, result, production)
        return not result.get("localError") and (
            (not result["pending"] and (not production or result["closed"])) or (
                result["stopped"] and result["sameMachine"] and result["closed"]
                and result["usedAfter"] is not None
            )
        )
    finally:
        publish(directory / "result.json", result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--confirm-exclusive-use", action="store_true", required=True)
    parser.add_argument("--production-worker", action="store_true")
    parser.add_argument("--dir", type=Path, required=True)
    args = parser.parse_args()
    cancelled = False

    def cancel(*_):
        nonlocal cancelled
        cancelled = True

    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, cancel)
    try:
        config = json.loads(sys.stdin.read(8193)) if not sys.stdin.isatty() else {}
        token, parent, target = (config[k] for k in ("token", "parent", "identity"))
        if not (isinstance(token, str) and 0 < len(token) <= 4096 and type(parent) is int and parent > 1):
            return 1
        if supervise(guard.OpenLabs(token), args.dir, parent, target, lambda: cancelled,
                     production=args.production_worker):
            return 0
    except Exception:
        # Never emit a traceback, provider data, credentials, or command output.
        pass
    print("Cloud guard incomplete. Check the private result immediately.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
