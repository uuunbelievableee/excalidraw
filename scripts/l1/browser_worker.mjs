// Opt-in isolated Preview only. This file is never in the whiteboard package.
// Stage as api/worker.mjs beside the five browser test modules, with a digest
// substituted only in the disposable copy. No OpenLabs or Vercel API access.
import { createHash, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

const digest = "REPLACE_WORKER_SHA256";
const productionOrigin = "https://ai-builder-l1-redo-20261229.vercel.app";
const projectHost =
  /^ai-builder-l1-redo-20261229-[a-z0-9-]+-unbelievable1\.vercel\.app$/;
const maxRequest = 16384;
const maxReply = 3800000;
const headers = {
  "Content-Type": "application/json",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function reply(data, status = 200) {
  const payload = Buffer.from(JSON.stringify(data));
  if (payload.byteLength <= maxReply) {
    return new Response(payload, { status, headers });
  }
  const compressed = gzipSync(payload);
  if (compressed.byteLength <= maxReply) {
    return new Response(compressed, {
      status,
      headers: { ...headers, "Content-Encoding": "gzip" },
    });
  }
  return Response.json({ ok: false, stage: "size" }, { headers });
}

// A long browser pass can outlive an idle HTTP connection. Send only JSON
// whitespace until the single sanitized reply is available. Do not buffer
// this stream in a gzip encoder. The controller caps the entire body at 5 MB.
function streamingReply(data) {
  const beat = Buffer.from(`${" ".repeat(2048)}\n`);
  let cancelled = false;
  let timer;
  const body = new ReadableStream({
    async start(controller) {
      let count = 0;
      const pulse = () => {
        controller.enqueue(beat);
        if (++count === 40) {
          clearInterval(timer);
        }
      };
      pulse();
      timer = setInterval(pulse, 8000);
      try {
        const result = await run(data, () => cancelled);
        if (cancelled) {
          return;
        }
        const payload = Buffer.from(JSON.stringify(result));
        if (payload.byteLength <= 4900000) {
          for (let offset = 0; offset < payload.byteLength; offset += 65536) {
            controller.enqueue(payload.subarray(offset, offset + 65536));
          }
        } else {
          controller.enqueue(Buffer.from('{"ok":false,"stage":"size"}'));
        }
        controller.close();
      } finally {
        clearInterval(timer);
      }
    },
    cancel() {
      cancelled = true;
      clearInterval(timer);
    },
  });
  return new Response(body, {
    headers: {
      ...headers,
      "Cache-Control": "private, no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

function authorized(request) {
  if (
    process.env.VERCEL_ENV !== "preview" ||
    !projectHost.test(process.env.VERCEL_URL) ||
    process.env.OPENLABS_TOKEN ||
    process.env.DEBUG ||
    process.env.PWDEBUG ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    return false;
  }
  const auth = request.headers.get("authorization") || "";
  if (!/^Bearer [a-f0-9]{64}$/.test(auth)) {
    return false;
  }
  const received = createHash("sha256").update(auth.slice(7), "ascii").digest();
  return timingSafeEqual(Buffer.from(digest, "hex"), received);
}

async function readPayload(request) {
  if (
    !/^application\/json(?:;|$)/i.test(
      request.headers.get("content-type") || "",
    ) ||
    Number(request.headers.get("content-length")) > maxRequest
  ) {
    throw new Error();
  }
  const bytes = Buffer.alloc(maxRequest);
  let n = 0;
  for await (const chunk of request.body) {
    n += chunk.byteLength;
    if (n > maxRequest) {
      throw new Error();
    }
    bytes.set(chunk, n - chunk.byteLength);
  }
  const data = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n)),
  );
  const { action, origin, share, mode, version } = data;
  const site = new URL(origin);
  const production = origin === productionOrigin;
  if (
    site.protocol !== "https:" ||
    site.origin !== origin ||
    site.port ||
    (!production && !projectHost.test(site.hostname)) ||
    site.hostname === process.env.VERCEL_URL ||
    !["probe", "denied", "timing", "capture"].includes(action)
  ) {
    throw new Error();
  }
  if (production) {
    // The deployment automation key authenticates only the worker. Never
    // redeem a share or submit an ordinary reviewer login at the public site.
    if (
      mode !== "production" ||
      "share" in data ||
      action === "denied" ||
      !/^[a-f0-9]{7,40}$/.test(version) ||
      (action === "probe" && "accessCode" in data)
    ) {
      throw new Error();
    }
    if (action !== "probe") {
      const grant =
        /^assessment\.[A-Za-z0-9_-]{43}\.(\d{13})\.(0|\d{13})\.[a-f0-9]{64}$/.exec(
          data.accessCode,
        );
      if (
        !grant ||
        Number(grant[1]) !== data.deadlineMs ||
        (action === "capture") !== (grant[2] === "0")
      ) {
        throw new Error();
      }
    }
  } else if (action !== "probe" || share) {
    if (
      typeof share !== "string" ||
      !/^[A-Za-z0-9_-]{8,256}$/.test(share) ||
      !["automation", "share"].includes(mode)
    ) {
      throw new Error();
    }
    if (action !== "denied" && !/^[a-f0-9]{7,40}$/.test(version)) {
      throw new Error();
    }
  }
  if (action === "timing" || action === "capture") {
    if (
      typeof data.accessCode !== "string" ||
      !/^[!-~]{1,480}$/.test(data.accessCode) ||
      !/^l1-review-[a-f0-9]{12}$/.test(data.workspaceName)
    ) {
      throw new Error();
    }
  }
  return data;
}

async function launch(origin) {
  const [{ default: binary }, { chromium }] = await Promise.all([
    import("@sparticuz/chromium"),
    import("playwright-core"),
  ]);
  const executablePath = await binary.executablePath();
  const host = new URL(origin).hostname;
  const args = binary.args.filter(
    (arg) =>
      !/^--(?:disable-web-security|disable-site-isolation-trials|disable-features|ignore-certificate-errors|allow-running-insecure-content|allow-insecure-localhost|proxy-server)/.test(
        arg,
      ),
  );
  const env = { HOME: tmpdir(), TMPDIR: tmpdir(), LANG: "en_US.UTF-8" };
  for (const key of [
    "PATH",
    "LD_LIBRARY_PATH",
    "FONTCONFIG_PATH",
    "FONTCONFIG_FILE",
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return chromium.launch({
    env,
    executablePath,
    headless: true,
    timeout: 25000,
    args: [
      ...args,
      "--no-proxy-server",
      "--disable-background-networking",
      `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}, EXCLUDE *.daytonaproxy01.net`,
    ],
  });
}

const redirect = (status) => [302, 303, 307, 308].includes(status);
const rejected = (response) =>
  [401, 403].includes(response.status()) ||
  (redirect(response.status()) &&
    new URL(response.headers().location).origin === "https://vercel.com");
const options = { maxRedirects: 0, timeout: 20000 };

function redeem(page, { origin, mode, share }) {
  return mode === "automation"
    ? page.request.get(origin, {
        ...options,
        headers: {
          "x-vercel-protection-bypass": share,
          "x-vercel-set-bypass-cookie": "true",
        },
      })
    : page.request.get(
        `${origin}/?_vercel_share=${encodeURIComponent(share)}`,
        options,
      );
}

async function enter(page, data) {
  const { origin } = data;
  const result = await redeem(page, data);
  if (!redirect(result.status()) && !result.ok()) {
    throw new Error();
  }
  if (
    redirect(result.status()) &&
    new URL(result.headers().location, origin).origin !== origin
  ) {
    throw new Error();
  }
  if (!(await page.context().cookies(origin)).some((item) => item.secure)) {
    throw new Error();
  }
}

async function probe(data, out) {
  const { origin, version, action, share } = data;
  const production = origin === productionOrigin;
  out.stage = "browser";
  const browser = await launch(origin);
  try {
    const page = await browser.newPage({
      locale: "en-US",
      serviceWorkers: "block",
    });
    out.browser = true;
    out.stage = "anonymous";
    if (production && (await page.context().cookies()).length) {
      throw new Error();
    }
    const url = `${origin}/api/sandbox`;
    const anonymous = await page.request.get(origin, options);
    out.anonymous = anonymous.status();
    const guest = await page.request.post(url, {
      ...options,
      headers: { Origin: origin },
      data: {},
    });
    out.anonymousAPI = guest.status();
    if (production) {
      if (
        out.anonymous !== 200 ||
        out.anonymousAPI !== 401 ||
        (await guest.json()).error !== "unauthorized"
      ) {
        throw new Error();
      }
    } else {
      if (!rejected(anonymous) || !rejected(guest)) {
        throw new Error();
      }
      if (!share) {
        return;
      }
    }
    await page.context().clearCookies();
    out.stage = "entry";
    if (action === "denied") {
      // A failed connection does not establish that a grant was revoked.
      const attempt = await redeem(page, data);
      out.redeemed = attempt.status();
      if (
        !redirect(out.redeemed) &&
        ![401, 403, 404, 410].includes(out.redeemed)
      ) {
        throw new Error();
      }
      const check = await page.request.get(origin, options);
      out.denied = check.status();
      if (!rejected(check)) {
        throw new Error();
      }
      return;
    }
    if (!production) {
      await enter(page, data);
    }
    const board = await page.request.get(origin, options);
    out.entered = board.status();
    if (!board.ok()) {
      throw new Error();
    }
    out.stage = "board";
    let requests = 0;
    page.on("request", (req) => {
      if (req.url() === url) {
        requests++;
      }
    });
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 35000 });
    if (new URL(page.url()).origin !== origin) {
      throw new Error();
    }
    const button = page.getByTestId("toolbar-vscode");
    await button.waitFor({ timeout: 20000 });
    await page.locator("canvas.interactive").waitFor({ timeout: 10000 });
    const versionLabel = await page
      .locator('meta[name="version"]')
      .getAttribute("content");
    out.versionMatched = !!versionLabel?.endsWith(`-${version}`);
    if (!out.versionMatched || requests !== 0) {
      throw new Error();
    }
    out.board = true;
    out.stage = "challenge";
    const [challenge] = await Promise.all([
      page.waitForResponse(url),
      button.click(),
    ]);
    out.challenge = challenge.status();
    if (!production && out.challenge === 503) {
      if ((await challenge.json()).error !== "disabled") {
        throw new Error();
      }
      out.disabled = true;
      return;
    }
    if (out.challenge !== 401) {
      throw new Error();
    }
    out.stage = "wrong";
    const input = page.getByTestId("vscode-access-code");
    await input.fill("invalid");
    const [wrong] = await Promise.all([
      page.waitForResponse(url),
      input.press("Enter"),
    ]);
    out.wrong = wrong.status();
    if (
      out.wrong !== 401 ||
      requests !== 2 ||
      (await page.locator('iframe[title="VS Code"]').count())
    ) {
      throw new Error();
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

async function readEvidence(report) {
  const folder = dirname(report);
  if (dirname(folder) !== tmpdir() || !(await lstat(folder)).isDirectory()) {
    throw new Error();
  }
  const files = {};
  let bytes = 0;
  for (const file of [
    "index.html",
    ...Array.from(
      { length: 10 },
      (_, i) => `${String(i + 1).padStart(2, "0")}.png`,
    ),
  ]) {
    const path = join(folder, file);
    const meta = await lstat(path).catch(() => null);
    if (!meta && file !== "index.html") {
      continue;
    }
    if (!meta?.isFile() || (bytes += meta.size) > 3500000) {
      throw new Error();
    }
    files[file] = (await readFile(path)).toString("base64");
  }
  return files;
}

async function handle(request) {
  if (request.method !== "POST" || !authorized(request)) {
    return reply({ ok: false, stage: "locked" }, 401);
  }
  let data;
  try {
    data = await readPayload(request);
  } catch {
    return reply({ ok: false, stage: "input" });
  }
  if (data.origin === productionOrigin) {
    return streamingReply(data);
  }
  return reply(await run(data));
}

async function run(data, cancelled = () => false) {
  const out = { ok: false, stage: "input" };
  let runner;
  try {
    const {
      origin,
      version,
      accessCode,
      workspaceName,
      action,
      timing,
      deadlineMs,
    } = data;
    if (action === "probe" || action === "denied") {
      await probe(data, out);
      if (origin === productionOrigin) {
        // Exercise attachment-sized delivery before the startup budget begins.
        out.padding = "A".repeat(1048576);
      }
    } else {
      out.stage = "window";
      const check = () => {
        const remaining = deadlineMs - Date.now();
        if (
          cancelled() ||
          !Number.isSafeInteger(deadlineMs) ||
          remaining <= 0 ||
          remaining > 780000
        ) {
          throw new Error();
        }
      };
      check();
      out.stage = "runner";
      runner = await import("../tests/l1/cloud-editor.mjs");
      out.stage = action;
      const pass = await runner.runPass({
        origin,
        version,
        workspaceName,
        timing,
        launch,
        check,
        accessCode: async () => accessCode,
        enter:
          origin === productionOrigin ? undefined : (page) => enter(page, data),
        capture: action === "capture",
      });
      out.network = pass.network;
      out.sample = pass.sample;
      out.durationMs = pass.durationMs;
      out.exportVerified = pass.exportVerified;
      if (pass.report) {
        out.stage = "evidence";
        out.files = await readEvidence(pass.report);
      }
    }
    out.ok = true;
    out.stage = "complete";
  } catch (error) {
    const msg = error?.message ?? "";
    out.cause =
      [
        ["missing_module", /Cannot find (?:package|module)/i],
        ["missing_binary", /ENOENT|executable doesn.t exist|input directory/i],
        ["library", /shared libraries/i],
        ["launch", /browserType\.launch|chromium\.launch/i],
        ["timeout", /timed?\s*out/i],
        ["dns", /ENOTFOUND|ERR_NAME_NOT_RESOLVED|EAI_AGAIN/i],
        ["connection", /ECONNRESET|ERR_CONNECTION_|socket hang up/i],
        ["certificate", /CERT_|certificate/i],
      ].find(([, re]) => re.test(msg))?.[0] || "check";
    if (runner && error instanceof runner.ReviewPassError) {
      out.network = error.network;
      out.partial = error.partial;
      out.durationMs = error.durationMs;
      if (error.exportVerified === true) {
        out.exportVerified = true;
      }
      if (error.report) {
        out.files = await readEvidence(error.report).catch(() => undefined);
      }
    }
  }
  return out;
}

export default { fetch: handle };
