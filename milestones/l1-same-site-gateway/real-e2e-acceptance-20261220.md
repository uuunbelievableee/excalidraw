# Real local OpenLabs end-to-end acceptance — 2026-12-20

## Baseline and scope

- Code baseline: `c50fb1e4` (`Reuse valid OpenLabs preview leases`).
- Sandbox: the pinned existing identity `2026-12-14T18:35:59.828644+00:00`.
- Deployment: local HTTPS whiteboard and same-site gateway; no Production or Mock changes.
- Result: accepted based on local runtime evidence and the operator's in-chat confirmation. No screenshot or terminal transcript was captured by automation.

## Acceptance results

| Check | Result | Evidence |
| --- | --- | --- |
| First gateway lease registration | Pass | First component-mount refresh returned HTTP 204 (`lease_registered`, accepted). |
| Repeated component-mount refresh | Pass | Two component-mount refreshes both returned HTTP 204; neither was rejected for host mismatch. The gateway kept its exact-host allowlist. The diagnostic log omits lease URLs by design; same-lease reuse is covered by the offline consecutive and concurrent regression tests. |
| Whiteboard VS Code loading and password login | Operator-confirmed pass | User replied “完成了” after being told these steps had not been observed. No browser screenshot was captured. |
| `hello.py` execution | Operator-confirmed pass | User confirmation; no terminal output was captured in this run. |
| Terminal interaction and file persistence after refresh | Operator-confirmed pass | User confirmation; no screenshot or file transcript was captured in this run. |
| Automatic stop and final GET | Pass | Watchdog result `stop_confirmed`; pinned identity matched; final GET state `stopped`; local Vite and gateway stopped. |

The final GET reported 298 seconds used and 10,502 seconds remaining on the sandbox quota. The experiment stopped within its 10-minute authorization, with the configured shutdown reserve intact.

## Evidence files

- `/private/tmp/ai-builder-openlabs-diagnostics/gateway-diagnostics-20261220T012603151655Z.jsonl`
- `/private/tmp/ai-builder-openlabs-diagnostics/experiment-result-20261220T012603154842Z.json`

The archived evidence contains no Lab Token, password, cookie, signed preview URL, or lease URL. Manual product results are recorded as operator-confirmed rather than machine-captured.

## Related offline checkpoint

- `66c13dcb` — controller setup result handling.
- `c50fb1e4` — valid preview lease reuse, including consecutive and concurrent refresh regressions.
- Offline verification: controller 23 tests; OpenLabs Provider 31 tests; gateway Provider 9 tests; gateway offline E2E passed; TypeScript check passed.
