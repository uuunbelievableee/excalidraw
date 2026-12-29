"""One authorized, time-limited local experiment. No secrets in command arguments."""

import argparse
import getpass
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import warnings


ROOT = Path(__file__).resolve().parents[2]


def build_keychain_helper():
    if sys.platform != "darwin":
        raise ValueError("The login keychain requires macOS")
    output = ROOT / "node_modules/.cache/l1-keychain"
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    helper = output / "L1-Keychain"
    # Compile this checkout's source before use. Do not trust a cached executable.
    with tempfile.TemporaryDirectory(dir=output) as staging:
        built = Path(staging) / helper.name
        subprocess.run([
            "/usr/bin/clang", "-fobjc-arc", "-framework", "Foundation", "-framework",
            "Security", "-Wno-deprecated-declarations", str(ROOT / "scripts/l1/keychain.m"),
            "-o", str(built),
        ], check=True, timeout=60)
        built.replace(helper)
    return helper


def keychain(helper, token=None):
    # Use a private socket, never a shell, command argument or stdout.
    parent, child = socket.socketpair()
    with parent, child:
        if token is not None:
            parent.sendall(token.encode("ascii"))
        parent.shutdown(socket.SHUT_WR)
        result = subprocess.run([
            str(helper), "read" if token is None else "add", str(child.fileno()),
        ], pass_fds=(child.fileno(),), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=90)
        child.close()
        if token is None and result.returncode == 44:
            return None
        if result.returncode != 0:
            raise RuntimeError("Keychain access failed")
        if token is None:
            return parent.recv(4097, socket.MSG_WAITALL).decode("ascii")


def read_token(mac_prompt, save=False):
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
    title = "AI Builder L1 · OpenLabs Lab Token"
    if save:
        title += "（预检通过后保存到本机登录钥匙串，并继续本轮实验）"
    prompt = (f'set replyRecord to display dialog "{title}" '
              'default answer "" with hidden answer buttons {"Cancel", "OK"} '
              'default button "OK" cancel button "Cancel" giving up after 180\n'
              'if gave up of replyRecord then return ""\n'
              'if button returned of replyRecord is not "OK" then return ""\n'
              'return text returned of replyRecord')
    result = subprocess.run(["/usr/bin/osascript", "-e", prompt], capture_output=True,
                            text=True, timeout=190, check=True)
    return result.stdout.strip()


def start_private(command, token, **kwargs):
    # Give each child its own one-use pipe. The value is never a process
    # argument or an environment variable inherited by other programs.
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, "rb") as reader:
        with os.fdopen(write_fd, "wb") as writer:
            writer.write(token.encode("ascii"))
        return subprocess.Popen(command, cwd=ROOT, stdin=reader, **kwargs)


def run(directory, token, seconds, *, save_to=None, resume_only=False, evidence=False):
    # Keep the intent marker independent of temporary credential cleanup,
    # even if the controlling terminal closes during shutdown.
    guard_dir = Path(tempfile.mkdtemp(prefix="l1-guard-")).resolve() / "state"
    guard = start_private([
        sys.executable, "-B", "scripts/l1/guard.py", "--confirm-exclusive-use",
        "--seconds", str(seconds), "--dir", str(guard_dir),
        *(["--resume-only"] if resume_only else []),
    ], token, start_new_session=True)
    service = None
    try:
        if sys.platform == "darwin":
            subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(guard.pid)],
                             start_new_session=True)
        while not (guard_dir / "ready.json").is_file():
            if guard.poll() is not None:
                raise RuntimeError("Preflight failed")
            time.sleep(0.25)
        window = json.loads((guard_dir / "ready.json").read_text())
        deadline = window["deadlineMs"] / 1000
        print(time.strftime("Guard closes at %H:%M:%S %z", time.localtime(deadline)), flush=True)
        if save_to is not None:
            keychain(save_to, token)
            print("Project keychain entry added. Verifying before startup.", flush=True)
            if keychain(save_to) != token:
                raise RuntimeError("Keychain verification failed")
            print("Project keychain entry saved and verified.", flush=True)
            if guard.poll() is not None or time.time() >= deadline - 30:
                raise RuntimeError("Experiment window closed")
        # The optional evidence pass must check the same live guard and deadline.
        with os.fdopen(os.open(directory / "guard.json", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as info:
            json.dump({"state": str(guard_dir)}, info)
        command = ["node", "scripts/l1/experiment.mjs", str(guard_dir), str(directory)]
        if resume_only:
            command.append("--resume-only")
        service = start_private(command, token)
        if evidence:
            while not (directory / "listening").exists():
                if guard.poll() is not None or service.poll() is not None or time.time() > deadline - 180:
                    raise RuntimeError("Local service not ready")
                time.sleep(0.1)
            # Exactly one browser invocation. Return through finally on success,
            # test failure or timeout; never wait out the unused guard window.
            subprocess.run([
                "node", "tests/l1/experiment-editor.mjs", "--authorized-experiment",
                str(directory), "--evidence", "--verify-restored",
            ], cwd=ROOT, check=True, timeout=max(1, deadline - time.time() - 3))
            return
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
        (directory / "guard.json").unlink(missing_ok=True)
        (directory / "listening").unlink(missing_ok=True)
        for marker in ("start.requested", "start.pending", "start.uncertain"):
            (guard_dir / marker).unlink(missing_ok=True)
        guard_dir.rmdir()
        guard_dir.parent.rmdir()
        if service is not None:
            service.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--confirm-exclusive-use", action="store_true", required=True)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--mac-prompt", action="store_true")
    source.add_argument("--mac-keychain", action="store_true",
                        help="Use only this project's macOS login keychain entry")
    parser.add_argument("--seconds", type=int, default=780)
    parser.add_argument("--evidence", action="store_true",
                        help="One approved two-pass recovery check, then close immediately")
    parser.add_argument("--resume-only", action="store_true",
                        help="Refuse to request creation if the machine no longer exists")
    args = parser.parse_args()
    if args.evidence and (not args.resume_only or not args.mac_keychain or args.seconds < 360):
        parser.error("Automated recovery requires --resume-only --mac-keychain and a sufficient window")
    if not 60 <= args.seconds <= 780:
        parser.error("Choose 60 to 780 seconds, allowing time for shutdown")
    if not (ROOT / "excalidraw-app/build/index.html").is_file():
        parser.error("Run yarn build first")
    helper = build_keychain_helper() if args.mac_keychain else None
    token = keychain(helper) if helper else None
    new_entry = helper if token is None else None
    if args.evidence and not token:
        raise RuntimeError("Existing keychain entry required for automated check")
    if token is None:
        token = read_token(args.mac_prompt or args.mac_keychain, save=args.mac_keychain)
    if (not token or len(token) > 4096 or not token.isascii()
            or not token.isprintable() or " " in token):
        parser.error("Missing or invalid token")
    with tempfile.TemporaryDirectory(prefix="l1-experiment-") as folder:
        directory = Path(folder).resolve()
        subprocess.run(["node", "scripts/l1/credentials.mjs", "experiment"],
                       cwd=ROOT, check=True, env={**os.environ, "TMPDIR": folder},
                       stdout=subprocess.DEVNULL)
        credentials = next(directory.glob("l1-access-*"))
        print(f"Private experiment directory: {credentials}", flush=True)
        run(credentials, token, args.seconds, save_to=new_entry, resume_only=args.resume_only,
            evidence=args.evidence)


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
