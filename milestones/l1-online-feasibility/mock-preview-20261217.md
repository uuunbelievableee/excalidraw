# Mock Preview acceptance record — 2026-12-17

## Deployment

- Vercel project: `unbelievable/excalidraw`; branch: `deploy/l1-online-feasibility`.
- Initial Preview commit `8abe0185` deployed READY at `https://excalidraw-i44t7wh4t-unbelievable1.vercel.app`.
- The first online Vs request exposed a real packaging defect: the function returned 500 (`FUNCTION_INVOCATION_FAILED`). Vercel runtime logs showed `SyntaxError: Cannot use import statement outside a module` in `api/vscode/session.js`.
- Minimal fix: mark `api/` as ESM (`api/package.json`, `type: module`) and use explicit `.js` extensions for API-relative imports. Committed as `ec80fc26` (`Fix Vercel Preview API ESM loading`) and pushed only to this development branch.
- Corrected automatic Preview deployment: `dpl_4Ji8AQaRUSnGzNRiGnZxzMuF7Ntq`, READY, commit `ec80fc26e9ab7e85c74b76f01a1e6362bf049f97`, URL `https://excalidraw-3uqgv0gd8-unbelievable1.vercel.app`. Branch alias: `https://excalidraw-git-deploy-l1-online-feasibility-unbelievable1.vercel.app`.
- Vercel deployment protection is enabled. Anonymous Chrome Incognito navigation redirected to Google/Vercel authentication; no credentials were submitted. No protection bypass secret was created for this check.
- Production (`master` / `excalidraw-xi-ebon.vercel.app`) was not deployed or modified. No OpenLabs sandbox was started.

## Acceptance evidence

- In a normal Chrome session with Vercel access, the corrected Preview whiteboard loaded. The `Vs` control was present.
- Clicking `Vs` reached the application access gate and displayed “请先授权编辑器访问” with the same-origin `/api/vscode/session?access=1` link. This is consistent with an unauthenticated application session; it no longer produces the function 500 seen on the first deployment. The exact 401 response is covered by the offline handler tests, but DevTools Network status for this browser request was not captured.
- Offline deployed-handler coverage: 45 API tests passed for commit `ec80fc26`, including anonymous session denial (401), wrong Origin/Host denial (403), invalid content type, Preview fail-closed behavior, and Mock provider returning no OpenLabs call. `vercel build --environment preview --yes` succeeded; importing the built function and an anonymous handler call were also checked locally.
- A live wrong-Origin POST was not sent. Browser JavaScript cannot set the forbidden `Origin` header; we did not create a deployment-protection bypass or use an alternate credential path. The live 403 behavior therefore remains unverified; the exact 403 is covered offline.
- Authorized Mock editor load/interactions remain pending until the Preview-only application access key is entered in the browser access form. No key value is recorded here. Because that flow has not yet been authorized in the browser, no claim is made that the Mock editor rendered or was interactive.
- Mock output cannot prove a real Python terminal, OpenLabs iframe-cookie compatibility, or real WebSocket behavior. Those require a separately authorized real-provider experiment.

## Configuration and boundaries

- The Preview uses branch-scoped Mock provider configuration and a sensitive server-side access key; values are intentionally omitted. The API derives the exact Preview HTTPS origin from Vercel deployment metadata. No `VITE_` credential is used.
- Earlier in preparation, a `vercel curl` command created a project-level automation bypass secret. It was removed in the Vercel dashboard; protection status subsequently showed no bypass secrets, and the corrected Preview was deployed afterward. No bypass secret was recreated.
- No Production variables were changed. No OpenLabs token was configured or used.

## Result

The corrected protected Preview deployment and anonymous outer protection are verified. The unauthenticated application gate is observed, and the deployment no longer exhibits the original module-load failure. Full Mock Preview acceptance is **incomplete** pending browser application authorization, a successful Mock session/editor interaction, and a live wrong-Origin check through an authorized request path. Do not label this deployment a complete Mock success milestone until those checks are captured.
