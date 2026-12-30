import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { test } from "node:test";

import {
  cloudTimingNote,
  ReviewPassError,
  runPass,
  serverTimes,
} from "./cloud-editor.mjs";
import { followsCommand, matchesOutput } from "./editor-flow.mjs";

const productionOrigin = "https://ai-builder-l1-redo-20261229.vercel.app";

test("reopen readback accepts fresh output with no echo and rejects a stale hello", () => {
  const marker = "l1-done-test";
  const read = (lines, index) =>
    matchesOutput(lines, index, /^hello$/, undefined, marker);
  assert.ok(read(["hello", marker, "$"], 0));
  assert.equal(read(["hello", "l1-done-previous", "$"], 0), false);
  assert.equal(read(["hello", "other output", marker, "$"], 0), false);
  assert.equal(read(["hello", "$ printf '%s%s' 'l1-done-' 'test'"], 0), false);
});

test("terminal output must follow the current command, including a visual wrap", () => {
  const command = "python3 hello.py";
  for (const echo of [
    ["$ python3 hello.py"],
    ["$ python3", "hello.py"],
    ["$ python3 ", "hel", "lo.py"],
    ["$ python3 he", "llo.py"],
  ]) {
    assert.ok(followsCommand([...echo, "hello"], echo.length, command));
  }
  assert.equal(
    followsCommand(
      ["$ python3 hello.py", "hello", "$ echo hello", "hello"],
      3,
      command,
    ),
    false,
  );
  assert.equal(
    followsCommand(["$ python3 another.py", "hello"], 1, command),
    false,
  );
});

test("the isolated browser worker rejects bad authentication, foreign targets and expired windows before launching Chrome", async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  const host = "ai-builder-l1-redo-20261229-worker-unbelievable1.vercel.app";
  process.env = { VERCEL_URL: host, VERCEL_ENV: "preview" };
  const key = randomBytes(32).toString("hex");
  const digest = createHash("sha256").update(key).digest("hex");
  const source = await readFile(
    new URL("../../scripts/l1/browser_worker.mjs", import.meta.url),
    "utf8",
  );
  // Only exercise early rejection. This in-memory module cannot resolve
  // Chromium or any relative import, and has no deployment credentials.
  const encoded = Buffer.from(
    source.replace("REPLACE_WORKER_SHA256", digest),
  ).toString("base64");
  const { default: worker } = await import(
    `data:text/javascript;base64,${encoded}`
  );
  const sample = {
    action: "timing",
    version: "abcdef0",
    accessCode: "invalid",
    mode: "share",
    share: "unused-fixture",
    workspaceName: "l1-review-012345abcdef",
    origin:
      "https://ai-builder-l1-redo-20261229-board-unbelievable1.vercel.app",
    deadlineMs: Date.now() - 1,
  };
  const call = async (patch, auth = key) => {
    const res = await worker.fetch(
      new Request(`https://${host}/api/worker`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${auth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...sample, ...patch }),
      }),
    );
    assert.match(
      res.headers.get("cache-control"),
      /^private, no-store(, no-transform)?$/,
    );
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.ok(!JSON.stringify(body).includes(key));
    return body.stage;
  };
  assert.equal(await call({}, "wrong"), "locked");
  assert.equal(await call({}), "window");
  assert.equal(await call({ deadlineMs: Date.now() + 900000 }), "window");
  assert.equal(await call({ origin: `https://${host}` }), "input");
  assert.equal(await call({ origin: "https://other.example" }), "input");
  assert.equal(await call({ padding: "文".repeat(6000) }), "input");
  const production = {
    origin: productionOrigin,
    mode: "production",
    share: undefined,
    accessCode: [
      "assessment",
      randomBytes(32).toString("base64url"),
      sample.deadlineMs,
      Date.now() - 30000,
      randomBytes(32).toString("hex"),
    ].join("."),
  };
  // The worker can only accept time-limited assessment tickets. This
  // well-formed expired fixture reaches the clock check, never Chromium.
  assert.equal(await call(production), "window");
  assert.equal(await call({ ...production, action: "capture" }), "input");
  assert.equal(await call({ ...production, action: "probe" }), "input");
  assert.equal(await call({ ...production, action: "denied" }), "input");
  assert.equal(await call({ ...production, deadlineMs: Date.now() }), "input");
  assert.equal(await call({ ...production, accessCode: "invalid" }), "input");
  assert.equal(await call({ ...production, share: sample.share }), "input");
  assert.equal(await call({ ...production, origin: sample.origin }), "input");
  assert.equal(await call({ ...production, mode: "share" }), "input");
  process.env.VERCEL_ENV = "production";
  assert.equal(await call({}), "locked");
  assert.equal(await call(production), "locked");
});

test("public preflight uses no Preview headers, cookies or working credential", async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  const host = "ai-builder-l1-redo-20261229-worker-unbelievable1.vercel.app";
  process.env = { VERCEL_URL: host, VERCEL_ENV: "preview" };
  const key = randomBytes(32).toString("hex");
  const source = await readFile(
    new URL("../../scripts/l1/browser_worker.mjs", import.meta.url),
    "utf8",
  );
  const digest = createHash("sha256").update(key).digest("hex");
  // Test the request boundary without loading Chromium or using a network.
  const fixture = source
    .replace("REPLACE_WORKER_SHA256", digest)
    .replace("const browser = await launch(origin);", "const browser = fake;");
  const { default: worker, fake } = await import(
    `data:text/javascript;base64,${Buffer.from(
      `export const fake={};
       const setInterval = (pulse, ms) => Object.assign(fake,{pulse,ms});
       const clearInterval = () => { fake.closed = true; };
       ${fixture}`,
    ).toString("base64")}`
  );
  const origin = productionOrigin;
  const api = `${origin}/api/sandbox`;
  const guest = {
    status: () => 401,
    json: async () => ({ error: "unauthorized" }),
  };
  let observer;
  let wrong = "";
  const send = () => observer({ url: () => api });
  fake.newPage = async () => ({
    context: () => ({ cookies: async () => [], clearCookies: async () => {} }),
    request: {
      get: async (site, options) => {
        assert.equal(site, origin);
        assert.equal(options.headers, undefined);
        return { status: () => 200, ok: () => true };
      },
      post: async (site, { data, headers }) => {
        assert.equal(site, api);
        assert.deepEqual(headers, { Origin: origin });
        assert.deepEqual(data, {});
        return guest;
      },
    },
    on: (_, handler) => {
      observer = handler;
    },
    goto: (site) => assert.equal(site, origin),
    url: () => origin,
    locator: () => ({
      waitFor: async () => {},
      getAttribute: async () => "build-abcdef0",
      count: async () => 0,
    }),
    getByTestId: () => ({
      waitFor: async () => {},
      click: send,
      fill: (value) => {
        wrong = value;
      },
      press: send,
    }),
    waitForResponse: async () => guest,
  });
  fake.close = async () => {};
  const newPage = fake.newPage;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  fake.newPage = async () => {
    await gate;
    return newPage();
  };
  const response = await worker.fetch(
    new Request(`https://${host}/api/worker`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        origin,
        version: "abcdef0",
        mode: "production",
        action: "probe",
      }),
    }),
  );
  assert.equal(
    response.headers.get("cache-control"),
    "private, no-store, no-transform",
  );
  assert.equal(response.headers.get("content-encoding"), null);
  const reader = response.body.getReader();
  const first = (await reader.read()).value;
  assert.match(first.toString(), /^ {2048}\n$/);
  assert.equal(fake.ms, 8000);
  fake.pulse();
  assert.deepEqual((await reader.read()).value, first);
  release();
  const chunks = [];
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) {
      break;
    }
    assert.ok(chunk.byteLength <= 65536);
    chunks.push(chunk);
  }
  assert.equal(fake.closed, true);
  assert.ok(chunks.length >= 17);
  const out = JSON.parse(Buffer.concat(chunks));
  assert.equal(out.padding?.length, 1048576);
  assert.ok(/^A+$/.test(out.padding));
  assert.equal(out.ok, true);
  assert.equal(out.anonymous, 200);
  assert.equal(out.anonymousAPI, 401);
  assert.equal(out.challenge, 401);
  assert.equal(out.wrong, 401);
  assert.equal(wrong, "invalid");
  assert.ok(!JSON.stringify(out).includes(key));
});

test("the Production runner never redeems Preview access and refuses an inherited login", async () => {
  const origin = productionOrigin;
  let inherited = true;
  let granted = false;
  let entered = false;
  const page = Object.assign(new EventEmitter(), {
    setDefaultNavigationTimeout() {},
    isClosed: () => false,
    locator: () => ({ isVisible: async () => false }),
    context: () => ({
      cookies: async (site) =>
        site === origin
          ? [
              {
                name: "__Host-l1",
                domain: new URL(origin).hostname,
                path: "/",
                httpOnly: true,
                secure: true,
                sameSite: "Strict",
              },
            ]
          : inherited
          ? [{}]
          : [],
    }),
  });
  const run = () =>
    runPass({
      origin,
      version: "abcdef0",
      workspaceName: "l1-review-012345abcdef",
      check: () => {},
      launch: async () => ({
        newPage: async () => page,
        close: async () => {},
      }),
      enter: () => {
        entered = true;
      },
      accessCode: () => {
        granted = true;
        return "private-field";
      },
      exercise: async (_, site, _code, { network, beginOpen }) => {
        assert.equal(site, origin);
        for (const count of [2, 1]) {
          beginOpen(performance.now());
          const url = () => `${site}/api/sandbox`;
          for (let n = count; n > 0; n--) {
            page.emit("request", { url });
            page.emit("response", {
              url,
              status: () => (n === 2 ? 401 : 200),
              headers: () => ({}),
            });
          }
          page.emit("response", {
            url: () => "https://offline.daytonaproxy01.net/",
            status: () => 200,
            request: () => ({ resourceType: () => "document" }),
          });
          page.emit("websocket", {
            url: () => "wss://offline.daytonaproxy01.net/",
            once: (_, receive) => receive(),
          });
        }
        assert.equal(network.sockets, 2);
        return { firstKeyMs: 12345 };
      },
    });
  let report;
  await assert.rejects(run(), (error) => {
    report = error.report;
    return error instanceof ReviewPassError;
  });
  assert.equal(entered, false);
  assert.equal(granted, false);
  assert.equal(dirname(dirname(report)), tmpdir());
  try {
    const html = await readFile(report, "utf8");
    assert.match(html, /Production 默认域名/);
    assert.doesNotMatch(html, /受保护 Vercel Preview|private-field/);
  } finally {
    await rm(dirname(report), { recursive: true });
  }
  inherited = false;
  page.removeAllListeners();
  const result = await run();
  assert.equal(entered, false);
  assert.equal(granted, true);
  assert.deepEqual(result.network.responses, [401, 200, 200]);
  assert.equal(result.sample.firstKeyMs, 12345);
  assert.doesNotMatch(JSON.stringify(result), /private-field|__Host-/);
});

test("server phases retain numeric, whitelisted counters only", () => {
  assert.deepEqual(
    serverTimes(
      "auth;dur=7.6, machine;dur=4112, editor;dur=6702, preview;dur=8100, total;dur=8101, private;desc=hidden",
    ),
    { auth: 8, machine: 4112, editor: 6702, preview: 8100, total: 8101 },
  );
  assert.deepEqual(
    serverTimes("auth;dur=-1,editor;dur=60001,total;dur=5;desc=hidden"),
    {},
  );
  assert.deepEqual(serverTimes(undefined), {});
});

test("the cloud report separates actual keys, the historical readback and unavailable measurements", () => {
  const sample = {
    submitMs: 230,
    workbenchMs: 11100,
    treeMs: 11200,
    checkedMs: 11202,
    hoverMs: 11233,
    newFileMs: 11342,
    filenameMs: 11450,
    focusMs: 12100,
    keySentMs: 12101,
    firstKeyMs: 12117,
    inputMs: 12231,
    shortcutMs: 12780,
    terminalFocusMs: 13200,
    promptMs: 13890,
    startupMs: 13900,
    outputMs: 14750,
    asset: {
      transferSize: 512,
      firstByteMs: 1500,
      endMs: 3500,
      evaluationMs: 181,
    },
    reopened: {
      workbenchMs: 4950,
      readbackMs: 6100,
      firstKeyMs: 6250,
      startupMs: 7000,
      outputMs: 7550,
      asset: { transferSize: 0, firstByteMs: 250, endMs: 260 },
    },
  };
  const network = {
    opens: [
      { challengeMs: 123, server: { auth: 12, unexpected: "private label" } },
      {},
    ],
  };
  const note = cloudTimingNote(sample, network);
  assert.match(note, /首键 p 回读 12\.117 秒，整行回读 12\.231 秒/);
  assert.match(
    note,
    /查重完成 11\.202 秒，文件树悬停 11\.233 秒，点击新建 11\.342 秒/,
  );
  assert.match(note, /原文件读回 6\.100 秒，实键输入 6\.250 秒/);
  assert.match(note, /本轮减少 13\.004 秒/);
  assert.match(note, /单独归因的主脚本执行 0\.181 秒/);
  assert.match(note, /单独归因的主脚本执行 未测得/);
  assert.match(note, /主脚本首字节至接收完成 未测得/);
  assert.doesNotMatch(note, /private label|NaN|undefined/);
});

test("a closed guard cannot launch a browser or request a grant and saves only a safe incident", async () => {
  let report;
  let calls = 0;
  const unexpected = () => {
    calls++;
    throw new Error("unexpected");
  };
  await assert.rejects(
    runPass({
      origin: "https://ai-builder-l1-redo-20261229-fixture.vercel.app",
      version: "abcdef0",
      accessCode: unexpected,
      enter: unexpected,
      launch: unexpected,
      check: async () => {
        throw new Error("private raw diagnostic");
      },
      workspaceName: "l1-review-012345abcdef",
    }),
    (asyncError) => {
      assert.equal(calls, 0);
      assert.ok(asyncError.report);
      report = asyncError.report;
      assert.doesNotMatch(asyncError.message, /private raw diagnostic/);
      return true;
    },
  );
  const dir = dirname(report);
  assert.equal(dirname(dir), tmpdir());
  try {
    const html = await readFile(report, "utf8");
    assert.match(html, /计时轮访问入口未通过/);
    assert.doesNotMatch(html, /private raw diagnostic/);
    assert.match(html, /未测量/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("an interrupted terminal keeps browser and server timings without claiming readiness", async () => {
  for (const hasPrompt of [false, true]) {
    const origin = "https://ai-builder-l1-redo-20261229-fixture.vercel.app";
    const page = Object.assign(new EventEmitter(), {
      setDefaultNavigationTimeout() {},
      isClosed: () => false,
      locator: () => ({ isVisible: async () => false }),
    });
    let problem;
    const browser = { newPage: async () => page, close: async () => {} };
    const exercise = async (
      _,
      site,
      code,
      { beginOpen, onSample, network },
    ) => {
      beginOpen(performance.now() - 600);
      const url = () => `${site}/api/sandbox`;
      for (const status of [401, 200]) {
        page.emit("request", { url });
        page.emit("response", {
          url,
          status: () => status,
          headers: () => ({
            "server-timing": "auth;dur=7, machine;dur=5700, other;desc=private",
          }),
        });
      }
      page.emit("response", {
        url: () => "https://offline.daytonaproxy01.net/",
        status: () => 200,
        request: () => ({ resourceType: () => "document" }),
      });
      page.emit("websocket", {
        url: () => "wss://offline.daytonaproxy01.net/",
        once: (_, receive) => receive(),
      });
      network.opens[0].extra = code;
      network.raw = code;
      const sample = {
        workbenchMs: 15380,
        firstKeyMs: 19100,
        inputMs: 19500,
        shortcutMs: 21300,
        terminalFocusMs: 22200,
        asset: { transferSize: 120, firstByteMs: 700, endMs: 5000, raw: code },
        unexpected: code,
        outputMs: NaN,
      };
      onSample(sample);
      if (hasPrompt) {
        onSample({ ...sample, promptMs: 23100, startupMs: 23200 });
      }
      throw new Error("Failed during open terminal");
    };
    await assert.rejects(
      runPass({
        origin,
        version: "abcdef0",
        accessCode: async () => "private-field",
        enter: async () => {},
        check: async () => {},
        launch: async () => browser,
        workspaceName: "l1-review-012345abcdef",
        exercise,
      }),
      (error) => {
        problem = error;
        return error instanceof ReviewPassError;
      },
    );
    const dir = dirname(problem.report);
    assert.equal(dirname(dir), tmpdir());
    try {
      assert.deepEqual(problem.network.responses, [401, 200]);
      assert.equal(problem.network.opens[0].server.machine, 5700);
      assert.equal(problem.partial.terminalFocusMs, 22200);
      assert.equal(problem.partial.outputMs, undefined);
      assert.ok(Number.isInteger(problem.durationMs));
      const html = await readFile(problem.report, "utf8");
      assert.match(html, /独立计时轮中断/);
      assert.match(html, /机器就绪 5\.700 秒/);
      assert.match(html, /首键 p 回读 19\.100 秒，整行回读 19\.500 秒/);
      assert.match(html, /主脚本首字节至接收完成 4\.300 秒/);
      assert.match(html, /终端获焦 22\.200 秒/);
      assert.match(
        html,
        hasPrompt ? /尚未读回 Python 输出/ : /终端已获焦，尚未核实新提示符/,
      );
      assert.match(html, /Python 回显 未测得/);
      assert.match(html, /<strong>未测量<\/strong>/);
      assert.doesNotMatch(
        JSON.stringify([problem.partial, problem.network, html]),
        /private-field|daytonaproxy|NaN|undefined/,
      );
    } finally {
      await rm(dir, { recursive: true });
    }
  }
});

test("the screenshot pass keeps a previous failed timing pass separate from its own results", async () => {
  const timing = {
    ok: false,
    durationMs: 21300,
    partial: {
      inputMs: 19100,
      firstKeyMs: 19000,
      shortcutMs: 19900,
      terminalFocusMs: 20000,
      unexpected: "private-field",
    },
    network: { responses: [401, 200], opens: [{ server: { editor: 4500 } }] },
  };
  let problem;
  await assert.rejects(
    runPass({
      origin: "https://ai-builder-l1-redo-20261229-fixture.vercel.app",
      version: "abcdef0",
      workspaceName: "l1-review-012345abcdef",
      capture: true,
      timing,
      check: () => {
        throw new Error("private-field");
      },
    }),
    (error) => {
      problem = error;
      return error instanceof ReviewPassError;
    },
  );
  const dir = dirname(problem.report);
  assert.equal(dirname(dir), tmpdir());
  try {
    const html = await readFile(problem.report, "utf8");
    assert.deepEqual(problem.partial, {});
    assert.deepEqual(problem.network.responses, []);
    assert.match(html, /截图轮访问入口未通过/);
    assert.match(html, /独立计时轮中断/);
    assert.match(html, /整行回读 19\.100 秒/);
    assert.match(html, /编辑器就绪 4\.500 秒/);
    assert.match(html, /终端已获焦，尚未核实新提示符/);
    assert.match(html, /<strong>未测量<\/strong>/);
    assert.doesNotMatch(html, /private-field|NaN|undefined|已核实云端会话/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("the worker only forwards counters from a controlled review failure", async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  const host = "ai-builder-l1-redo-20261229-worker-unbelievable1.vercel.app";
  process.env = { VERCEL_URL: host, VERCEL_ENV: "preview" };
  const key = randomBytes(32).toString("hex");
  const digest = createHash("sha256").update(key).digest("hex");
  const source = await readFile(
    new URL("../../scripts/l1/browser_worker.mjs", import.meta.url),
    "utf8",
  );
  const toModule = (code) =>
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  // A synthetic ES module ensures the worker cannot import or start Chromium.
  const stub = toModule(`
    export class ReviewPassError extends Error {}
    export async function runPass({capture}) {
      const failure=capture?new Error("private-data"):new ReviewPassError("private-data");
      failure.partial={inputMs:20000};
      failure.network={responses:[401,200]};
      failure.durationMs=26000;
      throw failure;
    }
  `);
  const { default: worker } = await import(
    toModule(
      source
        .replace("REPLACE_WORKER_SHA256", digest)
        .replace("../tests/l1/cloud-editor.mjs", stub),
    )
  );
  for (const action of ["timing", "capture"]) {
    const response = await worker.fetch(
      new Request(`https://${host}/api/worker`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action,
          version: "abcdef0",
          accessCode: "fixture",
          mode: "share",
          share: "unused-fixture",
          workspaceName: "l1-review-012345abcdef",
          origin:
            "https://ai-builder-l1-redo-20261229-board-unbelievable1.vercel.app",
          deadlineMs: Date.now() + 120000,
        }),
      }),
    );
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.stage, action);
    assert.ok(!JSON.stringify(body).includes(key));
    assert.doesNotMatch(JSON.stringify(body), /private-data/);
    if (action === "timing") {
      assert.equal(body.partial.inputMs, 20000);
      assert.deepEqual(body.network.responses, [401, 200]);
      assert.equal(body.durationMs, 26000);
    } else {
      assert.equal(body.partial, undefined);
      assert.equal(body.network, undefined);
    }
  }
});
