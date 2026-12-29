// Optional macOS integration test. No connection to OpenLabs or Vercel.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { chromium } from "playwright";

import { serve } from "../../scripts/l1/serve.mjs";
import { newGrant } from "../../server/access.mjs";
import { createGateway } from "../../server/gateway.mjs";

let stage = "setup";
const preview = "https://offline.daytonaproxy01.net";

async function launch(root, password, workspace) {
  await mkdir(join(root, "data/User"), { recursive: true });
  await mkdir(workspace);
  await writeFile(join(root, "config.yaml"), "auth: password\ncert: false\n");
  await writeFile(
    join(root, "data/User/settings.json"),
    JSON.stringify({
      "workbench.startupEditor": "none",
      "workbench.secondarySideBar.defaultVisibility": "hidden",
      "chat.disableAIFeatures": true,
      "workbench.tips.enabled": false,
      "telemetry.telemetryLevel": "off",
      "extensions.autoCheckUpdates": false,
      "extensions.autoUpdate": false,
      "terminal.integrated.defaultProfile.osx": "L1",
      "terminal.integrated.profiles.osx": {
        L1: { path: "/bin/bash", args: ["--noprofile", "--norc"] },
      },
      "terminal.integrated.shellIntegration.enabled": false,
      "terminal.integrated.enablePersistentSessions": false,
      "terminal.integrated.gpuAcceleration": "off",
      "editor.accessibilitySupport": "on",
      "editor.quickSuggestions": false,
      "editor.minimap.enabled": false,
      "git.enabled": false,
    }),
  );
  const child = spawn(
    resolve(process.argv[2]),
    [
      "--config",
      join(root, "config.yaml"),
      "--bind-addr",
      "127.0.0.1:0",
      "--disable-workspace-trust",
      "--disable-telemetry",
      "--disable-update-check",
      "--user-data-dir",
      join(root, "data"),
      "--extensions-dir",
      join(root, "extensions"),
      workspace,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        LANG: "en_US.UTF-8",
        SHELL: "/bin/bash",
        PASSWORD: password,
        TMPDIR: root,
        XDG_CONFIG_HOME: root,
        XDG_DATA_HOME: root,
        XDG_CACHE_HOME: root,
      },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  return child;
}

async function getAddress(child) {
  return new Promise((accept, reject) => {
    const timeout = setTimeout(() => reject(new Error("startup")), 20000);
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("exit"));
    });
    child.stdout.on("data", (chunk) => {
      const address = chunk
        .toString()
        .match(/HTTP server listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (address) {
        clearTimeout(timeout);
        accept(address[1]);
      }
    });
  });
}

async function exercise(page, origin, address, workspace, code) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.origin === address) {
      return route.continue();
    }
    if (url.origin === preview) {
      return route.fulfill({
        status: 302,
        headers: { location: `${address}/` },
      });
    }
    return route.abort();
  });
  page.setDefaultTimeout(12500);
  const button = page.getByTestId("toolbar-vscode");
  const iframe = page.frameLocator('iframe[title="VS Code"]');
  const files = iframe.locator(".explorer-folders-view .monaco-list");
  const keyboard = page.keyboard;
  stage = "enrollment";
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await button.click();
  const input = page.getByTestId("vscode-access-code");
  await input.fill(code);
  await input.press("Enter");
  stage = "workbench";
  await iframe.locator(".monaco-workbench").waitFor({ timeout: 30000 });
  await files.first().waitFor();
  stage = "create hello.py";
  await files.first().hover();
  await iframe.locator(".codicon-new-file").first().click();
  const filename = iframe.locator(".explorer-folders-view input").first();
  await filename.fill("hello.py");
  await filename.press("Enter");
  stage = "save Python file";
  const editor = iframe.locator(".editor-instance .monaco-editor").first();
  await editor.waitFor();
  await iframe
    .locator(".editor-instance .monaco-editor.focused")
    .first()
    .waitFor();
  await keyboard.insertText('print("hello")');
  await keyboard.press("Meta+s");
  const file = join(workspace, "hello.py");
  for (let n = 0; n < 50; n++) {
    if (
      (await readFile(file, "utf8").catch(() => "")).trim() === 'print("hello")'
    ) {
      break;
    }
    await delay(100);
  }
  assert.ok((await readFile(file, "utf8")).trim() === 'print("hello")');
  process.stdout.write("PASS file created and saved in embedded VS Code\n");
  async function terminal() {
    const term = iframe.locator(".xterm").last();
    if (!(await term.isVisible())) {
      await keyboard.press("Control+Backquote");
    }
    await term.waitFor();
    const rows = term.locator(".xterm-accessibility-tree");
    await rows
      .getByText(/bash.*\$/)
      .first()
      .waitFor({ state: "attached" });
    await term.locator(".xterm-screen").click();
    await term
      .locator(".xterm-helper-textarea:focus")
      .waitFor({ state: "attached" });
    return rows;
  }
  async function command(text) {
    await keyboard.type(text, { delay: 8 });
    await keyboard.press("Enter");
  }
  stage = "open terminal";
  const rows = await terminal();
  stage = "execute Python";
  await command("python3 hello.py");
  await rows
    .getByText("hello", { exact: true })
    .first()
    .waitFor({ state: "attached" });
  stage = "start HTTP server";
  await command("python3 -m http.server 0 --bind 127.0.0.1");
  await rows
    .getByText(/Serving HTTP on/)
    .first()
    .waitFor({ state: "attached" });
  const match = (await rows.innerText()).match(/port (\d+)/);
  assert.ok(match);
  const server = `http://127.0.0.1:${match[1]}/hello.py`;
  assert.equal((await fetch(server)).status, 200);
  stage = "interrupt HTTP server";
  await keyboard.press("Control+c");
  await rows
    .getByText(/Keyboard interrupt/)
    .first()
    .waitFor({ state: "attached" });
  await assert.rejects(fetch(server));
  process.stdout.write("PASS Python stdout, HTTP listener and Ctrl+C\n");
  stage = "reopen";
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("vscode-open").waitFor();
  const start = performance.now();
  await button.click();
  await iframe.locator(".monaco-workbench").waitFor({ timeout: 30000 });
  await iframe.getByText("hello.py", { exact: true }).first().dblclick();
  await editor.waitFor();
  await editor.click({ position: { x: 90, y: 90 } });
  const again = await terminal();
  await command("python3 hello.py");
  await again
    .getByText("hello", { exact: true })
    .first()
    .waitFor({ state: "attached" });
  const elapsed = Math.round(performance.now() - start);
  process.stdout.write(
    `PASS local reload to second Python output in ${elapsed}ms\n`,
  );
}

async function main() {
  if (!process.argv[2] || process.platform !== "darwin") {
    throw new Error("macOS binary required");
  }
  const root = await mkdtemp(join(tmpdir(), "l1-editor-"));
  const workspace = join(root, "workspace");
  const password = randomBytes(32).toString("hex");
  let child;
  let browser;
  let board;
  let page;
  try {
    stage = "launch local editor";
    child = await launch(root, password, workspace);
    const address = await getAddress(child);
    const health = await (await fetch(`${address}/healthz`)).json();
    assert.ok(["alive", "expired"].includes(health.status));
    const grant = await newGrant("test");
    board = await serve((origin) =>
      createGateway(
        {
          origin,
          grants: grant.verifier,
          signingKey: randomBytes(32).toString("base64url"),
        },
        () => ({
          url: `${preview}/`,
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        }),
      ),
    );
    stage = "local authentication";
    browser = await chromium.launch({
      channel: process.env.L1_BROWSER || "chrome",
    });
    page = await browser.newPage({
      viewport: { width: 1440, height: 980 },
      locale: "en-US",
      serviceWorkers: "block",
    });
    const login = await page.request.post(`${address}/login`, {
      form: { password },
      headers: { origin: address },
      maxRedirects: 0,
    });
    assert.ok(login.status() === 302);
    await exercise(page, board.origin, address, workspace, grant.code);
  } finally {
    await browser?.close();
    board?.close();
    if (child?.pid && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, delay(5000, undefined, { ref: false })]);
      child.stdout.destroy();
    }
    await rm(root, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(
    "FAIL",
    stage,
    error.name,
    error.stack?.split("\n").find((line) => line.includes("local-editor.mjs:")),
  );
  process.exitCode = 1;
});
