# Real editor loading checkpoint

The final browser report supersedes the earlier live snapshot. It records `editorLoaded: true` after the runner found `.monaco-workbench`. The second workbench JavaScript request eventually returned HTTP 200 with `text/javascript` after 95,248 ms. One editor WebSocket returned 101 with 122 frames sent and 195 received. Other socket attempts include an error, so this is evidence of an established editor connection, not evidence that every connection succeeded.

Application authorization survived local service restarts. Gateway login completed, and the iframe rendered successfully. The earlier user-visible loading error was followed by eventual workbench detection. Console and CSP evidence remains unavailable in this report; no CSP root cause is claimed.

The runner reached `python_terminal` but did not establish Python output, Ctrl+C, drag/resize, or refresh persistence. The run ended with an overall acceptance failure. No complete E2E milestone is asserted.

Fixed-identity GET confirmed stopped at `2026-12-21T08:07:15.052733Z`, usedSeconds 416, remainingSeconds 10384. The original watchdog archive marked gateway stop unconfirmed; the separate ownership-checked cleanup receipt confirms it subsequently stopped. Both receipts are retained without rewriting the original result.

`browser-result.json` contains the final component, workbench resource and editor socket evidence. The complete local report path is recorded there. `stop-result.json` and `local-cleanup.json` retain shutdown evidence. No credentials, Cookie values, or signed preview links are included.

The previous runner's Chrome context was closed on completion. Its cookies cannot be reused by a fresh context without changing the established credential handling. The existing preflight performs application authorization once and preserves that same context through the upcoming run.
