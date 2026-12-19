import {
  createSessionAccess,
  editorAccessGrantedPage,
  editorAccessPage,
} from "./session-access.js";
import { handleVscodeSessionRequest } from "./session-service.js";
import type {
  SessionFailureStage,
  VscodeSessionAction,
} from "./session-service.js";
import { getVscodeSessionProvider } from "./provider.js";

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

const logSessionFailure = (
  stage: SessionFailureStage,
  action: VscodeSessionAction | "unknown",
) => {
  // Fixed allowlisted fields only: never log the request, exception, URL, or
  // any credential/lease data.
  console.warn("VSCODE_SESSION_FAILURE " + JSON.stringify({ stage, action }));
};

export default async function handler(req: ApiRequest, res: ApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");

  const env = process.env;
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
    env.VSCODE_SESSION_PROVIDER === "openlabs-gateway";
  const gated =
    env.VERCEL_ENV === "preview" ||
    realSandbox ||
    env.VSCODE_SESSION_ACCESS_KEY !== undefined ||
    accessEnvironment.VSCODE_SESSION_ORIGIN !== undefined;
  const accessPage = req.query?.access === "1";
  if (gated) {
    const access = createSessionAccess(accessEnvironment);
    if (
      !access ||
      (realSandbox &&
        (!env.OPENLABS_EXPECTED_SANDBOX_CREATED_AT ||
          env.OPENLABS_ALLOW_NEW_SANDBOX === "true"))
    ) {
      logSessionFailure(
        "provider",
        req.body &&
          typeof req.body === "object" &&
          (req.body as { action?: unknown }).action === "open"
          ? "open"
          : req.body &&
            typeof req.body === "object" &&
            (req.body as { action?: unknown }).action === "refresh"
          ? "refresh"
          : "unknown",
      );
      return res.status(503).json({ error: "session_unavailable" });
    }
    if (
      !access.permitsHost(req.headers?.host) ||
      (req.method === "POST" && !access.permitsOrigin(req.headers?.origin))
    ) {
      return res.status(403).json({ error: "access_denied" });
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
      if (!access.hasSession(req.headers?.cookie)) {
        return res.status(401).json({ error: "access_required" });
      }
      if (!isContentType(req, "application/json")) {
        return res.status(415).json({ error: "invalid_request" });
      }
    }
  }
  if (req.query?.access !== undefined) {
    return res.status(404).json({ error: "invalid_request" });
  }

  const result = await handleVscodeSessionRequest(
    req.method,
    req.body,
    getVscodeSessionProvider(env),
    ({ stage, action }) => logSessionFailure(stage, action),
  );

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
