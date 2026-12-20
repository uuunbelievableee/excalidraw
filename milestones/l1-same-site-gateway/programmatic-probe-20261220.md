# Programmatic session and editor probe — 2026-12-20

## Scope

This was a bounded, programmatic probe of the fixed existing OpenLabs sandbox.
It used the configured application access key and gateway password through the
normal HTTPS authorization forms. No browser DevTools, screenshot, signed
preview URL, cookie value, token, password, or raw response body was retained.

## Result

The single correlated request (`0a798b7c2b9043e79a25be074dfde69a`) produced:

| Stage | Actual result |
|---|---|
| Gateway lease registration | HTTP 204, accepted |
| Session API final response | HTTP 200, `same-site-gateway` |
| Gateway editor page request | HTTP 502, `upstream_response` |
| Final fixed-identity GET | `stopped`; identity matched |

The gateway received an HTTP 502 response from its upstream HTTPS request. This
places the first failure after session creation, at the editor-page upstream
response. The safe diagnostic did not retain the upstream response body or
headers, so the underlying reason for that 502 remains unknown. No Python
terminal test was performed.

## Evidence

The controller archive and correlated diagnostic log remain under the private
`/private/tmp/ai-builder-openlabs-diagnostics/` directory:

- `experiment-result-20261220T023546573513Z.json`
- `gateway-diagnostics-20261220T023546571876Z.jsonl`

Only the allowlisted summary above is committed; the raw files are not copied
into the repository.

## Offline verification

- Programmatic probe tests: 3 passed.
- OpenLabs controller tests: 24 passed.
- Session and gateway-provider tests: 29 passed.
- Same-site gateway offline E2E: passed, including a correlated proxied editor
  page response.
- TypeScript typecheck and `git diff --check`: passed.
