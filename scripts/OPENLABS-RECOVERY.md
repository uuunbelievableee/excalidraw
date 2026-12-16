# Existing OpenLabs workspace recovery

Latest acceptance: [2026-12-16 local core milestone](../milestones/l1-local-e2e/README.md).
The notes below preserve the earlier recovery history; the milestone records
the later manual Python success and the still-unverified course checks.

2026-12-15: management scripts in `../../engineering/scripts` now resolve runtime
files from this directory instead of `/private/tmp`. The original four modified
provider/Vite files were preserved; no commit or remote update was made.

- `openlabs_sandbox.py`: public official client, retrieved from
  https://openlabs.live/openlabs_sandbox.py (version 0.1.1), reviewed locally.
- `openlabs_runtime.py`: fixed API origin, no redirects or DELETE; GET retries at
  most three times with 1/2-second backoff. POST operations are never retried.
  Resume verifies the existing creation timestamp before its only POST and
  reconciles an ambiguous response using bounded GET polling. Missing or changed
  workspace aborts; it never falls back to creating a replacement workspace.
- Cleanup clears the recovery marker only after observing the verified workspace
  stopped. Unknown state retains the marker for later status/stop handling.
- `openlabs-local-vscode-gateway.mjs`: restores the lost temporary cloud gateway
  using the existing local gateway's password, challenge, cookie and Origin
  checks. The official preview capability stays server-side; HTTP and WebSocket
  requests use HTTPS to that preview. The gateway remains loopback-only and
  code-server password authentication stays enabled. Preview expiry stops the
  gateway rather than silently requesting another capability.

Offline checks:

```sh
python3 -B scripts/openlabs_runtime_test.py
node scripts/openlabs-gateway-offline-test.cjs
yarn test:app api/vscode/openlabs-provider.test.ts api/vscode/session.test.ts --run
```

The 10 recovery tests and 29 existing application tests passed. Gateway tests
cover login, one-time challenge replay, cookie filtering, preview routing,
unauthenticated WebSocket rejection and wrong-Origin rejection. These are
failure-injection tests, not evidence of cloud editor/terminal readiness.

Run `bash ../engineering/scripts/start.sh` to open C; the user supplies the token
in a hidden prompt and explicitly confirms existing-workspace recovery. C opens
B after cloud readiness, then A after B is ready. B requires hidden token and
local gateway password input. Use the existing code-server password in the
embedded editor. Do not send credentials in chat. `status.sh --local-only` skips
cloud access. `stop.sh` only acts on verified owned listeners and offers explicit
confirmation for stopping the workspace marked as resumed by this manager.

Creation time is the legacy identity guard; the API client does not expose a
stronger immutable ID here. Identity mismatch or workspace deletion blocks
recovery. Full cloud editing, terminal WSS, file persistence and Ctrl+C remain
subject to live acceptance after hidden input; offline checks cannot prove them.

Live local verification: initial A startup exposed a legacy working-directory
error; fixed it to run Vite from `excalidraw-app`. The failed chain cleared its
recovery marker through confirmed cleanup. A was then started independently,
returned HTTP 200 and generated its ready marker. B returned HTTP 401 without
a gateway session, as expected. C was reopened for user-controlled recovery.
Browser automation was unavailable, so no live editor or WSS acceptance is
claimed on the basis of these local readiness checks.
