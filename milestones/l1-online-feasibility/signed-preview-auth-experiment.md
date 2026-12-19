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

## OpenLabs preview lifetime and boundary probe preparation

The course brief section 6 and bundled OpenLabs Python client document a
one-hour preview capability and return `expiresAt`. The documented API has a
preview-issuance endpoint and a stop endpoint, but no preview-revoke endpoint;
the stop operation is documented as preserving sandbox files. Neither source
states whether renewal invalidates an older URL or whether stop revokes a URL
before its expiry. Those behaviors remain unknown. A ten-minute experiment
cannot wait for natural one-hour expiry, so only the returned `expiresAt` and
any explicit rejection during bounded checks can be recorded; do not infer
expiry behavior from that run.

To separate OpenLabs proxy enforcement from code-server's password login, the
preparation adds a disposable, no-data service:

- `scripts/deployment-feasibility/openlabs_preview_probe_server.py` serves a
  fixed public marker over HTTP and a fixed WebSocket message. It serves no
  workspace files or secrets, logs no request URLs or headers, and stops after
  four minutes.
- `scripts/deployment-feasibility/openlabs_preview_probe.py` refuses any
  sandbox other than the pinned identity in `started` state. It never resumes,
  creates, stops, changes code-server auth, or deploys. It starts only the
  fixed probe on port 8091, requests one preview, copies the capability to the
  local clipboard, and never prints it.
- Local-only tests of the probe server passed: HTTP marker and WebSocket 101
  plus the fixed message. They do not contact OpenLabs.

### Bounded security run (maximum 10 minutes)

This plan requires separate deployment and sandbox authorization. Keep the
current Preview in password mode throughout the gate. Before T0, confirm
Vercel protection, lifecycle scope, exact identity, remaining quota,
hidden-token entry, and the one-request STOP / GET confirmation path. T0 is
immediately before the authorized `open` that resumes the sandbox.

| Time | Action |
| --- | --- |
| Before T0 | Complete Vercel SSO, hidden Lab Token entry, and browser setup before the clock. Confirm deployment protection, lifecycle scope, exact identity, remaining quota, and the one-request STOP / GET confirmation path. |
| T0–2 min | Start the clock immediately before the separately authorized `open`; verify the pinned identity and existing sandbox is healthy. |
| T+2–3 min | Run `python3 scripts/deployment-feasibility/openlabs_preview_probe.py`. It requires `started`; it will not start a sandbox. The capability is copied privately. Open it in a temporary isolated browser profile. |
| T+3–5 min | Record valid-capability HTTP status, MIME, `X-Preview-Probe` marker, WebSocket 101 and fixed message. Record only status/headers needed to distinguish proxy denial from the marker-bearing upstream response. Test missing/invalid capability only when the official URL format or supported client provides a documented way; never alter an opaque signature by guesswork. |
| By T+5 min | End the probe phase and send STOP exactly once. A second preview issuance and old-link comparison are optional only if the core HTTP/WS evidence is already complete; otherwise record renewal invalidation as unknown. GET-confirm the pinned identity stopped by T+10. |
| T+5–10 min | Reserve this window for STOP reconciliation and lifecycle configuration restoration. If STOP is unconfirmed, do not resend it; preserve the recovery marker and use read-only GET checks. Restore the Preview lifecycle flag to false and redeploy only if that deployment operation is separately authorized. |

If the signature location/format is opaque or the proxy strips the probe
marker, do not guess. Ask OpenLabs how to derive a missing and invalid
capability request and distinguish edge rejection from an upstream response.
The gate passes only if valid HTTP/WSS reaches the dummy service and
missing/invalid HTTP/WSS is rejected before it, with the distinction
observable. If the gate passes, the next separately authorized stage can
proceed directly to signed-preview product acceptance without repeating
architecture research.

The official client returns the full preview URL and expiry timestamp but
does not expose a renewal-invalidation or revocation operation. The client
documentation describes a one-hour bearer URL. Renewal behavior, early
revocation, and access after stop are not established by local documentation.
A stopped upstream can make a URL fail even if the proxy still accepts it, so
a post-stop failure alone cannot prove revocation. The ten-minute run can
confirm the advertised expiry timestamp, not natural expiry; observing expiry
requires a later read-only check after the hour or an official revocation
contract.

## Live security gate before any auth-mode switch

Use the no-data probe service described above, not code-server routes, to establish whether a request reached the sandbox process: its fixed `X-Preview-Probe` header and body are the positive upstream marker. A status without that marker is not by itself proof of edge rejection; classify it as indeterminate unless official response characteristics distinguish the OpenLabs proxy. Do not use a password-mode code-server 401 as evidence that the preview capability is enforced.

The repository documents a bearer-style temporary URL, but not where its capability is encoded or how to construct an invalid one. A missing/invalid credential test is a hard security-gate condition: run it only by removing/altering the documented capability representation or using an official client-supported method. If neither is documented, stop after the positive HTTP/WS probe and ask OpenLabs for the supported negative-test procedure and expected edge response. Do not switch to `--auth none` while that negative case remains unresolved.

Record only HTTP status, MIME, marker/header presence, redirect host, WebSocket upgrade/close result and phase timings. Never save a full preview URL, path/query containing capability data, password, token, Cookie value or raw HAR. A password-mode code-server response and a signed-preview response are separate tests; the former cannot substitute for the OpenLabs boundary gate.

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
