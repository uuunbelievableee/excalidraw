"""One local, explicitly authorised OpenLabs experiment. Never starts a machine."""

import argparse
from http.client import HTTPException, HTTPSConnection
import json
import os
from pathlib import Path
import signal
import sys
import time


API = "/api/builder-sandbox/v1/sandbox"
MAX_SECONDS = 900
START_GRACE = 55  # The request may still be in flight for up to 50 seconds.
CLOSE_BUDGET = 90  # Leave room for final HTTP timeouts in the 120s reserve.
OFFLINE = {"absent", "stopped"}
REQUEST_ERRORS = (OSError, HTTPException, ValueError)


class OpenLabs:
    def __init__(self, token):
        self.headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        }

    def _request(self, stop=False):
        # Fixed host and operations, no redirects carrying the authorization header.
        connection = HTTPSConnection("openlabs.live", timeout=5)
        try:
            if stop:
                connection.request("POST", API + "/stop", b"{}", self.headers)
            else:
                connection.request("GET", API, headers=self.headers)
            response = connection.getresponse()
            if response.status == 404 and not stop:
                # A generic web server's error page must not pass preflight.
                if not isinstance(json.loads(response.read(65536)), dict):
                    raise ValueError("Unexpected status response")
                return {"sandbox": None}
            if not 200 <= response.status < 300:
                raise ValueError(f"HTTP {response.status}")
            if not stop:
                return json.loads(response.read(65536))
        finally:
            connection.close()

    def status(self):
        data = self._request()
        if not isinstance(data, dict) or "sandbox" not in data:
            raise ValueError("Missing sandbox")
        machine = data["sandbox"]
        if machine is None:
            state = "absent"
        elif isinstance(machine, dict) and isinstance(machine.get("state"), str):
            state = machine["state"].lower()
        else:
            raise ValueError("Invalid sandbox state")
        usage = data.get("usage")
        seconds = usage.get("usedSeconds") if isinstance(usage, dict) else None
        return state, seconds if type(seconds) is int and seconds >= 0 else None

    def stop(self):
        self._request(stop=True)


def grace_end(started_at):
    age = max(0, time.time() - started_at)
    return time.monotonic() + max(0, START_GRACE - age)


def last_start(directory):
    def modified(path):
        try:
            return path.stat().st_mtime
        except FileNotFoundError:
            return 0

    # After revocation an in-flight attempt can still be explicitly refused.
    # A crashed launcher leaves start.pending behind for conservative cleanup.
    pending = directory / "start.pending"
    issued = modified(pending)
    if issued:
        wait_until = grace_end(issued)
        while pending.exists() and time.monotonic() < wait_until:
            time.sleep(0.25)
    # Check pending first. The launcher atomically renames it to a result file.
    return max(
        modified(pending),
        modified(directory / "start.requested"),
        modified(directory / "start.uncertain"),
    )


def stop_and_verify(client, started_at, cutoff, *, require_stopped=False):
    # A normal, long-running experiment only needs two consecutive reads.
    verify_after = grace_end(started_at)
    offline_reads = 0
    while time.monotonic() < cutoff:
        try:
            state, usage = client.status()
            if state == "stopped" or (state == "absent" and not require_stopped):
                offline_reads += 1
                if offline_reads >= 2 and time.monotonic() >= verify_after:
                    print(f"Final GET state: {state} (two consecutive reads)", flush=True)
                    return usage
            else:
                offline_reads = 0
                if state == "started":
                    client.stop()
        except REQUEST_ERRORS:
            # Includes an in-progress creation (409) or a lost stop response.
            offline_reads = 0
        time.sleep(2)
    raise TimeoutError("Stop not verified")


def supervise(client, directory, seconds, cancelled, *, resume_only=False):
    if not 1 <= seconds <= MAX_SECONDS or not directory.is_absolute():
        raise ValueError("Invalid experiment window")
    # A fresh private directory prevents reuse of another experiment's marker.
    directory.mkdir(mode=0o700)
    deadline = time.time() + seconds
    monotonic_end = time.monotonic() + seconds
    state, initial_usage = client.status()
    if state not in OFFLINE or (resume_only and state != "stopped"):
        print("Preflight refused: machine not offline.", flush=True)
        raise ValueError("Machine is already active or transitioning")

    def active():
        return (
            not cancelled()
            and time.time() < deadline
            and time.monotonic() < monotonic_end
        )

    if not active():
        raise TimeoutError("Preflight window expired")
    ready = directory / "ready.json"
    pending = directory / "ready.tmp"
    window = {"pid": os.getpid(), "deadlineMs": int(deadline * 1000)}
    pending.write_text(json.dumps(window))
    try:
        pending.replace(ready)
        while active():
            time.sleep(0.25)
    finally:
        # The launcher records intent BEFORE its last readiness check and POST.
        # An unused window must never stop a machine started by someone else.
        try:
            ready.unlink(missing_ok=True)
        finally:
            cutoff = time.monotonic() + CLOSE_BUDGET
            started_at = last_start(directory)
            if started_at:
                final_usage = stop_and_verify(client, started_at, cutoff, require_stopped=resume_only)
                print(f"Stop verified. Usage in seconds: {initial_usage} -> {final_usage}")
            else:
                print("No local start requested. No stop sent.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--confirm-exclusive-use", action="store_true", required=True)
    parser.add_argument("--seconds", type=int, required=True)
    parser.add_argument("--resume-only", action="store_true")
    parser.add_argument(
        "--dir", type=Path, required=True, help="New absolute private directory"
    )
    args = parser.parse_args()
    token = "" if sys.stdin.isatty() else sys.stdin.read(4097)
    if not token or len(token) > 4096:
        parser.error("Missing OpenLabs configuration")
    cancelled = False

    def cancel(*_):
        nonlocal cancelled
        cancelled = True

    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, cancel)
    try:
        supervise(OpenLabs(token), args.dir, args.seconds, lambda: cancelled,
                  resume_only=args.resume_only)
    except REQUEST_ERRORS:
        # Never print raw request data, provider messages, or exception details.
        print("Guard failed. Verify sandbox state before continuing.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
