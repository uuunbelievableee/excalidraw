import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InternalProxyClient,
  PINNED_SANDBOX,
  readManagedProxyRun,
} from "./internal-proxy-client.js";
import { getVscodeSessionProvider } from "./provider.js";
import { createOpenLabsSessionProvider } from "./openlabs-client.js";

const now = Date.now();
const run = {
  runId: "a".repeat(32),
  stopAtMs: now + 600_000,
  parentOrigin: "https://board.example.com",
};
const env = {
  VSCODE_SESSION_PROVIDER: "openlabs-internal-proxy",
  VSCODE_SESSION_ORIGIN: run.parentOrigin,
  OPENLABS_TOKEN: "plk_TEST_ONLY",
  OPENLABS_EXPECTED_SANDBOX_CREATED_AT: PINNED_SANDBOX,
  OPENLABS_ALLOW_NEW_SANDBOX: "false",
  OPENLABS_CODE_SERVER_AUTH_MODE: "password",
  OPENLABS_CODE_SERVER_AUTH_ENABLED: "true",
  OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED: "false",
  OPENLABS_SANDBOX_LIFECYCLE_ENABLED: "true",
  OPENLABS_WATCHDOG_READY: "true",
  OPENLABS_RUN_ID: run.runId,
  OPENLABS_RUN_STOP_AT: new Date(run.stopAtMs).toISOString(),
};
const preview = {
  url: "https://official-preview.example.com/?fixture=opaque",
  port: 8092,
  expiresAtMs: run.stopAtMs,
};
class FixtureClient extends InternalProxyClient {
  calls: string[] = [];
  protected override async remote(
    action: string,
    extra: Record<string, unknown> = {},
  ) {
    this.calls.push(action);
    if (action === "editor" || action === "editor_check") {
      return { state: "editor_ready" };
    }
    if (action === "inspect") {
      if (this.cached) {
        return { state: "ready", preview };
      }
      return extra.allowStart ? { state: "claim" } : { state: "unavailable" };
    }
    if (action === "apply") {
      this.cached = true;
      return { state: "ready", preview: extra.preview };
    }
    throw Error("unexpected");
  }
  cached = false;
}
const fetchFixture = () =>
  vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/sandbox/preview")) {
      expect(JSON.parse(String(options?.body))).toEqual({ port: 8092 });
      return Response.json({
        ...preview,
        expiresAt: new Date(run.stopAtMs).toISOString(),
      });
    }
    expect(options?.method).toBe("GET");
    return Response.json({
      sandbox: { createdAt: PINNED_SANDBOX, state: "started" },
    });
  });
afterEach(() => vi.useRealTimers());
describe("managed internal proxy integration", () => {
  it.each([
    { OPENLABS_WATCHDOG_READY: "false" },
    { OPENLABS_RUN_STOP_AT: "invalid" },
    { OPENLABS_RUN_STOP_AT: new Date(now - 1).toISOString() },
    { OPENLABS_RUN_STOP_AT: new Date(now + 1_900_000).toISOString() },
    { OPENLABS_RUN_ID: "invalid" },
    { VSCODE_SESSION_ORIGIN: "http://board.example.com" },
    { OPENLABS_EXPECTED_SANDBOX_CREATED_AT: "2020-01-01" },
    { OPENLABS_ALLOW_NEW_SANDBOX: "true" },
    { OPENLABS_CODE_SERVER_AUTH_MODE: "signed-preview" },
    { OPENLABS_CODE_SERVER_AUTH_ENABLED: "false" },
    { OPENLABS_SANDBOX_LIFECYCLE_ENABLED: "false" },
    { OPENLABS_TOKEN: undefined },
  ])("rejects unsafe config before any API request: %j", async (override) => {
    const fetcher = fetchFixture();
    const provider = getVscodeSessionProvider({ ...env, ...override }, fetcher);
    await expect(provider.open()).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("keeps an explicit short-lived managed deadline", () =>
    expect(readManagedProxyRun(env)).toEqual(run));
  it("opens using existing editor then port 8092; caches lease across sequential refresh clients", async () => {
    const fetcher = fetchFixture();
    const client = new FixtureClient(env.OPENLABS_TOKEN, run, fetcher);
    const provider = createOpenLabsSessionProvider(
      client,
      PINNED_SANDBOX,
      true,
      false,
      "password",
      undefined,
      8092,
    );
    const session = await provider.open();
    expect(session.previewUrl).toBe(preview.url);
    expect(session).not.toHaveProperty("password");
    expect(client.calls).toEqual(["editor", "inspect", "apply"]);
    // A cold function gets a new provider, but the remote private lease still exists.
    client.calls = [];
    const cold = createOpenLabsSessionProvider(
      client,
      PINNED_SANDBOX,
      true,
      false,
      "password",
      undefined,
      8092,
    );
    await cold.refresh();
    await cold.refresh();
    expect(client.calls).toEqual(["inspect"]);
    expect(
      fetcher.mock.calls.filter(([u]) => String(u).endsWith("/preview")),
    ).toHaveLength(1);
  });
  it("consumes a verified editor receipt once and independently checks later calls", async () => {
    const client = new FixtureClient(env.OPENLABS_TOKEN, run, fetchFixture());
    await client.startCodeServer();
    await client.waitForCodeServer();
    expect(client.calls).toEqual(["editor"]);
    await client.waitForCodeServer();
    expect(client.calls).toEqual(["editor", "editor_check"]);
    vi.useFakeTimers();
    vi.setSystemTime(run.stopAtMs + 1);
    await expect(client.waitForCodeServer()).rejects.toThrow(
      "managed_run_expired",
    );
    expect(client.calls).toEqual(["editor", "editor_check"]);
  });
  it("refresh cannot start editor, sandbox or proxy when no live lease exists", async () => {
    const fetcher = fetchFixture();
    const client = new FixtureClient(env.OPENLABS_TOKEN, run, fetcher);
    const provider = createOpenLabsSessionProvider(
      client,
      PINNED_SANDBOX,
      true,
      false,
      "password",
      undefined,
      8092,
    );
    await expect(provider.refresh()).rejects.toThrow();
    expect(client.calls).toEqual(["inspect"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("fails closed after cutoff even in an existing client", async () => {
    const fetcher = fetchFixture();
    const client = new InternalProxyClient(env.OPENLABS_TOKEN, run, fetcher);
    vi.useFakeTimers();
    vi.setSystemTime(run.stopAtMs + 1);
    await expect(client.startSandbox()).rejects.toThrow("managed_run_expired");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it("uses official exec result envelope and returns the complete session (not only lease registration)", async () => {
  const actions: string[] = [];
  const fetcher = vi.fn(
    async (url: string | URL | Request, options?: RequestInit) => {
      const path = String(url);
      if (path.endsWith("/sandbox/exec")) {
        const { command } = JSON.parse(String(options?.body));
        if (command.startsWith("test -f")) {
          return Response.json({ exitCode: 0, result: "ready" });
        }
        const encoded = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(
          command.replaceAll("'\\''", "'"),
        )?.[1];
        if (!encoded) {
          throw Error("fixture request missing");
        }
        const request = JSON.parse(Buffer.from(encoded, "base64").toString());
        actions.push(request.action);
        const receipt =
          request.action === "editor" || request.action === "editor_check"
            ? { state: "editor_ready" }
            : request.action === "inspect"
            ? { state: "claim" }
            : { state: "ready", preview: request.preview };
        return Response.json({ exitCode: 0, result: JSON.stringify(receipt) });
      }
      if (path.endsWith("/sandbox/preview")) {
        return Response.json({
          ...preview,
          expiresAt: new Date(run.stopAtMs).toISOString(),
        });
      }
      return Response.json({
        sandbox: { state: "started", createdAt: PINNED_SANDBOX },
      });
    },
  );
  const timing = vi.fn();
  const result = await getVscodeSessionProvider(env, fetcher, timing).open();
  expect(result).toEqual({
    provider: "openlabs",
    previewUrl: preview.url,
    expiresAt: new Date(run.stopAtMs).toISOString(),
  });
  expect(actions).toEqual(["editor", "inspect", "apply"]);
  expect(timing.mock.calls.map(([event]) => event.stage)).toEqual([
    "sandbox_status",
    "sandbox_status",
    "runtime_probe",
    "editor",
    "inspect",
    "preview_signing",
    "apply",
  ]);
  expect(JSON.stringify(timing.mock.calls)).not.toContain(preview.url);
  expect(
    fetcher.mock.calls.every(
      ([, options]) =>
        options?.method === "GET" ||
        !String(options?.body).includes("--auth none"),
    ),
  ).toBe(true);
});

it("transfers the real runtime payload over bounded acknowledged exec commands and reuses the verified cache", async () => {
  const home = mkdtempSync(join(tmpdir(), "l1-runtime-transfer-"));
  const commands: string[] = [];
  try {
    const fetcher = vi.fn(
      async (_url: string | URL | Request, options?: RequestInit) => {
        const { command, timeout, background } = JSON.parse(
          String(options?.body),
        );
        if (command.includes("--request-file"))
          return Response.json({
            exitCode: 0,
            result: JSON.stringify({ state: "editor_ready" }),
          });
        commands.push(command);
        if (!command.startsWith("test -f")) {
          expect(Buffer.byteLength(command)).toBeLessThanOrEqual(2048);
          expect(timeout).toBe(10);
          expect(background).toBe(false);
        }
        const output = execFileSync("/bin/sh", ["-c", command], {
          env: { ...process.env, HOME: home },
          encoding: "utf8",
        });
        return Response.json({ exitCode: 0, result: output });
      },
    );
    const client = new InternalProxyClient(env.OPENLABS_TOKEN, run, fetcher);
    await client.startCodeServer();
    const root = join(home, ".local/state/ai-builder-internal-proxy");
    const entries = readdirSync(root);
    expect(entries).toHaveLength(1);
    const directory = join(root, entries[0]);
    expect(readFileSync(join(directory, ".verified"), "utf8")).toBe(
      entries[0].slice("runtime-".length),
    );
    expect(readFileSync(join(directory, "internal-proxy-service.mjs"))).toEqual(
      readFileSync("scripts/openlabs-internal-proxy/service.mjs"),
    );
    expect(readFileSync(join(directory, "internal-proxy-runtime.py"))).toEqual(
      readFileSync("scripts/openlabs-internal-proxy/runtime.py"),
    );
    expect(readdirSync(directory)).not.toContain("payload.b64");
    const count = commands.length;
    await new InternalProxyClient(
      env.OPENLABS_TOKEN,
      run,
      fetcher,
    ).startCodeServer();
    expect(commands).toHaveLength(count + 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(["http", "missing_ack", "truncated"])(
  "stops the upload on %s and records only safe diagnostics",
  async (failure) => {
    const timing = vi.fn();
    const fetcher = vi.fn(
      async (_url: string | URL | Request, options?: RequestInit) => {
        const { command } = JSON.parse(String(options?.body));
        if (command.startsWith("test -f"))
          return Response.json({ exitCode: 0, result: "missing" });
        if (failure === "http")
          return Response.json({ error: "SECRET_SENTINEL" }, { status: 400 });
        return Response.json({
          exitCode: 0,
          result: failure === "missing_ack" ? "" : "ack:1024",
          truncated: failure === "truncated",
        });
      },
    );
    await expect(
      new InternalProxyClient(
        env.OPENLABS_TOKEN,
        run,
        fetcher,
        timing,
      ).startCodeServer(),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(timing.mock.calls.map(([event]) => event)).toContainEqual(
      expect.objectContaining({
        stage: "runtime_upload",
        uploadStep: "chunk",
        uploadOffset: 1024,
        outcome: "failed",
        reason: failure === "http" ? "exec_failed" : "ack_invalid",
        ...(failure === "http" ? { httpStatus: 400 } : {}),
      }),
    );
    expect(JSON.stringify(timing.mock.calls)).not.toContain("SECRET_SENTINEL");
  },
);
