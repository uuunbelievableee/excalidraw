import {
  createSessionAccess,
  editorAccessGrantedPage,
  editorAccessPage,
} from "./session-access.js";
import {
  createSessionRequestContext,
  handleVscodeSessionRequest,
} from "./session-service.js";
import type { SessionFailureStage } from "./session-service.js";
import { getVscodeSessionProvider } from "./provider.js";
import {
  redeemInternalProxyLaunch,
  type EditorSessionIdentity,
} from "./internal-proxy-client.js";

type ApiRequest = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type ApiResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): ApiResponse;
  json(value: unknown): void;
  send(value: string): void;
};

const logSessionDiagnostic = (
  event: "request" | "failure" | "response",
  details: {
    requestId?: string;
    action?: "open" | "refresh";
    trigger?: string;
    stage?: SessionFailureStage;
    reason?: string;
    httpStatus?: number;
    provider?: string;
  },
) => {
  // Fixed allowlisted fields only: never log headers, exceptions, URLs, or
  // credential/lease data.
  console.warn(
    "VSCODE_SESSION_DIAGNOSTIC " +
      JSON.stringify({
        service: "session_api",
        event,
        requestId: details.requestId,
        action: details.action,
        trigger: details.trigger,
        ...(event === "failure"
          ? {
              stage: details.stage,
              reason: details.reason,
              httpStatus: details.httpStatus,
            }
          : event === "response"
          ? {
              httpStatus: details.httpStatus,
              reason: details.reason,
              provider: details.provider,
            }
          : {}),
      }),
  );
};

export default async function handler(req: ApiRequest, res: ApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");

  const env = process.env;
  const requestContext = createSessionRequestContext(
    req.headers?.["x-vscode-session-request-id"],
    req.headers?.["x-vscode-session-trigger"],
  );
  const previewOrigin =
    env.VSCODE_SESSION_PROVIDER === "mock" &&
    env.VERCEL_ENV === "preview" &&
    env.VERCEL_URL
      ? `https://${env.VERCEL_URL}`
      : undefined;
  const accessEnvironment =
    env.VSCODE_SESSION_ORIGIN || !previewOrigin
      ? env
      : { ...env, VSCODE_SESSION_ORIGIN: previewOrigin };
  const realSandbox =
    env.VSCODE_SESSION_PROVIDER === "openlabs" ||
    env.VSCODE_SESSION_PROVIDER === "openlabs-gateway" ||
    env.VSCODE_SESSION_PROVIDER === "openlabs-internal-proxy";
  const gated =
    env.VERCEL_ENV === "preview" ||
    realSandbox ||
    env.VSCODE_SESSION_ACCESS_KEY !== undefined ||
    accessEnvironment.VSCODE_SESSION_ORIGIN !== undefined;
  const accessPage = req.query?.access === "1";
  let editorSession: EditorSessionIdentity | undefined;
  if (gated) {
    const access = createSessionAccess(accessEnvironment);
    if (
      !access ||
      (realSandbox &&
        (!env.OPENLABS_EXPECTED_SANDBOX_CREATED_AT ||
          env.OPENLABS_ALLOW_NEW_SANDBOX === "true"))
    ) {
      const action =
        req.body &&
        typeof req.body === "object" &&
        !Array.isArray(req.body) &&
        ((req.body as { action?: unknown }).action === "open" ||
          (req.body as { action?: unknown }).action === "refresh")
          ? (req.body as { action: "open" | "refresh" }).action
          : undefined;
      logSessionDiagnostic("failure", {
        stage: "provider",
        action,
        requestId: requestContext.requestId,
        trigger: requestContext.trigger,
      });
      return res.status(503).json({ error: "session_unavailable" });
    }
    if (
      !access.permitsHost(req.headers?.host) ||
      (req.method === "POST" && !access.permitsOrigin(req.headers?.origin))
    ) {
      return res.status(403).json({ error: "access_denied" });
    }
    if (req.query?.launch !== undefined) {
      if (
        req.method !== "GET" ||
        typeof req.query.launch !== "string" ||
        !/^[a-f0-9]{64}$/.test(req.query.launch) ||
        Object.keys(req.query).length !== 1
      )
        return res.status(400).json({ error: "invalid_request" });
      const identity = access.sessionIdentity(req.headers?.cookie);
      if (!identity) return res.status(401).json({ error: "access_required" });
      if (
        req.headers?.["sec-fetch-site"] !== "same-origin" ||
        req.headers?.["sec-fetch-dest"] !== "iframe"
      )
        return res.status(403).json({ error: "access_denied" });
      try {
        const location = await redeemInternalProxyLaunch(
          env,
          identity,
          req.query.launch,
        );
        res.setHeader("Location", location);
        return res.status(303).send("");
      } catch {
        return res.status(503).json({ error: "session_unavailable" });
      }
    }
    if (req.query?.access === "status" && req.method === "GET") {
      return access.hasSession(req.headers?.cookie)
        ? res.status(200).json({ authorized: true })
        : res.status(401).json({ error: "access_required" });
    }
    if (accessPage && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "POST") {
        if (!isContentType(req, "application/x-www-form-urlencoded")) {
          return res.status(415).json({ error: "invalid_request" });
        }
        const cookie = access.authenticate(req.body);
        if (!cookie) {
          return res.status(401).json({ error: "access_required" });
        }
        res.setHeader("Set-Cookie", cookie);
      }
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      return res
        .status(200)
        .send(
          req.method === "GET" ? editorAccessPage : editorAccessGrantedPage,
        );
    }
    if (req.method === "POST") {
      editorSession = access.sessionIdentity(req.headers?.cookie) ?? undefined;
      if (!editorSession) {
        return res.status(401).json({ error: "access_required" });
      }
      if (!isContentType(req, "application/json")) {
        return res.status(415).json({ error: "invalid_request" });
      }
    }
  }
  if (
    req.method === "POST" &&
    req.body &&
    typeof req.body === "object" &&
    !Array.isArray(req.body) &&
    ((req.body as { action?: unknown }).action === "open" ||
      (req.body as { action?: unknown }).action === "refresh")
  ) {
    logSessionDiagnostic("request", {
      requestId: requestContext.requestId,
      trigger: requestContext.trigger,
      action: (req.body as { action: "open" | "refresh" }).action,
    });
  }
  if (req.query?.access !== undefined) {
    return res.status(404).json({ error: "invalid_request" });
  }

  const result = await handleVscodeSessionRequest(
    req.method,
    req.body,
    getVscodeSessionProvider(
      env,
      undefined,
      (timing) => {
        console.warn(
          "VSCODE_SESSION_TIMING " +
            JSON.stringify({
              requestId: requestContext.requestId,
              trigger: requestContext.trigger,
              ...timing,
            }),
        );
      },
      editorSession,
    ),
    (event) => logSessionDiagnostic("failure", event),
    requestContext,
  );

  const resultBody = result.body;
  logSessionDiagnostic("response", {
    requestId: requestContext.requestId,
    action:
      req.body &&
      typeof req.body === "object" &&
      !Array.isArray(req.body) &&
      ((req.body as { action?: unknown }).action === "open" ||
        (req.body as { action?: unknown }).action === "refresh")
        ? (req.body as { action: "open" | "refresh" }).action
        : undefined,
    trigger: requestContext.trigger,
    httpStatus: result.statusCode,
    reason: "error" in resultBody ? resultBody.error : undefined,
    provider: "provider" in resultBody ? resultBody.provider : undefined,
  });

  if (result.statusCode === 405) {
    res.setHeader("Allow", "POST");
  }

  return res.status(result.statusCode).json(result.body);
}

const isContentType = (req: ApiRequest, expected: string) => {
  const type = req.headers?.["content-type"];
  return (
    typeof type === "string" &&
    type.split(";")[0].trim().toLowerCase() === expected
  );
};
