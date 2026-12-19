# OpenLabs experiment controller

Run only after the user authorizes a bounded experiment:

```sh
python3 scripts/openlabs_experiment_controller.py \
  --budget-seconds 900 --reserve-seconds 300 \
  --env-file /private/tmp/<private-local-config>
```

Before the hidden Lab Token prompt, macOS receives a notification and sound. After the board and gateway pass health checks, the controller opens the local board in Chrome and sends a second notification with the remaining sign-in and `hello.py` steps. This keeps the experiment in one Terminal; authentication and product interaction remain manual. The controller then runs the complete experiment without interactive `start`, `preview`, or stop commands. It checks the pinned identity and quota, starts the detached watchdog, resumes the existing sandbox once, obtains and validates one official preview, persists only its exact hostname, and starts the HTTPS gateway and Vite board. The watchdog owns the single bounded STOP and GET confirmation; its timer reserves the final five minutes for shutdown. The watchdog is a separate process and session; it receives the token over an anonymous pipe, not in arguments, environment, files, browser storage, or logs. The protected mode-0600 env file must not contain `OPENLABS_TOKEN`. The Vite server gets the Lab Token and gateway control secret only in its server-side process environment; the gateway gets its own login and control secrets, but never the Lab Token. The browser bundle gets only the same-site gateway URL. The Vite API writes only allowlisted failure stage/action events to a private `diagnostic.jsonl`; general process output is not persisted.

The env file must define `VSCODE_SESSION_ORIGIN`, `VSCODE_SESSION_ACCESS_KEY`, `VSCODE_GATEWAY_PUBLIC_URL`, `VSCODE_GATEWAY_CONTROL_URL`, `VSCODE_GATEWAY_CONTROL_TOKEN`, `VSCODE_GATEWAY_CONTROL_CA_FILE`, `GATEWAY_PUBLIC_HOST`, `GATEWAY_BOARD_ORIGIN`, `OPENLABS_PREVIEW_HOSTS`, `VSCODE_GATEWAY_ACCESS_PASSWORD`, `TLS_KEY_FILE`, `TLS_CERT_FILE`, `LOCAL_VSCODE_TLS_KEY_FILE`, `LOCAL_VSCODE_TLS_CERT_FILE`, and `LOCAL_VSCODE_HTTPS_ENABLED=true`. `VSCODE_GATEWAY_CONTROL_CA_FILE` points to the issuer CA for the local gateway certificate. It is used only for the loopback lease-registration request and is not added to Node's process-wide trust store. `VSCODE_SESSION_ACCESS_KEY` must be 64 lowercase hex characters. The board, gateway, and control URLs must match the configured HTTPS origins. The config file and TLS private keys must not be accessible to group or other users. `OPENLABS_PREVIEW_HOSTS` may be empty before the first real preview is issued; the controller will not start either local service until it obtains and validates the exact hostname from the pinned sandbox's official preview API response. It persists only that hostname, never the signed URL. The gateway also fails closed if started with an empty host allowlist.

The preflight rejects an empty or malformed configuration before asking for the token. It checks the exact pinned sandbox identity and quota before any lifecycle write. New sandbox creation is not implemented. The signed URL and query capability are never printed or persisted. If validation or service startup fails, the controller asks the watchdog to stop the pinned sandbox. The watchdog claims a mode-0600 one-shot marker before its single STOP request, then uses GET only until `stopped` is confirmed. Setup time consumes the 15-minute budget conservatively; normal STOP starts at budget minus the five-minute reserve. On exit, the watchdog verifies and stops only the recorded gateway and board processes. It writes a persistent, mode-0600 sanitized result with the final GET snapshot and cleanup result before removing transient runtime state.

Runtime state is a mode-0700 directory under `/private/tmp`; it contains only the fixed sandbox identity, budget, process IDs, and sanitized state. After confirmed stop, nonempty phase-only diagnostics are copied to a mode-0600 file under `/private/tmp/ai-builder-openlabs-diagnostics/`; the transient runtime directory is then removed. If identity or stop confirmation is ambiguous, the state is retained and a new run is refused until GET reconciliation. A failed fresh identity check never sends STOP. The write is never replayed.

Offline simulation:

```sh
python3 -B scripts/test_openlabs_experiment_controller.py
```

The tests simulate Codex parent termination, browser disconnection, no user response, timeout, manual stop, wrong identity, credential transport, HTTPS origin/certificate preflight, and server-only credential separation. They do not contact OpenLabs or exercise macOS logout/reboot or prolonged API outage. If the API is unavailable through the hard deadline, the watchdog fails closed and reports unconfirmed rather than stopping an unverified resource. The watchdog is detached from the Codex command/session, but it is not a LaunchAgent and is not expected to survive user logout, reboot, or OS process cleanup.
