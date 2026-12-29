import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { renderReport } from "./render-report.mjs";

const checks = [
  ["白板首次加载", "画布与 VS Code 入口可见，尚未请求开机。"],
  ["点击 Vs 与启动状态", "点击后进入授权或连接状态，检查网关响应。"],
  ["VS Code 工作台", "工作台和文件树可见，预览文档及 WebSocket 正常。"],
  ["新建与保存", "创建 hello.py，保存后核对文件内容。"],
  ["Python 执行", "新终端执行文件，输出 hello。"],
  ["Ctrl+C 中断", "中断回环 HTTP 服务后，终端能继续执行命令。"],
  ["拖动与缩放", "同一元素位置和尺寸改变，工作台未被重新加载。"],
  ["刷新与重开", "恢复同一元素，显式点击后重新进入工作台。"],
  ["持久化与复跑", "打开同一文件并重新执行，核对代码与输出。"],
  ["异常现场", "遇到异常时保留经隐私处理的现场与失败阶段。"],
];

const repo = resolve(import.meta.dirname, "../..");
const elapsed = (since) => Math.round(performance.now() - since);

// The checked-out HEAD may have moved since the app was built.
async function buildRevision() {
  const file = join(repo, "excalidraw-app/build/version.json");
  const { version } = JSON.parse(await readFile(file, "utf8"));
  const hash = /-([a-f0-9]{7,40})$/.exec(version)?.[1];
  if (!hash) {
    throw new Error("Rebuild before collecting evidence");
  }
  return hash;
}

// A live workspace can already contain arbitrary files and terminal history.
// Hide the entire document, then reveal only structural panels, fixed UI text,
// the controlled Python line and known output lines. No pixels from a terminal
// canvas or an unknown file are allowed. Fall back to covering the whole frame.
async function redactWorkbench(embedded) {
  const desk = embedded.contentFrame().locator(".monaco-workbench").first();
  const safe = await desk
    .evaluate(
      (node) => {
        const doc = node.ownerDocument;
        const style = doc.createElement("style");
        style.id = "l1-capture-filter";
        style.textContent = `
      html body, html body * {visibility:hidden !important; background-image:none !important}
      html body *::before, html body *::after {visibility:hidden !important}
      html body [data-l1-safe] {visibility:visible !important}
      html body :focus {visibility:visible !important;opacity:0 !important}
    `;
        doc.head.append(style);
        const show = (el) => el.setAttribute("data-l1-safe", "");
        for (const el of doc.querySelectorAll(
          ".monaco-workbench, .part, .editor-group-container, .monaco-editor, .accessible-view, .tabs-container, .monaco-list-rows",
        )) {
          if (
            ![...el.childNodes].some(
              (child) => child.nodeType === 3 && child.textContent.trim(),
            )
          ) {
            show(el);
          }
        }
        const labels =
          /^(Explorer|EXPLORER|Open Editors|Outline|Timeline|Terminal|TERMINAL|Problems|Output|Debug Console|Ports|Python|bash|hello|ready|Keyboard interrupt received, exiting\.|print\("hello"\)|hello\.py|l1-[a-f0-9]{12}\.py)$/;
        for (const el of doc.querySelectorAll(
          ".view-line, .label-name, .title-label, .action-label, .title h2, .tab-label a",
        )) {
          if (!labels.test(el.textContent.replaceAll("\u00a0", " ").trim())) {
            continue;
          }
          const children = [...el.querySelectorAll("*")];
          if (children.every((child) => child.tagName === "SPAN")) {
            show(el);
            children.forEach(show);
          }
        }
        return (
          doc.defaultView.getComputedStyle(doc.body).visibility === "hidden" &&
          [
            ...doc.querySelectorAll(
              "canvas, img, iframe, input, textarea, video, svg",
            ),
          ].every(
            (el) =>
              doc.defaultView.getComputedStyle(el).visibility !== "visible" ||
              doc.defaultView.getComputedStyle(el).opacity === "0",
          )
        );
      },
      undefined,
      { timeout: 3500 },
    )
    .catch(() => false);
  return {
    safe,
    restore: () =>
      desk
        .evaluate(
          (node) => {
            const doc = node.ownerDocument;
            doc
              .querySelectorAll("[data-l1-safe]")
              .forEach((el) => el.removeAttribute("data-l1-safe"));
            doc.getElementById("l1-capture-filter")?.remove();
          },
          undefined,
          { timeout: 3500 },
        )
        .catch(() => {}),
  };
}

// Only capture a fresh, controlled whiteboard. Never include browser chrome,
// credential fields, platform overlays, or an unknown third-party document.
async function snapshot(page, path, failure) {
  if (
    !page ||
    page.isClosed() ||
    !(await page.locator("canvas.interactive").isVisible())
  ) {
    return false;
  }
  const mask = [
    page.locator(
      'input, textarea, [contenteditable=true], .vscode-access, iframe:not([title="VS Code"]), vercel-live-feedback',
    ),
  ];
  const embedded = page.locator('iframe[title="VS Code"]');
  let filter;
  if (await embedded.count()) {
    const local = await embedded.first().evaluate((node) => {
      try {
        const url = new node.ownerDocument.defaultView.URL(node.src);
        return (
          url.hostname === "offline.daytonaproxy01.net" &&
          url.pathname === "/" &&
          !url.search
        );
      } catch {
        return false;
      }
    });
    if (failure || (await embedded.count()) !== 1) {
      mask.push(embedded);
    } else if (!local || process.argv.includes("--redact")) {
      filter = await redactWorkbench(embedded);
      if (!filter.safe) {
        mask.push(embedded);
      }
    } else {
      mask.push(
        page
          .frameLocator('iframe[title="VS Code"]')
          .locator(
            "input[type=password], .notifications-toasts, .monaco-hover, .quick-input-widget, .accounts-viewbar, .titlebar-left, .statusbar-item.remote-kind",
          ),
      );
    }
  }
  const bytes = await page
    .screenshot({
      mask,
      maskColor: "#29384c",
      type: "png",
      timeout: 8000,
      caret: "hide",
    })
    .finally(() => filter?.restore());
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  return true;
}

export async function createEvidence({
  title,
  mode,
  issues = [],
  version,
  expectations = {},
  temporary = false,
  previousMs = 0,
}) {
  const root = temporary ? tmpdir() : join(repo, ".l1-evidence");
  if (
    !Number.isSafeInteger(previousMs) ||
    previousMs < 0 ||
    previousMs > 900000
  ) {
    throw new Error("Invalid previous pass duration");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) {
    throw new Error("Invalid evidence root");
  }
  const startedAt = new Date().toISOString();
  const dir = await mkdtemp(
    join(root, `${startedAt.slice(0, 19).replaceAll(":", "")}Z-`),
  );
  const start = performance.now();
  let last = start;
  const steps = checks.map(([name, expected], index) => {
    const id = String(index + 1).padStart(2, "0");
    return {
      id,
      title: name,
      expected: expectations[id] ?? expected,
      actual: "本轮未验证。",
      status: "untested",
      ms: null,
      image: false,
    };
  });
  const data = {
    title,
    mode,
    issues: [...issues],
    version: version ?? (await buildRevision()),
    startedAt,
    totalMs: 0,
    performanceMs: null,
    performanceNote: "尚无独立的无截图启动计时样本。",
    steps,
  };
  const dest = join(dir, "index.html");
  async function save() {
    data.totalMs = previousMs + elapsed(start);
    await writeFile(join(dir, "partial.html"), renderReport(data), {
      mode: 0o600,
    });
    await rename(join(dir, "partial.html"), dest);
  }
  await save();
  if (!temporary) {
    process.stdout.write(`Evidence report ${dest}\n`);
  }
  return {
    setTiming(ms, note) {
      data.performanceMs = ms;
      data.performanceNote = note;
      last = performance.now();
    },
    async pass(id, page, actual, { partial = false } = {}) {
      const step = steps.find((item) => item.id === id);
      if (!step || id === "10" || step.status !== "untested" || step.image) {
        throw new Error("Invalid stage");
      }
      const ms = elapsed(last);
      if (!(await snapshot(page, join(dir, `${id}.png`), false))) {
        throw new Error("No safe capture");
      }
      Object.assign(step, {
        actual,
        ms,
        image: true,
        status: partial ? "untested" : "pass",
      });
      await save();
      last = performance.now();
    },
    async fail(page, reason, id) {
      const ms = elapsed(last);
      const failed = steps.find(
        (item) =>
          item.status === "untested" &&
          item.id !== "10" &&
          (!id || item.id === id),
      );
      if (failed) {
        Object.assign(failed, { ms, actual: reason, status: "fail" });
      }
      const image = await snapshot(page, join(dir, "10.png"), true).catch(
        () => false,
      );
      Object.assign(steps[9], {
        status: "fail",
        ms,
        actual: image ? reason : `${reason} 无可安全保存的白板画面。`,
        image,
      });
      data.issues.push(reason);
      await save();
    },
    async finish() {
      if (steps[9].status === "untested") {
        Object.assign(steps[9], {
          status: "na",
          actual: "本轮已执行步骤未出现异常。",
        });
      }
      await save();
      return dest;
    },
  };
}
