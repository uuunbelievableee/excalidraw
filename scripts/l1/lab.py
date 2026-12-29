"""One authorized, time-limited local experiment. No secrets in command arguments."""

import argparse
import getpass
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import warnings


ROOT = Path(__file__).resolve().parents[2]


def read_token(mac_prompt):
    if not mac_prompt:
        if not sys.stdin.isatty():
            raise ValueError("Interactive terminal required")
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            try:
                return getpass.getpass("OpenLabs Lab Token: ").strip()
            except getpass.GetPassWarning:
                raise ValueError("Hidden input unavailable") from None
    # The hidden dialog writes only to a private pipe, never the shell or logs.
    prompt = ('text returned of (display dialog "AI Builder L1 · OpenLabs Lab Token" '
              'default answer "" with hidden answer buttons {"Cancel", "OK"} '
              'default button "OK" cancel button "Cancel" giving up after 180)')
    result = subprocess.run(["/usr/bin/osascript", "-e", prompt], capture_output=True,
                            text=True, timeout=190, check=True)
    return result.stdout.strip()


def run(directory, token, seconds):
    env = {**os.environ, "OPENLABS_TOKEN": token}
    # Keep the intent marker independent of temporary credential cleanup,
    # even if the controlling terminal closes during shutdown.
    guard_dir = Path(tempfile.mkdtemp(prefix="l1-guard-")).resolve() / "state"
    guard = subprocess.Popen([
        sys.executable, "-B", "scripts/l1/guard.py", "--confirm-exclusive-use",
        "--seconds", str(seconds), "--dir", str(guard_dir),
    ], cwd=ROOT, env=env, start_new_session=True, stdin=subprocess.DEVNULL)
    service = None
    try:
        if sys.platform == "darwin":
            subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(guard.pid)],
                             start_new_session=True)
        while not (guard_dir / "ready.json").is_file():
            if guard.poll() is not None:
                raise RuntimeError("Preflight failed")
            time.sleep(0.25)
        service = subprocess.Popen([
            "node", "scripts/l1/experiment.mjs", str(guard_dir), str(directory)
        ], cwd=ROOT, env=env, stdin=subprocess.DEVNULL)
        while guard.poll() is None:
            if service.poll() is not None:
                raise RuntimeError("Local service exited")
            time.sleep(0.5)
    finally:
        # Revoke the gate first. The independent guard also expires if we die.
        if guard.poll() is None:
            guard.terminate()
        if service is not None and service.poll() is None:
            service.terminate()
        if guard.wait(timeout=110) != 0:
            raise RuntimeError("Guard could not confirm closure")
        for marker in ("start.requested", "start.pending", "start.uncertain"):
            (guard_dir / marker).unlink(missing_ok=True)
        guard_dir.rmdir()
        guard_dir.parent.rmdir()
        if service is not None:
            service.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--confirm-exclusive-use", action="store_true", required=True)
    parser.add_argument("--mac-prompt", action="store_true")
    parser.add_argument("--seconds", type=int, default=780)
    args = parser.parse_args()
    if not 60 <= args.seconds <= 780:
        parser.error("Choose 60 to 780 seconds, allowing time for shutdown")
    if not (ROOT / "excalidraw-app/build/index.html").is_file():
        parser.error("Run yarn build first")
    token = read_token(args.mac_prompt)
    if not token or any(ch.isspace() for ch in token):
        parser.error("Missing or invalid token")
    with tempfile.TemporaryDirectory(prefix="l1-experiment-") as folder:
        directory = Path(folder).resolve()
        subprocess.run(["node", "scripts/l1/credentials.mjs", "experiment"],
                       cwd=ROOT, check=True, env={**os.environ, "TMPDIR": folder},
                       stdout=subprocess.DEVNULL)
        credentials = next(directory.glob("l1-access-*"))
        print(f"Private experiment directory: {credentials}", flush=True)
        run(credentials, token, args.seconds)


if __name__ == "__main__":
    def interrupt(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, StopIteration):
        print("Experiment failed. Verify the guard result and sandbox status.", file=sys.stderr)
        sys.exit(1)
