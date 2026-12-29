// Optional macOS integration test. No connection to OpenLabs or Vercel.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { chromium } from "playwright";

import { serve } from "../../scripts/l1/serve.mjs";
import { newGrant } from "../../server/access.mjs";
import { createGateway } from "../../server/gateway.mjs";

import { editorTimingNote, exerciseEditor } from "./editor-flow.mjs";
import { checkExport } from "./cloud-editor.mjs";

let stage = "setup";
const preview = "https://offline.daytonaproxy01.net";
const useDefaultFolder = !process.argv.includes("--positional-folder");
const linuxClient = process.argv.includes("--linux-client");
const interruptView = process.argv.includes("--interrupt-terminal-read");
assert.ok(!interruptView || linuxClient);

// Keep both loopback origins in the same Chromium site. Override the platform
// before the board or editor selects its keyboard shortcuts. The server and
// its integrated shell still run on macOS.
async function clientPage(browser) {
  const version = browser.version().split(".")[0];
  const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/${version}.0.0.0 Safari/537.36`;
  const page = await browser.newPage({
    viewport: { width: 1440, height: 980 },
    locale: "en-US",
    serviceWorkers: "block",
    ...(linuxClient ? { userAgent } : {}),
  });
  if (linuxClient) {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setUserAgentOverride", {
      userAgent,
      platform: "Linux x86_64",
      acceptLanguage: "en-US",
      userAgentMetadata: {
        platform: "Linux",
        platformVersion: "",
        architecture: "x86",
        bitness: "64",
        model: "",
        mobile: false,
      },
    });
  }
  return page;
}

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
      "terminal.integrated.env.osx": { PS1: "L1 $ ", HISTFILE: "/dev/null" },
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
        HOME: root,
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

async function exercise(
  page,
  origin,
  address,
  workspace,
  code,
  evidence,
  releaseStart,
) {
  const documents = [];
  const network = { requests: 0, responses: [], sockets: 0, documents: 0 };
  if (evidence || linuxClient) {
    page.on("request", (request) => {
      if (request.url() === `${origin}/api/sandbox`) {
        network.requests++;
      }
    });
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).host === new URL(address).host) {
        socket.once("framereceived", () => {
          network.sockets++;
        });
      }
    });
  }
  page.on("response", (response) => {
    if (
      (evidence || linuxClient) &&
      response.url() === `${origin}/api/sandbox`
    ) {
      network.responses.push(response.status());
    }
    if (
      new URL(response.url()).origin === address &&
      response.request().resourceType() === "document"
    ) {
      documents.push(response.status());
      if (response.status() === 200) {
        network.documents++;
      }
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
  let result;
  try {
    // Local fault injection only. Dismiss exactly one palette selection
    // during the second Python readback. Never intercept a shell command.
    let reopenedPrompt = false;
    let interrupted = false;
    if (interruptView && !evidence) {
      const press = page.keyboard.press.bind(page.keyboard);
      page.keyboard.press = async (key, options) => {
        if (reopenedPrompt && !interrupted && key === "Enter") {
          const palette = page
            .frameLocator('iframe[title="VS Code"]')
            .locator(".quick-input-widget input:focus");
          if (
            (await palette.count()) &&
            (await palette.inputValue()) === ">Open Accessible View"
          ) {
            interrupted = true;
            process.stdout.write(
              "Injected a dismissed terminal view on reopen\n",
            );
            return press("Escape", options);
          }
        }
        return press(key, options);
      };
    }
    result = await exerciseEditor(page, origin, code, {
      workspace,
      evidence,
      network,
      releaseStart,
      cloudWorkspace: linuxClient ? basename(workspace) : undefined,
      onSample: linuxClient
        ? (sample) => {
            reopenedPrompt = Number.isFinite(sample.reopened?.startupMs);
          }
        : undefined,
      verifyRestored: true,
    });
    if (interruptView && !evidence) {
      assert.ok(interrupted);
    }
    if (linuxClient && evidence) {
      await checkExport(page);
      process.stdout.write(
        "PASS simulated Linux storage and in-memory scene export\n",
      );
    }
  } finally {
    if (linuxClient) {
      const verified = await page
        .frameLocator('iframe[title="VS Code"]')
        .locator(".monaco-workbench")
        .evaluate(
          (node) => {
            const nav = node.ownerDocument.defaultView.navigator;
            return (
              nav.userAgent.includes("Linux x86_64") &&
              nav.platform === "Linux x86_64" &&
              nav.userAgentData?.platform === "Linux"
            );
          },
          undefined,
          { timeout: 2000 },
        )
        .catch(() => false);
      process.stdout.write(
        `Editor Linux client signals verified: ${verified}\n`,
      );
      if (result) {
        assert.ok(verified);
      }
    }
    process.stdout.write(
      `Local editor document status sequence: ${documents.join(", ")}\n`,
    );
  }
  if (useDefaultFolder) {
    assert.ok(
      documents.length >= 2 && documents.every((status) => status !== 302),
    );
  }
  return result;
}

async function run(report, capture = false) {
  const start = capture ? Promise.withResolvers() : undefined;
  const root = await mkdtemp(join(tmpdir(), "l1-editor-"));
  const workspace = join(
    root,
    linuxClient ? `l1-review-${randomBytes(6).toString("hex")}` : "workspace",
  );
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
        async () => {
          if (start) {
            await start.promise;
          }
          return {
            url: `${preview}/`,
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          };
        },
      ),
    );
    stage = "local authentication";
    browser = await chromium.launch({
      channel: process.env.L1_BROWSER || "chrome",
    });
    page = await clientPage(browser);
    const login = await page.request.post(`${address}/login`, {
      form: { password },
      headers: { origin: address },
      maxRedirects: 0,
    });
    assert.ok(login.status() === 302);
    stage = "editor";
    return await exercise(
      page,
      board.origin,
      address,
      workspace,
      grant.code,
      capture ? report : undefined,
      start?.resolve,
    );
  } catch (error) {
    const step = /^Failed during [A-Za-z ]+$/.test(error.message)
      ? error.message.slice("Failed during ".length)
      : stage;
    const kind = capture ? "截图轮" : "独立计时轮";
    await report?.fail(
      page,
      `${kind}在 ${step} 阶段未通过检查，后续步骤未验证。`,
    );
    throw error;
  } finally {
    start?.resolve();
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

async function main() {
  if (!process.argv[2] || process.platform !== "darwin") {
    throw new Error("macOS binary required");
  }
  if (!process.argv.includes("--evidence")) {
    return run();
  }
  const { createEvidence } = await import("./evidence.mjs");
  const report = await createEvidence({
    title: "本机编辑器验收",
    mode: linuxClient
      ? "本机真实 code-server · 模拟 Linux 浏览器与 OpenLabs"
      : "本机真实 code-server · 模拟 OpenLabs",
    issues: [
      "使用本机已启动的编辑器和模拟云端预览。未验证线上启动、停机恢复或真实链接过期。",
      ...(interruptView
        ? ["在计时轮刷新后主动取消一次辅助视图，用于检验读回中断后的恢复。"]
        : []),
      ...(linuxClient
        ? [
            "浏览器模拟 Linux 的用户代理、平台和客户端提示。编辑器服务端和终端实际运行在 macOS。",
          ]
        : []),
      "第二轮只采集截图。为稳定记录连接状态，模拟平台在第二步截图完成后才返回预览。该等待未计入启动性能。",
    ],
  });
  try {
    process.stdout.write("Timing run without screenshots\n");
    const sample = await run(report);
    report.setTiming(
      sample.startupMs,
      `${editorTimingNote(
        sample,
      )}仅代表本机运行中的编辑器，浏览器拦截已关闭缓存。`,
    );
    process.stdout.write(
      "Evidence run in a fresh workspace, excluded from timing\n",
    );
    await run(report, true);
  } finally {
    await report.finish();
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
