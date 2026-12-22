import {
  createInternalProxyProvider,
  type ProxyTimingEvent,
  type EditorSessionIdentity,
} from "./internal-proxy-client.js";
import {
  OpenLabsSandboxClient,
  createOpenLabsSessionProvider,
  type OpenLabsCodeServerAuthMode,
} from "./openlabs-client.js";
import {
  mockVscodeSessionProvider,
  type VscodeSessionProvider,
} from "./session-service.js";
import { createGatewaySessionProvider } from "./gateway-provider.js";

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
  gatewayEnabled: boolean,
): VscodeSessionProvider => {
  const createSession = async () => ({
    provider: "local-code-server" as const,
    previewUrl: gatewayEnabled
      ? `http://${hostname}:3001/`
      : `http://${hostname}:8080/`,
    expiresAt: new Date(Date.now() + LOCAL_PREVIEW_TTL_MS).toISOString(),
  });

  return { open: createSession, refresh: createSession };
};

export const getVscodeSessionProvider = (
  environment: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
  timing?: (event: ProxyTimingEvent) => void,
  session?: EditorSessionIdentity,
): VscodeSessionProvider => {
  const mode = environment.VSCODE_SESSION_PROVIDER ?? "mock";
  if (
    environment.OPENLABS_PROXY_ENTRY_MODE === "ticket" &&
    mode !== "openlabs-internal-proxy"
  )
    return unavailableProvider;
  const hasInitialPreview =
    environment.OPENLABS_INITIAL_PREVIEW_URL !== undefined ||
    environment.OPENLABS_INITIAL_PREVIEW_EXPIRES_AT !== undefined;
  if (
    hasInitialPreview &&
    (!environment.OPENLABS_INITIAL_PREVIEW_URL ||
      !environment.OPENLABS_INITIAL_PREVIEW_EXPIRES_AT ||
      mode !== "openlabs-gateway")
  ) {
    return unavailableProvider;
  }
  const expectedSandboxCreatedAt =
    environment.OPENLABS_EXPECTED_SANDBOX_CREATED_AT;
  const allowNewSandbox = environment.OPENLABS_ALLOW_NEW_SANDBOX === "true";
  const authMode = environment.OPENLABS_CODE_SERVER_AUTH_MODE ?? "password";
  const isSupportedAuthMode =
    authMode === "password" || authMode === "signed-preview";
  const hasApprovedAuthConfig =
    (authMode === "password" &&
      environment.OPENLABS_CODE_SERVER_AUTH_ENABLED === "true") ||
    (authMode === "signed-preview" &&
      environment.OPENLABS_CODE_SERVER_AUTH_ENABLED === "false" &&
      environment.OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED === "true");

  if (mode === "mock") {
    return mockVscodeSessionProvider;
  }

  if (mode === "local-code-server") {
    const hostname = environment.LOCAL_CODE_SERVER_HOST ?? "127.0.0.1";
    if (hostname !== "127.0.0.1" && hostname !== "localhost") {
      return unavailableProvider;
    }
    return createLocalCodeServerProvider(
      hostname,
      environment.LOCAL_VSCODE_GATEWAY_ENABLED === "true",
    );
  }

  if (
    (mode !== "openlabs" &&
      mode !== "openlabs-gateway" &&
      mode !== "openlabs-internal-proxy") ||
    (mode === "openlabs-gateway" && !expectedSandboxCreatedAt) ||
    (mode === "openlabs-gateway" &&
      (authMode !== "password" || allowNewSandbox)) ||
    !environment.OPENLABS_TOKEN ||
    (!expectedSandboxCreatedAt && !allowNewSandbox) ||
    environment.OPENLABS_SANDBOX_LIFECYCLE_ENABLED !== "true" ||
    !isSupportedAuthMode ||
    !hasApprovedAuthConfig
  ) {
    return unavailableProvider;
  }

  if (mode === "openlabs-internal-proxy") {
    try {
      return createInternalProxyProvider(
        environment,
        fetchImpl,
        timing,
        session,
      );
    } catch {
      return unavailableProvider;
    }
  }

  try {
    // Require an explicit editor access-control mode.
    const openLabsProvider = createOpenLabsSessionProvider(
      new OpenLabsSandboxClient(environment.OPENLABS_TOKEN, fetchImpl),
      expectedSandboxCreatedAt,
      true,
      allowNewSandbox,
      authMode as OpenLabsCodeServerAuthMode,
      hasInitialPreview
        ? {
            url: environment.OPENLABS_INITIAL_PREVIEW_URL!,
            expiresAt: environment.OPENLABS_INITIAL_PREVIEW_EXPIRES_AT!,
            port: 8080,
          }
        : undefined,
    );
    if (mode === "openlabs-gateway") {
      return createGatewaySessionProvider(
        openLabsProvider,
        {
          controlUrl: environment.VSCODE_GATEWAY_CONTROL_URL,
          publicUrl: environment.VSCODE_GATEWAY_PUBLIC_URL,
          controlToken: environment.VSCODE_GATEWAY_CONTROL_TOKEN,
          controlCaFile: environment.VSCODE_GATEWAY_CONTROL_CA_FILE,
          expectedSandboxCreatedAt,
        },
        fetchImpl,
      );
    }
    return openLabsProvider;
  } catch {
    return unavailableProvider;
  }
};
