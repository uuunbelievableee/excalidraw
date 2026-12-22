import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";

import {
  OpenLabsSandboxClient,
  createOpenLabsSessionProvider,
  isSafePreviewUrl,
} from "./openlabs-client.js";

export const PINNED_SANDBOX = "2026-12-14T18:35:59.828644+00:00";
export type ProxyTimingEvent = {
  stage:
    | "sandbox_status"
    | "sandbox_start"
    | "runtime_probe"
    | "runtime_upload"
    | "editor"
    | "editor_check"
    | "inspect"
    | "apply"
    | "launch"
    | "preview_signing";
  durationMs: number;
  outcome: "completed" | "failed";
};

export type EditorSessionIdentity = { binding: string; expiresAtMs: number };

export type ManagedProxyRun = {
  runId: string;
  stopAtMs: number;
  parentOrigin: string;
};

/** Only an explicitly armed, short-lived experiment may resume this sandbox. */
export const readManagedProxyRun = (
  env: Record<string, string | undefined>,
): ManagedProxyRun => {
  const stopAtMs = Date.parse(env.OPENLABS_RUN_STOP_AT ?? "");
  const runId = env.OPENLABS_RUN_ID ?? "";
  const parent = new URL(env.VSCODE_SESSION_ORIGIN ?? "");
  if (
    env.OPENLABS_WATCHDOG_READY !== "true" ||
    !/^[a-f0-9]{32}$/.test(runId) ||
    !Number.isFinite(stopAtMs) ||
    stopAtMs <= Date.now() ||
    stopAtMs > Date.now() + 30 * 60_000 ||
    parent.protocol !== "https:" ||
    parent.origin !== env.VSCODE_SESSION_ORIGIN ||
    parent.username ||
    parent.password ||
    parent.port
  ) {
    throw new Error("managed_run_unavailable");
  }
  return { runId, stopAtMs, parentOrigin: parent.origin };
};

const assets = () => {
  const files = {
    "internal-proxy-runtime.py": "scripts/openlabs-internal-proxy/runtime.py",
    "internal-proxy-service.mjs": "scripts/openlabs-internal-proxy/service.mjs",
    "cloud_init.py": "scripts/openlabs-rebuild/cloud_init.py",
    "entry-hashes.json": "scripts/openlabs-rebuild/entry-hashes.json",
    "readonly_editor_health.py": "scripts/readonly_editor_health.py",
  };
  const payload = gzipSync(
    Buffer.from(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(files).map(([name, path]) => [
            name,
            readFileSync(resolve(process.cwd(), path)).toString("base64"),
          ]),
        ),
      ),
    ),
  );
  return {
    payload: payload.toString("base64"),
    hash: createHash("sha256").update(payload).digest("hex"),
  };
};

/** No browser-controlled command/port/host and no installation or password rotation. */
export class InternalProxyClient extends OpenLabsSandboxClient {
  private directory?: string;
  private allowStart = false;
  private editorReady = false;
  constructor(
    token: string,
    private readonly run: ManagedProxyRun,
    fetchImpl?: typeof fetch,
    private readonly timing?: (event: ProxyTimingEvent) => void,
    private readonly editorSession?: EditorSessionIdentity,
  ) {
    super(token, fetchImpl);
  }
  private assertActive() {
    if (Date.now() >= this.run.stopAtMs) {
      throw new Error("managed_run_expired");
    }
  }
  private async measure<T>(
    stage: ProxyTimingEvent["stage"],
    operation: () => Promise<T>,
  ): Promise<T> {
    const started = performance.now();
    let outcome: ProxyTimingEvent["outcome"] = "failed";
    try {
      const result = await operation();
      outcome = "completed";
      return result;
    } finally {
      this.timing?.({
        stage,
        durationMs: Math.round(performance.now() - started),
        outcome,
      });
    }
  }
  override async getSandbox() {
    this.assertActive();
    return this.measure("sandbox_status", () => super.getSandbox());
  }
  override async startSandbox() {
    this.assertActive();
    return this.measure("sandbox_start", () => super.startSandbox());
  }
  override async installCodeServer(): Promise<void> {
    throw new Error("installation_forbidden");
  }

  private async ensureRuntime(allowUpload = true) {
    this.assertActive();
    if (this.directory) {
      return;
    }
    const { payload, hash } = assets();
    const directory = `~/.local/state/ai-builder-internal-proxy/runtime-${hash}`;
    // A versioned private payload plus per-upload random staging prevents mixed concurrent uploads.
    const staging = `${directory}.upload-${randomBytes(16).toString("hex")}`;
    const probe = await this.measure("runtime_probe", () =>
      this.executeFixedCommand(
        `test -f ${directory}/.verified && printf ready || printf missing`,
        { timeout: 5 },
      ),
    );
    if (probe.result !== "ready") {
      if (!allowUpload) throw new Error("runtime_unavailable");
      await this.measure("runtime_upload", async () => {
        await this.executeFixedCommand(`umask 077; mkdir -p ${staging}`, {
          timeout: 5,
        });
        for (let i = 0; i < payload.length; i += 1024) {
          this.assertActive();
          // Base64 alphabet only; no secret/token or caller input is interpolated into shell syntax.
          await this.executeFixedCommand(
            `printf '%s' '${payload.slice(
              i,
              i + 1024,
            )}' >> ${staging}/payload.b64`,
            { timeout: 5 },
          );
        }
        const setup = `import base64,gzip,hashlib,json,os;from pathlib import Path;p=Path('${staging.replace(
          "~/",
          "",
        )}');p=Path.home()/p;b=base64.b64decode((p/'payload.b64').read_bytes());assert hashlib.sha256(b).hexdigest()=='${hash}';files=json.loads(gzip.decompress(b));[(p/n).write_bytes(base64.b64decode(v)) for n,v in files.items()];[(p/n).chmod(0o600) for n in files];(p/'.verified').write_text('${hash}');target=Path.home()/'${directory.replace(
          "~/",
          "",
        )}';os.rename(p,target) if not target.exists() else __import__('shutil').rmtree(p)`;
        await this.executeFixedCommand(
          `python3 -c '${setup.replaceAll("'", "'\\''")}'`,
          { timeout: 10 },
        );
      });
    }
    this.directory = directory;
  }
  protected async remote(
    action: "editor" | "editor_check" | "inspect" | "apply" | "launch",
    extra: Record<string, unknown> = {},
  ) {
    await this.ensureRuntime(action !== "launch");
    this.assertActive();
    const claimId =
      typeof extra.claimId === "string"
        ? extra.claimId
        : randomBytes(16).toString("hex");
    const encoded = Buffer.from(
      JSON.stringify({
        ...this.run,
        action,
        ...extra,
        claimId,
        ...(this.editorSession
          ? {
              editorSession: this.editorSession,
              sandboxCreatedAt: PINNED_SANDBOX,
            }
          : {}),
      }),
    ).toString("base64");
    const file = `${this.directory}/request-${randomBytes(16).toString(
      "hex",
    )}.json`;
    const write = `import base64,os;from pathlib import Path;p=Path.home()/'${file.replace(
      "~/",
      "",
    )}';fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600);os.write(fd,base64.b64decode('${encoded}'));os.close(fd)`;
    const result = await this.measure(action, () =>
      this.executeFixedCommand(
        `python3 -c '${write.replaceAll("'", "'\\''")}' && python3 ${
          this.directory
        }/internal-proxy-runtime.py --request-file ${file}`,
        { timeout: action === "editor" ? 75 : 25 },
      ),
    );
    const receipt: unknown = JSON.parse(String(result.result));
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
      throw new Error("proxy_receipt_invalid");
    }
    return receipt as Record<string, unknown>;
  }
  override async startCodeServer(): Promise<void> {
    this.editorReady = false;
    this.allowStart = false;
    const receipt = await this.remote("editor");
    if (receipt.state !== "editor_ready") {
      throw new Error("editor_not_ready");
    }
    this.allowStart = true;
    this.editorReady = true;
  }
  override async waitForCodeServer(): Promise<void> {
    this.assertActive();
    // The same request already verified the installation, process, port and
    // authenticated HTTP response through start_existing. Consume that receipt.
    if (this.editorReady) {
      this.editorReady = false;
      return;
    }
    if ((await this.remote("editor_check")).state !== "editor_ready") {
      throw new Error("editor_not_ready");
    }
  }
  override async createCodeServerPreview() {
    const claimId = randomBytes(16).toString("hex");
    let receipt = await this.remote("inspect", {
      claimId,
      allowStart: this.allowStart,
    });
    if (receipt.state === "claim") {
      this.assertActive();
      const preview = await this.measure("preview_signing", () =>
        this.request("POST", "/sandbox/preview", {
          port: 8092,
        }),
      );
      const parsed = new URL(String(preview?.url));
      const expiresAtMs = Math.min(
        Date.parse(String(preview?.expiresAt)),
        this.run.stopAtMs,
      );
      if (
        !isSafePreviewUrl(preview?.url) ||
        preview?.port !== 8092 ||
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        parsed.port ||
        !["", "/"].includes(parsed.pathname) ||
        !Number.isFinite(expiresAtMs) ||
        expiresAtMs <= Date.now()
      ) {
        throw new Error("proxy_preview_invalid");
      }
      receipt = await this.remote("apply", {
        claimId,
        preview: { url: preview.url, port: 8092, expiresAtMs },
      });
    }
    if (
      receipt.state !== "ready" ||
      !receipt.preview ||
      typeof receipt.preview !== "object"
    ) {
      throw new Error("proxy_lease_unavailable");
    }
    const preview = receipt.preview as Record<string, unknown>;
    if (this.editorSession) {
      if (
        typeof receipt.launchId !== "string" ||
        !/^[a-f0-9]{64}$/.test(receipt.launchId)
      )
        throw new Error("launch_unavailable");
      return {
        url: `${this.run.parentOrigin}/api/vscode/session?launch=${receipt.launchId}`,
        port: 8092,
        expiresAt: new Date(
          Math.min(Number(preview.expiresAtMs), this.editorSession.expiresAtMs),
        ).toISOString(),
      };
    }
    return {
      url: preview.url,
      port: 8092,
      expiresAt: new Date(Number(preview.expiresAtMs)).toISOString(),
    };
  }
  async redeemLaunch(launchId: string) {
    if (!this.editorSession || !/^[a-f0-9]{64}$/.test(launchId))
      throw new Error("launch_unavailable");
    const result = await this.getSandbox();
    const sandbox = result?.sandbox as Record<string, unknown> | undefined;
    if (sandbox?.createdAt !== PINNED_SANDBOX || sandbox.state !== "started")
      throw new Error("launch_unavailable");
    const receipt = await this.remote("launch", { launchId });
    if (
      receipt.state !== "ticket" ||
      typeof receipt.ticket !== "string" ||
      !/^[a-f0-9]{64}$/.test(receipt.ticket) ||
      !isSafePreviewUrl(receipt.url)
    )
      throw new Error("launch_unavailable");
    // Only append our own one-use gateway parameter. Preserve the opaque official URL exactly.
    const url = new URL(receipt.url);
    if (
      url.hash ||
      url.searchParams.has("_l1_entry") ||
      !["", "/"].includes(url.pathname)
    )
      throw new Error("launch_unavailable");
    return `${receipt.url}${receipt.url.includes("?") ? "&" : "?"}_l1_entry=${
      receipt.ticket
    }`;
  }
}

const internalProxyClient = (
  env: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
  timing?: (event: ProxyTimingEvent) => void,
  session?: EditorSessionIdentity,
) => {
  const mode = env.OPENLABS_PROXY_ENTRY_MODE ?? "password";
  if (
    (mode !== "password" && mode !== "ticket") ||
    (mode === "ticket" &&
      (!session ||
        !/^[\w-]{43}$/.test(session.binding) ||
        session.expiresAtMs <= Date.now())) ||
    env.OPENLABS_EXPECTED_SANDBOX_CREATED_AT !== PINNED_SANDBOX ||
    env.OPENLABS_ALLOW_NEW_SANDBOX !== "false" ||
    env.OPENLABS_CODE_SERVER_AUTH_MODE !== "password" ||
    env.OPENLABS_CODE_SERVER_AUTH_ENABLED !== "true" ||
    env.OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED !== "false" ||
    env.OPENLABS_SANDBOX_LIFECYCLE_ENABLED !== "true"
  ) {
    throw new Error("internal_proxy_configuration_invalid");
  }
  return new InternalProxyClient(
    env.OPENLABS_TOKEN ?? "",
    readManagedProxyRun(env),
    fetchImpl,
    timing,
    mode === "ticket" ? session : undefined,
  );
};

export const redeemInternalProxyLaunch = (
  env: Record<string, string | undefined>,
  session: EditorSessionIdentity,
  launchId: string,
  fetchImpl?: typeof fetch,
) => {
  if (
    env.VSCODE_SESSION_PROVIDER !== "openlabs-internal-proxy" ||
    env.OPENLABS_PROXY_ENTRY_MODE !== "ticket"
  )
    throw new Error("launch_unavailable");
  return internalProxyClient(env, fetchImpl, undefined, session).redeemLaunch(
    launchId,
  );
};

export const createInternalProxyProvider = (
  env: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
  timing?: (event: ProxyTimingEvent) => void,
  session?: EditorSessionIdentity,
): import("./session-service.js").VscodeSessionProvider => {
  const provider = createOpenLabsSessionProvider(
    internalProxyClient(env, fetchImpl, timing, session),
    PINNED_SANDBOX,
    true,
    false,
    "password",
    undefined,
    8092,
  );
  if (env.OPENLABS_PROXY_ENTRY_MODE !== "ticket") return provider;
  return {
    async open(context) {
      return { ...(await provider.open(context)), provider: "openlabs-ticket" };
    },
    async refresh(context) {
      return {
        ...(await provider.refresh(context)),
        provider: "openlabs-ticket",
      };
    },
  };
};
