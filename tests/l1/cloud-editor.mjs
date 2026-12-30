// The authorized launcher supplies a live guard and a fresh reviewer login.
// This module never receives Vercel administration or OpenLabs credentials.
import assert from "node:assert/strict";

import { exerciseEditor } from "./editor-flow.mjs";
import { createEvidence } from "./evidence.mjs";

const productionOrigin = "https://ai-builder-l1-redo-20261229.vercel.app";

function boardHost(origin) {
  const url = new URL(origin);
  assert.ok(
    url.protocol === "https:" &&
      origin === url.origin &&
      !url.port &&
      (origin === productionOrigin ||
        /^ai-builder-l1-redo-20261229-[a-z0-9-]+\.vercel\.app$/.test(
          url.hostname,
        )),
  );
  return url.hostname;
}

export async function openBrowser(origin) {
  assert.ok(!process.env.DEBUG && !process.env.PWDEBUG);
  const host = origin
    ? boardHost(origin)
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

// A failed pass may stop after any observation. Never forward browser or
// exception objects to the worker, even if a future observer adds fields.
function counters(value, keys) {
  return Object.fromEntries(
    keys
      .filter((key) => Number.isSafeInteger(value?.[key]) && value[key] >= 0)
      .map((key) => [key, value[key]]),
  );
}

function cleanSample(value, reopened = false) {
  const result = counters(value, [
    "submitMs",
    "workbenchMs",
    "treeMs",
    "checkedMs",
    "hoverMs",
    "newFileMs",
    "filenameMs",
    "focusMs",
    "keySentMs",
    "firstKeyMs",
    "inputMs",
    "shortcutMs",
    "terminalFocusMs",
    "promptMs",
    "startupMs",
    "outputMs",
    "readbackMs",
  ]);
  if (value?.asset) {
    result.asset = counters(value.asset, [
      "transferSize",
      "encodedBodySize",
      "decodedBodySize",
      "startMs",
      "firstByteMs",
      "endMs",
      "toMainMs",
      "evaluationMs",
      "restoreMs",
    ]);
  }
  if (!reopened && value?.reopened) {
    result.reopened = cleanSample(value.reopened, true);
  }
  return result;
}

function cleanNetwork(value) {
  return {
    ...counters(value, ["requests", "documents", "sockets"]),
    direct: value?.direct === true,
    responses: Array.isArray(value?.responses)
      ? value.responses.filter(
          (n) => Number.isInteger(n) && n >= 100 && n <= 599,
        )
      : [],
    opens: Array.isArray(value?.opens)
      ? value.opens.slice(0, 2).map((entry) => ({
          ...counters(entry, [
            "requestMs",
            "challengeMs",
            "gatewayMs",
            "documentMs",
            "frameLoadMs",
            "socketMs",
          ]),
          server: counters(entry?.server, [
            "auth",
            "machine",
            "editor",
            "preview",
            "total",
          ]),
        }))
      : [],
  };
}

function confirmedStartup(sample) {
  const observations = [
    sample.firstKeyMs,
    sample.inputMs,
    sample.promptMs,
    sample.startupMs,
    sample.outputMs,
  ];
  return observations.every(
    (n, i) => Number.isFinite(n) && n > 0 && (!i || n >= observations[i - 1]),
  );
}

function progressNote(sample) {
  if (Number.isFinite(sample.outputMs)) {
    return "";
  }
  const progress = [
    ["startupMs", "提示符已核实，尚未读回 Python 输出"],
    ["terminalFocusMs", "终端已获焦，尚未核实新提示符"],
    ["shortcutMs", "已尝试打开新终端，尚未核实焦点"],
    ["inputMs", "已读回整行，尚未尝试打开新终端"],
    [
      "firstKeyMs",
      Number.isFinite(sample.readbackMs)
        ? "已读回重开后的实键，尚未核实新终端"
        : "已读回首键，尚未核实整行",
    ],
    ["readbackMs", "已读回原文件，尚未核实重开后的实键"],
    ["keySentMs", "已发送首键，尚未读回"],
    ["workbenchMs", "工作台可见，尚未核实键盘输入"],
    ["submitMs", "已提交授权，尚未核实工作台"],
  ].find(([key]) => Number.isFinite(sample[key]));
  return progress ? `${progress[1]}。` : "";
}

function download(asset) {
  return asset?.transferSize > 0 &&
    asset?.firstByteMs > 0 &&
    asset.endMs >= asset.firstByteMs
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
    `浏览器单独归因的主脚本执行 ${seconds(asset?.evaluationMs)}。`,
  ].join("");
}

export function cloudTimingNote(value, observed) {
  const sample = cleanSample(value);
  const [first = {}, second] = cleanNetwork(observed).opens;
  const { reopened } = sample;
  const delta = (value, baseline) =>
    !Number.isFinite(value)
      ? "未测得"
      : `${value < baseline ? "减少" : "增加"} ${seconds(
          Math.abs(value - baseline),
        )}`;
  return [
    "独立无截图轮以点击 Vs 为起点，计时包含首次自动授权。",
    confirmedStartup(sample)
      ? "已核实整行、新终端提示符及 Python 回显。"
      : `首次启动计时不完整，不判定 30 秒目标。${progressNote(sample)}`,
    `首键 p 回读 ${seconds(sample.firstKeyMs)}，整行回读 ${seconds(
      sample.inputMs,
    )}，新终端就绪 ${seconds(sample.startupMs)}，Python 回显 ${seconds(
      sample.outputMs,
    )}。`,
    `工作台可见 ${seconds(sample.workbenchMs)}，文件树可见 ${seconds(
      sample.treeMs,
    )}，查重完成 ${seconds(sample.checkedMs)}，文件树悬停 ${seconds(
      sample.hoverMs,
    )}，点击新建 ${seconds(sample.newFileMs)}，填好文件名 ${seconds(
      sample.filenameMs,
    )}，目标编辑器获焦 ${seconds(sample.focusMs)}，发送首键 ${seconds(
      sample.keySentMs,
    )}。`,
    `新终端快捷键 ${seconds(sample.shortcutMs)}，终端获焦 ${seconds(
      sample.terminalFocusMs,
    )}，匹配提示符 ${seconds(sample.promptMs)}。`,
    `首次授权检查（401）用时 ${seconds(first.challengeMs)}，提交授权 ${seconds(
      sample.submitMs,
    )}。`,
    openingNote(first, sample.asset),
    `对比上轮整行 43.464 秒，本轮${delta(
      sample.inputMs,
      43464,
    )}。终端 49.854 秒，本轮${delta(
      sample.startupMs,
      49854,
    )}。主脚本传输 15.004 秒，本轮${delta(download(sample.asset), 15004)}。`,
    reopened || second
      ? [
          "刷新重开从再次点击计时。",
          openingNote(second ?? {}, reopened?.asset),
          `工作台 ${seconds(reopened?.workbenchMs)}，原文件读回 ${seconds(
            reopened?.readbackMs,
          )}，实键输入 ${seconds(reopened?.firstKeyMs)}，新终端 ${seconds(
            reopened?.startupMs,
          )}，Python 输出 ${seconds(reopened?.outputMs)}。终端获焦 ${seconds(
            reopened?.terminalFocusMs,
          )}，匹配提示符 ${seconds(reopened?.promptMs)}。`,
          reopened?.outputMs
            ? "读回后额外输入一键并恢复原行。"
            : `刷新重开计时不完整。${progressNote(reopened ?? {})}`,
        ].join("")
      : "刷新重开尚未完整计时。",
    "入口间隔含调度与其他模块。单独执行时间仅取浏览器归因的长帧记录，缺失时不推算。",
  ].join("");
}

function setTiming(evidence, timing, suffix = "") {
  if (!timing) {
    return;
  }
  const sample = cleanSample(timing.sample ?? timing.partial);
  const network = cleanNetwork(timing.network);
  const first = network.opens[0];
  const verified =
    confirmedStartup(sample) &&
    network.direct &&
    network.responses[0] === 401 &&
    network.responses[1] === 200 &&
    Number.isFinite(first?.documentMs) &&
    Number.isFinite(first?.socketMs);
  evidence.setTiming(
    verified ? sample.startupMs : null,
    (timing.ok === false ? "独立计时轮中断，只列已核实的分段。" : "") +
      cloudTimingNote(sample, network) +
      suffix,
  );
}

// Exercise Excalidraw's actual Save As command on the selected board element.
// Replace only the OS picker with an in-memory destination. An unexpected
// sensitive export must not be persisted, logged or returned from the page.
export async function checkExport(page, { selected = false } = {}) {
  if (!selected) {
    await page.getByTestId("vscode-select").click();
  }
  const canvas = page.locator("canvas.interactive");
  const state = await canvas.evaluateHandle((node) => {
    const view = node.ownerDocument.defaultView;
    const allowed = (value) =>
      !/(?:daytonaproxy01|__host-l1|openlabs_token|x-vercel-protection|_vercel_share|\bbearer\s|\b[a-z0-9-]{1,24}\.[\w-]{43}(?![\w-]))/i.test(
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
    await page.keyboard.press(
      process.argv.includes("--linux-client")
        ? "Control+Shift+s"
        : "ControlOrMeta+Shift+s",
    );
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

function newReport(
  { origin, version },
  temporary,
  previousMs = 0,
  interrupted = false,
) {
  const production = origin === productionOrigin;
  return createEvidence({
    title: "独立评审 · 云端工作台验收",
    mode: production
      ? "Vercel Production 默认域名 · 真实 OpenLabs"
      : "受保护 Vercel Preview · 真实 OpenLabs",
    version,
    temporary,
    previousMs,
    issues: [
      production
        ? "全新云端浏览器直接访问正式白板，使用限时评审授权和隔离目录。未进行实际关机试验。"
        : "本轮检查受控评审入口，未进行实际关机试验。",
      "计时轮使用随机 Python 文件。截图轮应使用同一机器、全新浏览器和新建 hello.py，不能据截图轮推算停机恢复速度。",
      "截图仅显示允许的测试内容。尚未验证自然过期和平台长时空闲判停。",
      ...(previousMs && !interrupted
        ? ["两轮在独立进程执行，总耗时为两轮运行时间相加，未计入中间调度等待。"]
        : []),
    ],
  });
}

// Only errors constructed here can carry a private report path or counters
// into the isolated worker. Never forward a Playwright exception.
export class ReviewPassError extends Error {}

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
  exercise = exerciseEditor,
  timing,
  capture = false,
  evidence,
}) {
  const host = boardHost(origin);
  const production = origin === productionOrigin;
  assert.ok(!process.env.DEBUG && !process.env.PWDEBUG);
  assert.ok(/^l1-review-[a-f0-9]{12}$/.test(workspaceName));
  assert.ok(/^[a-f0-9]{7,40}$/.test(version));
  const started = performance.now();
  const separate = !evidence;
  if (capture && separate) {
    evidence = await newReport({ origin, version }, true, timing?.durationMs);
    setTiming(evidence, timing);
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
    if (production) {
      // No platform sign-in or preview access cookie is part of this flow.
      assert.equal((await page.context().cookies()).length, 0);
    } else {
      await enter(page);
    }
    await check();
    const code = await accessCode(capture);
    stage = capture ? "截图轮交互" : "计时轮交互";
    let captureEvidence = capture ? evidence : undefined;
    if (production && capture) {
      captureEvidence = {
        async pass(id, ...args) {
          await evidence.pass(id, ...args);
          if (/^0[1-9]$/.test(id)) {
            process.stdout.write(`Capture completed ${id}\n`);
          }
          if (id === "07") {
            // The board already has focus after resizing. Preserve independent
            // export evidence even when a subsequent reconnect is interrupted.
            result.exportVerified = await checkExport(page, { selected: true })
              .then(() => true)
              .catch(() => false);
            process.stdout.write(
              `Scene export verified ${result.exportVerified}\n`,
            );
            setTiming(
              evidence,
              timing,
              result.exportVerified
                ? "移动缩放后已核对存储与内存导出，未见预览地址或可识别的授权字段。"
                : "移动缩放后的存储与内存导出检查未通过。",
            );
          }
        },
      };
    }
    const sample = await exercise(page, origin, code, {
      cloudWorkspace: workspaceName,
      beginOpen: observed.beginOpen,
      network,
      evidence: captureEvidence,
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
    if (production) {
      const cookies = await page.context().cookies(origin);
      assert.ok(
        cookies.some(
          (item) =>
            item.name === "__Host-l1" &&
            item.domain === host &&
            item.path === "/" &&
            item.httpOnly &&
            item.secure &&
            item.sameSite === "Strict",
        ),
      );
    }
    assert.ok(
      network.opens.every(
        (row) =>
          Number.isFinite(row.socketMs) && Number.isFinite(row.documentMs),
      ),
    );
    result.network = cleanNetwork(network);
    if (!capture) {
      result.sample = cleanSample(sample);
      if (evidence) {
        setTiming(evidence, result);
      }
      process.stdout.write(`Review metrics ${JSON.stringify(result)}\n`);
    } else {
      stage = "白板存储与导出检查";
      if (production) {
        assert.equal(result.exportVerified, true);
      } else {
        await checkExport(page);
        result.exportVerified = true;
      }
      setTiming(
        evidence,
        timing,
        "独立截图轮收到 401、200、200，已核实云端会话和预览连接。白板存储与另存为文件内容经检查，仅有嵌入标记，未见预览地址及可识别授权字段。另存为使用内存目标。",
      );
    }
  } catch (error) {
    const step = /^Failed during [A-Za-z ]+$/.test(error?.message)
      ? error.message.slice(14)
      : "";
    const reason = page?.isClosed()
      ? "页面已关闭，请核对独立守卫状态。"
      : `${stage}${step ? `（${step}）` : ""}未通过。`;
    problem = new ReviewPassError(reason);
    problem.exportVerified = result.exportVerified;
    problem.network = cleanNetwork(network);
    problem.partial = cleanSample(partial);
    try {
      evidence ??= await newReport(
        { origin, version },
        true,
        Math.round(performance.now() - started),
        true,
      );
      if (!capture) {
        setTiming(evidence, {
          ok: false,
          partial: problem.partial,
          network: problem.network,
        });
      }
      await evidence.fail(page, reason, capture ? undefined : "10");
    } catch {
      // Even an unavailable report destination must not erase measured data.
    }
  } finally {
    clearInterval(timer);
    await browser?.close().catch(() => {});
    if (evidence && (problem || capture)) {
      try {
        result.report = await evidence.finish();
      } catch {
        problem ??= new ReviewPassError("报告保存失败。");
      }
    }
  }
  result.durationMs = Math.round(performance.now() - started);
  if (problem) {
    problem.report = result.report;
    problem.network ??= cleanNetwork(network);
    problem.partial ??= cleanSample(partial);
    problem.durationMs = result.durationMs;
    throw problem;
  }
  return result;
}

export async function runReview(options) {
  const evidence = await newReport(options, false);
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
