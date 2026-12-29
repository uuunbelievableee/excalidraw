import { setTimeout as delay } from "node:timers/promises";

const endpoint = "https://openlabs.live/api/builder-sandbox/v1/sandbox";
const port = 8080;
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
const launch = `${python} '${paths}
with (root / "service.lock").open("a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit(0)
    # Resolve the course folder inside VS Code, without an extra HTTP redirect
    # or restoring another directory previously opened by a reviewer.
    subprocess.run([server, "--user-data-dir", profile, "--bind-addr", "0.0.0.0:${port}", "--auth", "none",
                    "--disable-workspace-trust", "--disable-telemetry", "--disable-update-check",
                    "--ignore-last-opened", "--vscode-option", "default-folder=" + str(workspace)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
'`;

const waitForEditor = `${python} '${probe}
import time
deadline = time.monotonic() + 8
while not healthy():
    if time.monotonic() >= deadline:
        raise SystemExit(1)
    time.sleep(0.2)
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

async function openEditor(request, observe) {
  const check = await request("/exec", { command: prepare, timeout: 45 });
  const state = check.result?.trim();
  if (
    check.exitCode !== 0 ||
    !["ready", "start", "installed"].includes(state)
  ) {
    throw new SandboxError("unavailable");
  }
  observe?.(state);
  if (state !== "ready") {
    await request("/exec", { command: launch, background: true });
    const ready = await request("/exec", {
      command: waitForEditor,
      timeout: 10,
    });
    if (ready.exitCode !== 0) {
      throw new SandboxError("timeout");
    }
  }
  return preview(await request("/preview", { port }));
}

class StateChanged extends Error {}

export function createSandbox({
  token,
  fetchImpl = fetch,
  timeoutMs = 50000,
  pollMs = 750,
  observe,
  allowCreate = true,
}) {
  let pending;

  async function open() {
    observe?.("request");
    const signal = AbortSignal.timeout(timeoutMs);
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
      await response.body?.cancel();
      if (response.status === 404 && !body) {
        return { sandbox: null };
      }
      if (response.status === 409 || response.status === 404) {
        throw new StateChanged();
      }
      const code = { 429: "quota", 503: "capacity", 504: "timeout" };
      throw new SandboxError(code[response.status] ?? "unavailable");
    }

    let startRequested = false;
    while (true) {
      try {
        const { sandbox, usage } = await request();
        if (usage && usage.usedSeconds >= usage.limitSeconds) {
          throw new SandboxError("quota");
        }
        const state = sandbox === null ? "deleted" : sandbox.state;
        if (!allowCreate && state === "deleted") {
          throw new SandboxError("unavailable");
        }
        if (state === "started") {
          startRequested = false;
          observe?.("machine-ready");
          const result = await openEditor(request, observe);
          observe?.("preview-ready");
          return result;
        }
        if (!state || state === "error" || state === "build_failed") {
          throw new SandboxError("unavailable");
        }
        if (
          !startRequested &&
          ["deleted", "stopped", "archived"].includes(state)
        ) {
          startRequested = true;
          observe?.(state === "deleted" ? "create" : "resume");
          await request("", {});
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
  return () => {
    if (!pending) {
      pending = open()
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
