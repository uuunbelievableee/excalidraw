# Fresh integrated-terminal python3: minimal follow-up plan

## Evidence already available

At 23:40:37 CST the integrated bash terminal returned `python3: command not found`.
At 23:43:51 the user found `/home/daytona/.venvs/py/bin/python3`, activated
`/home/daytona/.venvs/py/bin/activate`, obtained Python 3.12.15 and successfully ran
`/home/daytona/ai-builder-workspace/hello.py`. VIRTUAL_ENV was empty before
activation. No Python package installation is required by this evidence.

The official brief section 9 says the sandbox's first exec can add the virtual
environment to ~/.profile and suggests opening a new VS Code terminal. Existing
API exec reported Python 3.12.15, while the integrated bash did not find it. The
confirmed issue is an environment/startup-path difference; the exact shell-file
cause has not been inspected and is not asserted as fact.

## Next authorized cloud window only

1. Record only non-secret interpreter facts in a brand-new integrated terminal:
   shell/login mode, `command -v python3`, `python3 --version`, and whether
   VIRTUAL_ENV is present. Compare the same facts in API exec. Inspect relevant
   PATH initialization lines in ~/.profile and ~/.bashrc without copying secrets
   or full environment/config dumps into logs.
2. First try the course's existing profile initialization/new-terminal path. If
   that is sufficient, make no code/config changes.
3. If the code-server/PTY environment genuinely omits the verified interpreter,
   propose a scoped PATH prefix using the existing `$HOME/.venvs/py/bin` for the
   code-server child/new integrated terminals. Preserve standard PATH entries;
   don't hardcode a user-specific absolute home or reinstall Python. Validate
   startup scripts don't overwrite the scoped value. Change only the proven
   cause, not all candidate locations.
4. Back up only the changed non-secret setting, make the minimal patch and open a
   **new** terminal. Run `python3 --version` and `python3 hello.py` directly, with
   no source/activation command. Confirm output and repeat after page refresh.
5. Roll back if a new terminal loses existing commands or selects the wrong
   interpreter; keep the already working explicit activation as the fallback.

This document is a prepared plan only. No cloud settings, launch environment,
validated communication logic or credentials were changed during archival.
