# Gateway lease failure diagnosis

Date: 2026-12-20

Scope: offline diagnosis and repair only. No sandbox lifecycle request was made.

## Finding

The archived 2026-12-19 run recorded repeated `gateway_lease` failures for both
`open` and `refresh`. This stage is emitted only after the OpenLabs provider has
returned a preview lease and the server-side lease registration has failed.
The flow is `createOpenLabsSessionProvider` →
`createGatewaySessionProvider.issue()` → HTTPS `POST /_control/lease`.

The control request targets the local HTTPS gateway. Before this repair, the
experiment controller placed the local TLS **leaf certificate** in
`NODE_EXTRA_CA_CERTS` and used Node's global `fetch` for registration. The leaf
certificate is `CA:FALSE`; it is not a trust anchor. The local curl health check
trusted that certificate directly, so health preflight could pass while Node
rejected the lease request with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. The public
API correctly reduced that internal error to `503 session_unavailable`, and the
diagnostic intentionally omitted certificate and request details.

The archived event contains only stage/action. It does not preserve the actual
HTTP status, response body, signed preview URL, or TLS error. Therefore the
precise status returned by the real registration request cannot be recovered.
The TLS mismatch is reproduced offline using the same leaf-as-CA trust setup;
the fixed path then succeeds with the issuer CA.

## Gateway boundary review

The registration endpoint remains server-to-server and requires a constant-time
Bearer control-token match with no `Origin` header. It accepts only the pinned
sandbox creation identity, port `8080`, and `open`/`refresh` actions. The
preview URL must be HTTPS, credential-free, non-private, and on the exact
`OPENLABS_PREVIEW_HOSTS` allowlist. Expiry must be in the future and no more
than 24 hours away. Invalid identity, host, action, port, or expiry returns
`400`; a missing/invalid control token or an `Origin` returns `403`.

The actual signed preview URL was intentionally not persisted, so its exact
path/query cannot be compared with the synthetic fixture. The Provider already
validates the official preview response before handing the lease to the gateway.
The offline end-to-end test now explicitly covers an unapproved host and an
expired lease in addition to valid registration and invalid control-token
rejection. The synthetic data demonstrates the gateway boundary; it does not
replace a future real-provider check.

## Repair

The local provider now requires `VSCODE_GATEWAY_CONTROL_CA_FILE` for loopback
control URLs. It adds that issuer CA to the normal public roots on a dedicated
HTTPS agent used only for the lease-registration request. TLS verification
remains enabled, proxy environment settings are bypassed only for this loopback
request, and the CA is rejected for public control hosts. The experiment
controller no longer installs a leaf certificate as a process-wide Node trust
anchor. The configured issuer CA is used for local HTTPS health checks and is
passed to the server-side session provider.

## Offline verification

- Focused gateway-provider tests: 6 passed, including the reproduced TLS failure
  and request-scoped CA success.
- Controller tests: 21 passed.
- Gateway deployment-shaped offline E2E: passed, including host allowlist,
  expiry, control-token, Origin, HTTP, WebSocket, and lease-renewal checks.
- TypeScript typecheck: passed.
- No real OpenLabs response status was available in the archived diagnostics;
  real revalidation remains necessary before claiming the live path is fixed.
