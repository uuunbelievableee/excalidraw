# Local gateway versus integrated Vercel delivery

## Present implementation, not a new architecture proposal

| Concern | Verified local path | Vercel delivery gap |
| --- | --- | --- |
| Frontend | Vite on 127.0.0.1:3000, local provider points iframe at :3001 | A remote visitor's loopback is their own machine. The local provider cannot be the production route |
| OpenLabs credential | Hidden local input; backend Python/Node only | Configure server-side OPENLABS_TOKEN, identity guard and explicit auth/lifecycle gates without VITE_ exposure |
| Session API | Existing POST action open/refresh, no arbitrary command parameter | Verify the existing OpenLabs provider path on the actual deployed function and its duration/error behavior |
| Editor transport | Long-lived local authenticated HTTP/WS reverse proxy; fixed HTTPS preview upstream | Course architecture already specifies backend-issued short-lived preview, iframe direct to cloud; validate that existing path before any proxy redesign |
| Origin | Verified browser authority must remain consistent with forwarded authority | Keep scoped allowed origins/CSP/auth; validate actual HTTPS production origins and iframe/WS behavior |
| Authentication state | In-memory session/challenge Maps in one local process | Do not copy this process-local state model into distributed Functions and assume it survives instances or deployments |
| Preview/board | Preview capability stays in gateway process for local mode | Confirm board serialization stores element identity, not expired signed URLs; verify refresh renewal |
| Stop/budget | User-operated local control; sleep/offline limitations recorded | Do not claim Vercel request completion or a detached background process guarantees sandbox stop |

The checked-in provider supports `openlabs`, but this milestone actually ran
`local-code-server` through the loopback gateway. Existing vercel.json has a
270-second duration on `api/vscode/session.ts`; this is not a cloud-session budget
or an authorization design. The deployed project settings were not read or
modified in this task.

## Platform facts checked on 2026-12-16

Vercel's [20 October 2026 GA announcement](https://vercel.com/changelog/websocket-support-is-now-generally-available)
and [current WebSocket documentation](https://vercel.com/docs/functions/websockets)
state Functions support WebSockets with Fluid compute, connections are pinned to
an instance, and maximum function duration can close a connection. An older limits
search result still said unsupported; do not base a redesign on that stale claim.
Support does not by itself make the existing loopback gateway a deployable proxy.

Current docs [persistent state guidance](https://vercel.com/docs/functions/websockets#manage-persistent-state)
warn reconnects can reach different instances. The local session Map is not a
production durability guarantee. No new Redis/database/login architecture is
being introduced by this report; first validate the course's existing direct
preview/provider contract and the project's actual runtime/plan settings.

## Sequenced follow-up tasks

1. Finish PATH, measured 30-second startup, drag/resize, Ctrl+C and refresh locally
   under a new explicit cloud budget; keep core milestone intact.
2. Review current environment/provider settings and the deployed project read-only.
   Default to no lifecycle writes until identity, quota, authentication and stop
   plan are accepted. Check intended sharing does not allow anonymous quota abuse.
3. Validate the existing server-side OpenLabs session endpoint with mocked tests,
   then in a separately authorized deployment. The browser must never receive the
   Lab Token; treat preview URL as a short-lived capability and omit it from logs.
4. Verify direct preview embedding, production HTTPS/CSP/Origin, required password
   login, 101, actual Python and refresh/expiry renewal. Do not assume local 101
   proves production 101 or broaden security allowlists to make a test pass.
5. Use a reviewable branch/PR and explicit deployment authorization; keep this tag
   as the local rollback point. Do not push it merely to trigger a Vercel build.
6. Walk through all original course checks on the final URL and attach sanitized
   evidence. No online deployment or cloud write was performed in archival.
