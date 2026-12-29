// The authorized launcher supplies a live guard and a fresh reviewer login.
// This module never receives Vercel administration or OpenLabs credentials.
import assert from "node:assert/strict";

import { editorTimingNote, exerciseEditor } from "./editor-flow.mjs";
import { createEvidence } from "./evidence.mjs";

function previewHost(origin) {
  const url = new URL(origin);
  assert.ok(
    url.protocol === "https:" &&
      origin === url.origin &&
      !url.port &&
      /^ai-builder-l1-redo-20261229-[a-z0-9-]+\.vercel\.app$/.test(
        url.hostname,
      ),
  );
  return url.hostname;
}

export async function openBrowser(origin) {
  assert.ok(!process.env.DEBUG && !process.env.PWDEBUG);
  const host = origin
    ? previewHost(origin)
    : "ai-builder-l1-redo-20261229-*.vercel.app";
  // Do not use request interception, a local proxy or persistent profiles.
  const { chromium } = await import("playwright-core");
  return chromium.launch({
    channel: "chrome",
    args: [
      "--no-proxy-server",
      "--disable-background-networking",
      `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}, EXCLUDE *.daytonaproxy01.net`,
    ],
  });
}

// Only aggregate whitelisted numeric fields. URLs, request bodies and other
// response headers may contain private values.
export function serverTimes(value) {
  const result = {};
  for (const part of (value ?? "").split(",")) {
    const item =
      /^\s*(auth|machine|editor|preview|total)\s*;\s*dur=(\d+(?:\.\d+)?)\s*$/i.exec(
        part,
      );
    if (item && Number(item[2]) <= 60000) {
      result[item[1].toLowerCase()] = Math.round(Number(item[2]));
    }
  }
  return result;
}

const sandboxHost = (url) =>
  !url.port && /^[a-z0-9-]+\.daytonaproxy01\.net$/.test(url.hostname);

function measure(page, origin) {
  const endpoint = `${origin}/api/sandbox`;
  const network = {
    requests: 0,
    responses: [],
    documents: 0,
    sockets: 0,
    direct: true,
    opens: [],
  };
  let item;
  let start;
  const elapsed = () => Math.round(performance.now() - start);
  const observe = (url) => {
    if (
      ["localhost", "127.0.0.1", "[::1]", "openlabs.live"].includes(
        url.hostname,
      )
    ) {
      network.direct = false;
    }
  };
  page.on("request", (req) => {
    observe(new URL(req.url()));
    if (req.url() === endpoint) {
      network.requests++;
      if (item) {
        item.requestMs = elapsed();
      }
    }
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.url() === endpoint) {
      network.responses.push(response.status());
      if (item) {
        if (response.status() === 401) {
          item.challengeMs = elapsed();
        } else {
          item.gatewayMs = elapsed();
          item.server = serverTimes(response.headers()["server-timing"]);
        }
      }
    } else if (
      item &&
      url.protocol === "https:" &&
      sandboxHost(url) &&
      response.request().resourceType() === "document" &&
      response.status() === 200
    ) {
      network.documents++;
      item.documentMs ??= elapsed();
    }
  });
  page.on("framenavigated", (frame) => {
    if (
      !item ||
      frame.parentFrame() !== page.mainFrame() ||
      !URL.canParse(frame.url())
    ) {
      return;
    }
    const url = new URL(frame.url());
    if (url.protocol !== "https:" || !sandboxHost(url)) {
      return;
    }
    const opening = item;
    void frame
      .waitForLoadState("load", { timeout: 95000 })
      .then(() => {
        if (opening === item) {
          opening.frameLoadMs ??= elapsed();
        }
      })
      .catch(() => {});
  });
  page.on("websocket", (socket) => {
    const url = new URL(socket.url());
    observe(url);
    if (item && url.protocol === "wss:" && sandboxHost(url)) {
      const opening = item;
      socket.once("framereceived", () => {
        if (opening !== item) {
          return;
        }
        network.sockets++;
        item.socketMs ??= elapsed();
      });
    }
  });
  return {
    network,
    beginOpen(click) {
      start = click;
      item = {};
      network.opens.push(item);
    },
  };
}

const seconds = (value) =>
  Number.isFinite(value) && value >= 0
    ? `${(value / 1000).toFixed(3)} 秒`
    : "未测得";

function download(asset) {
  return asset?.transferSize > 0 && asset?.firstByteMs > 0
    ? asset.endMs - asset.firstByteMs
    : undefined;
}

function openingNote(entry, asset) {
  const { auth, machine, editor, preview, total } = entry.server ?? {};
  return [
    `会话请求 ${seconds(entry.requestMs)}，网关返回 ${seconds(
      entry.gatewayMs,
    )}，`,
    `文档响应 ${seconds(entry.documentMs)}，内嵌页加载 ${seconds(
      entry.frameLoadMs,
    )}，首个 WebSocket 数据帧 ${seconds(entry.socketMs)}。`,
    `函数内部另从请求起累计，授权 ${seconds(auth)}，机器就绪 ${seconds(
      machine,
    )}，编辑器就绪 ${seconds(editor)}，签发预览 ${seconds(
      preview,
    )}，总计 ${seconds(total)}。`,
    `主脚本首字节至接收完成 ${seconds(
      download(asset),
    )}，完成至工作台入口标记 ${seconds(
      asset?.toMainMs,
    )}，入口到工作台启动标记 ${seconds(asset?.restoreMs)}。`,
  ].join("");
}

export function cloudTimingNote(sample, network) {
  const [first, second] = network.opens;
  const { reopened } = sample;
  const delta = (value, baseline) =>
    !Number.isFinite(value)
      ? "未测得"
      : `${value < baseline ? "减少" : "增加"} ${seconds(
          Math.abs(value - baseline),
        )}`;
  return [
    editorTimingNote(sample),
    `首次授权检查返回 401 用时 ${seconds(
      first.challengeMs,
    )}，提交授权 ${seconds(sample.submitMs)}。`,
    openingNote(first, sample.asset),
    `对比上轮整行 43.464 秒，本轮${delta(
      sample.inputMs,
      43464,
    )}。终端 49.854 秒，本轮${delta(
      sample.startupMs,
      49854,
    )}。主脚本传输 15.004 秒，本轮${delta(
      download(sample.asset),
      15004,
    )}。本轮额外核对首键。`,
    reopened && second
      ? [
          "刷新重开从再次点击计时，复用会话。",
          openingNote(second, reopened.asset),
          `工作台 ${seconds(reopened.workbenchMs)}，原文件读回 ${seconds(
            reopened.readbackMs,
          )}，实键输入 ${seconds(reopened.firstKeyMs)}，新终端 ${seconds(
            reopened.startupMs,
          )}，Python 输出 ${seconds(
            reopened.outputMs,
          )}。读回后额外输入一键并恢复原行。`,
        ].join("")
      : "刷新重开尚未完整计时。",
    "脚本入口间隔含调度与其他模块，无法单独测定主脚本纯执行时间。",
  ].join("");
}

// Exercise Excalidraw's actual Save As command after the interaction test.
// Replace only the OS picker with an in-memory destination. An unexpected
// sensitive export must not be persisted, logged or returned from the page.
export async function checkExport(page) {
  await page.getByTestId("vscode-select").click();
  const canvas = page.locator("canvas.interactive");
  const state = await canvas.evaluateHandle((node) => {
    const view = node.ownerDocument.defaultView;
    const allowed = (value) =>
      !/(?:daytonaproxy01|__host-l1|openlabs_token|x-vercel-protection|_vercel_share|\bbearer\s|\b[a-z0-9-]{1,24}\.[\w-]{43}\b)/i.test(
        value,
      );
    const marker = (items) =>
      items.filter(
        (item) =>
          !item.isDeleted &&
          item.type === "embeddable" &&
          item.customData?.kind === "vscode" &&
          item.link === "#vscode",
      ).length === 1;
    const original = view.showSaveFilePicker;
    const anchor = view.HTMLAnchorElement.prototype;
    const click = anchor.click;
    const state = {
      done: false,
      ok: false,
      restore: () => {
        if (original) {
          view.showSaveFilePicker = original;
        }
        anchor.click = click;
      },
    };
    if (
      !allowed(JSON.stringify([view.localStorage, view.sessionStorage])) ||
      !marker(JSON.parse(view.localStorage.getItem("excalidraw") || "[]"))
    ) {
      throw new Error("Cannot verify persisted scene");
    }
    // Some headless builds expose only the download-based Save As path.
    // Keep the generated Blob in memory in that case too.
    if (typeof view.showOpenFilePicker !== "function") {
      anchor.click = async function () {
        if (
          !this.download.endsWith(".excalidraw") ||
          !this.href.startsWith("blob:")
        ) {
          return;
        }
        try {
          const data = await (await view.fetch(this.href)).text();
          state.ok = allowed(data) && marker(JSON.parse(data).elements);
        } catch {
          state.ok = false;
        } finally {
          view.URL.revokeObjectURL(this.href);
          state.done = true;
        }
      };
      return state;
    }
    view.showSaveFilePicker = async () => ({
      kind: "file",
      name: "review.excalidraw",
      async createWritable() {
        const bytes = [];
        const sink = {
          write(chunk) {
            bytes.push(chunk);
          },
          async close() {
            try {
              const data = await new view.Blob(bytes).text();
              state.ok = allowed(data) && marker(JSON.parse(data).elements);
            } finally {
              state.done = true;
            }
          },
        };
        return Object.assign(new view.WritableStream(sink), sink);
      },
    });
    return state;
  });
  try {
    await page.keyboard.press("ControlOrMeta+Shift+s");
    await page.waitForFunction((status) => status.done, state, {
      timeout: 10000,
    });
    assert.ok(await state.evaluate((status) => status.ok));
  } finally {
    await state.evaluate((status) => status.restore());
    await state.dispose();
  }
}

function watchGuard(page, check) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || page.isClosed()) {
      return;
    }
    busy = true;
    try {
      await check();
    } catch {
      await page.close().catch(() => {});
    } finally {
      busy = false;
    }
  }, 3000);
  return timer;
}

function newReport(version, temporary, previousMs = 0) {
  return createEvidence({
    title: "独立评审 · 云端工作台验收",
    mode: "受保护 Vercel Preview · 真实 OpenLabs",
    version,
    temporary,
    previousMs,
    issues: [
      "浏览器从受控入口访问站点。未进行实际关机试验。",
      "计时轮用随机 Python 文件。截图轮用同一机器、全新浏览器和新建 hello.py，不能据截图轮推算停机恢复速度。",
      "截图仅显示允许的测试内容。尚未验证自然过期和平台长时空闲判停。",
      ...(previousMs
        ? ["两轮在独立进程执行，总耗时为两轮运行时间相加，未计入中间调度等待。"]
        : []),
    ],
  });
}

// A remote runner may invoke two separate passes, with a new browser and
// platform grant each time. Only forward the numeric timing result between
// passes. Never forward any browser state, URLs or grant material.
export async function runPass({
  origin,
  version,
  accessCode,
  enter,
  check,
  workspaceName,
  launch = openBrowser,
  timing,
  capture = false,
  evidence,
}) {
  previewHost(origin);
  assert.ok(!process.env.DEBUG && !process.env.PWDEBUG);
  assert.ok(/^l1-review-[a-f0-9]{12}$/.test(workspaceName));
  assert.ok(/^[a-f0-9]{7,40}$/.test(version));
  const started = performance.now();
  const separate = !evidence;
  if (capture && separate) {
    evidence = await newReport(version, true, timing?.durationMs);
    if (timing?.sample && timing?.network) {
      evidence.setTiming(
        timing.sample.startupMs,
        cloudTimingNote(timing.sample, timing.network),
      );
    }
  }
  let stage = capture ? "截图轮访问入口" : "计时轮访问入口";
  let browser;
  let page;
  let timer;
  let partial;
  let network;
  let problem;
  const result = {};
  try {
    await check();
    browser = await launch(origin);
    page = await browser.newPage({
      locale: "en-US",
      viewport: { width: 1440, height: 980 },
      serviceWorkers: "block",
    });
    page.setDefaultNavigationTimeout(60000);
    const observed = measure(page, origin);
    network = observed.network;
    timer = watchGuard(page, check);
    await enter(page);
    await check();
    const code = await accessCode(capture);
    stage = capture ? "截图轮交互" : "计时轮交互";
    const sample = await exerciseEditor(page, origin, code, {
      cloudWorkspace: workspaceName,
      beginOpen: observed.beginOpen,
      network,
      evidence: capture ? evidence : undefined,
      onSample: capture
        ? undefined
        : (sample) => {
            partial = sample;
          },
    });
    stage = "网络与会话路径核对";
    assert.ok(
      network.direct && network.requests === 3 && network.opens.length === 2,
    );
    assert.deepEqual(network.responses, [401, 200, 200]);
    assert.ok(
      network.opens.every(
        (row) =>
          Number.isFinite(row.socketMs) && Number.isFinite(row.documentMs),
      ),
    );
    result.network = network;
    if (!capture) {
      result.sample = sample;
      evidence?.setTiming(sample.startupMs, cloudTimingNote(sample, network));
      process.stdout.write(`Review metrics ${JSON.stringify(result)}\n`);
    } else {
      stage = "白板存储与导出检查";
      await checkExport(page);
      result.exportVerified = true;
      if (timing?.sample && timing?.network) {
        evidence.setTiming(
          timing.sample.startupMs,
          `${cloudTimingNote(
            timing.sample,
            timing.network,
          )}两个浏览器各返回 401、200、200，均经云端会话接口和预览连接。白板存储与另存为文件内容经检查，仅有嵌入标记，未见预览地址及可识别授权字段。另存为使用内存目标。`,
        );
      }
    }
  } catch (error) {
    const step = /^Failed during [A-Za-z ]+$/.test(error?.message)
      ? error.message.slice(14)
      : "";
    const reason = page?.isClosed()
      ? "页面已关闭，请核对独立守卫状态。"
      : `${stage}${step ? `（${step}）` : ""}未通过。`;
    problem = new Error(reason);
    evidence ??= await newReport(version, true);
    if (partial) {
      evidence.setTiming(partial.startupMs, cloudTimingNote(partial, network));
    }
    await evidence.fail(page, reason, capture ? undefined : "10");
  } finally {
    clearInterval(timer);
    await browser?.close().catch(() => {});
    if (evidence && (problem || capture)) {
      result.report = await evidence.finish();
    }
  }
  if (problem) {
    problem.report = result.report;
    throw problem;
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}

export async function runReview(options) {
  const evidence = await newReport(options.version, false);
  const timing = await runPass({ ...options, evidence, capture: false });
  const capture = await runPass({
    ...options,
    evidence,
    capture: true,
    timing,
  });
  return {
    ...timing,
    report: capture.report,
    exportVerified: capture.exportVerified,
    captureNetwork: capture.network,
  };
}
