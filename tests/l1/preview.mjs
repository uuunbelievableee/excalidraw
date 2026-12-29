// Opt-in only. Exercise the protected Preview without enabling OpenLabs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import { chromium, request } from "playwright";

import { checkRestored, moveAndResize } from "./editor-geometry.mjs";
import { createEvidence } from "./evidence.mjs";

const project = "ai-builder-l1-redo-20261229";
const [flag, origin, revision] = process.argv.slice(2);
const proxy = process.env.HTTPS_PROXY
  ? { server: process.env.HTTPS_PROXY }
  : undefined;

// Keep privileged API calls outside Chromium. Never return the CLI's process
// result or its errors, which may include account data or automation secrets.
function api(path, patch) {
  const args = ["api", path, "--raw"];
  if (patch) {
    args.push("--method", "PATCH", "--input", "-");
  }
  const result = spawnSync(process.env.L1_VERCEL_CLI || "vercel", args, {
    cwd: tmpdir(),
    timeout: 25000,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    input: patch ? JSON.stringify(patch) : undefined,
  });
  if (result.status !== 0) {
    throw new Error("Project API failed");
  }
  return JSON.parse(result.stdout);
}

async function check() {
  const url = new URL(origin);
  assert.ok(
    flag === "--authorized-preview" &&
      !process.env.DEBUG &&
      !process.env.PWDEBUG,
  );
  assert.ok(
    url.protocol === "https:" &&
      url.origin === origin &&
      !url.port &&
      /^[a-f0-9]{7,40}$/.test(revision),
  );
  assert.ok(
    url.hostname.startsWith(`${project}-`) &&
      url.hostname.endsWith(".vercel.app"),
  );
  const projectPath = `/v9/projects/${project}`;
  const details = api(projectPath);
  assert.ok(
    details.name === project &&
      !details.link &&
      details.ssoProtection?.deploymentType,
  );
  const deployment = details.latestDeployments.find(
    (item) => item.url === url.hostname,
  );
  assert.ok(deployment?.readyState === "READY" && deployment.target === null);

  const report = await createEvidence({
    title: "独立 Preview 访问验收",
    mode: "真实 Vercel Preview · 真实沙箱未启用",
    version: revision,
    expectations: {
      "01": "匿名访问受限。经项目授权后，正确版本的白板与入口可见，未请求开机。",
      "02": "无平台配置时，点击只触发一次网关请求，返回禁用状态，不能开机。",
      "07": "拖动并缩放未连接的白板嵌入元素，核对位置、尺寸和身份。",
      "08": "刷新保留相同的元素和几何信息，不自动开机。再次进入编辑器需另行授权。",
    },
    issues: [
      "本轮仅验收已部署的白板与访问保护。真实开机未获授权，无法测量 30 秒目标。",
      "移动与刷新验证的是未连接的元素。工作台、文件、终端和停机恢复仍需真实实验。",
    ],
  });
  let page;
  let browser;
  let client;
  let step = "01";
  let stage = "检查匿名访问";
  const bypassPath = `/v1/projects/${project}/protection-bypass`;
  const secret = randomBytes(16).toString("hex");
  let requested = false;
  const progress = (label) => {
    stage = label;
    process.stdout.write(`${label}\n`);
  };
  try {
    client = await request.newContext({ proxy, timeout: 45000 });
    for (const path of ["/", "/api/sandbox"]) {
      const response = await client.fetch(origin + path, {
        method: path === "/" ? "GET" : "POST",
        maxRedirects: 0,
      });
      const status = response.status();
      process.stdout.write(`Anonymous HTTP ${status}\n`);
      const redirect =
        [302, 303, 307, 308].includes(status) &&
        new URL(response.headers().location, origin).origin ===
          "https://vercel.com";
      assert.ok(redirect || [401, 403].includes(status));
    }
    await client.dispose();
    client = await request.newContext({ proxy, timeout: 45000 });
    progress("申请本轮自动验收访问权限");
    requested = true;
    const created = api(bypassPath, {
      generate: { secret, note: "L1 Preview browser check" },
    });
    assert.ok(Object.hasOwn(created.protectionBypass, secret));
    const viaServer = async (target, options = {}) => {
      assert.equal(new URL(target).origin, origin);
      const send = () =>
        client.fetch(target, {
          ...options,
          maxRedirects: 0,
          headers: { ...options.headers, "x-vercel-protection-bypass": secret },
        });
      let result = await send().catch(async (err) => {
        if (options.method) {
          throw err;
        }
        process.stdout.write("Retrying an interrupted static GET\n");
        return send();
      });
      // A freshly generated permission can reach different edges at different
      // times. Never follow a redirect or replay an action.
      for (const interval of [2500, 5000, 10000]) {
        if (
          options.method ||
          result.status() !== 302 ||
          new URL(result.headers().location, origin).origin !==
            "https://vercel.com"
        ) {
          break;
        }
        process.stdout.write(
          "Read redirected to login, waiting for permission\n",
        );
        await delay(interval);
        result = await send();
      }
      return result;
    };
    progress("核对线上版本与静态文件隔离");
    await delay(5500);
    const version = await viaServer(`${origin}/version.json`);
    process.stdout.write(`Version HTTP ${version.status()}\n`);
    assert.equal(version.status(), 200);
    assert.ok((await version.json()).version.endsWith(`-${revision}`));
    for (const path of [
      "/server/gateway.mjs",
      "/api/sandbox.mjs",
      "/vercel.json",
    ]) {
      const response = await viaServer(origin + path);
      process.stdout.write(`Private path HTTP ${response.status()}\n`);
      const denied =
        response.status() === 302 &&
        new URL(response.headers().location, origin).origin ===
          "https://vercel.com";
      assert.ok(denied || [403, 404, 405, 503].includes(response.status()));
    }
    progress("打开真实白板");
    browser = await chromium.launch({ channel: "chrome" });
    page = await browser.newPage({
      serviceWorkers: "block",
      locale: "en-US",
      viewport: { width: 1440, height: 980 },
    });
    page.setDefaultTimeout(30000);
    let calls = 0;
    let rejected = false;
    const errors = [];
    const fonts = new Set();
    page.on("pageerror", () => {
      errors.push(true);
      process.stdout.write("Preview JavaScript error\n");
    });
    // Only forward the expected static GETs and empty same-origin POST.
    // Authentication is added by the test runner and never by page scripts.
    await page.route("**/*", async (route) => {
      const req = route.request();
      const target = new URL(req.url());
      if (target.origin !== origin) {
        return route.abort();
      }
      const action = target.pathname === "/api/sandbox";
      if (action) {
        calls++;
      }
      if (
        action
          ? req.method() !== "POST" ||
            req.postData() !== "{}" ||
            !!target.search
          : req.method() !== "GET"
      ) {
        rejected = true;
        return route.abort();
      }
      try {
        const response = await viaServer(
          req.url(),
          action
            ? {
                method: "POST",
                data: "{}",
                headers: { "content-type": "application/json", origin },
              }
            : {},
        );
        if (
          req.resourceType() === "font" &&
          response.status() === 200 &&
          /\/Assistant-(Regular|Medium|SemiBold|Bold)\.woff2$/.test(
            target.pathname,
          )
        ) {
          fonts.add(target.pathname);
        }
        if (response.status() >= 300) {
          process.stdout.write(
            `Preview ${req.resourceType()} HTTP ${response.status()}\n`,
          );
        }
        if (response.status() >= 300 && response.status() < 400) {
          return route.abort();
        }
        if (
          req.resourceType() === "script" ||
          req.resourceType() === "stylesheet"
        ) {
          process.stdout.write(
            `Preview ${req.resourceType()} bytes ${
              (await response.body()).length
            }\n`,
          );
        }
        await route.fulfill({ response });
      } catch {
        process.stdout.write(
          `Unable to deliver Preview ${req.resourceType()}\n`,
        );
        await route.abort().catch(() => {});
      }
    });
    const first = await page.goto(origin, {
      waitUntil: "domcontentloaded",
      timeout: 105000,
    });
    assert.equal(first.status(), 200);
    await page.locator("canvas.interactive").waitFor();
    const button = page.getByTestId("toolbar-vscode");
    await button.waitFor();
    progress("核对站内四种备用字体");
    const fontCount = await button.evaluate(async (node) => {
      const faces = await Promise.all(
        [400, 500, 600, 700].map((weight) =>
          node.ownerDocument.fonts.load(`${weight} 16px Assistant`),
        ),
      );
      return faces.filter(
        (items) =>
          items.length > 0 && items.every((face) => face.status === "loaded"),
      ).length;
    });
    assert.equal(fontCount, 4);
    assert.equal(fonts.size, 4);
    assert.ok(!calls && !rejected && !errors.length);
    await report.pass(
      "01",
      page,
      "匿名请求被拒绝。授权访问白板返回 200，版本一致。三个非公开路径均未返回源码。已阻止站外资源，站内四种界面字重均返回 200 并成功加载。白板初始化时网关请求为零。",
    );
    step = "02";
    progress("核验 Vs 禁用响应");
    const [response] = await Promise.all([
      page.waitForResponse(`${origin}/api/sandbox`),
      button.click(),
    ]);
    process.stdout.write(`Authorized gateway HTTP ${response.status()}\n`);
    assert.equal(response.status(), 503);
    assert.match(response.headers()["cache-control"], /no-store/);
    assert.equal((await response.json()).error, "disabled");
    await page
      .getByText("Cloud VS Code is disabled on this site.")
      .first()
      .waitFor();
    assert.equal(await page.locator('iframe[title="VS Code"]').count(), 0);
    assert.ok(calls === 1 && !rejected);
    await report.pass(
      "02",
      page,
      "点击仅发出一次空请求。网关返回 503 和禁用标记，禁止缓存。白板明确提示未启用云端 VS Code，没有建立编辑器连接。",
    );
    step = "07";
    progress("移动和缩放未连接的元素");
    const { resized } = await moveAndResize(page);
    await report.pass(
      "07",
      page,
      "元素向右下方移动，宽高均缩小。已核对实际边界和白板保存数据。",
    );
    step = "08";
    progress("刷新并核对持久化");
    await page.reload({ waitUntil: "domcontentloaded", timeout: 105000 });
    await page.getByTestId("vscode-open").waitFor();
    await checkRestored(page, resized);
    assert.ok(calls === 1 && !rejected && !errors.length);
    await report.pass(
      "08",
      page,
      "刷新后元素标识、坐标和尺寸一致，没有新的开机请求。未验证真实工作台恢复。",
      { partial: true },
    );
    progress("Preview 白板与门禁验收通过");
  } catch (error) {
    const line = error.stack?.match(/preview\.mjs:(\d+):/)?.[1];
    process.stderr.write(
      `Preview check did not pass at ${stage} (${line || "unknown"})\n`,
    );
    await report.fail(page, `${stage}未通过，未记录原始请求或异常文本。`, step);
    process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    await client?.dispose().catch(() => {});
    try {
      if (requested) {
        // Revoke directly, even if a cached project read omits a new grant.
        api(bypassPath, { revoke: { secret, regenerate: false } });
        assert.ok(
          !Object.hasOwn(api(projectPath).protectionBypass || {}, secret),
        );
        process.stdout.write(
          "Temporary automation permission absent after check\n",
        );
      }
    } catch {
      process.stderr.write(
        "Automation permission cleanup needs verification\n",
      );
      await report.fail(
        undefined,
        "临时验收权限撤销尚未确认，需要回查新项目。",
        "10",
      );
      process.exitCode = 1;
    }
    await report.finish();
  }
}

check().catch(() => {
  process.stderr.write("Preview preflight failed. Check project and login.\n");
  process.exitCode = 1;
});
