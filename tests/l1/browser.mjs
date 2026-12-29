// Exercise the production build with a real HTTP session and simulated OpenLabs.
/* eslint-disable no-console */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { chromium } from "playwright";

import { serve } from "../../scripts/l1/serve.mjs";
import { newGrant } from "../../server/access.mjs";
import { createGateway } from "../../server/gateway.mjs";
import { createSandbox } from "../../server/openlabs.mjs";

const previewOrigin = "https://offline.daytonaproxy01.net";
let stage = "test setup";
let starts = 0;
let calls = 0;
let previews = 0;
let quota = false;
let expiresIn = 3600000;

async function fakeProvider(url, { method }) {
  calls++;
  if (url.endsWith("/sandbox")) {
    if (method === "POST") {
      starts++;
    }
    return Response.json({
      sandbox: { state: starts ? "started" : "stopped" },
      usage: { limitSeconds: 10800, usedSeconds: quota ? 10800 : 0 },
    });
  }
  if (url.endsWith("/exec")) {
    return Response.json({ exitCode: 0, result: "ready" });
  }
  assert.ok(url.endsWith("/preview"));
  previews++;
  await delay(150);
  return Response.json({
    port: 8080,
    url: `${previewOrigin}/?generation=${previews}`,
    expiresAt: Date.now() + expiresIn,
  });
}

async function waitForScene(page, previous = null) {
  return page
    .waitForFunction((prev) => {
      const element = JSON.parse(
        localStorage.getItem("excalidraw") || "[]",
      ).find((item) => item.customData?.kind === "vscode");
      if (element && element.version !== prev) {
        return element;
      }
      return false;
    }, previous)
    .then((handle) => handle.jsonValue());
}

async function drag(page, x, y, dx, dy) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
}

async function verify(page, origin, grant, focusOnly = false) {
  const button = page.getByTestId("toolbar-vscode");
  const input = page.getByTestId("vscode-access-code");
  const embed = page.locator(".vscode-embed");
  const field = page
    .frameLocator('iframe[title="VS Code"]')
    .getByRole("textbox");
  const board = () => page.locator("canvas.interactive");
  const typeInEditor = async () => {
    // Wait for the cross-origin document to receive pointer input, then
    // check keyboard ownership before typing any whiteboard shortcuts.
    await field.hover();
    await field.evaluate((node) => {
      const view = node.ownerDocument.defaultView;
      return new Promise((resolve) => {
        view.requestAnimationFrame(() => view.requestAnimationFrame(resolve));
      });
    });
    await field.click();
    assert.ok(await field.evaluate((e) => e.ownerDocument.activeElement === e));
    await page.keyboard.type("local");
    assert.equal(await field.inputValue(), "local");
  };
  const open = async () => {
    await button.click();
    await typeInEditor();
  };
  const errors = [];
  let frames = 0;
  let releaseFrame;
  const waiting = new Promise((resolve) => {
    releaseFrame = resolve;
  });
  page.on("pageerror", (error) => errors.push(error.name));
  await page.route("**/*", async (route) => {
    const address = new URL(route.request().url());
    if (address.origin === origin) {
      return route.continue();
    }
    if (address.origin === previewOrigin) {
      frames++;
      if (frames === 1) {
        await waiting;
      }
      return route.fulfill({
        contentType: "text/html",
        body: '<body style="display:grid;place-items:center"><input aria-label="Offline input"></body>',
      });
    }
    return route.abort();
  });
  stage = "authorization prompt";
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await board().waitFor();
  await button.click();
  await input.fill("invalid");
  await input.press("Enter");
  await page.getByText("Invalid access code.", { exact: false }).waitFor();
  assert.equal(calls, 0);
  stage = "successful login and input";
  await input.fill(grant.code);
  await input.press("Enter");
  await page.getByText("Connecting to the cloud workspace…").waitFor();
  const navigating = page.getByText("Loading the editor…");
  await navigating.waitFor();
  releaseFrame();
  await navigating.waitFor({ state: "hidden" });
  await typeInEditor();
  assert.equal(starts, 1);
  assert.equal(previews, 1);
  assert.equal(frames, 1);
  if (focusOnly) {
    return;
  }
  const initial = await waitForScene(page);
  assert.equal(initial.link, "#vscode");
  assert.equal(initial.type, "embeddable");
  await button.click();
  assert.equal(await field.inputValue(), "local");
  assert.equal(previews, 1);
  console.log("PASS no anonymous startup, enrollment, input, click reuse");

  stage = "move editor";
  await page.getByTestId("vscode-select").click();
  const rect = await embed.boundingBox();
  await drag(page, rect.x + 35, rect.y + 19, 36, 28);
  const moved = await waitForScene(page, initial.version);
  assert.ok(moved.x > initial.x && moved.y > initial.y);
  stage = "resize editor";
  const next = await embed.boundingBox();
  // The selection handles are outside the content and its stroke.
  await drag(page, next.x + next.width + 6, next.y + next.height + 4, -84, -52);
  const resized = await waitForScene(page, moved.version);
  assert.ok(resized.width < initial.width && resized.height < initial.height);
  assert.equal(frames, 1);
  console.log("PASS movement and resize without iframe reload");

  stage = "reload without spending quota";
  const count = calls;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("vscode-open").waitFor();
  assert.equal(calls, count);
  assert.equal(frames, 1);
  expiresIn = 600;
  stage = "remembered authorization";
  const click = performance.now();
  await open();
  console.log(
    "PASS restored session and mock input in",
    Math.round(performance.now() - click),
    "ms",
  );
  const restored = await waitForScene(page);
  for (const key of ["id", "x", "y", "width", "height"]) {
    assert.equal(restored[key], resized[key]);
  }
  assert.equal(previews, 2);
  stage = "preview expiration and concurrent clicks";
  expiresIn = 3600000;
  await delay(650);
  await button.dblclick();
  await page.waitForFunction(() =>
    document
      .querySelector("iframe[title='VS Code']")
      ?.src.includes("generation=3"),
  );
  await field.waitFor();
  assert.equal(previews, 3);
  assert.equal(starts, 1);
  const storage = await board().evaluate((node) => {
    const view = node.ownerDocument.defaultView;
    return JSON.stringify([
      view.localStorage,
      view.sessionStorage,
      node.ownerDocument.cookie,
    ]);
  });
  for (const text of [previewOrigin, grant.code, "__Host-l1", "generation="]) {
    assert.ok(!storage.includes(text));
  }
  console.log(
    "PASS restored geometry, duplicate click, fresh preview, no credentials in page storage",
  );
  stage = "quota and retry";
  quota = true;
  await page.getByTestId("vscode-reconnect").click();
  await page.getByText("Daily limit reached.", { exact: false }).waitFor();
  assert.equal(previews, 3);
  quota = false;
  await page.getByTestId("vscode-open").click();
  await field.waitFor();
  stage = "deletion";
  await page.getByTestId("vscode-select").click();
  await page.keyboard.press("Backspace");
  await embed.waitFor({ state: "detached" });
  await page.keyboard.press("ControlOrMeta+z");
  await page.getByTestId("vscode-open").waitFor();
  assert.equal(previews, 4);
  assert.deepEqual(errors, []);
  console.log("PASS quota, retry, delete and undo without background startup");
  stage = "compact layout and separate reviewer";
  const compact = await page
    .context()
    .browser()
    .newPage({
      viewport: { width: 390, height: 844 },
      locale: "zh-CN",
      serviceWorkers: "block",
    });
  try {
    const countBefore = calls;
    compact.setDefaultTimeout(8000);
    await compact.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort(),
    );
    await compact.goto(origin, { waitUntil: "domcontentloaded" });
    const launch = compact.getByTestId("toolbar-vscode");
    await launch.click();
    const access = compact.getByTestId("vscode-access-code");
    await access.waitFor();
    const box = await access.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390);
    await access.press("Escape");
    await access.waitFor({ state: "detached" });
    assert.equal(calls, countBefore);
    console.log(
      "PASS compact layout, independent browser authorization, cancel",
    );
  } finally {
    await compact.close();
  }
}

async function main() {
  const grant = await newGrant("reviewer");
  const open = createSandbox({
    token: "fixture",
    fetchImpl: fakeProvider,
    pollMs: 2,
  });
  const server = await serve((origin) =>
    createGateway(
      {
        origin,
        signingKey: randomBytes(32).toString("base64url"),
        grants: grant.verifier,
      },
      open,
    ),
  );
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.L1_BROWSER || "chrome",
    });
    const runs = process.argv.includes("--repeat-focus") ? 6 : 1;
    for (let run = 1; run <= runs; run++) {
      starts = calls = previews = 0;
      const page = await browser.newPage({
        viewport: { width: 1440, height: 980 },
        locale: "en-US",
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(9000);
      await verify(page, server.origin, grant, run < runs);
      await page.close();
    }
  } finally {
    await browser?.close();
    server.close();
  }
}

main().catch((error) => {
  // Don't print Playwright's request log, form values, or preview URLs.
  console.error(
    "FAIL",
    stage,
    error.name,
    error.stack?.split("\n").find((line) => line.includes("browser.mjs:")),
  );
  process.exitCode = 1;
});
