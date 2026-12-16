# AI Builder L1 local end-to-end core milestone

**Manual core acceptance passed, 2026-12-16. Course completion remains pending.**

The user created and saved `hello.py` inside the real VS Code embedded in
Excalidraw, activated the existing Python virtual environment, and ran it with the
actual output `hello from rebuilt OpenLabs`. The inspected success screenshot
shows Python 3.12.15 and the code, file explorer, terminal output and selected
whiteboard element together. This is not mock output or an HTTP-only readiness
claim.

- [Acceptance and original course checklist](acceptance.md)
- [Python PATH minimal follow-up](python-path-plan.md)
- [Local-to-Vercel deployment tasks](vercel-next.md)
- [Version and active source hashes](version.json)
- [Screenshot provenance](evidence/screenshots.json)
- [Sanitized connection/stop evidence](evidence/runtime-summary.json)
- [Verification results](verification.json)
- [Git and temporary-file inventory](inventory.md)

The original controller ended before the user's manual confirmation and recorded
`accepted=false, stopped=true`. That record is preserved locally. This later
manual milestone is a separate evidence statement, not a rewrite of the run.
No automated browser or backend product acceptance is claimed. Four successful
101 upgrades support the transport record; they alone do not prove the milestone.

## Restore the source milestone

The local annotated tag is `milestone/l1-local-e2e-20261216`. Create an isolated
checkout/worktree rather than resetting a working directory with local changes:

```sh
git worktree add ../excalidraw-l1-restore milestone/l1-local-e2e-20261216
```

Dependencies are described by the existing package manifests and lockfile;
node_modules, credentials and cloud files are not included in Git.

The active ABC scripts live at `../engineering/scripts`, outside this Git repo.
`abc-source/*.sh` are exact, non-executable archival copies with matching hashes,
not additional entry points. For a restored checkout, the required layout remains:

```text
AI-Builder/
  engineering/scripts/{start,status,stop}.sh
  excalidraw/                 # this checkout, with scripts/ runtime files
```

After reviewing local differences and backing up the destination, restore these
three copies to the sibling `engineering/scripts` directory and compare SHA-256
with `version.json`. Do not execute them from `abc-source`, change their relative
path assumptions, or restore old PID/ready/recovery marker files. This archival
work did not replace any active script or change gateway bytes.

The existing start script opens C, then B and A after identity/auth/health checks.
It requires an explicitly authorized cloud session and hidden credential input;
**do not start it just to inspect this milestone**. For local-only review the
whiteboard mode is `bash ../engineering/scripts/start.sh --launch-whiteboard`.
The scripts do not provide a reliable unattended wall-clock cloud stop while a
computer sleeps or loses network. Keep the documented failed stop/budget history,
use an explicit future budget and active manual stop/GET confirmation; do not
interpret this milestone as a lifecycle safety certification.

## Evidence privacy

The two original PNGs are copied into the ignored local private-evidence archive,
with mode 0600. Their terminal prompts contain an ephemeral cloud hostname, so
raw images are intentionally excluded from Git. Their hashes and visual review
results are versioned. No image was generated, reconstructed or altered.

Only allowlisted event metadata is versioned. Raw JSONL, full source tarballs,
claims, private/public key delivery directories, encrypted password envelopes,
.env files, browser profiles, cloud quota/account responses and old experiment
controllers remain outside the commit. Nothing was deleted or pushed remotely.
