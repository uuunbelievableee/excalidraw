import { describe, expect, it, vi } from "vitest";

import { getVscodeSessionProvider } from "./provider";
import { handleVscodeSessionRequest } from "./session-service";

const futureExpiry = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const sandboxCreatedAt = "2026-12-06T06:05:23.776632+00:00";

describe("OpenLabs session provider (offline)", () => {
  it("returns a fixed loopback code-server URL in local mode", async () => {
    const provider = getVscodeSessionProvider({
      VSCODE_SESSION_PROVIDER: "local-code-server",
    });
    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({
      provider: "local-code-server",
      previewUrl: "http://127.0.0.1:8080/",
    });
  });

  it("allows only the named loopback host in local code-server mode", async () => {
    const provider = getVscodeSessionProvider({
      VSCODE_SESSION_PROVIDER: "local-code-server",
      LOCAL_CODE_SERVER_HOST: "example.test",
    });
    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result).toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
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

  it("uses the fixed authenticated status and preview calls in OpenLabs mode", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sandbox: { state: "started", createdAt: sandboxCreatedAt },
          }),
          {
            status: 200,
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://preview.openlabs.example/session/opaque",
            port: 8080,
            expiresAt: futureExpiry(),
          }),
          { status: 200 },
        ),
      );

    const provider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs",
        OPENLABS_TOKEN: "plk_TEST_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
      },
      fetchImpl,
    );
    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({
      provider: "openlabs",
      previewUrl: "https://preview.openlabs.example/session/opaque",
    });
    expect(JSON.stringify(result)).not.toContain("plk_TEST_ONLY");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const [statusUrl, statusInit] = fetchImpl.mock.calls[0];
    expect(statusUrl).toBe(
      "https://openlabs.live/api/builder-sandbox/v1/sandbox",
    );
    expect(statusInit?.method).toBe("GET");
    expect(statusInit?.headers).toMatchObject({
      Authorization: "Bearer plk_TEST_ONLY",
    });

    const [previewUrl, previewInit] = fetchImpl.mock.calls[1];
    expect(previewUrl).toBe(
      "https://openlabs.live/api/builder-sandbox/v1/sandbox/preview",
    );
    expect(previewInit?.method).toBe("POST");
    expect(previewInit?.body).toBe(JSON.stringify({ port: 8080 }));
    expect(previewInit?.redirect).toBe("error");
  });

  it("refuses to request a preview for an absent or stopped sandbox", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          sandbox: { state: "stopped", createdAt: sandboxCreatedAt },
        }),
        {
          status: 200,
        },
      ),
    );
    const provider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs",
        OPENLABS_TOKEN: "plk_TEST_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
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
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      "https://openlabs.live/api/builder-sandbox/v1/sandbox",
    );
  });

  it("does not call OpenLabs without an explicit mode and server token", async () => {
    const fetchImpl = vi.fn();
    const provider = getVscodeSessionProvider(
      { VSCODE_SESSION_PROVIDER: "openlabs" },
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

  it("sanitizes transport errors and rejects invalid preview URLs", async () => {
    const failingFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new Error("TOKEN_SENTINEL https://preview.invalid/signed"),
      );
    const provider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs",
        OPENLABS_TOKEN: "plk_TEST_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
      },
      failingFetch,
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
    expect(JSON.stringify(result)).not.toContain("TOKEN_SENTINEL");
    expect(JSON.stringify(result)).not.toContain("plk_TEST_ONLY");

    const urlFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sandbox: { state: "started", createdAt: sandboxCreatedAt },
          }),
          {
            status: 200,
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "http://untrusted.invalid/preview",
            port: 8080,
            expiresAt: futureExpiry(),
          }),
          { status: 200 },
        ),
      );
    const urlProvider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs",
        OPENLABS_TOKEN: "plk_TEST_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
      },
      urlFetch,
    );
    await expect(
      handleVscodeSessionRequest("POST", { action: "open" }, urlProvider),
    ).resolves.toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
  });

  it("refuses a different account sandbox before requesting a preview", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          sandbox: { state: "started", createdAt: "2026-12-07T01:00:00.000Z" },
        }),
        { status: 200 },
      ),
    );
    const provider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs",
        OPENLABS_TOKEN: "plk_TEST_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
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
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("compares sandbox creation time below millisecond precision", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          sandbox: {
            state: "started",
            createdAt: "2026-12-06T06:05:23.776001Z",
          },
        }),
        { status: 200 },
      ),
    );
    const provider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs",
        OPENLABS_TOKEN: "plk_TEST_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
      },
      fetchImpl,
    );

    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result.statusCode).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("requires the expected sandbox identity in OpenLabs mode", async () => {
    const fetchImpl = vi.fn();
    const provider = getVscodeSessionProvider(
      { VSCODE_SESSION_PROVIDER: "openlabs", OPENLABS_TOKEN: "plk_TEST_ONLY" },
      fetchImpl,
    );

    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
    );

    expect(result.statusCode).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
