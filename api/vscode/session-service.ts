import { randomUUID } from "node:crypto";

export type VscodeSessionAction = "open" | "refresh";

export type VscodeSession = {
  provider:
    | "mock"
    | "openlabs"
    | "local-code-server"
    | "same-site-gateway"
    | "openlabs-ticket";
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

export type SessionRequestTrigger =
  | "component_mount"
  | "user_open"
  | "user_refresh"
  | "lease_timer"
  | "unknown";

export type SessionRequestContext = {
  requestId: string;
  trigger: SessionRequestTrigger;
};

export type GatewayLeaseFailureReason =
  | "configuration_unavailable"
  | "http_rejected"
  | "tls_certificate_rejected"
  | "connection_refused"
  | "dns_resolution_failed"
  | "timeout"
  | "connection_reset"
  | "network_error"
  | "provider_response_invalid";

const requestIdPattern = /^[a-f0-9]{32}$/;
const requestTriggers = new Set<SessionRequestTrigger>([
  "component_mount",
  "user_open",
  "user_refresh",
  "lease_timer",
  "unknown",
]);

export const createSessionRequestContext = (
  requestIdValue: unknown,
  triggerValue: unknown,
): SessionRequestContext => ({
  requestId:
    typeof requestIdValue === "string" && requestIdPattern.test(requestIdValue)
      ? requestIdValue
      : randomUUID().replaceAll("-", ""),
  trigger:
    typeof triggerValue === "string" &&
    requestTriggers.has(triggerValue as SessionRequestTrigger)
      ? (triggerValue as SessionRequestTrigger)
      : "unknown",
});

export class VscodeSessionFailure extends Error {
  constructor(
    readonly stage: SessionFailureStage,
    readonly diagnostic?: {
      requestId?: string;
      reason?: GatewayLeaseFailureReason;
      httpStatus?: number;
    },
  ) {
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
  requestId?: string;
  trigger?: SessionRequestTrigger;
  reason?: GatewayLeaseFailureReason;
  httpStatus?: number;
};

export interface VscodeSessionProvider {
  open(context?: SessionRequestContext): Promise<VscodeSession>;
  refresh(context?: SessionRequestContext): Promise<VscodeSession>;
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
    value.provider === "same-site-gateway" ||
    value.provider === "openlabs-ticket";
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
  context: SessionRequestContext = createSessionRequestContext(
    undefined,
    undefined,
  ),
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
    const session = await provider[body.action](context);
    if (!isValidSession(session)) {
      reportFailure({
        stage: "provider",
        action: body.action,
        requestId: context.requestId,
        trigger: context.trigger,
        reason: "provider_response_invalid",
      });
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
    const failure = error instanceof VscodeSessionFailure ? error : undefined;
    reportFailure({
      stage: failure?.stage ?? "provider",
      action: body.action,
      requestId: context.requestId,
      trigger: context.trigger,
      ...failure?.diagnostic,
    });
    return {
      statusCode: 503,
      body: { error: "session_unavailable" },
    };
  }
};
