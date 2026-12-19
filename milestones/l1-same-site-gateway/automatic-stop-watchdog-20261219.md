# Automatic stop controller recovery milestone

- Baseline: `ba0de907` (`milestone/l1-same-site-gateway-offline-20261219`).
- Scope: detached OpenLabs experiment watchdog, controller usage guide, and
  offline fault-simulation tests.
- Credential: one hidden Lab Token prompt; the detached watchdog receives it
  over an anonymous pipe. It is absent from the watchdog argv, environment,
  runtime state files, browser, and logs. The optional local Vite server gets
  it only in its server-side process environment for the existing provider.
- Safety: fixed sandbox identity, no create operation, one STOP claim, GET-only
  confirmation, bounded budget with a five-minute minimum shutdown reserve.
- Offline verification: 10 controller tests passed on 2026-12-19, including
  Codex parent exit, browser disconnection, no operator response, timeout,
  manual stop, wrong identity, credential transport, and owned Vite cleanup.
  Controller `--help` and `git diff --check` passed. No OpenLabs calls or real
  sandbox lifecycle writes were made.
- Recovery: run
  `python3 scripts/test_openlabs_experiment_controller.py` and consult
  `scripts/OPENLABS_EXPERIMENT_CONTROLLER.md`. The watchdog is detached from
  Codex, but is not a LaunchAgent and does not survive logout/reboot guarantees.
- The countdown starts at watchdog launch, before sandbox resume, to reserve
  shutdown time conservatively.
