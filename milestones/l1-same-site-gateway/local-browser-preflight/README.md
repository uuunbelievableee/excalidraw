# Local browser prerequisites

The response parsing fix remains committed at `e239158f`. Its two component files have no subsequent changes.

The previous managed runner opened a fresh Chrome context and waited for `vscode-embed` after sandbox startup. It never clicked the Vs toolbar button. Fresh contexts do not inherit another Chrome window's canvas. The historical report contains no component events, but did not capture DOM at timeout, so the exact state of that window cannot be reconstructed.

The existing runner now clicks the existing toolbar button when no VS Code element exists, verifies exactly one component, and waits for the scene to save. This happens during local authorization preparation before any cloud operation. Existing elements are preserved. The controller provides a local-only option that uses no Lab Token, starts no watchdog, and keeps lifecycle disabled. Local app authorization is submitted using the existing form and key sent over an anonymous stdin pipe. Normal experiments retain manual application authorization.

Actual visible Chrome evidence in this run confirms the following.

- Before clicking, the toolbar was visible and component count was zero.
- After the runner clicked Vs, component count became one and its scene data was saved.
- The session request returned 503 while the Provider was intentionally disabled. No iframe was expected.
- The same browser context retained accepted authorization after local Vite restarted.
- The saved element was rendered again after restart.
- The runner exited successfully and the controller stopped its local Vite server. No runtime directory remains.

Evidence is in `result.json`, `element.html`, and `element.png`. The complete redacted Network report remains at the local path recorded in `result.json`. These are prerequisite results, not cloud editor acceptance.

Reproduce from the repository root using the existing trusted local certificate and configuration.

```sh
python3 -B scripts/openlabs_experiment_controller.py \
  --env-file /private/tmp/ai-builder-l1-local-b-2083f226/local.env \
  --local-preflight
```

This command needs no Lab Token. It opens a fresh visible Chrome instance and closes its services on completion. TLS and application access checks remain enabled.
