# Deployment preparation after local acceptance

Preserve this milestone and use a separate deployment branch when deployment work is authorized. Scheme B remains the accepted route. This document records prerequisites from the existing gateway implementation and the course team's supplied instructions. It does not select or purchase hosting and does not claim current vendor prices or plan limits.

## Required before deployment

1. Select hosting for one always-running HTTPS Node gateway with HTTP forwarding and WebSocket Upgrade support. Vercel hosts the whiteboard and protected session API in the existing project. The gateway needs its own reachable service endpoint.
2. Arrange whiteboard and editor hostnames under the same registrable domain. The course-provided `name.builder.openlabs.live` can provide the whiteboard submission address once its TXT verification is completed. Confirm whether a suitable editor hostname can also be delegated; the course email does not itself promise that hostname or gateway hosting.
3. Obtain valid public TLS certificates and plan renewal. Local trusted certificates and localhost URLs cannot be reused as public deployment configuration.
4. Provide a gateway control endpoint reachable by the Vercel backend. The current loopback control address is local-only. Keep the existing control authentication, fixed sandbox identity, exact upstream host validation, password authentication, and app access gate.
5. Configure Preview-scoped server secrets and exact HTTPS origins on the existing Vercel project and gateway. Keep Lab Token, control token, app access key, gateway password and TLS private key out of source and browser responses. Preserve Mock and Production until an authorized deployment plan explicitly targets them.
6. Establish an independent hosted stop mechanism before enabling cloud lifecycle operations online. The accepted local detached watchdog is local-process protection and does not automatically become protection for Vercel-triggered sessions.
7. Plan gateway restart behavior. Current leases, challenges and gateway sessions are in memory. Restart clears them and requires new login and a valid protected lease update. Do not promise seamless continuation or multi-instance session sharing.

## Still requiring online evidence

- Public same-site Cookie behavior, iframe password login, Origin checks, HTTP resource MIME and WebSocket 101 with the actual deployed domains.
- Browser access from mainland networks using the course submission hostname and selected gateway endpoint.
- Signed upstream preview renewal and expiry handling across a real long-running session. Existing exact-host restrictions remain in place.
- Successful stop and route revocation with an independent online budget limit.
- Actual Vercel function duration allowance, deployment protection and environment scope before deployment. `vercel.json` currently requests 270 seconds; a source setting alone does not establish the effective hosted allowance.
- Startup and refresh reliability. The 30-second startup target remains unproven and was exceeded by some recorded resource loads. No performance project is started by this checklist.
- Automation limitations and incomplete Console/CSP persistence should be acknowledged in the online acceptance plan. Do not repeat local functionality experiments to re-establish this milestone.

The next authorized deployment action should be a concrete protected Preview configuration and hosting/domain decision, with its budget and shutdown plan. No deployment, service purchase, DNS update, or cloud lifecycle operation was performed for this handoff.
