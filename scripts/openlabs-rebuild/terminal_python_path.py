"""Scoped Bash PATH repair. Default: read-only plan; never installs or calls APIs."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

BEGIN = '# >>> AI Builder L1 Python PATH >>>'
END = '# <<< AI Builder L1 Python PATH <<<'
BLOCK = '''# >>> AI Builder L1 Python PATH >>>
if [ -x "$HOME/.venvs/py/bin/python3" ]; then
  case ":$PATH:" in
    *":$HOME/.venvs/py/bin:"*) ;;
    *) export PATH="$HOME/.venvs/py/bin:$PATH" ;;
  esac
fi
# <<< AI Builder L1 Python PATH <<<
'''


def digest(data):
    return hashlib.sha256(data).hexdigest()


def repair(home, apply=False):
    home = Path(home)
    rc = home / '.bashrc'
    interpreter = home / '.venvs/py/bin/python3'
    if not interpreter.is_file() or not os.access(interpreter, os.X_OK):
        raise RuntimeError('existing_python_interpreter_missing')
    if rc.is_symlink() or (rc.exists() and not rc.is_file()):
        raise RuntimeError('bashrc_not_regular_file')
    before = rc.read_bytes() if rc.exists() else b''
    text = before.decode('utf-8')
    if BEGIN in text or END in text:
        if text.count(BEGIN) != 1 or text.count(END) != 1 or BLOCK not in text:
            raise RuntimeError('managed_block_conflict')
        return {'changed': False, 'managedBlockPresent': True, 'bashrcSHA256': digest(before)}
    after = before + (b'\n' if before and not before.endswith(b'\n') else b'') + BLOCK.encode()
    result = {'changed': False, 'planned': not apply, 'beforeSHA256': digest(before),
              'afterSHA256': digest(after), 'scope': 'bashrc_PATH_only'}
    if not apply:
        return result
    mode = stat.S_IMODE(rc.stat().st_mode) if rc.exists() else 0o600
    fd, temporary = tempfile.mkstemp(prefix='.ai-builder-path-', dir=home)
    staged = Path(temporary)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(after)
        os.chmod(staged, mode)
        if subprocess.run(['/bin/bash', '-n', str(staged)], capture_output=True).returncode:
            raise RuntimeError('bashrc_syntax_check_failed')
        if rc.exists():
            backup = home / ('.bashrc.ai-builder-path-' + digest(before)[:16] + '.bak')
            if backup.exists() or backup.is_symlink():
                if backup.is_symlink() or not backup.is_file() or backup.read_bytes() != before:
                    raise RuntimeError('backup_conflict')
            else:
                with backup.open('xb') as out:
                    os.chmod(backup, 0o600)
                    out.write(before)
        if (rc.read_bytes() if rc.exists() else b'') != before or rc.is_symlink():
            raise RuntimeError('bashrc_changed_during_patch')
        os.replace(staged, rc)
        result['changed'] = True
        result['backupCreatedForExistingFile'] = bool(before) or 'backup' in locals()
        return result
    finally:
        staged.unlink(missing_ok=True)


if __name__ == '__main__':
    if sys.argv[1:] not in ([], ['--plan'], ['--apply']):
        raise SystemExit('Use --plan or --apply')
    try:
        print(json.dumps(repair(Path.home(), apply=sys.argv[1:] == ['--apply'])))
    except (OSError, UnicodeError, RuntimeError):
        # Never print shell contents, environment values or raw exception data.
        print(json.dumps({'ok': False, 'failure': 'terminal_PATH_patch_refused'}))
        raise SystemExit(1)
