// Pure classification: no raw host, header, URL, address or stable host hash leaves this function.
function hostMapping(req, expectedOrigin) {
  const expected = new URL(expectedOrigin);
  const norm = s => s.toLowerCase().replace(/\.$/, '');
  const parse = value => {
    if (typeof value !== 'string' || value.length > 1024 || /[\s,@\\/?#]/.test(value)) return null;
    try {
      const u = new URL('http://' + value);
      if (u.username || u.password || !u.hostname) return null;
      const portMatch=/:([0-9]+)$/.exec(value);
      return {host:u.host, hostname:u.hostname, port:portMatch?Number(portMatch[1]):null};
    } catch { return null; }
  };
  const classify = value => {
    const h = parse(value);
    return {present:typeof value==='string'&&value.length>0, valid:!!h,
      exactExpected:typeof value==='string'&&value===expected.host,
      hostnameMatchesExpected:!!h&&norm(h.hostname)===norm(expected.hostname),
      explicitPort:h?.port??null,
      explicitPortMatchesExpected:!!h&&h.port===(expected.port?Number(expected.port):null),
      matchesLoopbackLiteral:!!h&&['localhost','127.0.0.1','[::1]'].includes(norm(h.hostname)),
      portMatchesListener:!!h&&h.port===req.socket?.localPort};
  };
  const chain = value => {
    if(typeof value!=='string'||value.length>4096)return {present:!!value,valid:false};
    const values=value.split(',').map(s=>s.trim());
    if(values.length>8)return {present:true,valid:false};
    return {present:true,valid:true,count:values.length,first:classify(values[0]),last:classify(values[values.length-1])};
  };
  const forwarded=req.headers?.forwarded;
  let fwdHosts=[];
  if(typeof forwarded==='string'&&forwarded.length<=4096){
    for(const entry of forwarded.split(',').slice(0,8)){
      const m=/(?:^|;)\s*host=(?:"([^"\r\n]+)"|([^;\s]+))/i.exec(entry);
      if(m)fwdHosts.push(m[1]||m[2]);
    }
  }
  const proto=req.headers?.['x-forwarded-proto'];
  return {event:'host_mapping',incoming:classify(req.headers?.host),
    expected:{present:true,https:expected.protocol==='https:',effectivePort:Number(expected.port||443)},
    listenerPort:Number.isInteger(req.socket?.localPort)?req.socket.localPort:null,
    forwardedHost:chain(req.headers?.['x-forwarded-host']),
    originalHost:classify(req.headers?.['x-original-host']),
    forwarded:chain(fwdHosts.length?fwdHosts.join(','):undefined),
    forwardedProto:proto==='https'?'https':proto==='http'?'http':proto===undefined?'absent':'other',
    forwardedHeadersTrusted:false,
    originPresent:typeof req.headers?.origin==='string',originMatchesExpected:req.headers?.origin===expectedOrigin};
}

import http from "node:http";
import fs from "node:fs";
const cfg=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));fs.unlinkSync(process.argv[2]);
const expectedOrigin=cfg.origin; const expectedHost=new URL(expectedOrigin).host;
import { randomBytes, timingSafeEqual } from "node:crypto";

const GATEWAY_HOST = "0.0.0.0";
const GATEWAY_PORT = 8092;
const CODE_SERVER_HOST = "127.0.0.1";
const CODE_SERVER_PORT = 8080;
const APP_PORT = 43000;
const COOKIE_NAME = "excalidraw_local_vscode_gate";
const SESSION_TTL_MS = 30 * 60 * 1000;
const LOGIN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_LOGIN_CHALLENGES = 1000;
const PASSWORD = cfg.password;

if (PASSWORD.length < 16) {
  console.error(
    "Set LOCAL_VSCODE_GATEWAY_PASSWORD in the shell to a temporary password of at least 16 characters.",
  );
  process.exit(1);
}

const appOrigins = ["https://excalidraw-git-deliver-l1-course-native-zero-cost-unbelievable1.vercel.app", "http://127.0.0.1:43000"];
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

const isExpectedGatewayOrigin = req => req.headers.host === expectedHost && req.headers.origin === expectedOrigin;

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
  headers["x-forwarded-proto"] = "https";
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
      `${COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=${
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
  const upstream = http.request(
    {
      hostname: CODE_SERVER_HOST,
      port: CODE_SERVER_PORT,
      method: req.method,
      path: req.url,
      headers: buildUpstreamHeaders(req),
    },
    (upstreamResponse) => {
      res.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        { ...upstreamResponse.headers, ...(upstreamResponse.headers['set-cookie'] ? {'set-cookie':upstreamResponse.headers['set-cookie'].map(v=>{if(!/^code-server-session=/.test(v))return v;return v.replace(/;\s*SameSite=[^;]*/ig,'').replace(/;\s*Secure(?=;|$)/ig,'').replace(/;\s*Partitioned(?=;|$)/ig,'')+'; Secure; SameSite=None; Partitioned'})} : {}) },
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
  req.pipe(upstream);
};

const server = http.createServer((req, res) => {
const id=req.headers['x-l1-mapping-request-id'];console.log(JSON.stringify({...hostMapping(req,expectedOrigin),requestId:typeof id==='string'&&/^[a-f0-9]{32}$/.test(id)?id:null}));
  if(req.headers.host!==expectedHost){console.log(JSON.stringify({event:'rejected',reason:'host_mismatch'}));res.writeHead(403);res.end();return;}
  if(!['GET','HEAD'].includes(req.method)&&!isExpectedGatewayOrigin(req)){console.log(JSON.stringify({event:'rejected',reason:'origin_mismatch'}));res.writeHead(403);res.end();return;}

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
  if (!isExpectedGatewayOrigin(req)) {
    socket.end(
      "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }
  if (!isAuthorized(req)) {
    socket.end(
      "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }
  if (!safePath(req)) {
    socket.end(
      "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }

  const upstream = http.request({
    hostname: CODE_SERVER_HOST,
    port: CODE_SERVER_PORT,
    method: req.method,
    path: req.url,
    headers: buildUpstreamHeaders(req),
  });
  let upgraded = false;
  upstream.on("upgrade", (response, upstreamSocket, upstreamHead) => {
    upgraded = true; console.log(JSON.stringify({event:"ws_upgrade",httpStatus:response.statusCode}));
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
    socket.on("error", () => upstreamSocket.destroy());
    upstreamSocket.on("error", () => socket.destroy());
  });
  upstream.on("response", (response) => {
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
  upstream.on("error", () => {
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
    `Local VS Code gateway listening on http://${GATEWAY_HOST}:${GATEWAY_PORT}/; code-server upstream is fixed to 127.0.0.1:${CODE_SERVER_PORT}.`,
  );
  console.log("Gateway password is not printed or written to disk.");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}

setTimeout(()=>process.exit(0),120*1000).unref();
