export type VscodeSessionAction = "open" | "refresh";

export type VscodeSession = {
  provider: "mock" | "openlabs" | "local-code-server" | "same-site-gateway";
  previewUrl: string;
  expiresAt: string;
};

export type SessionResponse =
  | ({ status: "ready" } & VscodeSession)
  | { error: "method_not_allowed" | "invalid_request" | "session_unavailable" };

export type SessionFailureStage =
  | "provider"
  | "preview_signing"
  | "gateway_lease";

export class VscodeSessionFailure extends Error {
  constructor(readonly stage: SessionFailureStage) {
    super(
      stage === "gateway_lease"
        ? "gateway_unavailable"
        : "openlabs_unavailable",
    );
    this.name = "VscodeSessionFailure";
  }
}

export type SessionFailureEvent = {
  stage: SessionFailureStage;
  action: VscodeSessionAction;
};

export interface VscodeSessionProvider {
  open(): Promise<VscodeSession>;
  refresh(): Promise<VscodeSession>;
}

const MOCK_PREVIEW_PATH = "/mock-vscode.html";
const PREVIEW_TTL_MS = 60 * 60 * 1000;

export const mockVscodeSessionProvider: VscodeSessionProvider = {
  async open() {
    return createMockSession();
  },
  async refresh() {
    return createMockSession();
  },
};

const createMockSession = (): VscodeSession => ({
  provider: "mock",
  previewUrl: MOCK_PREVIEW_PATH,
  expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidAction = (value: unknown): value is VscodeSessionAction =>
  value === "open" || value === "refresh";

const isSafeLocalCodeServerPreviewUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 4096) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      (url.port === "8080" || url.port === "3001") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
};

const isSafePreviewUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 4096) {
    return false;
  }

  if (value.startsWith("/") && !value.startsWith("//")) {
    return !value.includes("\\");
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.hostname.endsWith(".")
    );
  } catch {
    return false;
  }
};

const isValidSession = (value: unknown): value is VscodeSession => {
  if (!isRecord(value)) {
    return false;
  }

  const expiresAt =
    typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) : NaN;

  const isKnownProvider =
    value.provider === "mock" ||
    value.provider === "openlabs" ||
    value.provider === "local-code-server" ||
    value.provider === "same-site-gateway";
  const isSafeUrl =
    value.provider === "local-code-server"
      ? isSafeLocalCodeServerPreviewUrl(value.previewUrl)
      : isSafePreviewUrl(value.previewUrl);

  return (
    isKnownProvider &&
    isSafeUrl &&
    Number.isFinite(expiresAt) &&
    expiresAt > Date.now()
  );
};

/**
 * Provider-neutral session endpoint logic. Mock, loopback code-server,
 * OpenLabs, and the same-site gateway share this contract without exposing
 * command input.
 */
export const handleVscodeSessionRequest = async (
  method: string | undefined,
  body: unknown,
  provider: VscodeSessionProvider = mockVscodeSessionProvider,
  onFailure?: (event: SessionFailureEvent) => void,
): Promise<{ statusCode: number; body: SessionResponse }> => {
  const reportFailure = (event: SessionFailureEvent) => {
    try {
      onFailure?.(event);
    } catch {
      // Diagnostics must never alter the public session response.
    }
  };

  if (method !== "POST") {
    return {
      statusCode: 405,
      body: { error: "method_not_allowed" },
    };
  }

  if (
    !isRecord(body) ||
    Object.keys(body).length !== 1 ||
    !isValidAction(body.action)
  ) {
    return {
      statusCode: 400,
      body: { error: "invalid_request" },
    };
  }

  try {
    const session = await provider[body.action]();
    if (!isValidSession(session)) {
      reportFailure({ stage: "provider", action: body.action });
      return {
        statusCode: 503,
        body: { error: "session_unavailable" },
      };
    }

    return {
      statusCode: 200,
      body: { status: "ready", ...session },
    };
  } catch (error) {
    // Do not return provider exceptions, which may contain request data.
    reportFailure({
      stage: error instanceof VscodeSessionFailure ? error.stage : "provider",
      action: body.action,
    });
    return {
      statusCode: 503,
      body: { error: "session_unavailable" },
    };
  }
};
