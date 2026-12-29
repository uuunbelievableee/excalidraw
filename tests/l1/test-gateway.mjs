import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAccess, newGrant } from "../../server/access.mjs";
import { createGateway } from "../../server/gateway.mjs";
import { SandboxError } from "../../server/openlabs.mjs";
import { guardedFetch } from "../../scripts/l1/experiment.mjs";

const origin = "https://board.example";
const signingKey = randomBytes(32).toString("base64url");
const reviewer = await newGrant("reviewer");
const owner = await newGrant("owner");
const config = {
  origin,
  signingKey,
  grants: `${reviewer.verifier},${owner.verifier}`,
};

function request(body = {}, headers = {}, endpoint = `${origin}/api/sandbox`) {
  return new Request(endpoint, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("deployment entry point stays closed on previews and uses the authenticated production path", async (t) => {
  // Isolate the module from the developer's environment and all real traffic.
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    VERCEL_ENV: "preview",
    L1_ORIGIN: origin,
    L1_SIGNING_KEY: signingKey,
    L1_GRANTS: config.grants,
    OPENLABS_TOKEN: "fixture",
  };
  const transport = t.mock.method(global, "fetch", async (url) => {
    if (url.endsWith("/sandbox")) {
      return Response.json({ sandbox: { state: "started" } });
    }
    if (url.endsWith("/exec")) {
      return Response.json({ exitCode: 0, result: "ready" });
    }
    return Response.json({
      port: 8080,
      url: "https://offline.daytonaproxy01.net/",
      expiresAt: Date.now() + 60000,
    });
  });
  const { default: preview } = await import("../../api/sandbox.mjs?preview");
  const response = await preview.fetch(request({ accessCode: reviewer.code }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  process.env.VERCEL_ENV = "production";
  const valid = { ...process.env };
  const invalid = [
    { OPENLABS_TOKEN: "" },
    { L1_SIGNING_KEY: "" },
    { L1_GRANTS: "" },
    { L1_ORIGIN: "http://board.example" },
    { L1_ORIGIN: `${origin}/` },
    { L1_ORIGIN: `${origin}/unexpected` },
    { L1_ORIGIN: "" },
  ];
  for (const [n, bad] of invalid.entries()) {
    process.env = { ...valid, ...bad };
    const { default: locked } = await import(
      `../../api/sandbox.mjs?invalid=${n}`
    );
    const rejected = await locked.fetch(request({ accessCode: reviewer.code }));
    assert.equal(rejected.status, 503);
    assert.equal(rejected.headers.has("set-cookie"), false);
  }
  process.env = valid;
  const { default: production } = await import(
    "../../api/sandbox.mjs?production"
  );
  assert.equal((await production.fetch(request())).status, 401);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(
    (await production.fetch(request({ accessCode: reviewer.code }))).status,
    200,
  );
  assert.equal(transport.mock.callCount(), 3);
});

test("rejects missing authorization, untrusted origins, other operations and malformed bodies before startup", async () => {
  let count = 0;
  const gateway = createGateway(config, () => {
    count++;
  });
  const input = { accessCode: reviewer.code };
  for (const req of [
    new Request(`${origin}/api/sandbox`),
    request(),
    request({ accessCode: "bad" }),
    request(input, { origin: "https://other.example" }),
    request(input, {}, "https://other.example/api/sandbox"),
    request(input, { "Content-Type": "text/plain" }),
    request({ ...input, command: "whoami" }),
    request({ ...input, port: 9000 }),
    request({ accessCode: "x".repeat(600) }),
    request(input, {}, `${origin}/api/sandbox?foo=bar`),
    request(null),
  ]) {
    const response = await gateway(req);
    assert.ok(response.status >= 400 && response.status < 500);
    assert.equal(response.headers.has("set-cookie"), false);
  }
  assert.equal(count, 0);
});

test("the body limit is enforced in bytes before parsing, even without a reliable length", async () => {
  let starts = 0;
  const gateway = createGateway(config, () => {
    starts++;
    return {};
  });
  const bytes = Buffer.from(
    JSON.stringify({ accessCode: reviewer.code }).padEnd(512),
  );
  const streamed = (body, headers = {}) =>
    new Request(`${origin}/api/sandbox`, {
      method: "POST",
      headers: { origin, "Content-Type": "application/json", ...headers },
      body,
      duplex: "half",
    });

  const multiByte = request({ accessCode: "文".repeat(170) });
  assert.equal((await gateway(multiByte)).status, 413);
  assert.equal(
    (await gateway(streamed(bytes, { "content-length": "513" }))).status,
    413,
  );
  for (const headers of [{}, { "content-length": "1" }]) {
    let cancelled = false;
    let chunk = 0;
    const stream = new ReadableStream(
      {
        pull(controller) {
          if (chunk === 0) {
            controller.enqueue(bytes);
          } else if (chunk === 1) {
            controller.enqueue(Buffer.from(" "));
          } else {
            controller.close();
          }
          chunk++;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = await gateway(streamed(stream, headers));
    assert.equal(response.status, 413);
    assert.ok(cancelled);
    assert.equal(chunk, 2);
    assert.equal(response.headers.has("set-cookie"), false);
  }
  assert.equal(starts, 0);
  assert.equal((await gateway(streamed(bytes))).status, 200);
  assert.equal(starts, 1);
});

test("signed browser session persists across instances and is bound to a single grant", async () => {
  const start = () => ({
    url: "https://offline.daytonaproxy01.net",
    expiresAt: new Date().toISOString(),
  });
  const response = await createGateway(
    config,
    start,
  )(request({ accessCode: reviewer.code }));
  assert.equal(response.status, 200);
  const header = response.headers.get("set-cookie");
  for (const attribute of [
    "__Host-",
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
    "Max-Age=2592000",
  ]) {
    assert.ok(header.includes(attribute));
  }
  assert.ok(!header.includes(reviewer.code));
  const cookie = header.split(";")[0];
  const second = createGateway(config, start);
  assert.equal((await second(request({}, { cookie }))).status, 200);
  assert.equal(
    (await second(request({}, { cookie: `${cookie}x` }))).status,
    401,
  );
  const revoked = createGateway({ ...config, grants: owner.verifier }, start);
  assert.equal((await revoked(request({}, { cookie }))).status, 401);
  const rotated = await newGrant("reviewer");
  const replaced = createGateway(
    { ...config, grants: rotated.verifier },
    start,
  );
  assert.equal((await replaced(request({}, { cookie }))).status, 401);
  const now = Date.now;
  try {
    Date.now = () => now() + 31 * 86400000;
    assert.equal((await second(request({}, { cookie }))).status, 401);
  } finally {
    Date.now = now;
  }
});

test("throttles repeated invalid credentials and isolates users", async () => {
  const access = createAccess(signingKey, config.grants);
  const wrong = `reviewer.${randomBytes(32).toString("base64url")}`;
  for (let i = 0; i < 5; i++) {
    assert.equal((await access.login(wrong)).error, "unauthorized");
  }
  assert.equal((await access.login(wrong)).error, "rate_limit");
  assert.ok((await access.login(owner.code)).cookie);
});

test("concurrent first failures each count against the same user's limit", async () => {
  const access = createAccess(signingKey, config.grants);
  const wrong = `reviewer.${randomBytes(32).toString("base64url")}`;
  const first = await Promise.all([access.login(wrong), access.login(wrong)]);
  assert.ok(first.every(({ error }) => error === "unauthorized"));
  for (let i = 0; i < 3; i++) {
    assert.equal((await access.login(wrong)).error, "unauthorized");
  }
  assert.equal((await access.login(wrong)).error, "rate_limit");
});

test("a transient upstream error preserves enrollment and never reflects internal data", async () => {
  const gateway = createGateway(config, () => {
    throw new Error("upstream details");
  });
  const response = await gateway(request({ accessCode: owner.code }));
  assert.deepEqual(await response.json(), { error: "unavailable" });
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const quota = createGateway(config, () => {
    throw new SandboxError("quota");
  });
  const denied = await quota(request({}, { cookie }));
  assert.equal(denied.status, 429);
  assert.deepEqual(await denied.json(), { error: "quota" });
});

function experiment(t, transport) {
  const dir = mkdtempSync(join(tmpdir(), "l1-guard-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "ready.json");
  const setReady = (duration) =>
    writeFileSync(
      file,
      JSON.stringify({ pid: process.pid, deadlineMs: Date.now() + duration }),
    );
  const guarded = guardedFetch(dir, transport);
  const post = (path) =>
    guarded(`https://example.invalid/sandbox${path}`, {
      method: "POST",
      signal: AbortSignal.timeout(500),
    });
  return {
    open: () => post(""),
    exec: () => post("/exec"),
    marked: (name) => existsSync(join(dir, `start.${name}`)),
    setReady,
  };
}

test("local experiment requires a live guard, records intent, and fails closed on cutoff", async (t) => {
  let calls = 0;
  const { open, setReady, marked } = experiment(t, () => {
    calls++;
    return new Response();
  });
  await assert.rejects(open);
  setReady(1000);
  await assert.rejects(open);
  assert.equal(calls, 0);
  setReady(60000);
  await open();
  assert.ok(marked("requested"));
  setReady(-1);
  await assert.rejects(open);
  assert.equal(calls, 1);
});

test("a refused experiment start gives no control over another machine", async (t) => {
  for (const status of [401, 403, 404, 409, 429, 503]) {
    const { open, exec, setReady, marked } = experiment(
      t,
      () => new Response(null, { status }),
    );
    setReady(60000);
    assert.equal((await open()).status, status);
    assert.ok(
      !marked("requested") && !marked("pending") && !marked("uncertain"),
    );
    await assert.rejects(exec, /Not started/);
  }
});

test("an interrupted attempt permits shutdown checks only", async (t) => {
  const { open, exec, setReady, marked } = experiment(t, () => {
    throw new Error("Lost response");
  });
  setReady(60000);
  await assert.rejects(open, /Lost response/);
  assert.ok(marked("uncertain") && !marked("pending"));
  await assert.rejects(open, /already attempted/);
  await assert.rejects(exec, /Not started/);
});

test("an explicit refusal after cutoff removes the pending shutdown claim", async (t) => {
  const { open, setReady, marked } = experiment(t, async () => {
    setReady(-1);
    return new Response(null, { status: 409 });
  });
  setReady(60000);
  assert.equal((await open()).status, 409);
  assert.ok(!marked("pending") && !marked("requested") && !marked("uncertain"));
});

test("overlapping and repeated starts cannot restart an experiment", async (t) => {
  let accept;
  const first = new Promise((resolve) => {
    accept = resolve;
  });
  let calls = 0;
  const { open, exec, setReady, marked } = experiment(t, () => {
    calls++;
    return calls === 1 ? first : new Response(null, { status: 409 });
  });
  setReady(60000);
  const starting = open();
  assert.ok(marked("pending"));
  await assert.rejects(open, { code: "EEXIST" });
  await assert.rejects(exec, /Not started/);
  assert.equal(calls, 1);
  accept(new Response());
  await starting;
  await assert.rejects(open, /already attempted/);
  assert.equal(calls, 1);
  assert.ok(marked("requested") && !marked("pending"));
  assert.equal((await exec()).status, 409);
});
