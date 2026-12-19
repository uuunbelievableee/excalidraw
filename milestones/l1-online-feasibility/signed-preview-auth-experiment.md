# Signed OpenLabs preview authentication experiment

## Scope and decision

This is an opt-in experiment on `experiment/l1-signed-preview-auth`, based on `7380af76` (`milestone/l1-mock-preview-rendered-20261217`). The local functional milestones remain unchanged. The default OpenLabs mode remains code-server password authentication. No Preview deployment or sandbox operation is authorized by this document.

The course brief (AI-Builder-L1-Project-Brief.pdf, sections 3, 6, 7 and 9) describes the Vercel function returning an OpenLabs signed preview URL directly to the whiteboard iframe. Its code-server example starts `--auth none`; section 9 calls out that anyone holding the one-hour preview URL can access the machine. This URL is therefore a bearer capability, not an anonymous public endpoint, and not equivalent to a per-user password. The present project adds code-server password authentication, which produces a cross-site `SameSite=Lax` login cookie and loops in the OpenLabs iframe.

The signed-preview mode is a separate, explicit configuration path. It only starts code-server with `--auth none` when all of these are true:

- `OPENLABS_CODE_SERVER_AUTH_MODE=signed-preview`
- `OPENLABS_CODE_SERVER_AUTH_ENABLED=false`
- `OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED=true`

Missing, malformed, or contradictory settings fail closed. If the mode is unset, only the existing password mode is selected. The signed URL is returned only to the already authorized session caller, remains in component runtime state as the iframe source, and is not written into the Excalidraw element or analytics. The persisted element continues to contain the same-origin session endpoint. The API remains `no-store`; provider errors are normalized and do not include credentials or preview URLs. The iframe keeps `referrerPolicy=no-referrer`.

This design protects issuance through the Vercel access gate and keeps the Lab Token server-side, but access to the editor itself is possession of the signed URL until it expires. Do not enable this mode until the course owner accepts that threat model and the live OpenLabs proxy's HTTP and WebSocket enforcement has been verified.

## Current code boundary

- `api/vscode/provider.ts` selects the auth mode and rejects incomplete configuration before contacting OpenLabs.
- `api/vscode/openlabs-client.ts` maps the selected mode to the fixed code-server launch and matching health check. It does not accept a command from the request body. The sandbox identity pin, bounded open flow, and read-only refresh flow remain unchanged.
- `api/vscode/session.ts` retains server access checks, exact Host/Origin checks, fixed identity checks, and secret handling.
- `excalidraw-app/components/VscodeEmbed.tsx` uses the returned short-lived URL only as the live iframe source and schedules provider refresh. The saved scene element still stores `/api/vscode/session`, not the preview URL.

The default password mode remains the rollback mode. A running process in the other mode is not silently accepted: its health response fails the selected mode check and the occupied port causes startup to fail closed.

## Offline verification target

Run only the directly related OpenLabs/provider and session access tests plus TypeScript checking. Verify:

1. Omitted mode selects password and requires `OPENLABS_CODE_SERVER_AUTH_ENABLED=true`.
2. Signed-preview requires all three explicit settings above and launches `--auth none`; missing or contradictory settings cause no OpenLabs calls.
3. A different/missing sandbox pin, lifecycle disabled, unauthorized API caller, and wrong Origin fail closed before lifecycle writes.
4. `refresh` only performs status GET and preview POST for the already-started pinned sandbox; it never starts, installs, or restarts code-server.
5. Expired, malformed, or non-HTTPS preview responses return a generic failure and do not return the capability URL.
6. The saved embeddable element stores only the same-origin session endpoint; component code does not pass the preview URL to analytics or persistent scene updates.

## Offline verification result

- Provider/API tests: **50 passed** across `openlabs-provider.test.ts`, `session-access.test.ts`, and `session.test.ts`.
- Existing Excalidraw App regression test: **1 passed**.
- Repository TypeScript check: `yarn test:typecheck` passed.
- ESLint on changed TypeScript/TSX files and `git diff --check` passed.
- Source review confirms the saved element link is the same-origin session endpoint, while the preview URL is only used as the component's iframe source; no preview URL is passed to the analytics calls in the relevant flow. The API retains `no-store`, existing access and Origin checks, identity pin, and sanitized error responses.
- These are offline checks. They do not establish OpenLabs HTTP or WebSocket capability enforcement, nor real iframe login, Python execution, 30-second startup, stop behavior, or persistence.

## Live security gate before any auth-mode switch

The course brief is the only OpenLabs preview security description currently available in the repository. It says the link is temporary and anyone holding it can access. Before a signed-preview experiment, obtain course/OpenLabs confirmation for the questions below. Then, under a separately authorized time budget, test the same newly issued preview in memory without saving its URL:

1. While code-server password mode is still active, use the valid capability to request `/login` and one static resource; record status, MIME and redirect host sequence only.
2. If the documented signed URL format permits it, alter one signature byte in memory and verify the same HTTP resource is denied. Never log either URL; do not guess or construct undocumented endpoints.
3. Make a WebSocket request with the valid capability while password mode is active. A code-server authentication rejection may occur before 101. Make the corresponding malformed-capability request and confirm the OpenLabs proxy rejects it distinctly before forwarding. If the outcomes do not distinguish proxy enforcement from code-server authentication, stop and ask OpenLabs rather than declaring the boundary verified.
4. Confirm with official documentation or OpenLabs support that signed-capability and expiry checks cover both HTTP and WebSocket paths. A valid 200 or a password-mode WebSocket rejection alone is insufficient evidence.
5. Record only whether the preview credential was accepted, HTTP status, redirect host, WS status, close phase and connection duration. Do not record URL paths/queries that carry signatures, passwords, tokens or cookies.
6. Only after the platform boundary is accepted may the user separately authorize the signed-preview mode deployment and sandbox experiment. Then verify valid WSS 101 and that a malformed capability is rejected before 101. This uses a different auth mode and requires separate explicit authorization.

If the URL format does not permit a documented invalid-capability probe, ask OpenLabs how HTTP and WebSocket preview requests are authorized and whether links can be revoked. Do not infer sufficient protection from a valid 200 or 101 alone.

## Minimal authorized product experiment

After the security gate and separate authorization:

- Confirm deployment protection, branch-scoped settings, lifecycle off until the run begins, fixed sandbox identity, remaining budget, and hidden-input stop command before starting the timer.
- Use one board and one editor. Start the timer immediately before `open`.
- Measure click-to-usable editor against the 30-second requirement. Record actual phase times; do not exclude the capability load.
- Verify editor open within 30 seconds; create `hello.py` containing `print("hello")`, run `python3 hello.py` and observe `hello`; run a long-lived command and interrupt with Ctrl+C; refresh and verify both board element and cloud file.
- Start stop by minute 10; GET-confirm the pinned identity is stopped by minute 15. If any stage fails, stop immediately and preserve only redacted evidence.
- Restore Preview configuration to password mode, with signed-preview gate false, and redeploy. Keep Mock and Production untouched.

The current source can prepare the mode switch but cannot validate the live OpenLabs HTTP/WebSocket capability boundary offline. No claim of scheme C security acceptance or product acceptance is made here.

## Questions for the course/OpenLabs team

1. Is the Section 6 `--auth none` example intended to rely solely on the one-hour OpenLabs preview URL as a bearer credential?
2. Is a Vercel access gate on URL issuance plus a non-persisted, non-logged, one-hour URL acceptable for the assignment's Section 9 security review?
3. Are preview links bound to a sandbox/port and expiry, and can they be revoked? Does refresh invalidate the prior link?
4. Are unsigned or invalidly signed HTTP and WebSocket requests rejected at the OpenLabs proxy? What status/close behavior is expected?
5. Is a second code-server password required or supported? If required, is there an official SameSite/Secure cookie setting or iframe-auth mechanism for code-server 4.146.0?
6. If direct signed-preview access is not accepted, does the course allow a same-site reverse proxy as the future fallback architecture?
