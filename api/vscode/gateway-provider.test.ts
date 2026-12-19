import { describe, expect, it, vi } from "vitest";

import { createGatewaySessionProvider } from "./gateway-provider.js";
import { getVscodeSessionProvider } from "./provider.js";

const lease = {
  provider: "openlabs" as const,
  previewUrl: "https://preview.openlabs.example/session/opaque",
  expiresAt: "2026-12-19T12:00:00.000Z",
};

describe("same-site gateway provider", () => {
  it("adapts the pinned OpenLabs provider for open and refresh without exposing the lease", async () => {
    const sandboxCreatedAt = "2026-12-14T18:35:59.828644+00:00";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://editor.example.test/_control/lease") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/sandbox")) {
        return Response.json({
          sandbox: { state: "started", createdAt: sandboxCreatedAt },
        });
      }
      if (url.endsWith("/sandbox/exec")) {
        return Response.json({ pid: 123, exitCode: 0 });
      }
      if (url.endsWith("/sandbox/preview")) {
        return Response.json({
          url: lease.previewUrl,
          port: 8080,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      throw new Error("unexpected fixture request");
    });
    const provider = getVscodeSessionProvider(
      {
        VSCODE_SESSION_PROVIDER: "openlabs-gateway",
        OPENLABS_TOKEN: "plk_SYNTHETIC_ONLY",
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT: sandboxCreatedAt,
        OPENLABS_SANDBOX_LIFECYCLE_ENABLED: "true",
        OPENLABS_CODE_SERVER_AUTH_ENABLED: "true",
        OPENLABS_CODE_SERVER_AUTH_MODE: "password",
        VSCODE_GATEWAY_PUBLIC_URL: "https://editor.example.test/",
        VSCODE_GATEWAY_CONTROL_URL:
          "https://editor.example.test/_control/lease",
        VSCODE_GATEWAY_CONTROL_TOKEN: "synthetic-gateway-control-token",
      },
      fetchImpl,
    );

    const opened = await provider.open();
    expect(opened).toMatchObject({
      provider: "same-site-gateway",
      previewUrl: "https://editor.example.test/",
    });
    expect(JSON.stringify(opened)).not.toContain("preview.openlabs.example");
    const controlCalls = calls.filter(
      (call) => call.url === "https://editor.example.test/_control/lease",
    );
    expect(controlCalls).toHaveLength(1);
    expect(JSON.parse(String(controlCalls[0].init?.body))).toMatchObject({
      action: "open",
      sandboxCreatedAt,
      previewUrl: lease.previewUrl,
      port: 8080,
    });

    calls.length = 0;
    const refreshed = await provider.refresh();
    expect(refreshed.provider).toBe("same-site-gateway");
    expect(calls.some((call) => call.url.endsWith("/sandbox/exec"))).toBe(
      false,
    );
    expect(
      JSON.parse(
        String(
          calls.find(
            (call) => call.url === "https://editor.example.test/_control/lease",
          )?.init?.body,
        ),
      ).action,
    ).toBe("refresh");
  });

  it.each(["open", "refresh"] as const)(
    "forwards the %s lease server-to-server and returns only the stable gateway URL",
    async (action) => {
      const upstream = {
        open: vi.fn().mockResolvedValue(lease),
        refresh: vi.fn().mockResolvedValue(lease),
      };
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 204 }));
      const provider = createGatewaySessionProvider(
        upstream,
        {
          controlUrl: "https://editor.example.test/_control/lease",
          publicUrl: "https://editor.example.test/",
          controlToken: "synthetic-control-secret",
          expectedSandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
        },
        fetchImpl,
      );

      await expect(provider[action]()).resolves.toEqual({
        provider: "same-site-gateway",
        previewUrl: "https://editor.example.test/",
        expiresAt: lease.expiresAt,
      });
      expect(upstream[action]).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0];
      expect(String(url)).toBe("https://editor.example.test/_control/lease");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        Authorization: "Bearer synthetic-control-secret",
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        action,
        sandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
        previewUrl: lease.previewUrl,
        expiresAt: lease.expiresAt,
        port: 8080,
      });
    },
  );

  it("fails closed if gateway control fails or returns a redirect", async () => {
    const upstream = {
      open: vi.fn().mockResolvedValue(lease),
      refresh: vi.fn(),
    };
    const provider = createGatewaySessionProvider(
      upstream,
      {
        controlUrl: "https://editor.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "synthetic-control-secret",
        expectedSandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
      },
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 503 })),
    );
    await expect(provider.open()).rejects.toThrow("gateway_unavailable");
  });

  it("rejects missing secrets and non-HTTPS gateway origins during setup", () => {
    const upstream = { open: vi.fn(), refresh: vi.fn() };
    expect(() => createGatewaySessionProvider(upstream, {})).toThrow(
      "gateway_unavailable",
    );
    expect(() =>
      createGatewaySessionProvider(upstream, {
        controlUrl: "http://editor.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "secret",
        expectedSandboxCreatedAt: "fixed-id",
      }),
    ).toThrow("gateway_unavailable");
    expect(() =>
      createGatewaySessionProvider(upstream, {
        controlUrl: "https://attacker.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "secret",
        expectedSandboxCreatedAt: "fixed-id",
      }),
    ).toThrow("gateway_unavailable");
  });
});
