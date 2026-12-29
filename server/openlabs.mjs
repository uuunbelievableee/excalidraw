import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const endpoint = "https://openlabs.live/api/builder-sandbox/v1/sandbox";
const port = 8080;
const dailyLimitSeconds = 3 * 60 * 60;
const version = "4.146.0";
const release = `code-server-${version}-linux-amd64`;
const sha256 =
  "cf7e82ca5fe1df664d43a43d900c3c9710f8f3403a5e8d0e18f6a12d10d7401b";

// These scripts run on the course's Linux machine. No caller-supplied text
// or OpenLabs credentials are interpolated into a command.
const python = `if [ -n "$VIRTUAL_ENV" ]; then export PATH="$VIRTUAL_ENV/bin:$PATH"; fi
exec python3 -c`;

const paths = `from pathlib import Path
import fcntl, subprocess

root = Path.home() / ".local/lib/ai-builder-l1"
server = root / "${release}/bin/code-server"
workspace = Path.home() / "ai-builder-l1"
profile = root / "profile"
def configured():
    return server.is_file() and workspace.is_dir() and (profile / "User/settings.json").is_file()
`;

const probe = `${paths}
import http.client, json

def healthy():
    connection = http.client.HTTPConnection("127.0.0.1", ${port}, timeout=1)
    try:
        connection.request("GET", "/healthz")
        response = connection.getresponse()
        if response.status != 200 or json.loads(response.read(4096)).get("status") not in ("alive", "expired"):
            return False
    except (OSError, http.client.HTTPException, ValueError, AttributeError):
        return False
    finally:
        connection.close()

    # Do not attach a preview to a different service already using our port.
    with (root / "service.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    raise SystemExit(1)
`;

const prepare = `${python} '${probe}
import hashlib, tempfile

root.mkdir(parents=True, exist_ok=True)
workspace.mkdir(exist_ok=True)
if healthy():
    print("ready")
    raise SystemExit(0)
with (root / "install.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    installed = False
    # Keep the editing area usable inside a whiteboard. Preserve user edits.
    settings = profile / "User/settings.json"
    settings.parent.mkdir(parents=True, exist_ok=True)
    if not settings.exists():
        settings.write_text(json.dumps({
            "workbench.startupEditor": "none",
            "workbench.secondarySideBar.defaultVisibility": "hidden",
            "chat.disableAIFeatures": True,
            "telemetry.telemetryLevel": "off"
        }))
    if not server.is_file():
        with tempfile.TemporaryDirectory(dir=root) as staging:
            archive = Path(staging) / "release.tgz"
            subprocess.run(["curl", "-fsL", "--proto", "=https", "--max-time", "35",
                            "-o", archive, "https://github.com/coder/code-server/releases/download/v${version}/${release}.tar.gz"], check=True)
            with archive.open("rb") as data:
                if hashlib.file_digest(data, "sha256").hexdigest() != "${sha256}":
                    raise SystemExit(1)
            subprocess.run(["tar", "-xzf", archive, "-C", staging], check=True)
            (Path(staging) / "${release}").rename(root / "${release}")
            installed = True
print("installed" if installed else "start")
'`;

// Keep the lock in the supervisor, so editor subprocesses cannot inherit it.
const launch = (initialize = "") => `${python} '${probe}
if not configured() or healthy():
    raise SystemExit(0)
with (root / "service.lock").open("a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit(0)
    # Resolve the course folder inside VS Code, without an extra HTTP redirect
    # or restoring another directory previously opened by a reviewer.
${initialize}    subprocess.run([server, "--user-data-dir", profile, "--bind-addr", "0.0.0.0:${port}", "--auth", "none",
                    "--disable-workspace-trust", "--disable-telemetry", "--disable-update-check",
                    "--ignore-last-opened", "--vscode-option", "default-folder=" + str(workspace)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
'`;

const waitForEditor = `${python} '${probe}
import time
if not configured():
    print("setup")
    raise SystemExit(0)
deadline = time.monotonic() + 8
while not healthy():
    if time.monotonic() >= deadline:
        raise SystemExit(1)
    time.sleep(0.2)
print("ready")
'`;

export class SandboxError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function preview({ url, expiresAt, port: previewPort }) {
  const target = new URL(url);
  let expiration = expiresAt;
  if (typeof expiresAt === "string") {
    expiration = Date.parse(expiresAt);
  } else if (typeof expiresAt === "number" && expiresAt < 1e12) {
    expiration = expiresAt * 1000;
  }
  if (
    previewPort !== port ||
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.port ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.daytonaproxy01\.net$/.test(
      target.hostname,
    ) ||
    !Number.isFinite(expiration) ||
    expiration <= Date.now()
  ) {
    throw new SandboxError("unavailable");
  }
  return { url: target.href, expiresAt: new Date(expiration).toISOString() };
}

async function startEditor(request, command = launch()) {
  await request("/exec", { command, background: true });
  const ready = await request("/exec", {
    command: waitForEditor,
    timeout: 10,
  });
  if (ready.exitCode !== 0) {
    throw new SandboxError("timeout");
  }
  const state = ready.result?.trim();
  if (state !== "ready" && state !== "setup") {
    throw new SandboxError("unavailable");
  }
  return state === "ready";
}

// An experiment is restricted to an existing installation. The server chooses
// a fresh, private directory and never uses a browser-provided file name.
async function reviewEditor(request, name, resumed) {
  if (!/^l1-review-[a-f0-9]{12}$/.test(name)) {
    throw new SandboxError("unavailable");
  }
  if (resumed) {
    const command = launch(
      `    if workspace.is_symlink():
        raise SystemExit(1)
    workspace = workspace / "${name}"
    workspace.mkdir(mode=0o700)
`,
    );
    if (!(await startEditor(request, command))) {
      throw new SandboxError("unavailable");
    }
  } else {
    const check = await request("/exec", {
      command: waitForEditor,
      timeout: 10,
    });
    if (check.exitCode !== 0 || check.result?.trim() !== "ready") {
      throw new SandboxError("unavailable");
    }
  }
}

async function openEditor(request, observe, resumed) {
  // A stopped machine normally retains both the installation and the profile.
  // Check them in the background launcher and in the foreground health probe
  // instead of paying for a separate preparation round trip on every resume.
  if (resumed) {
    observe?.("resume-probe");
    if (await startEditor(request)) {
      return;
    }
  }
  const check = await request("/exec", { command: prepare, timeout: 45 });
  const state = check.result?.trim();
  if (
    check.exitCode !== 0 ||
    !["ready", "start", "installed"].includes(state)
  ) {
    throw new SandboxError("unavailable");
  }
  observe?.(state);
  if (state !== "ready" && !(await startEditor(request))) {
    throw new SandboxError("unavailable");
  }
}

class StateChanged extends Error {}

function checkUsage(usage) {
  if (usage === undefined) {
    // A missing-machine response may omit usage. The provider also enforces 429.
    return;
  }
  const { usedSeconds, limitSeconds = dailyLimitSeconds } = usage ?? {};
  if (
    !Number.isSafeInteger(usedSeconds) ||
    usedSeconds < 0 ||
    !Number.isSafeInteger(limitSeconds) ||
    limitSeconds < 0
  ) {
    throw new SandboxError("unavailable");
  }
  if (usedSeconds >= Math.min(limitSeconds, dailyLimitSeconds)) {
    throw new SandboxError("quota");
  }
}

export function createSandbox({
  token,
  fetchImpl = fetch,
  timeoutMs = 50000,
  pollMs = 750,
  observe,
  allowCreate = true,
  review,
}) {
  let pending;
  let attempted = false;

  async function open({ deadline, resumeBy, mark } = {}) {
    observe?.("request");
    const budget = review
      ? Math.min(timeoutMs, deadline - Date.now())
      : timeoutMs;
    if (!(budget > 0)) {
      throw new SandboxError("unavailable");
    }
    const signal = AbortSignal.timeout(budget);
    async function request(path = "", body) {
      signal.throwIfAborted();
      const response = await fetchImpl(endpoint + path, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        cache: "no-store",
        signal,
      });
      if (response.ok) {
        return response.json();
      }
      if (response.status === 404 && !body) {
        // Only a structured response from the status API can mean "no
        // machine". An HTML error page must never trigger creation.
        const data = await response.json();
        if (
          data?.sandbox !== null &&
          !(
            data?.sandbox === undefined &&
            (typeof data?.message === "string" ||
              typeof data?.error === "string")
          )
        ) {
          throw new SandboxError("unavailable");
        }
        return { sandbox: null, usage: data.usage };
      }
      await response.body?.cancel();
      if (response.status === 409 || response.status === 404) {
        throw new StateChanged();
      }
      const code = { 429: "quota", 503: "capacity", 504: "timeout" };
      throw new SandboxError(code[response.status] ?? "unavailable");
    }

    let startRequested = false;
    let resumed = false;
    let confirmed = false;
    while (true) {
      try {
        const { sandbox, usage } = await request();
        checkUsage(usage);
        const state = sandbox === null ? "deleted" : sandbox?.state;
        if (
          review &&
          (typeof sandbox?.createdAt !== "string" ||
            createHash("sha256").update(sandbox.createdAt).digest("hex") !==
              review.identity ||
            !Number.isSafeInteger(usage?.usedSeconds) ||
            ![
              "starting",
              "started",
              "stopped",
              "pending",
              "restoring",
            ].includes(state))
        ) {
          throw new SandboxError("unavailable");
        }
        if (!allowCreate && state === "deleted") {
          throw new SandboxError("unavailable");
        }
        if (state === "started") {
          confirmed = true;
          observe?.("machine-ready");
          mark?.("machine");
          if (review) {
            await reviewEditor(request, review.workspaceName, resumed);
          } else {
            await openEditor(request, observe, resumed);
          }
          observe?.("editor-ready");
          mark?.("editor");
          const result = preview(await request("/preview", { port }));
          observe?.("preview-ready");
          mark?.("preview");
          return result;
        }
        if (
          typeof state !== "string" ||
          !state ||
          state === "error" ||
          state === "build_failed"
        ) {
          throw new SandboxError("unavailable");
        }
        const offline = ["deleted", "stopped", "archived"].includes(state);
        if (offline && startRequested && confirmed) {
          throw new SandboxError("unavailable");
        }
        if (offline && !startRequested) {
          // A missing machine can have no usage record. Never resume an
          // existing machine without first checking its daily allowance.
          if (state !== "deleted" && usage === undefined) {
            throw new SandboxError("unavailable");
          }
          if (review) {
            if (
              attempted ||
              state !== "stopped" ||
              !(Date.now() < resumeBy) ||
              usage.usedSeconds !== review.usedSeconds
            ) {
              throw new SandboxError("unavailable");
            }
            attempted = true;
          }
          startRequested = true;
          confirmed = false;
          observe?.(state === "deleted" ? "create" : "resume");
          const result = await request("", {});
          checkUsage(result?.usage);
          resumed = state !== "deleted";
          // Confirm via GET immediately. Only space out subsequent polls.
          continue;
        }
      } catch (error) {
        if (!(error instanceof StateChanged)) {
          throw error;
        }
        // A concurrent start or a machine transition. Re-read before writing.
      }
      await delay(pollMs, undefined, { signal });
    }
  }

  // Share only concurrent opens. Each later click needs a fresh preview.
  return (options) => {
    if (!pending) {
      pending = open(options)
        .catch((error) => {
          if (error instanceof SandboxError) {
            throw error;
          }
          const timedOut = ["TimeoutError", "AbortError"].includes(error?.name);
          throw new SandboxError(timedOut ? "timeout" : "unavailable");
        })
        .finally(() => {
          pending = undefined;
        });
    }
    return pending;
  };
}
