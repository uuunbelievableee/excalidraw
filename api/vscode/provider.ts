import {
  OpenLabsSandboxClient,
  createOpenLabsSessionProvider,
} from "./openlabs-client";
import {
  mockVscodeSessionProvider,
  type VscodeSessionProvider,
} from "./session-service";

const unavailableProvider: VscodeSessionProvider = {
  async open() {
    throw new Error("session_unavailable");
  },
  async refresh() {
    throw new Error("session_unavailable");
  },
};

const LOCAL_PREVIEW_TTL_MS = 60 * 60 * 1000;

const createLocalCodeServerProvider = (
  hostname: "127.0.0.1" | "localhost",
): VscodeSessionProvider => {
  const createSession = async () => ({
    provider: "local-code-server" as const,
    previewUrl: `http://${hostname}:8080/`,
    expiresAt: new Date(Date.now() + LOCAL_PREVIEW_TTL_MS).toISOString(),
  });

  return { open: createSession, refresh: createSession };
};

export const getVscodeSessionProvider = (
  environment: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
): VscodeSessionProvider => {
  const mode = environment.VSCODE_SESSION_PROVIDER ?? "mock";

  if (mode === "mock") {
    return mockVscodeSessionProvider;
  }

  if (mode === "local-code-server") {
    const hostname = environment.LOCAL_CODE_SERVER_HOST ?? "127.0.0.1";
    if (hostname !== "127.0.0.1" && hostname !== "localhost") {
      return unavailableProvider;
    }
    return createLocalCodeServerProvider(hostname);
  }

  if (
    mode !== "openlabs" ||
    !environment.OPENLABS_TOKEN ||
    !environment.OPENLABS_EXPECTED_SANDBOX_CREATED_AT
  ) {
    return unavailableProvider;
  }

  try {
    return createOpenLabsSessionProvider(
      new OpenLabsSandboxClient(environment.OPENLABS_TOKEN, fetchImpl),
      environment.OPENLABS_EXPECTED_SANDBOX_CREATED_AT,
    );
  } catch {
    return unavailableProvider;
  }
};
