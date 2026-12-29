// Optional macOS integration test. No connection to OpenLabs or Vercel.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { chromium } from "playwright";

import { serve } from "../../scripts/l1/serve.mjs";
import { newGrant } from "../../server/access.mjs";
import { createGateway } from "../../server/gateway.mjs";

import { exerciseEditor } from "./editor-flow.mjs";

let stage = "setup";
const preview = "https://offline.daytonaproxy01.net";
const useDefaultFolder = !process.argv.includes("--positional-folder");

async function launch(root, password, workspace) {
  await mkdir(join(root, "data/User"), { recursive: true });
  await mkdir(workspace);
  await writeFile(join(workspace, "l1-0123456789ab.py"), 'print("hello")\n');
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
      ...(useDefaultFolder
        ? [
            "--ignore-last-opened",
            "--vscode-option",
            `default-folder=${workspace}`,
          ]
        : [workspace]),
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
  const documents = [];
  page.on("response", (response) => {
    if (
      new URL(response.url()).origin === address &&
      response.request().resourceType() === "document"
    ) {
      documents.push(response.status());
    }
  });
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
  try {
    await exerciseEditor(page, origin, code, {
      workspace,
      verifyRestored: true,
    });
  } finally {
    process.stdout.write(
      `Local editor document status sequence: ${documents.join(", ")}\n`,
    );
  }
  if (useDefaultFolder) {
    assert.ok(
      documents.length >= 2 && documents.every((status) => status !== 302),
    );
  }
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
    stage = "editor";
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
    stage === "editor" && error.message?.startsWith("Failed during ")
      ? error.message
      : error.name,
  );
  process.exitCode = 1;
});
