"""Preview operator failure paths. No credentials, deployment or network."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[2]/"scripts/l1"), *sys.path]):
    import review


class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.output = self.enterContext(redirect_stdout(StringIO()))
        self.close = self.enterContext(patch.object(review, "close", return_value=True))
        self.guard = Mock(pid=123)
        self.guard.poll.return_value = None

    def test_preflight_cleanup_only_after_guard_exits(self):
        self.guard.wait.side_effect = subprocess.TimeoutExpired("fixture", 125)
        with self.assertRaises(subprocess.TimeoutExpired):
            review.finish_guard(self.guard, self.directory)
        self.close.assert_not_called()
        self.guard.wait.side_effect = None
        self.guard.poll.return_value = 1
        review.private(self.directory/"result.json", {"pending": False})
        with self.assertRaisesRegex(ValueError, "check guard"):
            review.finish_guard(self.guard, self.directory)
        self.close.assert_called_once_with(self.directory)

    def test_bad_report_preserves_metrics_and_continues_without_second_start(self):
        directory = self.directory
        (directory/".l1-evidence").mkdir()
        now = time.time()
        review.private(directory/"experiment", {"identity":"machine", "usedSeconds":30,
                                               "expires":int((now+3600)*1000)})
        review.private(directory/"preflight", now)
        review.private(directory/"ready.json", {"pid":123, "identity":"machine", "usedSeconds":30,
                                               "deadlineMs":int((now+775)*1000)})
        self.guard.wait.side_effect = lambda timeout: review.private(directory/"result.json", {
            "pending":True, "stopped":True, "sameMachine":True, "closed":True, "usedAfter":60,
        })
        for key, value in (("ROOT", directory), ("check_dir",Mock()),
                           ("start_private",Mock(return_value=self.guard)), ("ticket",Mock(return_value="unused")),
                           ("keychain",Mock(return_value="fixture")), ("build_keychain_helper",Mock()),
                           ("options",Mock(return_value={"origin":"unused"}))):
            self.enterContext(patch.object(review,key,value))
        self.enterContext(patch.object(review.signal,"signal"))
        self.enterContext(patch.object(review.subprocess,"Popen"))
        status = self.enterContext(patch.object(review,"OpenLabs"))
        status.return_value._request.return_value={"sandbox":{"state":"started"}}
        self.enterContext(patch.object(review,"identity",return_value="machine"))
        control = self.enterContext(patch.object(review,"control",side_effect=[
            {"ok":False, "partial":{"inputMs":17000}, "files":{"index.html":"invalid-private"}},
            {"ok":True, "files":{"index.html":"PCFkb2N0eXBlIGh0bWw+"}},
        ]))
        with self.assertRaisesRegex(ValueError,"incomplete evidence"):
            review.experiment(directory)
        self.assertEqual([c.args[1]["action"] for c in control.call_args_list], ["timing","capture"])
        dest = Path(json.loads((directory/"evidence").read_text()))
        metrics = review.load(dest/"timing.json")
        self.assertEqual(metrics,{"ok":False,"partial":{"inputMs":17000}})
        self.assertEqual(control.call_args.args[1]["timing"],metrics)
        self.assertTrue((dest/"capture/index.html").is_file())
        self.assertNotIn("invalid-private",self.output.getvalue())
        self.close.assert_not_called()
        self.guard.wait.assert_called_once()

    def test_capture_without_report_is_incomplete(self):
        _, saved=review.record_pass({"ok":True},self.directory,"capture")
        self.assertFalse(saved)
        self.assertEqual(review.load(self.directory/"capture.json"),{"ok":True})
