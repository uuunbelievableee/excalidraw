# Real local OpenLabs run — partial acceptance, corrected status

## Baseline and scope

- Code baseline: `c50fb1e4` (`Reuse valid OpenLabs preview leases`).
- Sandbox: the pinned existing identity `2026-12-14T18:35:59.828644+00:00`.
- Deployment: local HTTPS whiteboard and same-site gateway; no Production or Mock changes.
- Result: partial acceptance. This correction supersedes the prior summary, which overread the operator's brief “完成了” reply. No screenshot or terminal transcript was captured by automation.

## Acceptance results

| Check | Result | Evidence |
| --- | --- | --- |
| First gateway lease registration | Pass | First component-mount refresh returned HTTP 204 (`lease_registered`, accepted). |
| Repeated component-mount refresh | Pass | Two component-mount refreshes both returned HTTP 204; neither was rejected for host mismatch. The gateway kept its exact-host allowlist. The diagnostic log omits lease URLs by design; same-lease reuse is covered by the offline consecutive and concurrent regression tests. |
| Whiteboard VS Code loading and code-server login | Operator-confirmed pass | User confirmed seeing the full editor and successfully logging in. |
| “VS Code service unavailable” status | Operator-reported unresolved | User reports this message remained visible throughout the experiment, despite the editor rendering and login succeeding. |
| `hello.py` execution | Not confirmed | No run result or output was reported or captured. |
| Terminal interaction | Not confirmed | No in-editor terminal interaction was reported or captured. |
| File persistence after whiteboard refresh | Not confirmed | No post-refresh file check was reported or captured. |
| Automatic stop and final GET | Pass | Watchdog result `stop_confirmed`; pinned identity matched; final GET state `stopped`; local Vite and gateway stopped. |

The final GET reported 298 seconds used and 10,502 seconds remaining on the sandbox quota. The experiment stopped within its 10-minute authorization, with the configured shutdown reserve intact. The full L1 end-to-end acceptance is not complete.

## Evidence files

- `/private/tmp/ai-builder-openlabs-diagnostics/gateway-diagnostics-20261220T012603151655Z.jsonl`
- `/private/tmp/ai-builder-openlabs-diagnostics/experiment-result-20261220T012603154842Z.json`

The archived evidence contains no Lab Token, password, cookie, signed preview URL, or lease URL. Manual product results are recorded only to the level confirmed by the operator; no output or screenshot is inferred.

## Related offline checkpoint

- `66c13dcb` — controller setup result handling.
- `c50fb1e4` — valid preview lease reuse, including consecutive and concurrent refresh regressions.
- Offline verification: controller 23 tests; OpenLabs Provider 31 tests; gateway Provider 9 tests; gateway offline E2E passed; TypeScript check passed.

The earlier `milestone/l1-same-site-gateway-real-e2e-20261220` tag was created before the operator's item-by-item clarification. It is superseded by this partial result; the full E2E milestone is not considered passed.
