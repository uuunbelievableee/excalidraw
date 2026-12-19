# Preview host lease reuse

Base: `5b7c54da`. Offline implementation only; no sandbox or deployment was started in this task.

## Diagnosis

The controller signs one preview after the pinned sandbox is ready and persists only that response's exact lowercase hostname into `OPENLABS_PREVIEW_HOSTS`. It then starts the gateway with that exact host. When the whiteboard loads an existing editor element, `VscodeEmbed` sends a mount `refresh`; the OpenLabs Provider performs another `/sandbox/preview` request and registers the second response with the gateway. The live diagnostic `preview_host_not_allowed` confirms that the lease hostname differed from the exact configured host. The actual preview hostname was intentionally not logged, so the observed rotation pattern cannot be independently reconstructed from the old run.

The controller lowercases and validates the host before persisting it; the gateway lowercases the URL hostname before exact comparison. The gateway launcher reads the updated private config after the controller writes it. There is no wildcard matching. The failure is therefore consistent with duplicate preview signing between controller bootstrap and first session use, not with a case-normalization defect. The old run's evidence is in the private diagnostic archive, separate from this report.

## Fix

The controller keeps the validated initial preview URL and expiry in memory, persists only its host, and passes the URL/expiry to the local Vite server as server-only one-use bootstrap values. The OpenLabs Provider consumes this seed for the first `open` or `refresh` after verifying the pinned sandbox. Vite removes the seed variables from `process.env` immediately after provider initialization. The URL is not written to a file, diagnostic, browser response, or experiment result. Once consumed, later refreshes sign new previews as before. Gateway hostname validation remains exact and unchanged.

## Offline regression

Tests model the two relevant cases: a newly issued host outside the exact allowlist is rejected as `preview_host_not_allowed`; a first session lease using the controller-validated seed is accepted without a second preview request. A follow-up refresh still obtains a new preview, preserving the existing renewal behavior. Controller tests verify the signed URL does not enter the config or controller result and is absent from process arguments.

Verification results:

- OpenLabs and gateway Vitest suites: 38 tests passed.
- Experiment controller suite: 22 tests passed.
- Gateway offline end-to-end: passed, including exact rejection of a rotated
  unapproved host and acceptance of the seeded initial lease.
- TypeScript typecheck, Node syntax check, Prettier, and `git diff --check`:
  passed.

No real OpenLabs request or deployment was made for this repair.
