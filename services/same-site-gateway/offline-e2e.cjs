#!/usr/bin/env node
// Full browser regression for the deployable gateway, using synthetic fixtures only.
const assert = require("node:assert/strict");
const { createHash, X509Certificate } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const os = require("node:os");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../..");
const temp = mkdtempSync(path.join(os.tmpdir(), "scheme-b-deploy-e2e-"));
const secrets = {
  access: "fixture-access-password-2026",
  control: "fixture-control-secret-2026-long",
  code: "fixture-code-password-2026",
  capability: "fixture-preview-capability",
};
const createdAt = "2026-12-14T18:35:59.828644+00:00";
const diagnosticFile = path.join(temp, "gateway-diagnostic.jsonl");
const syntheticDaytonaHost = "8080-fixture-123.daytonaproxy01.net";
writeFileSync(diagnosticFile, "", { mode: 0o600 });
const browserEvents = [];
const upstreamEvents = [];
let browser;
let gatewayProcess;
let board;
let upstream;
const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
const close = (server) =>
  new Promise((resolve) => server?.close(() => resolve()));
const tlsRequest = (options, data, ca) =>
  new Promise((resolve, reject) => {
    const req = https.request({ ...options, ca }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
const tlsUpgradeStatus = (options, ca) =>
  new Promise((resolve, reject) => {
    const req = https.request({ ...options, ca });
    req.once("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.once("error", reject);
    req.end();
  });

(async () => {
  try {
    const keyFile = path.join(temp, "key.pem");
    const certFile = path.join(temp, "cert.pem");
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
        "/CN=board.l1.test",
        "-addext",
        "subjectAltName=DNS:board.l1.test,DNS:editor.l1.test,DNS:preview.l1.test",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    const cert = readFileSync(certFile);
    const key = readFileSync(keyFile);
    const pin = createHash("sha256")
      .update(
        new X509Certificate(cert).publicKey.export({
          type: "spki",
          format: "der",
        }),
      )
      .digest("base64");
    const dnsMap = path.join(temp, "resolver.cjs");
    writeFileSync(
      dnsMap,
      `const dns=require('node:dns');const old=dns.lookup;dns.lookup=(host,opts,cb)=>{if(typeof opts==='function'){cb=opts;opts={};}if(['board.l1.test','editor.l1.test','preview.l1.test'].includes(host))return process.nextTick(cb,null,opts&&opts.all?[{address:'127.0.0.1',family:4}]:'127.0.0.1',4);return old(host,opts,cb);};`,
    );

    const leasePrefix = "/p/fixed/";
    const codeCookie = "offline-code-session";
    const ws = new (require("ws").WebSocketServer)({ noServer: true });
    upstream = https.createServer({ key, cert }, (req, res) => {
      const url = new URL(req.url, "https://preview.l1.test");
      if (
        !url.pathname.startsWith(leasePrefix) ||
        url.searchParams.get("cap") !== secrets.capability
      ) {
        res.writeHead(403);
        return res.end();
      }
      if (url.pathname === `${leasePrefix}login` && req.method === "POST") {
        let body = "";
        req.on("data", (x) => (body += x));
        req.on("end", () => {
          if (new URLSearchParams(body).get("password") !== secrets.code) {
            res.writeHead(401);
            return res.end("wrong code password");
          }
          res.writeHead(302, {
            Location: "./",
            "Set-Cookie": `code-server-session=${codeCookie}; Path=/p/fixed/; HttpOnly; SameSite=Lax`,
          });
          res.end();
        });
        return;
      }
      if (
        url.pathname === `${leasePrefix}workbench.js` &&
        req.method === "GET"
      ) {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
        });
        return res.end(
          `const s=new WebSocket('wss://'+location.host+'/ws');s.onopen=()=>s.send('fixture-ping');s.onmessage=e=>document.querySelector('#ready').dataset.ws=e.data;`,
        );
      }
      if (url.pathname === leasePrefix && req.method === "GET") {
        if (
          (req.headers.cookie ?? "").includes(
            `code-server-session=${codeCookie}`,
          )
        ) {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'self'; frame-ancestors 'none'",
          });
          return res.end(
            `<!doctype html><p id="ready">WORKBENCH_READY</p><script src="/workbench.js"></script>`,
          );
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(
          `<!doctype html><form method="post" action="login"><label>Code-server password<input name="password" type="password"></label><button>Sign in</button></form>`,
        );
      }
      res.writeHead(404);
      res.end();
    });
    upstream.on("upgrade", (req, socket, head) => {
      upstreamEvents.push({
        path: new URL(req.url, "https://preview.l1.test").pathname,
        cookie: Boolean(req.headers.cookie?.includes(codeCookie)),
      });
      ws.handleUpgrade(req, socket, head, (connection) => {
        const cookieOk = (req.headers.cookie ?? "").includes(
          `code-server-session=${codeCookie}`,
        );
        connection.on("message", (data) =>
          connection.send(cookieOk ? `echo:${data}` : "missing-cookie"),
        );
      });
    });
    const previewPort = await listen(upstream);
    const leaseUrl = `https://preview.l1.test:${previewPort}${leasePrefix}?cap=${secrets.capability}`;

    board = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        `<iframe title="editor" sandbox="allow-scripts allow-forms allow-same-origin" src="https://editor.l1.test:${gatewayPort}/"></iframe>`,
      );
    });
    const boardPort = await listen(board);
    const gatewayPort = await new Promise((resolve, reject) => {
      const net = require("node:net").createServer();
      net.once("error", reject);
      net.listen(0, "127.0.0.1", () => {
        const port = net.address().port;
        net.close(() => resolve(port));
      });
    });
    // Board server needs its iframe URL after the gateway port is reserved.
    board.removeAllListeners("request");
    board.on("request", (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        `<iframe title="editor" sandbox="allow-scripts allow-forms allow-same-origin" src="https://editor.l1.test:${gatewayPort}/"></iframe>`,
      );
    });

    const gatewayHost = `editor.l1.test:${gatewayPort}`;
    gatewayProcess = spawn(
      process.execPath,
      [path.join(__dirname, "server.mjs")],
      {
        cwd: root,
        env: {
          ...process.env,
          NODE_OPTIONS: `--require=${dnsMap}`,
          NODE_EXTRA_CA_CERTS: certFile,
          GATEWAY_BIND_HOST: "127.0.0.1",
          GATEWAY_PORT: String(gatewayPort),
          GATEWAY_PUBLIC_HOST: gatewayHost,
          GATEWAY_BOARD_ORIGIN: `https://board.l1.test:${boardPort}`,
          TLS_KEY_FILE: keyFile,
          TLS_CERT_FILE: certFile,
          GATEWAY_DIAGNOSTIC_FILE: diagnosticFile,
          OPENLABS_PREVIEW_HOSTS: `preview.l1.test,${syntheticDaytonaHost}`,
          OPENLABS_EXPECTED_SANDBOX_CREATED_AT: createdAt,
          VSCODE_GATEWAY_CONTROL_TOKEN: secrets.control,
          VSCODE_GATEWAY_ACCESS_PASSWORD: secrets.access,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let serverOutput = "";
    gatewayProcess.stdout.on("data", (chunk) => (serverOutput += chunk));
    gatewayProcess.stderr.on("data", (chunk) => (serverOutput += chunk));
    const readyDeadline = Date.now() + 8000;
    while (
      !serverOutput.includes("same-site gateway listening") &&
      Date.now() < readyDeadline
    )
      await new Promise((r) => setTimeout(r, 40));
    assert.match(serverOutput, /same-site gateway listening/);

    const leaseBody = JSON.stringify({
      action: "open",
      sandboxCreatedAt: createdAt,
      previewUrl: leaseUrl,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      port: 8080,
    });
    const postLease = (
      body,
      authorization = `Bearer ${secrets.control}`,
      requestId = "a".repeat(32),
      origin,
    ) =>
      tlsRequest(
        {
          hostname: "127.0.0.1",
          port: gatewayPort,
          servername: "editor.l1.test",
          method: "POST",
          path: "/_control/lease",
          headers: {
            Host: gatewayHost,
            Authorization: authorization,
            "X-Gateway-Request-Id": requestId,
            ...(origin ? { Origin: origin } : {}),
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        body,
        cert,
      );
    // Match the non-sensitive live response shape: public HTTPS Daytona host,
    // port 8080 metadata, opaque synthetic query, and bounded future expiry.
    const actualShapeBody = JSON.stringify({
      ...JSON.parse(leaseBody),
      previewUrl: `https://${syntheticDaytonaHost}/p/fixed/?cap=synthetic-only`,
    });
    const shapeRequestId = "1".repeat(32);
    const acceptedShape = await postLease(
      actualShapeBody,
      undefined,
      shapeRequestId,
    );
    assert.equal(acceptedShape.status, 204);
    const rotatedHost = `next-${syntheticDaytonaHost}`;
    const rotatedPreview = JSON.stringify({
      ...JSON.parse(actualShapeBody),
      previewUrl: `https://${rotatedHost}/p/fixed/?cap=second-synthetic-only`,
    });
    const rotatedPreviewRequestId = "9".repeat(32);
    const rotatedPreviewRejected = await postLease(
      rotatedPreview,
      undefined,
      rotatedPreviewRequestId,
    );
    assert.equal(rotatedPreviewRejected.status, 400);
    const control = await postLease(leaseBody, undefined, "2".repeat(32));
    assert.equal(control.status, 204);
    const directPreviewPage = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: previewPort,
        servername: "preview.l1.test",
        method: "GET",
        path: `/p/fixed/?cap=${secrets.capability}`,
        headers: { Host: `preview.l1.test:${previewPort}` },
      },
      null,
      cert,
    );
    assert.equal(directPreviewPage.status, 200);
    assert.match(directPreviewPage.body, /Code-server password/);
    const gatewayChallenge = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "GET",
        path: "/",
        headers: { Host: gatewayHost },
      },
      null,
      cert,
    );
    const challengeValue = gatewayChallenge.body.match(
      /name="challenge" value="([A-Za-z0-9_-]+)"/,
    )?.[1];
    const originSetCookie = gatewayChallenge.headers["set-cookie"];
    const originCookie = (Array.isArray(originSetCookie)
      ? originSetCookie
      : [originSetCookie]
    )
      .filter(Boolean)
      .map((value) => value.split(";", 1)[0])
      .find((value) => value.startsWith("__Host-gateway-origin="));
    assert.equal(gatewayChallenge.status, 401);
    assert.ok(challengeValue && originCookie);
    const gatewayLoginBody = new URLSearchParams({
      challenge: challengeValue,
      password: secrets.access,
    }).toString();
    const gatewayLogin = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "POST",
        path: "/_gateway/login",
        headers: {
          Host: gatewayHost,
          Origin: `https://${gatewayHost}`,
          Cookie: originCookie,
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(gatewayLoginBody),
        },
      },
      gatewayLoginBody,
      cert,
    );
    const gatewayLoginSetCookie = gatewayLogin.headers["set-cookie"];
    const gatewaySessionCookie = (Array.isArray(gatewayLoginSetCookie)
      ? gatewayLoginSetCookie
      : [gatewayLoginSetCookie]
    )
      .filter(Boolean)
      .map((value) => value.split(";", 1)[0])
      .find((value) => value.startsWith("__Host-gateway-session="));
    assert.equal(gatewayLogin.status, 303);
    assert.ok(gatewaySessionCookie);
    const abProbeRequestId = "e".repeat(32);
    const gatewayPreviewPage = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "GET",
        path: "/",
        headers: {
          Host: gatewayHost,
          Cookie: gatewaySessionCookie,
          "X-Vscode-Session-Request-Id": abProbeRequestId,
        },
      },
      null,
      cert,
    );
    assert.equal(gatewayPreviewPage.status, directPreviewPage.status);
    assert.match(gatewayPreviewPage.body, /Code-server password/);
    const abProbeDiagnostic = readFileSync(diagnosticFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(
        (event) =>
          event.event === "editor_probe_response" &&
          event.requestId === abProbeRequestId,
      );
    assert.equal(abProbeDiagnostic?.httpStatus, 200);
    assert.equal(abProbeDiagnostic?.reason, "upstream_response");
    const invalidHostLease = JSON.stringify({
      ...JSON.parse(leaseBody),
      previewUrl: "https://unapproved.preview.invalid/session/opaque",
    });
    const unapprovedHost = await postLease(
      invalidHostLease,
      undefined,
      "3".repeat(32),
    );
    assert.equal(unapprovedHost.status, 400);
    const expiredLease = JSON.stringify({
      ...JSON.parse(leaseBody),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const expired = await postLease(expiredLease, undefined, "4".repeat(32));
    assert.equal(expired.status, 400);
    const wrongIdentity = await postLease(
      JSON.stringify({ ...JSON.parse(leaseBody), sandboxCreatedAt: "wrong" }),
      undefined,
      "5".repeat(32),
    );
    assert.equal(wrongIdentity.status, 400);
    const wrongPort = await postLease(
      JSON.stringify({ ...JSON.parse(leaseBody), port: 3000 }),
      undefined,
      "6".repeat(32),
    );
    assert.equal(wrongPort.status, 400);
    const deniedControl = await postLease("", "Bearer wrong", "7".repeat(32));
    assert.equal(deniedControl.status, 403);
    const deniedOrigin = await postLease(
      leaseBody,
      `Bearer ${secrets.control}`,
      "8".repeat(32),
      "https://attacker.invalid",
    );
    assert.equal(deniedOrigin.status, 403);
    const leaseDiagnostics = readFileSync(diagnosticFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const eventByRequestId = new Map(
      leaseDiagnostics.map((entry) => [entry.requestId, entry]),
    );
    assert.equal(eventByRequestId.get(shapeRequestId)?.reason, "accepted");
    assert.equal(
      eventByRequestId.get(rotatedPreviewRequestId)?.reason,
      "preview_host_not_allowed",
    );
    assert.equal(
      eventByRequestId.get("3".repeat(32))?.reason,
      "preview_host_not_allowed",
    );
    assert.equal(
      eventByRequestId.get("4".repeat(32))?.reason,
      "preview_expiry_elapsed",
    );
    assert.equal(
      eventByRequestId.get("5".repeat(32))?.reason,
      "sandbox_identity_mismatch",
    );
    assert.equal(
      eventByRequestId.get("6".repeat(32))?.reason,
      "preview_port_mismatch",
    );
    assert.equal(
      eventByRequestId.get("7".repeat(32))?.reason,
      "control_token_invalid",
    );
    assert.equal(
      eventByRequestId.get("8".repeat(32))?.reason,
      "origin_forbidden",
    );
    assert.ok(
      leaseDiagnostics.every(
        (entry) =>
          entry.requestId &&
          !JSON.stringify(entry).includes(secrets.control) &&
          !JSON.stringify(entry).includes(secrets.capability) &&
          !JSON.stringify(entry).includes("previewUrl"),
      ),
    );

    const executablePath =
      process.env.CHROME_EXECUTABLE_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    browser = await chromium.launch({
      executablePath,
      args: [
        "--no-proxy-server",
        `--host-resolver-rules=MAP board.l1.test 127.0.0.1,MAP editor.l1.test 127.0.0.1,MAP preview.l1.test 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${pin}`,
      ],
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("console", (message) =>
      browserEvents.push({
        type: "console",
        value: message.type(),
        text: message.text().slice(0, 240),
      }),
    );
    page.on("requestfailed", (request) =>
      browserEvents.push({
        type: "requestfailed",
        url: new URL(request.url()).pathname,
        error: request.failure()?.errorText,
      }),
    );
    page.on("websocket", (socket) => {
      browserEvents.push({
        type: "websocket",
        path: new URL(socket.url()).pathname,
      });
      socket.on("framereceived", (frame) =>
        browserEvents.push({ type: "ws-frame", length: frame.payload.length }),
      );
      socket.on("socketerror", () => browserEvents.push({ type: "ws-error" }));
    });
    await page.goto(`https://board.l1.test:${boardPort}/`);
    const frame = page.frameLocator('iframe[title="editor"]');
    await frame.getByLabel("Gateway access password").fill(secrets.access);
    await frame.getByRole("button", { name: "Continue" }).click();
    await frame.getByLabel("Code-server password").fill(secrets.code);
    await frame.getByRole("button", { name: "Sign in" }).click();
    await frame.getByText("WORKBENCH_READY").waitFor();
    await frame.locator("#ready").waitFor();
    const editorFrame = page
      .frames()
      .find((item) => item.url().startsWith("https://editor.l1.test"));
    await editorFrame
      .waitForFunction(
        () =>
          document.querySelector("#ready")?.dataset.ws === "echo:fixture-ping",
        null,
        { timeout: 5000 },
      )
      .catch((error) => {
        console.error(JSON.stringify({ browserEvents, upstreamEvents }));
        throw error;
      });
    const cookies = await context.cookies(
      `https://editor.l1.test:${gatewayPort}`,
    );
    const codeSession = cookies.find(
      (item) => item.name === "code-server-session",
    );
    assert.ok(
      codeSession?.httpOnly &&
        codeSession.secure &&
        codeSession.sameSite === "Lax" &&
        codeSession.path === "/",
    );
    const gatewayCookiesForTests = await context.cookies(
      `https://editor.l1.test:${gatewayPort}`,
    );
    const probeRequestId = "f".repeat(32);
    const editorPageProbe = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "GET",
        path: "/",
        headers: {
          Host: gatewayHost,
          Cookie: gatewayCookiesForTests
            .map((item) => `${item.name}=${item.value}`)
            .join("; "),
          "X-Vscode-Session-Request-Id": probeRequestId,
        },
      },
      null,
      cert,
    );
    assert.equal(editorPageProbe.status, 200);
    assert.match(editorPageProbe.body, /WORKBENCH_READY/);
    const editorProbeDiagnostic = readFileSync(diagnosticFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(
        (event) =>
          event.event === "editor_probe_response" &&
          event.requestId === probeRequestId,
      );
    assert.deepEqual(editorProbeDiagnostic, {
      service: "gateway",
      event: "editor_probe_response",
      requestId: probeRequestId,
      httpStatus: 200,
      reason: "upstream_response",
    });
    const traversal = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "GET",
        path: "/%2e%2e/private",
        headers: {
          Host: gatewayHost,
          Cookie: gatewayCookiesForTests
            .map((item) => `${item.name}=${item.value}`)
            .join("; "),
        },
      },
      null,
      cert,
    );
    assert.equal(traversal.status, 400);
    const wrongOrigin = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "POST",
        path: "/_gateway/login",
        headers: {
          Host: gatewayHost,
          Origin: "https://attacker.invalid",
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": 0,
        },
      },
      null,
      cert,
    );
    assert.equal(wrongOrigin.status, 403);
    const wrongWsOrigin = await tlsUpgradeStatus(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "GET",
        path: "/ws",
        headers: {
          Host: gatewayHost,
          Origin: "https://attacker.invalid",
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      },
      cert,
    );
    assert.equal(wrongWsOrigin, 403);
    const oldFrameUrl = page
      .frames()
      .find((item) => item.url().startsWith("https://editor.l1.test"))
      ?.url();
    const refreshed = JSON.stringify({
      action: "refresh",
      sandboxCreatedAt: createdAt,
      previewUrl: `https://preview.l1.test:${previewPort}/p/rotated/?cap=rotated-capability`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      port: 8080,
    });
    const refreshResult = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "POST",
        path: "/_control/lease",
        headers: {
          Host: gatewayHost,
          Authorization: `Bearer ${secrets.control}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(refreshed),
        },
      },
      refreshed,
      cert,
    );
    assert.equal(refreshResult.status, 204);
    assert.equal(
      page
        .frames()
        .find((item) => item.url().startsWith("https://editor.l1.test"))
        ?.url(),
      oldFrameUrl,
    );
    assert.equal(
      (await context.cookies(`https://editor.l1.test:${gatewayPort}`)).find(
        (item) => item.name === "code-server-session",
      )?.value,
      codeSession.value,
    );
    const revoke = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "POST",
        path: "/_control/revoke",
        headers: {
          Host: gatewayHost,
          Authorization: `Bearer ${secrets.control}`,
          "Content-Length": 0,
        },
      },
      null,
      cert,
    );
    assert.equal(revoke.status, 204);
    const gatewayCookies = await context.cookies(
      `https://editor.l1.test:${gatewayPort}`,
    );
    const afterRevoke = await tlsRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        servername: "editor.l1.test",
        method: "GET",
        path: "/",
        headers: {
          Host: gatewayHost,
          Cookie: gatewayCookies
            .map((item) => `${item.name}=${item.value}`)
            .join("; "),
        },
      },
      null,
      cert,
    );
    assert.equal(afterRevoke.status, 503);
    assert.ok(
      !serverOutput.includes(secrets.control) &&
        !serverOutput.includes(secrets.capability),
    );
    console.log(
      JSON.stringify({
        deploymentFormE2E: true,
        iframeLogin: true,
        codeServerLogin: true,
        cookieSecureHttpOnlySameSiteLax: true,
        cookiePathNormalized: true,
        websocketEcho: true,
        controlKeyRejected: true,
        unapprovedPreviewHostRejected: true,
        expiredLeaseRejected: true,
        wrongHttpOriginRejected: true,
        wrongWebSocketOriginRejected: true,
        previewPathTraversalRejected: true,
        pinnedStopRevocation: true,
        correlatedLeaseDiagnostics: true,
        programmaticGatewayPageProbe: true,
        nonSensitiveDaytonaPreviewShape: true,
        changedPreviewHostRejectedExactly: true,
        seededPreviewLeaseAccepted: true,
        renewalKeepsIframeAndCookie: true,
        syntheticUpstreamOnly: true,
        samePreviewDirectAndGatewayComparison: true,
      }),
    );
    await context.close();
  } finally {
    await browser?.close();
    gatewayProcess?.kill("SIGTERM");
    await close(board);
    await close(upstream);
    rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
