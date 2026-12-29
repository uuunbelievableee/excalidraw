// Opt-in companion to scripts/l1/lab.py. Never run as part of the offline suite.
import { lstat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { chromium } from "playwright";

import { exerciseEditor } from "./editor-flow.mjs";

const origin = "http://127.0.0.1:43173";
const isPreview = (url) =>
  /^[a-z0-9-]+\.daytonaproxy01\.net$/.test(url.hostname) && !url.port;

async function experimentCode() {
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
  return code;
}

async function main() {
  const code = await experimentCode();
  const browser = await chromium.launch({ channel: "chrome" });
  let socketReceivedData = false;
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 980 },
      locale: "en-US",
      serviceWorkers: "block",
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return url.origin === origin ||
        (url.protocol === "https:" && isPreview(url))
        ? route.continue()
        : route.abort();
    });
    const errors = new Map();
    page.on("response", (response) => {
      if (!isPreview(new URL(response.url()))) {
        return;
      }
      const type = response.request().resourceType();
      const status = response.status();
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
        socket.once("framereceived", () => {
          socketReceivedData = true;
        });
      }
    });
    await exerciseEditor(page, origin, code);
  } finally {
    await browser.close();
    process.stdout.write(
      `Preview WebSocket data received: ${socketReceivedData}\n`,
    );
  }
}

main().catch((error) => {
  const step = /^Failed during [A-Za-z ]+$/.test(error.message)
    ? error.message
    : "check authorization, private directory and local service";
  process.stderr.write(`Experiment check failed — ${step}\n`);
  process.exitCode = 1;
});
