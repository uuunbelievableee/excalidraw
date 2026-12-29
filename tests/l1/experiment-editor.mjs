// Opt-in companion to scripts/l1/lab.py. Never run as part of the offline suite.
import { lstat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { exerciseEditor } from "./editor-flow.mjs";
import { withIsolatedChrome } from "./isolated-chrome.mjs";

const origin = "http://127.0.0.1:43173";
const isPreview = (url) =>
  /^[a-z0-9-]+\.daytonaproxy01\.net$/.test(url.hostname) && !url.port;

async function experimentAccess() {
  const [flag, folder] = process.argv.slice(2);
  if (flag !== "--authorized-experiment" || !folder || process.env.DEBUG) {
    throw new Error();
  }
  const directory = await realpath(folder);
  const path = relative(await realpath(tmpdir()), directory);
  if (!/^l1-experiment-[^/]+\/l1-access-[^/]+$/.test(path)) {
    throw new Error();
  }
  const file = join(directory, "experiment.access");
  const meta = await lstat(file);
  if (!meta.isFile() || meta.uid !== process.getuid() || meta.mode & 0o077) {
    throw new Error();
  }
  const code = await readFile(file, "utf8");
  if (!/^experiment\.[A-Za-z0-9_-]{43}$/.test(code)) {
    throw new Error();
  }
  return { code, directory };
}

// Bind both passes to the same live, private guard. The second pass may only
// reuse the machine accepted in this window. The gateway enforces the start
// limit and the independent guard remains responsible for stopping it.
async function guardWindow(directory) {
  const { state } = JSON.parse(
    await readFile(join(directory, "guard.json"), "utf8"),
  );
  const root = await realpath(state);
  const path = relative(await realpath(tmpdir()), root);
  const meta = await lstat(root);
  if (
    !/^l1-guard-[^/]+\/state$/.test(path) ||
    !meta.isDirectory() ||
    meta.uid !== process.getuid() ||
    meta.mode & 0o077
  ) {
    throw new Error();
  }
  const live = async () =>
    JSON.parse(await readFile(join(root, "ready.json"), "utf8"));
  const { pid, deadlineMs } = await live();
  if (
    !Number.isSafeInteger(pid) ||
    pid < 2 ||
    !Number.isSafeInteger(deadlineMs)
  ) {
    throw new Error();
  }
  return async (capture, minimumMs) => {
    if (capture) {
      const marker = await lstat(join(root, "start.requested"));
      if (!marker.isFile() || marker.uid !== process.getuid()) {
        throw new Error();
      }
    }
    const current = await live();
    const remaining = deadlineMs - Date.now();
    if (
      pid !== current.pid ||
      deadlineMs !== current.deadlineMs ||
      remaining < minimumMs ||
      remaining > 780000
    ) {
      throw new Error();
    }
    process.kill(pid, 0);
  };
}

async function run(code, { evidence, capture = false, guard } = {}) {
  const network = { requests: 0, responses: [], sockets: 0, documents: 0 };
  let result;
  let page;
  let incident = "浏览器初始化未成功。";
  try {
    await withIsolatedChrome(origin, async (browser) => {
      page = await browser.newPage({
        viewport: { width: 1440, height: 980 },
        locale: "en-US",
        serviceWorkers: "block",
      });
      let start;
      let socketReceivedData = false;
      let firstOrigin;
      let documentSeen = false;
      let scripts = 0;
      let lastScript = 0;
      const delta = () => Math.round(performance.now() - start);
      const report = () => {
        if (start !== undefined) {
          process.stdout.write(
            `Scripts ${scripts}, last response +${lastScript}ms, preview WebSocket data ${socketReceivedData}\n`,
          );
        }
      };
      const errors = new Map();
      if (evidence) {
        page.on("request", (request) => {
          if (request.url() === `${origin}/api/sandbox`) {
            network.requests++;
          }
        });
      }
      page.on("response", (response) => {
        if (evidence && response.url() === `${origin}/api/sandbox`) {
          network.responses.push(response.status());
        }
        const url = new URL(response.url());
        if (!isPreview(url)) {
          return;
        }
        const type = response.request().resourceType();
        const status = response.status();
        if (type === "document" && start !== undefined) {
          if (status === 200) {
            network.documents++;
          }
          process.stdout.write(
            `Preview document HTTP ${status} +${delta()}ms\n`,
          );
          if (status === 200 && !documentSeen) {
            documentSeen = true;
            if (firstOrigin) {
              process.stdout.write(
                `Preview origin reused: ${url.origin === firstOrigin}\n`,
              );
            } else {
              firstOrigin = url.origin;
            }
          }
        }
        if (type === "script" && start !== undefined) {
          scripts++;
          lastScript = delta();
        }
        if (type === "document" || status >= 400) {
          const key = `${type} HTTP ${status}`;
          errors.set(key, (errors.get(key) || 0) + 1);
        }
      });
      page.on("close", () => {
        for (const [event, count] of errors) {
          process.stdout.write(`Preview ${event} x${count}\n`);
        }
      });
      page.on("websocket", (socket) => {
        const url = new URL(socket.url());
        if (url.protocol === "wss:" && isPreview(url)) {
          const connected = start;
          socket.once("framereceived", () => {
            if (connected !== start) {
              return;
            }
            network.sockets++;
            if (!socketReceivedData) {
              socketReceivedData = true;
              process.stdout.write(
                `First preview WebSocket data +${delta()}ms\n`,
              );
            }
          });
        }
      });
      let watch;
      try {
        if (guard) {
          incident = "守卫失效、未确认本轮启动或入口剩余时间不足 180 秒。";
          await guard(capture, 180000);
          incident = "";
          watch = setInterval(() => {
            guard(capture, 5000).catch(() => {
              incident = "守卫已撤销或入口即将关闭，停止验收。";
              void page.close().catch(() => {});
            });
          }, 1000);
        }
        result = await exerciseEditor(page, origin, code, {
          evidence: capture ? evidence : undefined,
          network,
          verifyRestored:
            !capture && process.argv.includes("--verify-restored"),
          beginOpen(click) {
            report();
            start = click;
            documentSeen = false;
            scripts = lastScript = 0;
            socketReceivedData = false;
          },
        });
        if (guard) {
          incident = "本轮已结束或未确认启动归属。";
          await guard(true, 5000);
          incident = "";
        }
      } catch (error) {
        const step = /^Failed during [A-Za-z ]+$/.test(error.message)
          ? error.message.slice("Failed during ".length)
          : "editor";
        const reason = incident || `${step} 阶段未通过验证。`;
        incident = "";
        await evidence?.fail(
          page,
          `${capture ? "截图轮" : "独立计时轮"}中止，${reason}`,
        );
        throw error;
      } finally {
        clearInterval(watch);
        report();
      }
    });
  } catch (error) {
    if (incident) {
      await evidence?.fail(page, incident);
    }
    throw error;
  }
  return { ...result, network };
}

async function main() {
  const { code, directory } = await experimentAccess();
  if (!process.argv.slice(4).includes("--evidence")) {
    return run(code);
  }
  const { createEvidence } = await import("./evidence.mjs");
  const evidence = await createEvidence({
    title: "真实沙箱编辑器验收",
    mode: "本机白板 · 真实 OpenLabs",
    expectations: {
      "04": "创建独立随机命名的 Python 文件，保存并检查编辑器内容。",
    },
    issues: [
      "每轮使用不同的随机文件名以免覆盖已有文件。未验收固定文件名 hello.py。",
      "本次使用本机限时网关，不能证明部署后的启动速度或开发设备离线时的可用性。",
      "截图轮使用新浏览器和同一台运行中机器。远程编辑器画面按隐私规则遮挡，功能依据编辑器、终端和网络断言核实。",
    ],
  });
  try {
    let guard;
    try {
      guard = await guardWindow(directory);
    } catch (error) {
      await evidence.fail(undefined, "无法核实当前守卫，未开始实验。");
      throw error;
    }
    process.stdout.write("Timing run without screenshots\n");
    const { startupMs, inputMs, outputMs, network } = await run(code, {
      evidence,
      guard,
    });
    const seconds = (ms) => (ms / 1000).toFixed(3);
    const difference = inputMs - 44235;
    evidence.setTiming(
      startupMs,
      `独立无截图轮，从点击起含自动授权。首次可见输入 ${seconds(
        inputMs,
      )} 秒，相比上轮 44.235 秒${difference <= 0 ? "缩短" : "增加"} ${seconds(
        Math.abs(difference),
      )} 秒。终端就绪 ${seconds(startupMs)} 秒，Python 回显 ${seconds(
        outputMs,
      )} 秒。含刷新共 ${network.requests} 次网关请求、${
        network.documents
      } 个成功的预览文档、${network.sockets} 个收到数据的 WebSocket。`,
    );
    process.stdout.write(
      "Evidence run on the same guarded machine, excluded from timing\n",
    );
    await run(code, { evidence, capture: true, guard });
  } finally {
    await evidence.finish();
  }
}

main().catch((error) => {
  const step = /^Failed during [A-Za-z ]+$/.test(error.message)
    ? error.message
    : "check authorization, private directory and local service";
  process.stderr.write(`Experiment check failed — ${step}\n`);
  process.exitCode = 1;
});
