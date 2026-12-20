import { describe, expect, it, vi } from "vitest";

import {
  handleVscodeSessionRequest,
  VscodeSessionFailure,
  type VscodeSessionProvider,
} from "./session-service.js";
import { createGatewaySessionProvider } from "./gateway-provider.js";

const futureExpiry = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

describe("mock VS Code session API", () => {
  it.each(["open", "refresh"] as const)(
    "returns a simulated preview for %s",
    async (action) => {
      const result = await handleVscodeSessionRequest("POST", { action });

      expect(result.statusCode).toBe(200);
      expect(result.body).toMatchObject({
        status: "ready",
        provider: "mock",
        previewUrl: "/mock-vscode.html",
      });
      expect(
        Date.parse((result.body as { expiresAt: string }).expiresAt),
      ).toBeGreaterThan(Date.now());
    },
  );

  it("rejects methods other than POST", async () => {
    await expect(handleVscodeSessionRequest("GET", undefined)).resolves.toEqual(
      {
        statusCode: 405,
        body: { error: "method_not_allowed" },
      },
    );
  });

  it("accepts the loopback local authenticated gateway origin", async () => {
    const provider: VscodeSessionProvider = {
      open: vi.fn().mockResolvedValue({
        provider: "local-code-server",
        previewUrl: "http://127.0.0.1:3001/",
        expiresAt: futureExpiry(),
      }),
      refresh: vi.fn(),
    };

    await expect(
      handleVscodeSessionRequest("POST", { action: "open" }, provider),
    ).resolves.toMatchObject({
      statusCode: 200,
      body: {
        status: "ready",
        provider: "local-code-server",
        previewUrl: "http://127.0.0.1:3001/",
      },
    });
  });

  it("accepts an HTTPS same-site gateway origin for the offline scheme B prototype", async () => {
    const provider: VscodeSessionProvider = {
      open: vi.fn().mockResolvedValue({
        provider: "same-site-gateway",
        previewUrl: "https://editor.example.test/",
        expiresAt: futureExpiry(),
      }),
      refresh: vi.fn(),
    };

    await expect(
      handleVscodeSessionRequest("POST", { action: "open" }, provider),
    ).resolves.toMatchObject({
      statusCode: 200,
      body: {
        status: "ready",
        provider: "same-site-gateway",
        previewUrl: "https://editor.example.test/",
      },
    });
  });

  it("returns the final HTTP 200 session response after a 204 lease registration", async () => {
    const gatewayFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    const leaseProvider: VscodeSessionProvider = {
      open: vi.fn().mockResolvedValue({
        provider: "openlabs",
        previewUrl: "https://preview.example.test/p/fixed/?cap=fixture",
        expiresAt: futureExpiry(),
      }),
      refresh: vi.fn().mockResolvedValue({
        provider: "openlabs",
        previewUrl: "https://preview.example.test/p/fixed/?cap=fixture",
        expiresAt: futureExpiry(),
      }),
    };
    const provider = createGatewaySessionProvider(
      leaseProvider,
      {
        controlUrl: "https://editor.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "fixture-control-secret-2026",
        expectedSandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
      },
      gatewayFetch,
    );

    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "refresh" },
      provider,
      undefined,
      { requestId: "c".repeat(32), trigger: "user_refresh" },
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({
      status: "ready",
      provider: "same-site-gateway",
      previewUrl: "https://editor.example.test/",
    });
    expect(gatewayFetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.body)).not.toContain("fixture");
  });

  it.each([
    null,
    [],
    {},
    { action: "delete" },
    { action: "open", command: "arbitrary command" },
  ])("rejects invalid or extra request fields", async (body) => {
    const provider: VscodeSessionProvider = {
      open: vi.fn(),
      refresh: vi.fn(),
    };

    const result = await handleVscodeSessionRequest("POST", body, provider);

    expect(result).toEqual({
      statusCode: 400,
      body: { error: "invalid_request" },
    });
    expect(provider.open).not.toHaveBeenCalled();
    expect(provider.refresh).not.toHaveBeenCalled();
  });

  it.each([
    "javascript:alert(1)",
    "//untrusted.example/path",
    "https://user:password@preview.example/path",
    "http://untrusted.example/path",
    "http://127.0.0.1:8080/",
  ])("rejects an unsafe provider URL without returning it", async (url) => {
    const provider: VscodeSessionProvider = {
      open: vi.fn().mockResolvedValue({
        provider: "openlabs",
        previewUrl: url,
        expiresAt: futureExpiry(),
      }),
      refresh: vi.fn(),
    };

    await expect(
      handleVscodeSessionRequest("POST", { action: "open" }, provider),
    ).resolves.toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
  });

  it("does not return provider errors or their sensitive details", async () => {
    const provider: VscodeSessionProvider = {
      open: vi.fn().mockRejectedValue(new Error("TOKEN_SENTINEL")),
      refresh: vi.fn(),
    };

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
  });

  it("reports only the allowlisted failure stage and action", async () => {
    const provider: VscodeSessionProvider = {
      open: vi
        .fn()
        .mockRejectedValue(new VscodeSessionFailure("preview_signing")),
      refresh: vi.fn(),
    };
    const report = vi.fn();

    const result = await handleVscodeSessionRequest(
      "POST",
      { action: "open" },
      provider,
      report,
      {
        requestId: "a".repeat(32),
        trigger: "user_open",
      },
    );

    expect(result).toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith({
      stage: "preview_signing",
      action: "open",
      requestId: "a".repeat(32),
      trigger: "user_open",
    });
    expect(JSON.stringify(report.mock.calls)).not.toContain("TOKEN");
  });

  it("passes request context to the provider without changing the public body", async () => {
    const provider: VscodeSessionProvider = {
      open: vi.fn().mockResolvedValue({
        provider: "same-site-gateway",
        previewUrl: "https://editor.example.test/",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      refresh: vi.fn(),
    };
    const context = {
      requestId: "b".repeat(32),
      trigger: "component_mount" as const,
    };

    await expect(
      handleVscodeSessionRequest(
        "POST",
        { action: "open" },
        provider,
        undefined,
        context,
      ),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(provider.open).toHaveBeenCalledWith(context);
  });

  it("does not let a diagnostic callback change the API response", async () => {
    const provider: VscodeSessionProvider = {
      open: vi.fn().mockRejectedValue(new Error("provider failure")),
      refresh: vi.fn(),
    };

    await expect(
      handleVscodeSessionRequest("POST", { action: "open" }, provider, () => {
        throw new Error("logger failure");
      }),
    ).resolves.toEqual({
      statusCode: 503,
      body: { error: "session_unavailable" },
    });
  });
});
