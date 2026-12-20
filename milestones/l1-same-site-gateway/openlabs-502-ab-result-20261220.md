# OpenLabs editor 502 A/B result — 2026-12-20

## Actual result

One controller-validated official preview was held in memory and used for both
paths. The same request ID links the gateway path's session API, lease,
response, and editor-page records.

| Check | HTTP result | Readiness |
|---|---:|---|
| A — direct official preview | 502 | not ready |
| Session API for B | 200, `same-site-gateway` | ready response |
| B — editor page through gateway | 502 from upstream response | not ready |

The comparison decision is `both_paths_failed`. The direct request received an
HTTP response with certificate verification enabled; the gateway log says it
also received an upstream HTTP 502 response, rather than reporting a local
gateway transport or TLS error. This points to the shared remote editor/preview
path. It does not distinguish a code-server readiness failure from an OpenLabs
preview-service failure.

The safe archive does not contain the upstream response body, headers, signed
URL, or credentials. Content type was not retained. No further cause can be
claimed from this run.

## Shutdown

The fixed-identity GET confirmed `stopped` (`identityMatchesPinned: true`). The
reported usage was 460 seconds with 10,340 seconds remaining. Local board and
gateway process groups were stopped. No browser or Python terminal test was
performed.

## Evidence files

- `experiment-result-20261220T060817356417Z.json`
- `gateway-diagnostics-20261220T060817353244Z.jsonl`

Both files remain in the private diagnostics directory under
`/private/tmp/ai-builder-openlabs-diagnostics/`. Only this sanitized summary is
stored in the repository.
