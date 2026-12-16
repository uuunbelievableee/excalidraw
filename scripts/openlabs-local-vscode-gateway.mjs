#!/usr/bin/env node
import http from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";

const GATEWAY_HOST = "127.0.0.1";
const GATEWAY_PORT = 3001;
const CODE_SERVER_HOST = "127.0.0.1";
const CODE_SERVER_PORT = 8080;
const APP_PORT = 3000;
const COOKIE_NAME = "excalidraw_local_vscode_gate";
const SESSION_TTL_MS = 30 * 60 * 1000;
const LOGIN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_LOGIN_CHALLENGES = 1000;
const PASSWORD = process.env.LOCAL_VSCODE_GATEWAY_PASSWORD ?? "";

if (PASSWORD.length < 16) {
  console.error(
    "Set LOCAL_VSCODE_GATEWAY_PASSWORD in the shell to a temporary password of at least 16 characters.",
  );
  process.exit(1);
}

// Preview capability remains in this process; never sent to the whiteboard.
let preview;
let previewMetadata;
try {
  const raw = execFileSync("python3", ["-B", "-c", `
import sys, json
sys.path.insert(0, sys.argv[1])
from openlabs_runtime import OpenLabs, EXPECTED, MARKER
client = OpenLabs()
sb = client.get()
if not sb or sb.created_at != EXPECTED or sb.state != "started":
    raise SystemExit(1)
p = sb.get_preview_link(8080)
print(json.dumps({"url": p.url, "expiresAt": p.expires_at,"stateDirectory":str(MARKER.parent),"sandboxState":sb.state,"createdAt":sb.created_at}))
`, fileURLToPath(new URL(".", import.meta.url))], {
    encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"],
  });
  const data = JSON.parse(raw);
  preview = new URL(data.url);
  previewMetadata = {expiresAt:data.expiresAt,stateDirectory:data.stateDirectory,sandboxState:data.sandboxState,createdAt:data.createdAt};
  setTimeout(() => { console.error("Preview expired; restart through the manager."); process.exit(1); }, Math.min(3600000, Math.max(1, Date.parse(data.expiresAt) - Date.now()))).unref();
  if (preview.protocol !== "https:" || preview.username || preview.password ||
      (preview.port && preview.port !== "443") ||
      /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[|172\.(1[6-9]|2[0-9]|3[01])\.)/i.test(preview.hostname) ||
      Date.parse(data.expiresAt) <= Date.now() || !Number.isFinite(Date.parse(data.expiresAt))) throw 0;
} catch {
  console.error("Existing sandbox preview unavailable; no credential or URL logged.");
  process.exit(1);
}
const audit = (event, fields = {}) => {
  try { appendFileSync(`${previewMetadata.stateDirectory}/gateway.jsonl`, JSON.stringify({time:new Date().toISOString(),event,...fields})+"\n",{mode:0o600}); }
  catch { console.error("Gateway diagnostic log write failed."); }
};
audit("preview_verified",{expiresAt:previewMetadata.expiresAt,sandboxState:previewMetadata.sandboxState,createdAt:previewMetadata.createdAt});
audit("process_start",{pid:process.pid,entryPath:fileURLToPath(import.meta.url),sourceSHA256:createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex")});
const experimentPhase = () => {
  try {
    const phase = JSON.parse(readFileSync(`${previewMetadata.stateDirectory}/experiment-phase.json`, "utf8")).phase;
    return ["standalone","embedded","verification"].includes(phase) ? phase : "unspecified";
  } catch { return "unspecified"; }
};
let connectionSequence = 0;
const upstreamOptions = (req) => {
  const url = new URL(req.url, preview.origin);
  if (preview.pathname !== "/") url.pathname = preview.pathname.replace(/\/$/, "") + url.pathname;
  for (const [key, value] of preview.searchParams) url.searchParams.set(key, value);
  const headers = buildUpstreamHeaders(req);
  headers.host = preview.host;
  return { hostname: preview.hostname, port: 443, method: req.method,
    path: url.pathname + url.search, headers, timeout: 20000 };
};
const responseHeaders = (headers) => {
  const result = { ...headers };
  if (result.location) {
    const target = new URL(result.location, preview);
    if (target.origin === preview.origin) {
      for (const key of preview.searchParams.keys()) target.searchParams.delete(key);
      result.location = target.pathname + target.search + target.hash;
    } else {
      // Do not let redirects bypass the local authentication boundary.
      result.location = "/";
    }
  }
  // The authenticated loopback gateway is the intentional iframe boundary.
  delete result["x-frame-options"];
  if (result["content-security-policy"]) {
    result["content-security-policy"] = result["content-security-policy"]
      .replace(/frame-ancestors[^;]*(;|$)/gi, "") +
      "; frame-ancestors http://127.0.0.1:3000 http://localhost:3000";
  }
  if (result["set-cookie"]) result["set-cookie"] = result["set-cookie"].map(value =>
    value.replace(/;\s*Secure/gi, "").replace(/;\s*Domain=[^;]*/gi, "")
      .replace(/SameSite=None/gi, "SameSite=Strict"));
  return result;
};

const appOrigins = [
  `http://127.0.0.1:${APP_PORT}`,
  `http://localhost:${APP_PORT}`,
];
const sessions = new Map();
const loginChallenges = new Map();

const loginHtml = (challenge) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="no-referrer">
    <title>Local VS Code access</title>
    <style>
      body { font: 14px system-ui, sans-serif; margin: 0; padding: 24px; color: #222; }
      main { max-width: 360px; margin: 10vh auto; }
      input, button { box-sizing: border-box; width: 100%; padding: 10px; margin-top: 12px; }
      p { line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>Local VS Code gateway</h1>
      <p>Enter the temporary gateway password from the local terminal. code-server will ask for its own password next.</p>
      <form method="post" action="/_local-gateway-login">
        <input type="hidden" name="challenge" value="${challenge}">
        <label for="passphrase">Gateway password</label>
        <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus>
        <button type="submit">Continue</button>
      </form>
    </main>
  </body>
</html>`;

const secureHeaders = (res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors ${appOrigins.join(
      " ",
    )}`,
  );
};

const cookieValue = (header) =>
  header
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))
    ?.slice(COOKIE_NAME.length + 1);

const isAuthorized = (req) => {
  const sessionId = cookieValue(req.headers.cookie);
  const expiresAt = sessionId ? sessions.get(sessionId) : undefined;
  if (!sessionId || !expiresAt) {
    return false;
  }
  if (expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return false;
  }
  return true;
};

const isExpectedGatewayOrigin = (req) => {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (!host || !origin) {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      parsed.host === host &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      (host === `${GATEWAY_HOST}:${GATEWAY_PORT}` ||
        host === `localhost:${GATEWAY_PORT}`)
    );
  } catch {
    return false;
  }
};

const stripGatewayCookie = (header) =>
  header
    ?.split(";")
    .map((part) => part.trim())
    .filter((part) => !part.startsWith(`${COOKIE_NAME}=`))
    .join("; ");

const buildUpstreamHeaders = (req) => {
  const headers = { ...req.headers };
  const cookies = stripGatewayCookie(headers.cookie);
  if (cookies) {
    headers.cookie = cookies;
  } else {
    delete headers.cookie;
  }
  // Keep the browser-visible authority so code-server's origin checks and
  // redirects use the gateway origin, while the TCP connection stays fixed.
  headers.host = req.headers.host ?? `${GATEWAY_HOST}:${GATEWAY_PORT}`;
  headers["x-forwarded-host"] = headers.host;
  headers["x-forwarded-proto"] = "http";
  headers["x-forwarded-for"] = "127.0.0.1";
  return headers;
};

const safePath = (req) =>
  typeof req.url === "string" &&
  req.url.startsWith("/") &&
  !req.url.startsWith("//") &&
  !req.url.includes("\\");

const sendLoginPage = (res, statusCode = 401) => {
  const now = Date.now();
  for (const [challenge, expiresAt] of loginChallenges) {
    if (expiresAt <= now) {
      loginChallenges.delete(challenge);
    }
  }
  while (loginChallenges.size >= MAX_LOGIN_CHALLENGES) {
    const oldestChallenge = loginChallenges.keys().next().value;
    if (oldestChallenge === undefined) {
      break;
    }
    loginChallenges.delete(oldestChallenge);
  }
  const challenge = randomBytes(32).toString("base64url");
  loginChallenges.set(challenge, now + LOGIN_CHALLENGE_TTL_MS);
  res.statusCode = statusCode;
  secureHeaders(res);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(loginHtml(challenge));
};

const handleLogin = (req, res) => {
  if (req.method !== "POST") {
    res.statusCode = 403;
    secureHeaders(res);
    res.end();
    return;
  }
  const contentType = req.headers["content-type"] ?? "";
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (
    !contentType.startsWith("application/x-www-form-urlencoded") ||
    declaredLength > 1024
  ) {
    res.statusCode = 400;
    secureHeaders(res);
    res.end();
    return;
  }

  const chunks = [];
  let size = 0;
  let rejected = false;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > 1024) {
      rejected = true;
      res.statusCode = 413;
      secureHeaders(res);
      res.end();
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (rejected || res.writableEnded) {
      return;
    }
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const challenge = form.get("challenge") ?? "";
    const challengeExpiresAt = loginChallenges.get(challenge);
    loginChallenges.delete(challenge);
    const isValidChallenge =
      challengeExpiresAt !== undefined && challengeExpiresAt > Date.now();
    const hasAllowedOrigin = isExpectedGatewayOrigin(req);
    const hasOpaqueOriginChallenge =
      req.headers.origin === "null" && isValidChallenge;
    if (!hasAllowedOrigin && !hasOpaqueOriginChallenge) {
      res.statusCode = 403;
      secureHeaders(res);
      res.end();
      return;
    }

    const candidate = Buffer.from(form.get("passphrase") ?? "");
    const expected = Buffer.from(PASSWORD);
    if (
      [...form.keys()].length !== 2 ||
      !isValidChallenge ||
      candidate.length !== expected.length ||
      !timingSafeEqual(candidate, expected)
    ) {
      sendLoginPage(res, 401);
      return;
    }

    const sessionId = randomBytes(32).toString("base64url");
    sessions.set(sessionId, Date.now() + SESSION_TTL_MS);
    res.statusCode = 303;
    secureHeaders(res);
    res.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${
        SESSION_TTL_MS / 1000
      }`,
    );
    res.setHeader("Location", "/");
    res.end();
  });
  req.on("error", () => {
    if (!res.writableEnded) {
      res.statusCode = 400;
      secureHeaders(res);
      res.end();
    }
  });
};

const proxyHttp = (req, res) => {
  if (!safePath(req)) {
    res.statusCode = 400;
    res.end();
    return;
  }
  const upstream = https.request(
    upstreamOptions(req),
    (upstreamResponse) => {
      res.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        responseHeaders(upstreamResponse.headers),
      );
      upstreamResponse.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("Cache-Control", "no-store");
    }
    res.end("Local code-server is unavailable");
  });
  upstream.on("timeout", () => upstream.destroy());
  req.pipe(upstream);
};

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (pathname === "/_local-gateway-login") {
    handleLogin(req, res);
    return;
  }
  if (!isAuthorized(req)) {
    sendLoginPage(res);
    return;
  }
  proxyHttp(req, res);
});

server.on("upgrade", (req, socket, clientHead) => {
  const id = ++connectionSequence;
  const begin = Date.now();
  const phase = experimentPhase();
  const origin = req.headers.origin === "http://127.0.0.1:3001" ? "gateway" : req.headers.origin === "http://127.0.0.1:3000" ? "whiteboard" : "other";
  audit("ws_handshake_started",{id,phase,origin});
  if (!isExpectedGatewayOrigin(req)) {
    audit("ws_handshake_denied",{id,phase,status:403,reason:"origin"});
    socket.end(
      "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }
  if (!isAuthorized(req)) {
    audit("ws_handshake_denied",{id,phase,status:401,reason:"authentication"});
    socket.end(
      "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }
  if (!safePath(req)) {
    audit("ws_handshake_denied",{id,phase,status:400,reason:"path"});
    socket.end(
      "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }

  const upstream = https.request(upstreamOptions(req));
  socket.on("close", (hadError) => audit("ws_client_closed",{id,phase,hadError,upgraded,durationMs:Date.now()-begin,bytesRead:socket.bytesRead,bytesWritten:socket.bytesWritten}));
  upstream.on("timeout", () => upstream.destroy());
  let upgraded = false;
  upstream.on("upgrade", (response, upstreamSocket, upstreamHead) => {
    upgraded = true;
    audit("ws_handshake_accepted",{id,phase,status:response.statusCode});
    upstreamSocket.on("close",(hadError)=>audit("ws_upstream_closed",{id,phase,hadError,durationMs:Date.now()-begin,bytesRead:upstreamSocket.bytesRead,bytesWritten:upstreamSocket.bytesWritten}));
    let responseHead = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`;
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
      responseHead += `${response.rawHeaders[i]}: ${
        response.rawHeaders[i + 1]
      }\r\n`;
    }
    socket.write(`${responseHead}\r\n`);
    if (upstreamHead.length) {
      socket.write(upstreamHead);
    }
    if (clientHead.length) {
      upstreamSocket.write(clientHead);
    }
    socket.pipe(upstreamSocket).pipe(socket);
    socket.on("error", (error) => { audit("ws_client_socket_error",{id,phase,code:/^[A-Z0-9_]{1,50}$/.test(error.code??"")?error.code:"OTHER"}); upstreamSocket.destroy(); });
    upstreamSocket.on("error", (error) => { audit("ws_upstream_socket_error",{id,phase,code:/^[A-Z0-9_]{1,50}$/.test(error.code??"")?error.code:"OTHER"}); socket.destroy(); });
  });
  upstream.on("response", (response) => {
    audit("ws_handshake_rejected",{id,phase,status:response.statusCode});
    if (upgraded) {
      return;
    }
    let responseHead = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`;
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
      responseHead += `${response.rawHeaders[i]}: ${
        response.rawHeaders[i + 1]
      }\r\n`;
    }
    socket.write(`${responseHead}\r\n`);
    response.pipe(socket);
  });
  upstream.on("error", (error) => {
    audit("ws_upstream_error",{id,phase,upgraded,code:/^[A-Z0-9_]{1,50}$/.test(error.code??"")?error.code:"OTHER"});
    if (!socket.destroyed) {
      socket.end(
        "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
    }
  });
  upstream.end();
});

server.listen(GATEWAY_PORT, GATEWAY_HOST, () => {
  console.log(
    `Local VS Code gateway listening on http://${GATEWAY_HOST}:${GATEWAY_PORT}/; upstream is the verified existing OpenLabs workspace.`,
  );
  console.log("Gateway password is not printed or written to disk.");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
