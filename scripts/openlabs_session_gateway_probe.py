#!/usr/bin/env python3
"""Programmatically compare one official preview with its same-site gateway.

The probe uses the configured application key and gateway password through their
normal HTTPS forms. Secrets, cookies, response bodies, and preview URLs stay in
memory and are never written to output or diagnostics.
"""

from __future__ import annotations

import http.client
import json
import re
import socket
import stat
import ssl
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit
from uuid import uuid4


class ProbeFailure(RuntimeError):
    def __init__(
        self,
        stage: str,
        reason: str,
        http_status: int | None = None,
        request_id: str | None = None,
        evidence: dict[str, Any] | None = None,
    ):
        super().__init__(reason)
        self.stage = stage
        self.reason = reason
        self.http_status = http_status
        self.request_id = request_id
        self.evidence = evidence or {}

    def safe_result(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "passed": False,
            "stage": self.stage,
            "reason": self.reason,
        }
        if self.http_status is not None:
            result["httpStatus"] = self.http_status
        if self.request_id is not None:
            result["requestId"] = self.request_id
        result.update(self.evidence)
        return result


def _request(
    url: str,
    method: str,
    context: ssl.SSLContext,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
) -> tuple[int, list[tuple[str, str]], bytes]:
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ProbeFailure("tls", "https_url_required")
    connection = http.client.HTTPSConnection(
        parsed.hostname,
        parsed.port or 443,
        timeout=8,
        context=context,
    )
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    try:
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        data = response.read(1_048_577)
        if len(data) > 1_048_576:
            raise ProbeFailure("http_response", "response_too_large", response.status)
        return response.status, response.getheaders(), data
    except ProbeFailure:
        raise
    except ssl.SSLCertVerificationError as error:
        raise ProbeFailure("tls", "certificate_rejected") from error
    except TimeoutError as error:
        raise ProbeFailure("transport", "timeout") from error
    except OSError as error:
        reason = (
            "dns_resolution_failed"
            if isinstance(error, socket.gaierror)
            else "connection_refused"
            if getattr(error, "errno", None) in {61, 111}
            else "connection_reset"
            if getattr(error, "errno", None) in {54, 104}
            else "network_error"
        )
        raise ProbeFailure("transport", reason) from error
    finally:
        connection.close()


def _header(headers: list[tuple[str, str]], name: str) -> str | None:
    return next((value for key, value in headers if key.lower() == name.lower()), None)


def _set_cookies(headers: list[tuple[str, str]]) -> list[str]:
    return [value for key, value in headers if key.lower() == "set-cookie"]


def _cookie_pair(headers: list[tuple[str, str]], name: str) -> str | None:
    for value in _set_cookies(headers):
        pair = value.split(";", 1)[0]
        if pair.startswith(name + "="):
            return pair
    return None


def _load_env(path: str) -> dict[str, str]:
    config = Path(path)
    if config.is_symlink() or not config.is_file():
        raise ProbeFailure("configuration", "private_config_invalid")
    if stat.S_IMODE(config.stat().st_mode) & 0o077:
        raise ProbeFailure("configuration", "private_config_permissions_invalid")
    values: dict[str, str] = {}
    for line in config.read_text(encoding="utf-8").splitlines():
        if not line or line.lstrip().startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key] = value
    if "OPENLABS_TOKEN" in values:
        raise ProbeFailure("configuration", "lab_token_must_not_be_persisted")
    return values


def _editor_page_snapshot(
    url: str,
    context: ssl.SSLContext,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    original = urlsplit(url)
    if original.scheme != "https" or not original.hostname or original.username or original.password:
        return {
            "httpStatus": None,
            "contentType": None,
            "ready": False,
            "reason": "https_preview_required",
        }
    prefix = original.path if original.path.endswith("/") else original.path.rsplit("/", 1)[0] + "/"
    current = url
    for _ in range(5):
        try:
            status, response_headers, body = _request(current, "GET", context, headers)
        except ProbeFailure as error:
            return {
                "httpStatus": None,
                "contentType": None,
                "ready": False,
                "reason": error.reason,
            }
        content_type = (_header(response_headers, "content-type") or "").split(";", 1)[0].lower()
        location = _header(response_headers, "location")
        if status in {301, 302, 303, 307, 308} and location:
            target = urlsplit(urljoin(current, location))
            if (
                target.scheme != original.scheme
                or target.netloc != original.netloc
                or target.username
                or target.password
                or not target.path.startswith(prefix)
            ):
                return {
                    "httpStatus": status,
                    "contentType": content_type,
                    "ready": False,
                    "reason": "editor_redirect_rejected",
                }
            # Preserve the signed preview query in memory for same-origin redirects.
            if original.query:
                target_params = parse_qsl(target.query, keep_blank_values=True)
                target_names = {key for key, _ in target_params}
                target_params.extend(
                    (key, value)
                    for key, value in parse_qsl(
                        original.query, keep_blank_values=True
                    )
                    if key not in target_names
                )
                target = target._replace(query=urlencode(target_params))
            current = target.geturl()
            continue
        ready = status == 200 and content_type == "text/html" and b"code-server" in body.lower()
        return {
            "httpStatus": status,
            "contentType": content_type,
            "ready": ready,
            "reason": "editor_page_ready" if ready else "editor_page_not_ready",
        }
    return {
        "httpStatus": status,
        "contentType": content_type,
        "ready": False,
        "reason": "editor_redirect_limit",
    }


def run_comparison(
    env_file: str,
    initial_preview_url: str,
    initial_preview_expires_at: str,
    direct_ca_file: str | None = None,
) -> dict[str, Any]:
    """Compare the exact in-memory preview URL with the same gateway lease."""
    try:
        expires = datetime.fromisoformat(initial_preview_expires_at.replace("Z", "+00:00"))
    except (AttributeError, ValueError) as error:
        raise ProbeFailure("preview", "initial_preview_expiry_invalid") from error
    if expires.timestamp() <= time.time() + 120:
        raise ProbeFailure("preview", "initial_preview_expired_or_near_expiry")
    direct_context = ssl.create_default_context(cafile=direct_ca_file)
    direct = _editor_page_snapshot(initial_preview_url, direct_context)
    try:
        gateway_result = run_probe(env_file)
    except ProbeFailure as error:
        direct_ready = direct["ready"]
        gateway_status = (
            error.http_status if error.stage == "gateway_editor_http" else None
        )
        decision = (
            "direct_ready_gateway_failed"
            if direct_ready and gateway_status is not None
            else "both_paths_failed"
            if not direct_ready and gateway_status is not None
            else "session_flow_failed_after_direct_probe"
        )
        error.evidence.update(
            {
                "directPreviewHttpStatus": direct["httpStatus"],
                "directPreviewContentType": direct["contentType"],
                "directPreviewReady": direct["ready"],
                "directPreviewReason": direct["reason"],
                "gatewayEditorHttpStatus": gateway_status,
                "gatewayEditorReady": False if gateway_status is not None else None,
                "decision": decision,
            }
        )
        raise
    gateway_ready = gateway_result.get("gatewayEditorHttpStatus") == 200
    direct_ready = direct["ready"]
    decision = (
        "both_paths_ready"
        if direct_ready and gateway_ready
        else "direct_ready_gateway_failed"
        if direct_ready
        else "direct_failed_gateway_ready"
        if gateway_ready
        else "both_paths_failed"
    )
    return {
        "passed": direct_ready and gateway_ready,
        "requestId": gateway_result["requestId"],
        "sessionApiHttpStatus": gateway_result["sessionApiHttpStatus"],
        "provider": gateway_result["provider"],
        "directPreviewHttpStatus": direct["httpStatus"],
        "directPreviewContentType": direct["contentType"],
        "directPreviewReady": direct_ready,
        "directPreviewReason": direct["reason"],
        "gatewayEditorHttpStatus": gateway_result["gatewayEditorHttpStatus"],
        "gatewayEditorContentType": gateway_result["gatewayEditorContentType"],
        "gatewayEditorReady": gateway_ready,
        "decision": decision,
    }


def run_probe(env_file: str) -> dict[str, Any]:
    values = _load_env(env_file)
    required = (
        "VSCODE_SESSION_ORIGIN",
        "VSCODE_SESSION_ACCESS_KEY",
        "VSCODE_GATEWAY_PUBLIC_URL",
        "VSCODE_GATEWAY_ACCESS_PASSWORD",
        "VSCODE_GATEWAY_CONTROL_CA_FILE",
        "GATEWAY_BOARD_ORIGIN",
    )
    if any(not values.get(name) for name in required):
        raise ProbeFailure("configuration", "required_value_missing")
    if not re.fullmatch(r"[a-f0-9]{64}", values["VSCODE_SESSION_ACCESS_KEY"]):
        raise ProbeFailure("configuration", "application_key_invalid")

    board = urlsplit(values["VSCODE_SESSION_ORIGIN"])
    gateway = urlsplit(values["VSCODE_GATEWAY_PUBLIC_URL"])
    if (
        board.scheme != "https"
        or gateway.scheme != "https"
        or not board.hostname
        or not gateway.hostname
        or board.hostname != gateway.hostname
        or gateway.path not in ("", "/")
        or gateway.query
        or gateway.fragment
        or gateway.username
        or gateway.password
        or values["GATEWAY_BOARD_ORIGIN"] != values["VSCODE_SESSION_ORIGIN"]
    ):
        raise ProbeFailure("configuration", "https_same_site_origins_required")

    try:
        context = ssl.create_default_context(
            cafile=values["VSCODE_GATEWAY_CONTROL_CA_FILE"]
        )
    except (OSError, ssl.SSLError) as error:
        raise ProbeFailure("tls", "trusted_ca_unavailable") from error

    request_id = uuid4().hex
    access_url = values["VSCODE_SESSION_ORIGIN"].rstrip("/") + "/api/vscode/session?access=1"
    try:
        status, _, _ = _request(access_url, "GET", context)
    except ProbeFailure as error:
        raise ProbeFailure("application_authorization", error.reason) from error
    if status != 200:
        raise ProbeFailure("application_authorization", "authorization_page_rejected", status)

    form = urlencode({"accessKey": values["VSCODE_SESSION_ACCESS_KEY"]}).encode()
    status, headers, _ = _request(
        access_url,
        "POST",
        context,
        {
            "Origin": values["VSCODE_SESSION_ORIGIN"],
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": str(len(form)),
        },
        form,
    )
    app_cookie = _cookie_pair(headers, "__Host-ai-builder-editor")
    if status != 200 or not app_cookie:
        raise ProbeFailure("application_authorization", "authorization_not_accepted", status)

    endpoint = values["VSCODE_SESSION_ORIGIN"].rstrip("/") + "/api/vscode/session"
    body = b'{"action":"refresh"}'
    try:
        status, _, response_body = _request(
            endpoint,
            "POST",
            context,
            {
                "Origin": values["VSCODE_SESSION_ORIGIN"],
                "Cookie": app_cookie,
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-Vscode-Session-Request-Id": request_id,
                "X-Vscode-Session-Trigger": "user_refresh",
            },
            body,
        )
    except ProbeFailure as error:
        raise ProbeFailure(
            "session_api_transport", error.reason, request_id=request_id
        ) from error
    if status != 200:
        reason = "session_api_rejected"
        try:
            parsed_body = json.loads(response_body)
            if parsed_body.get("error") in {
                "access_required",
                "access_denied",
                "invalid_request",
                "session_unavailable",
            }:
                reason = parsed_body["error"]
        except (ValueError, AttributeError):
            pass
        raise ProbeFailure("session_api", reason, status, request_id)
    try:
        session = json.loads(response_body)
        preview = urlsplit(session["previewUrl"])
        expiry = datetime.fromisoformat(session["expiresAt"].replace("Z", "+00:00"))
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        raise ProbeFailure(
            "session_api", "success_body_invalid", status, request_id
        ) from error
    if (
        session.get("status") != "ready"
        or session.get("provider") != "same-site-gateway"
        or preview.scheme != "https"
        or preview.netloc != gateway.netloc
        or preview.path not in ("", "/")
        or preview.query
        or preview.fragment
        or expiry.timestamp() <= time.time()
    ):
        raise ProbeFailure("session_api", "success_body_invalid", status, request_id)

    gateway_url = values["VSCODE_GATEWAY_PUBLIC_URL"].rstrip("/") + "/"
    status, gateway_headers, login_page = _request(gateway_url, "GET", context)
    if status != 401:
        raise ProbeFailure(
            "gateway_auth", "login_challenge_not_required", status, request_id
        )
    origin_cookie = _cookie_pair(gateway_headers, "__Host-gateway-origin")
    challenge = re.search(
        rb'name="challenge" value="([A-Za-z0-9_-]{20,128})"', login_page
    )
    if not origin_cookie or not challenge:
        raise ProbeFailure("gateway_auth", "challenge_not_issued", status, request_id)
    gateway_form = urlencode(
        {
            "challenge": challenge.group(1).decode("ascii"),
            "password": values["VSCODE_GATEWAY_ACCESS_PASSWORD"],
        }
    ).encode()
    status, login_headers, _ = _request(
        urljoin(gateway_url, "_gateway/login"),
        "POST",
        context,
        {
            "Origin": f"https://{gateway.netloc}",
            "Cookie": origin_cookie,
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": str(len(gateway_form)),
        },
        gateway_form,
    )
    gateway_cookie = _cookie_pair(login_headers, "__Host-gateway-session")
    new_origin_cookie = _cookie_pair(login_headers, "__Host-gateway-origin")
    if status != 303 or not gateway_cookie:
        raise ProbeFailure("gateway_auth", "gateway_login_rejected", status, request_id)
    cookies = "; ".join(
        item for item in (gateway_cookie, new_origin_cookie) if item
    )
    page_url = gateway_url
    for redirect_count in range(5):
        try:
            status, page_headers, page = _request(
                page_url,
                "GET",
                context,
                {
                    "Cookie": cookies,
                    "X-Vscode-Session-Request-Id": request_id,
                },
            )
        except ProbeFailure as error:
            raise ProbeFailure(
                "gateway_editor_http", error.reason, request_id=request_id
            ) from error
        location = _header(page_headers, "location")
        if status not in {301, 302, 303, 307, 308} or not location:
            break
        redirected = urlsplit(urljoin(page_url, location))
        if (
            redirected.scheme != "https"
            or redirected.netloc != gateway.netloc
            or redirected.username
            or redirected.password
            or ".." in redirected.path.split("/")
        ):
            raise ProbeFailure(
                "gateway_editor_http", "editor_redirect_rejected", status, request_id
            )
        page_url = redirected.geturl()
    else:
        raise ProbeFailure(
            "gateway_editor_http", "editor_redirect_limit", status, request_id
        )
    content_type = (_header(page_headers, "content-type") or "").split(";", 1)[0].lower()
    if status != 200:
        raise ProbeFailure(
            "gateway_editor_http", "editor_http_rejected", status, request_id
        )
    if content_type != "text/html" or b"code-server" not in page.lower():
        raise ProbeFailure(
            "gateway_editor_http", "editor_page_unrecognized", status, request_id
        )

    return {
        "passed": True,
        "requestId": request_id,
        "sessionApiHttpStatus": 200,
        "provider": "same-site-gateway",
        "gatewayEditorHttpStatus": status,
        "gatewayEditorContentType": content_type,
        "gatewayEditorReady": True,
    }
