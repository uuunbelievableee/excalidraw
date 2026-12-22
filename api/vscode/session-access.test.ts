import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler from "./session.js";

const origin = "https://project-preview.example";
const key = "19".repeat(32);
const createdAt = "2026-12-14T18:35:59.828644+00:00";
const env = {
  VSCODE_SESSION_ORIGIN: origin,
  VSCODE_SESSION_ACCESS_KEY: key,
  VSCODE_SESSION_PROVIDER: "openlabs",
  OPENLABS_TOKEN: "plk_OFFLINE_ONLY",
  OPENLABS_EXPECTED_SANDBOX_CREATED_AT: createdAt,
  OPENLABS_SANDBOX_LIFECYCLE_ENABLED: "true",
  OPENLABS_CODE_SERVER_AUTH_ENABLED: "true",
  OPENLABS_ALLOW_NEW_SANDBOX: "false",
};

const fetchMock = vi.fn<typeof fetch>();
const request = async (
  overrides: Partial<Parameters<typeof handler>[0]> = {},
  headers: Record<string, string | undefined> = {},
) => {
  const responseHeaders = new Map<string, string>();
  const res = {
    setHeader: (name: string, value: string) =>
      responseHeaders.set(name, value),
    status: vi.fn().mockReturnThis(),
    send: vi.fn(),
    json: vi.fn(),
  };
  await handler(
    {
      method: "POST",
      body: { action: "refresh" },
      ...overrides,
      headers: {
        host: new URL(origin).host,
        origin,
        "content-type": "application/json",
        ...headers,
      },
    },
    res,
  );
  return {
    status: res.status.mock.lastCall?.[0],
    body: res.json.mock.lastCall?.[0] ?? res.send.mock.lastCall?.[0],
    headers: responseHeaders,
  };
};

const login = (accessKey = key, headers = {}) =>
  request(
    { query: { access: "1" }, body: { accessKey } },
    { "content-type": "application/x-www-form-urlencoded", ...headers },
  );

const sessionCookie = async () => {
  const response = await login();
  expect(response.status).toBe(200);
  const cookie = response.headers.get("Set-Cookie")!;
  expect(cookie).toMatch(
    /; Path=\/; Max-Age=3600; Secure; HttpOnly; SameSite=Strict$/,
  );
  expect(cookie).not.toContain(key);
  expect(response.body).not.toContain(key);
  return cookie.split(";")[0];
};

beforeEach(() => {
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("deployed editor session access", () => {
  it("checks browser authorization with a read-only GET while lifecycle is disabled", async () => {
    vi.stubEnv("OPENLABS_SANDBOX_LIFECYCLE_ENABLED", "false");
    const probe = { method: "GET", query: { access: "status" } };
    expect((await request(probe)).status).toBe(401);
    expect((await request(probe, { cookie: "invalid=value" })).status).toBe(
      401,
    );
    const cookie = await sessionCookie();
    const authorized = await request(probe, { cookie });
    expect(authorized.status).toBe(200);
    expect(authorized.body).toEqual({ authorized: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authorized.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each(["open", "refresh"])(
    "fails closed for a Vercel Preview missing access variables before %s",
    async (action) => {
      vi.stubEnv("VSCODE_SESSION_PROVIDER", undefined);
      vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", undefined);
      vi.stubEnv("VSCODE_SESSION_ORIGIN", undefined);
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("VERCEL_URL", "excalidraw-preview.vercel.app");
      const response = await request({ body: { action } });
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: "session_unavailable" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("fails closed for an incomplete gate, no pin or an enabled create flag", async () => {
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", undefined);
    expect((await request()).status).toBe(503);
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", key);
    vi.stubEnv("OPENLABS_EXPECTED_SANDBOX_CREATED_AT", undefined);
    expect((await request()).status).toBe(503);
    vi.stubEnv("OPENLABS_EXPECTED_SANDBOX_CREATED_AT", createdAt);
    vi.stubEnv("OPENLABS_ALLOW_NEW_SANDBOX", "true");
    expect((await request()).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires the same access gate and fixed identity for the gateway provider", async () => {
    vi.stubEnv("VSCODE_SESSION_PROVIDER", "openlabs-gateway");
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", undefined);
    expect((await request()).status).toBe(503);
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", key);
    vi.stubEnv("OPENLABS_EXPECTED_SANDBOX_CREATED_AT", undefined);
    expect((await request()).status).toBe(503);
    vi.stubEnv("OPENLABS_EXPECTED_SANDBOX_CREATED_AT", createdAt);
    vi.stubEnv("OPENLABS_ALLOW_NEW_SANDBOX", "true");
    expect((await request()).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("serves only the access form on GET and rejects wrong passwords and origins", async () => {
    const form = await request({ method: "GET", query: { access: "1" } });
    expect(form.status).toBe(200);
    expect(form.body).toContain('type="password"');
    expect(form.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(form.headers.get("Cache-Control")).toBe("no-store");
    expect((await login("ef".repeat(32))).status).toBe(401);
    expect((await login(key, { origin: "https://other.example" })).status).toBe(
      403,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects anonymous calls, tampered cookies, cross-origin JSON and forged forwarded hosts", async () => {
    expect((await request({ body: { action: "open" } })).status).toBe(401);
    expect((await request()).status).toBe(401);
    const cookie = await sessionCookie();
    expect((await request({}, { cookie: cookie + "x" })).status).toBe(401);
    expect((await request({}, { cookie: `${cookie}; ${cookie}` })).status).toBe(
      401,
    );
    expect((await request({}, { cookie, origin: "null" })).status).toBe(403);
    expect((await request({}, { cookie, origin: undefined })).status).toBe(403);
    expect(
      (
        await request(
          {},
          {
            cookie,
            host: "other.example",
            "x-forwarded-host": new URL(origin).host,
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (await request({}, { cookie, "content-type": "text/plain" })).status,
    ).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("expires cookies and invalidates them after key rotation", async () => {
    vi.useFakeTimers();
    const cookie = await sessionCookie();
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", "ee".repeat(32));
    expect((await request({}, { cookie })).status).toBe(401);
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", key);
    vi.advanceTimersByTime(3600_000);
    expect((await request({}, { cookie })).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns only a preview to an authorized caller and skips setup on refresh", async () => {
    const cookie = await sessionCookie();
    const preview = "https://preview.example/synthetic-preview";
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ sandbox: { state: "started", createdAt } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          url: preview,
          port: 8080,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        }),
      );
    const result = await request({}, { cookie });
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(result.body).toMatchObject({ status: "ready", previewUrl: preview });
    expect(JSON.stringify(result.body)).not.toContain(env.OPENLABS_TOKEN);
    expect(JSON.stringify(result.body)).not.toContain(key);
    expect(
      fetchMock.mock.calls.map(([url, options]) => [
        new URL(String(url)).pathname,
        options?.method,
      ]),
    ).toEqual([
      ["/api/builder-sandbox/v1/sandbox", "GET"],
      ["/api/builder-sandbox/v1/sandbox/preview", "POST"],
    ]);
  });

  it("supports a protected mock Preview with no OpenLabs token", async () => {
    vi.stubEnv("VSCODE_SESSION_PROVIDER", "mock");
    vi.stubEnv("OPENLABS_TOKEN", undefined);
    expect((await request()).status).toBe(401);
    const cookie = await sessionCookie();
    expect((await request({}, { cookie })).body).toMatchObject({
      provider: "mock",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv("VSCODE_SESSION_ORIGIN", undefined);
    vi.stubEnv("VSCODE_SESSION_ACCESS_KEY", undefined);
    expect((await request()).body).toMatchObject({ provider: "mock" });
  });

  it("binds a Mock Preview to its exact deployment origin", async () => {
    const previewOrigin = "https://excalidraw-abc123-unbelievable.vercel.app";
    vi.stubEnv("VSCODE_SESSION_PROVIDER", "mock");
    vi.stubEnv("VSCODE_SESSION_ORIGIN", undefined);
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_URL", previewOrigin.slice("https://".length));

    expect(
      (
        await request(
          {},
          {
            host: new URL(previewOrigin).host,
            origin: previewOrigin,
          },
        )
      ).status,
    ).toBe(401);
    const loginResponse = await request(
      { query: { access: "1" }, body: { accessKey: key } },
      {
        host: new URL(previewOrigin).host,
        origin: previewOrigin,
        "content-type": "application/x-www-form-urlencoded",
      },
    );
    expect(loginResponse.status).toBe(200);
    const cookie = loginResponse.headers.get("Set-Cookie")!.split(";")[0];
    expect(
      (
        await request(
          {},
          {
            host: new URL(previewOrigin).host,
            origin: previewOrigin,
            cookie,
          },
        )
      ).body,
    ).toMatchObject({ provider: "mock" });
    expect(
      (
        await request(
          {},
          {
            host: new URL(previewOrigin).host,
            origin: "https://other.example",
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(
          {},
          {
            host: "other.example",
            origin: previewOrigin,
          },
        )
      ).status,
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ticket editor launch", () => {
  const handle = "a".repeat(64);
  const ticket = "b".repeat(64);
  const iframe = {
    "sec-fetch-site": "same-origin",
    "sec-fetch-dest": "iframe",
  };
  const fixtureUrl = "https://editor.example.net/?capability=fixture-opaque";
  const setupTicket = () => {
    for (const [key, value] of Object.entries({
      VSCODE_SESSION_PROVIDER: "openlabs-internal-proxy",
      OPENLABS_PROXY_ENTRY_MODE: "ticket",
      OPENLABS_CODE_SERVER_AUTH_MODE: "password",
      OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED: "false",
      OPENLABS_WATCHDOG_READY: "true",
      OPENLABS_RUN_ID: "a".repeat(32),
      OPENLABS_RUN_STOP_AT: new Date(Date.now() + 600000).toISOString(),
    }))
      vi.stubEnv(key, value);
  };
  it("rejects an anonymous launch and a script fetch before calling OpenLabs", async () => {
    setupTicket();
    const launch = { method: "GET", query: { launch: handle } };
    expect((await request(launch, iframe)).status).toBe(401);
    const cookie = await sessionCookie();
    expect(
      (await request(launch, { cookie, ...iframe, "sec-fetch-dest": "empty" }))
        .status,
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("returns only a session-bound navigation locator and redirects a matching iframe to the short-lived ticket", async () => {
    setupTicket();
    let binding: string | undefined;
    const actions: string[] = [];
    const preview = {
      url: fixtureUrl,
      port: 8092,
      expiresAtMs: Date.now() + 300000,
    };
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).endsWith("/sandbox"))
        return Response.json({ sandbox: { createdAt, state: "started" } });
      if (String(url).endsWith("/sandbox/exec")) {
        const { command } = JSON.parse(String(options?.body));
        if (command.startsWith("test -f"))
          return Response.json({ exitCode: 0, result: "ready" });
        const value = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(
          command.replaceAll("'\\''", "'"),
        )?.[1];
        if (!value) throw Error("unexpected command");
        const parsed = JSON.parse(Buffer.from(value, "base64").toString());
        actions.push(parsed.action);
        if (parsed.action === "inspect") {
          binding = parsed.editorSession.binding;
          return Response.json({
            exitCode: 0,
            result: JSON.stringify({
              state: "ready",
              preview,
              launchId: handle,
            }),
          });
        }
        if (
          parsed.action === "launch" &&
          parsed.editorSession.binding === binding &&
          parsed.launchId === handle
        )
          return Response.json({
            exitCode: 0,
            result: JSON.stringify({
              state: "ticket",
              url: fixtureUrl,
              ticket,
            }),
          });
        return Response.json({
          exitCode: 0,
          result: JSON.stringify({ state: "unavailable" }),
        });
      }
      throw Error("unexpected operation");
    });
    const cookie = await sessionCookie();
    const response = await request({}, { cookie });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      provider: "openlabs-ticket",
      previewUrl: `${origin}/api/vscode/session?launch=${handle}`,
    });
    expect(JSON.stringify(response.body)).not.toContain(ticket);
    expect(JSON.stringify(response.body)).not.toContain(fixtureUrl);
    const other = await sessionCookie();
    const launch = { method: "GET", query: { launch: handle } };
    expect((await request(launch, { ...iframe, cookie: other })).status).toBe(
      503,
    );
    const redirected = await request(launch, { ...iframe, cookie });
    expect(redirected.status).toBe(303);
    expect(redirected.headers.get("Location")).toBe(
      `${fixtureUrl}&_l1_entry=${ticket}`,
    );
    expect(redirected.body).toBe("");
    expect(actions).toEqual(["inspect", "launch", "launch"]);
    expect(
      fetchMock.mock.calls.filter(
        ([url, opt]) =>
          String(url).endsWith("/sandbox") && opt?.method === "POST",
      ),
    ).toHaveLength(0);
  });
});
