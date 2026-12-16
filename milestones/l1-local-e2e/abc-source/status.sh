#!/usr/bin/env bash
set -u

RUNTIME_DIR="$(cd "$(dirname "$0")/../../excalidraw/scripts" && pwd)"
CLIENT="$RUNTIME_DIR/openlabs_runtime.py"
export PYTHONPATH="$RUNTIME_DIR"
STATE_DIR="$HOME/.local/state/ai-builder-excalidraw/generations/80580ffed806159f"
LOG_FILE="$STATE_DIR/gateway.jsonl"

check_port() {
  local port="$1"
  local code="000"
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    printf 'port %s: listening\n' "$port"
    lsof -nP -iTCP:"$port" -sTCP:LISTEN | awk 'NR > 1 { print "  process=" $1 " pid=" $2 " user=" $3 }'
    code="$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/" 2>/dev/null || true)"
    printf '  HTTP status=%s\n' "$code"
  else
    printf 'port %s: not listening\n' "$port"
  fi
}

printf 'Local service status\n'
check_port 3000
check_port 3001
if [[ -f "$STATE_DIR/gateway.ready" ]]; then printf 'gateway manager marker: ready\n'; fi
if [[ -f "$STATE_DIR/whiteboard.ready" ]]; then printf 'whiteboard manager marker: ready\n'; fi

if [[ -f "$LOG_FILE" ]]; then
  printf '\nRecent sanitized gateway log entries\n'
  tail -n 20 "$LOG_FILE"
else
  printf '\nGateway log not created yet.\n'
fi

if [[ "${1:-}" == "--local-only" ]]; then exit 0; fi

if [[ -z "${OPENLABS_TOKEN:-}" ]]; then
  read -r -s -p 'OpenLabs Lab Token for read-only status (hidden): ' OPENLABS_TOKEN
  printf '\n'
  export OPENLABS_TOKEN
fi
if [[ -n "${OPENLABS_TOKEN:-}" ]]; then
  python3 - "$CLIENT" <<'PY'
import sys

from openlabs_runtime import OpenLabs
try:
    response = OpenLabs().status()
    sandbox = response.get("sandbox") or {}
    usage = response.get("usage") or {}
    used, limit = usage.get("usedSeconds"), usage.get("limitSeconds")
    remaining = limit - used if isinstance(used, int) and isinstance(limit, int) else "unknown"
    print("OpenLabs state:", sandbox.get("state", "none"))
    print("createdAt:", sandbox.get("createdAt", "none"))
    print("quota used/limit/remaining seconds:", used, limit, remaining)
except Exception:
    print("OpenLabs read-only status unavailable; no state change was requested.")
PY
  unset OPENLABS_TOKEN
fi
