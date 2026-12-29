// Opt-in companion to scripts/l1/lab.py. Never run as part of the offline suite.
import { lstat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { exerciseEditor } from "./editor-flow.mjs";
import { withIsolatedChrome } from "./isolated-chrome.mjs";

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
  await withIsolatedChrome(origin, async (browser) => {
    const page = await browser.newPage({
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
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (!isPreview(url)) {
        return;
      }
      const type = response.request().resourceType();
      const status = response.status();
      if (type === "document" && start !== undefined) {
        process.stdout.write(`Preview document HTTP ${status} +${delta()}ms\n`);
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
        socket.once("framereceived", () => {
          if (!socketReceivedData) {
            socketReceivedData = true;
            process.stdout.write(
              `First preview WebSocket data +${delta()}ms\n`,
            );
          }
        });
      }
    });
    try {
      await exerciseEditor(page, origin, code, {
        verifyRestored: process.argv.includes("--verify-restored"),
        beginOpen(click) {
          report();
          start = click;
          documentSeen = false;
          scripts = lastScript = 0;
          socketReceivedData = false;
        },
      });
    } finally {
      report();
    }
  });
}

main().catch((error) => {
  const step = /^Failed during [A-Za-z ]+$/.test(error.message)
    ? error.message
    : "check authorization, private directory and local service";
  process.stderr.write(`Experiment check failed — ${step}\n`);
  process.exitCode = 1;
});
