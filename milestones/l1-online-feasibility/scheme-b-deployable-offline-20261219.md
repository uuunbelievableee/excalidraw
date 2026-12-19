# Scheme B deployable offline milestone

- Date: 2026-12-19
- Branch: `experiment/l1-same-site-gateway`
- Base: `f62123df` (signed-preview experiment branch retained)

## Delivered

- Added a standalone HTTPS Node gateway at `services/same-site-gateway/server.mjs`. It reverse-proxies HTTP and WebSocket requests to one in-memory OpenLabs preview lease, validates an exact configured upstream host and pinned `createdAt`, bounds lease validity, rejects unsafe paths, rewrites redirect/CSP/cookie path and security attributes, and exposes token-protected lease update and revoke controls.
- Kept gateway access-password login separate from the existing code-server password login. Both use host-only, secure, HttpOnly cookies. The code-server Lax cookie remains Lax and receives Secure at the HTTPS gateway.
- Added the `openlabs-gateway` server-side provider mode. It wraps the existing OpenLabs provider, keeps its fixed sandbox identity and explicit lifecycle gate, requires password authentication and disallows new sandbox creation, and transfers preview leases only through same-origin server-to-server HTTPS control. The browser receives only the stable gateway URL.
- Documented the runtime configuration, lease/session/restart behavior, manual GET-confirmed stop plus lease revoke, minimum resource footprint, maintenance duties, and difference from the course's direct signed-preview scheme C.
- Preserved the original offline browser prototype and signed-preview course path.

## Verification

- `node services/same-site-gateway/offline-e2e.cjs`: passed against the actual standalone service, local HTTPS board and mock upstream, and isolated Chrome. Verified gateway and code-server iframe login; Secure/HttpOnly/SameSite=Lax Cookie; WebSocket echo; wrong HTTP and WebSocket Origin rejection; invalid control key rejection; traversal rejection; stable iframe and cookie across lease rotation; and explicit lease revocation returning 503. The fixture contains no workspace data and makes no real OpenLabs call.
- `node scripts/deployment-feasibility/same-site-gateway-prototype.cjs`: passed, including the production `VscodeEmbed` component flow and simulated Open/Refresh.
- `yarn vitest run api/vscode/gateway-provider.test.ts api/vscode/session.test.ts api/vscode/openlabs-provider.test.ts`: 47 tests passed.
- `yarn test:typecheck`, both `node --check` commands, and `git diff --check`: passed.

## Deployment shape and limits

Smallest single-instance shape: one Linux VM starting at 1 vCPU / 1 GiB RAM / 10 GiB disk; Node 20+; direct HTTPS on 443 with an automatically renewed ACME certificate; DNS for `editor.<domain>` and a Vercel custom board domain under the same registrable domain. It has no database, but it is a single point of failure. Costs are one VM, egress, and a domain if none is already owned; no provider or price was selected and no purchase or deployment occurred.

An OpenLabs stop still uses the existing pinned stop helper and GET confirmation. After confirmation, an operator with the protected control secret may call `POST /_control/revoke`; that route only clears the gateway lease and does not stop a sandbox. Service restart clears all in-memory leases and gateway login sessions, so recovery requires a new protected Open/Refresh and re-login. Actual OpenLabs proxy behavior, public TLS/DNS, hosting cost, Python terminal acceptance, and course approval remain unverified until a separately authorized deployment/experiment.

Scheme C remains preserved as the course-native path. Scheme B is now the primary long-term workspace development direction based on offline browser evidence; this milestone is not a production-readiness claim.
