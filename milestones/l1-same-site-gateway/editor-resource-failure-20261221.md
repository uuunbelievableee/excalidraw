# Real editor resource loading failure

Correction after reading the final browser report: the second workbench.js request eventually returned HTTP 200 after 95,248 ms. The runner detected `.monaco-workbench` and an editor WebSocket returned 101 with bidirectional frames. The original live snapshot below preceded these events. See `editor-loaded-20261221/README.md` for the finalized partial success evidence. Python and remaining functionality were not verified.

The user observed code-server's “The editor failed to load” inside the whiteboard. Codex did not refresh the page, change code, weaken browser protections, or restart the sandbox during this diagnosis.

Actual browser evidence confirms successful application authorization before and after the local server restart. The component accepted the real session response and emitted `iframe_rendered`. Gateway login returned 303. Code-server login returned 302, followed by redirects and an editor HTML response of 200.

The first editor resource without a recorded response was `/[redacted]/static/out/vs/code/browser/workbench/workbench.js`. Two such requests were present without an HTTP status or MIME. The corresponding workbench CSS returned 200 with `text/css`. `nls.messages.js` returned 200 with `text/javascript`. Absence of a recorded response does not establish an HTTP rejection, cancellation, CSP violation, or transport timeout.

The managed runner persisted request metadata and component events, but omitted its in-memory Console/CSP events and CSP response headers. These were not recovered from the live browser. Therefore no particular CSP directive or JavaScript exception is asserted as the root cause. This is a remaining evidence limitation.

Read-only inspection of the gateway source shows that response CSP is forwarded after replacing `frame-ancestors` with the configured whiteboard origin. Other directives are retained. Resource paths retain their workbench path structure in the observed browser requests. A 20-second upstream timeout exists in the gateway source, but no captured event establishes that it caused these requests to fail.

The existing watchdog received one early stop request. Fixed-identity GET at `2026-12-21T08:07:15.052733Z` confirmed `stopped`, usedSeconds 416, remainingSeconds 10384. Its archive initially reported local gateway stop unconfirmed. A subsequent invocation of the existing ownership-checking cleanup helper confirmed that gateway stopped. Vite was already stopped. Runtime markers were preserved.

Protected local evidence is saved under `/private/tmp/ai-builder-openlabs-diagnostics/editor-resource-failure-1797840142895/`, including the redacted browser report, gateway diagnostics, summary, final GET archive, and local cleanup result. The watchdog archive is `/private/tmp/ai-builder-openlabs-diagnostics/experiment-result-20261221T080720431556Z.json`.

No full editor, editor WebSocket, Python, Ctrl+C, drag/resize, or file persistence acceptance was established in this run. No successful E2E milestone was created and no further experiment was started.
