import { VscodeSessionFailure, type VscodeSession } from "./session-service.js";

// Preserve only the HTTP status for server-side transfer diagnostics.
export class OpenLabsHttpError extends Error {
  constructor(public readonly status: number) {
    super("openlabs_unavailable");
  }
}

const OPENLABS_API_BASE = "https://openlabs.live/api/builder-sandbox/v1";
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const SANDBOX_START_TIMEOUT_MS = 30_000;
const SANDBOX_POLL_INTERVAL_MS = 1_000;
const CODE_SERVER_READY_TIMEOUT_MS = 25_000;
const CODE_SERVER_VERSION = "4.146.0";
// SHA-512 for the official Linux amd64 release asset, published by Coder's
// code-server packaging repository.
const CODE_SERVER_LINUX_AMD64_SHA512 =
  "47b1aa10fb69504c4d95335c6e0eab3ea8ff174afb7c830f11026ce9bea87b0ba58a12266017598ae2a26d82966323473649b9bd5668e6e7ab97b6ab87508a46";

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const timestampMicros = (value: unknown): number => {
  if (typeof value !== "string") {
    return NaN;
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    return NaN;
  }
  const fraction = /\.(\d+)(?=Z|[+-]\d{2}:?\d{2}$)/i.exec(value)?.[1] ?? "";
  const micros = Number(`${fraction}000000`.slice(0, 6));
  return Math.floor(milliseconds / 1000) * 1_000_000 + micros;
};

export const isSafePreviewUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 8192) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      !/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[|172\.(1[6-9]|2[0-9]|3[01])\.)/i.test(
        url.hostname,
      )
    );
  } catch {
    return false;
  }
};

const readBoundedResponse = async (response: Response): Promise<string> => {
  if (!response.body) {
    throw new Error("openlabs_unavailable");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("openlabs_unavailable");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

const CODE_SERVER_INSTALL_COMMAND = `set -eu
version=${CODE_SERVER_VERSION}
sha512=${CODE_SERVER_LINUX_AMD64_SHA512}
archive="$HOME/.cache/code-server-$version-linux-amd64.tar.gz"
root="$HOME/.local/lib"
binary="$root/code-server-$version-linux-amd64/bin/code-server"
mkdir -p "$HOME/.cache" "$root"
if [ ! -x "$binary" ] || ! "$binary" --version 2>/dev/null | head -n 1 | grep -q "^$version"; then
  curl --fail --location --retry 2 --connect-timeout 10 --max-time 110 \\
    "https://github.com/coder/code-server/releases/download/v$version/code-server-$version-linux-amd64.tar.gz" \\
    --output "$archive"
  printf '%s  %s\\n' "$sha512" "$archive" | sha512sum --check --status
  tar -xzf "$archive" -C "$root"
fi
"$binary" --version 2>/dev/null | head -n 1 | grep -q "^$version"
`;

export type OpenLabsCodeServerAuthMode = "password" | "signed-preview";

const getCodeServerStartCommand = (authMode: OpenLabsCodeServerAuthMode) => {
  const passwordLogin = authMode === "password";
  const authFlag = passwordLogin ? "password" : "none";
  const healthPath = passwordLogin ? "/login" : "/";
  const healthTitle = passwordLogin ? "code-server login" : "code-server";

  return `set -eu
version=${CODE_SERVER_VERSION}
binary="$HOME/.local/lib/code-server-$version-linux-amd64/bin/code-server"
test -x "$binary"
if python3 -c 'import urllib.request; r=urllib.request.urlopen("http://127.0.0.1:8080${healthPath}", timeout=2); body=r.read(1048576).decode("utf-8", "ignore").lower(); raise SystemExit(0 if r.status == 200 and "<title>${healthTitle}</title>" in body else 1)' >/dev/null 2>&1; then
  echo code-server-${authMode}-ready
  exit 0
fi
if python3 -c 'import socket; s=socket.socket(); s.settimeout(1); result=s.connect_ex(("127.0.0.1", 8080)); s.close(); raise SystemExit(0 if result == 0 else 1)' >/dev/null 2>&1; then
  echo code-server-port-in-use-mode-not-verified >&2
  exit 1
fi
mkdir -p "$HOME/.local/state"
exec "$binary" --bind-addr 0.0.0.0:8080 --auth ${authFlag} --disable-workspace-trust "$HOME" \\
  >>"$HOME/.local/state/code-server-$version.log" 2>&1
`;
};

const getCodeServerReadyCommand = (authMode: OpenLabsCodeServerAuthMode) => {
  const passwordLogin = authMode === "password";
  const healthPath = passwordLogin ? "/login" : "/";
  const healthTitle = passwordLogin ? "code-server login" : "code-server";

  return `python3 -c 'import time, urllib.request
deadline = time.monotonic() + ${CODE_SERVER_READY_TIMEOUT_MS / 1000}
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen("http://127.0.0.1:8080${healthPath}", timeout=2) as response:
            body = response.read(1048576).decode("utf-8", "ignore").lower()
            if response.status == 200 and "<title>${healthTitle}</title>" in body:
                raise SystemExit(0)
    except Exception:
        time.sleep(1)
raise SystemExit(1)'`;
};

export type OpenLabsPreview = {
  url: string;
  port: 8080 | 8092;
  expiresAt: string;
};

/**
 * The interface intentionally exposes only the fixed lifecycle operations the
 * product needs. There is no caller-selected command, port, or preview URL.
 */
export interface OpenLabsSessionClient {
  getSandbox(): Promise<JsonRecord | null>;
  startSandbox(): Promise<JsonRecord>;
  installCodeServer(): Promise<void>;
  startCodeServer(authMode: OpenLabsCodeServerAuthMode): Promise<void>;
  waitForCodeServer(authMode: OpenLabsCodeServerAuthMode): Promise<void>;
  createCodeServerPreview(): Promise<JsonRecord>;
}

export class OpenLabsSandboxClient implements OpenLabsSessionClient {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(token: string, fetchImpl: typeof fetch = fetch) {
    if (
      typeof token !== "string" ||
      !token.startsWith("plk_") ||
      /\s/.test(token) ||
      token.length > 8192
    ) {
      throw new Error("openlabs_unavailable");
    }

    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  async getSandbox(): Promise<JsonRecord | null> {
    return this.request("GET", "/sandbox", undefined, true);
  }

  async startSandbox(): Promise<JsonRecord> {
    const result = await this.request("POST", "/sandbox");
    if (!result) {
      throw new Error("openlabs_unavailable");
    }
    return result;
  }

  async installCodeServer(): Promise<void> {
    await this.executeFixedCommand(CODE_SERVER_INSTALL_COMMAND, {
      timeout: 120,
    });
  }

  async startCodeServer(
    authMode: OpenLabsCodeServerAuthMode = "password",
  ): Promise<void> {
    const result = await this.executeFixedCommand(
      getCodeServerStartCommand(authMode),
      { background: true },
    );
    if (
      typeof result.pid !== "number" &&
      typeof result.pid !== "string" &&
      result.exitCode !== 0
    ) {
      throw new Error("openlabs_unavailable");
    }
  }

  async waitForCodeServer(
    authMode: OpenLabsCodeServerAuthMode = "password",
  ): Promise<void> {
    await this.executeFixedCommand(getCodeServerReadyCommand(authMode), {
      timeout: 30,
    });
  }

  async createCodeServerPreview(): Promise<JsonRecord> {
    const result = await this.request("POST", "/sandbox/preview", {
      port: 8080,
    });
    if (!result) {
      throw new Error("openlabs_unavailable");
    }
    return result;
  }

  protected async executeFixedCommand(
    command: string,
    options: { timeout?: number; background?: boolean },
  ): Promise<JsonRecord> {
    const result = await this.request("POST", "/sandbox/exec", {
      command,
      ...options,
    });
    if (!result) {
      throw new Error("openlabs_unavailable");
    }
    if (options.background) {
      return result;
    }
    if (result.exitCode !== 0) {
      throw new Error("openlabs_unavailable");
    }
    return result;
  }

  protected async request(
    method: "GET" | "POST",
    path: "/sandbox" | "/sandbox/exec" | "/sandbox/preview",
    body?:
      | { port: 8080 | 8092 }
      | { command: string; timeout?: number; background?: boolean },
    allowNotFound = false,
  ): Promise<JsonRecord | null> {
    try {
      const response = await this.fetchImpl(`${OPENLABS_API_BASE}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(
          path === "/sandbox/exec" &&
            body &&
            "timeout" in body &&
            typeof body.timeout === "number"
            ? (body.timeout + 10) * 1_000
            : REQUEST_TIMEOUT_MS,
        ),
      });

      if (allowNotFound && response.status === 404) {
        return null;
      }
      if (path === "/sandbox" && response.status === 409) {
        // The platform uses 409 while the account-scoped sandbox is changing
        // state. Treat it as a transition and poll status.
        return { sandbox: { state: "starting" } };
      }
      if (!response.ok) {
        throw new OpenLabsHttpError(response.status);
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_RESPONSE_BYTES
      ) {
        throw new Error("openlabs_unavailable");
      }

      const text = await readBoundedResponse(response);
      const value: unknown = JSON.parse(text);
      if (!isRecord(value)) {
        throw new Error("openlabs_unavailable");
      }

      return value;
    } catch (error) {
      if (error instanceof OpenLabsHttpError) throw error;
      // Do not forward provider response bodies, URLs, or exception messages.
      throw new Error("openlabs_unavailable");
    }
  }
}

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const getSandboxRecord = (value: JsonRecord | null): JsonRecord | null =>
  value && isRecord(value.sandbox) ? value.sandbox : null;

const isUnidentifiedTransition = (sandbox: JsonRecord): boolean =>
  (sandbox.state === "starting" || sandbox.state === "creating") &&
  typeof sandbox.createdAt !== "string";

const hasExpectedIdentity = (
  sandbox: JsonRecord,
  expectedSandboxCreatedAt?: string,
  allowUnpinnedSandbox = false,
): boolean => {
  const actualCreatedAt = timestampMicros(sandbox.createdAt);
  if (!Number.isFinite(actualCreatedAt)) {
    return false;
  }
  if (!expectedSandboxCreatedAt) {
    return allowUnpinnedSandbox;
  }
  const expectedCreatedAt = timestampMicros(expectedSandboxCreatedAt);
  return (
    Number.isFinite(expectedCreatedAt) && actualCreatedAt === expectedCreatedAt
  );
};

export const createOpenLabsSessionProvider = (
  client: OpenLabsSessionClient,
  expectedSandboxCreatedAt?: string,
  lifecycleEnabled = false,
  allowNewSandbox = false,
  authMode: OpenLabsCodeServerAuthMode = "password",
  initialPreview?: OpenLabsPreview,
  previewPort: 8080 | 8092 = 8080,
): import("./session-service.js").VscodeSessionProvider => {
  let cachedPreview = initialPreview;
  let previewRequest: Promise<VscodeSession> | null = null;

  const asSession = (preview: unknown) => {
    if (!isRecord(preview)) {
      throw new Error("invalid_preview");
    }
    const previewUrl = preview.url;
    const expiresAt =
      typeof preview.expiresAt === "string"
        ? Date.parse(preview.expiresAt)
        : NaN;
    if (
      preview.port !== previewPort ||
      !isSafePreviewUrl(previewUrl) ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      throw new Error("invalid_preview");
    }

    return {
      provider: "openlabs" as const,
      previewUrl,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  };

  const issuePreview = async () => {
    if (cachedPreview && Date.parse(cachedPreview.expiresAt) > Date.now()) {
      try {
        return asSession(cachedPreview);
      } catch {
        cachedPreview = undefined;
        throw new VscodeSessionFailure("preview_signing");
      }
    }
    if (previewRequest) {
      return previewRequest;
    }

    const request = (async () => {
      try {
        const preview = await client.createCodeServerPreview();
        const session = asSession(preview);
        cachedPreview = {
          url: session.previewUrl,
          port: previewPort,
          expiresAt: session.expiresAt,
        };
        return session;
      } catch {
        throw new VscodeSessionFailure("preview_signing");
      }
    })();
    previewRequest = request;
    try {
      return await request;
    } finally {
      if (previewRequest === request) {
        previewRequest = null;
      }
    }
  };

  const open = async () => {
    try {
      if (!lifecycleEnabled) {
        throw new Error("openlabs_unavailable");
      }

      let status = await client.getSandbox();
      let sandbox = getSandboxRecord(status);

      if (
        sandbox &&
        !isUnidentifiedTransition(sandbox) &&
        !hasExpectedIdentity(
          sandbox,
          expectedSandboxCreatedAt,
          allowNewSandbox && !expectedSandboxCreatedAt,
        )
      ) {
        throw new Error("openlabs_unavailable");
      }

      const state = sandbox?.state;
      if (!sandbox && (!allowNewSandbox || expectedSandboxCreatedAt)) {
        throw new Error("openlabs_unavailable");
      }
      if (!sandbox || state === "stopped") {
        // This endpoint is scoped to the account's single sandbox; no machine ID
        // or caller-controlled target is accepted.
        await client.startSandbox();
      } else if (
        state !== "started" &&
        state !== "starting" &&
        state !== "creating"
      ) {
        throw new Error("openlabs_unavailable");
      }

      const deadline = Date.now() + SANDBOX_START_TIMEOUT_MS;
      while (true) {
        status = await client.getSandbox();
        sandbox = getSandboxRecord(status);
        if (!sandbox) {
          if (Date.now() >= deadline) {
            throw new Error("openlabs_unavailable");
          }
          await sleep(SANDBOX_POLL_INTERVAL_MS);
          continue;
        }
        if (isUnidentifiedTransition(sandbox)) {
          if (Date.now() >= deadline) {
            throw new Error("openlabs_unavailable");
          }
          await sleep(SANDBOX_POLL_INTERVAL_MS);
          continue;
        }
        if (
          !hasExpectedIdentity(
            sandbox,
            expectedSandboxCreatedAt,
            allowNewSandbox && !expectedSandboxCreatedAt,
          )
        ) {
          throw new Error("openlabs_unavailable");
        }
        if (sandbox.state === "started") {
          break;
        }
        if (
          sandbox.state !== "starting" &&
          sandbox.state !== "creating" &&
          sandbox.state !== "stopped"
        ) {
          throw new Error("openlabs_unavailable");
        }
        if (Date.now() >= deadline) {
          throw new Error("openlabs_unavailable");
        }
        await sleep(SANDBOX_POLL_INTERVAL_MS);
      }

      if (!expectedSandboxCreatedAt) {
        await client.installCodeServer();
      }
      await client.startCodeServer(authMode);
      await client.waitForCodeServer(authMode);
    } catch {
      throw new VscodeSessionFailure("provider");
    }

    return issuePreview();
  };

  const refresh = async () => {
    try {
      if (!lifecycleEnabled || !expectedSandboxCreatedAt) {
        throw new Error("openlabs_unavailable");
      }
      const sandbox = getSandboxRecord(await client.getSandbox());
      if (
        !sandbox ||
        sandbox.state !== "started" ||
        !hasExpectedIdentity(sandbox, expectedSandboxCreatedAt)
      ) {
        throw new Error("openlabs_unavailable");
      }
    } catch {
      throw new VscodeSessionFailure("provider");
    }
    return issuePreview();
  };

  return { open, refresh };
};
