"""Offline failure injection; no token lookup or network traffic."""
import ssl
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch, Mock
import openlabs_runtime as runtime


def snapshot(state="started", identity=runtime.EXPECTED):
    return {"sandbox": {"state": state, "createdAt": identity}}


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.client = runtime.OpenLabs("plk_OFFLINE_TEST")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        p = patch.object(runtime, "MARKER", Path(self.tmp.name)/"marker")
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(runtime.time, "sleep")
        p.start()
        self.addCleanup(p.stop)

    def test_tls_read_recovers(self):
        with patch.object(self.client, "_once", side_effect=[ssl.SSLError(), snapshot()]) as call:
            self.assertEqual(self.client.status(), snapshot())
            self.assertEqual(call.call_count, 2)

    def test_reads_stop_after_three(self):
        with patch.object(self.client, "_once", side_effect=urllib.error.URLError("offline")) as call:
            with self.assertRaises(RuntimeError): self.client.status()
            self.assertEqual(call.call_count, 3)

    def test_posts_never_retried(self):
        with patch.object(self.client, "_once", side_effect=ssl.SSLError()) as call:
            with self.assertRaises(RuntimeError): self.client._call("POST", "/sandbox/exec")
            self.assertEqual(call.call_count, 1)

    def test_absent_or_different_workspace_never_created(self):
        for value in ({"sandbox": None}, snapshot("stopped", "other")):
            with patch.object(self.client, "_once", return_value=value) as call:
                with self.assertRaises(RuntimeError): self.client.create()
                self.assertEqual([c.args[0] for c in call.call_args_list], ["GET"])

    def test_ambiguous_resume_uses_get_not_second_post(self):
        with patch.object(self.client, "_once", side_effect=[snapshot("stopped"), ssl.SSLError(), snapshot()]) as call:
            self.assertEqual(self.client.create().state, "started")
            self.assertEqual([c.args[0] for c in call.call_args_list], ["GET", "POST", "GET"])
            self.assertTrue(runtime.MARKER.exists())

    def test_cleanup_retains_marker_on_network_failure(self):
        runtime.MARKER.touch()
        with patch.object(self.client, "_once", side_effect=ssl.SSLError()):
            with self.assertRaises(RuntimeError): runtime.cleanup(self.client)
        self.assertTrue(runtime.MARKER.exists())

    def test_stop_response_is_not_stop_confirmation(self):
        runtime.MARKER.touch()
        with patch.object(self.client, "_once", return_value=snapshot()):
            with self.assertRaises(RuntimeError): runtime.cleanup(self.client)
        self.assertTrue(runtime.MARKER.exists())

    def test_confirmed_stop_clears_marker(self):
        runtime.MARKER.touch()
        with patch.object(self.client, "_once", side_effect=[snapshot(), {}, snapshot("stopped")]):
            runtime.cleanup(self.client)
        self.assertFalse(runtime.MARKER.exists())

    def test_redirect_is_rejected(self):
        self.assertIsNone(runtime.NoRedirect().redirect_request(None, None, 302, "", {}, "https://example.com"))

    def test_no_delete(self):
        with self.assertRaises(RuntimeError): self.client._call("DELETE", "/sandbox")


if __name__ == "__main__": unittest.main()
