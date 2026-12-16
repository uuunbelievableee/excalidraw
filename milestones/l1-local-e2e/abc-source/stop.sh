#!/usr/bin/env bash
set -u

PROJECT_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STATE_DIR="$HOME/.local/state/ai-builder-excalidraw/generations/80580ffed806159f"
APP_DIR="$PROJECT_ROOT/excalidraw"
RUNTIME_DIR="$(cd "$(dirname "$0")/../../excalidraw/scripts" && pwd)"
GATEWAY="$RUNTIME_DIR/openlabs-local-vscode-gateway.mjs"
CLIENT="$RUNTIME_DIR/openlabs_runtime.py"
export PYTHONPATH="$RUNTIME_DIR"
EXPECTED_CREATED_AT=2026-12-14T18:35:59.828644+00:00

stop_owned_listener() {
  local name="$1" port="$2" pidfile="$3" ownedfile="$4" marker_a="$5" marker_b="$6"
  local pid owned_pid uid command env_command listeners
  if [[ ! -f "$pidfile" || ! -f "$ownedfile" ]]; then
    printf '%s: no manager-owned listener to stop.\n' "$name"
    return
  fi
  pid="$(cat "$pidfile")"
  owned_pid="$(cat "$ownedfile")"
  if [[ ! "$pid" =~ ^[0-9]+$ || "$pid" != "$owned_pid" ]]; then
    printf '%s: ownership marker mismatch; left untouched.\n' "$name"
    return
  fi
  uid="$(ps -p "$pid" -o uid= 2>/dev/null | tr -d ' ' || true)"
  command="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  listeners=" $(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ') "
  if [[ "$uid" != "$(id -u)" || "$listeners" != *" $pid "* ]]; then
    printf '%s: listener ownership could not be confirmed; left untouched.\n' "$name"
    return
  fi
  case "$name" in
    gateway)
      [[ "$command" == *"$GATEWAY"* ]] || {
        printf 'gateway: process command did not match; left untouched.\n'
        return
      }
      ;;
    whiteboard)
      env_command="$(ps eww -p "$pid" -o command= 2>/dev/null || true)"
      [[ "$command" == *"$APP_DIR/node_modules/"*"vite"* &&
        "$env_command" == *"VSCODE_SESSION_PROVIDER=local-code-server"* &&
        "$env_command" == *"LOCAL_VSCODE_GATEWAY_ENABLED=true"* ]] || {
        printf 'whiteboard: process identity/config did not match; left untouched.\n'
        return
      }
      ;;
  esac
  kill -TERM "$pid" 2>/dev/null || {
    printf '%s: TERM request failed.\n' "$name"
    return
  }
  for _ in {1..50}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$pidfile" "$ownedfile" "$marker_a" "$marker_b"
      printf '%s: stopped.\n' "$name"
      return
    fi
    sleep 0.1
  done
  printf '%s: still running after TERM; no force kill was sent.\n' "$name"
}

stop_owned_listener gateway 3001 \
  "$STATE_DIR/gateway.pid" "$STATE_DIR/gateway.owned" \
  "$STATE_DIR/gateway.ready" "$STATE_DIR/gateway.sha256"
stop_owned_listener whiteboard 3000 \
  "$STATE_DIR/whiteboard.pid" "$STATE_DIR/whiteboard.owned" \
  "$STATE_DIR/whiteboard.ready" "$STATE_DIR/whiteboard.pid"

if [[ -f "$STATE_DIR/resumed-this-run" && "${1:-}" != "--local-only" ]]; then
  if [[ -z "${OPENLABS_TOKEN:-}" ]]; then
    read -r -s -p 'OpenLabs Lab Token to stop this run’s resumed sandbox (hidden): ' OPENLABS_TOKEN
    printf '\n'
    export OPENLABS_TOKEN
  fi
  snapshot="$(python3 -c 'import sys; from openlabs_runtime import OpenLabs; s=OpenLabs().status(); b=s.get("sandbox") or {}; print("|".join((str(b.get("state","none")),str(b.get("createdAt","none")))))' 2>/dev/null)" || snapshot='unavailable|unavailable'
  IFS='|' read -r state created_at <<< "$snapshot"
  if [[ "$created_at" != "$EXPECTED_CREATED_AT" ]]; then
    printf 'Cloud sandbox stop skipped: identity could not be verified.\n'
  elif [[ "$state" == "stopped" ]]; then
    printf 'Cloud sandbox stop skipped: state is %s.\n' "$state"
    rm -f "$STATE_DIR/resumed-this-run"
  else
    read -r -p 'Type STOP_RESUMED_SANDBOX to stop this verified sandbox: ' confirmation
    if [[ "$confirmation" == "STOP_RESUMED_SANDBOX" ]] && python3 -B "$CLIENT" cleanup
    then
      rm -f "$STATE_DIR/resumed-this-run"
      printf 'Cloud sandbox stopped; files were retained.\n'
    else
      printf 'Cloud sandbox was not stopped.\n'
    fi
  fi
  unset OPENLABS_TOKEN
fi
