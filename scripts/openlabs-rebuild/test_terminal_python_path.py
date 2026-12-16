"""Local temporary homes and Bash only; no cloud or real home modifications."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import terminal_python_path as p


class TerminalPathTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.rc = self.home / '.bashrc'
        self.python = self.home / '.venvs/py/bin/python3'
        self.python.parent.mkdir(parents=True)
        self.python.write_text('#!/bin/sh\nprintf "Python fixture\\n"\n')
        self.python.chmod(0o700)

    def test_plan_writes_nothing(self):
        self.rc.write_text('export PATH=/usr/bin:/bin\n')
        before = self.rc.read_bytes()
        result = p.repair(self.home)
        self.assertTrue(result['planned'])
        self.assertEqual(self.rc.read_bytes(), before)
        self.assertEqual(list(self.home.glob('*.bak')), [])

    def test_fresh_interactive_bash_uses_existing_python_and_preserves_path(self):
        before = b'export PATH=/usr/bin:/bin\n'
        self.rc.write_bytes(before)
        self.assertTrue(p.repair(self.home, apply=True)['changed'])
        command = 'command -v python3; python3; printf "%s\\n" "$PATH"; command -v ls'
        result = subprocess.run(['/bin/bash', '--noprofile', '--rcfile', str(self.rc), '-ic', command],
                                env={'HOME': str(self.home), 'PATH': '/usr/bin:/bin'},
                                capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0)
        self.assertIn(str(self.python), result.stdout)
        self.assertIn('Python fixture', result.stdout)
        self.assertIn(str(self.python.parent) + ':/usr/bin:/bin', result.stdout)
        backup = next(self.home.glob('.bashrc.ai-builder-path-*.bak'))
        self.assertEqual(backup.read_bytes(), before)
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)

    def test_repeat_is_idempotent_and_keeps_backup(self):
        self.rc.write_text('# existing\n')
        p.repair(self.home, apply=True)
        first = self.rc.read_bytes()
        self.assertFalse(p.repair(self.home, apply=True)['changed'])
        self.assertEqual(self.rc.read_bytes(), first)
        self.assertEqual(len(list(self.home.glob('.bashrc.ai-builder-path-*.bak'))), 1)

    def test_missing_interpreter_refuses_before_any_writes(self):
        self.python.unlink()
        with self.assertRaisesRegex(RuntimeError, 'interpreter_missing'):
            p.repair(self.home, apply=True)
        self.assertFalse(self.rc.exists())

    def test_symlink_and_modified_managed_block_are_refused(self):
        target = self.home / 'original'
        target.write_text('# unchanged\n')
        self.rc.symlink_to(target)
        with self.assertRaisesRegex(RuntimeError, 'regular_file'):
            p.repair(self.home, apply=True)
        self.assertEqual(target.read_text(), '# unchanged\n')
        self.rc.unlink()
        self.rc.write_text(p.BEGIN + '\n# manually edited\n' + p.END + '\n')
        with self.assertRaisesRegex(RuntimeError, 'managed_block_conflict'):
            p.repair(self.home, apply=True)

    def test_bad_shell_syntax_leaves_original_untouched(self):
        self.rc.write_text('if broken syntax\n')
        with self.assertRaisesRegex(RuntimeError, 'syntax_check_failed'):
            p.repair(self.home, apply=True)
        self.assertEqual(self.rc.read_text(), 'if broken syntax\n')
        self.assertEqual(list(self.home.glob('.ai-builder-path-*')), [])


if __name__ == '__main__':
    unittest.main()
