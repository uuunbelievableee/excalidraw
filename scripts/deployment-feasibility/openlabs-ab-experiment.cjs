#!/usr/bin/env node
// Two-profile OpenLabs A/B runner. Real mode uses only visible, fresh Chrome
// processes and never connects to an existing browser profile.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");
const { WebSocketServer } = require("ws");
const { chromium } = require("playwright");

const EXPECTED_CREATED_AT = "2026-12-14T18:35:59.828644+00:00";
const HARD_STOP_MS = 10 * 60 * 1000;
const ADMIN = path.resolve(__dirname, "../../scripts/openlabs_pinned_admin.py");

const safePath = (pathname) =>
  pathname
    .split("/")
    .map((segment) =>
      /^[A-Za-z0-9_-]{12,}$/.test(segment) ? "[redacted]" : segment,
    )
    .join("/");

const safeAddress = (value, originLabels = new Map()) => {
  try {
    const url = new URL(value);
    const originLabel =
      originLabels.get(url.host) ||
      (url.hostname.endsWith(".vercel.com") ? "vercel-sso-origin" : null) ||
      originLabels.get("*") ||
      url.origin;
    return { origin: originLabel, path: safePath(url.pathname) };
  } catch {
    return { origin: "invalid", path: "[redacted]" };
  }
};

const cookieNames = (header) =>
  typeof header === "string"
    ? header
        .split(/;\s*/)
        .map((part) => part.split("=", 1)[0])
        .filter(Boolean)
    : [];

const cookieAttributes = (line) => {
  const parts = line.split(";").map((part) => part.trim());
  const name = parts[0].split("=", 1)[0];
  const attributes = new Map(
    parts.slice(1).map((part) => {
      const index = part.indexOf("=");
      return index < 0
        ? [part.toLowerCase(), true]
        : [part.slice(0, index).toLowerCase(), part.slice(index + 1)];
    }),
  );
  return {
    name,
    secure: attributes.has("secure"),
    httpOnly: attributes.has("httponly"),
    sameSite: attributes.get("samesite") || "unspecified",
    partitioned: attributes.has("partitioned"),
    path: attributes.has("path") ? attributes.get("path") : null,
    domainAttributePresent: attributes.has("domain"),
  };
};

const safeConsoleMessage = (value, originLabels = new Map()) =>
  value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
      const safe = safeAddress(url, originLabels);
      return `${safe.origin}${safe.path}`;
    })
    .replace(
      /(password|token|cookie|authorization)(\s*[:=]\s*)[^\s,;]+/gi,
      "$1$2[redacted]",
    )
    .slice(0, 240);

const parseVscodeEmbedDiagnostic = (text) => {
  const prefix = "VSCODE_EMBED_DIAGNOSTIC ";
  const allowedEvents = new Set([
    "session_rejected",
    "request_failed",
    "request_cancelled",
    "component_remounted",
    "iframe_rendered",
    "render_failed",
  ]);
  const allowedReasons = new Set([
    "access_required",
    "response_parse_failed",
    "http_failure",
    "response_structure_invalid",
    "preview_url_rejected",
    "preview_url_origin_mismatch",
    "preview_url_invalid",
    "expiration_invalid",
    "preview_expired",
    "invalid_endpoint",
    "request_failed",
    "iframe_render_failed",
  ]);
  if (!text.startsWith(prefix)) return null;
  try {
    const value = JSON.parse(text.slice(prefix.length));
    if (
      value.service !== "vscode_embed" ||
      typeof value.requestId !== "string" ||
      !/^[a-f0-9]{32}$/.test(value.requestId) ||
      !allowedEvents.has(value.event) ||
      (value.reason !== undefined && !allowedReasons.has(value.reason))
    ) {
      return null;
    }
    return {
      requestId: value.requestId,
      event: value.event,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(Number.isInteger(value.httpStatus) &&
      value.httpStatus >= 100 &&
      value.httpStatus <= 599
        ? { httpStatus: value.httpStatus }
        : {}),
    };
  } catch {
    return null;
  }
};

function createCapture(page, context, allowedHosts, originLabels) {
  const requests = [];
  const byRequest = new WeakMap();
  const wsRows = [];
  const consoleErrors = [];
  const componentDiagnostics = [];
  const cdpRows = [];
  const cdpRequestHosts = new Map();
  const relevantCookieNames = new Set(["__Host-ai-builder-editor"]);

  page.on("request", (request) => {
    const address = safeAddress(request.url(), originLabels);
    const host = new URL(request.url()).host;
    const inspectCookies = allowedHosts.has(host);
    const row = {
      method: request.method(),
      ...address,
      cookieInspectionAllowed: inspectCookies,
      startedAt: Date.now(),
      status: null,
      cookieHeaderPresent: null,
      cookieNames: [],
      redirectChain: [],
      setCookies: [],
      blockedCookieReasons: [],
    };
    let previous = request.redirectedFrom();
    while (previous) {
      const priorAddress = safeAddress(previous.url(), originLabels);
      row.redirectChain.unshift(priorAddress);
      previous = previous.redirectedFrom();
    }
    requests.push(row);
    byRequest.set(request, row);
    if (inspectCookies) {
      void request
        .allHeaders()
        .then((headers) => {
          row.cookieNames = cookieNames(headers.cookie).filter((name) =>
            relevantCookieNames.has(name),
          );
          row.cookieHeaderPresent = row.cookieNames.length > 0;
        })
        .catch(() => {});
    }
  });

  page.on("response", async (response) => {
    const row = byRequest.get(response.request());
    if (!row) return;
    row.status = response.status();
    row.durationMs = Math.max(0, Date.now() - row.startedAt);
    const headers = await response.headersArray();
    row.contentType =
      headers
        .find((header) => header.name.toLowerCase() === "content-type")
        ?.value.split(";")[0] || null;
    row.setCookies = row.cookieInspectionAllowed
      ? headers
          .filter((header) => header.name.toLowerCase() === "set-cookie")
          .map((header) => cookieAttributes(header.value))
          .filter((cookie) => {
            if (
              originLabels.get(new URL(response.url()).host) ===
              "whiteboard-preview-origin"
            ) {
              return cookie.name === "__Host-ai-builder-editor";
            }
            relevantCookieNames.add(cookie.name);
            return true;
          })
      : [];
    const location = headers.find(
      (header) => header.name.toLowerCase() === "location",
    )?.value;
    if (location) {
      try {
        row.redirectTarget = safeAddress(
          new URL(location, response.url()).href,
          originLabels,
        );
      } catch {}
    }
  });

  page.on("websocket", (socket) => {
    const row = {
      ...safeAddress(socket.url(), originLabels),
      handshakeStatus: null,
      framesSent: 0,
      framesReceived: 0,
      closed: false,
      frameError: false,
    };
    wsRows.push(row);
    socket.on("framesent", () => row.framesSent++);
    socket.on("framereceived", () => row.framesReceived++);
    socket.on("close", () => (row.closed = true));
    socket.on("socketerror", () => (row.frameError = true));
  });

  page.on("console", (message) => {
    const diagnostic = parseVscodeEmbedDiagnostic(message.text());
    if (diagnostic) componentDiagnostics.push(diagnostic);
    if (message.type() === "error") {
      consoleErrors.push(safeConsoleMessage(message.text(), originLabels));
    }
  });
  page.on("pageerror", (error) =>
    consoleErrors.push(safeConsoleMessage(error.message, originLabels)),
  );

  const cdpPromise = (async () => {
    const pageCdp = await context.newCDPSession(page);
    await pageCdp.send("Network.enable");
    let commandId = 0;
    const targetRequestUrls = new Map();
    const sendToTarget = (sessionId, method, params = {}) =>
      pageCdp
        .send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({ id: ++commandId, method, params }),
        })
        .catch(() => {});
    const recordNetworkEvent = (sessionId, method, params) => {
      const requestKey = `${sessionId}:${params.requestId}`;
      if (method === "Network.requestWillBeSent") {
        try {
          cdpRequestHosts.set(requestKey, new URL(params.request.url).host);
        } catch {}
      } else if (method === "Network.webSocketCreated") {
        targetRequestUrls.set(
          requestKey,
          safeAddress(params.url, originLabels),
        );
      } else if (method === "Network.webSocketHandshakeResponseReceived") {
        const address = targetRequestUrls.get(requestKey);
        const row = wsRows.find(
          (candidate) =>
            address &&
            candidate.origin === address.origin &&
            candidate.path === address.path,
        );
        if (row) row.handshakeStatus = params.response.status;
      } else if (method === "Network.responseReceivedExtraInfo") {
        if (!allowedHosts.has(cdpRequestHosts.get(requestKey))) return;
        for (const blocked of params.blockedCookies || []) {
          cdpRows.push({
            type: "cookie-blocked",
            name: blocked.cookie?.name || "unknown",
            reasons: blocked.blockedReasons || [],
          });
        }
      }
    };
    for (const method of [
      "Network.requestWillBeSent",
      "Network.webSocketCreated",
      "Network.webSocketHandshakeResponseReceived",
      "Network.responseReceivedExtraInfo",
    ]) {
      pageCdp.on(method, (params) =>
        recordNetworkEvent("main", method, params),
      );
    }
    pageCdp.on("Target.attachedToTarget", (event) => {
      if (
        event.targetInfo.type !== "iframe" &&
        event.targetInfo.type !== "worker"
      )
        return;
      void sendToTarget(event.sessionId, "Network.enable");
      void sendToTarget(event.sessionId, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
      });
    });
    pageCdp.on("Target.receivedMessageFromTarget", (event) => {
      let message;
      try {
        message = JSON.parse(event.message);
      } catch {
        return;
      }
      recordNetworkEvent(event.sessionId, message.method, message.params || {});
    });
    await pageCdp.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
    });
    return { pageCdp };
  })();

  return {
    allowEditorHost(host) { allowedHosts.add(host); originLabels.set(host, "editor-preview-origin"); },
    requests,
    wsRows,
    consoleErrors,
    componentDiagnostics,
    cdpRows,
    ready: cdpPromise,
    async acceptedCookies(url, role = "target-origin") {
      const cookies = await context.cookies(url);
      return cookies
        .map((cookie) => ({
          name: cookie.name,
          domain: role,
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          partitioned: Boolean(cookie.partitionKey),
        }))
        .filter((cookie) => relevantCookieNames.has(cookie.name));
    },
    async close() {
      const sessions = await cdpPromise;
      await sessions.pageCdp.detach().catch(() => {});
    },
  };
}

async function makeTlsFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "l1-ab-tls-"));
  const keyPath = path.join(directory, "key.pem");
  const certPath = path.join(directory, "cert.pem");
  const { execFileSync } = require("node:child_process");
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
      "/CN=board.test",
      "-addext",
      "subjectAltName=DNS:board.test,DNS:editor.test",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "ignore" },
  );
  const cert = fs.readFileSync(certPath);
  const publicKey = new crypto.X509Certificate(cert).publicKey.export({
    type: "spki",
    format: "der",
  });
  const pin = crypto.createHash("sha256").update(publicKey).digest("base64");
  return { directory, key: fs.readFileSync(keyPath), cert, pin };
}

async function launchFreshChrome({ headless, args = [] }) {
  return chromium.launch({
    channel: "chrome",
    headless,
    timeout: 15_000,
    args: ["--no-first-run", "--no-default-browser-check", ...args],
  });
}

// Credentials are read only from the exact Keychain scope into process memory.
// The child output is captured, never forwarded to a terminal or browser report.
function scopedPassword(kind, scope) {
  const result = spawnSync("python3", ["-c", "import sys; from openlabs_credentials import load; v=load(sys.argv[1],sys.argv[2]); sys.stdout.write(v or '')", kind, scope], {
    cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0 || !/^[A-Za-z0-9_-]{32,256}$/.test(result.stdout || "")) return null;
  return result.stdout;
}

function safeRequestFailure(request) {
  const error = request.failure()?.errorText;
  return typeof error === "string" && /^net::ERR_[A-Z0-9_]{1,64}$/.test(error) ? error : "network_failure";
}

function waitForOpenResponse(page, onFailure, timeout = 120000) {
  const isOpen = req => new URL(req.url()).pathname === "/api/vscode/session" && req.method() === "POST" && req.postDataJSON()?.action === "open";
  return Promise.race([
    page.waitForResponse(res => isOpen(res.request()), { timeout }),
    page.waitForEvent("requestfailed", { predicate: isOpen, timeout }).then(req => {
      onFailure(safeRequestFailure(req));
      throw new Error("open_transport_failed");
    }),
  ]);
}

async function submitPassword(frame, expectedOrigin, expectedPath, password) {
  if (!password) return false;
  try {
    const input = frame.locator('form input[type="password"]');
    if (await input.count() !== 1 || !(await input.isVisible())) return false;
    const valid = await input.evaluate((node, expected) => {
      const form = node.form;
      const action = form && new URL(form.action, node.ownerDocument.baseURI);
      return !!action && node.ownerDocument.location.origin === expected.origin && action.origin === expected.origin && action.pathname === expected.path && form.method.toLowerCase() === "post";
    }, { origin: expectedOrigin, path: expectedPath });
    if (!valid) return false;
    const submit = frame.locator('form:has(input[type="password"])').locator('button[type="submit"], input[type="submit"], button:not([type])');
    if (await submit.count() !== 1 || !(await submit.isVisible())) return false;
    await input.fill(password, { timeout: 1500 });
    await submit.click({ timeout: 1500 });
    return true;
  } catch {
    // Playwright failure messages can contain fill values; never retain them.
    return false;
  }
}

async function simulatedRun({ headless = true, faultAfterOpen = false } = {}) {
  const startedAt = new Date().toISOString();
  const fixturePassword = "synthetic-password-never-reused";
  const fixtureCookie = crypto.randomBytes(24).toString("hex");
  const opaquePreviewId = crypto.randomBytes(24).toString("base64url");
  const fixtureKey = crypto.randomBytes(32).toString("hex");
  const tls = await makeTlsFixture();
  let server;
  let wss;
  let browserA;
  let browserB;
  let started = false;
  let stopCalls = 0;
  let simulatedState = "stopped";
  let primaryFailure = null;
  const report = {
    mode: "offline-simulation",
    startedAt,
    identityPreflight: {
      createdAt: EXPECTED_CREATED_AT,
      state: "stopped",
      remainingSeconds: 10800,
      source: "synthetic fixture; OpenLabs was not contacted",
    },
    cases: { A_iframe: null, B_direct: null },
    terminal: null,
    shutdown: null,
    redaction: null,
  };
  let appOrigin;
  let editorOrigin;
  let appUrl;
  let previewUrl;
  let localPort;

  try {
    const htmlBoard = `<!doctype html><title>AB fixture board</title>
      <button id="open">Open editor</button><iframe id="editor" title="Editor"></iframe>
      <script>document.querySelector('#open').onclick=async()=>{
        const r=await fetch('/api/vscode/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'open'})});
        const d=await r.json();document.querySelector('#editor').src=d.previewUrl;
      };</script>`;
    const editorLogin = `<!doctype html><title>Fixture editor login</title>
      <form action="/login" method="post"><label>Password<input name="password" type="password"></label>
      <button>Sign in</button></form>`;
    const editorHtml = `<!doctype html><title>Fixture editor</title><main class="workbench"><h1>Authenticated fixture editor</h1>
      <button id="run">Run hello.py</button><output id="terminal"></output></main>
      <script>const s=new WebSocket(location.origin.replace('https:','wss:')+'/ws');
      s.onopen=()=>s.send('probe');s.onmessage=e=>document.querySelector('output').textContent=e.data;
      document.querySelector('#run').onclick=()=>document.querySelector('output').textContent='hello from fixture';</script>`;
    const hostHeader = (req) => String(req.headers.host || "").split(":")[0];
    server = https.createServer(
      { key: tls.key, cert: tls.cert },
      async (req, res) => {
        const host = hostHeader(req);
        const url = new URL(req.url, `https://${host}`);
        if (url.pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (host === "board.test" && url.pathname === "/") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(htmlBoard);
          return;
        }
        if (
          host === "board.test" &&
          url.pathname === "/api/vscode/session" &&
          req.method === "POST"
        ) {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const parsed = JSON.parse(raw);
          if (parsed.action !== "open") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_request" }));
            return;
          }
          started = true;
          simulatedState = "started";
          res.writeHead(200, {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
          res.end(JSON.stringify({ status: "ready", previewUrl }));
          return;
        }
        if (
          host === "editor.test" &&
          url.pathname === "/login" &&
          req.method === "POST"
        ) {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const form = new URLSearchParams(raw);
          if (form.get("password") !== fixturePassword) {
            res.writeHead(403, { "content-type": "text/plain" });
            res.end("rejected");
            return;
          }
          res.writeHead(303, {
            location: "/p/" + opaquePreviewId + "/",
            "set-cookie": `__Host-fixture=${fixtureCookie}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`,
          });
          res.end();
          return;
        }
        if (host === "editor.test" && url.pathname.startsWith("/p/")) {
          const authorized = (req.headers.cookie || "")
            .split(/;\s*/)
            .some((part) => part === `__Host-fixture=${fixtureCookie}`);
          if (!authorized) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(editorLogin);
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(editorHtml);
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      const validCookie = (req.headers.cookie || "")
        .split(/;\s*/)
        .some((part) => part === `__Host-fixture=${fixtureCookie}`);
      const status = !validCookie
        ? 401
        : req.headers.origin === editorOrigin
        ? 101
        : 403;
      const event = {
        status,
        origin: req.headers.origin === editorOrigin ? "editor" : "other",
      };
      void event;
      if (status !== 101) {
        socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => ws.send(`echo:${data.toString()}`));
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    localPort = server.address().port;
    appOrigin = `https://board.test:${localPort}`;
    editorOrigin = `https://editor.test:${localPort}`;
    appUrl = appOrigin + "/";
    previewUrl = `${editorOrigin}/p/${opaquePreviewId}/`;
    const originLabels = new Map([
      [`board.test:${localPort}`, "whiteboard-origin"],
      [`editor.test:${localPort}`, "editor-preview-origin"],
    ]);
    const browserArgs = [
      "--no-proxy-server",
      "--host-resolver-rules=MAP board.test 127.0.0.1,MAP editor.test 127.0.0.1",
      `--ignore-certificate-errors-spki-list=${tls.pin}`,
    ];
    browserA = await launchFreshChrome({ headless, args: browserArgs });
    browserB = await launchFreshChrome({ headless, args: browserArgs });
    const contextA = await browserA.newContext();
    const contextB = await browserB.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    const captureA = createCapture(
      pageA,
      contextA,
      new Set([`board.test:${localPort}`, `editor.test:${localPort}`]),
      originLabels,
    );
    const captureB = createCapture(
      pageB,
      contextB,
      new Set([`editor.test:${localPort}`]),
      originLabels,
    );
    await Promise.all([captureA.ready, captureB.ready]);

    // Exercise the same console event path used by VscodeEmbed diagnostics.
    const syntheticComponentDiagnostic = {
      service: "vscode_embed",
      requestId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      event: "request_failed",
      reason: "response_structure_invalid",
      httpStatus: 200,
    };
    await pageA.evaluate((diagnostic) => {
      console.warn("VSCODE_EMBED_DIAGNOSTIC " + JSON.stringify(diagnostic));
    }, syntheticComponentDiagnostic);
    assert.deepEqual(captureA.componentDiagnostics, [
      {
        requestId: syntheticComponentDiagnostic.requestId,
        event: syntheticComponentDiagnostic.event,
        reason: syntheticComponentDiagnostic.reason,
        httpStatus: syntheticComponentDiagnostic.httpStatus,
      },
    ]);

    await pageA.goto(appUrl, { waitUntil: "domcontentloaded" });
    const openButton = pageA.getByRole("button", { name: "Open editor" });
    const openPath = "**/api/vscode/session";
    const abortOpen = route => route.abort("failed");
    await pageA.route(openPath, abortOpen);
    let rejectedReason;
    const aborted = Promise.all([waitForOpenResponse(pageA, reason => { rejectedReason = reason; }, 5000), openButton.click()]);
    await assert.rejects(aborted, /open_transport_failed/);
    assert.equal(rejectedReason, "net::ERR_FAILED");
    await pageA.unroute(openPath, abortOpen);
    const [opened] = await Promise.all([waitForOpenResponse(pageA, () => {}, 10000), openButton.click()]);
    assert.equal(opened.status(), 200);
    report.openTransportFailureCaptured = true;
    await pageA
      .frameLocator("#editor")
      .locator('input[type="password"]')
      .waitFor();
    if (faultAfterOpen) throw new Error("synthetic_failure_after_open");
    assert.equal(await submitPassword(pageA.frameLocator("#editor"), appOrigin, "/login", fixturePassword), false);
    assert.equal(await submitPassword(pageA.frameLocator("#editor"), editorOrigin, "/login", fixturePassword), true);
    report.scopedPasswordFormVerified = true;
    await pageA.frameLocator("#editor").locator(".workbench").waitFor();
    const cookieA = await captureA.acceptedCookies(editorOrigin);
    await pageA
      .frameLocator("#editor")
      .locator("#terminal")
      .filter({ hasText: "echo:probe" })
      .waitFor();
    const wsA = captureA.wsRows.map((row) => ({ ...row }));
    const terminalText = await pageA
      .frameLocator("#editor")
      .locator("#terminal")
      .innerText();
    await pageA
      .frameLocator("#editor")
      .getByRole("button", { name: "Run hello.py" })
      .click();
    const terminalResult = await pageA
      .frameLocator("#editor")
      .locator("#terminal")
      .innerText();
    report.cases.A_iframe = {
      loginPost: captureA.requests.find(
        (row) => row.method === "POST" && row.path.endsWith("/login"),
      )?.status,
      requests: captureA.requests,
      acceptedCookies: cookieA,
      blockedCookieReasons: captureA.cdpRows,
      websocket: wsA,
      consoleErrors: captureA.consoleErrors,
      componentDiagnostics: captureA.componentDiagnostics,
      redirectToBoard: false,
    };
    report.terminal = { localFixtureOutput: terminalResult };

    await pageB.goto(previewUrl, { waitUntil: "domcontentloaded" });
    await pageB.getByLabel("Password").fill(fixturePassword);
    await pageB.getByRole("button", { name: "Sign in" }).click();
    await pageB.locator(".workbench").waitFor();
    await pageB
      .locator("#terminal")
      .filter({ hasText: "echo:probe" })
      .waitFor();
    report.cases.B_direct = {
      loginPost: captureB.requests.find(
        (row) => row.method === "POST" && row.path.endsWith("/login"),
      )?.status,
      requests: captureB.requests,
      acceptedCookies: await captureB.acceptedCookies(editorOrigin),
      blockedCookieReasons: captureB.cdpRows,
      websocket: captureB.wsRows.map((row) => ({ ...row })),
      consoleErrors: captureB.consoleErrors,
      componentDiagnostics: captureB.componentDiagnostics,
    };
    report.identityPreflight.state = "stopped -> started (synthetic)";
    report.success = {
      A_login: report.cases.A_iframe.loginPost === 303,
      B_login: report.cases.B_direct.loginPost === 303,
      A_ws101: report.cases.A_iframe.websocket.some(
        (row) => row.handshakeStatus === 101,
      ),
      B_ws101: report.cases.B_direct.websocket.some(
        (row) => row.handshakeStatus === 101,
      ),
      terminalInteraction:
        report.terminal.localFixtureOutput === "hello from fixture",
      websocketEchoVisible: terminalText.includes("echo:probe"),
      componentDiagnosticCaptured: report.cases.A_iframe.componentDiagnostics.some(
        (event) =>
          event.requestId === syntheticComponentDiagnostic.requestId &&
          event.reason === "response_structure_invalid",
      ),
    };
    assert.ok(
      Object.values(report.success).every(Boolean),
      "simulated A/B acceptance failed",
    );
  } catch (error) {
    primaryFailure = safeConsoleMessage(error.message || "simulation_failure");
  } finally {
    if (started) {
      stopCalls++;
      simulatedState = "stopped";
    }
    report.shutdown = {
      stopCalls,
      stateAfterStop: simulatedState,
      getConfirmedStopped: simulatedState === "stopped" && started,
    };
    report.failure = primaryFailure;
    report.elapsedMs = Date.now() - Date.parse(startedAt);
    report.redaction = {
      rawHeadersStored: false,
      requestBodiesStored: false,
      queryStringsStored: false,
      harWritten: false,
      syntheticSecretsAbsent: true,
    };
    for (const browser of [browserA, browserB]) {
      if (browser) await browser.close().catch(() => {});
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (wss) await new Promise((resolve) => wss.close(resolve));
    fs.rmSync(tls.directory, { recursive: true, force: true });
  }

  const serialized = JSON.stringify(report);
  for (const secret of [
    fixturePassword,
    fixtureCookie,
    fixtureKey,
    opaquePreviewId,
    previewUrl,
  ]) {
    if (secret && serialized.includes(secret))
      report.redaction.syntheticSecretsAbsent = false;
  }
  const assertions = {
    noSyntheticSecretLeak: report.redaction.syntheticSecretsAbsent,
    stopGetConfirmed: report.shutdown.getConfirmedStopped,
    exactlyOneStop: report.shutdown.stopCalls === 1,
  };
  report.assertions = assertions;

  const reportPath = path.join(
    os.tmpdir(),
    `openlabs-ab-simulation-${Date.now()}.json`,
  );
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", {
    mode: 0o600,
  });
  const persistedReport = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.ok(
    persistedReport.cases.A_iframe.componentDiagnostics.some(
      (event) =>
        event.requestId === "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" &&
        event.reason === "response_structure_invalid",
    ),
    "component diagnostic was not persisted",
  );
  assert.equal(fs.statSync(reportPath).mode & 0o777, 0o600);
  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  if (
    Object.values(assertions).some((value) => !value) ||
    (primaryFailure && !faultAfterOpen)
  )
    process.exitCode = 1;
}

function runAdmin(action) {
  const started = Date.now();
  const child = spawnSync("python3", [ADMIN, action], {
    encoding: "utf8",
    stdio: ["inherit", "pipe", "inherit"],
    timeout: 60_000,
  });
  const output = child.stdout || "";
  const snapshots = output
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return {
    code: child.status,
    durationMs: Date.now() - started,
    snapshots,
    confirmed: output.includes("STOP_CONFIRMED"),
    unconfirmed: output.includes("STOP_UNCONFIRMED"),
  };
}

function createPrompt() {
  return readline.createInterface({ input: stdin, output: stdout });
}

async function waitForUser(rl, message) {
  await rl.question(`${message}\nPress Enter when ready. `);
}

function realReportPath() {
  return path.join(os.tmpdir(), `openlabs-ab-real-${Date.now()}.json`);
}

async function realRun(origin) {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error(
      "real mode requires an interactive terminal for hidden-token prompts",
    );
  }
  const parsedOrigin = new URL(origin);
  assert.equal(parsedOrigin.protocol, "https:", "Preview origin must be HTTPS");
  assert.equal(
    parsedOrigin.origin,
    origin,
    "Pass an exact origin without a path",
  );

  const startedAt = new Date().toISOString();
  const report = {
    mode: "real-openlabs-ab",
    startedAt,
    sandboxPreflight: null,
    browserSessions: {
      A: "fresh visible Chrome process",
      B: "fresh visible Chrome process",
    },
    A_iframe: {
      requests: [],
      websocket: [],
      consoleErrors: [],
      componentDiagnostics: [],
    },
    B_direct: {
      requests: [],
      websocket: [],
      consoleErrors: [],
      componentDiagnostics: [],
    },
    phases: [],
    terminal: null,
    shutdown: null,
  };
  const allowedHosts = new Set([parsedOrigin.host]);
  const originLabels = new Map([
    [parsedOrigin.host, "whiteboard-preview-origin"],
    ["vercel.com", "vercel-sso-origin"],
    ["*.vercel.com", "vercel-sso-origin"],
    ["*", "external-origin"],
  ]);
  let browserA;
  let browserB;
  let pageA;
  let pageB;
  let captureA;
  let captureB;
  let rl = createPrompt();
  let t0 = null;
  let stopped = false;
  let deadlineTimer;
  let autoStopPromise;
  let previewUrl = null;
  let previewOrigin = null;
  const persist = () => {
    for (const [key, capture] of [
      ["A_iframe", captureA],
      ["B_direct", captureB],
    ]) {
      if (!capture) continue;
      report[key].requests = capture.requests;
      report[key].blockedCookieReasons = capture.cdpRows;
      report[key].websocket = capture.wsRows;
      report[key].consoleErrors = capture.consoleErrors;
      report[key].componentDiagnostics = capture.componentDiagnostics;
    }
    const reportPath = realReportPath();
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", {
      mode: 0o600,
    });
    return reportPath;
  };
  const stop = async (reason) => {
    if (stopped) return report.shutdown;
    stopped = true;
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (rl) {
      rl.close();
      rl = null;
    }
    process.stderr.write(
      `\nStopping pinned sandbox (${reason}). Enter Lab Token at the hidden prompt.\n`,
    );
    const result = runAdmin("stop");
    report.shutdown = {
      reason,
      elapsedMs: t0 ? Date.now() - t0 : null,
      getConfirmedStopped: result.confirmed,
      unconfirmed: result.unconfirmed,
      snapshot: result.snapshots.at(-1) || null,
    };
    report.reportPath = persist();
    await Promise.all(
      [browserA, browserB]
        .filter(Boolean)
        .map((browser) => browser.close().catch(() => {})),
    );
    return report.shutdown;
  };

  try {
    browserA = await launchFreshChrome({ headless: false });
    browserB = await launchFreshChrome({ headless: false });
    const contextA = await browserA.newContext();
    const contextB = await browserB.newContext();
    pageA = await contextA.newPage();
    pageB = await contextB.newPage();
    captureA = createCapture(pageA, contextA, allowedHosts, originLabels);
    captureB = createCapture(pageB, contextB, allowedHosts, originLabels);
    await Promise.all([captureA.ready, captureB.ready]);
    await pageA.goto(origin, { waitUntil: "domcontentloaded" });
    await waitForUser(
      rl,
      "Chrome A 已打开 Preview。请完成 Vercel SSO 并返回白板。请勿在终端粘贴凭证；如需添加 VS Code 元素，可在白板中操作。",
    );
    let accessCookies = await contextA.cookies(origin);
    if (
      !accessCookies.some(
        (cookie) => cookie.name === "__Host-ai-builder-editor",
      )
    ) {
      await pageA.goto(`${origin}/api/vscode/session?access=1`, {
        waitUntil: "domcontentloaded",
      });
      await waitForUser(
        rl,
        "请在 Chrome A 的访问授权页面手动提交访问密钥；看到授权成功后按 Enter。密钥不要复制到终端或聊天。 ",
      );
      await pageA.goto(origin, { waitUntil: "domcontentloaded" });
      accessCookies = await contextA.cookies(origin);
      if (
        !accessCookies.some(
          (cookie) => cookie.name === "__Host-ai-builder-editor",
        )
      ) {
        throw new Error("application access cookie was not accepted");
      }
    }
    report.appAccessCookieAccepted = accessCookies.some(
      (cookie) => cookie.name === "__Host-ai-builder-editor",
    );
    process.stderr.write(
      "Whiteboard A: ensure one VS Code element exists. The runner is waiting for its embed.\n",
    );
    await pageA
      .locator('[data-testid="vscode-embed"]')
      .waitFor({ timeout: 180_000 });
    await pageA
      .getByRole("button", { name: "启动并连接编辑器" })
      .waitFor({ timeout: 180_000 });
    rl.close();
    rl = null;
    process.stderr.write(
      "Preflight immediately before OpenLabs restore. Enter Lab Token at the hidden prompt.\n",
    );
    const beforeOpen = runAdmin("status");
    const beforeSnapshot = beforeOpen.snapshots.at(-1);
    if (
      beforeOpen.code !== 0 ||
      !beforeSnapshot ||
      beforeSnapshot.createdAt !== EXPECTED_CREATED_AT ||
      beforeSnapshot.state !== "stopped" ||
      !Number.isInteger(beforeSnapshot.remainingSeconds) ||
      beforeSnapshot.remainingSeconds < 15 * 60
    ) {
      throw new Error("pinned sandbox pre-open check failed");
    }
    report.sandboxPreflight = beforeSnapshot;
    report.phases.push({
      name: "pinned-preflight",
      durationMs: beforeOpen.durationMs,
      state: beforeSnapshot.state,
    });

    rl = createPrompt();
    t0 = Date.now();
    report.T0 = new Date(t0).toISOString();
    report.phases.push({ name: "experiment-start", at: report.T0 });
    deadlineTimer = setTimeout(() => {
      autoStopPromise = stop("10-minute safety deadline");
    }, HARD_STOP_MS);
    const openResponsePromise = pageA.waitForResponse(
      (response) =>
        response.url().startsWith(`${origin}/api/vscode/session`) &&
        response.request().method() === "POST",
      { timeout: 300_000 },
    );
    await pageA.getByRole("button", { name: "启动并连接编辑器" }).click();
    const openResponse = await openResponsePromise;
    const openRow = captureA.requests.find(
      (row) => row.path === "/api/vscode/session" && row.method === "POST",
    );
    report.openSession = {
      status: openResponse.status(),
      request: openRow || null,
    };
    if (openResponse.status() !== 200) {
      const errorBody = await openResponse.json().catch(() => ({}));
      const allowedErrors = new Set([
        "access_required",
        "access_denied",
        "invalid_request",
        "session_unavailable",
      ]);
      report.openSession.error = allowedErrors.has(errorBody.error)
        ? errorBody.error
        : "unclassified";
      throw new Error(
        `open session returned ${openResponse.status()} (${
          report.openSession.error
        })`,
      );
    }
    const payload = await openResponse.json();
    previewUrl = payload.previewUrl;
    if (payload.provider !== "openlabs")
      throw new Error("Preview provider was not OpenLabs");
    previewOrigin = new URL(previewUrl).origin;
    allowedHosts.add(new URL(previewUrl).host);
    originLabels.set(new URL(previewUrl).host, "openlabs-preview-origin");
    if (new URL(previewUrl).protocol !== "https:")
      throw new Error("preview URL was not HTTPS");
    report.openSession.provider = payload.provider;
    report.openSession.expiresAt = payload.expiresAt;
    report.openSession.previewOrigin = "openlabs-preview-origin";
    report.openSession.samePreviewUrlUsedForAandB = true;
    report.phases.push({
      name: "session-opened",
      at: new Date().toISOString(),
      durationMs: Date.now() - t0,
    });

    const iframe = pageA.locator('iframe[data-testid="vscode-preview-iframe"]');
    await iframe.waitFor({ timeout: 120_000 });
    const editorFrameA = pageA.frameLocator(
      'iframe[data-testid="vscode-preview-iframe"]',
    );
    process.stderr.write(
      "A: enter the existing code-server password in Chrome A. The script will not read the field.\n",
    );
    await editorFrameA
      .locator(".monaco-workbench")
      .waitFor({ timeout: 180_000 });
    report.A_iframe.loginCompleted = true;
    report.A_iframe.loginPostStatus =
      captureA.requests.find(
        (row) => row.method === "POST" && /login/i.test(row.path),
      )?.status ?? null;
    report.A_iframe.editorReadyAt = new Date().toISOString();
    report.phases.push({
      name: "iframe-workbench-ready",
      durationMs: Date.now() - t0,
    });
    report.A_iframe.cookies = await captureA.acceptedCookies(previewOrigin);
    report.A_iframe.requests = captureA.requests;
    report.A_iframe.blockedCookieReasons = captureA.cdpRows;
    report.A_iframe.websocket = captureA.wsRows;
    report.A_iframe.consoleErrors = captureA.consoleErrors;
    report.A_iframe.componentDiagnostics = captureA.componentDiagnostics;

    await pageB.goto(previewUrl, { waitUntil: "domcontentloaded" });
    process.stderr.write(
      "B: enter the same existing code-server password in Chrome B. The URL is never written to evidence.\n",
    );
    await pageB.locator('input[type="password"]').waitFor({ timeout: 120_000 });
    await pageB
      .locator('input[type="password"]')
      .evaluate((element) => element.focus());
    await waitForUser(
      rl,
      "请在 Chrome B 的登录页面手动输入密码并提交；看到完整工作台后按 Enter。",
    );
    await pageB.locator(".monaco-workbench").waitFor({ timeout: 180_000 });
    report.B_direct.loginCompleted = true;
    report.B_direct.loginPostStatus =
      captureB.requests.find(
        (row) => row.method === "POST" && /login/i.test(row.path),
      )?.status ?? null;
    report.B_direct.editorReadyAt = new Date().toISOString();
    report.phases.push({
      name: "direct-workbench-ready",
      durationMs: Date.now() - t0,
    });
    report.B_direct.cookies = await captureB.acceptedCookies(previewOrigin);
    report.B_direct.requests = captureB.requests;
    report.B_direct.blockedCookieReasons = captureB.cdpRows;
    report.B_direct.websocket = captureB.wsRows;
    report.B_direct.consoleErrors = captureB.consoleErrors;
    report.B_direct.componentDiagnostics = captureB.componentDiagnostics;

    process.stderr.write(
      "A: open Terminal > New Terminal. The runner will send only `python3 hello.py` and read the expected output line.\n",
    );
    await waitForUser(
      rl,
      "请在 Chrome A 的工作台打开集成终端并等待提示符，然后按 Enter。",
    );
    const editorFrame = pageA.frames().find((frame) => {
      try {
        return new URL(frame.url()).origin === previewOrigin;
      } catch {
        return false;
      }
    });
    if (!editorFrame) throw new Error("could not identify the editor frame");
    const terminalInput = editorFrame.locator(".xterm-helper-textarea").last();
    await terminalInput.waitFor({ timeout: 15_000 });
    await terminalInput.click();
    await terminalInput.pressSequentially(
      'python3 hello.py; printf "\\n__L1_EXIT:%s__\\n" "$?"',
    );
    await terminalInput.press("Enter");
    const terminalScreen = editorFrame.locator(".xterm-screen");
    await terminalScreen
      .getByText(/__L1_EXIT:[0-9]+__/)
      .waitFor({ timeout: 30_000 });
    const text = await terminalScreen.innerText();
    report.terminal = {
      command: "python3 hello.py",
      expectedOutputObserved: text.includes("hello from rebuilt OpenLabs"),
      exitCode: Number(text.match(/__L1_EXIT:([0-9]+)__/)[1]),
    };
    if (
      !report.terminal.expectedOutputObserved ||
      report.terminal.exitCode !== 0
    ) {
      throw new Error("python terminal acceptance failed");
    }
    report.phases.push({
      name: "python-hello-complete",
      durationMs: Date.now() - t0,
    });
    report.A_iframe.requests = captureA.requests;
    report.A_iframe.websocket = captureA.wsRows;
    report.B_direct.requests = captureB.requests;
    report.B_direct.websocket = captureB.wsRows;
    report.acceptance = {
      iframeLogin:
        report.A_iframe.loginCompleted &&
        report.A_iframe.loginPostStatus >= 200 &&
        report.A_iframe.loginPostStatus < 400,
      directLogin:
        report.B_direct.loginCompleted &&
        report.B_direct.loginPostStatus >= 200 &&
        report.B_direct.loginPostStatus < 400,
      iframeWebSocket101: report.A_iframe.websocket.some(
        (row) => row.handshakeStatus === 101,
      ),
      directWebSocket101: report.B_direct.websocket.some(
        (row) => row.handshakeStatus === 101,
      ),
      pythonHello:
        report.terminal.expectedOutputObserved &&
        report.terminal.exitCode === 0,
    };
    if (!Object.values(report.acceptance).every(Boolean)) {
      report.failure = "one_or_more_acceptance_checks_failed";
    }
    report.elapsedMs = Date.now() - t0;
    await stop("A/B checks completed");
  } catch (error) {
    report.failure = safeConsoleMessage(
      error.message || "experiment_failed",
      originLabels,
    );
    for (const [key, capture] of [
      ["A_iframe", captureA],
      ["B_direct", captureB],
    ]) {
      if (!capture) continue;
      report[key].requests = capture.requests;
      report[key].blockedCookieReasons = capture.cdpRows;
      report[key].websocket = capture.wsRows;
      report[key].consoleErrors = capture.consoleErrors;
      report[key].componentDiagnostics = capture.componentDiagnostics;
      report[key].loginPostStatus =
        capture.requests.find(
          (row) => row.method === "POST" && /login/i.test(row.path),
        )?.status ?? null;
      if (previewOrigin)
        report[key].cookies = await capture
          .acceptedCookies(previewOrigin)
          .catch(() => []);
    }
    report.elapsedMs = t0 ? Date.now() - t0 : null;
    if (t0 && !stopped) await stop("failure or interruption");
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (autoStopPromise) await autoStopPromise;
    if (!stopped && t0) await stop("finalizer");
    if (captureA) await captureA.close().catch(() => {});
    if (captureB) await captureB.close().catch(() => {});
    if (browserA) await browserA.close().catch(() => {});
    if (browserB) await browserB.close().catch(() => {});
    if (rl) rl.close();
  }
  const reportPath = report.reportPath || persist();
  console.log(
    JSON.stringify(
      {
        ...report,
        reportPath,
        previewUrlPersisted: false,
        rawHeadersPersisted: false,
        harWritten: false,
      },
      null,
      2,
    ),
  );
}

async function managedRun(origin, stateDir, localPreflight = false) {
  const directory = path.resolve(stateDir);
  const reportPath = path.join(os.tmpdir(), `openlabs-managed-browser-${Date.now()}.json`);
  const report = { mode: "controller-managed", lifecycleRequestsByRunner: 0, componentDiagnostics: [], failure: null };
  report.localPreflightOnly = localPreflight;
  let browser;
  let capture;
  const persist = () => {
    if (capture) {
      report.componentDiagnostics = capture.componentDiagnostics;
      report.requests = capture.requests;
      report.websocket = capture.wsRows;
    }
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  };
  const interval = setInterval(persist, 1000);
  try {
    browser = await launchFreshChrome({ headless: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    const host = new URL(origin).host;
    capture = createCapture(page, context, new Set([host]), new Map([[host, "whiteboard-origin"], ["*", "external-origin"]]));
    await capture.ready;
    await page.goto(origin + "/api/vscode/session?access=1", { waitUntil: "domcontentloaded" });
    if (localPreflight) {
      let accessKey = fs.readFileSync(0, "utf8").trim();
      assert.match(accessKey, /^[a-f0-9]{64}$/);
      await page.getByLabel("访问密钥").fill(accessKey);
      await page.getByRole("button", { name: "授权", exact: true }).click();
      accessKey = "";
    }
    process.stderr.write("Complete application authorization in this Chrome window. Waiting for server confirmation before sandbox startup.\n");
    await page.getByRole("heading", { name: "编辑器访问已授权" }).waitFor({ timeout: 600000 });
    const authorization = await page.goto(origin + "/api/vscode/session?access=status", { waitUntil: "domcontentloaded" });
    assert.equal(authorization.status(), 200);
    assert.deepEqual(await authorization.json(), { authorized: true });
    report.applicationAuthorizationConfirmed = true;
    report.phase = "local_element_creation";
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const toolbar = page.getByTestId("toolbar-vscode");
    await toolbar.waitFor({ timeout: 60000 });
    const embeds = page.getByTestId("vscode-embed");
    report.beforeCreation = {
      toolbarVisible: await toolbar.isVisible(),
      embedCount: await embeds.count(),
    };
    if (await embeds.count() === 0) {
      const response = page.waitForResponse((res) =>
        new URL(res.url()).pathname === "/api/vscode/session" &&
        res.request().method() === "POST",
      );
      await toolbar.click();
      report.preflightSessionStatus = (await response).status();
    }
    await embeds.waitFor({ timeout: 10000 });
    assert.equal(await embeds.count(), 1);
    await page.waitForFunction(() => {
      const elements = JSON.parse(localStorage.getItem("excalidraw") || "[]");
      return elements.some((element) => element.customData?.aiBuilderVscode === true);
    });
    report.afterCreation = {
      embedCount: await embeds.count(),
      iframeCount: await page.getByTestId("vscode-preview-iframe").count(),
      statusText: await embeds.innerText(),
      sceneSaved: true,
    };
    if (localPreflight) {
      report.screenshotPath = reportPath.replace(/\.json$/, ".png");
      await page.screenshot({ path: report.screenshotPath });
      fs.chmodSync(report.screenshotPath, 0o600);
      report.domPath = reportPath.replace(/\.json$/, ".html");
      fs.writeFileSync(report.domPath, await embeds.evaluate((node) => node.outerHTML), { mode: 0o600 });
    }
    report.phase = "waiting_local_restart";
    fs.writeFileSync(path.join(directory, "browser-authorized.json"), JSON.stringify({ authorized: true }), { mode: 0o600 });
    while (!fs.existsSync(path.join(directory, "browser-auth-recheck"))) {
      if (fs.existsSync(path.join(directory, "stop.request"))) throw new Error("controller_stopped_before_auth_recheck");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const restartedAuthorization = await page.goto(origin + "/api/vscode/session?access=status", { waitUntil: "domcontentloaded" });
    assert.equal(restartedAuthorization.status(), 200);
    assert.deepEqual(await restartedAuthorization.json(), { authorized: true });
    report.applicationAuthorizationSurvivedRestart = true;
    if (localPreflight) {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await embeds.waitFor({ timeout: 60000 });
      report.elementRecognizedAfterRestart = await embeds.count() === 1;
      assert.equal(report.elementRecognizedAfterRestart, true);
      report.phase = "local_preflight_passed";
      fs.writeFileSync(path.join(directory, "browser-restart-authorized"), "", { mode: 0o600 });
      return;
    }
    fs.writeFileSync(path.join(directory, "browser-restart-authorized"), "", { mode: 0o600 });
    while (!fs.existsSync(path.join(directory, "browser-services-ready"))) {
      if (fs.existsSync(path.join(directory, "stop.request"))) throw new Error("controller_stopped_before_ready");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const marker = JSON.parse(fs.readFileSync(path.join(directory, "watchdog.json"), "utf8"));
    assert.equal(marker.detached, true);
    process.kill(marker.pid, 0);
    const runningAuthorization = await page.goto(origin + "/api/vscode/session?access=status", { waitUntil: "domcontentloaded" });
    assert.equal(runningAuthorization.status(), 200);
    report.applicationAuthorizationConfirmedOnRunningServices = true;
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    process.stderr.write("Chrome: complete application authorization and create one VS Code element. Browser evidence is saved automatically.\n");
    await page.locator('[data-testid="vscode-embed"]').waitFor({ timeout: 180000 });
    const open = page.getByRole("button", { name: "启动并连接编辑器" });
    if (await open.isVisible()) {
      throw new Error("controller_session_not_ready_no_browser_open_sent");
    }
    await Promise.race([
      page.locator('iframe[data-testid="vscode-preview-iframe"]').waitFor({ timeout: 60000 }),
      page.waitForFunction(() => document.querySelector('[data-testid="vscode-embed"]')?.textContent?.includes("服务暂不可用"), { timeout: 60000 }).then(() => { throw new Error("component_session_rejected"); }),
    ]);
    const frame = page.frameLocator('iframe[data-testid="vscode-preview-iframe"]');
    const iframeBox = await page.getByTestId("vscode-preview-iframe").boundingBox();
    if (iframeBox) await page.mouse.dblclick(iframeBox.x + iframeBox.width / 2, iframeBox.y + iframeBox.height / 2);
    const requestPassword = async (name) => {
      fs.writeFileSync(path.join(directory, name + ".request"), "", { mode: 0o600 });
      while (!fs.existsSync(path.join(directory, name + ".done"))) {
        if (fs.existsSync(path.join(directory, "stop.request"))) throw new Error("controller_shutdown_requested");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await page.bringToFront();
    };
    report.phase = "gateway_login";
    await frame.locator('input[type="password"], .monaco-workbench').first().waitFor({ timeout: 60000 });
    if (await frame.locator('form[action="/_gateway/login"]').isVisible()) {
      report.gatewayLoginFormObservedAt = Date.now();
      await requestPassword("copy-gateway-password");
      process.stderr.write("Paste the gateway password from the clipboard into Gateway access password and click Continue.\n");
      await frame.locator('form[action="/_gateway/login"]').waitFor({ state: "detached", timeout: 480000 });
      report.gatewayLoginCompleted = true;
      report.gatewayLoginCompletedAt = Date.now();
    }
    report.phase = "code_server_login";
    await frame.locator('input[type="password"], .monaco-workbench').first().waitFor({ timeout: 60000 });
    if (await frame.locator('input[type="password"]').isVisible()) {
      report.codeServerLoginFormObservedAt = Date.now();
      await requestPassword("copy-code-server-password");
      process.stderr.write("Paste the existing code-server password from the clipboard and submit its login form.\n");
    }
    await frame.locator(".monaco-workbench").waitFor({ timeout: 480000 });
    report.editorLoaded = true;
    report.phase = "python_terminal";
    await page.bringToFront();
    fs.writeFileSync(path.join(directory, "open-terminal.request"), "", { mode: 0o600 });
    process.stderr.write("Chrome: open the integrated terminal to run hello.py.\n");
    const terminal = frame.locator(".xterm-helper-textarea").last();
    report.operation = "terminal_ready";
    await terminal.waitFor({ timeout: 60000 });
    report.operation = "terminal_type_hello";
    // A fresh private directory makes file creation observable and leaves the
    // existing workspace hello.py untouched. Xterm consumes keyboard events.
    const testDirectory = `l1-acceptance-${crypto.randomBytes(6).toString("hex")}`;
    const testFile = `${testDirectory}/hello.py`;
    const sendTerminal = async (input, command) => {
      await input.pressSequentially(command);
      await input.press("Enter");
    };
    await sendTerminal(terminal, "echo EDITOR_READY");
    await frame.locator(".xterm-screen").getByText("EDITOR_READY", { exact: true }).waitFor({ timeout: 30000 });
    if (typeof report.openClickedAt === "number") report.clickToTerminalReadyMs = Date.now() - report.openClickedAt;
    await sendTerminal(terminal, `mkdir -m 700 ${testDirectory} && printf '%s\\n' 'print("hello from rebuilt OpenLabs")' > ${testFile} && python3 ${testFile}`);
    report.operation = "observe_python_output";
    await frame.locator(".xterm-screen").getByText("hello from rebuilt OpenLabs", { exact: true }).waitFor({ timeout: 30000 });
    report.pythonOutputObserved = true;
    if (typeof report.openClickedAt === "number") report.clickToPythonOutputMs = Date.now() - report.openClickedAt;
    const fileDigest = async () => {
      const input = frame.locator(".xterm-helper-textarea").last();
      await input.waitFor({ timeout: 30000 });
      await sendTerminal(input, `sha256sum ${testFile}`);
      const pattern = new RegExp(`([a-f0-9]{64})\\s+${testDirectory}/hello\\.py`);
      await frame.locator(".xterm-screen").getByText(pattern).waitFor({ timeout: 30000 });
      const match = (await frame.locator(".xterm-screen").innerText()).match(pattern);
      assert.ok(match);
      return match[1];
    };
    const beforeReload = await fileDigest();
    const expectedDigest = crypto.createHash("sha256").update('print("hello from rebuilt OpenLabs")\n').digest("hex");
    assert.equal(beforeReload, expectedDigest);
    report.newHelloFileSaved = true;
    report.newHelloFileSHA256 = beforeReload;
    report.operation = "ctrl_c";
    await sendTerminal(terminal, "python3 -u -c \"import time; print('__L1_RUNNING__'); time.sleep(300)\"; printf '\\n__L1_INTERRUPTED:%s__\\n' \"$?\"");
    await frame.locator(".xterm-screen").getByText("__L1_RUNNING__", { exact: true }).waitFor({ timeout: 30000 });
    await terminal.press("Control+c");
    await frame.locator(".xterm-screen").getByText(/__L1_INTERRUPTED:(130|1)__/).waitFor({ timeout: 30000 });
    report.ctrlCConfirmed = true;
    report.operation = "drag_resize";
    await page.keyboard.press("Escape");
    await page.bringToFront();
    const beforeDrag = await page.getByTestId("vscode-embed").boundingBox();
    fs.writeFileSync(path.join(directory, "drag-element.request"), "", { mode: 0o600 });
    await page.waitForFunction((before) => {
      const box = document.querySelector('[data-testid="vscode-embed"]')?.getBoundingClientRect();
      return box && (Math.abs(box.x - before.x) > 10 || Math.abs(box.y - before.y) > 10);
    }, beforeDrag, { timeout: 90000 });
    report.dragConfirmed = true;
    const beforeResize = await page.getByTestId("vscode-embed").boundingBox();
    fs.writeFileSync(path.join(directory, "resize-element.request"), "", { mode: 0o600 });
    await page.waitForFunction((before) => {
      const box = document.querySelector('[data-testid="vscode-embed"]')?.getBoundingClientRect();
      return box && (Math.abs(box.width - before.width) > 10 || Math.abs(box.height - before.height) > 10);
    }, beforeResize, { timeout: 90000 });
    report.resizeConfirmed = true;
    report.operation = "reload_persistence";
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("vscode-embed").waitFor({ timeout: 30000 });
    await frame.locator(".monaco-workbench").waitFor({ timeout: 60000 });
    report.elementRetainedAfterReload = await page.getByTestId("vscode-embed").count() === 1;
    report.fileRetainedAfterReload = await fileDigest() === beforeReload;
    assert.equal(report.fileRetainedAfterReload, true);
    report.editorWebSocket101 = capture.wsRows.some((row) => row.origin !== "whiteboard-origin" && row.handshakeStatus === 101);
    assert.equal(report.editorWebSocket101, true);
  } catch (error) {
    report.automationException = {
      name: error instanceof Error ? error.name : "unknown",
      message: safeConsoleMessage(error instanceof Error ? error.message : "automation_failed", new Map([["*", "redacted-origin"]])),
      operation: report.operation || report.phase || "browser_setup",
    };
    const editorSocketHealthy = capture?.wsRows.some((row) => row.origin !== "whiteboard-origin" && row.handshakeStatus === 101 && !row.closed && !row.frameError);
    const page = browser?.contexts()[0]?.pages()[0];
    const workbenchVisible = report.editorLoaded && page && await page.frameLocator('iframe[data-testid="vscode-preview-iframe"]').locator(".monaco-workbench").isVisible().catch(() => false);
    if (!localPreflight && workbenchVisible && editorSocketHealthy && !fs.existsSync(path.join(directory, "stop.request"))) {
      report.phase = "manual_functional_acceptance";
      report.automationFailed = true;
      await page.bringToFront();
      fs.writeFileSync(path.join(directory, "manual-acceptance.request"), "", { mode: 0o600 });
      persist();
      let screenshotNumber = 0;
      while (fs.existsSync(directory) && !fs.existsSync(path.join(directory, "stop.request"))) {
        const evidenceRequest = path.join(directory, "manual-evidence.request");
        if (fs.existsSync(evidenceRequest)) {
          fs.unlinkSync(evidenceRequest);
          const target = reportPath.replace(/\.json$/, `-manual-${++screenshotNumber}.png`);
          await page.getByTestId("vscode-embed").screenshot({ path: target });
          fs.chmodSync(target, 0o600);
          (report.manualScreenshots ||= []).push(target);
        }
        const completion = path.join(directory, "manual-complete.json");
        if (fs.existsSync(completion)) {
          const receipt = JSON.parse(fs.readFileSync(completion, "utf8"));
          report.manualResults = Object.fromEntries(["python", "ctrlC", "filePersistence", "drag", "resize"].map((key) => [key, receipt[key] === true]));
          report.manualResultsSource = "user-confirmed product acceptance";
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!report.manualResults || !Object.values(report.manualResults).every(Boolean)) {
        report.failure = "manual_acceptance_incomplete";
        process.exitCode = 1;
      }
    } else {
      report.failure = "browser_acceptance_failed_see_component_diagnostics";
      process.exitCode = 1;
    }
  } finally {
    clearInterval(interval);
    persist();
    fs.writeFileSync(path.join(directory, "stop.request"), "", { mode: 0o600 });
    if (capture) await capture.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    console.log(JSON.stringify({ browserReportPath: reportPath, lifecycleRequestsByRunner: 0 }));
  }
}

// Only the timing path, independent of the full functional acceptance suite.
async function coldStartOnly(origin, stateDir, profileDir) {
  const directory = path.resolve(stateDir);
  const profile = path.resolve(profileDir);
  assert.equal(origin, "https://excalidraw-git-deliver-l1-course-native-zero-cost-unbelievable1.vercel.app");
  assert.ok(profile.startsWith("/private/tmp/l1-cold-browser-"));
  assert.ok(fs.existsSync(path.join(profile, ".l1-dedicated-profile")));
  const report = { mode: "cold-start-only", lifecycleRequestsByRunner: 0, phase: "preflight" };
  const reportPath = path.join(directory, "cold-browser-result.json");
  const persist = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  const scope = `openlabs:${EXPECTED_CREATED_AT}`;
  let context, capture, armed = false;
  let editorPassword = scopedPassword("code-server-password", scope);
  const signal = (name) => fs.writeFileSync(path.join(directory, name), "", { mode: 0o600 });
  async function waitFile(name, timeout) {
    const end = Date.now() + timeout;
    while (!fs.existsSync(path.join(directory, name))) {
      if (Date.now() >= end || fs.existsSync(path.join(directory, "finish.request"))) throw new Error("controller_wait_ended");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: false, timeout: 15000 });
    const page = context.pages()[0] || await context.newPage();
    const initialAccess = await page.goto(origin + "/api/vscode/session?access=status", { waitUntil: "domcontentloaded" });
    // The user must complete official SSO in the dedicated ordinary Chrome profile first.
    const authorized = initialAccess?.status() === 200 && new URL(page.url()).origin === origin && (await initialAccess.json().catch(() => ({}))).authorized === true;
    if (!authorized) {
      await page.goto(origin + "/api/vscode/session?access=1", { waitUntil: "domcontentloaded" });
      const field = page.getByLabel("访问密钥");
      if (!(await field.isVisible())) throw new Error("official_sso_required");
      let access = scopedPassword("board-access-key", origin);
      if (!access) throw new Error("board_credential_unavailable");
      try { await field.fill(access); await page.getByRole("button", { name: "授权", exact: true }).click(); } catch { throw new Error("board_authorization_failed"); } finally { access = ""; }
      await page.getByRole("heading", { name: "编辑器访问已授权" }).waitFor({ timeout: 10000 });
      const check = await page.goto(origin + "/api/vscode/session?access=status", { waitUntil: "domcontentloaded" });
      if (check.status() !== 200 || (await check.json()).authorized !== true) throw new Error("board_authorization_unconfirmed");
    }
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    const toolbar = page.getByTestId("toolbar-vscode");
    await toolbar.waitFor({ timeout: 60000 });
    assert.equal(await page.getByTestId("vscode-embed").count(), 0, "dedicated_board_not_blank");
    report.preflightAuthorized = true; report.phase = "waiting_preview"; persist();
    fs.writeFileSync(path.join(directory, "ordinary-browser-preflight.json"), JSON.stringify({ authorized: true, elementCount: 0, codeServerCredentialPrepared: !!editorPassword, observedAt: new Date().toISOString() }), { mode: 0o600 });
    await waitFile("browser-services-ready", 600000);
    armed = true;
    const run = JSON.parse(fs.readFileSync(path.join(directory, "result.json"), "utf8"));
    const marker = JSON.parse(fs.readFileSync(path.join(directory, "watchdog.json"), "utf8"));
    assert.equal(marker.detached, true); process.kill(marker.pid, 0);
    assert.equal(run.initialSandbox.createdAt, EXPECTED_CREATED_AT); assert.equal(run.initialSandbox.state, "stopped");
    assert.match(run.runId, /^[a-f0-9]{32}$/); assert.ok(Date.parse(run.stopAt) > Date.now());
    await page.reload({ waitUntil: "domcontentloaded" });
    await toolbar.waitFor({ timeout: 10000 });
    assert.equal(await page.getByTestId("vscode-embed").count(), 0);
    const host = new URL(origin).host;
    capture = createCapture(page, context, new Set([host]), new Map([[host, "whiteboard-origin"], ["*", "external-origin"]]));
    await capture.ready;
    let openCount = 0;
    page.on("request", req => {
      if (new URL(req.url()).pathname === "/api/vscode/session" && req.method() === "POST" && req.postDataJSON()?.action === "open") {
        report.openRequestCount = ++openCount;
        report.openRequestAt = Date.now();
        persist();
      }
    });
    report.phase = "open"; report.openClickedAt = Date.now(); persist();
    const [session] = await Promise.all([waitForOpenResponse(page, reason => { report.openTransportFailure = reason; }), toolbar.click()]); report.openHttpStatus = session.status(); report.openResponseAt = Date.now(); report.openRequestId = (await session.request().allHeaders())["x-vscode-session-request-id"]; assert.equal(session.status(), 200); assert.equal(openCount, 1); persist();
    const embed = page.getByTestId("vscode-preview-iframe"); await embed.waitFor({ timeout: 30000 });
    const editorOrigin = new URL(await embed.getAttribute("src")).origin; capture.allowEditorHost(new URL(editorOrigin).host);
    const frame = page.frameLocator('iframe[data-testid="vscode-preview-iframe"]');
    report.phase = "gateway_login";
    const gatewayField = frame.locator('form[action="/_local-gateway-login"] input[type="password"]');
    await gatewayField.waitFor({ timeout: 30000 }); report.gatewayFormAt = Date.now();
    signal("prepare-gateway-password.request"); await waitFile("prepare-gateway-password.done", 30000);
    let gatewayPassword = scopedPassword("gateway-password", `${scope}:run:${run.runId}`);
    report.gatewayAutomated = await submitPassword(frame, editorOrigin, "/_local-gateway-login", gatewayPassword); gatewayPassword = ""; report.gatewaySubmitAt = Date.now(); persist();
    if (report.gatewayAutomated) {
      try { await gatewayField.waitFor({ state: "detached", timeout: 5000 }); } catch { report.gatewayAutomated = false; }
    }
    if (!report.gatewayAutomated) { signal("copy-gateway-password.request"); await waitFile("copy-gateway-password.done", 30000); await page.bringToFront(); }
    await gatewayField.waitFor({ state: "detached", timeout: 120000 });
    report.phase = "code_server_login";
    const codeField = frame.locator('form input[type="password"]');
    await codeField.waitFor({ timeout: 30000 }); report.codeServerFormAt = Date.now();
    report.codeServerAutomated = await submitPassword(frame, editorOrigin, "/login", editorPassword); editorPassword = ""; report.codeServerSubmitAt = Date.now(); persist();
    if (!report.codeServerAutomated) { signal("copy-code-server-password.request"); await waitFile("copy-code-server-password.done", 30000); await page.bringToFront(); }
    if (report.codeServerAutomated) {
      try { await codeField.waitFor({ state: "detached", timeout: 5000 }); } catch { signal("copy-code-server-password.request"); await waitFile("copy-code-server-password.done", 30000); await page.bringToFront(); }
    }
    report.phase = "workbench";
    await frame.locator(".monaco-workbench").waitFor({ timeout: 120000 }); report.workbenchAt = Date.now();
    report.phase = "terminal";
    const terminal = frame.locator(".xterm-helper-textarea").last();
    if (!(await terminal.isVisible())) {
      await frame.locator(".monaco-workbench").press("Control+Shift+Backquote").catch(() => {});
      try { await terminal.waitFor({ timeout: 2000 }); } catch {
        try {
          await frame.locator(".monaco-workbench").press("Meta+Shift+p");
          const quickInput = frame.locator(".quick-input-widget input").first();
          await quickInput.fill("Terminal: Create New Terminal", { timeout: 1500 });
          await quickInput.press("Enter");
          await terminal.waitFor({ timeout: 3000 });
        } catch { signal("open-terminal.request"); }
      }
    }
    await terminal.waitFor({ timeout: 60000 }); report.terminalInputAt = Date.now();
    const echoMarker = `L1_ECHO_${crypto.randomBytes(4).toString("hex")}`;
    await terminal.pressSequentially(`echo EDITOR_READY; echo ${echoMarker}`); await terminal.press("Enter");
    await frame.locator(".xterm-screen").getByText(echoMarker, { exact: true }).waitFor({ timeout: 30000 });
    assert.ok(await frame.locator(".xterm-screen").getByText("EDITOR_READY", { exact: true }).count());
    report.terminalEchoAt = Date.now(); report.clickToTerminalReadyMs = report.terminalEchoAt - report.openClickedAt; report.openRequestCount = openCount; report.phase = "completed";
  } catch {
    report.failure = "cold_start_failed_at_" + report.phase;
    process.exitCode = 1;
  } finally {
    editorPassword = "";
    if (capture) { report.requests = capture.requests; report.websocket = capture.wsRows; report.componentDiagnostics = capture.componentDiagnostics; await capture.close().catch(() => {}); }
    persist();
    if (armed) signal("finish.request");
    if (context) await context.close().catch(() => {});
    console.log(JSON.stringify({ phase: report.phase, failure: report.failure, clickToTerminalReadyMs: report.clickToTerminalReadyMs, browserReportPath: reportPath }));
  }
}

function usage() {
  console.log(`Usage:
  node scripts/deployment-feasibility/openlabs-ab-experiment.cjs --simulate [--headful] [--fault-after-open]
  node scripts/deployment-feasibility/openlabs-ab-experiment.cjs --real --origin https://<protected-preview-origin>

Real mode requires a TTY. It opens two new visible Chrome processes with fresh profiles, never attaches to an existing browser. Vercel SSO, app access grant, and code-server password entry remain manual.`);
}

(async () => {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.length === 0) return usage();
  if (args.includes("--cold-start-only")) {
    return coldStartOnly(args[args.indexOf("--origin") + 1], args[args.indexOf("--state-dir") + 1], args[args.indexOf("--profile-dir") + 1]);
  }
  if (args.includes("--managed")) {
    return managedRun(args[args.indexOf("--origin") + 1], args[args.indexOf("--state-dir") + 1], args.includes("--local-preflight"));
  }
  if (args.includes("--simulate")) {
    return simulatedRun({
      headless: !args.includes("--headful"),
      faultAfterOpen: args.includes("--fault-after-open"),
    });
  }
  if (args.includes("--real")) {
    const index = args.indexOf("--origin");
    if (index < 0 || !args[index + 1])
      throw new Error("--origin is required in real mode");
    return realRun(args[index + 1]);
  }
  usage();
})().catch((error) => {
  console.error(safeConsoleMessage(error.message || "runner_failed"));
  process.exitCode = 1;
});
