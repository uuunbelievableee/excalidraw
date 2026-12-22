#!/usr/bin/env python3
"""Memory-only controller and detached watchdog for the pinned OpenLabs sandbox.

The Lab Token is entered once with getpass. The controller passes it to a new
session watchdog through an anonymous pipe; it is never placed in argv, a file,
browser storage, or logs. The watchdog polls only the fixed sandbox identity,
issues at most one STOP, and confirms with GET. No command creates a sandbox.
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import getpass
import hashlib
import ipaddress
import json
import os
import re
import secrets
import signal
import shutil
import shlex
import stat
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import openlabs_credentials as credentials
from openlabs_runtime import EXPECTED, OpenLabs, OpenLabsRequestFailure
from openlabs_session_gateway_probe import ProbeFailure, run_comparison

MAX_BUDGET_SECONDS = 1800
MIN_SHUTDOWN_RESERVE_SECONDS = 300
POLL_SECONDS = 2
RUNTIME_PREFIX = "ai-builder-openlabs-watchdog-"


class SandboxIdentityMismatch(RuntimeError):
    pass


class RemoteCodeServerFailure(RuntimeError):
    def __init__(self, reason: str, receipt: dict[str, Any] | None = None):
        super().__init__(reason)
        self.reason = reason
        self.receipt = receipt or {}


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


def _get_evidence(snapshot: dict[str, Any]) -> dict[str, Any]:
    allowed_states = {"stopped", "started", "starting", "stopping", "creating", "error"}
    state = snapshot.get("state")
    evidence: dict[str, Any] = {
        "observedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "identityMatchesPinned": snapshot.get("createdAt") == EXPECTED,
        "state": state if state in allowed_states else "other",
    }
    for key in ("usedSeconds", "limitSeconds", "remainingSeconds"):
        value = snapshot.get(key)
        evidence[key] = value if isinstance(value, int) and value >= 0 else None
    return evidence


def start_existing(client: Any, timeout: int = 60, *, state_dir: Path | None = None) -> dict[str, Any]:
    """Resume only the pinned, existing sandbox with one write maximum."""
    phase = "resume_preflight"
    current = None
    try:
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
        phase = "resume_confirmation"
        deadline = time.monotonic() + min(timeout, 60)
        while time.monotonic() < deadline:
            current = _snapshot(client)
            if current["state"] == "started":
                return current
            if current["state"] not in {"stopped", "starting", "creating"}:
                raise RuntimeError("resume_failed")
            time.sleep(1)
        raise RuntimeError("resume_not_confirmed")
    except Exception as error:
        reason = "unexpected_error"
        if isinstance(error, SandboxIdentityMismatch):
            reason = "sandbox_identity_mismatch"
        elif isinstance(error, OpenLabsRequestFailure):
            reason = error.reason
            if error.transport in {"tls", "timeout", "dns", "connection", "network"}:
                reason += "_" + error.transport
        elif isinstance(error, json.JSONDecodeError):
            reason = "status_response_invalid_json"
        elif type(error) is RuntimeError and str(error) in {
            "sandbox_state_not_resumable", "resume_failed", "resume_not_confirmed",
            "response_too_large", "operation_not_allowed",
        }:
            reason = str(error)
        if state_dir is not None:
            _write_controller_result(
                state_dir, "failed", sandbox=current, failure_stage=phase,
                failure_reason=reason,
                http_status=error.http_status if isinstance(error, OpenLabsRequestFailure) else None,
            )
        raise


def ensure_remote_code_server_ready(client: Any) -> dict[str, Any]:
    """Run the verified initializer's start-existing path on the pinned sandbox.

    Only cloud_init.py and its hash manifest are transferred. This path cannot
    install code-server, change its password, or create another sandbox.
    """
    root = Path(__file__).resolve().parent / "openlabs-rebuild"
    source = (root / "cloud_init.py").read_bytes()
    manifest = (root / "entry-hashes.json").read_bytes()
    files = {"cloud_init.py": source, "entry-hashes.json": manifest}
    payload = json.dumps(
        {name: base64.b64encode(data).decode("ascii") for name, data in files.items()},
        separators=(",", ":"),
    ).encode("ascii")
    payload_hash = hashlib.sha256(payload).hexdigest()
    encoded = base64.b64encode(zlib.compress(payload, 9)).decode("ascii")
    attempt_id = secrets.token_hex(12)
    cache_name = f"ai-builder-start-existing-{attempt_id}.b64"

    for offset in range(0, len(encoded), 1024):
        chunk = encoded[offset : offset + 1024]
        writer = (
            "from pathlib import Path;import json;"
            "p=Path.home()/'.cache'/"
            + repr(cache_name)
            + ";p.parent.mkdir(mode=0o700,parents=True,exist_ok=True);"
            "assert not p.parent.is_symlink();"
        )
        writer += (
            "assert not p.exists();f=p.open('xb');"
            if offset == 0
            else f"assert p.is_file() and not p.is_symlink() and p.stat().st_size=={offset};f=p.open('ab');"
        )
        writer += (
            "f.write(" + repr(chunk) + ".encode('ascii'));f.close();"
            "print(json.dumps({'offset':"
            + str(offset)
            + ", 'written':"
            + str(len(chunk))
            + "}))"
        )
        command = "python3 -c " + shlex.quote(writer)
        if len(command.encode("utf-8")) > 2048:
            raise RemoteCodeServerFailure("transfer_command_size_guard")
        try:
            response = client._call(
                "POST",
                "/sandbox/exec",
                {"command": command, "timeout": 10, "background": False},
                timeout=15,
            )
        except Exception as error:
            raise RemoteCodeServerFailure("initializer_transfer_unconfirmed") from error
        if response.get("exitCode") != 0 or response.get("truncated"):
            raise RemoteCodeServerFailure("initializer_transfer_rejected")
        try:
            ack = json.loads(response.get("result", ""))
        except (TypeError, ValueError) as error:
            raise RemoteCodeServerFailure("initializer_transfer_ack_invalid") from error
        if ack != {"offset": offset, "written": len(chunk)}:
            raise RemoteCodeServerFailure("initializer_transfer_ack_mismatch")

    remote_program = (
        "import base64,hashlib,json,os,shutil,subprocess,sys,zlib;"
        "from pathlib import Path;"
        "attempt=" + repr(attempt_id) + ";"
        "cache=Path.home()/'.cache'/" + repr(cache_name) + ";"
        "raw=zlib.decompress(base64.b64decode(cache.read_bytes()));"
        "assert hashlib.sha256(raw).hexdigest()==" + repr(payload_hash) + ";"
        "files=json.loads(raw);root=Path.home()/'.cache'/('ai-builder-run-'+attempt);"
        "root.mkdir(mode=0o700);"
        "[(root/name).write_bytes(base64.b64decode(data)) for name,data in files.items()];"
        "[(root/name).chmod(0o600) for name in files];"
        "env={k:os.environ[k] for k in ('HOME','PATH','USER','LOGNAME','LANG','SHELL','TMPDIR') if k in os.environ};"
        "p=subprocess.run([sys.executable,'-B',str(root/'cloud_init.py'),'--start-existing','--attempt-id',attempt],"
        "cwd=str(root),env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,"
        "timeout=40,check=False);"
        "lines=p.stdout.decode('utf-8').strip().splitlines();"
        "receipt=json.loads(lines[-1]) if lines else {};"
        "shutil.rmtree(root,ignore_errors=True);cache.unlink(missing_ok=True);"
        "print(json.dumps({'exitCode':p.returncode,'receipt':receipt},separators=(',',':')))"
    )
    try:
        response = client._call(
            "POST",
            "/sandbox/exec",
            {
                "command": "python3 -c " + shlex.quote(remote_program),
                "timeout": 45,
                "background": False,
            },
            timeout=50,
        )
    except Exception as error:
        raise RemoteCodeServerFailure("remote_start_existing_unconfirmed") from error
    if response.get("exitCode") != 0 or response.get("truncated"):
        raise RemoteCodeServerFailure("remote_start_existing_exec_failed")
    try:
        result = json.loads(response.get("result", ""))
        receipt = result.get("receipt") or {}
    except (TypeError, ValueError, AttributeError) as error:
        raise RemoteCodeServerFailure("remote_start_receipt_invalid") from error
    process = receipt.get("process") or {}
    port = receipt.get("port") or {}
    health = receipt.get("health") or {}
    ready = (
        result.get("exitCode") == 0
        and receipt.get("ready") is True
        and receipt.get("phase") == "ready"
        and receipt.get("attemptId") == attempt_id
        and receipt.get("version") == "4.146.0"
        and process.get("verified") is True
        and port.get("listening") is True
        and port.get("number") == 8080
        and health.get("loginHttpStatus") == 200
        and health.get("authenticatedEditorHttpStatus") == 200
        and health.get("authenticatedEditorVerified") is True
        and receipt.get("passwordAuthenticationVerified") is True
        and receipt.get("healthVerified") is True
        and receipt.get("installationReused") is True
        and receipt.get("passwordConfigUnchanged") is True
        and receipt.get("cloudLifecycleOperations") == 0
    )
    if not ready:
        safe_receipt = {
            key: receipt.get(key)
            for key in ("attemptId", "failureCode", "processExitCode", "diagnosticCode")
            if receipt.get(key) is not None
        }
        safe_receipt["exitCode"] = result.get("exitCode")
        raise RemoteCodeServerFailure("remote_code_server_not_ready", safe_receipt)
    return {
        "attemptId": attempt_id,
        "processVerified": True,
        "portListening": True,
        "port": 8080,
        "loginHttpStatus": 200,
        "authenticatedEditorHttpStatus": 200,
        "installationReused": True,
        "passwordConfigUnchanged": True,
    }


def issue_preview(client: Any) -> tuple[str, str, str]:
    """Sign port 8080 and return validated host, expiry, and in-memory URL."""
    if _snapshot(client)["state"] != "started":
        raise RuntimeError("preview_requires_started_pinned_sandbox")
    result = client._call("POST", "/sandbox/preview", {"port": 8080})
    url, expiry = result.get("url"), result.get("expiresAt")
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        parsed_port = parsed.port
        expires_at = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
        try:
            ipaddress.ip_address(host or "")
            is_ip_address = True
        except ValueError:
            is_ip_address = False
        if expires_at.tzinfo is None:
            raise ValueError("preview_expiry_timezone_missing")
        now = datetime.now(timezone.utc)
        if (
            not isinstance(url, str)
            or len(url) > 8192
            or parsed.scheme != "https"
            or not host
            or parsed.username
            or parsed.password
            or parsed_port not in (None, 443)
            or parsed.fragment
            or host.endswith(".")
            or not re.fullmatch(
                r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?",
                host.lower(),
            )
            or host.lower() == "localhost"
            or host.lower().endswith((".localhost", ".local", ".test", ".invalid", ".example"))
            or is_ip_address
            or expires_at <= now
        ):
            raise ValueError("preview_response_invalid")
    except (AttributeError, TypeError, ValueError, OverflowError):
        raise RuntimeError("preview_response_invalid")
    return (
        host.lower(),
        expires_at.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
        url,
    )


def _obtain_lab_token(*, prepare_editor: bool = False) -> str:
    def prompt(label):
        _notify_operator("L1：需要首次保存 Lab Token", "请在当前终端隐藏输入一次；之后从 macOS Keychain 按需读取。")
        return getpass.getpass(label)
    if sys.platform == 'darwin':
        # Resolve cached editor-password permission before any experiment budget is armed.
        if prepare_editor:
            credentials.load('code-server-password', credentials.SANDBOX_SCOPE)
        return credentials.obtain_lab_token(prompt=prompt)
    return prompt("Lab Token (hidden input, entered once): ")


def _local_credential(values: dict[str, str], field: str, kind: str, scope: str) -> str:
    if not scope or scope == 'local:':
        raise RuntimeError('credential_scope_invalid')
    cached = credentials.load(kind, scope) if sys.platform == 'darwin' else None
    configured = values.get(field)
    if cached and configured and cached != configured:
        raise RuntimeError("keychain_configuration_mismatch")
    value = cached or credentials.validate(kind, configured)
    if not cached and sys.platform == 'darwin':
        credentials.store(kind, value, scope)
    return value


def copy_existing_code_server_password(client: Any, *, copy_to_clipboard: bool = True, use_keychain: bool = False) -> str | None:
    """Verify metadata; automated consumers may request memory-only delivery."""
    if use_keychain:
        cached = credentials.load('code-server-password', credentials.SANDBOX_SCOPE)
        if cached is not None:
            if not copy_to_clipboard:
                return cached
            credentials.copy_value(cached, notify=lambda: _notify_operator('L1：code-server 密码已复制', '仅在已确认的 code-server 登录页粘贴并提交。'))
            return None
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
    if use_keychain:
        credentials.store('code-server-password', password, credentials.SANDBOX_SCOPE)
        if copy_to_clipboard:
            credentials.copy_value(password, notify=lambda: _notify_operator('L1：code-server 密码已复制', '仅在已确认的 code-server 登录页粘贴并提交。'))
            return None
    if not copy_to_clipboard:
        return password
    subprocess.run(["/usr/bin/pbcopy"], input=password.encode(), check=True)
    copied = subprocess.run(
        ["/usr/bin/pbpaste"], capture_output=True, check=True
    ).stdout == password.encode()
    password = ""
    if not copied:
        raise RuntimeError("clipboard_verification_failed")


def copy_application_access_key(env_file: str) -> None:
    """Scope the Keychain entry to this exact board, never the Mock environment."""
    values = _load_env_file(env_file)
    try:
        value = _local_credential(values, 'VSCODE_SESSION_ACCESS_KEY', 'board-access-key', values.get('VSCODE_SESSION_ORIGIN', ''))
        credentials.copy_value(value, notify=lambda: _notify_operator('L1：白板访问密钥已复制', '仅在当前白板的“编辑器访问授权”页粘贴并点击授权。'))
    finally:
        values.clear()


def copy_gateway_access_password(env_file: str) -> None:
    """Retain separate local gateway and board scopes."""
    values = _load_env_file(env_file)
    try:
        value = _local_credential(values, 'VSCODE_GATEWAY_ACCESS_PASSWORD', 'gateway-password', 'local:' + values.get('VSCODE_SESSION_ORIGIN', ''))
        credentials.copy_value(value, notify=lambda: _notify_operator('L1：网关密码已复制', '仅在已确认的 Gateway password 页粘贴并点击 Continue。'))
    finally:
        values.clear()


def _handle_product_action_requests(client: Any, env_file: str, state_dir: Path) -> None:
    """Handle one-shot password-copy requests without another Lab Token prompt."""
    terminal_notice = state_dir / "open-terminal.request"
    if terminal_notice.exists():
        terminal_notice.unlink()
        _notify_operator("AI Builder L1: open editor terminal", "In the visible VS Code editor, choose Terminal > New Terminal. The runner will run hello.py automatically.")
    for action, message in {
        "drag-element": "Drag the VS Code element border to a new position on the whiteboard. This is the only action needed now.",
        "resize-element": "Select the VS Code element and drag a corner handle to resize it. This is the only action needed now.",
        "manual-acceptance": "Terminal automation paused. Keep this Chrome open and manually create/run hello.py in VS Code. Tell Codex the actual result. The independent shutdown deadline remains active.",
    }.items():
        request = state_dir / f"{action}.request"
        if request.exists():
            request.unlink()
            _notify_operator("AI Builder L1: whiteboard acceptance", message)
    actions = {
        "copy-gateway-password": lambda: copy_gateway_access_password(env_file),
        "copy-code-server-password": lambda: copy_existing_code_server_password(client, use_keychain=sys.platform == "darwin"),
    }
    for name, action in actions.items():
        request = state_dir / f"{name}.request"
        claimed = state_dir / f"{name}.claimed"
        done = state_dir / f"{name}.done"
        if not request.exists() or done.exists():
            continue
        try:
            os.replace(request, claimed)
        except FileNotFoundError:
            continue
        try:
            action()
            fd = os.open(done, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
            _notify_operator(
                "AI Builder L1: password copied",
                "Paste the clipboard into Gateway access password and click Continue."
                if name == "copy-gateway-password" else
                "Paste the clipboard into the code-server password field and submit login.",
            )
            print(f"PRODUCT_ACTION_COMPLETE: {name}; clipboard only.", flush=True)
        except Exception:
            _write_controller_result(
                state_dir,
                "failed",
                failure_stage=f"{name}_copy",
                failure_reason="credential_copy_failed",
            )
            _request_watchdog_stop(state_dir)
            print(f"PRODUCT_ACTION_FAILED: {name}; sanitized failure; stop requested.", flush=True)
        finally:
            claimed.unlink(missing_ok=True)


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
    status: dict[str, Any] = {
        "phase": "watching",
        "identity": EXPECTED,
        "observedStarted": False,
        "stopAttempted": False,
    }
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
            status["lastGetError"] = "status_unavailable"
            _write_state(state_dir, status)
            if time.monotonic() >= hard_deadline:
                status["phase"] = "budget_expired_unconfirmed"
                _write_state(state_dir, status)
                return "budget_expired_unconfirmed"
            time.sleep(POLL_SECONDS)
            continue

        status["lastGet"] = _get_evidence(current)
        status.pop("lastGetError", None)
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
            status["observedStarted"] = True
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
            status["stopAttempted"] = True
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
                    status["lastGetError"] = "status_unavailable"
                    _write_state(state_dir, status)
                    time.sleep(POLL_SECONDS)
                    continue
                status["lastGet"] = _get_evidence(confirmed)
                status.pop("lastGetError", None)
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
    result: str | None = None
    service_outcome: dict[str, bool] | None = None
    try:
        if not simulation:
            token = sys.stdin.readline().rstrip("\r\n")
            if not token.startswith("plk_") or len(token) > 512 or "\n" in token or "\r" in token:
                return 2
            client = OpenLabs(token)
        result = _watchdog_loop(
            client, state_path, budget_seconds, reserve_seconds, simulation
        )
        service_outcome = _stop_owned_services(state_path)
        if not all(service_outcome.values()):
            diagnostic_archive = _archive_diagnostics(state_path)
            try:
                status = json.loads(
                    (state_path / "state.json").read_text(encoding="utf-8")
                )
            except (OSError, json.JSONDecodeError):
                status = {"identity": EXPECTED}
            status["sandboxStopPhase"] = result
            status["phase"] = "local_services_stop_unconfirmed"
            if diagnostic_archive:
                status["diagnosticsArchive"] = str(diagnostic_archive)
            _write_state(state_path, status)
            try:
                _persist_experiment_result(
                    state_path,
                    "local_services_stop_unconfirmed",
                    service_outcome,
                    budget_seconds,
                    reserve_seconds,
                    simulation=simulation,
                )
            except Exception:
                pass
            return 6
        if not simulation and result in {"stop_confirmed", "budget_expired_no_start"}:
            archive = _archive_diagnostics(state_path)
            if archive:
                try:
                    status = json.loads(
                        (state_path / "state.json").read_text(encoding="utf-8")
                    )
                except (OSError, json.JSONDecodeError):
                    status = {"phase": result, "identity": EXPECTED}
                status["diagnosticsArchive"] = str(archive)
                _write_state(state_path, status)
        try:
            result_archive = _persist_experiment_result(
                state_path,
                result,
                service_outcome,
                budget_seconds,
                reserve_seconds,
                simulation=simulation,
            )
        except Exception:
            status["phase"] = "result_persist_unconfirmed"
            _write_state(state_path, status)
            return 7
        try:
            status = json.loads((state_path / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            status = {"phase": result, "identity": EXPECTED}
        status["experimentResultArchive"] = str(result_archive)
        _write_state(state_path, status)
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
        try:
            status = json.loads((state_path / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            status = {"identity": EXPECTED}
        status["phase"] = "watchdog_failed"
        _write_state(state_path, status)
        if service_outcome is None:
            service_outcome = _stop_owned_services(state_path)
        try:
            _persist_experiment_result(
                state_path,
                "watchdog_failed",
                service_outcome,
                budget_seconds,
                reserve_seconds,
                simulation=simulation,
            )
        except Exception:
            pass
        return 1
    finally:
        if service_outcome is None:
            _stop_owned_services(state_path)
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


def _stop_owned_process(
    state_dir: Path,
    metadata_name: str,
    expected_command: str,
) -> bool:
    """Stop only a recorded process whose PID, command, cwd, and group match."""
    metadata = state_dir / metadata_name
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
        if not command:
            return True
        cwd_result = subprocess.run(
            ["/usr/sbin/lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        ).stdout.splitlines()
        actual_cwd = next((line[1:] for line in cwd_result if line.startswith("n")), None)
        if expected_command.lower() not in command.lower() or actual_cwd != expected_cwd:
            return False
        if os.getpgid(pid) != pid:
            return False
        os.killpg(pid, signal.SIGTERM)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            group_state = subprocess.run(
                ["/bin/ps", "-axo", "pid=,pgid=,stat="],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            if group_state.returncode != 0:
                return False
            members = []
            for line in group_state.stdout.splitlines():
                fields = line.split()
                if len(fields) >= 3 and fields[1].isdigit() and int(fields[1]) == pid:
                    members.append(fields[2])
            if not members or all(state.startswith(("Z", "X")) for state in members):
                return True
            time.sleep(0.1)
        return False
    except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
        return False


def _stop_owned_vite(state_dir: Path) -> bool:
    return _stop_owned_process(state_dir, "vite-process.json", "vite")


def _stop_owned_gateway(state_dir: Path) -> bool:
    return _stop_owned_process(state_dir, "gateway-process.json", "server.mjs")


def _stop_owned_services(state_dir: Path) -> dict[str, bool]:
    outcomes = {
        "vite": _stop_owned_vite(state_dir)
        if (state_dir / "vite-process.json").exists()
        else True,
        "gateway": _stop_owned_gateway(state_dir)
        if (state_dir / "gateway-process.json").exists()
        else True,
    }
    try:
        current = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        current = {"identity": EXPECTED}
    current["localServicesStopped"] = outcomes
    _write_state(state_dir, current)
    return outcomes


def _archive_diagnostics(state_dir: Path) -> Path | None:
    source = state_dir / "diagnostic.jsonl"
    if not source.is_file() or source.stat().st_size == 0:
        return None
    archive_dir = Path("/private/tmp/ai-builder-openlabs-diagnostics")
    archive_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(archive_dir, 0o700)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = archive_dir / f"gateway-diagnostics-{stamp}.jsonl"
    fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "wb") as output, source.open("rb") as input_file:
        shutil.copyfileobj(input_file, output)
    return target


def _write_controller_result(
    state_dir: Path,
    stage: str,
    *,
    sandbox: dict[str, Any] | None = None,
    preview_validated: bool | None = None,
    expires_at: str | None = None,
    services_ready: bool | None = None,
    failure_stage: str | None = None,
    failure_reason: str | None = None,
    http_status: int | None = None,
    request_id: str | None = None,
    session_api_http_status: int | None = None,
    gateway_editor_http_status: int | None = None,
    gateway_editor_ready: bool | None = None,
    gateway_editor_content_type: str | None = None,
    direct_preview_http_status: int | None = None,
    direct_preview_ready: bool | None = None,
    direct_preview_content_type: str | None = None,
    direct_preview_reason: str | None = None,
    remote_start_attempt_id: str | None = None,
    remote_start_ready: bool | None = None,
    remote_start_failure_reason: str | None = None,
    remote_start_exit_code: int | None = None,
    remote_start_diagnostic_code: str | None = None,
    decision: str | None = None,
) -> None:
    path = state_dir / "controller-result.json"
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        record = {"identity": EXPECTED}
    record["stage"] = stage
    if sandbox is not None:
        record["sandbox"] = _get_evidence(sandbox)
    if preview_validated is not None:
        record["previewValidated"] = preview_validated
    if expires_at is not None:
        record["previewExpiresAt"] = expires_at
    if services_ready is not None:
        record["servicesReady"] = services_ready
    if failure_stage is not None:
        record["failureStage"] = failure_stage
    if failure_reason is not None and re.fullmatch(r"[a-z0-9_]{1,64}", failure_reason):
        record["failureReason"] = failure_reason
    if isinstance(http_status, int) and 100 <= http_status <= 599:
        record["failureHttpStatus"] = http_status
    if request_id is not None and re.fullmatch(r"[a-f0-9]{32}", request_id):
        record["requestId"] = request_id
    if isinstance(session_api_http_status, int):
        record["sessionApiHttpStatus"] = session_api_http_status
    if isinstance(gateway_editor_http_status, int):
        record["gatewayEditorHttpStatus"] = gateway_editor_http_status
    if isinstance(gateway_editor_ready, bool):
        record["gatewayEditorReady"] = gateway_editor_ready
    if gateway_editor_content_type in {"text/html", "application/xhtml+xml", "other"}:
        record["gatewayEditorContentType"] = gateway_editor_content_type
    if isinstance(direct_preview_http_status, int):
        record["directPreviewHttpStatus"] = direct_preview_http_status
    if isinstance(direct_preview_ready, bool):
        record["directPreviewReady"] = direct_preview_ready
    if direct_preview_content_type in {"text/html", "application/xhtml+xml", "other"}:
        record["directPreviewContentType"] = direct_preview_content_type
    if direct_preview_reason is not None and re.fullmatch(
        r"[a-z0-9_]{1,64}", direct_preview_reason
    ):
        record["directPreviewReason"] = direct_preview_reason
    if remote_start_attempt_id is not None and re.fullmatch(
        r"[a-f0-9]{24}", remote_start_attempt_id
    ):
        record["remoteStartAttemptId"] = remote_start_attempt_id
    if isinstance(remote_start_ready, bool):
        record["remoteCodeServerReady"] = remote_start_ready
    if remote_start_failure_reason is not None and re.fullmatch(
        r"[a-z0-9_]{1,64}", remote_start_failure_reason
    ):
        record["remoteStartFailureReason"] = remote_start_failure_reason
    if isinstance(remote_start_exit_code, int) and -255 <= remote_start_exit_code <= 255:
        record["remoteStartExitCode"] = remote_start_exit_code
    if remote_start_diagnostic_code in {
        "address_in_use", "permission_denied", "missing_file", "address_unavailable",
        "invalid_configuration", "memory_exhausted", "no_classified_output",
    }:
        record["remoteStartDiagnosticCode"] = remote_start_diagnostic_code
    if decision in {
        "both_paths_ready",
        "direct_ready_gateway_failed",
        "direct_failed_gateway_ready",
        "both_paths_failed",
        "session_flow_failed_after_direct_probe",
    }:
        record["comparisonDecision"] = decision
    _write_private_json(path, record)


def _write_private_json(path: Path, payload: dict[str, Any]) -> None:
    fd, temporary_name = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as temporary:
            json.dump(payload, temporary, separators=(",", ":"), ensure_ascii=False)
            temporary.write("\n")
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(temporary_name, path)
        os.chmod(path, 0o600)
    finally:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass


def _notify_operator(title: str, message: str) -> None:
    """Best-effort macOS banner and sound for a required manual action."""
    if sys.platform != "darwin":
        return
    escape_applescript = lambda value: value.replace("\\", "\\\\").replace(
        '"', '\\"'
    )
    script = (
        f'display notification "{escape_applescript(message)}" '
        f'with title "{escape_applescript(title)}"'
    )
    try:
        subprocess.run(
            ["osascript", "-e", script],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        subprocess.run(
            ["afplay", "/System/Library/Sounds/Glass.aiff"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=4,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def _open_whiteboard_in_chrome(board_url: str) -> bool:
    """Open the already-running local board without taking over a terminal."""
    if sys.platform != "darwin":
        return False
    try:
        result = subprocess.run(
            ["open", "-a", "Google Chrome", board_url],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            check=False,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _persist_experiment_result(
    state_dir: Path,
    watchdog_result: str,
    service_outcome: dict[str, bool],
    budget_seconds: int,
    reserve_seconds: int,
    *,
    simulation: bool = False,
) -> Path:
    try:
        state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        state = {"identity": EXPECTED, "phase": "state_unavailable"}
    try:
        controller = json.loads(
            (state_dir / "controller-result.json").read_text(encoding="utf-8")
        )
    except (OSError, json.JSONDecodeError):
        controller = {"stage": "not_recorded"}
    result = {
        "recordedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "sandboxCreatedAt": EXPECTED,
        "budgetSeconds": budget_seconds,
        "reserveSeconds": reserve_seconds,
        "watchdogResult": watchdog_result,
        "stopAttempted": bool(state.get("stopAttempted")),
        "observedStarted": bool(state.get("observedStarted")),
        "finalGet": state.get("lastGet") or controller.get("sandbox"),
        "finalGetError": state.get("lastGetError"),
        "controller": controller,
        "localServicesStopped": service_outcome,
    }
    archive_dir = (
        state_dir.parent / "experiment-results"
        if simulation
        else Path("/private/tmp/ai-builder-openlabs-diagnostics")
    )
    archive_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(archive_dir, 0o700)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = archive_dir / f"experiment-result-{timestamp}.json"
    _write_private_json(target, result)
    return target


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


def _request_watchdog_stop(state_dir: Path) -> None:
    request = state_dir / "stop.request"
    try:
        fd = os.open(request, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
    except FileExistsError:
        pass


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
    if values.get('OPENLABS_CREDENTIAL_STORE') == 'keychain':
        for field, kind, scope in [
            ('VSCODE_SESSION_ACCESS_KEY', 'board-access-key', values.get('VSCODE_SESSION_ORIGIN', '')),
            ('VSCODE_GATEWAY_ACCESS_PASSWORD', 'gateway-password', 'local:' + values.get('VSCODE_SESSION_ORIGIN', '')),
        ]:
            values[field] = _local_credential(values, field, kind, scope)
    return values


def _store_validated_preview_host(env_file: str, hostname: str) -> None:
    """Persist only the hostname from an already validated official response."""
    config_path = Path(env_file)
    if config_path.is_symlink() or not config_path.is_file():
        raise RuntimeError("local_config_file_invalid")
    if stat.S_IMODE(config_path.stat().st_mode) & 0o077:
        raise RuntimeError("local_config_file_permissions_too_open")
    if (
        not hostname
        or hostname != hostname.lower()
        or hostname.endswith(".")
        or not re.fullmatch(
            r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?",
            hostname,
        )
    ):
        raise RuntimeError("preview_host_invalid")
    lines = config_path.read_text(encoding="utf-8").splitlines()
    positions = [
        index
        for index, line in enumerate(lines)
        if line.partition("=")[0] == "OPENLABS_PREVIEW_HOSTS"
    ]
    if len(positions) != 1:
        raise RuntimeError("preview_host_config_entry_invalid")
    lines[positions[0]] = f"OPENLABS_PREVIEW_HOSTS={hostname}"
    contents = "\n".join(lines) + "\n"
    fd, temporary_name = tempfile.mkstemp(
        prefix=".openlabs-preview-host-", dir=config_path.parent
    )
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as temporary:
            temporary.write(contents)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(temporary_name, config_path)
        os.chmod(config_path, 0o600)
    finally:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass


def launch_local_vite(
    token: str,
    env_file: str,
    diagnostic_file: str | None = None,
    initial_preview_url: str | None = None,
    initial_preview_expires_at: str | None = None,
    lifecycle_enabled: bool = True,
) -> subprocess.Popen:
    file_env = _load_env_file(env_file)
    if "OPENLABS_TOKEN" in file_env:
        raise RuntimeError("env_file_must_not_contain_openlabs_token")
    if (initial_preview_url is None) != (initial_preview_expires_at is None):
        raise RuntimeError("initial_preview_incomplete")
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
    vite_keys = {
        "VITE_APP_PORT",
        "VSCODE_SESSION_ORIGIN",
        "VSCODE_SESSION_ACCESS_KEY",
        "VSCODE_GATEWAY_PUBLIC_URL",
        "VSCODE_GATEWAY_CONTROL_URL",
        "VSCODE_GATEWAY_CONTROL_TOKEN",
        "VSCODE_GATEWAY_CONTROL_CA_FILE",
        "LOCAL_VSCODE_HTTPS_ENABLED",
        "LOCAL_VSCODE_TLS_CERT_FILE",
        "LOCAL_VSCODE_TLS_KEY_FILE",
    }
    env.update({key: value for key, value in file_env.items() if key in vite_keys})
    env.update(
        {
            "OPENLABS_TOKEN": token,
            "OPENLABS_EXPECTED_SANDBOX_CREATED_AT": EXPECTED,
            "OPENLABS_SANDBOX_LIFECYCLE_ENABLED": "true" if lifecycle_enabled else "false",
            "OPENLABS_ALLOW_NEW_SANDBOX": "false",
            "OPENLABS_CODE_SERVER_AUTH_ENABLED": "true",
            "OPENLABS_CODE_SERVER_AUTH_MODE": "password",
            "VSCODE_SESSION_PROVIDER": "openlabs-gateway",
            "LOCAL_VSCODE_GATEWAY_ENABLED": "true",
            "VSCODE_SESSION_ORIGIN": file_env.get("VSCODE_SESSION_ORIGIN", ""),
            "VSCODE_GATEWAY_PUBLIC_URL": file_env.get(
                "VSCODE_GATEWAY_PUBLIC_URL", ""
            ),
            "VSCODE_GATEWAY_CONTROL_URL": file_env.get(
                "VSCODE_GATEWAY_CONTROL_URL", ""
            ),
        }
    )
    if initial_preview_url is not None and initial_preview_expires_at is not None:
        env["OPENLABS_INITIAL_PREVIEW_URL"] = initial_preview_url
        env["OPENLABS_INITIAL_PREVIEW_EXPIRES_AT"] = initial_preview_expires_at
    if diagnostic_file:
        env["VSCODE_SESSION_DIAGNOSTIC_FILE"] = diagnostic_file
    repo_root = Path(__file__).resolve().parent.parent
    app_cwd = repo_root / "excalidraw-app"
    vite_bin = repo_root / "node_modules" / ".bin" / "vite"
    process = subprocess.Popen(
        [str(vite_bin), "--host", "127.0.0.1"],
        cwd=app_cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    return process


def validate_local_services(env_file: str) -> None:
    config_path = Path(env_file)
    if config_path.is_symlink() or not config_path.is_file():
        raise RuntimeError("local_config_file_invalid")
    if stat.S_IMODE(config_path.stat().st_mode) & 0o077:
        raise RuntimeError("local_config_file_permissions_too_open")
    values = _load_env_file(env_file)
    if "OPENLABS_TOKEN" in values:
        raise RuntimeError("env_file_must_not_contain_openlabs_token")
    if {
        "OPENLABS_INITIAL_PREVIEW_URL",
        "OPENLABS_INITIAL_PREVIEW_EXPIRES_AT",
    } & values.keys():
        raise RuntimeError("initial_preview_must_not_be_persisted")
    required_values = (
        "VSCODE_SESSION_ORIGIN",
        "VSCODE_SESSION_ACCESS_KEY",
        "VSCODE_GATEWAY_PUBLIC_URL",
        "VSCODE_GATEWAY_CONTROL_URL",
        "VSCODE_GATEWAY_CONTROL_TOKEN",
        "GATEWAY_PUBLIC_HOST",
        "GATEWAY_BOARD_ORIGIN",
        "VSCODE_GATEWAY_ACCESS_PASSWORD",
        "TLS_KEY_FILE",
        "TLS_CERT_FILE",
        "LOCAL_VSCODE_TLS_KEY_FILE",
        "LOCAL_VSCODE_TLS_CERT_FILE",
        "VSCODE_GATEWAY_CONTROL_CA_FILE",
    )
    if any(not values.get(key) for key in required_values):
        raise RuntimeError("local_gateway_configuration_incomplete")
    preview_hosts = [
        host.strip().lower()
        for host in values.get("OPENLABS_PREVIEW_HOSTS", "").split(",")
        if host.strip()
    ]
    host_pattern = re.compile(
        r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    )
    if any(not host_pattern.fullmatch(host) for host in preview_hosts):
        raise RuntimeError("preview_host_config_invalid")
    if values["VSCODE_GATEWAY_CONTROL_TOKEN"] == values["VSCODE_GATEWAY_ACCESS_PASSWORD"]:
        raise RuntimeError("gateway_secrets_must_be_distinct")
    board = urlsplit(values["GATEWAY_BOARD_ORIGIN"])
    session = urlsplit(values["VSCODE_SESSION_ORIGIN"])
    public = urlsplit(values["VSCODE_GATEWAY_PUBLIC_URL"])
    control = urlsplit(values["VSCODE_GATEWAY_CONTROL_URL"])
    configured_host = urlsplit("https://" + values["GATEWAY_PUBLIC_HOST"])
    gateway_port = int(values.get("GATEWAY_PORT", "8443"))
    if (
        board.scheme != "https"
        or board.path not in {"", "/"}
        or board.username
        or board.password
        or board.query
        or board.fragment
        or board.netloc != session.netloc
        or session.scheme != "https"
        or session.path not in {"", "/"}
        or session.username
        or session.password
        or session.query
        or session.fragment
        or public.scheme != "https"
        or public.path not in {"", "/"}
        or public.username
        or public.password
        or public.query
        or public.fragment
        or public.netloc.lower() != values["GATEWAY_PUBLIC_HOST"].lower()
        or configured_host.port not in {None, gateway_port}
        or configured_host.path
        or configured_host.query
        or configured_host.fragment
        or values.get("LOCAL_VSCODE_HTTPS_ENABLED") != "true"
        or control.scheme != "https"
        or control.netloc.lower() != public.netloc.lower()
        or control.username
        or control.password
        or not _is_loopback_host(control.hostname or "")
        or control.path != "/_control/lease"
        or control.query
        or control.fragment
    ):
        raise RuntimeError("local_origin_configuration_mismatch")
    if len(values["VSCODE_GATEWAY_CONTROL_TOKEN"]) < 32:
        raise RuntimeError("gateway_control_token_too_short")
    if len(values["VSCODE_GATEWAY_ACCESS_PASSWORD"]) < 16:
        raise RuntimeError("gateway_access_password_too_short")
    if not re.fullmatch(r"[0-9a-f]{64}", values["VSCODE_SESSION_ACCESS_KEY"]):
        raise RuntimeError("session_access_key_invalid")
    if values.get("GATEWAY_BIND_HOST", "127.0.0.1") not in {
        "127.0.0.1",
        "::1",
        "localhost",
    }:
        raise RuntimeError("gateway_bind_host_must_be_loopback")
    for key in (
        "TLS_KEY_FILE",
        "TLS_CERT_FILE",
        "LOCAL_VSCODE_TLS_KEY_FILE",
        "LOCAL_VSCODE_TLS_CERT_FILE",
        "VSCODE_GATEWAY_CONTROL_CA_FILE",
    ):
        if not Path(values[key]).is_file():
            raise RuntimeError("local_tls_file_missing")
    for key in ("TLS_KEY_FILE", "LOCAL_VSCODE_TLS_KEY_FILE"):
        if stat.S_IMODE(Path(values[key]).stat().st_mode) & 0o077:
            raise RuntimeError("local_tls_key_permissions_too_open")
    repo_root = Path(__file__).resolve().parent.parent
    app_cwd = repo_root / "excalidraw-app"
    vite_bin = repo_root / "node_modules" / ".bin" / "vite"
    if not vite_bin.is_file() or not os.access(vite_bin, os.X_OK):
        raise RuntimeError("local_vite_binary_missing")
    gateway_script = repo_root / "services" / "same-site-gateway" / "server.mjs"
    if not gateway_script.is_file():
        raise RuntimeError("local_gateway_script_missing")
    if not shutil.which("curl"):
        raise RuntimeError("curl_missing_for_local_tls_health_check")


def _is_loopback_host(hostname: str) -> bool:
    if hostname.lower().endswith(".localhost") or hostname.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def _wait_for_https(
    process: subprocess.Popen,
    url: str,
    certificate: str,
    timeout: float,
) -> None:
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise RuntimeError("local_https_health_target_invalid")
    port = parsed.port or 443
    host = parsed.hostname
    health_url = url
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("local_service_exited_before_ready")
        result = subprocess.run(
            [
                "curl",
                "--silent",
                "--show-error",
                "--fail",
                "--max-time",
                "2",
                "--output",
                os.devnull,
                "--cacert",
                certificate,
                "--resolve",
                f"{host}:{port}:127.0.0.1",
                health_url,
            ],
            capture_output=True,
            check=False,
            timeout=3,
        )
        if result.returncode == 0:
            return
        time.sleep(0.2)
    raise RuntimeError("local_service_health_check_failed")


def launch_local_gateway(
    env_file: str, diagnostic_file: str | None = None
) -> subprocess.Popen:
    values = _load_env_file(env_file)
    if "OPENLABS_TOKEN" in values:
        raise RuntimeError("env_file_must_not_contain_openlabs_token")
    if not values.get("OPENLABS_PREVIEW_HOSTS", "").strip():
        raise RuntimeError("preview_host_not_validated")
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
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        }
    }
    gateway_keys = {
        "GATEWAY_BIND_HOST",
        "GATEWAY_PORT",
        "GATEWAY_PUBLIC_HOST",
        "GATEWAY_BOARD_ORIGIN",
        "OPENLABS_PREVIEW_HOSTS",
        "OPENLABS_EXPECTED_SANDBOX_CREATED_AT",
        "VSCODE_GATEWAY_CONTROL_TOKEN",
        "VSCODE_GATEWAY_ACCESS_PASSWORD",
        "TLS_KEY_FILE",
        "TLS_CERT_FILE",
    }
    env.update({key: value for key, value in values.items() if key in gateway_keys})
    env["OPENLABS_EXPECTED_SANDBOX_CREATED_AT"] = EXPECTED
    if diagnostic_file:
        env["GATEWAY_DIAGNOSTIC_FILE"] = diagnostic_file
    root = Path(__file__).resolve().parent.parent
    script = root / "services" / "same-site-gateway" / "server.mjs"
    process = subprocess.Popen(
        ["node", str(script)],
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    return process


def record_owned_process(state_dir: Path, process: subprocess.Popen, filename: str, cwd: Path) -> None:
    (state_dir / filename).write_text(
        json.dumps({"pid": process.pid, "cwd": str(cwd.resolve())}),
        encoding="utf-8",
    )
    os.chmod(state_dir / filename, 0o600)


def _start_local_services(
    token: str,
    env_file: str,
    state_dir: Path,
    initial_preview_url: str,
    initial_preview_expires_at: str,
) -> None:
    values = _load_env_file(env_file)
    if not values.get("OPENLABS_PREVIEW_HOSTS", "").strip():
        raise RuntimeError("preview_host_not_validated")
    diagnostic_file = state_dir / "diagnostic.jsonl"
    diagnostic_fd = os.open(
        diagnostic_file,
        os.O_CREAT | os.O_EXCL | os.O_WRONLY,
        0o600,
    )
    os.close(diagnostic_fd)
    gateway_process = launch_local_gateway(env_file, str(diagnostic_file))
    record_owned_process(
        state_dir,
        gateway_process,
        "gateway-process.json",
        Path(__file__).resolve().parent.parent,
    )
    public = urlsplit("https://" + values["GATEWAY_PUBLIC_HOST"])
    gateway_port = public.port or 8443
    gateway_health = f"https://{public.hostname}:{gateway_port}/healthz"
    _wait_for_https(
        gateway_process,
        gateway_health,
        values["VSCODE_GATEWAY_CONTROL_CA_FILE"],
        timeout=10,
    )
    vite_process = launch_local_vite(
        token,
        env_file,
        str(diagnostic_file),
        initial_preview_url,
        initial_preview_expires_at,
    )
    record_owned_process(
        state_dir,
        vite_process,
        "vite-process.json",
        Path(__file__).resolve().parent.parent / "excalidraw-app",
    )
    _wait_for_https(
        vite_process,
        values["VSCODE_SESSION_ORIGIN"],
        values["VSCODE_GATEWAY_CONTROL_CA_FILE"],
        timeout=30,
    )


def _run_automatic_setup(
    client: Any,
    token: str,
    env_file: str,
    state_dir: Path,
) -> tuple[str, str, str]:
    _write_controller_result(state_dir, "sandbox_start")
    try:
        started = start_existing(client, state_dir=state_dir)
    except Exception:
        # start_existing persisted the exact safe phase before this wrapper.
        raise RuntimeError("sandbox_start_failed") from None
    _write_controller_result(state_dir, "sandbox_started", sandbox=started)

    _write_controller_result(state_dir, "remote_code_server_start_existing")
    try:
        remote_ready = ensure_remote_code_server_ready(client)
    except RemoteCodeServerFailure as error:
        receipt = error.receipt
        _write_controller_result(
            state_dir,
            "failed",
            failure_stage="remote_code_server_start_existing",
            failure_reason=error.reason,
            remote_start_attempt_id=receipt.get("attemptId"),
            remote_start_ready=False,
            remote_start_exit_code=receipt.get("exitCode", receipt.get("processExitCode")),
            remote_start_diagnostic_code=receipt.get("diagnosticCode"),
        )
        raise RuntimeError("remote_code_server_start_failed") from error
    _write_controller_result(
        state_dir,
        "remote_code_server_ready",
        remote_start_attempt_id=remote_ready["attemptId"],
        remote_start_ready=True,
    )

    _write_controller_result(state_dir, "preview_validation")
    try:
        hostname, expires_at, initial_preview_url = issue_preview(client)
    except Exception:
        _write_controller_result(
            state_dir, "failed", failure_stage="preview_validation"
        )
        raise RuntimeError("preview_validation_failed")
    try:
        _store_validated_preview_host(env_file, hostname)
    except Exception:
        _write_controller_result(
            state_dir, "failed", failure_stage="preview_host_persist"
        )
        raise RuntimeError("preview_host_persist_failed")
    _write_controller_result(
        state_dir,
        "preview_validated",
        preview_validated=True,
        expires_at=expires_at,
    )

    try:
        _start_local_services(
            token,
            env_file,
            state_dir,
            initial_preview_url,
            expires_at,
        )
    except Exception:
        _write_controller_result(
            state_dir, "failed", failure_stage="local_services"
        )
        raise RuntimeError("local_services_failed")
    _write_controller_result(
        state_dir,
        "services_ready",
        preview_validated=True,
        expires_at=expires_at,
        services_ready=True,
    )
    try:
        probe_result = run_comparison(env_file, initial_preview_url, expires_at)
    except ProbeFailure as error:
        evidence = error.evidence
        _write_controller_result(
            state_dir,
            "failed",
            failure_stage=f"programmatic_{error.stage}",
            failure_reason=error.reason,
            http_status=error.http_status,
            request_id=error.request_id,
            direct_preview_http_status=evidence.get("directPreviewHttpStatus"),
            direct_preview_ready=evidence.get("directPreviewReady"),
            direct_preview_content_type=evidence.get("directPreviewContentType"),
            direct_preview_reason=evidence.get("directPreviewReason"),
            gateway_editor_http_status=evidence.get("gatewayEditorHttpStatus"),
            gateway_editor_ready=evidence.get("gatewayEditorReady"),
            decision=evidence.get("decision"),
        )
        print(
            "PROGRAMMATIC_AB_FAILED: "
            + json.dumps(
                {
                    "requestId": error.request_id,
                    "stage": error.stage,
                    "reason": error.reason,
                    "httpStatus": error.http_status,
                    "comparisonDecision": evidence.get("decision"),
                    "directPreviewHttpStatus": evidence.get(
                        "directPreviewHttpStatus"
                    ),
                    "directPreviewReady": evidence.get("directPreviewReady"),
                    "gatewayEditorHttpStatus": evidence.get(
                        "gatewayEditorHttpStatus"
                    ),
                },
                separators=(",", ":"),
            )
        )
        _request_watchdog_stop(state_dir)
        return hostname, expires_at, initial_preview_url
    except Exception:
        _write_controller_result(
            state_dir,
            "failed",
            failure_stage="programmatic_probe",
            failure_reason="unexpected_error",
        )
        raise RuntimeError("programmatic_session_gateway_probe_failed")
    passed = bool(probe_result["passed"])
    _write_controller_result(
        state_dir,
        "programmatic_probe_passed" if passed else "programmatic_probe_failed",
        failure_stage=None if passed else "programmatic_comparison",
        failure_reason=None if passed else probe_result["decision"],
        session_api_http_status=probe_result["sessionApiHttpStatus"],
        gateway_editor_http_status=probe_result["gatewayEditorHttpStatus"],
        gateway_editor_ready=probe_result["gatewayEditorReady"],
        gateway_editor_content_type=probe_result["gatewayEditorContentType"],
        direct_preview_http_status=probe_result["directPreviewHttpStatus"],
        direct_preview_ready=probe_result["directPreviewReady"],
        direct_preview_content_type=probe_result["directPreviewContentType"],
        direct_preview_reason=probe_result["directPreviewReason"],
        decision=probe_result["decision"],
        request_id=probe_result["requestId"],
    )
    print(
        "PROGRAMMATIC_AB_COMPLETE: "
        + json.dumps(
            {
                "requestId": probe_result["requestId"],
                "sessionApiHttpStatus": probe_result["sessionApiHttpStatus"],
                "directPreviewHttpStatus": probe_result["directPreviewHttpStatus"],
                "directPreviewReady": probe_result["directPreviewReady"],
                "gatewayEditorHttpStatus": probe_result["gatewayEditorHttpStatus"],
                "gatewayEditorReady": probe_result["gatewayEditorReady"],
                "comparisonDecision": probe_result["decision"],
            },
            separators=(",", ":"),
        )
    )
    return hostname, expires_at, initial_preview_url


def _prepare_browser_authorization(env_file: str, state_dir: Path, local_preflight: bool = False) -> subprocess.Popen:
    values = _load_env_file(env_file)
    origin = values["VSCODE_SESSION_ORIGIN"]
    vite = launch_local_vite("", env_file, lifecycle_enabled=False)
    record_owned_process(state_dir, vite, "vite-process.json", Path(__file__).resolve().parent.parent / "excalidraw-app")
    runner = None
    try:
        _wait_for_https(vite, origin, values["VSCODE_GATEWAY_CONTROL_CA_FILE"], timeout=30)
        copy_application_access_key(env_file)
        runner = subprocess.Popen(
            ["node", "scripts/deployment-feasibility/openlabs-ab-experiment.cjs",
             "--managed", "--origin", origin, "--state-dir", str(state_dir)] + (["--local-preflight"] if local_preflight else []),
            stdin=subprocess.PIPE if local_preflight else sys.stdin,
        )
        if local_preflight:
            runner.stdin.write(values["VSCODE_SESSION_ACCESS_KEY"].encode() + b"\n")
            runner.stdin.close()
        _notify_operator("AI Builder L1: authorize local whiteboard", "Paste the application key into the new Chrome authorization page and submit. Sandbox startup waits for confirmation.")
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            if runner.poll() is not None:
                raise RuntimeError("browser_authorization_runner_exited")
            receipt = state_dir / "browser-authorized.json"
            if receipt.exists() and json.loads(receipt.read_text()).get("authorized") is True:
                break
            time.sleep(0.25)
        else:
            raise RuntimeError("browser_authorization_timeout")
        vite.terminate()
        vite.wait(timeout=10)
        if _load_env_file(env_file).get("VSCODE_SESSION_ACCESS_KEY") != values["VSCODE_SESSION_ACCESS_KEY"]:
            raise RuntimeError("application_key_changed_during_preflight")
        vite = launch_local_vite("", env_file, lifecycle_enabled=False)
        record_owned_process(state_dir, vite, "vite-process.json", Path(__file__).resolve().parent.parent / "excalidraw-app")
        _wait_for_https(vite, origin, values["VSCODE_GATEWAY_CONTROL_CA_FILE"], timeout=30)
        (state_dir / "browser-auth-recheck").touch(mode=0o600)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if (state_dir / "browser-restart-authorized").exists():
                print("BROWSER_AUTH_PREFLIGHT_OK: same context authorized before and after restart; access key unchanged.", flush=True)
                return runner
            if runner.poll() is not None:
                raise RuntimeError("browser_restart_authorization_failed")
            time.sleep(0.25)
        raise RuntimeError("browser_restart_authorization_timeout")
    except BaseException:
        if runner is not None and runner.poll() is None:
            runner.terminate()
            runner.wait(timeout=10)
        raise
    finally:
        vite.terminate()
        vite.wait(timeout=10)
        (state_dir / "vite-process.json").unlink(missing_ok=True)


def _control_loop(token: str, env_file: str | None, state_dir: Path, budget_seconds: int, reserve_seconds: int, browser_runner: bool = False) -> int:
    client = OpenLabs(token)
    if not env_file:
        raise RuntimeError("local_gateway_configuration_incomplete")
    validate_local_services(env_file)
    runner = _prepare_browser_authorization(env_file, state_dir) if browser_runner else None
    try:
        initial = _snapshot(client)
    except Exception:
        if runner is not None and runner.poll() is None:
            runner.terminate()
        _write_controller_result(
            state_dir, "failed", failure_stage="initial_identity_status"
        )
        raise RuntimeError("initial_identity_status_failed")
    _write_controller_result(state_dir, "preflight_checked", sandbox=initial)
    print(json.dumps(initial, ensure_ascii=False))
    if initial["state"] not in {"stopped", "started"}:
        if runner is not None and runner.poll() is None:
            runner.terminate()
        _write_controller_result(
            state_dir, "failed", failure_stage="sandbox_state"
        )
        raise RuntimeError("unexpected_sandbox_state")
    if not isinstance(initial["remainingSeconds"], int) or initial["remainingSeconds"] < budget_seconds:
        if runner is not None and runner.poll() is None:
            runner.terminate()
        _write_controller_result(
            state_dir, "failed", failure_stage="remaining_quota"
        )
        raise RuntimeError("remaining_quota_below_requested_budget")

    watchdog = start_watchdog(token, state_dir, budget_seconds, reserve_seconds)
    try:
        _wait_watchdog_ready(watchdog, state_dir)
        if runner is not None and runner.poll() is not None:
            raise RuntimeError("authorized_browser_exited_before_start")
    except Exception:
        _request_watchdog_stop(state_dir)
        while watchdog.poll() is None:
            time.sleep(1)
        raise
    print(f"WATCHDOG_STARTED: pid={watchdog.pid}; runtime metadata only in {state_dir}")
    try:
        hostname, expires_at, _initial_preview_url = _run_automatic_setup(
            client, token, env_file, state_dir
        )
        print(
            "LOCAL_SERVICES_READY: HTTPS whiteboard and gateway are running; "
            "validated preview host="
            + hostname
            + "; expiresAt="
            + expires_at
        )
        values = _load_env_file(env_file)
        board_origin = values.get("VSCODE_SESSION_ORIGIN", "")
        values.clear()
        copy_application_access_key(env_file)
        if not browser_runner and not _open_whiteboard_in_chrome(board_origin):
            raise RuntimeError("whiteboard_open_failed")
        if browser_runner:
            (state_dir / "browser-services-ready").touch(mode=0o600)
        _write_controller_result(state_dir, "product_acceptance_ready", services_ready=True)
        _notify_operator(
            "AI Builder L1: whiteboard ready",
            "Complete application access in Chrome, then click Vs once. If a gateway or code-server password prompt appears, tell Codex which prompt is shown; the controller will copy the existing password without another Lab Token.",
        )
        print(
            "PRODUCT_ACCEPTANCE_READY: Chrome opened; application access key is on the clipboard. "
            "Services remain running. Product password requests are handled by the existing controller; "
            f"the watchdog starts shutdown at the {(budget_seconds - reserve_seconds) // 60}-minute mark.",
            flush=True,
        )
    except Exception:
        try:
            existing = json.loads(
                (state_dir / "controller-result.json").read_text(encoding="utf-8")
            )
        except (OSError, json.JSONDecodeError):
            existing = {}
        if existing.get("stage") != "failed":
            _write_controller_result(
                state_dir, "failed", failure_stage="product_acceptance_handoff"
            )
        _request_watchdog_stop(state_dir)
        print("AUTOMATIC_SETUP_FAILED: sanitized stage recorded; stop requested.", flush=True)

    try:
        while watchdog.poll() is None:
            if runner is not None and runner.poll() is not None:
                _request_watchdog_stop(state_dir)
            _handle_product_action_requests(client, env_file, state_dir)
            time.sleep(1)
    except KeyboardInterrupt:
        _request_watchdog_stop(state_dir)
        while watchdog.poll() is None:
            time.sleep(1)
    result_code = watchdog.wait(timeout=5) if watchdog.poll() is None else watchdog.returncode
    if runner is not None and runner.poll() is None:
        runner.terminate()
        try:
            runner.wait(timeout=10)
        except subprocess.TimeoutExpired:
            runner.kill()
    if result_code == 0:
        print("WATCHDOG_RESULT: STOP_CONFIRMED by identity-pinned GET.")
    elif result_code == 5:
        print("WATCHDOG_RESULT: no sandbox was started; GET remained stopped.")
    else:
        try:
            state = json.loads((state_dir / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = {"phase": "watchdog_exited_unconfirmed"}
        print("WATCHDOG_RESULT: " + str(state.get("phase")))
    archives = sorted(
        Path("/private/tmp/ai-builder-openlabs-diagnostics").glob(
            "experiment-result-*.json"
        )
    )
    if archives:
        print("EXPERIMENT_RESULT_ARCHIVE: " + str(archives[-1]))
    if result_code == 0:
        shutil.rmtree(state_dir, ignore_errors=True)
    client.token = ""
    token = ""
    return 0 if result_code in (0, 5) else 1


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


def _online_preview_watchdog(token: str, state_dir: Path, budget: int, reserve: int) -> int:
    """Reuse the sole STOP actor; Vercel, not this mode, performs the explicit open."""
    initial = _snapshot(OpenLabs(token))
    if initial['state'] != 'stopped' or initial['remainingSeconds'] < budget:
        raise RuntimeError('online_preflight_refused')
    cutoff = time.time() + budget - reserve - 5
    process = start_watchdog(token, state_dir, budget, reserve)
    try:
        _wait_watchdog_ready(process, state_dir)
        print(json.dumps({
            'OPENLABS_RUN_ID': secrets.token_hex(16),
            'OPENLABS_RUN_STOP_AT': datetime.fromtimestamp(cutoff, timezone.utc).isoformat(),
            'OPENLABS_WATCHDOG_READY': 'true',
        }), flush=True)
        print('ONLINE_WATCHDOG_READY: Vercel open is separate; Ctrl+C requests safe STOP. No sandbox start was sent.', flush=True)
        while process.poll() is None:
            time.sleep(.5)
    except BaseException:
        _request_watchdog_stop(state_dir)
        while process.poll() is None:
            time.sleep(.5)
        raise
    return process.returncode


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--online-preview-watchdog", action="store_true", help="Arm the existing detached watchdog for a separately authorized Vercel Preview; never sends START")
    parser.add_argument("--env-file", help="Optional local Vite configuration file; must not contain Lab Token")
    parser.add_argument("--browser-runner", action="store_true", help="Run the existing Playwright browser collector under this controller")
    parser.add_argument("--local-preflight", action="store_true", help="Check local browser authorization and element creation without a Lab Token or cloud operations")
    parser.add_argument("--budget-seconds", type=int, default=900)
    parser.add_argument("--reserve-seconds", type=int, default=MIN_SHUTDOWN_RESERVE_SECONDS)
    parser.add_argument("--watchdog-worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--simulate-worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--state-dir")
    parser.add_argument("--simulate-launch", action="store_true", help="Offline detached-worker scenario test")
    parser.add_argument("--scenario", choices=["codex-interruption", "browser-disconnect", "no-response", "timeout", "manual-stop", "wrong-identity"], default="timeout")
    args = parser.parse_args()

    # Explicit short diagnostic worker profile: 2 minutes probing, 3 minutes STOP/GET.
    # Ordinary controller runs retain the established >= 300-second reserve.
    short_mapping_probe = (
        args.watchdog_worker
        and args.budget_seconds == 300
        and args.reserve_seconds == 180
    )
    if not short_mapping_probe:
        if not (360 <= args.budget_seconds <= MAX_BUDGET_SECONDS):
            parser.error("budget must be between 360 and 1800 seconds")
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

    if args.online_preview_watchdog:
        if args.env_file or args.browser_runner or args.local_preflight:
            parser.error('online watchdog mode does not start local services')
        if _runtime_dir_path().exists():
            print('CONTROLLER_ABORTED: reconcile existing watchdog first.', file=sys.stderr)
            return 2
        token = _obtain_lab_token(prepare_editor=True)
        if not token.startswith('plk_'):
            return 2
        state_dir = _new_runtime_dir()
        try:
            return _online_preview_watchdog(token, state_dir, args.budget_seconds, args.reserve_seconds)
        finally:
            token = ''
            if state_dir.exists() and not (state_dir / 'watchdog.json').exists():
                shutil.rmtree(state_dir)

    if args.env_file:
        try:
            validate_local_services(args.env_file)
        except Exception:
            print("CONTROLLER_ABORTED: local service preflight failed; no credential requested.", file=sys.stderr)
            return 2
    else:
        print("CONTROLLER_ABORTED: an HTTPS local service config is required; no credential requested.", file=sys.stderr)
        return 2
    state_dir = _runtime_dir_path()
    if state_dir.exists():
        print("CONTROLLER_ABORTED: prior watchdog state exists; reconcile by GET before another run.", file=sys.stderr)
        return 2
    if args.local_preflight:
        state_dir = _new_runtime_dir()
        try:
            runner = _prepare_browser_authorization(args.env_file, state_dir, local_preflight=True)
            return runner.wait(timeout=15)
        except Exception:
            print("LOCAL_PREFLIGHT_FAILED: see redacted browser report; no cloud operations.", file=sys.stderr)
            return 1
        finally:
            shutil.rmtree(state_dir, ignore_errors=True)
    token = _obtain_lab_token(prepare_editor=True)
    if not token.startswith("plk_"):
        print("CONTROLLER_ABORTED: invalid credential format.", file=sys.stderr)
        return 2
    state_dir = _new_runtime_dir()
    try:
        options = {"browser_runner": True} if args.browser_runner else {}
        return _control_loop(token, args.env_file, state_dir, args.budget_seconds, args.reserve_seconds, **options)
    except Exception:
        print("CONTROLLER_FAILED: sanitized failure; credential and response body omitted.", file=sys.stderr)
        return 1
    finally:
        token = ""
        if state_dir.exists() and not (state_dir / "watchdog.json").exists():
            try:
                _persist_experiment_result(
                    state_dir,
                    "preflight_aborted",
                    {"vite": True, "gateway": True},
                    args.budget_seconds,
                    args.reserve_seconds,
                )
            except Exception:
                pass
            shutil.rmtree(state_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
