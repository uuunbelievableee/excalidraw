"""Offline only. Exercise the independent Preview guard with synthetic states."""

from contextlib import redirect_stderr, redirect_stdout
import hashlib
from io import StringIO
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
import os

from scripts.l1 import cloud_guard as cloud


def response(state="stopped", used=80, stamp="2026-10-01T10:00:00Z"):
    return {
        "sandbox": {"createdAt": stamp, "state": state},
        "usage": {"usedSeconds": used},
    }


class CloudGuardTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.ready = self.directory / "ready.json"
        self.mark = self.directory / "start.pending"
        self.target = cloud.identity(response())
        self.client = Mock(spec=cloud.guard.OpenLabs)
        self.client._request.return_value = response()
        self.spawn = self.enterContext(patch.object(cloud.subprocess, "Popen"))
        self.spawn.return_value.wait.return_value = 0
        self.parent = self.enterContext(patch.object(cloud.os, "getppid", return_value=200))
        self.now = 0
        self.clock = self.enterContext(patch.object(cloud, "time"))
        self.clock.time.side_effect = lambda: 10000 + self.now
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance
        self.messages = self.enterContext(redirect_stdout(StringIO()))
        self.enterContext(redirect_stderr(self.messages))

    def advance(self, seconds):
        self.now += seconds

    def supervise(self, stop_at=2, pending=True):
        def cancelled():
            if pending and self.ready.exists() and not self.mark.exists():
                window = json.loads(self.ready.read_text())
                self.assertEqual(window["identity"], self.target)
                self.assertEqual(window["deadlineMs"], 10780000)
                self.assertEqual(window["usedSeconds"], 80)
                self.mark.touch()
                os.utime(self.mark, (10000, 10000))
            return self.now >= stop_at

        return cloud.supervise(self.client, self.directory, 200, self.target, cancelled)

    def result(self):
        self.assertFalse(self.ready.exists())
        raw = (self.directory / "result.json").read_text()
        for private in (self.target, response()["sandbox"]["createdAt"], "fixture"):
            self.assertNotIn(private, self.messages.getvalue() + raw)
        return json.loads(raw)

    def test_creation_fingerprint_not_state_or_usage(self):
        value = response()["sandbox"]["createdAt"]
        self.assertEqual(self.target, hashlib.sha256(value.encode("utf-8")).hexdigest())
        self.assertEqual(self.target, cloud.identity(response("started", 200)))
        for data in (None, {}, {"sandbox": None}, response(stamp=0), response(stamp=" ")):
            with self.assertRaises(ValueError):
                cloud.identity(data)

    def test_private_directory_cannot_be_reused(self):
        self.directory.chmod(0o755)
        with self.assertRaises(ValueError):
            self.supervise()
        self.directory.chmod(0o700)
        self.mark.touch()
        with self.assertRaises(ValueError):
            self.supervise()
        self.client._request.assert_not_called()
        self.spawn.assert_not_called()

    def test_no_authorization_means_no_access(self):
        with patch.object(cloud.sys, "argv", ["cloud_guard", "--dir", str(self.directory)]):
            with self.assertRaises(SystemExit):
                cloud.main()
        self.spawn.assert_not_called()

    def test_refuse_changed_machine_non_stopped_or_invalid_usage(self):
        for value in (
            response(stamp="different"), response("starting"), response("started"),
            response(used=None), response(used=True), response(used=-1), response(used=10800),
        ):
            with self.subTest(value=value), tempfile.TemporaryDirectory() as folder:
                self.client._request.return_value = value
                self.assertFalse(cloud.supervise(
                    self.client, Path(folder), 200, self.target, lambda: False,
                ))
                self.assertFalse((Path(folder) / "ready.json").exists())
                self.assertEqual(json.loads((Path(folder) / "result.json").read_text())["reason"],
                                 "preflight")
        self.client.stop.assert_not_called()
        self.spawn.assert_not_called()

    def test_window_expires_without_marker_and_no_close(self):
        self.assertTrue(self.supervise(stop_at=1200, pending=False))
        self.assertEqual(self.now, 780)
        self.client._request.assert_called_once()
        self.client.stop.assert_not_called()
        self.spawn.assert_not_called()
        self.assertEqual(self.result()["reason"], "deadline")
        with self.assertRaises(ValueError):
            self.supervise()

    def test_revoke_parallel_with_stop_then_two_stopped_readings(self):
        self.client._request.side_effect = [
            response(), response("started"), response("stopped", 85),
            TimeoutError("fixture"), response("stopped", 86), response("stopped", 87),
        ]

        def stop():
            self.assertFalse(self.ready.exists())
            self.spawn.assert_called_once()
            self.spawn.return_value.wait.assert_not_called()

        self.client.stop.side_effect = stop
        self.assertTrue(self.supervise())
        self.assertEqual(self.now, 10)
        result = self.result()
        self.assertTrue(result["sameMachine"] and result["stopped"] and result["closed"])
        self.assertEqual(result["usageDelta"], 7)
        self.assertEqual(result["reason"], "signal")
        self.assertTrue(self.spawn.call_args.kwargs["start_new_session"])
        self.assertEqual(self.spawn.call_args.kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(self.spawn.call_args.args[0][-2:], ["scripts/l1/close_review.py",
                                                            str(self.directory)])

    def test_parent_loss_and_late_start_with_lost_stop_response(self):
        self.parent.side_effect = lambda: 200 if self.now < 1 else 1
        self.client._request.side_effect = [
            response(), *[response()] * 42, response("starting"),
            response("started"), response("started"), response(used=90), response(used=90),
        ]
        self.client.stop.side_effect = [TimeoutError("fixture"), None]
        self.assertTrue(self.supervise())
        self.assertEqual(self.client.stop.call_count, 2)
        self.assertEqual(self.result()["reason"], "orphaned")
        self.assertLess(self.now, 121)

    def test_uncertain_click_waits_90_seconds(self):
        self.assertTrue(self.supervise())
        self.assertEqual(self.now, 90)
        self.client.stop.assert_not_called()
        self.assertTrue(self.result()["stopped"])

    def test_revoke_failure_does_not_prevent_stopping(self):
        self.spawn.side_effect = OSError("fixture")
        self.client._request.side_effect = [response(), response("started"), response(), response()]
        self.assertFalse(self.supervise())
        self.client.stop.assert_called_once()
        self.assertTrue(self.result()["stopped"])
        self.assertFalse(self.result()["closed"])

    def test_changed_identity_can_never_authorize_stop(self):
        self.client._request.side_effect = [response(), response("started", stamp="different")]
        self.assertFalse(self.supervise())
        self.client.stop.assert_not_called()
        self.assertFalse(self.result()["sameMachine"])
        self.assertFalse(self.result()["stopped"])

    def test_network_timeout_cannot_claim_stop(self):
        self.client._request.side_effect = [response()] + [TimeoutError("fixture")] * 60
        self.spawn.return_value.wait.side_effect = subprocess.TimeoutExpired("fixture", 1)
        self.assertFalse(self.supervise(stop_at=1000))
        self.assertLess(self.now, 900)
        self.assertEqual(self.result()["reason"], "deadline")
        self.assertFalse(self.result()["stopped"])
        self.assertFalse(self.result()["closed"])


if __name__ == "__main__":
    unittest.main()
