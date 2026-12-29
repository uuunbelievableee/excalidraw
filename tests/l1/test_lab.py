"""Exercise launcher ordering with fake processes and disposable files only."""

from pathlib import Path
import socket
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
        with patch.object(lab, "keychain") as storage, self.assertRaises(RuntimeError):
            lab.run(self.directory, "fixture", 120, save_to="helper")
        storage.assert_not_called()
        self.assertEqual(self.popen.call_count, 2)
        self.assertTrue(self.popen.call_args_list[0].kwargs["start_new_session"])

    def test_only_child_stdin_carries_the_value(self):
        def child(command, *, stdin, **options):
            self.assertNotIn("fixture", str((command, options)))
            self.assertEqual(stdin.read(), b"fixture")
            return self.guard

        self.popen.side_effect = child
        self.assertIs(lab.start_private(["guard"], "fixture"), self.guard)

    def test_one_automated_run_always_closes_immediately(self):
        state = self.directory / "state"
        state.mkdir()
        ready = state / "ready.json"
        ready.write_text('{"deadlineMs": 9999999999999}')
        (self.directory / "listening").touch()
        self.guard.terminate.side_effect = ready.unlink
        self.popen.side_effect = [self.guard, Mock(), self.service]
        with patch.object(lab.subprocess, "run") as browser, patch.object(lab.sys, "stdout"):
            lab.run(self.directory, "fixture", 780, resume_only=True, evidence=True)
        browser.assert_called_once()
        self.assertIn("--evidence", browser.call_args.args[0])
        self.assertNotIn("fixture", str(browser.call_args))
        self.guard.terminate.assert_called_once()
        self.service.terminate.assert_called_once()
        self.assertFalse(state.exists())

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
        ready.write_text('{"deadlineMs": 100000}')
        (state / "start.pending").touch()
        (state / "start.uncertain").touch()
        (state / "start.requested").touch()
        self.guard.terminate.side_effect = ready.unlink
        self.popen.side_effect = [self.guard, Mock(), self.service]
        with patch.object(lab.time, "sleep", side_effect=KeyboardInterrupt), \
             patch.object(lab.sys, "stdout"):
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

    def test_keychain_read_and_add_use_only_anonymous_socket(self):
        def helper(argv, **options):
            self.assertNotIn("fixture", str(argv))
            self.assertEqual(options["stdout"], lab.subprocess.DEVNULL)
            self.assertEqual(options["stderr"], lab.subprocess.DEVNULL)
            fd, = options["pass_fds"]
            with socket.socket(fileno=lab.os.dup(fd)) as channel:
                if argv[1] == "read":
                    channel.sendall(b"fixture")
                else:
                    self.assertEqual(channel.recv(1024), b"fixture")
            return Mock(returncode=0)

        with patch.object(lab.subprocess, "run", side_effect=helper):
            lab.keychain("helper", "fixture")
            self.assertEqual(lab.keychain("helper"), "fixture")

    def test_only_missing_item_can_trigger_initial_enrollment(self):
        with patch.object(lab.subprocess, "run", return_value=Mock(returncode=44)):
            self.assertIsNone(lab.keychain("helper"))
            with self.assertRaises(RuntimeError):
                lab.keychain("helper", "fixture")
        with patch.object(lab.subprocess, "run", return_value=Mock(returncode=1)):
            with self.assertRaises(RuntimeError):
                lab.keychain("helper")

    def test_saved_value_skips_dialog_and_enrollment(self):
        def credentials(*_, **options):
            (Path(options["env"]["TMPDIR"]) / "l1-access-test").mkdir()

        with patch.object(lab.sys, "argv", ["lab", "--confirm-exclusive-use", "--mac-keychain"]), \
             patch.object(lab, "build_keychain_helper", return_value="helper"), \
             patch.object(Path, "is_file", return_value=True), \
             patch.object(lab, "keychain", return_value="fixture"), \
             patch.object(lab, "read_token") as prompt, patch.object(lab, "run") as run, \
             patch.object(lab.subprocess, "run", side_effect=credentials), \
             patch.object(lab.sys, "stdout"):
            lab.main()
            prompt.assert_not_called()
            self.assertEqual(run.call_args.args[1], "fixture")
            self.assertIsNone(run.call_args.kwargs["save_to"])

    def test_verification_failure_stops_before_serving(self):
        state = self.directory / "state"
        state.mkdir()
        ready = state / "ready.json"
        ready.write_text('{"deadlineMs": 9999999999999}')
        self.guard.terminate.side_effect = ready.unlink
        self.popen.side_effect = [self.guard, Mock()]
        with patch.object(lab, "keychain", side_effect=[None, "unverified"]), \
             patch.object(lab.sys, "stdout"), self.assertRaises(RuntimeError):
            lab.run(self.directory, "fixture", 120, save_to="helper")
        self.guard.terminate.assert_called_once()
        self.assertEqual(self.popen.call_count, 2)
