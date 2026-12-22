import json
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import Mock, patch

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
    def setUp(self):
        sys.path.insert(0, str(ROOT / 'scripts'))
        import openlabs_experiment_controller as controller
        patcher = patch.object(controller, '_obtain_lab_token', side_effect=lambda **kwargs: controller.getpass.getpass('Lab Token (hidden input): '))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_managed_runner_exit_requests_watchdog_stop(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller
        for exit_code in (0, 1):
            with self.subTest(exit_code=exit_code), tempfile.TemporaryDirectory() as temp:
                runtime = Path(temp)
                watchdog = Mock(pid=1234, returncode=0)
                watchdog.poll.side_effect = [None, 0, 0]
                runner = Mock()
                runner.poll.side_effect = [None, exit_code, exit_code]
                order = []
                with (
                    patch.object(controller, "OpenLabs"),
                    patch.object(controller, "validate_local_services"),
                    patch.object(controller, "_snapshot", return_value={"state": "stopped", "remainingSeconds": 10800}),
                    patch.object(controller, "start_watchdog", return_value=watchdog),
                    patch.object(controller, "_wait_watchdog_ready", side_effect=lambda *a: order.append("ready")),
                    patch.object(controller, "_run_automatic_setup", side_effect=lambda *a: (order.append("setup") or ("fixture.test", "2030-01-01", "unused"))),
                    patch.object(controller, "_load_env_file", return_value={"VSCODE_SESSION_ORIGIN": "https://localhost:3000"}),
                    patch.object(controller, "copy_application_access_key"),
                    patch.object(controller, "_notify_operator"),
                    patch.object(controller, "_handle_product_action_requests"),
                    patch.object(controller, "_prepare_browser_authorization", side_effect=lambda *a: (order.append("authorized") or runner)),
                    patch.object(controller, "_request_watchdog_stop") as stop,
                    patch.object(controller.time, "sleep"),
                ):
                    self.assertEqual(controller._control_loop("plk_fixture", "fixture.env", runtime, 900, 300, True), 0)
                    stop.assert_called_once_with(runtime)
                self.assertEqual(order, ["authorized", "ready", "setup"])

    def test_control_loop_accepts_automatic_setup_result(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller

        with tempfile.TemporaryDirectory() as temp_dir:
            state_dir = Path(temp_dir) / "runtime"
            state_dir.mkdir()
            client = Mock()
            client.token = "plk_TEST_FIXTURE"
            watchdog = Mock()
            watchdog.pid = 1234
            watchdog.poll.return_value = 0
            watchdog.returncode = 0
            setup_result = (
                "preview.example.test",
                "2030-01-02T03:04:05Z",
                "https://preview.example.test/?capability=fixture",
            )
            output = StringIO()
            with (
                patch("openlabs_experiment_controller.OpenLabs", return_value=client),
                patch("openlabs_experiment_controller.validate_local_services"),
                patch(
                    "openlabs_experiment_controller._snapshot",
                    return_value={
                        "createdAt": EXPECTED,
                        "state": "started",
                        "usedSeconds": 10,
                        "limitSeconds": 900,
                        "remainingSeconds": 890,
                    },
                ),
                patch(
                    "openlabs_experiment_controller.start_watchdog",
                    return_value=watchdog,
                ),
                patch("openlabs_experiment_controller.copy_application_access_key"),
                patch(
                    "openlabs_experiment_controller._load_env_file",
                    return_value={"VSCODE_SESSION_ORIGIN": "https://localhost:3000"},
                ),
                patch(
                    "openlabs_experiment_controller._open_whiteboard_in_chrome",
                    return_value=True,
                ),
                patch("openlabs_experiment_controller._wait_watchdog_ready"),
                patch(
                    "openlabs_experiment_controller._run_automatic_setup",
                    return_value=setup_result,
                ) as setup,
                patch(
                    "openlabs_experiment_controller._request_watchdog_stop"
                ) as request_stop,
                redirect_stdout(output),
            ):
                result = controller._control_loop(
                    "plk_TEST_FIXTURE",
                    "/private/tmp/local.env",
                    state_dir,
                    600,
                    300,
                )

            self.assertEqual(result, 0)
            setup.assert_called_once()
            request_stop.assert_not_called()
            self.assertIn("LOCAL_SERVICES_READY", output.getvalue())

    def test_macos_manual_action_reminder_uses_notification_and_sound(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller

        with patch.object(controller.sys, "platform", "darwin"), patch.object(
            controller.subprocess,
            "run",
            return_value=subprocess.CompletedProcess([], 0),
        ) as run:
            controller._notify_operator(
                "AI Builder L1", "Open the board and run hello.py."
            )
            self.assertTrue(
                controller._open_whiteboard_in_chrome("https://localhost:3000")
            )

        calls = [call.args[0] for call in run.call_args_list]
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0][:2], ["osascript", "-e"])
        self.assertIn("Open the board", calls[0][2])
        self.assertEqual(calls[1], ["afplay", "/System/Library/Sounds/Glass.aiff"])
        self.assertEqual(
            calls[2], ["open", "-a", "Google Chrome", "https://localhost:3000"]
        )

    def test_remote_start_existing_uses_small_verified_chunks_and_never_installs(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import base64
        import re
        import shlex
        import zlib
        from openlabs_experiment_controller import ensure_remote_code_server_ready

        root = ROOT / "scripts" / "openlabs-rebuild"
        package = {
            name: base64.b64encode((root / name).read_bytes()).decode("ascii")
            for name in ("cloud_init.py", "entry-hashes.json")
        }
        encoded_length = len(
            base64.b64encode(
                zlib.compress(json.dumps(package, separators=(",", ":")).encode("ascii"), 9)
            ).decode("ascii")
        )

        calls = []

        class Client:
            def _call(self, method, path, body=None, timeout=10):
                calls.append((method, path, body, timeout))
                command = body["command"]
                if "--start-existing" in command:
                    remote_source = shlex.split(command)[2]
                    compile(remote_source, "remote-start-existing", "exec")
                    attempt = re.search(r"([a-f0-9]{24})", command).group(1)
                    receipt = {
                        "ready": True,
                        "phase": "ready",
                        "attemptId": attempt,
                        "version": "4.146.0",
                        "process": {"verified": True},
                        "port": {"listening": True, "number": 8080},
                        "health": {
                            "loginHttpStatus": 200,
                            "authenticatedEditorHttpStatus": 200,
                            "authenticatedEditorVerified": True,
                        },
                        "passwordAuthenticationVerified": True,
                        "healthVerified": True,
                        "installationReused": True,
                        "passwordConfigUnchanged": True,
                        "cloudLifecycleOperations": 0,
                    }
                    result = {"exitCode": 0, "receipt": receipt}
                else:
                    offset = (len(calls) - 1) * 1024
                    written = min(1024, encoded_length - offset)
                    result = {"offset": offset, "written": written}
                    return {"exitCode": 0, "truncated": False, "result": json.dumps(result)}
                return {"exitCode": 0, "truncated": False, "result": json.dumps(result)}

        ready = ensure_remote_code_server_ready(Client())
        self.assertTrue(ready["processVerified"])
        self.assertTrue(ready["installationReused"])
        self.assertTrue(ready["passwordConfigUnchanged"])
        self.assertGreater(len(calls), 1)
        self.assertTrue(all(call[0:2] == ("POST", "/sandbox/exec") for call in calls))
        final_command = calls[-1][2]["command"]
        self.assertIn("--start-existing", final_command)
        self.assertNotIn("--apply", final_command)

    def test_remote_start_existing_aborts_on_ambiguous_chunk_without_replay(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import (
            RemoteCodeServerFailure,
            ensure_remote_code_server_ready,
        )

        client = Mock()
        client._call.side_effect = RuntimeError("offline fixture")
        with self.assertRaises(RemoteCodeServerFailure) as raised:
            ensure_remote_code_server_ready(client)
        self.assertEqual(raised.exception.reason, "initializer_transfer_unconfirmed")
        self.assertEqual(client._call.call_count, 1)

    def test_main_does_not_write_false_preflight_archive_after_watchdog_cleanup(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller

        with tempfile.TemporaryDirectory() as temp_dir:
            state_dir = Path(temp_dir) / "runtime"
            state_dir.mkdir()
            state_dir.rmdir()
            argv = [
                str(CONTROLLER), "--env-file", str(Path(temp_dir) / "local.env"),
                "--budget-seconds", "900", "--reserve-seconds", "300",
            ]

            def completed_run(_token, _env_file, _state, _budget, _reserve):
                state_dir.mkdir()
                (state_dir / "watchdog.json").write_text("{}")
                shutil.rmtree(state_dir)
                return 0

            with patch.object(sys, "argv", argv), patch.object(
                controller, "validate_local_services"
            ), patch.object(
                controller, "_runtime_dir_path", return_value=state_dir
            ), patch.object(
                controller, "_new_runtime_dir", return_value=state_dir
            ), patch.object(
                controller.getpass, "getpass", return_value="plk_TEST_FIXTURE"
            ), patch.object(
                controller, "_control_loop", side_effect=completed_run
            ), patch.object(
                controller, "_persist_experiment_result"
            ) as persist:
                self.assertEqual(controller.main(), 0)
            persist.assert_not_called()

    def test_product_action_requests_are_one_shot_and_do_not_log_password(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller

        with tempfile.TemporaryDirectory() as temp_dir:
            state = Path(temp_dir)
            (state / "copy-gateway-password.request").touch(mode=0o600)
            with patch(
                "openlabs_experiment_controller.copy_gateway_access_password"
            ) as copy_password, patch(
                "openlabs_experiment_controller._notify_operator"
            ), redirect_stdout(StringIO()) as output:
                controller._handle_product_action_requests(Mock(), "/tmp/local.env", state)
                controller._handle_product_action_requests(Mock(), "/tmp/local.env", state)
            copy_password.assert_called_once_with("/tmp/local.env")
            self.assertTrue((state / "copy-gateway-password.done").is_file())
            self.assertNotIn("password-fixture", output.getvalue())

    def test_main_accepts_one_hidden_token_then_enters_automatic_control_once(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller

        with tempfile.TemporaryDirectory() as temp_dir:
            state_dir = Path(temp_dir) / "runtime"
            argv = [
                str(CONTROLLER),
                "--env-file",
                str(Path(temp_dir) / "local.env"),
                "--budget-seconds",
                "900",
                "--reserve-seconds",
                "300",
            ]
            with patch.object(sys, "argv", argv), patch.object(
                controller, "validate_local_services"
            ), patch.object(controller, "_runtime_dir_path", return_value=state_dir), patch.object(
                controller.getpass, "getpass", return_value="plk_TEST_FIXTURE"
            ) as getpass_input, patch.object(
                controller, "_control_loop", return_value=0
            ) as run_control, patch.object(
                controller, "_persist_experiment_result"
            ):
                self.assertEqual(controller.main(), 0)
            getpass_input.assert_called_once()
            run_control.assert_called_once()

    def test_real_run_requires_preflight_config_before_token_prompt(self):
        result = subprocess.run(
            [
                sys.executable,
                str(CONTROLLER),
                "--budget-seconds",
                "900",
                "--reserve-seconds",
                "300",
            ],
            cwd=ROOT,
            input="",
            capture_output=True,
            text=True,
            timeout=3,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("HTTPS local service config is required", result.stderr)
        self.assertNotIn("Lab Token", result.stderr + result.stdout)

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

    def test_terminal_result_archive_keeps_final_get_before_runtime_cleanup(self):
        runtime, _, sim = self.run_scenario("timeout")
        archives = list((runtime / "experiment-results").glob("experiment-result-*.json"))
        self.assertEqual(len(archives), 1)
        result = json.loads(archives[0].read_text(encoding="utf-8"))
        self.assertEqual(result["watchdogResult"], "stop_confirmed")
        self.assertTrue(result["stopAttempted"])
        self.assertTrue(result["observedStarted"])
        self.assertEqual(result["finalGet"]["state"], "stopped")
        self.assertTrue(result["finalGet"]["identityMatchesPinned"])
        self.assertEqual(result["finalGet"]["usedSeconds"], sim["usedSeconds"])
        self.assertEqual(archives[0].stat().st_mode & 0o777, 0o600)
        self.assertNotIn("plk_", archives[0].read_text(encoding="utf-8"))
        self.assertNotIn("capability", archives[0].read_text(encoding="utf-8"))

    def test_automatic_setup_resumes_and_signs_once_without_commands(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import _run_automatic_setup

        class Client:
            def __init__(self):
                self.state = "stopped"
                self.calls = []

            def _call(self, method, path, payload=None):
                self.calls.append((method, path, payload))
                if method == "GET":
                    return {
                        "sandbox": {"createdAt": EXPECTED, "state": self.state},
                        "usage": {"usedSeconds": 10, "limitSeconds": 900},
                    }
                if path == "/sandbox":
                    self.state = "started"
                    return {}
                if path == "/sandbox/preview":
                    return {
                        "url": "https://lease-17.preview.openlabs.live/?capability=fixture",
                        "expiresAt": "2030-01-02T03:04:05Z",
                    }
                raise AssertionError("unexpected OpenLabs write")

        client = Client()
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            env_file = root / "local.env"
            env_file.write_text(
                "OPENLABS_PREVIEW_HOSTS=\n"
                "VSCODE_SESSION_ORIGIN=https://localhost:3000\n",
                encoding="utf-8",
            )
            env_file.chmod(0o600)
            state_dir = root / "runtime"
            state_dir.mkdir(mode=0o700)
            with (
                patch("openlabs_experiment_controller._start_local_services") as start_services,
                patch(
                    "openlabs_experiment_controller.ensure_remote_code_server_ready",
                    return_value={"attemptId": "a" * 24},
                ) as remote_start,
                patch("openlabs_experiment_controller._request_watchdog_stop") as stop,
                patch(
                    "openlabs_experiment_controller._open_whiteboard_in_chrome",
                    return_value=True,
                ),
                patch(
                    "openlabs_experiment_controller.run_comparison",
                    return_value={
                        "passed": True,
                        "requestId": "a" * 32,
                        "sessionApiHttpStatus": 200,
                        "directPreviewHttpStatus": 200,
                        "directPreviewContentType": "text/html",
                        "directPreviewReady": True,
                        "directPreviewReason": "editor_page_ready",
                        "gatewayEditorHttpStatus": 200,
                        "gatewayEditorContentType": "text/html",
                        "gatewayEditorReady": True,
                        "decision": "both_paths_ready",
                    },
                ),
                patch("openlabs_experiment_controller._notify_operator"),
            ):
                hostname, expiry, preview_url = _run_automatic_setup(
                    client, "plk_TEST_FIXTURE", str(env_file), state_dir
                )
            self.assertEqual(hostname, "lease-17.preview.openlabs.live")
            self.assertEqual(expiry, "2030-01-02T03:04:05Z")
            self.assertEqual(
                preview_url,
                "https://lease-17.preview.openlabs.live/?capability=fixture",
            )
            self.assertEqual(
                sum(call[1] == "/sandbox" and call[0] == "POST" for call in client.calls),
                1,
            )
            self.assertEqual(
                sum(call[1] == "/sandbox/preview" and call[0] == "POST" for call in client.calls),
                1,
            )
            start_services.assert_called_once()
            remote_start.assert_called_once_with(client)
            stop.assert_not_called()
            self.assertEqual(start_services.call_args.args[3:], (preview_url, expiry))
            self.assertIn(
                "OPENLABS_PREVIEW_HOSTS=lease-17.preview.openlabs.live",
                env_file.read_text(encoding="utf-8"),
            )
            controller_result = (state_dir / "controller-result.json").read_text(
                encoding="utf-8"
            )
            self.assertNotIn("capability", controller_result)
            self.assertNotIn("capability", env_file.read_text(encoding="utf-8"))
            self.assertNotIn("plk_TEST_FIXTURE", controller_result)
            record = json.loads(controller_result)
            self.assertTrue(record["remoteCodeServerReady"])
            self.assertEqual(record["stage"], "programmatic_probe_passed")

    def test_programmatic_probe_failure_is_saved_before_stop_request(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import (
            ProbeFailure,
            _run_automatic_setup,
        )

        class Client:
            state = "stopped"

            def _call(self, method, path, payload=None):
                if method == "GET":
                    return {
                        "sandbox": {"createdAt": EXPECTED, "state": self.state},
                        "usage": {"usedSeconds": 10, "limitSeconds": 900},
                    }
                if path == "/sandbox":
                    self.state = "started"
                    return {}
                if path == "/sandbox/preview":
                    return {
                        "url": "https://lease-17.preview.openlabs.live/?capability=fixture",
                        "expiresAt": "2030-01-02T03:04:05Z",
                    }
                raise AssertionError("unexpected OpenLabs write")

        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            env_file = root / "local.env"
            env_file.write_text(
                "OPENLABS_PREVIEW_HOSTS=\nVSCODE_SESSION_ORIGIN=https://localhost:3000\n",
                encoding="utf-8",
            )
            env_file.chmod(0o600)
            state_dir = root / "runtime"
            state_dir.mkdir(mode=0o700)
            open_browser = Mock(return_value=True)
            with (
                patch("openlabs_experiment_controller._start_local_services"),
                patch(
                    "openlabs_experiment_controller.ensure_remote_code_server_ready",
                    return_value={"attemptId": "a" * 24},
                ),
                patch(
                    "openlabs_experiment_controller.run_comparison",
                    side_effect=ProbeFailure(
                        "gateway_editor_http",
                        "editor_http_rejected",
                        502,
                        "b" * 32,
                        {
                            "directPreviewHttpStatus": 200,
                            "directPreviewContentType": "text/html",
                            "directPreviewReady": True,
                            "directPreviewReason": "editor_page_ready",
                            "gatewayEditorHttpStatus": 502,
                            "gatewayEditorReady": False,
                            "decision": "direct_ready_gateway_failed",
                        },
                    ),
                ),
                patch(
                    "openlabs_experiment_controller._open_whiteboard_in_chrome",
                    open_browser,
                ),
                patch("openlabs_experiment_controller._notify_operator"),
            ):
                _run_automatic_setup(
                    Client(), "plk_TEST_FIXTURE", str(env_file), state_dir
                )
            result = json.loads(
                (state_dir / "controller-result.json").read_text(encoding="utf-8")
            )
            self.assertEqual(result["failureStage"], "programmatic_gateway_editor_http")
            self.assertEqual(result["failureReason"], "editor_http_rejected")
            self.assertEqual(result["failureHttpStatus"], 502)
            self.assertEqual(result["requestId"], "b" * 32)
            self.assertEqual(result["directPreviewHttpStatus"], 200)
            self.assertTrue(result["directPreviewReady"])
            self.assertEqual(result["gatewayEditorHttpStatus"], 502)
            self.assertEqual(
                result["comparisonDecision"], "direct_ready_gateway_failed"
            )
            open_browser.assert_not_called()
            self.assertTrue((state_dir / "stop.request").exists())
            self.assertNotIn("capability", json.dumps(result))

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
            diagnostics = Path(temp_dir) / "diagnostic.jsonl"
            diagnostics.touch(mode=0o600)
            env_file.write_text(
                "\n".join(
                    [
                        "LOCAL_VSCODE_HTTPS_ENABLED=true",
                        "LOCAL_VSCODE_TLS_CERT_FILE=/tmp/test-cert.pem",
                        "VSCODE_SESSION_ORIGIN=https://board.l1.test:3000",
                        "VSCODE_GATEWAY_PUBLIC_URL=https://editor.l1.test:3001/",
                        "VSCODE_GATEWAY_CONTROL_URL=https://editor.l1.test:3001/_control/lease",
                        "VSCODE_GATEWAY_CONTROL_CA_FILE=/tmp/test-gateway-ca.pem",
                        "VSCODE_GATEWAY_CONTROL_TOKEN=" + "c" * 64,
                        "VSCODE_GATEWAY_ACCESS_PASSWORD=gateway-password-fixture",
                        "VSCODE_SESSION_ACCESS_KEY=" + "a" * 64,
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            with patch("openlabs_experiment_controller.subprocess.Popen", return_value=FakeProcess()) as popen:
                launch_local_vite(
                    "plk_PRIVATE_TEST_FIXTURE",
                    str(env_file),
                    str(diagnostics),
                    "https://lease.synthetic.invalid/?capability=one-use",
                    "2030-01-02T03:04:05Z",
                )
            command = popen.call_args.args[0]
            child_env = popen.call_args.kwargs["env"]
            self.assertNotIn("plk_PRIVATE_TEST_FIXTURE", command)
            self.assertEqual(child_env["OPENLABS_TOKEN"], "plk_PRIVATE_TEST_FIXTURE")
            self.assertEqual(child_env["VSCODE_SESSION_PROVIDER"], "openlabs-gateway")
            self.assertEqual(child_env["OPENLABS_ALLOW_NEW_SANDBOX"], "false")
            self.assertEqual(child_env["OPENLABS_CODE_SERVER_AUTH_MODE"], "password")
            self.assertEqual(
                child_env["OPENLABS_INITIAL_PREVIEW_URL"],
                "https://lease.synthetic.invalid/?capability=one-use",
            )
            self.assertEqual(
                child_env["OPENLABS_INITIAL_PREVIEW_EXPIRES_AT"],
                "2030-01-02T03:04:05Z",
            )
            self.assertNotIn("capability=one-use", " ".join(command))
            self.assertNotIn("capability=one-use", env_file.read_text(encoding="utf-8"))
            self.assertEqual(
                child_env["VSCODE_GATEWAY_CONTROL_CA_FILE"],
                "/tmp/test-gateway-ca.pem",
            )
            self.assertNotIn("NODE_EXTRA_CA_CERTS", child_env)
            self.assertNotIn("VSCODE_GATEWAY_ACCESS_PASSWORD", child_env)
            self.assertEqual(
                child_env["VSCODE_SESSION_DIAGNOSTIC_FILE"], str(diagnostics)
            )
            self.assertTrue(popen.call_args.kwargs["start_new_session"])

    def test_gateway_gets_only_gateway_credentials_in_server_environment(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import launch_local_gateway

        with tempfile.TemporaryDirectory() as temp_dir:
            diagnostics = Path(temp_dir) / "diagnostic.jsonl"
            env_file = Path(temp_dir) / "local.env"
            env_file.write_text(
                "\n".join(
                    [
                        "GATEWAY_PUBLIC_HOST=editor.l1.test:3001",
                        "GATEWAY_BOARD_ORIGIN=https://board.l1.test:3000",
                        "OPENLABS_PREVIEW_HOSTS=preview.openlabs.example",
                        "VSCODE_GATEWAY_CONTROL_TOKEN=" + "c" * 64,
                        "VSCODE_GATEWAY_ACCESS_PASSWORD=gateway-password-fixture",
                        "TLS_KEY_FILE=/tmp/gateway-key.pem",
                        "TLS_CERT_FILE=/tmp/gateway-cert.pem",
                        "OPENLABS_TOKEN=plk_FORBIDDEN",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            with patch("openlabs_experiment_controller.subprocess.Popen") as popen:
                try:
                    launch_local_gateway(str(env_file))
                except RuntimeError as error:
                    self.assertEqual(str(error), "env_file_must_not_contain_openlabs_token")
                else:
                    self.fail("gateway launcher accepted a Lab Token in its config")

            env_file.write_text(
                env_file.read_text(encoding="utf-8").replace(
                    "OPENLABS_TOKEN=plk_FORBIDDEN\n", ""
                ),
                encoding="utf-8",
            )
            with patch(
                "openlabs_experiment_controller.subprocess.Popen",
                return_value=type("FakeProcess", (), {"pid": 24681})(),
            ) as popen:
                launch_local_gateway(str(env_file), str(diagnostics))
            child_env = popen.call_args.kwargs["env"]
            command = popen.call_args.args[0]
            self.assertIn("VSCODE_GATEWAY_CONTROL_TOKEN", child_env)
            self.assertIn("VSCODE_GATEWAY_ACCESS_PASSWORD", child_env)
            self.assertNotIn("OPENLABS_TOKEN", child_env)
            self.assertNotIn("VSCODE_SESSION_ACCESS_KEY", child_env)
            self.assertNotIn("plk_", " ".join(command))
            self.assertEqual(child_env["GATEWAY_DIAGNOSTIC_FILE"], str(diagnostics))
            self.assertTrue(popen.call_args.kwargs["start_new_session"])

    def test_gateway_launcher_fails_closed_before_preview_host_validation(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import launch_local_gateway

        with tempfile.TemporaryDirectory() as temp_dir:
            env_file = Path(temp_dir) / "local.env"
            env_file.write_text("OPENLABS_PREVIEW_HOSTS=\n", encoding="utf-8")
            with patch("openlabs_experiment_controller.subprocess.Popen") as popen:
                with self.assertRaisesRegex(RuntimeError, "preview_host_not_validated"):
                    launch_local_gateway(str(env_file))
            popen.assert_not_called()

    def test_preview_host_is_taken_from_validated_api_response_only(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import issue_preview

        class Client:
            def _call(self, method, path, payload=None):
                if method == "GET":
                    return {
                        "sandbox": {"createdAt": EXPECTED, "state": "started"},
                        "usage": {"usedSeconds": 5, "limitSeconds": 900},
                    }
                self.asserted_preview_request = (method, path, payload)
                return {
                    "url": "https://lease-17.preview.openlabs.live/?capability=fixture",
                    "expiresAt": "2030-01-02T03:04:05Z",
                }

        client = Client()
        hostname, expiry, preview_url = issue_preview(client)
        self.assertEqual(hostname, "lease-17.preview.openlabs.live")
        self.assertEqual(
            preview_url,
            "https://lease-17.preview.openlabs.live/?capability=fixture",
        )
        self.assertNotIn("capability", hostname + expiry)
        self.assertEqual(
            client.asserted_preview_request,
            ("POST", "/sandbox/preview", {"port": 8080}),
        )

    def test_preview_api_response_rejects_unsafe_upstream_addresses(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import issue_preview

        class Client:
            def __init__(self, preview_url):
                self.preview_url = preview_url

            def _call(self, method, path, payload=None):
                if method == "GET":
                    return {
                        "sandbox": {"createdAt": EXPECTED, "state": "started"},
                        "usage": {"usedSeconds": 5, "limitSeconds": 900},
                    }
                return {
                    "url": self.preview_url,
                    "expiresAt": "2030-01-02T03:04:05Z",
                }

        for url in (
            "http://lease.preview.openlabs.live/",
            "https://127.0.0.1/",
            "https://user@lease.preview.openlabs.live/",
            "https://lease.preview.openlabs.live:444/",
            "https://lease.preview.openlabs.live/#fragment",
            "https://editor.example/",
        ):
            with self.subTest(url=url):
                with self.assertRaisesRegex(RuntimeError, "preview_response_invalid"):
                    issue_preview(Client(url))

    def test_preview_host_store_persists_only_hostname_in_private_config(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import _store_validated_preview_host

        with tempfile.TemporaryDirectory() as temp_dir:
            config = Path(temp_dir) / "local.env"
            config.write_text(
                "VSCODE_SESSION_ORIGIN=https://localhost:3000\n"
                "OPENLABS_PREVIEW_HOSTS=\n",
                encoding="utf-8",
            )
            config.chmod(0o600)
            _store_validated_preview_host(
                str(config), "lease-17.preview.openlabs.live"
            )
            self.assertIn(
                "OPENLABS_PREVIEW_HOSTS=lease-17.preview.openlabs.live",
                config.read_text(encoding="utf-8"),
            )
            self.assertNotIn("capability", config.read_text(encoding="utf-8"))
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)

    def test_local_service_preflight_checks_https_origins_and_certificate_files(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import validate_local_services

        with tempfile.TemporaryDirectory() as temp_dir:
            config = Path(temp_dir) / "local.env"
            cert = Path(temp_dir) / "tls.crt"
            key = Path(temp_dir) / "tls.key"
            cert.write_text("offline certificate fixture")
            key.write_text("offline private key fixture")
            key.chmod(0o600)
            lines = {
                "VSCODE_SESSION_ORIGIN": "https://localhost:3000",
                "VSCODE_SESSION_ACCESS_KEY": "a" * 64,
                "VSCODE_GATEWAY_PUBLIC_URL": "https://localhost:3001/",
                "VSCODE_GATEWAY_CONTROL_URL": "https://localhost:3001/_control/lease",
                "VSCODE_GATEWAY_CONTROL_TOKEN": "c" * 64,
                "VSCODE_GATEWAY_CONTROL_CA_FILE": str(cert),
                "VSCODE_GATEWAY_ACCESS_PASSWORD": "gateway-password-fixture",
                "GATEWAY_PUBLIC_HOST": "localhost:3001",
                "GATEWAY_PORT": "3001",
                "GATEWAY_BOARD_ORIGIN": "https://localhost:3000",
                "OPENLABS_PREVIEW_HOSTS": "preview.openlabs.example",
                "GATEWAY_BIND_HOST": "127.0.0.1",
                "LOCAL_VSCODE_HTTPS_ENABLED": "true",
                "TLS_KEY_FILE": str(key),
                "TLS_CERT_FILE": str(cert),
                "LOCAL_VSCODE_TLS_KEY_FILE": str(key),
                "LOCAL_VSCODE_TLS_CERT_FILE": str(cert),
            }
            config.write_text("\n".join(f"{k}={v}" for k, v in lines.items()))
            config.chmod(0o600)
            validate_local_services(str(config))

            lines["OPENLABS_PREVIEW_HOSTS"] = ""
            config.write_text("\n".join(f"{k}={v}" for k, v in lines.items()))
            validate_local_services(str(config))

            lines["VSCODE_SESSION_ORIGIN"] = "https://other.l1.test:3000"
            config.write_text("\n".join(f"{k}={v}" for k, v in lines.items()))
            with self.assertRaisesRegex(RuntimeError, "local_origin_configuration_mismatch"):
                validate_local_services(str(config))

            lines["VSCODE_SESSION_ORIGIN"] = "https://localhost:3000"
            lines["OPENLABS_INITIAL_PREVIEW_URL"] = (
                "https://lease.preview.openlabs.live/?capability=fixture"
            )
            config.write_text("\n".join(f"{k}={v}" for k, v in lines.items()))
            with self.assertRaisesRegex(
                RuntimeError, "initial_preview_must_not_be_persisted"
            ):
                validate_local_services(str(config))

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
                subprocess.CompletedProcess([], 0, stdout="123 123 Z+\n"),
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

    def test_stop_owned_process_keeps_live_group_unconfirmed(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        from openlabs_experiment_controller import _stop_owned_vite

        with tempfile.TemporaryDirectory() as temp_dir:
            state_dir = Path(temp_dir)
            expected_cwd = "/workspace/excalidraw-app"
            (state_dir / "vite-process.json").write_text(
                json.dumps({"pid": 123, "cwd": expected_cwd})
            )
            process_checks = [
                subprocess.CompletedProcess([], 0, stdout="node /workspace/vite.js\n"),
                subprocess.CompletedProcess([], 0, stdout=f"p123\nfcwd\nn{expected_cwd}\n"),
                subprocess.CompletedProcess([], 0, stdout="123 123 S+\n"),
            ]
            with (
                patch(
                    "openlabs_experiment_controller.subprocess.run",
                    side_effect=process_checks,
                ),
                patch("openlabs_experiment_controller.os.getpgid", return_value=123),
                patch("openlabs_experiment_controller.os.killpg") as killpg,
                patch(
                    "openlabs_experiment_controller.time.monotonic",
                    side_effect=[0.0, 0.0, 6.0],
                ),
                patch("openlabs_experiment_controller.time.sleep"),
            ):
                self.assertFalse(_stop_owned_vite(state_dir))
                killpg.assert_called_once()


class ResumeConfirmationDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller
        import openlabs_runtime as runtime
        self.controller, self.runtime = controller, runtime

    def response(self, state="stopped", identity=EXPECTED):
        return {"sandbox": {"createdAt": identity, "state": state},
                "usage": {"usedSeconds": 10, "limitSeconds": 10800}}

    def test_http_failure_keeps_status_without_response_or_retry(self):
        import urllib.error
        client = self.runtime.OpenLabs("plk_OFFLINE_ONLY")
        error = urllib.error.HTTPError("https://hidden.invalid/?secret=DO_NOT_LOG", 503,
                                       "DO_NOT_LOG", {"Set-Cookie": "DO_NOT_LOG"}, None)
        with patch.object(client, "_once", side_effect=error) as call:
            with self.assertRaises(self.runtime.OpenLabsRequestFailure) as raised:
                client._call("POST", "/sandbox")
        error.close()
        self.assertEqual(call.call_count, 1)
        self.assertEqual(raised.exception.http_status, 503)
        self.assertEqual(str(raised.exception), "http_request_failed")
        self.assertNotIn("DO_NOT_LOG", repr(vars(raised.exception)))

    def test_tls_get_retries_remain_bounded_and_classified(self):
        import ssl
        import urllib.error
        client = self.runtime.OpenLabs("plk_OFFLINE_ONLY")
        error = urllib.error.URLError(ssl.SSLError("DO_NOT_LOG"))
        with patch.object(client, "_once", side_effect=error) as call, patch.object(self.runtime.time, "sleep"):
            with self.assertRaises(self.runtime.OpenLabsRequestFailure) as raised:
                client._call("GET", "/sandbox")
        self.assertEqual(call.call_count, 3)
        self.assertEqual(raised.exception.transport, "tls")
        self.assertNotIn("DO_NOT_LOG", repr(vars(raised.exception)))

    def test_confirmation_http_failure_persists_before_archive(self):
        c = self.controller
        client = Mock()
        client._call.side_effect = [self.response(), {}, self.runtime.OpenLabsRequestFailure("http_request_failed", http_status=502)]
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp) / "runtime"
            state.mkdir()
            with self.assertRaises(self.runtime.OpenLabsRequestFailure):
                c.start_existing(client, state_dir=state)
            record = json.loads((state / "controller-result.json").read_text())
            self.assertEqual(record["failureStage"], "resume_confirmation")
            self.assertEqual(record["failureReason"], "http_request_failed")
            self.assertEqual(record["failureHttpStatus"], 502)
            self.assertEqual(client._call.call_args_list.count((("POST", "/sandbox"),)), 1)
            archive = c._persist_experiment_result(state, "stop_confirmed", {"vite": True, "gateway": True}, 1800, 300, simulation=True)
            shutil.rmtree(state)
            self.assertEqual(json.loads(archive.read_text())["controller"]["failureHttpStatus"], 502)

    def test_preflight_identity_mismatch_never_posts(self):
        client = Mock()
        client._call.return_value = self.response(identity="different")
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(self.controller.SandboxIdentityMismatch):
                self.controller.start_existing(client, state_dir=Path(temp))
            record = json.loads((Path(temp) / "controller-result.json").read_text())
            self.assertEqual(record["failureStage"], "resume_preflight")
            self.assertEqual(record["failureReason"], "sandbox_identity_mismatch")
            client._call.assert_called_once_with("GET", "/sandbox")

    def test_ambiguous_post_is_not_replayed_when_get_confirms_started(self):
        client = Mock()
        client._call.side_effect = [self.response(), RuntimeError("DO_NOT_LOG"), self.response("started")]
        result = self.controller.start_existing(client)
        self.assertEqual(result["state"], "started")
        self.assertEqual([x.args for x in client._call.call_args_list], [("GET", "/sandbox"), ("POST", "/sandbox"), ("GET", "/sandbox")])

    def test_terminal_state_and_timeout_have_distinct_reasons(self):
        for state, timeout, reason in [("error", 60, "resume_failed"), ("stopped", 0, "resume_not_confirmed")]:
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as temp:
                client = Mock()
                client._call.side_effect = [self.response(), {}, self.response(state)]
                with self.assertRaisesRegex(RuntimeError, reason):
                    self.controller.start_existing(client, timeout=timeout, state_dir=Path(temp))
                record = json.loads((Path(temp) / "controller-result.json").read_text())
                self.assertEqual(record["failureReason"], reason)

    def test_unexpected_message_is_not_copied_and_wrapper_preserves_phase(self):
        client = Mock()
        client._call.side_effect = [self.response(), {}, RuntimeError("DO_NOT_LOG secret URL and Cookie")]
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(RuntimeError, "sandbox_start_failed"):
                self.controller._run_automatic_setup(client, "plk_OFFLINE_ONLY", "unused", Path(temp))
            text = (Path(temp) / "controller-result.json").read_text()
            self.assertNotIn("DO_NOT_LOG", text)
            record = json.loads(text)
            self.assertEqual(record["failureStage"], "resume_confirmation")
            self.assertEqual(record["failureReason"], "unexpected_error")


class MappingProbeBudgetTests(unittest.TestCase):
    def test_short_worker_profile_does_not_change_normal_run_limits(self):
        from contextlib import redirect_stderr
        sys.path.insert(0, str(ROOT / "scripts"))
        import openlabs_experiment_controller as controller
        for worker, budget, reserve, accepted in [(True,300,180,True), (False,300,180,False), (True,300,120,False), (True,600,300,True)]:
            with self.subTest(worker=worker,budget=budget,reserve=reserve), tempfile.TemporaryDirectory() as directory:
                argv=["controller","--budget-seconds",str(budget),"--reserve-seconds",str(reserve),"--state-dir",directory]+(["--watchdog-worker"] if worker else [])
                with patch.object(sys,"argv",argv), patch.object(controller,"_watchdog_worker",return_value=0) as run, redirect_stderr(StringIO()):
                    if accepted:
                        self.assertEqual(controller.main(),0)
                        run.assert_called_once()
                    else:
                        with self.assertRaises(SystemExit) as error:controller.main()
                        self.assertEqual(error.exception.code,2)
                        run.assert_not_called()


class MemoryOnlyEditorCredentialTests(unittest.TestCase):
    def test_automation_password_never_uses_clipboard_or_stdout(self):
        sys.path.insert(0,str(ROOT/'scripts'))
        import openlabs_experiment_controller as c
        password="offline_fixture_password_"+"a"*32
        client=Mock();client._call.return_value={'exitCode':0,'result':password}
        output=StringIO()
        with patch.object(c,'_snapshot',return_value={'state':'started'}),patch.object(c.subprocess,'run') as run,redirect_stdout(output):
            self.assertEqual(c.copy_existing_code_server_password(client,copy_to_clipboard=False),password)
        run.assert_not_called();self.assertEqual(output.getvalue(),'')
        self.assertNotIn(password,str(client._call.call_args))

    def test_existing_manual_copy_interface_is_preserved(self):
        sys.path.insert(0,str(ROOT/'scripts'))
        import openlabs_experiment_controller as c
        password="offline_fixture_password_"+"a"*32
        client=Mock();client._call.return_value={'exitCode':0,'result':password}
        with patch.object(c,'_snapshot',return_value={'state':'started'}),patch.object(c.subprocess,'run',return_value=Mock(stdout=password.encode())) as run:
            self.assertIsNone(c.copy_existing_code_server_password(client))
        self.assertEqual([call.args[0] for call in run.call_args_list],[['/usr/bin/pbcopy'],['/usr/bin/pbpaste']])


if __name__ == "__main__":
    unittest.main(verbosity=2)
