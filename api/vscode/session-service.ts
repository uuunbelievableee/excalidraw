export type VscodeSessionAction = "open" | "refresh";

export type VscodeSession = {
  provider: "mock" | "openlabs";
  previewUrl: string;
  expiresAt: string;
};

export type SessionResponse =
  | ({ status: "ready" } & VscodeSession)
  | { error: "method_not_allowed" | "invalid_request" | "session_unavailable" };

export interface VscodeSessionProvider {
  open(): Promise<VscodeSession>;
  refresh(): Promise<VscodeSession>;
}

const MOCK_PREVIEW_PATH = "/mock-vscode.html";
const PREVIEW_TTL_MS = 60 * 60 * 1000;

const mockProvider: VscodeSessionProvider = {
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

  return (
    (value.provider === "mock" || value.provider === "openlabs") &&
    isSafePreviewUrl(value.previewUrl) &&
    Number.isFinite(expiresAt) &&
    expiresAt > Date.now()
  );
};

/**
 * Provider-neutral session endpoint logic. The current provider is deliberately
 * local and simulated; a later OpenLabs adapter can implement the same two
 * operations without changing the HTTP contract or exposing command input.
 */
export const handleVscodeSessionRequest = async (
  method: string | undefined,
  body: unknown,
  provider: VscodeSessionProvider = mockProvider,
): Promise<{ statusCode: number; body: SessionResponse }> => {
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
      return {
        statusCode: 503,
        body: { error: "session_unavailable" },
      };
    }

    return {
      statusCode: 200,
      body: { status: "ready", ...session },
    };
  } catch {
    // Do not return provider exceptions, which may contain request data.
    return {
      statusCode: 503,
      body: { error: "session_unavailable" },
    };
  }
};
