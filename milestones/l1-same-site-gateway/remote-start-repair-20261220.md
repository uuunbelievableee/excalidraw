# Remote code-server start repair — 2026-12-20

## Repair

`ready.json` previously carried only a boolean while `events.jsonl` accumulated
events across runs without a run identifier. A historical `failed` event could
therefore be compared with a later `ready=true` receipt. The older startup
implementation also sent both code-server output streams to `DEVNULL`, leaving
no exit code or safe failure category to inspect.

The initializer now writes an `attemptId` into each readiness receipt and event,
captures startup output in a private temporary file, and records only the exit
code and an allowlisted diagnostic category. It removes the temporary output
when the start attempt ends. Readiness requires a verified code-server process,
the 8080 listener, and successful authenticated HTTP checks of the login page
and editor page. The `--start-existing` path verifies and starts the current
installation and password configuration without installing software or
changing authentication.

## Offline verification

- 37 focused tests passed, including existing-install reuse, unchanged password
  configuration, process/port/HTTP readiness, and sanitized startup-exit
  diagnostics.
- Python compilation and `git diff --check` passed.
- No whiteboard, gateway, or frontend code was changed.

## Real remote verification

The fixed sandbox was resumed once, the updated initializer and hash manifest
were transferred and verified, and the existing code-server installation was
started. The existing password configuration remained unchanged.

| Check | Result |
|---|---|
| Process identity | Verified |
| Port 8080 | Listening |
| Internal login page | HTTP 200 |
| Internal authenticated editor page | HTTP 200 |
| Official preview request | HTTP 302; final redirect target/page not verified |
| Whiteboard/gateway started | No |
| Final fixed-identity GET | `stopped`, `usedSeconds=544`, remaining `10256` |

The official preview response is not counted as a completed editor-page check.
No response body, redirect target, preview URL, or credential was retained.

Sanitized source records remain in private local storage:

- `/private/tmp/ai-builder-openlabs-diagnostics/remote-start-verify-20261220T070304516598Z.json`
- `/private/tmp/ai-builder-openlabs-diagnostics/experiment-result-20261220T070304491719Z.json`

## Next continuous verification

In one bounded run, keep the sandbox running while safely following only
same-origin official-preview redirects and checking the final login/editor page.
If that passes, start the existing local board and gateway, then check editor
load and WebSocket communication. If those pass, proceed to the user-assisted
`hello.py`, terminal interaction, and persistence checks. Any failed stage
records its first sanitized reason and triggers the same one-shot stop/GET
confirmation. The budget must reserve its final five minutes for shutdown.
