import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createSandbox, SandboxError } from "../../server/openlabs.mjs";

const started = { sandbox: { state: "started" } };
const ready = { exitCode: 0, result: "ready\n" };
const needsStart = { exitCode: 0, result: "start\n" };
const sample = {
  port: 8080,
  url: "https://offline.daytonaproxy01.net/",
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
};

function fixture(...responses) {
  const calls = [];
  const phases = [];
  const open = createSandbox({
    token: "fixture",
    pollMs: 1,
    observe: (phase) => phases.push(phase),
    fetchImpl: async (url, init) => {
      const base = "https://openlabs.live/api/builder-sandbox/v1/sandbox";
      assert.ok(url.startsWith(base));
      assert.equal(init.headers.Authorization, "Bearer fixture");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.ok(!init.body?.includes("fixture"));
      calls.push({
        route: `${init.method} /sandbox${url.slice(base.length)}`,
        body: init.body && JSON.parse(init.body),
      });
      const next = responses.shift();
      assert.ok(next);
      return typeof next === "number"
        ? new Response("sensitive upstream error", { status: next })
        : Response.json(next);
    },
  });
  return { open, calls, phases };
}

test("experiment timings distinguish installation, resume and reuse with fixed phase names", async () => {
  const stopped = { sandbox: { state: "stopped" } };
  const launch = [{ pid: 1 }, { exitCode: 0 }, sample];
  const { open, phases } = fixture(
    { sandbox: null },
    {},
    started,
    { exitCode: 0, result: "installed\n" },
    ...launch,
    stopped,
    {},
    started,
    needsStart,
    ...launch,
    started,
    ready,
    sample,
  );
  await open();
  await open();
  await open();
  assert.deepEqual(phases, [
    "request",
    "create",
    "machine-ready",
    "installed",
    "preview-ready",
    "request",
    "resume",
    "machine-ready",
    "start",
    "preview-ready",
    "request",
    "machine-ready",
    "ready",
    "preview-ready",
  ]);
});

test("concurrent opens share the hot path and later opens renew the preview", async () => {
  const { open, calls } = fixture(
    started,
    ready,
    sample,
    started,
    ready,
    sample,
  );
  const result = await Promise.all([open(), open(), open()]);
  for (const preview of result) {
    assert.deepEqual(preview, { url: sample.url, expiresAt: sample.expiresAt });
  }
  const path = ["GET /sandbox", "POST /sandbox/exec", "POST /sandbox/preview"];
  assert.deepEqual(
    calls.map((call) => call.route),
    path,
  );
  assert.deepEqual(calls[2].body, { port: 8080 });
  await open();
  assert.deepEqual(
    calls.map((call) => call.route),
    [...path, ...path],
  );
});

test("a resume-only experiment never requests startup for a missing machine", async () => {
  for (const result of [null, { state: "deleted" }, "404"]) {
    let calls = 0;
    const open = createSandbox({
      token: "fixture",
      allowCreate: false,
      fetchImpl: async (_, options) => {
        calls++;
        assert.equal(options.method, "GET");
        return result === "404"
          ? new Response(null, { status: 404 })
          : Response.json({ sandbox: result });
      },
    });
    await assert.rejects(open, { code: "unavailable" });
    assert.equal(calls, 1);
  }
});

test("missing and stopped machines start once, then poll through transitions", async () => {
  for (const initial of [
    404,
    { sandbox: null },
    { sandbox: { state: "stopped" } },
  ]) {
    const { open, calls } = fixture(
      initial,
      409,
      { sandbox: null },
      { sandbox: { state: "starting" } },
      started,
      needsStart,
      { pid: 123 },
      { exitCode: 0 },
      sample,
    );
    await open();
    assert.deepEqual(
      calls.map((call) => call.route),
      [
        "GET /sandbox",
        "POST /sandbox",
        "GET /sandbox",
        "GET /sandbox",
        "GET /sandbox",
        "POST /sandbox/exec",
        "POST /sandbox/exec",
        "POST /sandbox/exec",
        "POST /sandbox/preview",
      ],
    );
    assert.equal(calls[6].body.background, true);
  }
});

test("loss of machine during preparation rechecks state and safely recovers", async () => {
  const { open } = fixture(
    started,
    404,
    { sandbox: null },
    started,
    started,
    ready,
    sample,
  );
  await open();
});

test("a second worker can finish starting the editor while this one polls", async () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const { open, calls } = fixture(
    { sandbox: { state: "starting" } },
    started,
    409,
    started,
    ready,
    { ...sample, expiresAt },
  );
  const preview = await open();
  assert.equal(preview.expiresAt, new Date(expiresAt * 1000).toISOString());
  assert.ok(!calls.some(({ route }) => route === "POST /sandbox"));
  assert.ok(!calls.some(({ body }) => body?.background));
});

test("quota, capacity and failed preparation are terminal and never expose upstream details", async () => {
  const scenarios = [
    [
      "quota",
      { sandbox: null, usage: { usedSeconds: 10800, limitSeconds: 10800 } },
    ],
    ["quota", { sandbox: null }, 429],
    ["capacity", 503],
    ["timeout", 504],
    ["unavailable", 401],
    ["unavailable", 403],
    ["unavailable", { sandbox: { state: "build_failed" } }],
    [
      "unavailable",
      started,
      { exitCode: 1, result: "sensitive command output" },
    ],
    ["timeout", started, needsStart, { pid: 1 }, { exitCode: 1 }],
  ];
  for (const [code, ...responses] of scenarios) {
    const { open, calls } = fixture(...responses, started, ready, sample);
    await assert.rejects(
      open(),
      (error) =>
        error instanceof SandboxError &&
        error.code === code &&
        error.message === code,
    );
    assert.equal(calls.length, responses.length);
    await open();
  }
});

test("deadline covers polling and a stalled upstream request", async () => {
  for (const fetchImpl of [
    async () => Response.json({ sandbox: { state: "starting" } }),
    (_, { signal }) => delay(1000, undefined, { signal }),
  ]) {
    const open = createSandbox({ token: "fixture", fetchImpl, timeoutMs: 20 });
    await assert.rejects(open(), { code: "timeout" });
  }
});

test("rejects invalid, expired or off-domain previews", async () => {
  for (const bad of [
    { port: 9000 },
    { expiresAt: "invalid" },
    { expiresAt: 123 },
    { url: "invalid" },
    { url: "http://offline.daytonaproxy01.net" },
    { url: "https://daytonaproxy01.net" },
    { url: "https://a.b.daytonaproxy01.net" },
    { url: "https://offline.daytonaproxy01.net.evil.invalid" },
    { url: "https://user@offline.daytonaproxy01.net" },
    { url: "https://offline.daytonaproxy01.net:444" },
  ]) {
    const { open } = fixture(started, ready, { ...sample, ...bad });
    await assert.rejects(open(), { code: "unavailable" });
  }
});

test("fixed Linux commands verify the archive, reuse installs and lock the service offline", async () => {
  const { open, calls } = fixture(
    started,
    needsStart,
    { pid: 1 },
    { exitCode: 0 },
    sample,
  );
  await open();
  const commands = calls.slice(1, 4).map(({ body }) => body.command);
  for (const command of commands) {
    execFileSync("sh", ["-n"], { input: command });
  }
  // Exercise the actual Python payloads without starting any programs or
  // connecting to an editor. File locking and the staging directory are real.
  execFileSync(
    "python3",
    [
      "-c",
      `
import fcntl, json, shlex, sys, tempfile
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

prepare, launch, wait = [shlex.split(c.split("exec python3 -c ")[1])[0] for c in json.load(sys.stdin)]
def expect_exit(script, expected_code):
    try:
        exec(script, {})
    except SystemExit as error:
        assert error.code == expected_code
    else:
        raise AssertionError("expected an explicit exit")

with tempfile.TemporaryDirectory() as tmp, patch.object(Path, "home", return_value=Path(tmp)), \\
     patch("subprocess.run") as run, patch("http.client.HTTPConnection") as client:
    root = Path(tmp) / ".local/lib/ai-builder-l1"
    release = "code-server-4.146.0-linux-amd64"
    server = root / release / "bin/code-server"
    response = client.return_value.getresponse.return_value
    response.status = 503
    def stub(argv, **options):
        if argv[0] == "curl":
            Path(argv[-2]).write_bytes(b"invalid")
        if argv[0] == "tar":
            staged = Path(argv[-1]) / release / "bin/code-server"
            staged.parent.mkdir(parents=True)
            staged.touch()
    run.side_effect = stub
    expect_exit(prepare, 1)
    assert run.call_count == 1 and not server.exists()
    with patch("hashlib.file_digest") as digest:
        digest.return_value.hexdigest.return_value = "cf7e82ca5fe1df664d43a43d900c3c9710f8f3403a5e8d0e18f6a12d10d7401b"
        with redirect_stdout(StringIO()) as console:
            exec(prepare, {})
        assert console.getvalue().strip() == "installed"
    assert run.call_count == 3 and server.is_file()
    settings = root / "profile/User/settings.json"
    assert json.loads(settings.read_text())["workbench.secondarySideBar.defaultVisibility"] == "hidden"
    settings.write_text("{}")
    with redirect_stdout(StringIO()) as console:
        exec(prepare, {})
    assert console.getvalue().strip() == "start"
    assert settings.read_text() == "{}"
    assert run.call_count == 3
    exec(launch, {})
    argv = run.call_args.args[0]
    assert argv[0] == server
    assert "--ignore-last-opened" in argv
    assert argv[argv.index("--vscode-option") + 1] == "default-folder=" + str(Path(tmp) / "ai-builder-l1")
    assert argv[argv.index("--user-data-dir") + 1] == root / "profile"
    assert "0.0.0.0:8080" in argv and "--disable-workspace-trust" in argv
    response.status = 200
    response.read.return_value = b'{"status":"alive"}'
    expect_exit(prepare, 1)
    with (root / "service.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        expect_exit(prepare, 0)
        expect_exit(launch, 0)
        exec(wait, {})
    assert run.call_count == 4
`,
    ],
    { input: JSON.stringify(commands) },
  );
});
