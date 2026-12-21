# Scheme B local real functional acceptance

The user explicitly confirmed successful real product acceptance on 2026-12-21. The fixed sandbox identity was `2026-12-14T18:35:59.828644+00:00`. The whiteboard and HTTPS gateway ran locally with the real OpenLabs upstream and existing password authentication.

## Results and evidence sources

| Item | Result | Evidence source |
| --- | --- | --- |
| Application authorization survives local restart | Passed | Runner read-only authorization checks in one browser context |
| Real session response parsed and iframe rendered | Passed | Component events and actual browser requests |
| Full code-server workbench inside the whiteboard | Passed | Runner DOM detection and user observation |
| Editor WebSocket 101 and bidirectional traffic | Passed | Browser Network/CDP capture in `browser-result.json` |
| hello.py executed successfully | Passed manually | Explicit user confirmation and terminal screenshots |
| Ctrl+C interrupts the running program | Passed manually | Explicit user confirmation |
| Editor remains interactive after dragging and resizing | Passed manually | Explicit user confirmation, with screenshots of the canvas |
| Refresh restores the editor and retains file contents | Passed manually | Explicit user confirmation after refresh |
| Safe stop | Passed | Fixed-identity GET and owned local service cleanup |

The runner timed out while matching a hard-coded terminal output string. It recorded `TimeoutError` at `observe_python_output`, preserved the live editor, and handed control to the user. Its automatic Python, Ctrl+C and persistence flags are not presented as passes. `manualResults` was recorded only after the user's explicit confirmation in this conversation. These manual confirmations are the basis for the functional acceptance result; screenshots alone do not independently establish every interaction.

## Saved artifacts

- `browser-result.json` retains component events, automation exception, manual results, editor WebSocket records, and workbench request timings.
- `manual-1.png` shows the real workbench and terminal.
- `manual-2.png` includes the workspace terminal with `python3 hello.py` and program output.
- `manual-3.png` captures the canvas after the user's interactions and zoom changes.
- `stop-result.json` retains the final lifecycle and service cleanup evidence.
- The complete redacted browser report remains at the protected local path recorded in `browser-result.json`.

No Lab Token, passwords, Cookie values, TLS private keys, local environment files, or signed preview links are included. The local configuration file remains private at `/private/tmp/ai-builder-l1-local-b-2083f226/local.env`; it and the trusted local TLS files are required for restoring this local environment and are intentionally not committed.

## Final shutdown

The run used a 1,800-second budget with a 300-second shutdown reserve. Completion was reported before the original stop deadline. An unspecified extension was never applied. After the user confirmed acceptance, the existing runner requested early shutdown through the single existing watchdog.

Final GET at `2026-12-21T08:53:39.303250Z` confirmed `stopped`, usedSeconds 1835, limitSeconds 10800, remainingSeconds 8965. The watchdog recorded `stop_confirmed`. Both Vite and gateway cleanup succeeded, and the controller removed its temporary runtime state. No subsequent sandbox start was requested.

## Scope and remaining limits

This milestone covers local real functionality. It does not establish online deployment acceptance, reliable 30-second startup, or smooth resource loading on every refresh. This run includes workbench JavaScript response times of about 73 and 99 seconds, and a transient user-visible loading error. The editor eventually recovered sufficiently for the user to complete the manual acceptance.

The exact terminal-output automation remains limited and may require manual acceptance. Console/CSP event persistence is incomplete in the current managed report. No business code was changed to close this milestone, and no additional local experiment is required for this accepted scope.

See `DEPLOYMENT-NEXT.md` for deployment prerequisites. Deployment has not started.
