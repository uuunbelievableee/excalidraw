"""No provider calls, local state files or real timers in these tests."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
import unittest
from unittest.mock import MagicMock, Mock, patch

from scripts.l1 import guard


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.client = Mock(spec=guard.OpenLabs)
        self.client.status.return_value = ("stopped", 123)
        self.now = 0
        self.clock = self.enterContext(patch.object(guard, "time"))
        self.clock.time.side_effect = lambda: 10000 + self.now
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance
        self.out = self.enterContext(redirect_stdout(StringIO()))
        self.directory = MagicMock()
        self.ready, self.pending, self.marker = Mock(), Mock(), Mock()
        self.inflight, self.uncertain = Mock(), Mock()
        self.directory.__truediv__.side_effect = {
            "ready.json": self.ready, "ready.tmp": self.pending,
            "start.requested": self.marker,
            "start.pending": self.inflight,
            "start.uncertain": self.uncertain,
        }.__getitem__
        for record in (self.marker, self.inflight, self.uncertain):
            record.stat.side_effect = FileNotFoundError

    def mark(self, record, issued_at=0):
        record.stat.side_effect = None
        record.stat.return_value.st_mtime = 10000 + issued_at

    def advance(self, seconds):
        self.now += seconds

    def supervise(self, seconds=5, cancelled=lambda: False):
        guard.supervise(self.client, self.directory, seconds, cancelled)

    def test_requires_explicit_confirmation_and_bounded_window(self):
        with patch.object(guard.sys, "argv", ["guard", "--seconds", "100", "--dir", "/tmp/example"]):
            with redirect_stderr(StringIO()), self.assertRaises(SystemExit) as result:
                guard.main()
            self.assertEqual(result.exception.code, 2)
        for seconds in (0, -1, 901):
            with self.assertRaises(ValueError):
                self.supervise(seconds)
        self.client.status.assert_not_called()

    def test_never_opens_or_stops_existing_or_unknown_machine(self):
        for state in ("started", "starting", "stopping", "error", ""):
            self.client.status.return_value = (state, 0)
            with self.assertRaises(ValueError):
                self.supervise()
        self.pending.replace.assert_not_called()
        self.client.stop.assert_not_called()

    def test_deadline_without_local_start(self):
        self.supervise(seconds=900)
        self.directory.mkdir.assert_called_once_with(mode=0o700)
        self.assertEqual(self.now, 900)
        data = json.loads(self.pending.write_text.call_args.args[0])
        self.assertEqual(data, {"pid": guard.os.getpid(), "deadlineMs": 10900000})
        self.pending.replace.assert_called_once_with(self.ready)
        self.ready.unlink.assert_called_once_with(missing_ok=True)
        self.client.stop.assert_not_called()
        self.client.status.assert_called_once()

    def test_resume_only_requires_stopped_before_and_after(self):
        self.client.status.return_value = ("absent", None)
        with self.assertRaises(ValueError):
            guard.supervise(self.client, self.directory, 780, lambda: False, resume_only=True)
        self.pending.replace.assert_not_called()
        self.client.stop.assert_not_called()
        self.client.status.side_effect = [("absent", None), ("absent", None),
                                          ("stopped", 110), ("stopped", 110)]
        usage = guard.stop_and_verify(self.client, 0, 30, require_stopped=True)
        self.assertEqual(usage, 110)
        self.assertIn("Final GET state: stopped", self.out.getvalue())

    def test_expired_preflight_does_not_publish(self):
        def slow_status():
            self.advance(5)
            return "absent", 0

        self.client.status.side_effect = slow_status
        with self.assertRaises(TimeoutError):
            self.supervise()
        self.pending.replace.assert_not_called()

    def test_early_close_revokes_first_then_stops_late_start_and_verifies(self):
        self.mark(self.marker)
        self.client.status.side_effect = [
            ("absent", 0),
            ("absent", 0),
            ("stopped", 0),
            ("starting", 0),
            ValueError("HTTP 409"),
            ("started", 5),
            ("started", 7),
            ("stopping", 9),
        ] + [("stopped", 10)] * 30

        def stop():
            self.ready.unlink.assert_called_once_with(missing_ok=True)
            if self.client.stop.call_count == 1:
                raise TimeoutError()

        self.client.stop.side_effect = stop
        self.supervise(seconds=780, cancelled=lambda: self.now >= 1)
        self.assertEqual(self.client.stop.call_count, 2)
        self.assertEqual(self.now, 55)
        self.assertIn("0 -> 10", self.out.getvalue())

    def test_late_second_start_during_shutdown(self):
        self.mark(self.marker)
        self.client.status.side_effect = [
            ("stopped", 0),
            ("started", 1),
            ("stopped", 2),
            ("stopped", 2),
            ("started", 3),
        ] + [("stopped", 4)] * 30
        self.supervise()
        self.assertEqual(self.client.stop.call_count, 2)
        self.assertIn("0 -> 4", self.out.getvalue())

    def test_requested_start_that_never_happens(self):
        self.mark(self.uncertain)
        self.supervise()
        self.assertEqual(self.now, 55)
        self.client.stop.assert_not_called()

    def test_uncertain_late_start_overrides_old_success(self):
        self.mark(self.marker)
        self.mark(self.uncertain, issued_at=119)
        self.client.status.side_effect = [
            ("stopped", 0),
            *[("stopped", 1)] * 23,
            ("started", 2),
            *[("stopped", 3)] * 8,
        ]
        self.supervise(seconds=120)
        self.client.stop.assert_called_once()
        self.assertEqual(self.now, 174)

    def test_normal_close_has_no_unnecessary_delay(self):
        self.mark(self.marker)
        self.client.status.side_effect = [
            ("stopped", 0), ("started", 120), ("stopped", 121), ("stopped", 121),
        ]
        self.supervise(seconds=120)
        self.client.stop.assert_called_once()
        self.assertEqual(self.now, 124)

    def test_rejection_arriving_after_revocation_avoids_unrelated_stop(self):
        self.mark(self.inflight)

        def rejected():
            self.ready.unlink.assert_called_once()
            if self.now >= 6:
                self.inflight.stat.side_effect = FileNotFoundError
                return False
            return True

        self.inflight.exists.side_effect = rejected
        self.client.status.side_effect = [("stopped", 0), ("started", 1)]
        self.supervise()
        self.client.status.assert_called_once()
        self.client.stop.assert_not_called()

    def test_crashed_launcher_pending_marker_still_stops(self):
        self.mark(self.inflight)
        self.client.status.side_effect = [
            ("stopped", 0), ("started", 55), ("stopped", 56), ("stopped", 56),
        ]
        self.supervise()
        self.client.stop.assert_called_once()
        self.assertEqual(self.now, 59)

    def test_unverified_stop_fails_with_gate_closed(self):
        self.mark(self.marker)
        self.client.status.side_effect = [("absent", 0), ("started", 1)] + [OSError()] * 45
        with self.assertRaises(TimeoutError):
            self.supervise()
        self.ready.unlink.assert_called_once()
        self.client.stop.assert_called_once()
        self.assertLessEqual(self.now, 95)
        self.assertEqual(self.out.getvalue(), "")


class TransportTests(unittest.TestCase):
    def setUp(self):
        connection = self.enterContext(patch.object(guard, "HTTPSConnection"))
        self.http = connection.return_value
        self.response = self.http.getresponse.return_value
        self.client = guard.OpenLabs("")

    def test_only_fixed_status_and_stop_endpoints(self):
        self.response.status = 200
        self.response.read.return_value = b'{"sandbox": null, "usage": {"usedSeconds": 65}}'
        self.assertEqual(self.client.status(), ("absent", 65))
        self.response.status = 404
        self.assertEqual(self.client.status(), ("absent", None))
        self.response.status = 204
        self.client.stop()
        self.assertEqual([call.args[:2] for call in self.http.request.call_args_list], [
            ("GET", guard.API), ("GET", guard.API), ("POST", guard.API + "/stop")
        ])

    def test_redirect_and_unknown_response_fail_closed(self):
        self.response.status = 302
        with self.assertRaises(ValueError):
            self.client.status()
        self.http.request.assert_called_once()
        self.response.status = 404
        for payload in (b"<html>Not Found</html>", b"null"):
            self.response.read.return_value = payload
            with self.assertRaises(ValueError):
                self.client.status()
        self.response.status = 200
        for payload in (b"{}", b'{"sandbox": {}}', b"not JSON"):
            self.response.read.return_value = payload
            with self.assertRaises(ValueError):
                self.client.status()


if __name__ == "__main__":
    unittest.main()
