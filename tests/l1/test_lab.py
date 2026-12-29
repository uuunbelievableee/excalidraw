"""Exercise launcher ordering with fake processes and disposable files only."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import warnings

from scripts.l1 import lab


class LabTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(lab.sys, "platform", "darwin"))
        self.enterContext(patch.object(lab.tempfile, "mkdtemp", return_value=str(self.directory)))
        self.popen = self.enterContext(patch.object(lab.subprocess, "Popen"))
        self.guard = Mock(pid=1234)
        self.guard.poll.return_value = None
        self.guard.wait.return_value = 0
        self.service = Mock()
        self.service.poll.return_value = None

    def test_failed_preflight_never_serves(self):
        self.guard.poll.return_value = 1
        self.guard.wait.return_value = 1
        self.popen.side_effect = [self.guard, Mock()]
        with self.assertRaises(RuntimeError):
            lab.run(self.directory, "fixture", 120)
        self.assertEqual(self.popen.call_count, 2)
        self.assertTrue(self.popen.call_args_list[0].kwargs["start_new_session"])

    def test_insecure_input_fallback_aborts_before_reading(self):
        def fallback(prompt):
            warnings.warn("No echo suppression", lab.getpass.GetPassWarning)
            self.fail("Interactive fallback must not read any input")

        with patch.object(lab.sys.stdin, "isatty", return_value=True), \
             patch.object(lab.getpass, "getpass", side_effect=fallback):
            with self.assertRaisesRegex(ValueError, "Hidden input unavailable"):
                lab.read_token(False)
        self.popen.assert_not_called()

    def test_interruption_stops_service_and_awaits_independent_guard(self):
        state = self.directory / "state"
        state.mkdir()
        ready = state / "ready.json"
        ready.touch()
        (state / "start.pending").touch()
        (state / "start.uncertain").touch()
        (state / "start.requested").touch()
        self.guard.terminate.side_effect = ready.unlink
        self.popen.side_effect = [self.guard, Mock(), self.service]
        with patch.object(lab.time, "sleep", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                lab.run(self.directory, "fixture", 120)
        self.guard.terminate.assert_called_once()
        self.service.terminate.assert_called_once()
        self.guard.wait.assert_called_once()
        self.service.wait.assert_called_once()
        for call in self.popen.call_args_list:
            self.assertNotIn("fixture", str(call.args))
        self.assertFalse(state.exists())

    def test_empty_or_cancelled_input_never_reaches_guard(self):
        with patch.object(lab.sys, "argv", ["lab", "--confirm-exclusive-use", "--mac-prompt"]), \
             patch.object(lab.subprocess, "run", return_value=Mock(stdout="")), \
             patch.object(Path, "is_file", return_value=True), \
             patch.object(lab.sys, "stderr"):
            with self.assertRaises(SystemExit):
                lab.main()
        self.popen.assert_not_called()
