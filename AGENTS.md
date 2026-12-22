# Guidelines

- For new DOM/browser API usage, use `app.ownerDocument` and `app.ownerWindow` instead of globals; without `app`, derive them from the mounted node's `ownerDocument` and its `defaultView`.
- When overriding properties of an existing type, prefer `Merge<Base, Overrides>` from `@excalidraw/common/utility-types` over `Omit<Base, keyof Overrides> & Overrides`.

# Crowdin (translations)

Crowdin is the source of truth for `packages/excalidraw/locales/*.json` (except `en.json`). The GitHub integration reads `en.json` from `master` (Crowdin branch `master`, hence `-b master` on every CLI command) and pushes translations to `l10n_master`; edits committed straight to locale files are overwritten on its next sync.

Workflow for changing translations:

1. Check out `l10n_master` and pull. Older locale files would be imported as extra translations and can override translators' newer fixes.
2. Edit the locale JSON files; keep `{{placeholders}}` and tags intact.
3. Upload each edited language: `crowdin upload translations -b master -l <lang> --import-eq-suggestions --preserve-hierarchy`.
   - `--preserve-hierarchy` is required: without it the CLI looks for `en.json` at the root of the Crowdin branch and fails ("Source file … does not exist"), even though `--dryrun` passes.
   - `-l` takes one language (repeated flags keep only the last); without it, every language is uploaded.
   - `--import-eq-suggestions` keeps translations identical to the English source (key names like `Ctrl`, `Tab`, product names); otherwise Crowdin skips them as untranslated.
   - Uploads land as unapproved suggestions. A string with an approved translation keeps exporting the approved one, so changing an approved translation also needs an approval (Crowdin editor, or the API: add the translation, then `POST /approvals`).
4. Sync back: `crowdin download -b master` in the same checkout. The output matches the integration's files byte for byte, so its next sync finds nothing to push.
5. Check `git diff`: the edited files should match your edits exactly (a mismatch means Crowdin still exports another translation). Commit and push to `l10n_master`; CI recomputes `percentages.json`.

# Local OpenLabs experiment credentials

1. With the user's authorization, use macOS Keychain for the Lab Token, whiteboard access key, gateway password, and code-server password. Keep credentials scoped to the pinned sandbox and the exact board environment; never substitute Mock or another Preview's credentials. Scope temporary internal-proxy passwords to the current experiment.
2. Reuse the existing controlled scripts to retrieve credentials on demand. Resolve Keychain access and any necessary hidden input before arming the experiment whenever possible. Do not start a sandbox solely to populate the credential cache.
3. If manual login is required, first verify the current login stage, copy only its correct credential to the macOS clipboard, and send a system notification with the exact next action. Do not replace the gateway password with the code-server password before the corresponding login page is confirmed.
4. Never write credential values to chat, logs, Git, command arguments, acceptance artifacts, or persisted whiteboard data. Use Keychain APIs and memory/anonymous pipes; pass server-secret updates through stdin. Keep notifications and errors redacted.
5. Preserve password authentication, exact Host/Origin checks, TLS verification, OS permission prompts, fixed sandbox identity and budget limits. Never widen Keychain ACLs or bypass a locked/denied Keychain. A denied Keychain read is not permission to silently switch credential sources.
6. Retain the existing independent watchdog and single-STOP/GET confirmation flow. Resolve its credential before startup and pass it through the existing anonymous pipe. After experiments, clear temporary copies/runtime configuration and retire per-experiment gateway credentials; retain only explicitly authorized reusable Keychain entries.
7. Prefer a small shared helper and the existing controller/runner over a new credential-management service or additional infrastructure.
