# Session API implementation handoff

Branch: `deploy/l1-online-feasibility`
Base: `8e00bd3b`
Scope: server-side session access and distinct `open` / `refresh` behavior.

## Implemented

- OpenLabs requests require a configured 32-byte access key, canonical HTTPS origin, pinned sandbox identity, and sandbox creation disabled. Host and POST Origin are checked before provider calls. Unauthorized, malformed, and cross-origin requests fail closed.
- A same-origin form issues a one-hour signed `Secure; HttpOnly; SameSite=Strict` access cookie. API responses are non-cacheable. The Lab Token and editor password remain server-side / in their existing authentication flow.
- `refresh` only checks the pinned sandbox is already `started` and requests a new port-8080 preview. It never resumes, installs, or starts services. `open` remains the explicit lifecycle action. Board load and timer renewal use refresh; the user action is required to open.
- Existing local gateway and success tags are unchanged.

## Verification

- `vitest run api/vscode/session.test.ts api/vscode/session-access.test.ts api/vscode/openlabs-provider.test.ts`: **42 tests passed**.
- `tsc --noEmit`: **passed**.
- No OpenLabs sandbox or deployment was used.

## Before Vercel Preview

Use a protected Preview deployment and configure server-only `VSCODE_SESSION_ORIGIN` and a random 32-byte `VSCODE_SESSION_ACCESS_KEY`. For a real OpenLabs run, additionally set the existing Lab Token, exact `OPENLABS_EXPECTED_SANDBOX_CREATED_AT`, lifecycle and code-server authentication flags; keep `OPENLABS_ALLOW_NEW_SANDBOX=false`. Verify deployment Host matches the configured origin. Do not expose secrets with `VITE_` variables or logs.

## Real iframe acceptance and architecture gate

With one authorized existing sandbox and one editor instance, inspect the real login redirect chain and cookie attributes/block reason, then confirm whether the cookie is sent on the next iframe request. Check parent `frame-src`, preview `frame-ancestors` / X-Frame-Options, and actual WebSocket Origin. Require an embedded Python terminal to run `hello.py`; HTTP 200 or WebSocket 101 alone is insufficient. Record redacted evidence, refresh the preview, verify file/terminal behavior, then stop and GET-confirm the sandbox.

Keep方案 C if real iframe login, WebSocket, Python terminal, and refresh work under the intended browser policy. Consider方案 B only if the same valid preview works when opened directly but repeatably fails inside the whiteboard due to an upstream cookie, CSP, Origin, or preview-lifecycle constraint with no supported compliant fix. B must independently pass the same embedding and authentication checks.
