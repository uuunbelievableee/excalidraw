#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="$PROJECT_ROOT/excalidraw"
RUNTIME_DIR="$(cd "$(dirname "$0")/../../excalidraw/scripts" && pwd)"
CLIENT="$RUNTIME_DIR/openlabs_runtime.py"
export PYTHONPATH="$RUNTIME_DIR"
GATEWAY="$RUNTIME_DIR/openlabs-local-vscode-gateway.mjs"
EXPECTED_CREATED_AT=2026-12-14T18:35:59.828644+00:00
STATE_DIR="$HOME/.local/state/ai-builder-excalidraw/generations/80580ffed806159f"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

for dependency in "$CLIENT" "$RUNTIME_DIR/openlabs_sandbox.py" "$GATEWAY"; do
  if [[ ! -s "$dependency" ]]; then
    printf 'Missing runtime dependency: %s\n' "$dependency"
    exit 1
  fi
done

launch_terminal() {
  local mode="$1"
  osascript - "$SCRIPT_DIR/start.sh" "$mode" <<'APPLESCRIPT'
on run argv
  set scriptPath to item 1 of argv
  set modeName to item 2 of argv
  tell application "Terminal"
    activate
    do script ("bash " & quoted form of scriptPath & " " & quoted form of modeName)
  end tell
end run
APPLESCRIPT
}

if [[ "${1:-}" == "--gateway" ]]; then
  printf '\033]0;B - OpenLabs Gateway\007'
  ready="$STATE_DIR/gateway.ready"
  pidfile="$STATE_DIR/gateway.pid"
  hashfile="$STATE_DIR/gateway.sha256"
  owned="$STATE_DIR/gateway.owned"
  current_hash="$(shasum -a 256 "$GATEWAY" | awk '{print $1}')"
  if [[ -f "$pidfile" && -f "$hashfile" ]]; then
    existing_pid="$(cat "$pidfile")"
    existing_hash="$(cat "$hashfile")"
    existing_cmd="$(ps -p "$existing_pid" -o command= 2>/dev/null || true)"
    if [[ "$existing_hash" == "$current_hash" && "$existing_cmd" == *"$GATEWAY"* ]] && \
      curl -sS --max-time 2 http://127.0.0.1:3001/ 2>/dev/null | grep -q '<title>Local VS Code access</title>'; then
      touch "$ready"
      printf 'Reusing the verified gateway already listening on 127.0.0.1:3001.\n'
      exec zsh -l
    fi
  fi
  if lsof -nP -iTCP:3001 -sTCP:LISTEN >/dev/null 2>&1; then
    printf 'B stopped: port 3001 is occupied by an unverified process; it was not terminated.\n'
    exec zsh -l
  fi
  rm -f "$ready" "$pidfile" "$hashfile" "$owned"
  read -r -s -p 'OpenLabs Lab Token (hidden): ' OPENLABS_TOKEN
  printf '\n'
  export OPENLABS_TOKEN
  read -r -s -p 'Temporary local gateway password, 16+ characters (hidden): ' LOCAL_VSCODE_GATEWAY_PASSWORD
  printf '\n'
  export LOCAL_VSCODE_GATEWAY_PASSWORD
  if [[ "$LOCAL_VSCODE_GATEWAY_PASSWORD" != "" && ${#LOCAL_VSCODE_GATEWAY_PASSWORD} -ge 16 ]]; then
    :
  else
    printf 'B stopped: local gateway password must contain at least 16 characters.\n'
    exec zsh -l
  fi
  node "$GATEWAY" &
  gateway_pid=$!
  printf '%s\n' "$gateway_pid" > "$pidfile"
  printf '%s\n' "$current_hash" > "$hashfile"
  printf '%s\n' "$gateway_pid" > "$owned"
  for _ in {1..60}; do
    if ! kill -0 "$gateway_pid" 2>/dev/null; then
      break
    fi
    if curl -sS --max-time 2 http://127.0.0.1:3001/ 2>/dev/null | grep -q '<title>Local VS Code access</title>'; then
      touch "$ready"
      printf 'B ready: gateway is listening on 127.0.0.1:3001.\n'
      wait "$gateway_pid"
      exit_code=$?
      rm -f "$ready" "$pidfile" "$hashfile" "$owned"
      unset OPENLABS_TOKEN LOCAL_VSCODE_GATEWAY_PASSWORD
      printf 'Gateway stopped with exit code %s. Log: %s\n' "$exit_code" "$HOME/.local/state/openlabs-local-vscode-gateway/gateway.jsonl"
      exec zsh -l
    fi
    sleep 1
  done
  printf 'B failed: gateway did not become ready. See its sanitized JSONL log.\n'
  if kill -0 "$gateway_pid" 2>/dev/null; then
    kill -TERM "$gateway_pid" 2>/dev/null || true
    wait "$gateway_pid" 2>/dev/null || true
  fi
  rm -f "$ready" "$pidfile" "$hashfile" "$owned"
  unset OPENLABS_TOKEN LOCAL_VSCODE_GATEWAY_PASSWORD
  exec zsh -l
fi

if [[ "${1:-}" == "--launch-whiteboard" ]]; then
  launch_terminal --whiteboard
  exit
fi

if [[ "${1:-}" == "--whiteboard" ]]; then
  printf '\033]0;A - Excalidraw Whiteboard\007'
  ready="$STATE_DIR/whiteboard.ready"
  pidfile="$STATE_DIR/whiteboard.pid"
  owned="$STATE_DIR/whiteboard.owned"
  app_bin="$APP_DIR/node_modules/.bin/vite"
  verify_running_whiteboard() {
    local pid="$1"
    local process_data
    process_data="$(ps eww -p "$pid" -o command= 2>/dev/null || true)"
    [[ "$process_data" == *"VSCODE_SESSION_PROVIDER=local-code-server"* &&
      "$process_data" == *"LOCAL_VSCODE_GATEWAY_ENABLED=true"* &&
      "$process_data" == *"127.0.0.1"* ]]
  }
  if lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1; then
    pid="$(lsof -nP -a -i4TCP@127.0.0.1:3000 -sTCP:LISTEN -t | head -n 1)"
    if verify_running_whiteboard "$pid" && curl -fsS --max-time 3 http://127.0.0.1:3000/ -o /dev/null && curl -fsS --max-time 3 http://127.0.0.1:3000/@vite/client -o /dev/null; then
      printf '%s\n' "$pid" > "$pidfile"
      touch "$ready"
      printf 'A reused: correctly configured Excalidraw is healthy at http://127.0.0.1:3000/.\n'
      exec zsh -l
    fi
    printf 'A stopped: port 3000 is occupied by an unverified process; it was not terminated.\n'
    exec zsh -l
  fi
  if [[ ! -x "$app_bin" ]]; then
    printf 'A failed: Vite is not installed at the existing project path. No dependency was installed.\n'
    exec zsh -l
  fi
  rm -f "$ready" "$pidfile" "$owned"
  cd "$APP_DIR/excalidraw-app" || exec zsh -l
  VITE_APP_PORT=3000 VSCODE_SESSION_PROVIDER=local-code-server LOCAL_CODE_SERVER_HOST=127.0.0.1 LOCAL_VSCODE_GATEWAY_ENABLED=true \
    "$app_bin" --host 127.0.0.1 --port 3000 --strictPort &
  app_pid=$!
  printf '%s\n' "$app_pid" > "$pidfile"
  printf '%s\n' "$app_pid" > "$owned"
  for _ in {1..60}; do
    if ! kill -0 "$app_pid" 2>/dev/null; then
      break
    fi
    if verify_running_whiteboard "$app_pid" && curl -fsS --max-time 2 http://127.0.0.1:3000/ -o /dev/null && curl -fsS --max-time 2 http://127.0.0.1:3000/@vite/client -o /dev/null; then
      touch "$ready"
      printf 'A ready: Excalidraw is serving on http://127.0.0.1:3000/.\n'
      wait "$app_pid"
      exit_code=$?
      rm -f "$ready" "$pidfile" "$owned"
      printf 'Whiteboard stopped with exit code %s.\n' "$exit_code"
      exec zsh -l
    fi
    sleep 1
  done
  printf 'A failed: Vite did not become healthy within 60 seconds.\n'
  if kill -0 "$app_pid" 2>/dev/null; then
    kill -TERM "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  rm -f "$ready" "$pidfile" "$owned"
  exec zsh -l
fi

if [[ "${1:-}" == "--control" ]]; then
  printf '\033]0;C - OpenLabs Control\007'
  resumed_this_run=0
  control_complete=0
  cleanup_interrupted_control() {
    if [[ "$resumed_this_run" != 1 || "$control_complete" == 1 || -z "${OPENLABS_TOKEN:-}" ]]; then
      return
    fi
    printf 'C interrupted: stopping the verified sandbox resumed by this run.\n'
    python3 -B "$CLIENT" cleanup
  }
  trap cleanup_interrupted_control EXIT
  trap 'cleanup_interrupted_control; resumed_this_run=0; unset OPENLABS_TOKEN; exit 130' INT TERM HUP
  printf 'C: OpenLabs control. Enter the Lab Token only at the hidden prompt.\n'
  read -r -s -p 'OpenLabs Lab Token (hidden): ' OPENLABS_TOKEN
  printf '\n'
  export OPENLABS_TOKEN
  snapshot="$(python3 -c 'import sys; from openlabs_runtime import OpenLabs; s=OpenLabs().status(); b=s.get("sandbox") or {}; u=s.get("usage") or {}; print("|".join(str(x) for x in (b.get("state","none"),b.get("createdAt","none"),u.get("usedSeconds","?"),u.get("limitSeconds","?"))))' 2>/dev/null)" || {
    printf 'C failed: read-only OpenLabs status request failed.\n'
    unset OPENLABS_TOKEN
    exec zsh -l
  }
  IFS='|' read -r sandbox_state sandbox_created used_seconds limit_seconds <<< "$snapshot"
  printf 'C status: state=%s createdAt=%s used=%s limit=%s seconds.\n' "$sandbox_state" "$sandbox_created" "$used_seconds" "$limit_seconds"
  if [[ "$sandbox_created" != "$EXPECTED_CREATED_AT" || ! "$used_seconds" =~ ^[0-9]+$ || ! "$limit_seconds" =~ ^[0-9]+$ ]]; then
    printf 'C stopped: sandbox identity or quota could not be verified.\n'
    unset OPENLABS_TOKEN
    exec zsh -l
  fi
  remaining=$((limit_seconds - used_seconds))
  if (( remaining < 300 )); then
    printf 'C stopped: less than 300 seconds of quota remain.\n'
    unset OPENLABS_TOKEN
    exec zsh -l
  fi
  if [[ "$sandbox_state" == "stopped" ]]; then
    read -r -p 'Type RESUME_EXISTING to resume this exact sandbox: ' confirmation
    if [[ "$confirmation" != "RESUME_EXISTING" ]]; then
      printf 'C stopped: no recovery request was sent.\n'
      unset OPENLABS_TOKEN
      exec zsh -l
    fi
    resumed_this_run=1
    : > "$STATE_DIR/resumed-this-run"
    if ! python3 -B "$CLIENT" resume; then
      printf 'C failed: official client could not resume the existing sandbox.\n'
      cleanup_interrupted_control
      : # recovery marker is cleared only after confirmed stopped
      resumed_this_run=0
      unset OPENLABS_TOKEN
      exec zsh -l
    fi
  elif [[ "$sandbox_state" != "started" ]]; then
    printf 'C stopped: unsupported state; rerun after it settles.\n'
    unset OPENLABS_TOKEN
    exec zsh -l
  fi

  if ! RESUMED_THIS_RUN="$resumed_this_run" python3 - "$EXPECTED_CREATED_AT" <<'PY'
import os, sys, time

from openlabs_runtime import OpenLabs

expected = sys.argv[1]
client = OpenLabs()
try:
    sandbox = client.get()
    if not sandbox or sandbox.state != "started" or sandbox.created_at != expected:
        raise RuntimeError("sandbox_identity_or_state_unverified")
    config_check = r'''set -eu
test -x "$HOME/.local/lib/code-server-4.146.0-linux-amd64/bin/code-server"
test -s "$HOME/.config/code-server/config.yaml"
grep -Eq '^[[:space:]]*auth:[[:space:]]*password([[:space:]]*(#.*)?)?$' "$HOME/.config/code-server/config.yaml"
grep -Eq '^[[:space:]]*(password|hashed-password):[[:space:]]*[^[:space:]#]' "$HOME/.config/code-server/config.yaml"
'''
    if sandbox.process.exec(config_check, timeout=15).exit_code != 0:
        raise RuntimeError("existing_binary_or_password_config_missing")
    start_command = r'''set -eu
binary="$HOME/.local/lib/code-server-4.146.0-linux-amd64/bin/code-server"
if python3 -c 'import urllib.request; r=urllib.request.urlopen("http://127.0.0.1:8080/login", timeout=2); body=r.read(1048576).decode("utf-8", "ignore").lower(); raise SystemExit(0 if r.status == 200 and "<title>code-server login</title>" in body else 1)' >/dev/null 2>&1; then
  exit 0
fi
if python3 -c 'import socket; s=socket.socket(); s.settimeout(1); result=s.connect_ex(("127.0.0.1", 8080)); s.close(); raise SystemExit(0 if result == 0 else 1)' >/dev/null 2>&1; then
  exit 1
fi
mkdir -p "$HOME/.local/state"
exec "$binary" --bind-addr 0.0.0.0:8080 --auth password "$HOME" >>"$HOME/.local/state/code-server-4.146.0.log" 2>&1
'''
    sandbox.process.exec(start_command, timeout=30, background=True)
    health_command = r'''python3 -c 'import time, urllib.request
deadline = time.monotonic() + 25
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen("http://127.0.0.1:8080/login", timeout=2) as r:
            body = r.read(1048576).decode("utf-8", "ignore").lower()
            if r.status == 200 and "<title>code-server login</title>" in body:
                raise SystemExit(0)
    except Exception:
        time.sleep(1)
raise SystemExit(1)'
'''
    health = sandbox.process.exec(health_command, timeout=35)
    if health.exit_code != 0:
        raise RuntimeError("cloud_code_server_8080_health_failed")
    print("C ready: existing code-server password login returned HTTP 200 on port 8080.")
except Exception:
    print("C failed: code-server could not be verified; existing files/config were not overwritten.")
    raise SystemExit(1)
PY
  then
    printf 'C failed: cloud editor stage did not pass.\n'
    cleanup_interrupted_control
    : # recovery marker is cleared only after confirmed stopped
    resumed_this_run=0
    unset OPENLABS_TOKEN
    exec zsh -l
  fi

  rm -f "$STATE_DIR/gateway.ready"
  launch_terminal --gateway
  gateway_ok=0
  for _ in {1..180}; do
    if [[ -f "$STATE_DIR/gateway.ready" ]] && curl -sS --max-time 2 http://127.0.0.1:3001/ 2>/dev/null | grep -q '<title>Local VS Code access</title>'; then
      gateway_ok=1
      break
    fi
    sleep 1
  done
  if (( gateway_ok == 0 )); then
    printf 'C failed: B gateway did not become healthy; A was not started.\n'
    if [[ "$resumed_this_run" == 1 ]]; then
      python3 -B "$CLIENT" cleanup
      : # recovery marker is cleared only after confirmed stopped
      resumed_this_run=0
    fi
    unset OPENLABS_TOKEN
    exec zsh -l
  fi

  rm -f "$STATE_DIR/whiteboard.ready"
  launch_terminal --whiteboard
  whiteboard_ok=0
  for _ in {1..60}; do
    if [[ -f "$STATE_DIR/whiteboard.ready" ]] && curl -fsS --max-time 2 http://127.0.0.1:3000/ -o /dev/null; then
      whiteboard_ok=1
      break
    fi
    sleep 1
  done
  if (( whiteboard_ok == 1 )); then
    printf 'All ready: C cloud 8080, B gateway 3001, A whiteboard 3000. Open http://127.0.0.1:3000/.\n'
  else
    printf 'C failed: A whiteboard did not become healthy. B remains visible for diagnosis.\n'
    if [[ "$resumed_this_run" == 1 ]]; then
      python3 -B "$CLIENT" cleanup
      : # recovery marker is cleared only after confirmed stopped
      resumed_this_run=0
    fi
  fi
  control_complete=1
  unset OPENLABS_TOKEN
  exec zsh -l
fi

# Default entry opens Terminal C; that terminal starts C, then B, then A.
launch_terminal --control
