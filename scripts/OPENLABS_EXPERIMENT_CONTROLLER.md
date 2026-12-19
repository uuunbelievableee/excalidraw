# OpenLabs experiment controller

Run only after the user authorizes a bounded experiment:

```sh
python3 scripts/openlabs_experiment_controller.py \
  --budget-seconds 900 --reserve-seconds 300 \
  --env-file /private/tmp/<private-local-config>
```

The controller accepts the Lab Token once with hidden `getpass` input. The
watchdog is a separate process and session; it receives the token over an
anonymous pipe, not in arguments, environment, files, browser storage, or
logs. The optional Vite child receives it only in its server-side process
environment so the existing OpenLabs Provider can issue/renew previews. The
client bundle receives only the same-site gateway URL.

Before starting the watchdog, the controller checks the exact pinned sandbox
identity and verifies that reported quota covers the requested budget. New
sandbox creation is not implemented. `start` first verifies the same identity
and sends at most one existing-sandbox resume request. `preview` signs only
port 8080 and prints expiry without printing the capability URL. `password`
verifies the existing code-server password metadata and copies it without
display. `stop` and `quit` request the watchdog to stop; only the watchdog
sends STOP. It claims a mode-0600 one-shot marker before that request, then
uses GET only until `stopped` is confirmed. It stops by `budget - reserve`
(600 seconds for a 900-second experiment), leaving the final five minutes for
confirmation. The countdown starts when the watchdog launches, before any
resume or browser interaction, so setup time consumes the budget conservatively.
The watchdog also stops the Vite child only after verifying the
recorded PID, process command, working directory, and process group.

Runtime state is a mode-0700 directory under `/private/tmp`; it contains only
the fixed sandbox identity, budget, process IDs, and sanitized state. A
confirmed stop removes it. If identity or stop confirmation is ambiguous, the
state is retained and a new run is refused until GET reconciliation. A failed
fresh identity check never sends STOP. The write is never replayed.

Offline simulation:

```sh
python3 -B scripts/test_openlabs_experiment_controller.py
```

The tests simulate Codex parent termination, browser disconnection, no user
response, timeout, manual stop, wrong identity, and credential transport.
They do not contact OpenLabs or exercise macOS logout/reboot or prolonged API
outage. If the API is unavailable through the hard deadline, the watchdog
fails closed and reports unconfirmed rather than stopping an unverified
resource. The watchdog is detached from the Codex command/session, but it is
not a LaunchAgent and is not expected to survive user logout, reboot, or OS
process cleanup.
