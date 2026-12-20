#!/usr/bin/env node
// Single-sandbox HTTPS reverse gateway. The active OpenLabs lease is memory-only.
import { createServer } from "node:https";
import { request as httpsRequest } from "node:https";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`missing_${name.toLowerCase()}`);
  return value;
};
const HOST = process.env.GATEWAY_BIND_HOST ?? "127.0.0.1";
const PORT = Number(process.env.GATEWAY_PORT ?? "8443");
const PUBLIC_HOST = required("GATEWAY_PUBLIC_HOST").toLowerCase();
const boardUrl = new URL(required("GATEWAY_BOARD_ORIGIN"));
const BOARD_ORIGIN = boardUrl.origin;
const CONTROL_TOKEN = required("VSCODE_GATEWAY_CONTROL_TOKEN");
const DIAGNOSTIC_FILE = process.env.GATEWAY_DIAGNOSTIC_FILE;
const ACCESS_PASSWORD = required("VSCODE_GATEWAY_ACCESS_PASSWORD");
const EXPECTED_CREATED_AT = required("OPENLABS_EXPECTED_SANDBOX_CREATED_AT");
const PREVIEW_HOSTS = new Set(
  required("OPENLABS_PREVIEW_HOSTS")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);
if (
  CONTROL_TOKEN.length < 32 ||
  ACCESS_PASSWORD.length < 16 ||
  CONTROL_TOKEN === ACCESS_PASSWORD
) {
  throw new Error("weak_or_reused_gateway_secret");
}
if (
  boardUrl.protocol !== "https:" ||
  boardUrl.username ||
  boardUrl.password ||
  boardUrl.pathname !== "/" ||
  boardUrl.search ||
  boardUrl.hash
) {
  throw new Error("board_origin_must_be_https");
}
if (!PREVIEW_HOSTS.size) throw new Error("missing_openlabs_preview_hosts");
const SESSION_TTL_MS = 30 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_BODY = 16 * 1024;
const MAX_LEASE_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 1000;
const MAX_FAILED_PEERS = 5000;
const APP_COOKIE = "__Host-gateway-session";
const ORIGIN_COOKIE = "__Host-gateway-origin";
const sessions = new Map();
const challenges = new Map();
const originChallenges = new Map();
const failures = new Map();
let activeLease;

const safeHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};
const send = (res, status, body = "", headers = {}) => {
  res.writeHead(status, {
    ...safeHeaders,
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
};
const leaseRequestId = (req) => {
  const supplied = req.headers["x-gateway-request-id"];
  return typeof supplied === "string" && /^[a-f0-9]{32}$/.test(supplied)
    ? supplied
    : randomUUID().replaceAll("-", "");
};
const leaseFailureReasons = new Set([
  "lease_body_too_large",
  "lease_body_unreadable",
  "lease_json_invalid",
  "lease_body_invalid",
  "preview_url_invalid",
  "preview_url_unsafe",
  "preview_host_unsafe",
  "preview_host_not_allowed",
  "preview_expiry_invalid",
  "preview_expiry_elapsed",
  "preview_expiry_too_far",
  "sandbox_identity_mismatch",
  "preview_port_mismatch",
  "lease_action_invalid",
]);
const logLeaseDiagnostic = (
  requestId,
  event,
  status,
  reason,
  action = "unknown",
) => {
  const line =
    JSON.stringify({
      service: "gateway",
      event,
      requestId,
      action: ["open", "refresh"].includes(action) ? action : "unknown",
      status,
      reason,
    }) + "\n";
  if (DIAGNOSTIC_FILE) {
    try {
      if (statSync(DIAGNOSTIC_FILE).size < 64 * 1024) {
        appendFileSync(DIAGNOSTIC_FILE, line, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    } catch {
      // A diagnostic failure must not affect lease authorization or response.
    }
  }
  console.warn(`OPENLABS_GATEWAY_DIAGNOSTIC ${line.trimEnd()}`);
};
const editorProbeId = (req) => {
  const supplied = req.headers["x-vscode-session-request-id"];
  return typeof supplied === "string" && /^[a-f0-9]{32}$/.test(supplied)
    ? supplied
    : undefined;
};
const logEditorProbe = (requestId, httpStatus, reason) => {
  if (!requestId) return;
  const line =
    JSON.stringify({
      service: "gateway",
      event: "editor_probe_response",
      requestId,
      httpStatus,
      reason,
    }) + "\n";
  if (DIAGNOSTIC_FILE) {
    try {
      if (statSync(DIAGNOSTIC_FILE).size < 64 * 1024) {
        appendFileSync(DIAGNOSTIC_FILE, line, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    } catch {
      // Diagnostics never affect proxy access.
    }
  }
  console.warn(`OPENLABS_GATEWAY_DIAGNOSTIC ${line.trimEnd()}`);
};
const secureEqual = (left, right) => {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
};
const cookie = (req, name) =>
  (req.headers.cookie ?? "")
    .split(/;\s*/)
    .find((v) => v.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const issueOriginCookie = () => {
  const now = Date.now();
  for (const [token, expiry] of originChallenges) {
    if (expiry <= now) originChallenges.delete(token);
  }
  const token = randomBytes(32).toString("base64url");
  originChallenges.set(token, now + SESSION_TTL_MS);
  return `${ORIGIN_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${
    SESSION_TTL_MS / 1000
  }`;
};
const hasOriginChallenge = (req) => {
  const token = cookie(req, ORIGIN_COOKIE);
  return Boolean(token && (originChallenges.get(token) ?? 0) > Date.now());
};
const authorized = (req) => {
  const id = cookie(req, APP_COOKIE);
  const expiry = id && sessions.get(id);
  if (!expiry || expiry <= Date.now()) {
    if (id) sessions.delete(id);
    return false;
  }
  return true;
};
const validHost = (req) => req.headers.host?.toLowerCase() === PUBLIC_HOST;
const validOrigin = (req) => {
  if (req.headers.origin === `https://${PUBLIC_HOST}`) return true;
  const fetchMode = req.headers["sec-fetch-mode"];
  const fetchSite = req.headers["sec-fetch-site"];
  const iframeForm =
    req.headers.origin === "null" &&
    fetchSite === "same-origin" &&
    fetchMode === "navigate" &&
    req.headers["sec-fetch-dest"] === "iframe" &&
    hasOriginChallenge(req);
  const iframeSocket =
    req.headers.origin === "null" &&
    fetchSite === "same-origin" &&
    fetchMode === "websocket" &&
    hasOriginChallenge(req);
  return iframeForm || iframeSocket;
};
const validPath = (url) => {
  if (
    typeof url !== "string" ||
    !url.startsWith("/") ||
    url.startsWith("//") ||
    url.includes("\\")
  )
    return false;
  try {
    return !decodeURIComponent(url.split(/[?#]/, 1)[0])
      .split("/")
      .some((part) => part === "." || part === "..");
  } catch {
    return false;
  }
};
const cleanPreviewUrl = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("preview_url_invalid");
  }
  const privateHost =
    /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|\[)/i.test(
      url.hostname,
    );
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("preview_url_unsafe");
  }
  if (privateHost || url.hostname.endsWith(".")) {
    throw new Error("preview_host_unsafe");
  }
  if (!PREVIEW_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error("preview_host_not_allowed");
  }
  return url;
};
const expires = (value) => {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("preview_expiry_invalid");
  if (time <= Date.now()) throw new Error("preview_expiry_elapsed");
  if (time > Date.now() + MAX_LEASE_MS) {
    throw new Error("preview_expiry_too_far");
  }
  return time;
};
const loginPage = (status = 401) => {
  const now = Date.now();
  for (const [key, ttl] of challenges) if (ttl <= now) challenges.delete(key);
  while (challenges.size > 500)
    challenges.delete(challenges.keys().next().value);
  const challenge = randomBytes(32).toString("base64url");
  challenges.set(challenge, now + CHALLENGE_TTL_MS);
  const html = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Editor access</title><main><h1>Editor access</h1><form method="post" action="/_gateway/login"><input type="hidden" name="challenge" value="${challenge}"><label>Gateway access password <input type="password" name="password" autocomplete="current-password" required></label><button>Continue</button></form></main>`;
  return { status, html };
};
const loginHeaders = {
  ...safeHeaders,
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors ${BOARD_ORIGIN}`,
};
const readBody = async (req) => {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};
const leaseTarget = (path) => {
  if (!activeLease || activeLease.expiresAt <= Date.now())
    throw new Error("lease_unavailable");
  const base = activeLease.url;
  const prefix = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;
  const suffix = path.replace(/^\//, "");
  const target = new URL(suffix, `${base.origin}${prefix}`);
  if (!target.pathname.startsWith(prefix))
    throw new Error("path_outside_preview_lease");
  for (const [key, value] of base.searchParams)
    target.searchParams.set(key, value);
  return target;
};
const rewriteLocation = (value) => {
  if (!value) return value;
  const target = new URL(value, activeLease.url);
  if (target.origin !== activeLease.url.origin) return "/";
  for (const key of activeLease.url.searchParams.keys())
    target.searchParams.delete(key);
  const prefix = activeLease.url.pathname;
  return (
    (target.pathname.startsWith(prefix)
      ? `/${target.pathname.slice(prefix.length)}`
      : "/") +
    target.search +
    target.hash
  );
};
const upstreamRequestHeaders = (req, target) => {
  const headers = {
    ...req.headers,
    host: target.host,
    "x-forwarded-host": PUBLIC_HOST,
    "x-forwarded-proto": "https",
  };
  delete headers["x-vscode-session-request-id"];
  const filtered = (headers.cookie ?? "")
    .split(/;\s*/)
    .filter(
      (item) =>
        item &&
        !item.startsWith(`${APP_COOKIE}=`) &&
        !item.startsWith(`${ORIGIN_COOKIE}=`),
    );
  if (filtered.length) headers.cookie = filtered.join("; ");
  else delete headers.cookie;
  delete headers["x-preview-capability"];
  if (req.headers.origin === "null") headers.origin = `https://${PUBLIC_HOST}`;
  return headers;
};
const proxyHeaders = (headers, req) => {
  const result = { ...safeHeaders, ...headers };
  delete result["x-frame-options"];
  if (result.location) result.location = rewriteLocation(result.location);
  const csp = result["content-security-policy"];
  if (csp) {
    const directives = csp
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part && !/^frame-ancestors\b/i.test(part));
    directives.push(`frame-ancestors ${BOARD_ORIGIN}`);
    result["content-security-policy"] = directives.join("; ");
  }
  if (result["set-cookie"]) {
    result["set-cookie"] = result["set-cookie"].map((value) => {
      const parts = value
        .split(";")
        .map((part) => part.trim())
        .filter((part) => !/^domain=/i.test(part));
      const pathIndex = parts.findIndex((part) => /^path=/i.test(part));
      if (pathIndex === -1) parts.push("Path=/");
      else parts[pathIndex] = "Path=/";
      if (!parts.some((part) => /^secure$/i.test(part))) parts.push("Secure");
      return parts.join("; ");
    });
  }
  if (!cookie(req, ORIGIN_COOKIE)) {
    result["set-cookie"] = [
      ...(result["set-cookie"] ?? []),
      issueOriginCookie(),
    ];
  }
  return result;
};
const pipeHttp = (req, res) => {
  const requestId = editorProbeId(req);
  let target;
  try {
    target = leaseTarget(req.url);
  } catch {
    logEditorProbe(requestId, 503, "lease_unavailable");
    return send(res, 503, "Editor lease unavailable");
  }
  const outbound = httpsRequest(
    target,
    {
      method: req.method,
      headers: upstreamRequestHeaders(req, target),
      timeout: 20_000,
    },
    (upstream) => {
      const headers = proxyHeaders(upstream.headers, req);
      logEditorProbe(
        requestId,
        upstream.statusCode ?? 502,
        "upstream_response",
      );
      res.writeHead(upstream.statusCode ?? 502, headers);
      upstream.pipe(res);
    },
  );
  outbound.on("timeout", () => outbound.destroy());
  outbound.on("error", () => {
    logEditorProbe(requestId, 502, "upstream_transport_error");
    if (!res.headersSent) send(res, 502, "Editor upstream unavailable");
    else res.destroy();
  });
  req.pipe(outbound);
};

const server = createServer(
  {
    key: readFileSync(required("TLS_KEY_FILE")),
    cert: readFileSync(required("TLS_CERT_FILE")),
  },
  async (req, res) => {
    if (!validHost(req)) return send(res, 421, "Misdirected request");
    const pathname = new URL(req.url ?? "/", `https://${PUBLIC_HOST}`).pathname;
    if (pathname === "/healthz" && req.method === "GET")
      return send(res, 200, "ok");
    if (pathname === "/_control/revoke" && req.method === "POST") {
      if (
        req.headers.origin ||
        !secureEqual(
          req.headers.authorization?.replace(/^Bearer\s+/i, ""),
          CONTROL_TOKEN,
        )
      )
        return send(res, 403, "Control access denied");
      activeLease = undefined;
      return send(res, 204);
    }
    if (pathname === "/_control/lease" && req.method === "POST") {
      const requestId = leaseRequestId(req);
      let action = "unknown";
      if (req.headers.origin) {
        logLeaseDiagnostic(
          requestId,
          "lease_rejected",
          403,
          "origin_forbidden",
        );
        return send(res, 403, "Control access denied");
      }
      if (
        !secureEqual(
          req.headers.authorization?.replace(/^Bearer\s+/i, ""),
          CONTROL_TOKEN,
        )
      ) {
        logLeaseDiagnostic(
          requestId,
          "lease_rejected",
          403,
          "control_token_invalid",
        );
        return send(res, 403, "Control access denied");
      }
      try {
        let text;
        try {
          text = (await readBody(req)).toString("utf8");
        } catch (error) {
          throw new Error(
            error?.message === "body_too_large"
              ? "lease_body_too_large"
              : "lease_body_unreadable",
          );
        }
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          throw new Error("lease_json_invalid");
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new Error("lease_body_invalid");
        }
        action = body.action;
        const url = cleanPreviewUrl(body.previewUrl);
        const leaseExpiry = expires(body.expiresAt);
        if (body.sandboxCreatedAt !== EXPECTED_CREATED_AT) {
          throw new Error("sandbox_identity_mismatch");
        }
        if (body.port !== 8080) throw new Error("preview_port_mismatch");
        if (!["open", "refresh"].includes(body.action)) {
          throw new Error("lease_action_invalid");
        }
        activeLease = { url, expiresAt: leaseExpiry, receivedAt: Date.now() };
        logLeaseDiagnostic(
          requestId,
          "lease_registered",
          204,
          "accepted",
          action,
        );
        return send(res, 204);
      } catch (error) {
        const reason = leaseFailureReasons.has(error?.message)
          ? error.message
          : "lease_validation_failed";
        logLeaseDiagnostic(requestId, "lease_rejected", 400, reason, action);
        return send(res, 400, "Invalid lease");
      }
    }
    if (pathname === "/_gateway/login") {
      if (
        req.method !== "POST" ||
        !validOrigin(req) ||
        !req.headers["content-type"]?.startsWith(
          "application/x-www-form-urlencoded",
        )
      )
        return send(res, 403, "Login denied");
      let form;
      try {
        form = new URLSearchParams((await readBody(req)).toString("utf8"));
      } catch {
        return send(res, 413, "Request too large");
      }
      const challenge = form.get("challenge") ?? "";
      const deadline = challenges.get(challenge);
      challenges.delete(challenge);
      const peer = req.socket.remoteAddress ?? "unknown";
      const limit = failures.get(peer) ?? { count: 0, until: 0 };
      if (limit.until > Date.now() && limit.count >= 8)
        return send(res, 429, "Too many attempts");
      if (
        !deadline ||
        deadline < Date.now() ||
        form.size !== 2 ||
        !secureEqual(form.get("password"), ACCESS_PASSWORD)
      ) {
        if (limit.until <= Date.now()) {
          limit.count = 0;
          limit.until = Date.now() + 5 * 60_000;
        }
        limit.count += 1;
        failures.set(peer, limit);
        while (failures.size > MAX_FAILED_PEERS)
          failures.delete(failures.keys().next().value);
        const page = loginPage(401);
        return send(res, page.status, page.html, {
          ...loginHeaders,
          "Set-Cookie": issueOriginCookie(),
        });
      }
      failures.delete(peer);
      for (const [session, expiry] of sessions) {
        if (expiry <= Date.now()) sessions.delete(session);
      }
      if (sessions.size >= MAX_SESSIONS)
        return send(res, 503, "Gateway session capacity reached");
      const sid = randomBytes(32).toString("base64url");
      sessions.set(sid, Date.now() + SESSION_TTL_MS);
      return send(res, 303, "", {
        Location: "/",
        "Set-Cookie": [
          `${APP_COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${
            SESSION_TTL_MS / 1000
          }`,
          issueOriginCookie(),
        ],
      });
    }
    if (!authorized(req)) {
      if (pathname.startsWith("/_gateway/"))
        return send(res, 401, "Unauthorized");
      const page = loginPage();
      return send(res, page.status, page.html, {
        ...loginHeaders,
        "Set-Cookie": issueOriginCookie(),
      });
    }
    if (!validPath(req.url)) return send(res, 400, "Invalid path");
    if (!new Set(["GET", "HEAD"]).has(req.method) && !validOrigin(req))
      return send(res, 403, "Origin denied");
    pipeHttp(req, res);
  },
);

server.on("upgrade", (req, socket, head) => {
  if (!validHost(req) || !validOrigin(req))
    return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  if (!authorized(req))
    return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
  if (!validPath(req.url))
    return socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  let target;
  try {
    target = leaseTarget(req.url);
  } catch {
    return socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
    );
  }
  const outbound = httpsRequest(target, {
    headers: {
      ...upstreamRequestHeaders(req, target),
      Connection: "Upgrade",
      Upgrade: "websocket",
    },
  });
  outbound.on("upgrade", (response, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
    for (let i = 0; i < response.rawHeaders.length; i += 2)
      lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) upstreamSocket.write(head);
    if (upstreamHead.length) socket.write(upstreamHead);
    socket.pipe(upstreamSocket).pipe(socket);
    socket.on("error", () => upstreamSocket.destroy());
    upstreamSocket.on("error", () => socket.destroy());
  });
  outbound.on("response", (response) => {
    socket.end(
      `HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\n\r\n`,
    );
    response.resume();
  });
  outbound.on("error", () =>
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"),
  );
  outbound.end();
});
server.listen(PORT, HOST, () =>
  console.log(
    `same-site gateway listening at https://${PUBLIC_HOST}; lease state is memory-only`,
  ),
);
const shutdown = () => {
  activeLease = undefined;
  sessions.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
