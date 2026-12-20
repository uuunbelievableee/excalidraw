# OpenLabs editor 502 A/B preparation — 2026-12-20

## Experiment shape

The controller keeps the single official preview URL only in memory. Test A
requests that URL directly with normal TLS verification. Test B runs one
normally authorized session API `refresh`; the local provider reuses the
controller-seeded preview while it remains valid, registers the gateway lease,
and then performs the gateway password challenge and editor-page request.
Both checks use the root editor page. Neither URL, credential, cookie, nor raw
response is printed or persisted.

For each route the probe keeps only HTTP status, normalized content type, and a
boolean indicating whether the HTML looks like the code-server page. A/B
decisions are `both_paths_failed`, `direct_ready_gateway_failed`,
`direct_failed_gateway_ready`, or `both_paths_ready`. Session API, gateway
authorization, TLS, and transport failures remain separate stages. A request ID
correlates the B session request, lease registration, final API response, and
gateway upstream response.

## Offline results

- A/B flow tests: 5 passed, including both-502 and direct-200/gateway-502
  decisions.
- Controller tests: 24 passed, including persistence of the A/B failure stage
  before the automatic stop request.
- Gateway simulated HTTPS E2E: passed, including direct and proxied requests
  to the same fixture preview and correlated proxy status.
- Python/Node syntax and `git diff --check`: passed.

No real sandbox was started for this preparation. The prior real evidence and
checkpoint remain at `checkpoint-l1-session-gateway-probe-20261220` (`95f62307`).
