// No live credentials, network, or external services. The code under test
// receives a fresh, in-memory Vercel environment and a simulated provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";

import { newGrant } from "../../server/access.mjs";

const host = "ai-builder-l1-redo-20261229-abc123-unbelievable1.vercel.app";
const origin = `https://${host}`;
const reviewer = await newGrant("reviewer");
const createdAt = "2026-10-01T10:00:00Z";
const start = 1798000000000;
const deadline = start + 720000;
const config = {
  signingKey: randomBytes(32).toString("base64url"),
  grants: reviewer.verifier,
  issuer: randomBytes(32).toString("hex"),
  token: "offline-provider-fixture",
  review: {
    identity: createHash("sha256").update(createdAt).digest("hex"),
    usedSeconds: 20,
    workspaceName: "l1-review-0123456789ab",
  },
  expires: start + 900000,
};
const env = {
  VERCEL_URL: host,
  VERCEL_ENV: "preview",
  L1_REVIEW: JSON.stringify(config),
};

function grant(resumeBy = start + 30000, until = deadline, site = origin) {
  const tag = createHmac("sha256", Buffer.from(config.issuer, "hex"))
    .update([site, reviewer.code, until, resumeBy].join("|"))
    .digest("hex");
  return [reviewer.code, until, resumeBy, tag].join(".");
}

function request(accessCode, headers = {}) {
  return new Request(`${origin}/api/sandbox`, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ accessCode }),
  });
}

async function fixture(t) {
  const provider = {
    sandbox: { state: "stopped", createdAt },
    usage: { usedSeconds: 20 },
    calls: [],
    commands: [],
    previews: 0,
    now: start,
    health: "ready",
  };
  t.mock.method(Date, "now", () => provider.now);
  t.mock.method(global, "fetch", async (url, options) => {
    const base = "https://openlabs.live/api/builder-sandbox/v1/sandbox";
    const path = url.slice(base.length);
    provider.calls.push(`${options.method} ${path || "/"}`);
    assert.ok(url.startsWith(base));
    assert.ok(options.headers.Authorization === `Bearer ${config.token}`);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    if (!path) {
      if (options.method === "POST") {
        provider.sandbox.state = "started";
        return Response.json({ state: "starting" });
      }
      return Response.json({
        sandbox: provider.sandbox,
        usage: provider.usage,
      });
    }
    const body = JSON.parse(options.body);
    if (path === "/exec") {
      provider.commands.push(body.command);
      return Response.json(
        body.background ? { pid: 1 } : { exitCode: 0, result: provider.health },
      );
    }
    assert.equal(path, "/preview");
    assert.equal(body.port, 8080);
    return Response.json({
      port: 8080,
      url: `https://offline.daytonaproxy01.net/${++provider.previews}`,
      expiresAt: Date.now() + 3600000,
    });
  });
  const original = process.env;
  process.env = {};
  try {
    const { configureReview } = await import("../../scripts/l1/trial_api.mjs");
    return { provider, handler: configureReview(env), configureReview };
  } finally {
    process.env = original;
  }
}

test("only a configured and unexpired isolated Preview may handle review requests", async (t) => {
  const { configureReview, provider, handler } = await fixture(t);
  for (const invalid of [
    { L1_REVIEW: "" },
    { VERCEL_ENV: "production" },
    { VERCEL_URL: "board.example" },
    { VERCEL_URL: `${host}.example` },
    { VERCEL_URL: origin },
    {
      L1_REVIEW: JSON.stringify({
        ...config,
        review: { ...config.review, workspaceName: "../escape" },
      }),
    },
  ]) {
    const response = await configureReview({ ...env, ...invalid })(
      request(grant()),
    );
    assert.equal(response.status, 503);
  }
  assert.equal(
    (await handler(request(grant(), { origin: "https://other.example" })))
      .status,
    403,
  );
  provider.now = config.expires;
  assert.equal((await handler(request(grant()))).status, 503);
  assert.equal(provider.calls.length, 0);
});

test("untrusted, plain, expired and over-budget grants never reach OpenLabs", async (t) => {
  const { provider, handler } = await fixture(t);
  const signed = grant();
  const altered = `${signed.slice(0, -1)}${signed.endsWith("0") ? "1" : "0"}`;
  for (const value of [
    undefined,
    reviewer.code,
    altered,
    grant(0, start - 1),
    grant(start - 1),
    grant(start + 40001),
    grant(0, start + 780001),
    grant(0, deadline, "https://other.example"),
  ]) {
    const response = await handler(request(value));
    assert.equal(response.status, 401);
    assert.ok(!response.headers.has("set-cookie"));
  }
  assert.equal(provider.calls.length, 0);
});

test("status identity and quota must match before the only permitted resume", async (t) => {
  const { provider, handler } = await fixture(t);
  for (const [sandbox, usage] of [
    [null, 20],
    [{ state: "stopped" }, 20],
    [{ state: "stopped", createdAt: "other" }, 20],
    [{ state: "archived", createdAt }, 20],
    [{ state: "stopped", createdAt }, 21],
    [{ state: "stopped", createdAt }, 19],
    [{ state: "stopped", createdAt }, null],
    [{ state: "stopped", createdAt }, 10800],
  ]) {
    provider.sandbox = sandbox;
    provider.usage = { usedSeconds: usage };
    const response = await handler(request(grant()));
    assert.equal(response.status, usage === 10800 ? 429 : 502);
    assert.ok(!response.headers.has("server-timing"));
  }
  assert.deepEqual(provider.calls, Array(8).fill("GET /"));
});

test("single resume, bounded session, fresh worker and screenshot grant only renew previews", async (t) => {
  const { provider, handler, configureReview } = await fixture(t);
  const initial = await handler(request(grant()));
  assert.equal(initial.status, 200);
  const body = await initial.json();
  assert.deepEqual(Object.keys(body).sort(), ["expiresAt", "url"]);
  assert.deepEqual(provider.calls, [
    "GET /",
    "POST /",
    "GET /",
    "POST /exec",
    "POST /exec",
    "POST /preview",
  ]);
  const timing = initial.headers.get("server-timing").split(", ");
  assert.deepEqual(
    timing.map((v) => v.split(";")[0]),
    ["auth", "machine", "editor", "preview", "total"],
  );
  const durations = timing.map((v) => Number(v.match(/;dur=(\d+)$/)[1]));
  assert.deepEqual(
    durations,
    durations.slice().sort((a, b) => a - b),
  );
  const cookie = initial.headers.get("set-cookie");
  assert.ok(cookie.includes("HttpOnly; Secure; SameSite=Strict; Max-Age=720"));
  const headers = { cookie: cookie.split(";")[0] };
  const exposed = JSON.stringify([
    body,
    [...initial.headers],
    provider.commands,
  ]);
  for (const secret of [
    config.issuer,
    config.signingKey,
    config.grants,
    config.token,
    reviewer.code,
    config.review.identity,
  ]) {
    assert.ok(!exposed.includes(secret));
  }
  provider.now += 50000;
  provider.usage.usedSeconds += 25;
  const next = configureReview(env);
  const renewed = await next(request(undefined, headers));
  assert.equal(renewed.status, 200);
  assert.ok(!renewed.headers.has("set-cookie"));
  assert.ok((await renewed.json()).url !== body.url);
  assert.equal((await next(request(grant(0)))).status, 200);
  assert.equal(provider.previews, 3);
  provider.sandbox.state = "stopped";
  provider.usage.usedSeconds = config.review.usedSeconds;
  assert.equal((await next(request(undefined, headers))).status, 502);
  assert.equal((await next(request(grant(0)))).status, 502);
  assert.equal(
    (await handler(request(grant(provider.now + 15000)))).status,
    502,
  );
  provider.now = deadline;
  assert.equal((await next(request(undefined, headers))).status, 401);
  assert.equal(provider.calls.filter((path) => path === "POST /").length, 1);
});

test("missing installation cannot trigger downloads or replay even after a failed start", async (t) => {
  const { provider, handler } = await fixture(t);
  provider.health = "setup";
  assert.equal((await handler(request(grant()))).status, 502);
  assert.ok(provider.commands.every((cmd) => !cmd.includes("curl")));
  assert.equal(provider.previews, 0);
  provider.sandbox.state = "stopped";
  assert.equal((await handler(request(grant()))).status, 502);
  assert.equal(provider.calls.filter((path) => path === "POST /").length, 1);
});

test("the actual review launcher creates an exclusive directory and preserves existing files", async (t) => {
  const { handler, provider } = await fixture(t);
  assert.equal((await handler(request(grant()))).status, 200);
  // Only temporary directories and the lock are real. No process or HTTP
  // request can reach code-server, even if the simulated probe succeeds.
  execFileSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `
import json, shlex, stat, sys, tempfile
from pathlib import Path
from unittest.mock import patch
name, command = json.load(sys.stdin)
script = shlex.split(command.split("exec python3 -c ")[1])[0]
with tempfile.TemporaryDirectory() as tmp, patch.object(Path, "home", return_value=Path(tmp)), \\
     patch("subprocess.run") as run, patch("http.client.HTTPConnection") as http:
    root = Path(tmp) / ".local/lib/ai-builder-l1"
    server = root / "code-server-4.146.0-linux-amd64/bin/code-server"
    settings = root / "profile/User/settings.json"
    for path in [server,settings]:
        path.parent.mkdir(parents=True)
        path.touch()
    http.return_value.getresponse.return_value.status=503
    workspace=Path(tmp)/"ai-builder-l1"
    workspace.mkdir()
    sample=workspace/"hello.py"
    sample.write_text("before")
    exec(script,{})
    child=workspace/name
    assert stat.S_IMODE(child.stat().st_mode)==0o700
    assert "default-folder=" + str(child) in run.call_args.args[0]
    nested=child/"hello.py"
    nested.write_text("after")
    try:
        exec(script,{})
    except FileExistsError:
        pass
    else:
        raise AssertionError("review must not reuse an existing workspace")
    assert run.call_count==1 and sample.read_text()=="before" and nested.read_text()=="after"
`,
    ],
    {
      input: JSON.stringify([
        config.review.workspaceName,
        provider.commands[0],
      ]),
    },
  );
});

test("Production isolates, limits and revokes assessment without disabling regular access", async (t) => {
  const { provider } = await fixture(t);
  const assessment = await newGrant("assessment");
  const environment = {
    VERCEL_ENV: "production",
    L1_ORIGIN: origin,
    OPENLABS_TOKEN: config.token,
    L1_GRANTS: reviewer.verifier,
    L1_SIGNING_KEY: config.signingKey,
  };
  const assessmentEnv = JSON.stringify({
    verifier: assessment.verifier,
    issuer: config.issuer,
    review: config.review,
    expires: config.expires,
  });
  async function instance(label, extra = {}) {
    const previous = process.env;
    try {
      process.env = { ...environment, ...extra };
      return (await import(`../../api/sandbox.mjs?scope=${label}`)).default
        .fetch;
    } finally {
      process.env = previous;
    }
  }
  function ticket(by = 0) {
    const fields = [assessment.code, deadline, by];
    const tag = createHmac("sha256", Buffer.from(config.issuer, "hex"))
      .update([origin, ...fields].join("|"))
      .digest("hex");
    return [...fields, tag].join(".");
  }
  const active = await instance("during", { L1_ASSESSMENT: assessmentEnv });
  const retired = await instance("after");
  const invalid = await instance("unsafe", { L1_GRANTS: assessment.verifier });
  assert.equal((await invalid(request(assessment.code))).status, 503);
  for (const value of [
    assessment.code,
    ticket(start + 45000),
    grant(),
    `${ticket()}a`,
  ]) {
    assert.equal((await active(request(value))).status, 401);
  }
  assert.equal((await retired(request(ticket(start + 30000)))).status, 401);
  assert.equal(provider.calls.length, 0);
  assert.equal((await active(request(ticket()))).status, 502);
  const response = await active(request(ticket(start + 30000)));
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie.includes("Max-Age=720"));
  const session = { cookie: cookie.split(";")[0] };
  assert.equal((await active(request(undefined, session))).status, 200);
  assert.equal((await retired(request(undefined, session))).status, 401);
  assert.equal((await retired(request(assessment.code))).status, 401);
  const ordinary = await active(request(reviewer.code));
  assert.equal(ordinary.status, 200);
  assert.equal(
    (
      await retired(
        request(undefined, {
          cookie: ordinary.headers.get("set-cookie").split(";")[0],
        }),
      )
    ).status,
    200,
  );
  provider.sandbox.state = "stopped";
  assert.equal((await active(request(undefined, session))).status, 502);
  provider.now = deadline;
  assert.equal((await active(request(undefined, session))).status, 401);
  assert.equal(provider.calls.filter((path) => path === "POST /").length, 1);
});
