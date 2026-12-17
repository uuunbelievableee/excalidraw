# Protected Mock Preview acceptance — 2026-12-17

## Deployment

- Vercel project: `unbelievable/excalidraw`; branch: `deploy/l1-online-feasibility`.
- Corrected automatic Preview deployment: `dpl_4Ji8AQaRUSnGzNRiGnZxzMuF7Ntq`, READY, commit `ec80fc26e9ab7e85c74b76f01a1e6362bf049f97`, URL `https://excalidraw-3uqgv0gd8-unbelievable1.vercel.app`. Branch alias: `https://excalidraw-git-deploy-l1-online-feasibility-unbelievable1.vercel.app`.
- The first Preview attempt at `8abe0185` returned 500 because Vercel treated the API handler as CommonJS. The minimal fix marked `api/` as ESM and added explicit `.js` relative imports. This is commit `ec80fc26` (`Fix Vercel Preview API ESM loading`).
- Vercel deployment protection is enabled. An anonymous Chrome Incognito visit redirected to Google/Vercel authentication without submitting credentials. No protection bypass was used for this check.
- Production (`master` / `excalidraw-xi-ebon.vercel.app`) was not deployed or modified. No OpenLabs sandbox was started.

## Online checks

| Check | Result | Evidence / limitation |
| --- | --- | --- |
| Anonymous deployment access | Pass | Incognito navigation reached Vercel/Google SSO instead of the app. |
| Authorized app access | Pass | In the normal authorized Chrome session, `/api/vscode/session?access=1` displayed “编辑器访问已授权” and the return-to-whiteboard action. No access-key value was recorded. |
| Vs flow and Mock session | Partial pass | Returning to the Preview whiteboard and invoking the editor flow rendered the embedded Mock VS Code frame. The frame displayed `模拟预览：当前未连接 OpenLabs，也不会执行代码。` and `模拟服务已连接；未启动云端编辑器。` This establishes UI-level Mock session success, but the exact successful API HTTP status was not captured in Network. |
| Mock editor rendering | Pass, static rendering only | The embedded frame showed Explorer, `hello.py`, sample `print("hello")`, and a terminal placeholder. This is not a real editor runtime. |
| Mock editor interaction | Not established | No file edit/run interaction is supported by this static Mock frame; no Python execution is claimed. |
| Unauthenticated session request | Pass in offline handler tests; live result not captured | Earlier browser state showed the access gate and a 401 console entry, but its request timing/status could not be tied reliably to the post-authorization session. Do not claim a clean live 401 capture. |
| Wrong-Origin request | Pass offline; not tested live | 45 API tests for `ec80fc26` include wrong Origin/Host rejection (403). No live wrong-Origin request was sent. Browser JavaScript cannot set the forbidden `Origin` header; no bypass credential or alternate auth path was created. |
| Server credential exposure | Pass in offline tests | The mock response contract and browser payload checks found no server-side credential in client responses. No secret values are stored in this record. |
| Refresh persistence | Not established | After a browser reload, the canvas appeared empty and the Network filter showed no matching session request. This is not treated as a product persistence pass. |

The live Mock result is therefore a **qualified Preview rendering milestone**, not complete online security acceptance. In particular, live unauthenticated 401, live wrong-Origin 403, exact authorized session response status, and meaningful Mock interactions remain unverified. The full 45-test offline handler suite passed for `ec80fc26`; `vercel build --environment preview --yes` and a built-handler import/anonymous request check also passed.

## Configuration and boundaries

- The Preview uses branch-scoped Mock provider settings and a server-only access key. Values are omitted. The API derives the exact HTTPS origin from Vercel deployment metadata; no `VITE_` credential is used.
- Earlier in setup, a `vercel curl` command created a project-level automation bypass secret. It was removed in the Vercel dashboard; protection was subsequently confirmed without bypass secrets. No bypass secret was recreated.
- No Production variables were changed. No Lab Token was configured or used.
- Chrome DevTools raised its built-in self-XSS warning when console paste was attempted; we did not bypass that warning or run console code.

## Decision

Keep this as a qualified Preview result. Do not create a tag claiming full Mock Preview success until the live session status and wrong-Origin denial are recorded through an authorized, non-bypass path. The real OpenLabs iframe-cookie, WebSocket, and Python-terminal checks require separate explicit authorization and are outside this Mock Preview result.
