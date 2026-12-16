# Verified code-server initializer sources

This directory versions only the reusable initializer (`cloud_init.py`), its fixed
release entry hashes, and isolated offline regression tests. `cloud_init.py`
defaults to a plan; it must never be invoked with `--apply` as part of local tests.
It does not call OpenLabs lifecycle APIs.

`terminal_python_path.py` is a separate, narrowly scoped Bash environment repair.
It defaults to a read-only plan; `--apply` requires the existing virtualenv Python,
backs up `.bashrc`, syntax-checks and appends one idempotent PATH block. It never
installs packages, restarts code-server, changes authentication or calls APIs.
See [final local acceptance](../../milestones/l1-local-final/README.md). Its
offline tests use temporary home directories only:

```sh
python3 -B scripts/openlabs-rebuild/test_terminal_python_path.py -v
```

Historical rebuild/resume controllers, one-shot claims, run directories, private
credential envelopes, and old offline receipts remain local and ignored. They
contain historical paths and source-version assumptions and are not supported
launchers for a clean checkout. Do not delete them or reuse their clocks after a
reboot. No deletion/rebuild workflow is part of the local success milestone.

See [the milestone](../../milestones/l1-local-e2e/README.md) for versioned ABC
source copies, acceptance boundaries, evidence and restoration instructions.

Offline validation (no cloud requests):

```sh
python3 -B scripts/openlabs-rebuild/test_cloud_init.py
node scripts/openlabs-rebuild/test_gateway_origin.cjs
node scripts/openlabs-rebuild/test_gateway_phase.cjs
```

The HTTP fixture test uses random loopback ports only and does not contact
OpenLabs. Its fake upstream is not a production HTTPS or browser test.
