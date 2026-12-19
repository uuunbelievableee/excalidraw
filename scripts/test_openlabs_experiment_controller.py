import json
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
CONTROLLER = ROOT / "scripts" / "openlabs_experiment_controller.py"
EXPECTED = "2026-12-14T18:35:59.828644+00:00"


def wait_for_phase(state_file: Path, phases: set[str], timeout: float = 6.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            state = json.loads(state_file.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.03)
            continue
        if state.get("phase") in phases:
            return state
        time.sleep(0.03)
    raise AssertionError(f"watchdog did not reach one of {sorted(phases)}")


class DetachedWatchdogTests(unittest.TestCase):
    def run_scenario(self, scenario: str) -> tuple[Path, dict, dict]:
        runtime_root = Path(tempfile.mkdtemp(prefix="openlabs-controller-test-"))
        self.addCleanup(shutil.rmtree, runtime_root, ignore_errors=True)
        state_dir = runtime_root / "runtime"
        # The controller exits immediately; only the detached watcher remains.
        parent = subprocess.run(
            [
                sys.executable,
                str(CONTROLLER),
                "--simulate-launch",
                "--state-dir",
                str(state_dir),
                "--budget-seconds",
                "900",
                "--reserve-seconds",
                "300",
                "--scenario",
                scenario,
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=3,
        )
        self.assertEqual(parent.returncode, 0, parent.stderr)
        phases = {"identity_mismatch"} if scenario == "wrong-identity" else {"stop_confirmed"}
        state = wait_for_phase(state_dir / "state.json", phases)
        sim = json.loads((state_dir / "simulation.json").read_text(encoding="utf-8"))
        return runtime_root, state, sim

    def test_codex_parent_exit_does_not_stop_watchdog(self):
        runtime, state, sim = self.run_scenario("codex-interruption")
        self.assertEqual(state["phase"], "stop_confirmed")
        self.assertEqual(sim["stopRequests"], 1)
        self.assertEqual(sim["state"], "stopped")
        meta = json.loads((runtime / "runtime" / "watchdog.json").read_text())
        self.assertTrue(meta["detached"])
        self.assertEqual(meta["sessionId"], meta["pid"])
        persisted = (runtime / "runtime" / "state.json").read_text()
        self.assertNotIn("plk_", persisted)

    def test_browser_disconnect_is_irrelevant_to_watchdog(self):
        _, state, sim = self.run_scenario("browser-disconnect")
        self.assertEqual(state["phase"], "stop_confirmed")
        self.assertEqual(sim["stopRequests"], 1)
        self.assertFalse(sim["browserConnected"])

    def test_no_user_response_still_times_out(self):
        _, state, sim = self.run_scenario("no-response")
        self.assertEqual(state["phase"], "stop_confirmed")
        self.assertEqual(sim["stopRequests"], 1)
        self.assertFalse(sim["operatorResponding"])

    def test_experiment_timeout_uses_one_stop_and_get_confirmation(self):
        _, state, sim = self.run_scenario("timeout")
        self.assertEqual(state["phase"], "stop_confirmed")
        self.assertEqual(sim["stopRequests"], 1)
        self.assertGreaterEqual(sim["getRequests"], 2)

    def test_manual_stop_request_uses_same_single_stop_path(self):
        _, state, sim = self.run_scenario("manual-stop")
        self.assertEqual(state["phase"], "stop_confirmed")
        self.assertEqual(sim["stopRequests"], 1)

    def test_identity_mismatch_never_stops_another_sandbox(self):
        _, state, sim = self.run_scenario("wrong-identity")
        self.assertEqual(state["phase"], "identity_mismatch")
        self.assertNotEqual(sim["createdAt"], EXPECTED)
        self.assertEqual(sim["stopRequests"], 0)

    def test_credential_uses_pipe_and_is_absent_from_argv_env_and_logs(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import start_watchdog

        class CapturePipe:
            def __init__(self):
                self.data = b""

            def write(self, value):
                self.data += value

            def flush(self):
                pass

            def close(self):
                pass

        class FakeProcess:
            pid = 12345

            def __init__(self):
                self.stdin = CapturePipe()

            def terminate(self):
                pass

            def wait(self, timeout=None):
                return 0

        with tempfile.TemporaryDirectory() as temp_dir:
            process = FakeProcess()
            token = "plk_PRIVATE_TEST_FIXTURE"
            with patch("openlabs_experiment_controller.subprocess.Popen", return_value=process) as popen, patch(
                "openlabs_experiment_controller.os.getsid", return_value=12345
            ):
                start_watchdog(token, Path(temp_dir), 900, 300)
            command = popen.call_args.args[0]
            child_env = popen.call_args.kwargs["env"]
            self.assertNotIn(token, command)
            self.assertNotIn("OPENLABS_TOKEN", child_env)
            self.assertEqual(process.stdin.data, (token + "\n").encode())
            self.assertTrue(popen.call_args.kwargs["start_new_session"])
            self.assertIs(popen.call_args.kwargs["stdout"], subprocess.DEVNULL)
            self.assertIs(popen.call_args.kwargs["stderr"], subprocess.DEVNULL)
            metadata = Path(temp_dir) / "watchdog.json"
            self.assertNotIn(token, metadata.read_text())

    def test_vite_receives_token_only_in_server_process_environment(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import launch_local_vite

        class FakeProcess:
            pid = 24680

        with tempfile.TemporaryDirectory() as temp_dir:
            env_file = Path(temp_dir) / "local.env"
            env_file.write_text(
                "LOCAL_VSCODE_HTTPS_ENABLED=true\n"
                "LOCAL_VSCODE_TLS_CERT_FILE=/tmp/test-cert.pem\n"
                "VSCODE_SESSION_ACCESS_KEY=" + "a" * 64 + "\n",
                encoding="utf-8",
            )
            with patch("openlabs_experiment_controller.subprocess.Popen", return_value=FakeProcess()) as popen:
                launch_local_vite("plk_PRIVATE_TEST_FIXTURE", str(env_file))
            command = popen.call_args.args[0]
            child_env = popen.call_args.kwargs["env"]
            self.assertNotIn("plk_PRIVATE_TEST_FIXTURE", command)
            self.assertEqual(child_env["OPENLABS_TOKEN"], "plk_PRIVATE_TEST_FIXTURE")
            self.assertEqual(child_env["VSCODE_SESSION_PROVIDER"], "openlabs-gateway")
            self.assertEqual(child_env["OPENLABS_ALLOW_NEW_SANDBOX"], "false")
            self.assertEqual(child_env["OPENLABS_CODE_SERVER_AUTH_MODE"], "password")
            self.assertTrue(popen.call_args.kwargs["start_new_session"])

    def test_vite_rejects_token_in_environment_file(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import launch_local_vite

        with tempfile.TemporaryDirectory() as temp_dir:
            env_file = Path(temp_dir) / "bad.env"
            env_file.write_text("OPENLABS_TOKEN=plk_FORBIDDEN\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "env_file_must_not_contain_openlabs_token"):
                launch_local_vite("plk_FIXTURE", str(env_file))

    def test_vite_shutdown_targets_only_recorded_matching_process(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import _stop_owned_vite

        with tempfile.TemporaryDirectory() as temp_dir:
            state_dir = Path(temp_dir)
            expected_cwd = "/workspace/excalidraw-app"
            metadata = state_dir / "vite-process.json"
            metadata.write_text(json.dumps({"pid": 123, "cwd": expected_cwd}))
            good = [
                subprocess.CompletedProcess([], 0, stdout="node /workspace/node_modules/vite/bin/vite.js --host 127.0.0.1\n"),
                subprocess.CompletedProcess([], 0, stdout=f"p123\nfcwd\nn{expected_cwd}\n"),
            ]
            with patch("openlabs_experiment_controller.subprocess.run", side_effect=good), patch(
                "openlabs_experiment_controller.os.getpgid", return_value=123
            ), patch("openlabs_experiment_controller.os.killpg") as killpg:
                self.assertTrue(_stop_owned_vite(state_dir))
                killpg.assert_called_once_with(123, __import__("signal").SIGTERM)

            unrelated = [
                subprocess.CompletedProcess([], 0, stdout="node /workspace/other-app/server.js\n"),
                subprocess.CompletedProcess([], 0, stdout=f"p123\nfcwd\nn{expected_cwd}\n"),
            ]
            with patch("openlabs_experiment_controller.subprocess.run", side_effect=unrelated), patch(
                "openlabs_experiment_controller.os.getpgid", return_value=123
            ), patch("openlabs_experiment_controller.os.killpg") as killpg:
                self.assertFalse(_stop_owned_vite(state_dir))
                killpg.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
