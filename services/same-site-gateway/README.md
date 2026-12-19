# Same-site OpenLabs gateway

This is a single-sandbox HTTPS reverse proxy. It is a small always-on Node service, not a Vercel Function. It accepts only lease updates from the session API over an authenticated HTTPS control request; browser clients never receive the OpenLabs preview URL or control token.

## Run locally

Node 20+ is recommended. Create a local TLS certificate whose SAN covers the public editor hostname, then configure these environment variables in a protected environment file (mode `0600`):

| Variable | Value |
| --- | --- |
| `GATEWAY_BIND_HOST` | `127.0.0.1` for local tests; `0.0.0.0` behind an appropriately restricted host firewall |
| `GATEWAY_PORT` | `8443` locally; `443` for direct public HTTPS |
| `GATEWAY_PUBLIC_HOST` | Exact `editor.example.com` authority (host only, no scheme) |
| `GATEWAY_BOARD_ORIGIN` | Exact HTTPS board origin, such as `https://board.example.com` |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | Paths to the editor host certificate and private key |
| `OPENLABS_PREVIEW_HOSTS` | Comma-separated exact HTTPS preview hostnames approved for this account |
| `OPENLABS_EXPECTED_SANDBOX_CREATED_AT` | Fixed sandbox identity already enforced by the OpenLabs provider |
| `VSCODE_GATEWAY_CONTROL_TOKEN` | Random 256-bit-or-stronger service-to-service secret; keep identical in Vercel Preview and gateway environment |
| `VSCODE_GATEWAY_ACCESS_PASSWORD` | Separate high-entropy password for the gateway login prompt; not the code-server password |

Start with `node services/same-site-gateway/server.mjs`. The service fails closed when required settings or TLS files are missing. `/healthz` checks process health only; it does not expose lease details. The first successful `open` or `refresh` control call installs the active lease.

The board and gateway must use HTTPS subdomains of the same registrable domain (`board.example.com` and `editor.example.com`). Keep the Vercel session API behind its existing access gate. For the Preview provider configure `VSCODE_SESSION_PROVIDER=openlabs-gateway`, keep `OPENLABS_CODE_SERVER_AUTH_MODE=password`, and provide the existing fixed-identity OpenLabs variables plus `VSCODE_GATEWAY_PUBLIC_URL`, `VSCODE_GATEWAY_CONTROL_URL`, and `VSCODE_GATEWAY_CONTROL_TOKEN` as Preview-only secrets. `VSCODE_GATEWAY_ACCESS_PASSWORD` belongs only on the gateway host. Do not set these in Production or Mock.

## Lifecycle and state

- Only an explicit session `open` invokes the existing OpenLabs provider's fixed-identity check, bounded start/poll, code-server password-mode startup, and preview issuance. New sandbox creation remains disabled by the existing provider gate.
- `refresh` uses the provider's existing status and preview calls; it does not start a stopped sandbox. The gateway receives the replacement lease over HTTPS and swaps it atomically.
- The gateway holds one upstream URL and expiry in memory only. It validates HTTPS, exact configured preview host, expected `createdAt`, port 8080, and a future expiry. Missing, malformed, expired, or unapproved leases are rejected. An expired lease yields 503 and is never extended locally.
- Process restart clears leases, gateway login sessions, and origin challenges. Requests then fail closed (401 until gateway login; no lease is available until a protected open/refresh delivers a fresh one). Nothing sensitive is restored from disk.
- Gateway login sessions last 30 minutes, use a random host-only `Secure; HttpOnly; SameSite=Strict` cookie, and are memory-only. The code-server password login and its `HttpOnly; SameSite=Lax` session remain enabled; the proxy adds `Secure`, removes upstream cookie Domain attributes, and maps any upstream cookie path to the stable gateway root.
- After the existing pinned OpenLabs stop procedure has returned a GET-confirmed `stopped`, revoke the in-memory route with an authenticated `POST /_control/revoke`. Revocation does not issue a sandbox stop. Never expose the control token to browser code. If the service is unavailable, its restart clears the lease; otherwise the signed preview lease expires on its own.
- Rotation of the control token requires coordinated updates to the Vercel Preview secret and gateway secret followed by a gateway restart. Rotation of gateway access password requires a restart to invalidate existing in-memory sessions. Code-server password rotation remains governed by the existing initialization procedure.

## Offline deployment-form regression

Run from the repository root:

```sh
node services/same-site-gateway/offline-e2e.cjs
```

The test starts the actual service, HTTPS mock board/upstream, and an isolated Chrome process. It tests gateway and code-server login in an iframe, secure Lax cookie behavior, HTTP/WS origin denial, a 101 WebSocket echo, authenticated lease updates and rotation. It uses a temporary certificate whose exact SPKI pin is allowed only for the test browser. No global certificate checks or OS trust store are changed. No real OpenLabs, workspace files, credentials, deployments, or cloud lifecycle are involved.

## Minimum single-instance deployment shape

- One small Linux VM: start with 1 vCPU, 1 GiB RAM, and 10 GiB disk; monitor actual memory under the expected concurrent editor load before resizing. The gateway is mostly network I/O; OpenLabs runs the editor and workspace.
- One Node 20+ systemd service, non-root, restart-on-failure, with TLS key read access limited to the service account. Bind HTTPS on 443 with a narrowly scoped `CAP_NET_BIND_SERVICE` or use a TLS front end that preserves the public `Host`, Origin, and WebSocket Upgrade headers.
- DNS A/AAAA for `editor.<same-domain>`; attach a Vercel custom domain for the board under the same registrable domain. Obtain and automatically renew the gateway TLS certificate (Let's Encrypt is sufficient); test renewal and service reload before production use.
- No database or shared state is needed for this one fixed sandbox and one gateway process. This is the lowest-complexity shape, but it has a single point of failure and interruption loses the active lease and gateway sessions. Multi-instance failover would require shared lease/session state and is outside this implementation.
- Ongoing costs are one VM, domain registration if one is not already owned, and egress. TLS automation can use a no-cost ACME issuer. No provider was chosen and no price was quoted or purchased. Maintenance includes OS/Node security updates, TLS renewal, secret rotation, health monitoring, WebSocket reconnect checks, and checking the pinned stop/GET-confirmation procedure.

## Scope boundary

The course path remains scheme C: Vercel returns the signed OpenLabs preview directly to the iframe. This B service instead keeps the signed capability server-side and reverse-proxies editor HTTP and WebSocket traffic through a same-site origin. B adds a public gateway, custom-domain routing, a second password prompt, and ongoing VM operations. The offline test establishes browser/proxy behavior only; it does not verify real OpenLabs network policy, a public DNS/TLS deployment, cloud availability, or course acceptance.
