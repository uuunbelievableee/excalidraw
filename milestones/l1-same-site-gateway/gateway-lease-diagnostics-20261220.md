# Gateway lease diagnostics

Scope: local code and synthetic offline fixtures only. No OpenLabs status or
lifecycle request was made during this work.

## Call chain

`VscodeEmbed` sends `open` or `refresh` to the same-origin session API. The
session service calls the OpenLabs Provider, which validates the preview
response, including HTTPS URL, port 8080, and future expiry. The gateway
Provider posts `{ action, sandboxCreatedAt, previewUrl, expiresAt, port }` to
`/_control/lease`. The gateway verifies the control bearer, rejects requests
with an `Origin`, parses the lease, checks the pinned creation identity, port,
action, public HTTPS URL, exact hostname allowlist, and expiry (future and at
most 24 hours), then stores the lease in memory.

Previously the client collapsed every non-2xx response and every TLS/network
exception to `gateway_lease`. The gateway returned generic 400/403 bodies and
did not log which allowlist or schema check failed. Thus the previous live run
can be located at the registration step, but its exact rejection reason cannot
be reconstructed from its old stage/action-only log.

## Correlated diagnostics

The browser generates a random 128-bit request ID and a fixed trigger label:
`component_mount`, `user_open`, `user_refresh`, or `lease_timer`. The session
API validates the ID format and passes the context to the provider. The same ID
is sent as `X-Gateway-Request-Id`. Client and gateway records share the private
JSONL file. Client records distinguish HTTP rejection (with numeric status)
from allowlisted transport categories such as TLS verification failure, refused
connection, DNS failure, timeout, reset, and generic network failure. Gateway
records use fixed reason codes for authorization, malformed body, preview URL,
host allowlist, expiry, pinned identity, port, action, or acceptance. The logs
never contain URL, host, path, query, request/response body, headers, secrets,
exception messages, cookies, or credentials. Public HTTP responses remain
generic.

## Repeated requests

The component performs one `refresh` on mount; a successful lease schedules a
single refresh timer. A failed request does not schedule a timer. A user-open
request is only initiated by the visible start button. Diagnostic trigger
labels make future remount refreshes distinguishable from user actions and the
lease timer. Concurrent identical mount requests are coalesced in memory, and a
failed mount refresh is suppressed for 10 seconds; an explicit user retry is
not suppressed.

## Stop-marker diagnosis

The prior controller sent SIGTERM to a verified process group, then used
`kill(pid, 0)` to decide whether the service had exited. A terminated process
that remained a zombie pending reaping by its original parent still passes
`kill(pid, 0)`, producing a false `local_services_stop_unconfirmed` even when
the listener was gone. The revised check examines all members of the verified
process group and accepts only an absent group or members whose states are all
zombie/terminated. It leaves a live member unconfirmed. Failure diagnostics
are archived before returning an unconfirmed cleanup status.

The offline lease fixture uses only synthetic values with the observed public
Daytona proxy hostname shape, preview port metadata `8080`, a synthetic opaque
query, a bounded future expiry, and the fixed sandbox identity. It tests
success and each important rejection independently; no real capability URL is
used or recorded.

## Offline verification

- Focused Vitest: 28 tests passed across `gateway-provider`, `session`, and
  `VscodeEmbed` (including HTTP rejection/status, transport classification,
  timeout classification, context propagation, and concurrent-request
  coalescing).
- Controller suite: 22 tests passed, including zombie process-group handling
  and preserving a live process as unconfirmed.
- Gateway offline end-to-end: passed lease registration and rejection cases,
  request-ID correlation, synthetic preview-shape validation, iframe login,
  WebSocket, and lease renewal checks.
- TypeScript typecheck, Node syntax checks, Prettier checks, and `git diff
  --check`: passed.

No sandbox lifecycle API was called and no deployment was changed.
