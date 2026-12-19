#!/usr/bin/env python3
"""Memory-only controller and detached watchdog for the pinned OpenLabs sandbox.

The Lab Token is entered once with getpass. The controller passes it to a new
session watchdog through an anonymous pipe; it is never placed in argv, a file,
browser storage, or logs. The watchdog polls only the fixed sandbox identity,
issues at most one STOP, and confirms with GET. No command creates a sandbox.
"""

from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import re
import select
import signal
import shutil
import shlex
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from openlabs_runtime import EXPECTED, OpenLabs

MAX_BUDGET_SECONDS = 900
MIN_SHUTDOWN_RESERVE_SECONDS = 300
POLL_SECONDS = 2
RUNTIME_PREFIX = "ai-builder-openlabs-watchdog-"


class SandboxIdentityMismatch(RuntimeError):
    pass


def _write_state(state_dir: Path, state: dict[str, Any]) -> None:
    """Write only nonsensitive lifecycle metadata, atomically and privately."""
    target = state_dir / "state.json"
    temporary = state_dir / "state.tmp"
    temporary.write_text(json.dumps(state, separators=(",", ":")), encoding="utf-8")
    os.chmod(temporary, 0o600)
    os.replace(temporary, target)


def _read_sim_state(state_dir: Path) -> dict[str, Any]:
    path = state_dir / "simulation.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["getRequests"] = data.get("getRequests", 0) + 1
    path.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(path, 0o600)
    return {
        "createdAt": data.get("createdAt"),
        "state": data.get("state"),
        "usedSeconds": data.get("usedSeconds", 0),
        "limitSeconds": data.get("limitSeconds", MAX_BUDGET_SECONDS),
        "remainingSeconds": data.get("remainingSeconds", MAX_BUDGET_SECONDS),
    }


def _snapshot(client: Any) -> dict[str, Any]:
    data = client._call("GET", "/sandbox")
    sandbox = data.get("sandbox") or {}
    usage = data.get("usage") or {}
    created_at = sandbox.get("createdAt")
    if created_at != EXPECTED:
        raise SandboxIdentityMismatch("sandbox_identity_mismatch")
    used = usage.get("usedSeconds")
    limit = usage.get("limitSeconds")
    return {
        "createdAt": created_at,
        "state": sandbox.get("state"),
        "usedSeconds": used,
        "limitSeconds": limit,
        "remainingSeconds": limit - used
        if isinstance(used, int) and isinstance(limit, int)
        else None,
    }


def start_existing(client: Any, timeout: int = 60) -> dict[str, Any]:
    """Resume only the pinned, existing sandbox with one write maximum."""
    current = _snapshot(client)
    if current["state"] == "started":
        return current
    if current["state"] != "stopped":
        raise RuntimeError("sandbox_state_not_resumable")
    try:
        client._call("POST", "/sandbox")
    except Exception:
        # Ambiguous response: reconcile with GET only, never replay the POST.
        pass
    deadline = time.monotonic() + min(timeout, 60)
    while time.monotonic() < deadline:
        current = _snapshot(client)
        if current["state"] == "started":
            return current
        if current["state"] not in {"stopped", "starting", "creating"}:
            raise RuntimeError("resume_failed")
        time.sleep(1)
    raise RuntimeError("resume_not_confirmed")


def issue_preview(client: Any) -> str:
    """Sign port 8080 preview; return expiry only, never expose the capability."""
    if _snapshot(client)["state"] != "started":
        raise RuntimeError("preview_requires_started_pinned_sandbox")
    result = client._call("POST", "/sandbox/preview", {"port": 8080})
    url, expiry = result.get("url"), result.get("expiresAt")
    if (
        not isinstance(url, str)
        or not url.startswith("https://")
        or not isinstance(expiry, str)
        or not re.fullmatch(r"\d{4}-\d\d-\d\dT[^\s]+", expiry)
    ):
        raise RuntimeError("preview_response_invalid")
    return expiry


def copy_existing_code_server_password(client: Any) -> None:
    """Verify the existing password metadata remotely, then copy without display."""
    if _snapshot(client)["state"] != "started":
        raise RuntimeError("password_copy_requires_started_pinned_sandbox")
    remote = (
        "import hashlib,json,stat,sys;from pathlib import Path;"
        "c=Path.home()/'.config/code-server/config.yaml';"
        "m=Path.home()/'.local/state/ai-builder-init/authentication.json';"
        "sys.exit(10) if c.is_symlink() or m.is_symlink() else None;"
        "b=c.read_bytes();a=json.loads(m.read_text());"
        "sys.exit(11) if stat.S_IMODE(c.stat().st_mode)!=0o600 else None;"
        "sys.exit(12) if hashlib.sha256(b).hexdigest()!=a.get('configSHA256') else None;"
        "lines=b.decode().splitlines();"
        "sys.exit(13) if 'auth: password' not in lines else None;"
        "p=json.loads(next(x[len('password: '):] for x in lines if x.startswith('password: ')));"
        "sys.exit(14) if not isinstance(p,str) or len(p)<32 else None;"
        "sys.stdout.write(p)"
    )
    result = client._call(
        "POST",
        "/sandbox/exec",
        {"command": "python3 -c " + shlex.quote(remote), "timeout": 15},
        timeout=30,
    )
    password = result.get("result", "")
    if (
        result.get("exitCode") != 0
        or result.get("truncated")
        or not isinstance(password, str)
        or len(password) < 32
        or not re.fullmatch(r"[A-Za-z0-9_-]+", password)
    ):
        raise RuntimeError("existing_password_verification_failed")
    subprocess.run(["/usr/bin/pbcopy"], input=password.encode(), check=True)
    copied = subprocess.run(
        ["/usr/bin/pbpaste"], capture_output=True, check=True
    ).stdout == password.encode()
    password = ""
    if not copied:
        raise RuntimeError("clipboard_verification_failed")


def _watchdog_loop(
    client: Any,
    state_dir: Path,
    budget_seconds: int,
    reserve_seconds: int,
    simulation: bool = False,
) -> str:
    stop_after = budget_seconds - reserve_seconds
    if simulation:
        # Accelerated only in the offline fixture; real runs use the full budget.
        stop_after = 0.25
    launch_time = time.monotonic()
    stop_deadline = launch_time + stop_after
    hard_deadline = launch_time + budget_seconds
    observed_started = False
    status: dict[str, Any] = {"phase": "watching", "identity": EXPECTED}
    _write_state(state_dir, status)

    while True:
        try:
            current = _read_sim_state(state_dir) if simulation else _snapshot(client)
        except SandboxIdentityMismatch:
            status.update({"phase": "identity_mismatch"})
            _write_state(state_dir, status)
            return "identity_mismatch"
        except Exception:
            status["phase"] = "status_unavailable"
            _write_state(state_dir, status)
            if time.monotonic() >= hard_deadline:
                status["phase"] = "budget_expired_unconfirmed"
                _write_state(state_dir, status)
                return "budget_expired_unconfirmed"
            time.sleep(POLL_SECONDS)
            continue

        if current.get("createdAt") != EXPECTED:
            status.update({"phase": "identity_mismatch", "state": current.get("state")})
            _write_state(state_dir, status)
            return "identity_mismatch"
        state = current.get("state")
        status.update({"phase": "watching", "state": state})
        _write_state(state_dir, status)

        if state == "stopped":
            if observed_started or (state_dir / "stop.request").exists() or (state_dir / "stop.claimed").exists():
                status["phase"] = "stop_confirmed"
                _write_state(state_dir, status)
                return "stop_confirmed"
            if time.monotonic() >= hard_deadline:
                status["phase"] = "budget_expired_no_start"
                _write_state(state_dir, status)
                return "budget_expired_no_start"
            status["phase"] = "waiting_for_start"
            _write_state(state_dir, status)
            time.sleep(POLL_SECONDS)
            continue
        if state != "started":
            # In particular, never send another STOP while state is stopping.
            if time.monotonic() >= hard_deadline:
                status["phase"] = "stop_unconfirmed"
                _write_state(state_dir, status)
                return "stop_unconfirmed"
            time.sleep(POLL_SECONDS)
            continue

        if not observed_started:
            observed_started = True
            status["phase"] = "budget_armed"
            _write_state(state_dir, status)
        if time.monotonic() >= hard_deadline:
            status["phase"] = "budget_expired_unconfirmed"
            _write_state(state_dir, status)
            return "budget_expired_unconfirmed"

        if (state_dir / "stop.request").exists() or time.monotonic() >= stop_deadline:
            claim = state_dir / "stop.claimed"
            try:
                fd = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                os.close(fd)
            except FileExistsError:
                status["phase"] = "stop_already_claimed"
                _write_state(state_dir, status)
                return "stop_already_claimed"

            status["phase"] = "stop_sent"
            _write_state(state_dir, status)
            if simulation:
                path = state_dir / "simulation.json"
                data = json.loads(path.read_text(encoding="utf-8"))
                data["stopRequests"] = data.get("stopRequests", 0) + 1
                data["state"] = "stopping"
                path.write_text(json.dumps(data), encoding="utf-8")
                # Simulate eventual server-side completion after one STOP.
                time.sleep(0.05)
                data["state"] = "stopped"
                path.write_text(json.dumps(data), encoding="utf-8")
            else:
                try:
                    client._call("POST", "/sandbox/stop")
                except SandboxIdentityMismatch:
                    status["phase"] = "identity_mismatch_during_confirmation"
                    _write_state(state_dir, status)
                    return "identity_mismatch_during_confirmation"
                except Exception:
                    # The one allowed write is spent; reconcile with GET only.
                    pass

            confirm_deadline = hard_deadline
            while time.monotonic() < confirm_deadline:
                try:
                    confirmed = _read_sim_state(state_dir) if simulation else _snapshot(client)
                except Exception:
                    status["phase"] = "stop_confirmation_pending"
                    _write_state(state_dir, status)
                    time.sleep(POLL_SECONDS)
                    continue
                if confirmed.get("createdAt") != EXPECTED:
                    status["phase"] = "identity_mismatch_during_confirmation"
                    _write_state(state_dir, status)
                    return "identity_mismatch_during_confirmation"
                status.update({"state": confirmed.get("state")})
                if confirmed.get("state") == "stopped":
                    status["phase"] = "stop_confirmed"
                    _write_state(state_dir, status)
                    return "stop_confirmed"
                status["phase"] = "stop_confirmation_pending"
                _write_state(state_dir, status)
                time.sleep(POLL_SECONDS)
            status["phase"] = "stop_unconfirmed"
            _write_state(state_dir, status)
            return "stop_unconfirmed"

        if time.monotonic() >= hard_deadline:
            status["phase"] = "budget_expired_unconfirmed"
            _write_state(state_dir, status)
            return "budget_expired_unconfirmed"
        time.sleep(POLL_SECONDS)


def _watchdog_worker(
    state_dir: str,
    budget_seconds: int,
    reserve_seconds: int,
    simulation: bool,
) -> int:
    state_path = Path(state_dir)
    token = ""
    client = None
    try:
        if not simulation:
            token = sys.stdin.readline().rstrip("\r\n")
            if not token.startswith("plk_") or len(token) > 512 or "\n" in token or "\r" in token:
                return 2
            client = OpenLabs(token)
        result = _watchdog_loop(client, state_path, budget_seconds, reserve_seconds, simulation)
        if result in {"stop_confirmed", "budget_expired_no_start"}:
            _stop_owned_vite(state_path)
        if not simulation and result in {"stop_confirmed", "budget_expired_no_start"}:
            shutil.rmtree(state_path, ignore_errors=True)
        if result == "stop_confirmed":
            return 0
        if result == "budget_expired_no_start":
            return 5
        if result.startswith("identity_mismatch"):
            return 3
        return 4
    except Exception:
        _write_state(state_path, {"phase": "watchdog_failed", "identity": EXPECTED})
        return 1
    finally:
        token = ""
        if client is not None:
            client.token = ""


def start_watchdog(
    token: str,
    state_dir: Path,
    budget_seconds: int,
    reserve_seconds: int,
    simulation: bool = False,
) -> subprocess.Popen:
    """Start a detached worker; token is delivered through a pipe, never argv."""
    command = [
        sys.executable,
        os.path.abspath(__file__),
        "--watchdog-worker",
        "--state-dir",
        str(state_dir),
        "--budget-seconds",
        str(budget_seconds),
        "--reserve-seconds",
        str(reserve_seconds),
    ]
    if simulation:
        command.append("--simulate-worker")
    passthrough = {
        key: value
        for key, value in os.environ.items()
        if key in {
            "PATH",
            "HOME",
            "TMPDIR",
            "LANG",
            "LC_ALL",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        }
    }
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
        env=passthrough,
    )
    try:
        session_id = os.getsid(process.pid)
    except OSError:
        process.terminate()
        process.wait(timeout=3)
        raise RuntimeError("watchdog_not_detached")
    if session_id != process.pid:
        process.terminate()
        process.wait(timeout=3)
        raise RuntimeError("watchdog_not_session_leader")
    watchdog_meta = {"pid": process.pid, "sessionId": session_id, "detached": True}
    (state_dir / "watchdog.json").write_text(json.dumps(watchdog_meta), encoding="utf-8")
    os.chmod(state_dir / "watchdog.json", 0o600)
    if not simulation:
        assert process.stdin is not None
        process.stdin.write(token.encode("utf-8") + b"\n")
        process.stdin.flush()
        process.stdin.close()
    return process


def _stop_owned_vite(state_dir: Path) -> bool:
    """Stop only the exact detached Vite process recorded by this controller."""
    metadata = state_dir / "vite-process.json"
    if not metadata.exists():
        return False
    try:
        record = json.loads(metadata.read_text(encoding="utf-8"))
        pid = record.get("pid")
        expected_cwd = record.get("cwd")
        if not isinstance(pid, int) or not isinstance(expected_cwd, str):
            return False
        command = subprocess.run(
            ["/bin/ps", "-p", str(pid), "-o", "command="],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        ).stdout.strip()
        cwd_result = subprocess.run(
            ["/usr/sbin/lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        ).stdout.splitlines()
        actual_cwd = next((line[1:] for line in cwd_result if line.startswith("n")), None)
        if "vite" not in command.lower() or actual_cwd != expected_cwd:
            return False
        if os.getpgid(pid) != pid:
            return False
        os.killpg(pid, signal.SIGTERM)
        return True
    except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
        return False


def _wait_watchdog_ready(process: subprocess.Popen, state_dir: Path, timeout: float = 15) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("watchdog_exited_before_ready")
        try:
            state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            time.sleep(0.1)
            continue
        if state.get("phase") in {"waiting_for_start", "budget_armed"}:
            return
        if state.get("phase", "").startswith("identity_mismatch"):
            raise RuntimeError("watchdog_identity_check_failed")
        if state.get("phase") == "watchdog_failed":
            raise RuntimeError("watchdog_initialization_failed")
        time.sleep(0.1)
    raise RuntimeError("watchdog_ready_timeout")


def _runtime_dir_path() -> Path:
    identity_hash = hashlib.sha256(EXPECTED.encode("utf-8")).hexdigest()[:16]
    return Path("/private/tmp") / f"{RUNTIME_PREFIX}{identity_hash}"


def _new_runtime_dir() -> Path:
    path = _runtime_dir_path()
    path.mkdir(mode=0o700, parents=False, exist_ok=False)
    os.chmod(path, 0o700)
    return path


def _load_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, encoding="utf-8") as file:
        for raw in file:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            if re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
                values[key] = value
    return values


def launch_local_vite(token: str, env_file: str) -> subprocess.Popen:
    file_env = _load_env_file(env_file)
    if "OPENLABS_TOKEN" in file_env:
        raise RuntimeError("env_file_must_not_contain_openlabs_token")
    env = {
        key: value
        for key, value in os.environ.items()
        if key in {
            "PATH",
            "HOME",
            "TMPDIR",
            "LANG",
            "LC_ALL",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "NODE_USE_ENV_PROXY",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        }
    }
    env.update(file_env)
    env.update(
        {
            "OPENLABS_TOKEN": token,
            "OPENLABS_EXPECTED_SANDBOX_CREATED_AT": EXPECTED,
            "OPENLABS_SANDBOX_LIFECYCLE_ENABLED": "true",
            "OPENLABS_ALLOW_NEW_SANDBOX": "false",
            "OPENLABS_CODE_SERVER_AUTH_ENABLED": "true",
            "OPENLABS_CODE_SERVER_AUTH_MODE": "password",
            "VSCODE_SESSION_PROVIDER": "openlabs-gateway",
            "LOCAL_VSCODE_GATEWAY_ENABLED": "true",
            "VSCODE_SESSION_ORIGIN": "https://127.0.0.1:3000",
            "VSCODE_GATEWAY_PUBLIC_URL": "https://127.0.0.1:3001/",
            "VSCODE_GATEWAY_CONTROL_URL": "https://127.0.0.1:3001/_control/lease",
        }
    )
    cert = env.get("LOCAL_VSCODE_TLS_CERT_FILE")
    if cert:
        env["NODE_EXTRA_CA_CERTS"] = cert
    app_cwd = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "excalidraw-app")
    vite_bin = os.path.join(app_cwd, "node_modules", ".bin", "vite")
    process = subprocess.Popen(
        [vite_bin, "--host", "127.0.0.1"],
        cwd=app_cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    return process


def validate_local_vite(env_file: str) -> None:
    values = _load_env_file(env_file)
    if "OPENLABS_TOKEN" in values:
        raise RuntimeError("env_file_must_not_contain_openlabs_token")
    app_cwd = Path(__file__).resolve().parent.parent / "excalidraw-app"
    vite_bin = app_cwd / "node_modules" / ".bin" / "vite"
    if not vite_bin.is_file() or not os.access(vite_bin, os.X_OK):
        raise RuntimeError("local_vite_binary_missing")


def _control_loop(token: str, env_file: str | None, state_dir: Path, budget_seconds: int, reserve_seconds: int) -> int:
    client = OpenLabs(token)
    if env_file:
        validate_local_vite(env_file)
    initial = _snapshot(client)
    print(json.dumps(initial, ensure_ascii=False))
    if initial["state"] not in {"stopped", "started"}:
        raise RuntimeError("unexpected_sandbox_state")
    if not isinstance(initial["remainingSeconds"], int) or initial["remainingSeconds"] < budget_seconds:
        raise RuntimeError("remaining_quota_below_requested_budget")

    watchdog = start_watchdog(token, state_dir, budget_seconds, reserve_seconds)
    try:
        _wait_watchdog_ready(watchdog, state_dir)
    except Exception:
        watchdog.terminate()
        watchdog.wait(timeout=3)
        raise
    vite_process = launch_local_vite(token, env_file) if env_file else None
    if vite_process:
        (state_dir / "vite-process.json").write_text(
            json.dumps({"pid": vite_process.pid, "cwd": os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "excalidraw-app")}),
            encoding="utf-8",
        )
        os.chmod(state_dir / "vite-process.json", 0o600)
    print(f"WATCHDOG_STARTED: pid={watchdog.pid}; runtime metadata only in {state_dir}")
    try:
        while True:
            if watchdog.poll() is not None:
                if watchdog.returncode == 0:
                    print("WATCHDOG_RESULT: STOP_CONFIRMED by identity-pinned GET.")
                elif watchdog.returncode == 5:
                    print("WATCHDOG_RESULT: no sandbox was started; budget expired.")
                else:
                    try:
                        state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        state = {"phase": "watchdog_exited_unconfirmed"}
                    print("WATCHDOG_RESULT: " + str(state.get("phase")))
                break
            sys.stdout.write("OpenLabs controller [status/start/preview/password/stop/quit]: ")
            sys.stdout.flush()
            ready, _, _ = select.select([sys.stdin], [], [], 1)
            if not ready:
                continue
            command = sys.stdin.readline().strip().lower()
            if not command:
                command = "quit"
            if command == "status":
                print(json.dumps(_snapshot(client), ensure_ascii=False))
            elif command == "start":
                print(json.dumps(start_existing(client), ensure_ascii=False))
            elif command == "preview":
                print("PREVIEW_ISSUED: expiresAt=" + issue_preview(client))
            elif command == "password":
                copy_existing_code_server_password(client)
                print("PASSWORD_COPIED: verified; value not displayed.")
            elif command in {"stop", "quit"}:
                request = state_dir / "stop.request"
                try:
                    fd = os.open(request, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                    os.close(fd)
                except FileExistsError:
                    pass
                break
            else:
                print("CONTROLLER_COMMAND_UNKNOWN")
    except (EOFError, KeyboardInterrupt):
        request = state_dir / "stop.request"
        try:
            fd = os.open(request, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
        except FileExistsError:
            pass
    finally:
        if vite_process and vite_process.poll() is None:
            try:
                vite_process.terminate()
            except ProcessLookupError:
                pass
            try:
                vite_process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                vite_process.kill()

    deadline = time.monotonic() + reserve_seconds
    while time.monotonic() < deadline:
        if watchdog.poll() is not None:
            if watchdog.returncode == 0:
                print("WATCHDOG_RESULT: STOP_CONFIRMED by identity-pinned GET.")
                shutil.rmtree(state_dir, ignore_errors=True)
            else:
                try:
                    state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    state = {"phase": "watchdog_exited_unconfirmed"}
                print("WATCHDOG_RESULT: " + str(state.get("phase")))
            break
        try:
            state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = {}
        time.sleep(1)
    if watchdog.poll() is None:
        print("WATCHDOG_STILL_RUNNING: sanitized state retained for GET confirmation.")
    client.token = ""
    token = ""
    return 0


def _simulate_launch(state_dir: Path, budget_seconds: int, reserve_seconds: int, scenario: str) -> int:
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    os.chmod(state_dir, 0o700)
    _write_state(state_dir, {"phase": "prepared", "identity": EXPECTED})
    initial = {
        "createdAt": EXPECTED,
        "state": "started",
        "usedSeconds": 10,
        "limitSeconds": budget_seconds,
        "remainingSeconds": budget_seconds - 10,
        "getRequests": 0,
        "stopRequests": 0,
        "scenario": scenario,
        "browserConnected": scenario != "browser-disconnect",
        "operatorResponding": scenario not in {"no-response", "timeout"},
    }
    if scenario == "wrong-identity":
        initial["createdAt"] = "2026-01-01T00:00:00Z"
    (state_dir / "simulation.json").write_text(json.dumps(initial), encoding="utf-8")
    os.chmod(state_dir / "simulation.json", 0o600)
    if scenario == "manual-stop":
        (state_dir / "stop.request").touch(mode=0o600)
    process = start_watchdog("", state_dir, budget_seconds, reserve_seconds, simulation=True)
    if scenario == "codex-interruption":
        # Skip Python cleanup just as if the parent Codex command were killed.
        os._exit(0)
    # Browser disconnection/no operator response leaves only the detached worker
    # active until its accelerated simulated deadline.
    process.wait(timeout=5)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", help="Optional local Vite configuration file; must not contain Lab Token")
    parser.add_argument("--budget-seconds", type=int, default=MAX_BUDGET_SECONDS)
    parser.add_argument("--reserve-seconds", type=int, default=MIN_SHUTDOWN_RESERVE_SECONDS)
    parser.add_argument("--watchdog-worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--simulate-worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--state-dir")
    parser.add_argument("--simulate-launch", action="store_true", help="Offline detached-worker scenario test")
    parser.add_argument("--scenario", choices=["codex-interruption", "browser-disconnect", "no-response", "timeout", "manual-stop", "wrong-identity"], default="timeout")
    args = parser.parse_args()

    if not (360 <= args.budget_seconds <= MAX_BUDGET_SECONDS):
        parser.error("budget must be between 360 and 900 seconds")
    if not (MIN_SHUTDOWN_RESERVE_SECONDS <= args.reserve_seconds < args.budget_seconds):
        parser.error("reserve must be at least 300 seconds and less than the budget")
    if args.watchdog_worker:
        if not args.state_dir:
            return 2
        return _watchdog_worker(
            args.state_dir,
            args.budget_seconds,
            args.reserve_seconds,
            args.simulate_worker,
        )
    if args.simulate_launch:
        if not args.state_dir:
            parser.error("--simulate-launch requires --state-dir")
        return _simulate_launch(Path(args.state_dir), args.budget_seconds, args.reserve_seconds, args.scenario)

    state_dir = _runtime_dir_path()
    if state_dir.exists():
        print("CONTROLLER_ABORTED: prior watchdog state exists; reconcile by GET before another run.", file=sys.stderr)
        return 2
    token = getpass.getpass("Lab Token (hidden input, entered once): ")
    if not token.startswith("plk_"):
        print("CONTROLLER_ABORTED: invalid credential format.", file=sys.stderr)
        return 2
    state_dir = _new_runtime_dir()
    try:
        return _control_loop(token, args.env_file, state_dir, args.budget_seconds, args.reserve_seconds)
    except Exception:
        print("CONTROLLER_FAILED: sanitized failure; credential and response body omitted.", file=sys.stderr)
        return 1
    finally:
        token = ""
        if not (state_dir / "watchdog.json").exists():
            shutil.rmtree(state_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
