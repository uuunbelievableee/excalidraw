import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { test } from "node:test";

import { cloudTimingNote, runPass, serverTimes } from "./cloud-editor.mjs";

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
    assert.equal(res.headers.get("cache-control"), "private, no-store");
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
  process.env.VERCEL_ENV = "production";
  assert.equal(await call({}), "locked");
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
    asset: { transferSize: 512, firstByteMs: 1500, endMs: 3500 },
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
  assert.match(note, /原文件读回 6\.100 秒，实键输入 6\.250 秒/);
  assert.match(note, /本轮减少 13\.004 秒/);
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
