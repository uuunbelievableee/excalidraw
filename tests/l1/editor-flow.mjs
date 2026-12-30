import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { checkRestored, moveAndResize } from "./editor-geometry.mjs";

// The terminal's accessible buffer wraps a long prompt. Preserve whitespace
// inside the echoed command, including spaces at the boundary of two lines.
export const followsCommand = (lines, index, command) => {
  if (!command) {
    return true;
  }
  const echo = lines.slice(0, index);
  return (
    echo.join("").trimEnd().endsWith(command) ||
    echo
      .map((line) => line.trim())
      .join("")
      .endsWith(command) ||
    echo
      .slice(-2)
      .map((line) => line.trim())
      .join(" ")
      .endsWith(command)
  );
};

export function matchesOutput(lines, index, pattern, command, completion) {
  return (
    pattern.test(lines[index].trim()) &&
    (completion
      ? lines[index + 1]?.trim() === completion
      : followsCommand(lines, index, command))
  );
}

// Only the screenshot-free pass returns these fixed, click-relative metrics.
export function editorTimingNote(sample) {
  const seconds = (ms) => `${(ms / 1000).toFixed(3)} 秒`;
  return [
    "独立无截图轮，均从点击 Vs 起算，含首次自动授权。",
    `首键 p 回读 ${seconds(sample.firstKeyMs)}，整行回读 ${seconds(
      sample.inputMs,
    )}，新终端就绪 ${seconds(sample.startupMs)}，Python 回显 ${seconds(
      sample.outputMs,
    )}。`,
    "30 秒要求整行和新提示符均已核实，且已退出终端辅助视图。",
    `工作台可见 ${seconds(sample.workbenchMs)}，文件树可见 ${seconds(
      sample.treeMs,
    )}，提交文件名 ${seconds(sample.filenameMs)}，目标编辑器获焦 ${seconds(
      sample.focusMs,
    )}，发送首键 ${seconds(sample.keySentMs)}。`,
    `新终端快捷键 ${seconds(sample.shortcutMs)}，终端获焦 ${seconds(
      sample.terminalFocusMs,
    )}，匹配提示符 ${seconds(sample.promptMs)}。`,
  ].join("");
}

// Collect same-frame performance counters only. Never serialize navigation
// entries, resource URLs, usernames, or the contents of an editor.
async function reportAssets(iframe) {
  const metrics = await iframe.locator(".monaco-workbench").evaluate((node) => {
    const view = node.ownerDocument.defaultView;
    const entries = view.performance.getEntriesByType("resource");
    return ["workbench.js", "workbench.css", "nls.messages.js"].map((asset) => {
      const item = entries.find((entry) =>
        new view.URL(entry.name).pathname.endsWith(`/${asset}`),
      );
      if (!item) {
        return { asset, observed: false };
      }
      const { transferSize, encodedBodySize, decodedBodySize } = item;
      // These are VS Code's own marks, not a JavaScript CPU profile.
      const mark = (name) =>
        view.performance.getEntriesByName(name, "mark")[0]?.startTime;
      const main = mark("code/didLoadWorkbenchMain");
      const restored = mark("code/didStartWorkbench");
      // Observe only an attributed script evaluation, not unrelated long
      // tasks or callbacks. Some browsers do not expose this entry.
      const script =
        asset === "workbench.js" &&
        view.PerformanceObserver?.supportedEntryTypes?.includes(
          "long-animation-frame",
        )
          ? view.performance
              .getEntriesByType("long-animation-frame")
              .flatMap((frame) => frame.scripts ?? [])
              .find(
                (event) =>
                  ["module-script", "classic-script"].includes(
                    event.invokerType,
                  ) &&
                  event.sourceURL === item.name &&
                  event.executionStart > 0 &&
                  event.startTime + event.duration >= event.executionStart,
              )
          : undefined;
      return {
        asset,
        transferSize,
        encodedBodySize,
        decodedBodySize,
        startMs: Math.round(item.startTime),
        firstByteMs: Math.round(item.responseStart),
        endMs: Math.round(item.responseEnd),
        ...(script
          ? {
              evaluationMs: Math.round(
                script.startTime + script.duration - script.executionStart,
              ),
            }
          : {}),
        ...(asset === "workbench.js" && main >= item.responseEnd
          ? {
              toMainMs: Math.round(main - item.responseEnd),
              ...(restored >= main
                ? { restoreMs: Math.round(restored - main) }
                : {}),
            }
          : {}),
      };
    });
  });
  process.stdout.write(
    `Document-relative asset metrics ${JSON.stringify(metrics)}\n`,
  );
  return metrics[0];
}

// Never echo a Playwright error. It may include a signed preview or input value.
export async function exerciseEditor(
  page,
  origin,
  code,
  {
    workspace,
    beginOpen,
    verifyRestored = false,
    evidence,
    network,
    releaseStart,
    cloudWorkspace,
    onSample,
  } = {},
) {
  let stage = "setup";
  const fileName =
    workspace || (cloudWorkspace && evidence)
      ? "hello.py"
      : `l1-${randomBytes(6).toString("hex")}.py`;
  const elapsed = (start) => Math.round(performance.now() - start);
  try {
    page.setDefaultTimeout(workspace ? 12500 : 35000);
    const button = page.getByTestId("toolbar-vscode");
    const iframe = page.frameLocator('iframe[title="VS Code"]');
    const files = iframe.locator(".explorer-folders-view .monaco-list");
    const keyboard = page.keyboard;
    const linuxClient =
      process.platform === "linux" || process.argv.includes("--linux-client");
    const saveKey = linuxClient ? "Control+s" : "ControlOrMeta+s";
    stage = "enrollment";
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await button.click({ trial: true });
    if (cloudWorkspace) {
      assert.ok(/^l1-review-[a-f0-9]{12}$/.test(cloudWorkspace));
      assert.ok(
        new URL(page.url()).origin === origin && network.requests === 0,
      );
    }
    if (evidence) {
      stage = "whiteboard";
      await page.locator("canvas.interactive").waitFor();
      assert.equal(network.requests, 0);
      assert.equal(await page.locator('iframe[title="VS Code"]').count(), 0);
      await evidence.pass(
        "01",
        page,
        "交互画布与 VS Code 按钮可见，开机请求为 0 次。",
      );
    }
    stage = "enrollment";
    const click = performance.now();
    beginOpen?.(click);
    await button.click();
    const input = page.getByTestId("vscode-access-code");
    if (cloudWorkspace) {
      await input.waitFor();
      assert.ok(new URL(page.url()).origin === origin);
      assert.deepEqual(network.responses, [401]);
    }
    await input.fill(code);
    const submit = performance.now();
    const sample = { submitMs: Math.round(submit - click) };
    const record = (target, update) => {
      Object.assign(target, update);
      if (!evidence) {
        onSample?.(sample);
      }
    };
    record(sample, {});
    const workbenchMs = await workbench(click, async () => {
      if (!evidence) {
        return input.press("Enter");
      }
      try {
        stage = "startup";
        assert.deepEqual(network.responses, [401]);
        await Promise.all([
          page.waitForRequest(`${origin}/api/sandbox`),
          input.press("Enter"),
        ]);
        await input.waitFor({ state: "detached" });
        await page.getByText("Connecting to the cloud workspace…").waitFor();
        assert.equal(await button.isDisabled(), true);
        await evidence.pass(
          "02",
          page,
          "匿名请求返回 401。提交授权后已请求工作区，显示连接状态，启动按钮暂时禁用。",
        );
      } finally {
        // Only the local screenshot run holds the simulated start response.
        releaseStart?.();
      }
    });
    record(sample, { workbenchMs });
    await files.first().waitFor();
    const treeMs = elapsed(click);
    record(sample, { treeMs });
    if (evidence) {
      assert.deepEqual(network.responses, [401, 200]);
      assert.ok(network.documents > 0 && network.sockets > 0);
      await evidence.pass(
        "03",
        page,
        "网关与编辑器文档均返回 200，收到 WebSocket 数据，工作台和文件树可见。",
      );
    }
    stage = "create Python file";
    if (cloudWorkspace) {
      // Refuse even an empty existing tab. The destination is also checked on
      // the exact Monaco model before the first key is sent.
      const [existingFiles, existingTabs] = await Promise.all([
        files.first().getByText(fileName, { exact: true }).count(),
        iframe.locator(`.monaco-editor[data-uri$="/${fileName}"]`).count(),
      ]);
      assert.equal(existingFiles, 0);
      assert.equal(existingTabs, 0);
      record(sample, { checkedMs: elapsed(click) });
    }
    await files.first().hover();
    record(sample, { hoverMs: elapsed(click) });
    await iframe.locator(".codicon-new-file").first().click();
    record(sample, { newFileMs: elapsed(click) });
    const filename = iframe.locator(".explorer-folders-view input").first();
    await filename.fill(fileName);
    const filenameMs = elapsed(click);
    record(sample, { filenameMs });
    await filename.press("Enter");
    stage = "first editor key";
    // Both filenames are strictly controlled test names. Check the editor
    // model, since the previous tab may remain visible during a transition.
    const folder = cloudWorkspace ? `/${cloudWorkspace}` : "";
    const editorFor = (name) =>
      iframe
        .locator(
          `.editor-instance .monaco-editor[data-uri$="${folder}/${name}"]:visible`,
        )
        .first();
    const editor = editorFor(fileName);
    await editor.waitFor();
    const waitForFocus = () =>
      editor
        .locator("textarea:focus, .native-edit-context:focus")
        .first()
        .waitFor({ state: "attached" });
    await waitForFocus();
    const focusMs = elapsed(click);
    // The navigation indicator is opaque even though it permits pointer input.
    await page
      .locator(".vscode-embed__frame .vscode-embed__status")
      .waitFor({ state: "hidden" });
    const keySentMs = elapsed(click);
    record(sample, { focusMs, keySentMs });
    await keyboard.press("p");
    await editor
      .locator(".view-line")
      .filter({ hasText: /^p$/ })
      .first()
      .waitFor();
    const firstKeyMs = elapsed(click);
    record(sample, { firstKeyMs });
    stage = "save Python file";
    await keyboard.insertText('rint("hello")');
    const verifyLine = (model) =>
      model
        .locator(".view-line")
        .filter({ hasText: /^print\("hello"\)$/ })
        .first()
        .waitFor();
    await verifyLine(editor);
    const inputMs = elapsed(click);
    record(sample, { inputMs });
    process.stdout.write(
      `First editor key observed after ${firstKeyMs}ms from click\n` +
        `Editor input observed after ${inputMs}ms from click, ${elapsed(
          submit,
        )}ms from authorization\n`,
    );
    await keyboard.press(saveKey);
    if (workspace) {
      const file = join(workspace, fileName);
      for (let n = 0; n < 50; n++) {
        if (
          (await readFile(file, "utf8").catch(() => "")).trim() ===
          'print("hello")'
        ) {
          break;
        }
        await delay(100);
      }
      assert.ok((await readFile(file, "utf8")).trim() === 'print("hello")');
    }
    if (evidence) {
      await iframe
        .locator(".tab.active:not(.dirty)")
        .getByText(fileName, { exact: true })
        .first()
        .waitFor();
      await evidence.pass(
        "04",
        page,
        workspace
          ? '新建 hello.py，已读回首键 p，编辑器和本机文件均包含 print("hello")。'
          : cloudWorkspace
          ? '独立目录下新建 hello.py，读回首键 p 和 print("hello")，保存后未保存标志消失。'
          : "新建测试文件，读回首键 p 和整行代码，保存后未保存标志消失。",
      );
    }
    async function workbench(start, trigger) {
      stage = "gateway";
      const [response] = await Promise.all([
        page.waitForResponse(`${origin}/api/sandbox`, { timeout: 57000 }),
        trigger(),
      ]);
      process.stdout.write(
        `Gateway HTTP ${response.status()} after ${elapsed(
          start,
        )}ms from click\n`,
      );
      assert.ok(response.ok());
      stage = "workbench";
      // The 30 s goal is a metric, not a reason to skip functional checks.
      await iframe.locator(".monaco-workbench").waitFor({ timeout: 95000 });
      const visibleMs = elapsed(start);
      process.stdout.write(
        `Workbench visible after ${visibleMs}ms from click\n`,
      );
      return visibleMs;
    }
    async function terminal(from, target) {
      // Open a new shell even if a previous terminal has been restored.
      const terminals = iframe.locator(".xterm");
      // Reconnection can insert a restored shell before the active one.
      // Keep the new, focused terminal's identity instead of a list index.
      await terminals.evaluateAll((nodes) => {
        for (const node of nodes) {
          node.setAttribute("data-l1-terminal", "restored");
        }
      });
      const shortcutMs = elapsed(from);
      record(target, { shortcutMs });
      await keyboard.press("Control+Shift+Backquote");
      const term = iframe.locator(
        ".xterm:not([data-l1-terminal]):has(.xterm-helper-textarea:focus)",
      );
      await term.evaluate((node) =>
        node.setAttribute("data-l1-terminal", "current"),
      );
      currentTerminal = iframe.locator('.xterm[data-l1-terminal="current"]');
      await focusTerminal();
      const terminalFocusMs = elapsed(from);
      record(target, { terminalFocusMs });
      // Remote shells can still be booting when xterm has keyboard focus.
      const { observed } = await output(/[$#%❯➜>]\s*$/);
      const promptMs = Math.round(observed - from);
      // Keep the previous cutoff after Escape restores the terminal.
      const startupMs = elapsed(from);
      record(target, { promptMs, startupMs });
      process.stdout.write(
        `Fresh shell prompt observed after ${startupMs}ms from click\n`,
      );
      return { shortcutMs, terminalFocusMs, promptMs, startupMs };
    }
    async function palette(title) {
      await keyboard.press("F1");
      const box = iframe.locator(".quick-input-widget input:focus").first();
      await box.waitFor({ timeout: 3500 });
      await box.fill(`>${title}`);
      await iframe
        .locator(".quick-input-list .monaco-list-row.focused")
        .filter({ hasText: title })
        .first()
        .waitFor({ timeout: 3500 });
      await keyboard.press("Enter");
    }
    async function requestBuffer() {
      const lines = iframe.locator(".accessible-view .view-line");
      if (linuxClient) {
        // Avoid a platform shortcut which may be consumed by the terminal.
        await palette("Open Accessible View");
      } else {
        await keyboard.press("Alt+F2");
      }
      await lines.first().waitFor({ timeout: 4500 });
      return lines;
    }
    async function openBuffer() {
      try {
        return await requestBuffer();
      } catch (error) {
        if (!linuxClient || error.name !== "TimeoutError") {
          throw error;
        }
        // An output update can dismiss the palette or its accessible view.
        // Retry the read only, in the same shell. Never replay any command.
        const overlay = iframe
          .locator(".quick-input-widget:visible, .accessible-view:visible")
          .first();
        if (await overlay.isVisible()) {
          await keyboard.press("Escape");
          await overlay.waitFor({ state: "hidden", timeout: 2000 });
        }
        await focusTerminal();
        process.stdout.write("Retrying terminal view read once\n");
        return requestBuffer();
      }
    }
    // Read the terminal through VS Code's built-in Accessible View. This also
    // works with the default GPU renderer and without changing user settings.
    async function output(pattern, precedingCommand, completion) {
      // Each palette round trip costs time on the shared worker. After a
      // command with a completion marker, bound the total readback wait.
      const deadline = completion ? performance.now() + 18000 : Infinity;
      for (
        let attempt = 0;
        attempt < (workspace ? 16 : 42) && performance.now() < deadline;
        attempt++
      ) {
        await delay(attempt === 0 ? 100 : 350);
        const lines = await openBuffer();
        const rawLines = (await lines.allTextContents()).map((line) =>
          line.replaceAll("\u00a0", " "),
        );
        const visible = rawLines.map((line) => line.trim());
        const match = visible.find((_, index) =>
          matchesOutput(rawLines, index, pattern, precedingCommand, completion),
        );
        const observed = performance.now();
        if (!match && (attempt === 2 || attempt === 15)) {
          const has = (re) => visible.some((line) => re.test(line));
          process.stdout.write(
            `${JSON.stringify({
              lines: visible.length,
              echoed: visible.some((line) => line.includes(fileName)),
              missingFile: has(/No such file|can't open file/),
              missingPython: has(/command not found|python3: not found/),
              syntax: has(/SyntaxError/),
              prompt: has(/[$#%❯➜>]/),
              hello: has(/hello/),
              error: has(/error|failed/i),
            })}\n`,
          );
        }
        await keyboard.press("Escape");
        await lines.first().waitFor({ state: "hidden" });
        if (match) {
          return { match, observed };
        }
      }
      throw new Error("Terminal output absent");
    }
    async function focusTerminal() {
      const input = currentTerminal.locator(".xterm-helper-textarea:focus");
      const screen = currentTerminal.locator(".xterm-screen");
      // A late session restore can select another group. Find the marked
      // shell through VS Code's UI. Never type or accept output in a substitute.
      if (!(await screen.isVisible())) {
        const groups = await iframe.locator(".xterm").count();
        for (let i = 0; i < Math.min(groups, 5); i++) {
          assert.equal(await currentTerminal.count(), 1);
          await palette("Focus Next Terminal Group");
          await delay(150);
          if (await screen.isVisible()) {
            process.stdout.write("Reselected the original terminal group\n");
            break;
          }
        }
        assert.ok(await screen.isVisible());
      }
      if (!(await input.count())) {
        await screen.click();
      }
      await input.waitFor({ state: "attached" });
    }
    async function command(text) {
      await focusTerminal();
      await keyboard.type(text, { delay: 8 });
      await keyboard.press("Enter");
    }
    async function terminalShot(id, actual) {
      if (!evidence) {
        return;
      }
      if (workspace && !process.argv.includes("--redact")) {
        return evidence.pass(id, page, actual);
      }
      const view = iframe.locator(".accessible-view .view-line").first();
      await openBuffer();
      try {
        await view.waitFor();
        await evidence.pass(id, page, actual);
      } finally {
        await keyboard.press("Escape");
        await view.waitFor({ state: "hidden" });
        if (id === "05") {
          await focusTerminal();
        }
      }
    }
    let currentTerminal;
    if (!evidence && onSample) {
      record(sample, { asset: await reportAssets(iframe) });
    }
    stage = "open terminal";
    await terminal(click, sample);
    stage = "execute Python";
    await command(`python3 ${fileName}`);
    await output(/^hello$/, `python3 ${fileName}`);
    const outputMs = elapsed(click);
    const outputSinceAuthMs = elapsed(submit);
    record(sample, { outputMs });
    if (!evidence) {
      process.stdout.write(
        `Editor milestones from click ${JSON.stringify(sample)}\n`,
      );
    }
    await terminalShot(
      "05",
      "在新终端执行 Python，已核对命令和紧随其后的独立输出行 hello。",
    );
    process.stdout.write(
      `PASS saved file and Python output after ${outputMs}ms from click, ${outputSinceAuthMs}ms from authorization\n`,
    );
    sample.asset ??= await reportAssets(iframe);
    stage = "start HTTP server";
    await command("python3 -m http.server 0 --bind 127.0.0.1");
    const { match: serving } = await output(/Serving HTTP on/);
    const match = serving.match(/port (\d+)/);
    assert.ok(match);
    const server = `http://127.0.0.1:${match[1]}/${fileName}`;
    if (workspace) {
      assert.equal((await fetch(server)).status, 200);
    }
    stage = "interrupt HTTP server";
    await focusTerminal();
    await keyboard.press("Control+c");
    await output(/Keyboard interrupt/);
    if (workspace) {
      await assert.rejects(fetch(server));
    }
    process.stdout.write("PASS Python stdout, HTTP listener and Ctrl+C\n");
    let expectedGeometry;
    if (evidence) {
      // Require the shell to accept a new command after Ctrl+C.
      await command("echo ready");
      await output(/^ready$/, "echo ready");
      await terminalShot(
        "06",
        workspace
          ? "回环服务先返回 200。按 Ctrl+C 后收到中断提示，端口关闭，终端执行下一条命令并输出 ready。"
          : "回环服务启动。按 Ctrl+C 后收到中断提示，终端执行下一条命令并输出 ready。",
      );
      stage = "move and resize";
      const documents = network.documents;
      const { initial, resized } = await moveAndResize(page);
      expectedGeometry = resized;
      assert.equal(network.documents, documents);
      await iframe.locator(".monaco-workbench").waitFor();
      const size = (v) => `${Math.round(v.width)} × ${Math.round(v.height)}`;
      await evidence.pass(
        "07",
        page,
        `画布中的编辑器已向右下方移动，尺寸从 ${size(initial)} 缩至 ${size(
          resized,
        )}。文档未重新加载。`,
      );
    }
    stage = "reopen";
    const sockets = network?.sockets;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("vscode-open").waitFor();
    if (evidence) {
      assert.equal(network.requests, 2);
      await checkRestored(page, expectedGeometry);
    }
    const start = performance.now();
    beginOpen?.(start);
    const reopened = {
      workbenchMs: await workbench(start, () => button.click()),
    };
    record(sample, { reopened });
    if (evidence) {
      await files.first().waitFor();
      await checkRestored(page, expectedGeometry);
      assert.deepEqual(network.responses, [401, 200, 200]);
      assert.ok(network.sockets > sockets);
      await evidence.pass(
        "08",
        page,
        "刷新时没有自动开机，元素标识、位置与尺寸一致。再次点击后复用授权，工作台恢复并收到新的 WebSocket 数据。",
      );
    }
    stage = "reopened file and terminal";
    await iframe.getByText(fileName, { exact: true }).first().dblclick();
    await verifyLine(editor);
    reopened.readbackMs = elapsed(start);
    process.stdout.write(
      `Reopened file content verified after ${elapsed(start)}ms\n`,
    );
    await editor.click({ position: { x: 90, y: 90 } });
    if (cloudWorkspace && !evidence) {
      // Measure a real key separately after the historical readback cutoff.
      // Restore the controlled test line before invoking Python again.
      await waitForFocus();
      await keyboard.press("x");
      await editor
        .locator(".view-line")
        .filter({ hasText: /x/ })
        .first()
        .waitFor();
      reopened.firstKeyMs = elapsed(start);
      await keyboard.press("Backspace");
      await verifyLine(editor);
      await keyboard.press(saveKey);
    }
    if (!evidence && onSample) {
      record(reopened, { asset: await reportAssets(iframe) });
    }
    await terminal(start, reopened);
    stage = "reopened Python command";
    const nonce = randomBytes(5).toString("hex");
    // The accessible buffer can retain the output while dropping the echoed
    // input. Require a fresh marker after hello and only print it on success.
    // Two printf arguments keep the exact marker out of the command's echo.
    await command(
      `python3 ${fileName} && printf '%s%s\\n' 'l1-done-' '${nonce}'`,
    );
    stage = "reopened Python readback";
    await output(/^hello$/, undefined, `l1-done-${nonce}`);
    reopened.outputMs = elapsed(start);
    await terminalShot(
      "09",
      "刷新后重新打开同一文件，代码未变。在新终端再次执行 Python，已读回 hello 及本次成功标记。",
    );

    process.stdout.write(
      `PASS reload click to second Python output in ${elapsed(start)}ms\n`,
    );
    reopened.asset ??= await reportAssets(iframe);
    sample.reopened = reopened;
    onSample?.(sample);
    if (verifyRestored) {
      // Check the dedicated exercise directory for a prior test file without
      // executing any existing code or reporting file names and contents.
      stage = "previous session file";
      const sample = files.first().getByText(/^l1-[a-f0-9]{12}\.py$/);
      const previous = (await sample.allTextContents()).find(
        (name) => name !== fileName && /^l1-[a-f0-9]{12}\.py$/.test(name),
      );
      assert.ok(previous);
      await files.first().getByText(previous, { exact: true }).dblclick();
      await iframe
        .locator(".tab.active")
        .getByText(previous, { exact: true })
        .first()
        .waitFor();
      await verifyLine(editorFor(previous));
      process.stdout.write(
        "PASS earlier exercise file and expected Python line present\n",
      );
    }
    // A screenshot run has no valid performance sample.
    return evidence ? { startupMs: null } : sample;
  } catch (error) {
    const location = error.stack?.match(/editor-flow\.mjs:(\d+):/);
    if (location) {
      process.stderr.write(`Failed check at line ${location[1]}\n`);
    }
    throw new Error(`Failed during ${stage}`);
  }
}
