import { describe, expect, it, vi } from "vitest";

import {
  createOpenLabsSessionProvider,
  OpenLabsSandboxClient,
  type OpenLabsSessionClient,
} from "./openlabs-client.js";
import { getVscodeSessionProvider } from "./provider.js";
import { handleVscodeSessionRequest } from "./session-service.js";

const futureExpiry = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const sandboxCreatedAt = "2026-12-06T06:05:23.776632+00:00";
const startedSandbox = {
  sandbox: { state: "started", createdAt: sandboxCreatedAt },
};
const previewResponse = () => ({
  url: "https://preview.openlabs.example/session/opaque",
  port: 8080,
  expiresAt: futureExpiry(),
});

const createClient = (
  overrides: Partial<OpenLabsSessionClient> = {},
): OpenLabsSessionClient => ({
  getSandbox: vi.fn().mockResolvedValue(startedSandbox),
  startSandbox: vi.fn().mockResolvedValue(startedSandbox),
  installCodeServer: vi.fn().mockResolvedValue(undefined),
  startCodeServer: vi.fn().mockResolvedValue(undefined),
  waitForCodeServer: vi.fn().mockResolvedValue(undefined),
  createCodeServerPreview: vi.fn().mockResolvedValue(previewResponse()),
  ...overrides,
});

const openLabsEnvironment = {
  VSCODE_SESSION_PROVIDER: "openlabs",
  OPENLABS_TOKEN: "plk_TEST_ONLY",
  OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
  OPENLABS_SANDBOX_LIFECYCLE_ENABLED: "true",
  OPENLABS_CODE_SERVER_AUTH_ENABLED: "true",
};

describe("OpenLabs session provider (offline)", () => {
  it.each(["open", "refresh"] as const)(
    "reuses the controller-validated preview through consecutive %s refreshes",
    async (action) => {
      const seededPreview = {
        url: "https://seeded.preview.openlabs.example/?capability=seeded-fixture",
        port: 8080 as const,
        expiresAt: futureExpiry(),
      };
      const client = createClient({
        createCodeServerPreview: vi.fn().mockResolvedValue({
          url: "https://rotated.preview.openlabs.example/?capability=new-fixture",
          port: 8080,
          expiresAt: futureExpiry(),
        }),
      });
      const provider = createOpenLabsSessionProvider(
        client,
        sandboxCreatedAt,
        true,
        false,
        "password",
        seededPreview,
      );

      await expect(provider[action]()).resolves.toMatchObject({
        previewUrl: seededPreview.url,
      });
      await expect(provider.refresh()).resolves.toMatchObject({
        previewUrl: seededPreview.url,
      });
      await expect(provider.refresh()).resolves.toMatchObject({
        previewUrl: seededPreview.url,
      });
      expect(client.createCodeServerPreview).not.toHaveBeenCalled();
    },
  );

  it("reuses one validated preview for concurrent refreshes", async () => {
    const seededPreview = {
      url: "https://seeded.preview.openlabs.example/?capability=seeded-fixture",
      port: 8080 as const,
      expiresAt: futureExpiry(),
    };
    const client = createClient({
      createCodeServerPreview: vi.fn().mockResolvedValue({
        url: "https://rotated.preview.openlabs.example/?capability=new-fixture",
        port: 8080,
        expiresAt: futureExpiry(),
      }),
    });
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
      false,
      "password",
      seededPreview,
    );

    const [first, second] = await Promise.all([
      provider.refresh(),
      provider.refresh(),
    ]);

    expect(first.previewUrl).toBe(seededPreview.url);
    expect(second.previewUrl).toBe(seededPreview.url);
    expect(client.createCodeServerPreview).not.toHaveBeenCalled();
  });

  it("passes the cached validated preview through consecutive exact-host gateway leases", async () => {
    const seededPreview = {
      url: "https://seeded.preview.openlabs.example/?capability=seeded-fixture",
      port: 8080 as const,
      expiresAt: futureExpiry(),
    };
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url === "https://editor.l1.test/_control/lease") {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify(startedSandbox), { status: 200 });
    });
    const provider = getVscodeSessionProvider(
      {
        ...openLabsEnvironment,
        VSCODE_SESSION_PROVIDER: "openlabs-gateway",
        VSCODE_GATEWAY_CONTROL_URL: "https://editor.l1.test/_control/lease",
        VSCODE_GATEWAY_PUBLIC_URL: "https://editor.l1.test/",
        VSCODE_GATEWAY_CONTROL_TOKEN: "synthetic-control-secret",
        OPENLABS_INITIAL_PREVIEW_URL: seededPreview.url,
        OPENLABS_INITIAL_PREVIEW_EXPIRES_AT: seededPreview.expiresAt,
      },
      fetchImpl,
    );

    await expect(provider.refresh()).resolves.toMatchObject({
      provider: "same-site-gateway",
      previewUrl: "https://editor.l1.test/",
      expiresAt: seededPreview.expiresAt,
    });
    await expect(provider.refresh()).resolves.toMatchObject({
      provider: "same-site-gateway",
      previewUrl: "https://editor.l1.test/",
      expiresAt: seededPreview.expiresAt,
    });
    expect(calls.map(({ url }) => url)).toEqual([
      "https://openlabs.live/api/builder-sandbox/v1/sandbox",
      "https://editor.l1.test/_control/lease",
      "https://openlabs.live/api/builder-sandbox/v1/sandbox",
      "https://editor.l1.test/_control/lease",
    ]);
    expect(
      calls.filter(({ url }) => url.endsWith("/_control/lease")),
    ).toHaveLength(2);
    for (const call of calls.filter(({ url }) =>
      url.endsWith("/_control/lease"),
    )) {
      expect(JSON.parse(call.body ?? "{}").previewUrl).toBe(seededPreview.url);
    }
  });

  it("labels Provider and preview-signing failures without preserving details", async () => {
    const providerFailure = createOpenLabsSessionProvider(
      createClient({
        getSandbox: vi.fn().mockRejectedValue(new Error("TOKEN_SENTINEL")),
      }),
      sandboxCreatedAt,
      true,
    );
    await expect(providerFailure.open()).rejects.toMatchObject({
      stage: "provider",
      message: "openlabs_unavailable",
    });

    const previewFailure = createOpenLabsSessionProvider(
      createClient({
        createCodeServerPreview: vi
          .fn()
          .mockRejectedValue(new Error("signed preview URL sentinel")),
      }),
      sandboxCreatedAt,
      true,
    );
    await expect(previewFailure.open()).rejects.toMatchObject({
      stage: "preview_signing",
      message: "openlabs_unavailable",
    });
  });

  it("keeps Mock as the default even when an unrelated token exists", async () => {
    const fetchImpl = vi.fn();
    const provider = getVscodeSessionProvider(
      { OPENLABS_TOKEN: "plk_TEST_ONLY" },
      fetchImpl,
    );

    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ provider: "mock" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [
      "without lifecycle authorization",
      { ...openLabsEnvironment, OPENLABS_SANDBOX_LIFECYCLE_ENABLED: "false" },
    ],
    [
      "without code-server password authentication enabled",
      {
        ...openLabsEnvironment,
        OPENLABS_CODE_SERVER_AUTH_ENABLED: "false",
      },
    ],
    [
      "without a sandbox identity pin or explicit create permission",
      {
        ...openLabsEnvironment,
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: undefined,
        OPENLABS_ALLOW_NEW_SANDBOX: "false",
      },
    ],
  ])("fails closed %s", async (_case, environment) => {
    const fetchImpl = vi.fn();
    const provider = getVscodeSessionProvider(environment, fetchImpl);
    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result).toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps signed-preview auth opt-in and requires its explicit capability gate", async () => {
    const fetchImpl = vi.fn();
    const provider = getVscodeSessionProvider(
      {
        ...openLabsEnvironment,
        OPENLABS_CODE_SERVER_AUTH_MODE: "signed-preview",
        OPENLABS_CODE_SERVER_AUTH_ENABLED: "false",
      },
      fetchImpl,
    );
    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result).toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("enables signed-preview mode only when its complete server configuration is explicit", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(startedSandbox))
      .mockResolvedValueOnce(Response.json(startedSandbox))
      .mockResolvedValueOnce(Response.json({ pid: 123 }))
      .mockResolvedValueOnce(Response.json({ exitCode: 0 }))
      .mockResolvedValueOnce(Response.json(previewResponse()));
    const provider = getVscodeSessionProvider(
      {
        ...openLabsEnvironment,
        OPENLABS_CODE_SERVER_AUTH_MODE: "signed-preview",
        OPENLABS_CODE_SERVER_AUTH_ENABLED: "false",
        OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED: "true",
      },
      fetchImpl,
    );

    await expect(provider.open()).resolves.toMatchObject({
      provider: "openlabs",
      previewUrl: "https://preview.openlabs.example/session/opaque",
    });
    const startRequest = JSON.parse(fetchImpl.mock.calls[2][1]?.body as string);
    expect(startRequest.command).toContain("--auth none");
    expect(
      fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual([
      "/api/builder-sandbox/v1/sandbox",
      "/api/builder-sandbox/v1/sandbox",
      "/api/builder-sandbox/v1/sandbox/exec",
      "/api/builder-sandbox/v1/sandbox/exec",
      "/api/builder-sandbox/v1/sandbox/preview",
    ]);
  });

  it("passes the explicitly selected signed-preview mode through the provider", async () => {
    const client = createClient();
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
      false,
      "signed-preview",
    );

    await expect(provider.open()).resolves.toMatchObject({
      provider: "openlabs",
    });
    expect(client.startCodeServer).toHaveBeenCalledWith("signed-preview");
    expect(client.waitForCodeServer).toHaveBeenCalledWith("signed-preview");
  });

  it("keeps OpenLabs tokens and provider errors out of session responses", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new Error("plk_TEST_ONLY https://preview.invalid/signed-token"),
      );
    const provider = getVscodeSessionProvider(openLabsEnvironment, fetchImpl);
    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result).toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
    expect(JSON.stringify(result)).not.toContain("plk_TEST_ONLY");
    expect(JSON.stringify(result)).not.toContain("preview.invalid");
  });

  it("reuses an installed editor on the pinned started sandbox", async () => {
    const client = createClient();
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
    );

    const result = await provider.open();

    expect(result).toMatchObject({
      provider: "openlabs",
      previewUrl: "https://preview.openlabs.example/session/opaque",
    });
    expect(client.startSandbox).not.toHaveBeenCalled();
    expect(client.installCodeServer).not.toHaveBeenCalled();
    expect(client.startCodeServer).toHaveBeenCalledOnce();
    expect(client.waitForCodeServer).toHaveBeenCalledOnce();
    expect(client.startCodeServer).toHaveBeenCalledWith("password");
    expect(client.waitForCodeServer).toHaveBeenCalledWith("password");
    expect(client.createCodeServerPreview).toHaveBeenCalledOnce();
    expect(
      vi.mocked(client.startCodeServer).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(client.waitForCodeServer).mock.invocationCallOrder[0],
    );
  });

  it("starts a stopped sandbox, polls until ready, then starts code-server", async () => {
    const client = createClient({
      getSandbox: vi
        .fn()
        .mockResolvedValueOnce({
          sandbox: { state: "stopped", createdAt: sandboxCreatedAt },
        })
        .mockResolvedValueOnce({
          sandbox: { state: "starting", createdAt: sandboxCreatedAt },
        })
        .mockResolvedValueOnce(startedSandbox),
    });
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
    );

    await expect(provider.open()).resolves.toMatchObject({
      provider: "openlabs",
      previewUrl: "https://preview.openlabs.example/session/opaque",
    });
    expect(client.startSandbox).toHaveBeenCalledOnce();
    expect(client.getSandbox).toHaveBeenCalledTimes(3);
    expect(client.installCodeServer).not.toHaveBeenCalled();
  });

  it("waits through an unidentified 409 transition before checking the pinned sandbox", async () => {
    const client = createClient({
      getSandbox: vi
        .fn()
        .mockResolvedValueOnce({ sandbox: { state: "starting" } })
        .mockResolvedValueOnce(startedSandbox),
    });
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
    );

    await expect(provider.open()).resolves.toMatchObject({
      provider: "openlabs",
    });
    expect(client.startSandbox).not.toHaveBeenCalled();
    expect(client.getSandbox).toHaveBeenCalledTimes(2);
  });

  it("creates or resumes the account sandbox when the status endpoint reports none", async () => {
    const client = createClient({
      getSandbox: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          sandbox: { state: "started", createdAt: sandboxCreatedAt },
        }),
    });
    const provider = createOpenLabsSessionProvider(
      client,
      undefined,
      true,
      true,
    );

    await expect(provider.open()).resolves.toMatchObject({
      provider: "openlabs",
    });
    expect(client.startSandbox).toHaveBeenCalledOnce();
    expect(client.getSandbox).toHaveBeenCalledTimes(3);
  });

  it("refuses a different sandbox before starting or executing commands", async () => {
    const client = createClient({
      getSandbox: vi.fn().mockResolvedValue({
        sandbox: { state: "stopped", createdAt: "2026-12-07T01:00:00Z" },
      }),
    });
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
    );

    await expect(provider.open()).rejects.toThrow("openlabs_unavailable");
    expect(client.startSandbox).not.toHaveBeenCalled();
    expect(client.installCodeServer).not.toHaveBeenCalled();
  });

  it("stops polling after the bounded startup deadline", async () => {
    vi.useFakeTimers();
    const client = createClient({
      getSandbox: vi.fn().mockResolvedValue({
        sandbox: { state: "starting", createdAt: sandboxCreatedAt },
      }),
    });
    const provider = createOpenLabsSessionProvider(
      client,
      sandboxCreatedAt,
      true,
    );
    const result = provider.open();
    const rejection = expect(result).rejects.toThrow("openlabs_unavailable");
    await vi.advanceTimersByTimeAsync(61_000);
    await rejection;
    expect(client.installCodeServer).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("signs one preview and reuses it for consecutive refreshes while valid", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(startedSandbox))
      .mockResolvedValueOnce(Response.json(previewResponse()))
      .mockResolvedValueOnce(Response.json(startedSandbox));
    const provider = getVscodeSessionProvider(openLabsEnvironment, fetchImpl);

    await expect(provider.refresh()).resolves.toMatchObject({
      provider: "openlabs",
    });
    await expect(provider.refresh()).resolves.toMatchObject({
      provider: "openlabs",
    });
    expect(
      fetchImpl.mock.calls.map(([url, init]) => [
        new URL(String(url)).pathname,
        init?.method,
        init?.body,
      ]),
    ).toEqual([
      ["/api/builder-sandbox/v1/sandbox", "GET", undefined],
      ["/api/builder-sandbox/v1/sandbox/preview", "POST", '{"port":8080}'],
      ["/api/builder-sandbox/v1/sandbox", "GET", undefined],
    ]);
  });

  it.each([
    ["absent", null],
    ["stopped", { sandbox: { state: "stopped", createdAt: sandboxCreatedAt } }],
    [
      "starting",
      { sandbox: { state: "starting", createdAt: sandboxCreatedAt } },
    ],
    ["unidentified", { sandbox: { state: "started" } }],
    [
      "other",
      { sandbox: { state: "started", createdAt: "2026-12-08T00:00:00Z" } },
    ],
  ])(
    "refuses refresh when the sandbox is %s without any upstream writes",
    async (_name, state) => {
      const client = createClient({
        getSandbox: vi.fn().mockResolvedValue(state),
      });
      await expect(
        createOpenLabsSessionProvider(client, sandboxCreatedAt, true).refresh(),
      ).rejects.toThrow("openlabs_unavailable");
      expect(client.getSandbox).toHaveBeenCalledOnce();
      expect(client.startSandbox).not.toHaveBeenCalled();
      expect(client.installCodeServer).not.toHaveBeenCalled();
      expect(client.startCodeServer).not.toHaveBeenCalled();
      expect(client.waitForCodeServer).not.toHaveBeenCalled();
      expect(client.createCodeServerPreview).not.toHaveBeenCalled();
    },
  );

  it("refuses refresh without a configured identity pin", async () => {
    const client = createClient();
    await expect(
      createOpenLabsSessionProvider(client, undefined, true, true).refresh(),
    ).rejects.toThrow("openlabs_unavailable");
    expect(client.getSandbox).not.toHaveBeenCalled();
  });

  it.each([
    ["non-HTTPS URL", { ...previewResponse(), url: "http://127.0.0.1:8080/" }],
    [
      "expired URL",
      { ...previewResponse(), expiresAt: new Date(0).toISOString() },
    ],
  ])(
    "rejects %s without returning the preview capability",
    async (_case, preview) => {
      const client = createClient({
        createCodeServerPreview: vi.fn().mockResolvedValue(preview),
      });

      const result = await handleVscodeSessionRequest(
        "POST",
        { action: "open" },
        createOpenLabsSessionProvider(client, sandboxCreatedAt, true),
      );

      expect(result).toEqual({
        statusCode: 503,
        body: { error: "session_unavailable" },
      });
      expect(JSON.stringify(result)).not.toContain("preview.openlabs.example");
    },
  );

  it("uses only fixed authenticated OpenLabs endpoints and command payloads", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ sandbox: { state: "starting" } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ exitCode: 0, result: "installed" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ pid: 123, logPath: "/tmp/service.log" }),
          {
            status: 200,
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ exitCode: 0, result: "ready" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(previewResponse()), { status: 200 }),
      );
    const client = new OpenLabsSandboxClient("plk_TEST_ONLY", fetchImpl);

    expect(await client.getSandbox()).toBeNull();
    await client.startSandbox();
    await client.installCodeServer();
    await client.startCodeServer();
    await client.waitForCodeServer();
    await client.createCodeServerPreview();

    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://openlabs.live/api/builder-sandbox/v1/sandbox",
      "https://openlabs.live/api/builder-sandbox/v1/sandbox",
      "https://openlabs.live/api/builder-sandbox/v1/sandbox/exec",
      "https://openlabs.live/api/builder-sandbox/v1/sandbox/exec",
      "https://openlabs.live/api/builder-sandbox/v1/sandbox/exec",
      "https://openlabs.live/api/builder-sandbox/v1/sandbox/preview",
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.headers).toMatchObject({
        Authorization: "Bearer plk_TEST_ONLY",
      });
      expect(init?.redirect).toBe("error");
    }
    const installRequest = JSON.parse(
      fetchImpl.mock.calls[2][1]?.body as string,
    );
    expect(installRequest).toMatchObject({ timeout: 120 });
    expect(installRequest.command).toContain(
      "code-server-$version-linux-amd64.tar.gz",
    );
    expect(installRequest.command).toContain(
      "https://github.com/coder/code-server/releases/download/v$version/",
    );
    expect(installRequest.command).toContain("version=4.146.0");
    expect(installRequest.command).toContain("sha512sum --check --status");
    expect(installRequest.command).toContain(
      "47b1aa10fb69504c4d95335c6e0eab3ea8ff174afb7c830f11026ce9bea87b0ba58a12266017598ae2a26d82966323473649b9bd5668e6e7ab97b6ab87508a46",
    );
    expect(installRequest.command).not.toContain("plk_TEST_ONLY");
    const startRequest = JSON.parse(fetchImpl.mock.calls[3][1]?.body as string);
    expect(startRequest).toMatchObject({ background: true });
    expect(startRequest.command).toContain("--bind-addr 0.0.0.0:8080");
    expect(startRequest.command).toContain("--auth password");
    expect(startRequest.command).not.toContain("--auth none");
    expect(startRequest.command).toContain("code-server login");
    expect(startRequest.command).not.toContain("plk_TEST_ONLY");
    const readyRequest = JSON.parse(fetchImpl.mock.calls[4][1]?.body as string);
    expect(readyRequest.command).toContain("/login");
    expect(readyRequest.command).toContain("<title>code-server login</title>");
  });

  it("uses signed preview capability mode only when explicitly requested", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ pid: 123 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ exitCode: 0 }), { status: 200 }),
      );
    const client = new OpenLabsSandboxClient("plk_TEST_ONLY", fetchImpl);

    await client.startCodeServer("signed-preview");
    await client.waitForCodeServer("signed-preview");

    const startRequest = JSON.parse(fetchImpl.mock.calls[0][1]?.body as string);
    const readyRequest = JSON.parse(fetchImpl.mock.calls[1][1]?.body as string);
    expect(startRequest.command).toContain("--auth none");
    expect(startRequest.command).not.toContain("--auth password");
    expect(readyRequest.command).toContain("http://127.0.0.1:8080/");
    expect(readyRequest.command).toContain("<title>code-server</title>");
    expect(startRequest.command).not.toContain("plk_TEST_ONLY");
    expect(readyRequest.command).not.toContain("plk_TEST_ONLY");
  });

  it("treats OpenLabs 409 on start as an in-progress transition", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 409 }));
    const client = new OpenLabsSandboxClient("plk_TEST_ONLY", fetchImpl);

    await expect(client.startSandbox()).resolves.toEqual({
      sandbox: { state: "starting" },
    });
  });
});
