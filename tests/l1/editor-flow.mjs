import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Never echo a Playwright error. It may include a signed preview or input value.
export async function exerciseEditor(
  page,
  origin,
  code,
  { workspace, beginOpen, verifyRestored = false } = {},
) {
  let stage = "setup";
  const fileName = workspace
    ? "hello.py"
    : `l1-${randomBytes(6).toString("hex")}.py`;
  const elapsed = (start) => Math.round(performance.now() - start);
  try {
    page.setDefaultTimeout(12500);
    const button = page.getByTestId("toolbar-vscode");
    const iframe = page.frameLocator('iframe[title="VS Code"]');
    const files = iframe.locator(".explorer-folders-view .monaco-list");
    const keyboard = page.keyboard;
    stage = "enrollment";
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await button.click({ trial: true });
    const click = performance.now();
    beginOpen?.(click);
    await button.click();
    const input = page.getByTestId("vscode-access-code");
    await input.fill(code);
    const submit = performance.now();
    await workbench(submit, () => input.press("Enter"));
    await files.first().waitFor();
    stage = "create Python file";
    await files.first().hover();
    await iframe.locator(".codicon-new-file").first().click();
    const filename = iframe.locator(".explorer-folders-view input").first();
    await filename.fill(fileName);
    await filename.press("Enter");
    stage = "save Python file";
    const editor = iframe.locator(".editor-instance .monaco-editor").first();
    await editor.waitFor();
    await iframe
      .locator(".editor-instance .monaco-editor.focused")
      .first()
      .waitFor();
    await keyboard.insertText('print("hello")');
    const pythonLine = editor
      .locator(".view-line")
      .filter({ hasText: 'print("hello")' })
      .first();
    await pythonLine.waitFor();
    process.stdout.write(
      `Editor input observed after ${elapsed(click)}ms from click, ${elapsed(
        submit,
      )}ms from authorization\n`,
    );
    await keyboard.press("Meta+s");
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
    async function workbench(start, trigger) {
      stage = "gateway";
      const [response] = await Promise.all([
        page.waitForResponse(`${origin}/api/sandbox`, { timeout: 57000 }),
        trigger(),
      ]);
      process.stdout.write(
        `Gateway HTTP ${response.status()} after ${elapsed(start)}ms\n`,
      );
      assert.ok(response.ok());
      stage = "workbench";
      await iframe.locator(".monaco-workbench").waitFor({ timeout: 30000 });
      process.stdout.write(`Workbench visible after ${elapsed(start)}ms\n`);
    }
    async function terminal(from) {
      // Open a new shell even if a previous terminal has been restored.
      const terminals = iframe.locator(".xterm");
      const previousCount = await terminals.count();
      await keyboard.press("Control+Shift+Backquote");
      const term = terminals.nth(previousCount);
      await term.waitFor();
      await term.locator(".xterm-screen").click();
      await term
        .locator(".xterm-helper-textarea:focus")
        .waitFor({ state: "attached" });
      // Remote shells can still be booting when xterm has keyboard focus.
      await output(/[$#%❯➜>]\s*$/);
      process.stdout.write(
        `Fresh shell prompt observed after ${elapsed(from)}ms from click\n`,
      );
    }
    // Read the terminal through VS Code's built-in Accessible View. This also
    // works with the default GPU renderer and without changing user settings.
    async function output(pattern) {
      const lines = iframe.locator(".accessible-view .view-line");
      for (let attempt = 0; attempt < 16; attempt++) {
        await delay(attempt === 0 ? 100 : 350);
        await keyboard.press("Alt+F2");
        await lines.first().waitFor({ timeout: 3000 });
        const visible = (await lines.allTextContents()).map((line) =>
          line.replaceAll("\u00a0", " ").trim(),
        );
        const match = visible.find((line) => pattern.test(line));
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
          return match;
        }
      }
      throw new Error("Terminal output absent");
    }
    async function command(text) {
      await keyboard.type(text, { delay: 8 });
      await keyboard.press("Enter");
    }
    stage = "open terminal";
    await terminal(click);
    stage = "execute Python";
    await command(`python3 ${fileName}`);
    await output(/^hello$/);
    process.stdout.write(
      `PASS saved file and Python output after ${elapsed(
        click,
      )}ms from click, ${elapsed(submit)}ms from authorization\n`,
    );
    stage = "start HTTP server";
    await command("python3 -m http.server 0 --bind 127.0.0.1");
    const match = (await output(/Serving HTTP on/)).match(/port (\d+)/);
    assert.ok(match);
    const server = `http://127.0.0.1:${match[1]}/${fileName}`;
    if (workspace) {
      assert.equal((await fetch(server)).status, 200);
    }
    stage = "interrupt HTTP server";
    await keyboard.press("Control+c");
    await output(/Keyboard interrupt/);
    if (workspace) {
      await assert.rejects(fetch(server));
    }
    process.stdout.write("PASS Python stdout, HTTP listener and Ctrl+C\n");
    stage = "reopen";
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("vscode-open").waitFor();
    const start = performance.now();
    beginOpen?.(start);
    await workbench(start, () => button.click());
    stage = "reopened file and terminal";
    await iframe.getByText(fileName, { exact: true }).first().dblclick();
    await pythonLine.waitFor();
    process.stdout.write(
      `Reopened file content verified after ${elapsed(start)}ms\n`,
    );
    await editor.click({ position: { x: 90, y: 90 } });
    await terminal(start);
    await command(`python3 ${fileName}`);
    await output(/^hello$/);

    process.stdout.write(
      `PASS reload click to second Python output in ${elapsed(start)}ms\n`,
    );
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
      await pythonLine.waitFor();
      process.stdout.write(
        "PASS earlier exercise file and expected Python line present\n",
      );
    }
  } catch (error) {
    const location = error.stack?.match(/editor-flow\.mjs:(\d+):/);
    if (location) {
      process.stderr.write(`Failed check at line ${location[1]}\n`);
    }
    throw new Error(`Failed during ${stage}`);
  }
}
