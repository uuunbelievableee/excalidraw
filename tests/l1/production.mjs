// Offline production entry point, with the built app and native browser cookies.
// Run with node tests/l1/production.mjs after yarn build.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { chromium } from "playwright";

import { serve } from "../../scripts/l1/serve.mjs";
import { newGrant } from "../../server/access.mjs";

import { checkExport } from "./cloud-editor.mjs";

const origin = "https://board.example";
const preview = "https://offline.daytonaproxy01.net";
// Use a synthetic value that checkExport can recognize even without its URL.
const previewMarker = `offline.${randomBytes(32).toString("base64url")}`;
const localFetch = global.fetch;
const machine = {
  running: false,
  starts: 0,
  calls: 0,
  previews: 0,
  launches: 0,
  ready: false,
  usedSeconds: 0,
};
let stage = "setup";

async function provider(url, options) {
  const endpoint = "https://openlabs.live/api/builder-sandbox/v1/sandbox";
  assert.ok(options.headers.Authorization === "Bearer fixture");
  machine.calls++;
  if (url === endpoint) {
    if (options.method === "POST") {
      assert.ok(!machine.running && machine.usedSeconds < 10800);
      machine.starts++;
      machine.running = true;
      machine.ready = false;
      return Response.json({ state: "starting" });
    }
    return Response.json({
      sandbox: { state: machine.running ? "started" : "stopped" },
      usage: { usedSeconds: machine.usedSeconds, limitSeconds: 10800 },
    });
  }
  assert.ok(machine.running);
  if (url === `${endpoint}/exec`) {
    const command = JSON.parse(options.body);
    if (command.background) {
      assert.ok(!machine.ready);
      machine.launches++;
      return Response.json({ pid: 1 });
    }
    if (!machine.ready) {
      assert.equal(machine.launches, machine.starts);
      assert.equal(command.timeout, 10);
      machine.ready = true;
    }
    return Response.json({ exitCode: 0, result: "ready" });
  }
  assert.equal(url, `${endpoint}/preview`);
  assert.ok(machine.ready);
  const generation = ++machine.previews;
  return Response.json({
    port: 8080,
    url: `${preview}/${generation}?signed=${previewMarker}`,
    expiresAt: Date.now() + (generation === 2 ? 60000 : 3600000),
  });
}

// Dynamic imports give each instance a fresh gateway. Neither provider traffic
// nor the signing configuration ever comes from the developer's environment.
async function productionInstances() {
  const owner = await newGrant("owner");
  const reviewer = await newGrant("reviewer");
  const previous = process.env;
  process.env = {
    VERCEL_ENV: "production",
    OPENLABS_TOKEN: "fixture",
    L1_ORIGIN: origin,
    L1_SIGNING_KEY: randomBytes(32).toString("base64url"),
    L1_GRANTS: [owner.verifier, reviewer.verifier].join(","),
  };
  try {
    const first = await import("../../api/sandbox.mjs?first");
    const second = await import("../../api/sandbox.mjs?second");
    process.env.L1_GRANTS = owner.verifier;
    const revoked = await import("../../api/sandbox.mjs?revoked");
    return { owner, reviewer, first, second, revoked };
  } finally {
    process.env = previous;
  }
}

async function visitor(browser, local) {
  const page = await browser.newPage({
    serviceWorkers: "block",
    locale: "en-US",
  });
  page.setDefaultTimeout(10000);
  await page.route("**/*", async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (
      target.origin === preview &&
      /^\/\d+$/.test(target.pathname) &&
      target.searchParams.get("signed") === previewMarker
    ) {
      const generation = target.pathname.slice(1);
      return route.fulfill({
        contentType: "text/html",
        body: `<body style="display:grid;place-items:center"><input aria-label="fixture ${generation}"></body>`,
      });
    }
    if (target.origin !== origin) {
      return route.abort();
    }
    // Route HTTPS to the loopback HTTP listener. Only the browser can supply
    // the session. The relay never injects a cookie or follows redirects.
    const headers = new Headers(await request.allHeaders());
    headers.delete("host");
    headers.set("accept-encoding", "identity");
    const response = await localFetch(local + target.pathname + target.search, {
      method: request.method(),
      headers,
      body: request.postDataBuffer(),
      redirect: "error",
    });
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  const button = page.getByTestId("toolbar-vscode");
  const input = page.getByTestId("vscode-access-code");
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await button.waitFor();
  return {
    page,
    button,
    input,
    async login(code) {
      await input.fill(code);
      await input.press("Enter");
    },
    async checkFrame(number) {
      const frame = page.frameLocator('iframe[title="VS Code"]');
      await frame.getByLabel(`fixture ${number}`).waitFor();
      assert.equal(machine.previews, number);
    },
  };
}

async function verify(browser, local, config, activate) {
  stage = "anonymous denial";
  const user = await visitor(browser, local);
  const guest = await visitor(browser, local);
  await user.button.click();
  await user.login("invalid");
  await user.page.getByText("Invalid access code.", { exact: false }).waitFor();
  assert.equal(machine.calls, 0);

  stage = "first authenticated resume";
  await user.login(config.owner.code);
  await user.checkFrame(1);
  assert.equal(machine.starts, 1);
  const calls = machine.calls;
  await guest.button.click();
  await guest.input.waitFor();
  assert.equal(machine.calls, calls);

  stage = "fresh instance with existing session";
  activate(config.second);
  await user.page.reload({ waitUntil: "domcontentloaded" });
  await user.page.getByTestId("vscode-open").waitFor();
  assert.equal(machine.calls, calls);
  await user.button.click();
  await user.checkFrame(2);
  assert.equal(machine.starts, 1);
  process.stdout.write(
    "PASS production enrollment, isolation and reuse after instance replacement\n",
  );

  stage = "expired preview and stopped machine";
  machine.running = false;
  await user.page.clock.setFixedTime(new Date(Date.now() + 61000));
  await user.button.dblclick();
  await user.checkFrame(3);
  assert.equal(machine.starts, 2);
  await user.button.click();
  await user.checkFrame(3);

  stage = "reviewer enrollment";
  await guest.login(config.reviewer.code);
  await guest.checkFrame(4);
  stage = "reviewer keyboard focus and safe whiteboard export";
  const field = guest.page
    .frameLocator('iframe[title="VS Code"]')
    .getByLabel("fixture 4");
  await field.hover();
  await field.click();
  assert.ok(
    await field.evaluate((el) => el.ownerDocument.activeElement === el),
  );
  await guest.page.keyboard.type("offline");
  assert.equal(await field.inputValue(), "offline");
  await guest.page.keyboard.press("ControlOrMeta+z");
  assert.equal(await field.inputValue(), "");
  const canvas = await guest.page.locator("canvas.interactive").elementHandle();
  await guest.page.waitForFunction((board) => {
    const storage = board.ownerDocument.defaultView.localStorage;
    return JSON.parse(storage.getItem("excalidraw") || "[]").some(
      (item) => !item.isDeleted && item.link === "#vscode",
    );
  }, canvas);
  await canvas.dispose();
  const beforeExport = machine.calls;
  // Save As takes focus back from the iframe. Keep the signed fixture active
  // while checking browser storage and the real serialized drawing in memory.
  await checkExport(guest.page);
  await guest.button.click();
  await guest.checkFrame(4);
  assert.equal(machine.calls, beforeExport);
  process.stdout.write(
    "PASS reviewer focus, editor undo and in-memory whiteboard export with a live mocked preview\n",
  );
  stage = "targeted revocation after export";
  activate(config.revoked);
  const before = machine.calls;
  await guest.page.getByTestId("vscode-reconnect").click();
  await guest.input.waitFor();
  assert.equal(machine.calls, before);
  await user.page.getByTestId("vscode-reconnect").click();
  await user.checkFrame(5);
  assert.equal(machine.starts, 2);
  assert.equal(machine.launches, 2);
  process.stdout.write(
    "PASS one resume per stop, preview renewal and independent revocation\n",
  );
  stage = "quota before resuming";
  machine.running = false;
  machine.usedSeconds = 10800;
  const prior = machine.calls;
  await user.page.getByTestId("vscode-reconnect").click();
  await user.page.getByText("Daily limit reached.", { exact: false }).waitFor();
  assert.equal(machine.calls, prior + 1);
  assert.equal(machine.starts, 2);
  assert.equal(machine.previews, 5);
  process.stdout.write(
    "PASS exhausted quota performs one status read and no start\n",
  );
}

async function main() {
  assert.ok(!process.env.DEBUG && !process.env.PWDEBUG);
  global.fetch = provider;
  const config = await productionInstances();
  let active = config.first;
  const board = await serve(
    () => (req) =>
      active.default.fetch(new Request(`${origin}/api/sandbox`, req)),
  );
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.L1_BROWSER || "chrome",
      args: [
        "--disable-background-networking",
        "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND",
      ],
    });
    await verify(browser, board.origin, config, (instance) => {
      active = instance;
    });
  } finally {
    await browser?.close();
    board.close();
    global.fetch = localFetch;
  }
}

main().catch((error) => {
  const line = error.stack?.match(/production\.mjs:(\d+):/)?.[1];
  process.stderr.write(
    `FAIL offline production check at ${stage}, line ${line || "unknown"}\n`,
  );
  process.exitCode = 1;
});
