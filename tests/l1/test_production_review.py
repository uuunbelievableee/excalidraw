"""Synthetic Production checks. No network, browser, keychain or cloud access."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[2]/"scripts/l1"), *sys.path]):
    import cloud_guard
    import production_review as prod
    import review


class ProductionReviewTests(unittest.TestCase):
    def setUp(self):
        self.out = self.enterContext(redirect_stdout(StringIO()))
        self.d = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="l1-review-"))).resolve()
        self.machine = {"sandbox": {"createdAt": "sample", "state": "stopped"},
                        "usage": {"usedSeconds": 27, "limitSeconds": 10800}}
        self.experiment = {
            "version": "abcdef01", "identity": cloud_guard.identity(self.machine),
            "usedSeconds": 27, "expires": int((time.time()+3600)*1000),
            "workspaceName": "l1-review-" + "d"*12,
        }
        self.files = {
            "nonce": "test", "worker": {"host": prod.PROJECT+"-abc-unbelievable1.vercel.app",
                                        "marker": "worker-test"},
            "worker-key": "test-key", "automation": "test-admin", "experiment": self.experiment,
            "reviewer": "assessment." + "b"*43, "issuer": "a"*64,
        }
        for name, value in self.files.items():
            prod.private(self.d / name, value)
        self.probe = self.enterContext(patch.object(prod, "control",
                return_value={**prod.EXPECTED, "padding": "A" * 1048576}))
        self.enterContext(patch.object(prod, "build_keychain_helper"))
        self.enterContext(patch.object(prod, "keychain", return_value="test-token"))
        self.status = self.enterContext(patch.object(prod, "OpenLabs"))
        self.status.return_value._request.return_value = self.machine
        self.enterContext(patch.object(prod, "revoke"))
        self.enterContext(patch.object(prod, "retire"))

    def replace(self, name, value):
        (self.d/name).unlink()
        prod.private(self.d/name, value)

    def test_probe_is_public_and_does_not_receive_vercel_or_app_access(self):
        prod.preflight(self.d)
        options = prod.checked_options(self.d)
        self.assertEqual(options["origin"], "https://ai-builder-l1-redo-20261229.vercel.app")
        self.assertEqual(options["mode"], "production")
        self.probe.assert_called_once_with(self.d, {**options, "action": "probe"}, timeout=100)
        recorded = self.out.getvalue() + (self.d/"production-probe").read_text()
        self.assertTrue(prod.load(self.d/"production-probe")["verifiedOneMiB"])
        self.assertNotIn("A" * 64, recorded)
        for key in ("share", "accessCode", "automation", "test-admin", "test-token", "test-key"):
            self.assertNotIn(key, recorded + json.dumps(options))
        self.replace("experiment", {**self.experiment, "version": "decaf123"})
        with self.assertRaisesRegex(ValueError, "public preflight mismatch"):
            prod.checked_options(self.d)

    def test_refuse_preview_credentials_missing_isolation_spent_or_foreign_run(self):
        for field, invalid in (
            ("reviewer", "reviewer." + "b"*43),
            ("experiment", {**self.experiment, "workspaceName": "ai-builder-l1"}),
            ("experiment", {**self.experiment, "usedSeconds": 9901}),
            ("experiment", {**self.experiment, "expires": int(time.time()*1000)+10000}),
            ("worker", {**self.files["worker"], "marker": "worker-another"}),
        ):
            self.replace(field, invalid)
            with self.subTest(field=field), self.assertRaises(ValueError):
                prod.preflight(self.d)
            self.replace(field, self.files[field])
        for name in ("trial", "start.pending", "guard.lock", "ready.json", "result.json"):
            (self.d/name).touch()
            with self.subTest(name=name), self.assertRaises(ValueError):
                prod.preflight(self.d)
            (self.d/name).unlink()
        self.probe.assert_not_called()

    def test_reject_weak_probe_changed_machine_usage_and_insufficient_quota(self):
        for name, value in (("anonymous", 302), ("anonymousAPI", 200), ("wrong", 200),
                            ("versionMatched", False), ("challenge", 503)):
            self.probe.return_value = {**prod.EXPECTED, name: value}
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "public entry probe"):
                prod.preflight(self.d)
        self.status.assert_not_called()
        for key, value in (("sandbox", {"createdAt": "different"}), ("sandbox", {"state": "started"}),
                           ("usage", {"usedSeconds": 20}), ("usage", {"limitSeconds": 926})):
            self.probe.return_value = {**prod.EXPECTED, "padding": "A" * 1048576}
            self.status.return_value._request.return_value = {
                **self.machine, key: {**self.machine[key], **value},
            }
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "machine or quota"):
                prod.preflight(self.d)
        self.assertFalse((self.d/"preflight").exists())

    def test_incomplete_stream_probe_cannot_authorize_a_run(self):
        for padding in (None, "A" * 1048575, "B" * 1048576):
            self.probe.return_value = {**prod.EXPECTED, "padding": padding}
            with self.assertRaisesRegex(ValueError, "worker stream probe"):
                prod.preflight(self.d)
        self.status.assert_not_called()
        self.assertFalse((self.d/"production-probe").exists())
        self.assertFalse((self.d/"preflight").exists())

    def test_only_vercel_worker_and_temporary_issuer_are_retired(self):
        def retired(directory, role):
            self.assertEqual(role, "worker")
            (directory/"worker.closed").touch()

        prod.retire.side_effect = retired
        self.assertTrue(prod.close(self.d))
        prod.retire.assert_called_once_with(self.d, "worker")
        prod.revoke.assert_called_once_with(self.d)
        for key in ("worker-key", "reviewer", "issuer"):
            self.assertFalse((self.d/key).exists())

    def test_guard_retires_worker_on_orphan_without_start_authority(self):
        client = Mock()
        client._request.return_value = self.machine
        self.enterContext(patch.object(cloud_guard.os, "getppid", side_effect=lambda:
                                       1 if (self.d/"ready.json").exists() else 123))
        with patch.object(cloud_guard.subprocess, "Popen") as cleanup:
            cleanup.return_value.wait.return_value = 0
            result = cloud_guard.supervise(
                client, self.d, 123, self.experiment["identity"], lambda: False, production=True,
            )
            self.assertTrue(result)
            self.assertEqual(cleanup.call_args.args[0][-4:],
                             ["scripts/l1/production_review.py", "--close", "--dir", str(self.d)])
            self.assertTrue(cleanup.call_args.kwargs["start_new_session"])
        client.stop.assert_not_called()
        client._request.assert_called_once()
        outcome = prod.load(self.d/"result.json")
        self.assertFalse(outcome["pending"])
        self.assertEqual(outcome["reason"], "orphaned")

    def test_orphan_after_issue_stops_and_checks_twice_even_if_cleanup_fails(self):
        def parent():
            if not (self.d/"ready.json").exists():
                return 123
            (self.d/"start.pending").touch()
            return 1

        client = Mock()
        stopped = {**self.machine, "usage": {"usedSeconds": 80}}
        client._request.side_effect = [
            self.machine, {**self.machine, "sandbox": {"createdAt": "sample", "state": "started"}},
            stopped, stopped,
        ]
        with patch.object(cloud_guard.os, "getppid", side_effect=parent), \
                patch.object(cloud_guard.time, "sleep"), \
                patch.object(cloud_guard.subprocess, "Popen", side_effect=OSError):
            self.assertFalse(cloud_guard.supervise(
                client, self.d, 123, self.experiment["identity"], lambda: False, production=True,
            ))
        client.stop.assert_called_once()
        self.assertEqual(client._request.call_count, 4)
        outcome = prod.load(self.d/"result.json")
        self.assertTrue(outcome["pending"] and outcome["stopped"] and outcome["sameMachine"])
        self.assertEqual(outcome["usageDelta"], 53)
        self.assertFalse(outcome["closed"])

    def test_two_pass_controller_mints_one_resume_ticket_only_after_guard(self):
        prod.preflight(self.d)
        (self.d/".l1-evidence").mkdir()
        guard = Mock(pid=321)
        guard.poll.return_value = None
        deadline = int((time.time()+775)*1000)

        def ready(command, _stdin, **kwargs):
            self.assertIn("--production-worker", command)
            self.assertTrue(kwargs["start_new_session"])
            self.assertFalse((self.d/"start.pending").exists())
            prod.private(self.d/"ready.json", {"pid": 321, "identity": self.experiment["identity"],
                                              "usedSeconds": 27, "deadlineMs": deadline})
            return guard

        def worker(directory, data, timeout):
            self.assertTrue((directory/"start.pending").exists())
            self.assertNotIn("share", data)
            self.assertEqual(data["origin"], prod.ORIGIN)
            self.assertEqual(data["deadlineMs"], deadline-3000)
            if data["action"] == "timing":
                self.assertRegex(data["accessCode"], r"^assessment\.[b]{43}\.\d{13}\.\d{13}\.[a-f0-9]{64}$")
                return {"ok": True, "sample": {"startupMs": 31000}}
            self.assertEqual(data["action"], "capture")
            self.assertRegex(data["accessCode"], r"^assessment\.[b]{43}\.\d{13}\.0\.[a-f0-9]{64}$")
            return {"ok": True, "exportVerified": True, "files": {"index.html": "PCFkb2N0eXBlIGh0bWw+"}}

        self.enterContext(patch.object(review.signal, "signal"))
        self.enterContext(patch.object(review.subprocess, "Popen"))
        self.enterContext(patch.multiple(review, ROOT=self.d, keychain=Mock(return_value="fixture"),
                                         build_keychain_helper=Mock(), start_private=Mock(side_effect=ready),
                                         control=Mock(side_effect=worker)))
        guard.wait.side_effect = lambda timeout: prod.private(self.d/"result.json", {
            "pending": True, "stopped": True, "sameMachine": True, "closed": True, "usedAfter": 80,
        })
        review.experiment(self.d, production=True)
        self.assertEqual(review.control.call_count, 2)
        guard.terminate.assert_called_once()
        guard.wait.assert_called_once()
        with self.assertRaisesRegex(ValueError, "spent"):
            review.experiment(self.d, production=True)
        self.assertNotIn(self.files["reviewer"], self.out.getvalue())
