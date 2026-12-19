# Scheme B offline prototype

Branch: `experiment/l1-same-site-gateway`, based on `f62123df`. The signed-preview branch and its milestone remain unchanged.

## Prototype and measured result

Run from the repository root with the installed workspace dependencies:

```sh
node scripts/deployment-feasibility/same-site-gateway-prototype.cjs
```

The fixture starts temporary loopback HTTPS board, gateway, and mock code-server services. Chrome uses a short-lived certificate whose exact public-key pin is allowed for this test; no system trust store or global certificate checks are changed. All passwords, keys, preview capabilities, and workspace content are synthetic.

Chrome 159 completed the real `VscodeEmbed` flow on `https://board.l1.test` embedding `https://editor.l1.test`:

- Anonymous session API returned 401; wrong Origin returned 403. `refresh` did not start the stopped fixture; the explicit `open` did.
- The gateway control API rejected an invalid server key (403). Wrong Origin HTTP login and WebSocket requests were each rejected (403).
- code-server password login succeeded (302). The gateway added `Secure` while preserving the simulated code-server cookie's `HttpOnly; SameSite=Lax`; Chrome accepted and sent it in the same-site iframe and WebSocket handshake. No `Partitioned` attribute was needed.
- WebSocket upgraded with 101 and exchanged the fixture terminal message. The static workbench script returned 200 with JavaScript MIME.
- `refresh` rotated the upstream preview lease while the iframe kept the stable gateway URL and the authenticated session. The upstream capability and gateway control key were absent from browser traffic.
- The fixture exposed no workspace files. It only served fixed HTML, JavaScript, and WebSocket markers.

The browser reported `Origin: null` on the sandboxed iframe's password form POST. The prototype accepted this only with a host-only HttpOnly Secure SameSite=Strict gateway challenge cookie plus matching Fetch Metadata (`Sec-Fetch-Site` same-origin/same-site, `Sec-Fetch-Mode` navigate, `Sec-Fetch-Dest` iframe), then normalized the upstream Origin. WebSocket requests validate the gateway host, Origin or the corresponding constrained null-Origin case, and the code-server session before proxying. This behavior must remain covered by browser tests if moved into the service.

This is an offline proof of browser/proxy behavior, not proof of OpenLabs edge access controls, a public-Vercel deployment, real DNS/TLS provisioning, or remote service availability.

## Minimal deployment and maintenance shape

- Keep the Vercel whiteboard and gated session API. The API retains the Lab Token, fixed sandbox identity, and lifecycle `open`/`refresh` rules.
- Run one always-on gateway service at `editor.<existing-domain>` while the board uses `board.<same-domain>`. Both must use HTTPS and share the same schemeful site. Default Vercel preview hostnames and a separately registered gateway hostname will not satisfy that relationship; a custom domain pair is required.
- The API forwards each newly issued OpenLabs preview lease to the gateway over an authenticated server-to-server TLS control call. The gateway keeps the bearer URL only in memory, forwards HTTP and WebSocket traffic, and returns its stable URL to the browser. Keep code-server password auth enabled.
- The smallest deployment needs one gateway instance, one control secret, TLS, and health/stop monitoring. It avoids a database or shared session store while there is one fixed sandbox and one gateway process. It adds ongoing compute/hosting cost and operator work for TLS, WebSocket continuity, health checks, link refresh, secret rotation, and recovery after process restart. Multi-instance availability would need shared lease state and adds cost/complexity. No host or price was selected, and no service was purchased.

## Course architecture difference and decision

The course's scheme C sends the short-lived OpenLabs signed preview URL from the Vercel API directly to the iframe. Scheme B keeps that capability server-side and sends the browser through a same-site gateway, which reverse-proxies editor HTTP and WebSocket traffic. B adds a public service and custom-domain requirement, but the offline test shows code-server's Lax password cookie works across the different-origin iframe without Partitioned cookies.

Decision from this prototype: scheme B is a technically viable direction for the long-lived workspace, with implementation still limited to this offline fixture and the additive `same-site-gateway` session response type. Keep scheme C and the signed-preview experiment as the course-conformant path until a real deployment is separately authorized; do not enable or deploy B based on simulation alone.
