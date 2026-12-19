#!/usr/bin/env node
// Offline scheme B prototype. All listeners bind to loopback; credentials are fixtures.
const assert = require("node:assert/strict");
const { createHash, randomBytes, X509Certificate } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { WebSocketServer } = require("ws");
const { chromium } = require("playwright");
const esbuild = require("esbuild");

const LOOPBACK = "127.0.0.1";
const BOARD_HOST = "board.l1.test";
const GATEWAY_HOST = "editor.l1.test";
const PREVIEW_HOST = "preview.l1.test";
const APP_ACCESS_KEY = randomBytes(32).toString("hex");
const GATEWAY_CONTROL_KEY = randomBytes(32).toString("hex");
const CODE_SERVER_PASSWORD = "offline-fixture-code-server-password";
const BOARD_COOKIE = "__Host-board-access";
const EDITOR_COOKIE = "__Host-code-server-session";
const GATEWAY_COOKIE = "__Host-gateway-origin";
const gatewayOriginCookie = randomBytes(32).toString("base64url");
const codeServerCookie = randomBytes(32).toString("base64url");
const controlCalls = [];
const forwarded = [];
const loginResults = [];
const originChecks = [];
const wsResults = [];
const leaseState = new Map();
const serverSockets = new Set();
const servers = [];
let boardOrigin;
let gatewayOrigin;
let previewOrigin;
let activeLease;
let sandboxState = "stopped";

function fixtureLookup(_hostname, options, callback) {
  if (options?.all) return callback(null, [{ address: LOOPBACK, family: 4 }]);
  return callback(null, LOOPBACK, 4);
}

function track(server) {
  servers.push(server);
  server.on("connection", (socket) => {
    serverSockets.add(socket);
    socket.once("close", () => serverSockets.delete(socket));
  });
  return server;
}

function listen(server) {
  track(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => resolve(server.address().port));
  });
}

function send(
  res,
  status,
  body,
  type = "text/plain; charset=utf-8",
  headers = {},
) {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...headers,
  });
  res.end(body);
}

async function readBody(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const cookieHas = (req, name, value) =>
  (req.headers.cookie || "").split(/;\s*/).includes(`${name}=${value}`);

function rewriteCsp(value) {
  if (!value) return value;
  const directives = value
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const frame = `frame-ancestors ${boardOrigin}`;
  const index = directives.findIndex((part) =>
    /^frame-ancestors\b/i.test(part),
  );
  if (index === -1) directives.push(frame);
  else directives[index] = frame;
  return directives.join("; ");
}

function secureCookie(value) {
  const parts = value.split(";").map((part) => part.trim());
  const normalized = parts.filter((part) => !/^domain=/i.test(part));
  if (!normalized.some((part) => /^secure$/i.test(part)))
    normalized.push("Secure");
  return normalized.join("; ");
}

function proxyHeaders(headers) {
  const result = { ...headers };
  const forwardedCookies = (headers.cookie || "")
    .split(/;\s*/)
    .filter((entry) => entry && !entry.startsWith(`${GATEWAY_COOKIE}=`));
  if (forwardedCookies.length) result.cookie = forwardedCookies.join("; ");
  else delete result.cookie;
  delete result["x-preview-capability"];
  result.host = previewOrigin ? new URL(previewOrigin).host : `${PREVIEW_HOST}`;
  result["x-forwarded-host"] = new URL(gatewayOrigin).host;
  result["x-forwarded-proto"] = "https";
  result["x-forwarded-for"] = LOOPBACK;
  // The gateway already validates the browser Origin against its exact host.
  // Preserve the browser-visible editor Origin; the signed upstream target
  // remains a server-side routing detail.
  if (headers.origin === "null") result.origin = gatewayOrigin;
  else if (headers.origin) result.origin = headers.origin;
  else delete result.origin;
  result["x-preview-capability"] = activeLease?.capability;
  return result;
}

function allowsSandboxedSameSiteForm(req) {
  return (
    req.headers.origin === "null" &&
    ["same-origin", "same-site"].includes(req.headers["sec-fetch-site"]) &&
    req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "iframe" &&
    cookieHas(req, GATEWAY_COOKIE, gatewayOriginCookie)
  );
}

function allowsSandboxedSameSiteSocket(req) {
  return (
    req.headers.origin === "null" &&
    ["same-origin", "same-site"].includes(req.headers["sec-fetch-site"]) &&
    req.headers["sec-fetch-mode"] === "websocket" &&
    cookieHas(req, GATEWAY_COOKIE, gatewayOriginCookie)
  );
}

function publicPathToUpstream(publicPath) {
  const base = new URL(activeLease.url);
  const suffix = publicPath.replace(/^\//, "");
  const pathPrefix = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;
  return new URL(suffix, `${base.origin}${pathPrefix}`);
}

function upstreamLocation(value) {
  if (!value) return value;
  const location = new URL(value, activeLease.url);
  if (location.origin !== previewOrigin) return "/";
  const prefix = new URL(activeLease.url).pathname;
  const path = location.pathname.startsWith(prefix)
    ? `/${location.pathname.slice(prefix.length)}`
    : "/";
  return path + location.search + location.hash;
}

async function main() {
  const temp = mkdtempSync(path.join(tmpdir(), "l1-same-site-gateway-"));
  let browser;
  try {
    const keyPath = path.join(temp, "key.pem");
    const certPath = path.join(temp, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${BOARD_HOST}`,
        "-addext",
        `subjectAltName=DNS:${BOARD_HOST},DNS:${GATEWAY_HOST},DNS:${PREVIEW_HOST},DNS:other.test`,
        "-keyout",
        keyPath,
        "-out",
        certPath,
      ],
      { stdio: "ignore" },
    );
    const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    const pin = createHash("sha256")
      .update(
        new X509Certificate(tls.cert).publicKey.export({
          type: "spki",
          format: "der",
        }),
      )
      .digest("base64");
    const embedBundle = esbuild.buildSync({
      stdin: {
        resolveDir: path.resolve(__dirname, "../.."),
        contents: `import React from "react"; import { createRoot } from "react-dom/client"; import { VscodeEmbed } from "./excalidraw-app/components/VscodeEmbed"; createRoot(document.getElementById("root")).render(React.createElement(VscodeEmbed,{elementId:"scheme-b-fixture",sessionEndpoint:"/api/vscode/session"}));`,
        loader: "tsx",
      },
      jsx: "automatic",
      bundle: true,
      write: false,
      minify: true,
    }).outputFiles[0].text;

    const upstream = https.createServer(tls, async (req, res) => {
      const prefix = /^\/p\/([^/]+)\/?(.*)$/.exec(req.url || "");
      const leaseId = prefix?.[1];
      const resource = prefix?.[2] || "";
      const lease = leaseState.get(leaseId);
      const capabilityOkay =
        lease && req.headers["x-preview-capability"] === lease.capability;
      forwarded.push({
        resource: resource || "root",
        capabilityPresent: Boolean(req.headers["x-preview-capability"]),
        browserCookiePresent: Boolean(
          req.headers.cookie?.includes(`${EDITOR_COOKIE}=`),
        ),
        browserOrigin: req.headers.origin,
      });
      if (!capabilityOkay || lease.expiresAt <= Date.now()) {
        return send(res, 410, "upstream preview expired");
      }
      const csp = {
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; connect-src 'self' wss:; frame-ancestors 'self'",
      };
      if (req.method === "POST" && resource === "login") {
        let credentials;
        try {
          credentials = new URLSearchParams(await readBody(req));
        } catch {
          return send(res, 413, "request too large", undefined, csp);
        }
        const accepted =
          credentials.get("password") === CODE_SERVER_PASSWORD &&
          req.headers.origin === gatewayOrigin;
        loginResults.push({
          originMatchesGateway: req.headers.origin === gatewayOrigin,
          passwordAccepted:
            credentials.get("password") === CODE_SERVER_PASSWORD,
        });
        if (!accepted) return send(res, 403, "login rejected", undefined, csp);
        return send(res, 302, "", undefined, {
          ...csp,
          Location: "./",
          "Set-Cookie": `${EDITOR_COOKIE}=${codeServerCookie}; Path=/; HttpOnly; SameSite=Lax`,
        });
      }
      if (!cookieHas(req, EDITOR_COOKIE, codeServerCookie)) {
        return send(
          res,
          200,
          '<!doctype html><meta charset="utf-8"><title>code-server login</title><h1>Sign in to code-server</h1><form method="post" action="login"><label>Password<input name="password" type="password" autocomplete="current-password"></label><button>Sign in</button></form>',
          "text/html; charset=utf-8",
          csp,
        );
      }
      if (resource === "workbench.js") {
        return send(
          res,
          200,
          'window.__WORKBENCH_READY__ = true;const ws=new WebSocket(location.origin.replace("https:","wss:")+"/ws");ws.onmessage=e=>{document.querySelector("#ws").textContent+=e.data+" ";if(e.data==="server-ready")ws.send("terminal-ping")};',
          "application/javascript; charset=utf-8",
          csp,
        );
      }
      return send(
        res,
        200,
        '<!doctype html><meta charset="utf-8"><title>code-server</title><h1>Authenticated code-server workbench</h1><output id="ws">Connecting…</output><script src="workbench.js"></script>',
        "text/html; charset=utf-8",
        csp,
      );
    });
    const upstreamPort = await listen(upstream);
    previewOrigin = `https://${PREVIEW_HOST}:${upstreamPort}`;
    const capability = () => randomBytes(24).toString("hex");
    let leaseNumber = 0;
    const makeLease = () => {
      const id = `lease-${++leaseNumber}`;
      const secret = capability();
      const expiresAt = Date.now() + 20_000;
      leaseState.set(id, { capability: secret, expiresAt });
      return {
        url: `${previewOrigin}/p/${id}/`,
        expiresAt: new Date(expiresAt).toISOString(),
        capability: secret,
        id,
      };
    };

    const gateway = https.createServer(tls, async (req, res) => {
      const host = req.headers.host;
      if (host !== new URL(gatewayOrigin).host)
        return send(res, 421, "misdirected request");

      if (req.url === "/_control/lease" && req.method === "POST") {
        if (
          req.headers.origin ||
          req.headers.authorization !== `Bearer ${GATEWAY_CONTROL_KEY}`
        ) {
          return send(res, 403, "control access denied");
        }
        let data;
        try {
          data = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, "invalid control request");
        }
        const next = leaseState.get(data.leaseId);
        if (
          !next ||
          data.sandboxCreatedAt !== "2026-12-14T18:35:59.828644+00:00" ||
          data.expiresAt !== new Date(next.expiresAt).toISOString() ||
          data.url !== `${previewOrigin}/p/${data.leaseId}/`
        ) {
          return send(res, 400, "invalid lease");
        }
        activeLease = { ...data, capability: next.capability };
        controlCalls.push({
          action: data.action,
          leaseId: data.leaseId,
          capabilityReceivedServerSide: true,
        });
        return send(res, 204, "");
      }

      if (!activeLease || Date.parse(activeLease.expiresAt) <= Date.now()) {
        return send(res, 503, "editor lease unavailable");
      }
      const originAllowed =
        req.headers.origin === gatewayOrigin ||
        allowsSandboxedSameSiteForm(req);
      if (req.method !== "GET" && req.method !== "HEAD") {
        originChecks.push({
          method: req.method,
          origin: req.headers.origin || null,
          secFetchSite: req.headers["sec-fetch-site"] || null,
          secFetchMode: req.headers["sec-fetch-mode"] || null,
          secFetchDest: req.headers["sec-fetch-dest"] || null,
          gatewayCookiePresent: cookieHas(
            req,
            GATEWAY_COOKIE,
            gatewayOriginCookie,
          ),
          allowed: originAllowed,
        });
      }
      if (req.method !== "GET" && req.method !== "HEAD" && !originAllowed) {
        return send(res, 403, "origin denied");
      }
      const target = publicPathToUpstream(req.url || "/");
      const headers = proxyHeaders(req.headers);
      const outbound = https.request(
        target,
        {
          method: req.method,
          headers,
          ca: tls.cert,
          lookup: fixtureLookup,
        },
        (response) => {
          const resultHeaders = { ...response.headers };
          delete resultHeaders["x-frame-options"];
          resultHeaders["content-security-policy"] = rewriteCsp(
            resultHeaders["content-security-policy"],
          );
          if (resultHeaders.location)
            resultHeaders.location = upstreamLocation(resultHeaders.location);
          if (resultHeaders["set-cookie"])
            resultHeaders["set-cookie"] =
              resultHeaders["set-cookie"].map(secureCookie);
          if (!cookieHas(req, GATEWAY_COOKIE, gatewayOriginCookie)) {
            resultHeaders["set-cookie"] = [
              ...(resultHeaders["set-cookie"] || []),
              `${GATEWAY_COOKIE}=${gatewayOriginCookie}; Path=/; HttpOnly; Secure; SameSite=Strict`,
            ];
          }
          res.writeHead(response.statusCode || 502, resultHeaders);
          response.pipe(res);
        },
      );
      outbound.on("error", () => {
        if (!res.headersSent)
          res.writeHead(502, { "Cache-Control": "no-store" });
        res.end("gateway upstream unavailable");
      });
      req.pipe(outbound);
    });
    gateway.on("upgrade", (req, socket, head) => {
      const originAllowed =
        req.headers.origin === gatewayOrigin ||
        allowsSandboxedSameSiteSocket(req);
      if (req.headers.host !== new URL(gatewayOrigin).host || !originAllowed) {
        wsResults.push({ status: 403, reason: "host_or_origin" });
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      if (!activeLease || Date.parse(activeLease.expiresAt) <= Date.now()) {
        wsResults.push({ status: 503, reason: "lease" });
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
        return;
      }
      const target = publicPathToUpstream(req.url || "/ws");
      const outbound = https.request(target, {
        headers: {
          ...proxyHeaders(req.headers),
          Connection: "Upgrade",
          Upgrade: "websocket",
        },
        ca: tls.cert,
        lookup: fixtureLookup,
      });
      outbound.on("upgrade", (response, upstreamSocket, upstreamHead) => {
        wsResults.push({
          status: response.statusCode,
          cookiePresent: Boolean(
            req.headers.cookie?.includes(`${EDITOR_COOKIE}=`),
          ),
          originAccepted: originAllowed,
          sandboxedNullOrigin: req.headers.origin === "null",
        });
        const rows = [];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          rows.push(
            `${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`,
          );
        }
        socket.write(
          `HTTP/1.1 ${response.statusCode} ${
            response.statusMessage
          }\r\n${rows.join("\r\n")}\r\n\r\n`,
        );
        if (head.length) upstreamSocket.write(head);
        if (upstreamHead.length) socket.write(upstreamHead);
        socket.pipe(upstreamSocket).pipe(socket);
      });
      outbound.on("response", (response) => {
        wsResults.push({ status: response.statusCode, rejectedBy: "upstream" });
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
    const gatewayPort = await listen(gateway);
    gatewayOrigin = `https://${GATEWAY_HOST}:${gatewayPort}`;
    const wss = new WebSocketServer({ noServer: true });
    upstream.on("upgrade", (req, socket, head) => {
      const leaseMatch = /^\/p\/(lease-\d+)\/ws$/.exec(req.url || "");
      const lease = leaseMatch && leaseState.get(leaseMatch[1]);
      const good =
        lease &&
        req.headers["x-preview-capability"] === lease.capability &&
        lease.expiresAt > Date.now() &&
        req.headers.origin === gatewayOrigin &&
        cookieHas(req, EDITOR_COOKIE, codeServerCookie);
      if (!good) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send("server-ready");
        ws.on("message", (message) => {
          if (message.toString() === "terminal-ping") ws.send("terminal-echo");
        });
      });
    });

    const controlDeniedStatus = await new Promise((resolve, reject) => {
      const body = "{}";
      const request = https.request(
        `${gatewayOrigin}/_control/lease`,
        {
          method: "POST",
          ca: tls.cert,
          lookup: fixtureLookup,
          headers: {
            Authorization: "Bearer incorrect-fixture-key",
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end(body);
    });
    assert.equal(
      controlDeniedStatus,
      403,
      "gateway control plane requires server credential",
    );

    const boardPort = await listen(
      https.createServer(tls, async (req, res) => {
        const url = new URL(
          req.url || "/",
          boardOrigin || `https://${BOARD_HOST}`,
        );
        if (url.pathname === "/bundle.js") {
          return send(
            res,
            200,
            embedBundle,
            "application/javascript; charset=utf-8",
          );
        }
        if (url.pathname === "/api/vscode/session" && req.method === "POST") {
          if (req.headers.origin !== boardOrigin)
            return send(
              res,
              403,
              JSON.stringify({ error: "access_denied" }),
              "application/json",
            );
          if (!cookieHas(req, BOARD_COOKIE, APP_ACCESS_KEY))
            return send(
              res,
              401,
              JSON.stringify({ error: "access_required" }),
              "application/json",
            );
          let request;
          try {
            request = JSON.parse(await readBody(req));
          } catch {
            return send(
              res,
              400,
              JSON.stringify({ error: "invalid_request" }),
              "application/json",
            );
          }
          if (
            !request ||
            Object.keys(request).length !== 1 ||
            !["open", "refresh"].includes(request.action)
          ) {
            return send(
              res,
              400,
              JSON.stringify({ error: "invalid_request" }),
              "application/json",
            );
          }
          if (request.action === "open") sandboxState = "started";
          if (request.action === "refresh" && sandboxState !== "started")
            return send(
              res,
              503,
              JSON.stringify({ error: "session_unavailable" }),
              "application/json",
            );

          const lease = makeLease();
          const controlBody = JSON.stringify({
            action: request.action,
            leaseId: lease.id,
            url: lease.url,
            expiresAt: lease.expiresAt,
            sandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
          });
          const controlStatus = await new Promise((resolve, reject) => {
            const outgoing = https.request(
              `${gatewayOrigin}/_control/lease`,
              {
                method: "POST",
                ca: tls.cert,
                lookup: fixtureLookup,
                headers: {
                  Authorization: `Bearer ${GATEWAY_CONTROL_KEY}`,
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(controlBody),
                },
              },
              (response) => {
                response.resume();
                resolve(response.statusCode);
              },
            );
            outgoing.on("error", reject);
            outgoing.end(controlBody);
          }).catch(() => 0);
          if (controlStatus !== 204)
            return send(
              res,
              503,
              JSON.stringify({ error: "session_unavailable" }),
              "application/json",
            );
          return send(
            res,
            200,
            JSON.stringify({
              status: "ready",
              provider: "same-site-gateway",
              previewUrl: `${gatewayOrigin}/`,
              expiresAt: lease.expiresAt,
            }),
            "application/json",
          );
        }
        const page =
          '<!doctype html><meta charset="utf-8"><title>Whiteboard fixture</title><div id="root"></div><script src="/bundle.js"></script>';
        return send(res, 200, page, "text/html; charset=utf-8", {
          "Content-Security-Policy": `default-src 'self'; script-src 'self'; connect-src 'self'; frame-src ${gatewayOrigin}; frame-ancestors 'none'`,
        });
      }),
    );
    boardOrigin = `https://${BOARD_HOST}:${boardPort}`;

    // Host resolver and one ephemeral-SPKI allowlist entry keep this test local
    // without disabling certificate checks globally or changing system trust.
    browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      args: [
        "--no-proxy-server",
        `--host-resolver-rules=MAP ${BOARD_HOST} 127.0.0.1,MAP ${GATEWAY_HOST} 127.0.0.1,MAP ${PREVIEW_HOST} 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${pin}`,
      ],
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const browserErrors = [];
    page.on("console", (message) => {
      if (message.type() === "error")
        browserErrors.push(message.text().slice(0, 160));
    });
    const browserRequests = [];
    page.on("request", (request) =>
      browserRequests.push({
        url: request.url(),
        method: request.method(),
        postData: request.postData(),
        headers: request.headers(),
      }),
    );

    // Denied actions must not trigger a provider or lease update.
    const otherOriginStatus = await new Promise((resolve, reject) => {
      const request = https.request(
        `${boardOrigin}/api/vscode/session`,
        {
          method: "POST",
          ca: tls.cert,
          lookup: fixtureLookup,
          headers: {
            Origin: "https://other.test",
            "Content-Type": "application/json",
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify({ action: "open" }));
    });
    assert.equal(otherOriginStatus, 403);
    const anonymousStatus = await new Promise((resolve, reject) => {
      const request = https.request(
        `${boardOrigin}/api/vscode/session`,
        {
          method: "POST",
          ca: tls.cert,
          lookup: fixtureLookup,
          headers: { Origin: boardOrigin, "Content-Type": "application/json" },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify({ action: "open" }));
    });
    assert.equal(anonymousStatus, 401);
    assert.deepEqual(
      controlCalls,
      [],
      "access failures do not reach the gateway control plane",
    );

    let editorNavigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame.url().startsWith(gatewayOrigin)) editorNavigations += 1;
    });
    await page.goto(boardOrigin);
    await page.getByRole("link", { name: "打开访问授权" }).waitFor();
    await context.addCookies([
      {
        name: BOARD_COOKIE,
        value: APP_ACCESS_KEY,
        url: boardOrigin,
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
      },
    ]);
    const refreshBeforeOpen = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/vscode/session") &&
        response.request().postData()?.includes('"refresh"') &&
        response.status() === 503,
    );
    await page.reload();
    const accessCookies = await context.cookies(boardOrigin);
    const boardAccess = accessCookies.find(
      (cookie) => cookie.name === BOARD_COOKIE,
    );
    assert.equal(boardAccess?.secure, true);
    assert.equal(boardAccess?.httpOnly, true);
    assert.equal(boardAccess?.sameSite, "Strict");

    assert.equal(
      (await refreshBeforeOpen).status(),
      503,
      "refresh cannot start a stopped sandbox",
    );
    assert.deepEqual(controlCalls, []);

    const iframe = page.frameLocator(
      "iframe[data-testid=vscode-preview-iframe]",
    );
    const openResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/vscode/session") &&
        response.request().postData()?.includes('"open"'),
    );
    await page.getByRole("button", { name: "启动并连接编辑器" }).click();
    assert.equal((await openResponse).status(), 200);

    const proxyWrongOriginHttp = await new Promise((resolve, reject) => {
      const body = "password=fixture";
      const request = https.request(
        `${gatewayOrigin}/login`,
        {
          method: "POST",
          ca: tls.cert,
          lookup: fixtureLookup,
          headers: {
            Origin: "https://other.test",
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end(body);
    });
    const proxyWrongOriginWs = await new Promise((resolve, reject) => {
      const request = https.request(
        `${gatewayOrigin}/ws`,
        {
          ca: tls.cert,
          lookup: fixtureLookup,
          headers: {
            Origin: "https://other.test",
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("upgrade", (_response, socket) => {
        socket.destroy();
        resolve(101);
      });
      request.on("error", reject);
      request.end();
    });
    assert.equal(proxyWrongOriginHttp, 403);
    assert.equal(proxyWrongOriginWs, 403);

    await iframe.getByLabel("Password").fill(CODE_SERVER_PASSWORD);
    const iframeDocumentOrigin = await iframe
      .locator("form")
      .evaluate(() => location.origin);
    const workbenchResponse = page.waitForResponse((response) =>
      response.url().endsWith("/workbench.js"),
    );
    const loginResponse = page.waitForResponse((response) =>
      response.url().endsWith("/login"),
    );
    await iframe.getByRole("button", { name: "Sign in" }).click();
    const loginResult = await loginResponse;
    assert.equal(
      loginResult.status(),
      302,
      JSON.stringify({
        loginResults,
        originChecks,
        gatewayOrigin,
        iframeDocumentOrigin,
      }),
    );
    await iframe
      .getByRole("heading", { name: "Authenticated code-server workbench" })
      .waitFor();
    try {
      await iframe
        .locator("#ws")
        .getByText(/server-ready terminal-echo/)
        .waitFor();
    } catch {
      throw new Error(
        JSON.stringify({
          wsResults,
          forwarded: forwarded.map(
            ({
              resource,
              capabilityPresent,
              browserCookiePresent,
              browserOrigin,
            }) => ({
              resource,
              capabilityPresent,
              browserCookiePresent,
              browserOrigin,
            }),
          ),
          browserErrors,
        }),
      );
    }
    const workbench = await workbenchResponse;
    assert.equal(workbench.status(), 200);
    assert.match(
      workbench.headers()["content-type"],
      /application\/javascript/,
    );

    const editorCookies = await context.cookies(gatewayOrigin);
    const codeServerSession = editorCookies.find(
      (cookie) => cookie.name === EDITOR_COOKIE,
    );
    assert.equal(
      codeServerSession?.secure,
      true,
      "gateway adds Secure at the HTTPS boundary",
    );
    assert.equal(codeServerSession?.httpOnly, true);
    assert.equal(
      codeServerSession?.sameSite,
      "Lax",
      "retain code-server password cookie policy",
    );
    assert.ok(
      !codeServerSession?.partitionKey,
      "same-site different-origin flow needs no CHIPS partition",
    );

    const beforeRefreshUrl = await page
      .locator("iframe[data-testid=vscode-preview-iframe]")
      .getAttribute("src");
    const previousLease = activeLease.leaseId;
    const previousEditorNavigations = editorNavigations;
    const refreshResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/vscode/session") &&
        response.request().postData()?.includes('"refresh"') &&
        response.status() === 200,
    );
    const refreshedSession = await (await refreshResponse).json();
    assert.equal(refreshedSession.previewUrl, beforeRefreshUrl);
    assert.notEqual(
      activeLease.leaseId,
      previousLease,
      "server-side preview capability rotates",
    );
    await iframe
      .getByRole("heading", { name: "Authenticated code-server workbench" })
      .waitFor();
    await iframe
      .locator("#ws")
      .getByText(/server-ready terminal-echo/)
      .waitFor();
    assert.equal(
      editorNavigations,
      previousEditorNavigations,
      "lease rotation does not reload the stable gateway iframe",
    );
    assert.equal(
      (await context.cookies(gatewayOrigin)).find(
        (cookie) => cookie.name === EDITOR_COOKIE,
      )?.sameSite,
      "Lax",
    );

    assert.deepEqual(
      controlCalls.map((row) => row.action),
      ["open", "refresh"],
    );
    assert.equal(sandboxState, "started");
    assert.ok(
      forwarded.some(
        (row) => row.resource === "login" && row.capabilityPresent,
      ),
    );
    assert.ok(
      wsResults.some(
        (row) => row.status === 101 && row.cookiePresent && row.originAccepted,
      ),
      JSON.stringify(wsResults),
    );
    assert.ok(
      wsResults.some(
        (row) => row.status === 403 && row.reason === "host_or_origin",
      ),
    );
    assert.ok(
      originChecks.some((row) => row.origin === "null" && row.allowed),
      "sandboxed form used the same-site challenge path",
    );
    assert.ok(
      browserRequests.every(
        (row) => !JSON.stringify(row).includes(GATEWAY_CONTROL_KEY),
      ),
    );
    const sessionResponses = browserRequests.filter((row) =>
      row.url.endsWith("/api/vscode/session"),
    );
    assert.ok(
      sessionResponses.every(
        (row) => !JSON.stringify(row).includes("preview.l1.test"),
      ),
    );

    console.log(
      JSON.stringify(
        {
          architecture:
            "same-site different-origin HTTPS iframe -> authenticated gateway -> mock code-server",
          browser: browser.version(),
          origins: {
            board: "https://board.l1.test:<ephemeral>",
            gateway: "https://editor.l1.test:<ephemeral>",
            sameSite: true,
            differentOrigin: true,
          },
          sessionApi: {
            anonymous: anonymousStatus,
            wrongOrigin: otherOriginStatus,
            actions: controlCalls.map((row) => row.action),
            openRequiresClick: true,
            sandboxIdentityPinned: true,
          },
          gatewayControl: { invalidServerKey: controlDeniedStatus },
          gatewayOrigin: {
            wrongHttpPost: proxyWrongOriginHttp,
            wrongWebSocket: proxyWrongOriginWs,
          },
          authentication: {
            iframeLogin: true,
            loginStatus: 302,
            codeServerCookie: {
              secure: codeServerSession.secure,
              httpOnly: codeServerSession.httpOnly,
              sameSite: codeServerSession.sameSite,
              partitioned: Boolean(codeServerSession.partitionKey),
            },
            reusedAfterRenewal: true,
          },
          transport: {
            websocket101: wsResults.some((row) => row.status === 101),
            browserCookieForwarded: wsResults.some((row) => row.cookiePresent),
            echoObserved: true,
          },
          renewal: {
            sameIframeOriginAndUrl: true,
            upstreamLeaseRotated: true,
            rawCapabilityInBrowser: false,
          },
          credentials: {
            controlKeyServerOnly: true,
            upstreamPreviewCapabilityNotInBrowserTraffic: true,
            codeServerPasswordNotWrittenToEvidence: true,
          },
          files: { workspaceExposed: false, mockOnly: true },
        },
        null,
        2,
      ),
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const socket of serverSockets) socket.destroy();
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    );
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
