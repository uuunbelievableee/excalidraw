import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:https";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createGatewaySessionProvider } from "./gateway-provider.js";
import { getVscodeSessionProvider } from "./provider.js";

const fetchWithExtraCa = (url: string, caFile: string) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const source = `fetch(${JSON.stringify(
      url,
    )}).then((response) => console.log("FETCH_STATUS_" + response.status)).catch((error) => { console.log("FETCH_ERROR_" + (error.cause?.code ?? error.name)); process.exitCode = 1; });`;
    const child = spawn(process.execPath, ["-e", source], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_EXTRA_CA_CERTS: caFile,
      },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (output += chunk));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, output: output.trim() }));
  });

const lease = {
  provider: "openlabs" as const,
  // Structural fixture based on the current OpenLabs/Daytona preview shape;
  // the hostname and capability are synthetic and never emitted in logs.
  previewUrl:
    "https://8080-fixture-123.daytonaproxy01.net/?cap=synthetic-capability",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
};

describe("same-site gateway provider", () => {
  it("registers a localhost lease with request-scoped CA trust", async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "gateway-control-ca-"));
    const caKey = path.join(temp, "ca.key");
    const caFile = path.join(temp, "ca.crt");
    const leafKey = path.join(temp, "localhost.key");
    const leafCsr = path.join(temp, "localhost.csr");
    const leafFile = path.join(temp, "localhost.crt");
    const extensions = path.join(temp, "localhost.ext");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=Gateway Test CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-keyout",
        caKey,
        "-out",
        caFile,
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-keyout",
        leafKey,
        "-out",
        leafCsr,
      ],
      { stdio: "ignore" },
    );
    writeFileSync(
      extensions,
      "basicConstraints=critical,CA:FALSE\n" +
        "keyUsage=critical,digitalSignature,keyEncipherment\n" +
        "extendedKeyUsage=serverAuth\n" +
        "subjectAltName=DNS:localhost,IP:127.0.0.1\n",
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        leafCsr,
        "-CA",
        caFile,
        "-CAkey",
        caKey,
        "-CAcreateserial",
        "-out",
        leafFile,
        "-days",
        "1",
        "-sha256",
        "-extfile",
        extensions,
      ],
      { stdio: "ignore" },
    );

    let body = "";
    let authorization = "";
    let host = "";
    let requestId = "";
    const server = createServer(
      { key: readFileSync(leafKey), cert: readFileSync(leafFile) },
      (request, response) => {
        authorization = String(request.headers.authorization ?? "");
        host = String(request.headers.host ?? "");
        requestId = String(request.headers["x-gateway-request-id"] ?? "");
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => (body += chunk));
        request.on("end", () => {
          response.writeHead(204);
          response.end();
        });
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("gateway_test_server_address_missing");
      }
      await expect(
        fetchWithExtraCa(`https://127.0.0.1:${address.port}/`, leafFile),
      ).resolves.toEqual({
        code: 1,
        output: "FETCH_ERROR_UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      });
      const sandboxCreatedAt = "2026-12-14T18:35:59.828644+00:00";
      const sessionRequestId = "a".repeat(32);
      const provider = createGatewaySessionProvider(
        { open: vi.fn().mockResolvedValue(lease), refresh: vi.fn() },
        {
          controlUrl: `https://localhost:${address.port}/_control/lease`,
          publicUrl: `https://localhost:${address.port}/`,
          controlToken: "synthetic-control-secret",
          controlCaFile: caFile,
          expectedSandboxCreatedAt: sandboxCreatedAt,
        },
      );

      await expect(
        provider.open({ requestId: sessionRequestId, trigger: "user_open" }),
      ).resolves.toMatchObject({
        provider: "same-site-gateway",
        previewUrl: `https://localhost:${address.port}/`,
      });
      expect(JSON.parse(body)).toEqual({
        action: "open",
        sandboxCreatedAt,
        previewUrl: lease.previewUrl,
        expiresAt: lease.expiresAt,
        port: 8080,
      });
      expect(authorization).toBe("Bearer synthetic-control-secret");
      expect(host).toBe(`localhost:${address.port}`);
      expect(requestId).toBe(sessionRequestId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("adapts the pinned OpenLabs provider for open and refresh without exposing the lease", async () => {
    const sandboxCreatedAt = "2026-12-14T18:35:59.828644+00:00";
    const allowedPreviewHost = new URL(lease.previewUrl).hostname;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let previewSignings = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://editor.example.test/_control/lease") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (new URL(body.previewUrl).hostname !== allowedPreviewHost) {
          return new Response("Invalid lease", { status: 400 });
        }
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
        previewSignings += 1;
        return Response.json({
          url:
            previewSignings === 1
              ? lease.previewUrl
              : "https://8080-rotated.daytonaproxy01.net/?cap=rotated-fixture",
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
    expect(JSON.stringify(opened)).not.toContain("daytonaproxy01.net");
    const openControlCalls = calls.filter(
      (call) => call.url === "https://editor.example.test/_control/lease",
    );
    expect(openControlCalls).toHaveLength(1);
    expect(JSON.parse(String(openControlCalls[0].init?.body))).toMatchObject({
      action: "open",
      sandboxCreatedAt,
      previewUrl: lease.previewUrl,
      port: 8080,
    });

    const afterOpenCallCount = calls.length;
    await expect(provider.refresh()).resolves.toMatchObject({
      provider: "same-site-gateway",
    });
    await expect(provider.refresh()).resolves.toMatchObject({
      provider: "same-site-gateway",
    });
    const refreshCalls = calls.slice(afterOpenCallCount);
    expect(
      refreshCalls.some((call) => call.url.endsWith("/sandbox/exec")),
    ).toBe(false);
    const refreshControlCalls = refreshCalls.filter(
      (call) => call.url === "https://editor.example.test/_control/lease",
    );
    expect(refreshControlCalls).toHaveLength(2);
    for (const call of refreshControlCalls) {
      const body = JSON.parse(String(call.init?.body));
      expect(body.action).toBe("refresh");
      expect(body.previewUrl).toBe(lease.previewUrl);
      expect(new URL(body.previewUrl).hostname).toBe(allowedPreviewHost);
    }
    expect(previewSignings).toBe(1);
  });

  it("uses one exact allowlisted preview for concurrent refreshes", async () => {
    const sandboxCreatedAt = "2026-12-14T18:35:59.828644+00:00";
    const seededPreview = {
      url: lease.previewUrl,
      port: 8080,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const allowedPreviewHost = new URL(seededPreview.url).hostname;
    const registeredLeases: Record<string, unknown>[] = [];
    const calls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://editor.example.test/_control/lease") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        registeredLeases.push(body);
        return new URL(String(body.previewUrl)).hostname === allowedPreviewHost
          ? new Response(null, { status: 204 })
          : new Response("Invalid lease", { status: 400 });
      }
      if (url.endsWith("/sandbox")) {
        return Response.json({
          sandbox: { state: "started", createdAt: sandboxCreatedAt },
        });
      }
      if (url.endsWith("/sandbox/preview")) {
        return Response.json({
          ...seededPreview,
          url: "https://8080-rotated.daytonaproxy01.net/?cap=rotated-fixture",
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
        OPENLABS_INITIAL_PREVIEW_URL: seededPreview.url,
        OPENLABS_INITIAL_PREVIEW_EXPIRES_AT: seededPreview.expiresAt,
        VSCODE_GATEWAY_PUBLIC_URL: "https://editor.example.test/",
        VSCODE_GATEWAY_CONTROL_URL:
          "https://editor.example.test/_control/lease",
        VSCODE_GATEWAY_CONTROL_TOKEN: "synthetic-gateway-control-token",
      },
      fetchImpl,
    );

    const [first, second] = await Promise.all([
      provider.refresh(),
      provider.refresh(),
    ]);

    expect(first.previewUrl).toBe("https://editor.example.test/");
    expect(second.previewUrl).toBe("https://editor.example.test/");
    expect(registeredLeases).toHaveLength(2);
    expect(registeredLeases.map((entry) => entry.previewUrl)).toEqual([
      seededPreview.url,
      seededPreview.url,
    ]);
    expect(registeredLeases.every((entry) => entry.action === "refresh")).toBe(
      true,
    );
    expect(
      calls.filter((url) => url.endsWith("/sandbox/preview")),
    ).toHaveLength(0);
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
        "X-Gateway-Request-Id": expect.stringMatching(/^[a-f0-9]{32}$/),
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

  it("records only the correlated HTTP status for a rejected lease", async () => {
    const upstream = {
      open: vi.fn().mockResolvedValue(lease),
      refresh: vi.fn(),
    };
    const requestId = "d".repeat(32);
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
        .mockResolvedValue(
          new Response("secret preview body", { status: 400 }),
        ),
    );
    await expect(
      provider.open({ requestId, trigger: "component_mount" }),
    ).rejects.toMatchObject({
      stage: "gateway_lease",
      message: "gateway_unavailable",
      diagnostic: {
        requestId,
        reason: "http_rejected",
        httpStatus: 400,
      },
    });
  });

  it("classifies transport failures without retaining exception text", async () => {
    const upstream = {
      open: vi.fn().mockResolvedValue(lease),
      refresh: vi.fn(),
    };
    const transportError = new TypeError("private transport details", {
      cause: Object.assign(new Error("private cause"), {
        code: "ECONNREFUSED",
      }),
    });
    const provider = createGatewaySessionProvider(
      upstream,
      {
        controlUrl: "https://editor.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "synthetic-control-secret",
        expectedSandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
      },
      vi.fn<typeof fetch>().mockRejectedValue(transportError),
    );
    const failure = await provider.open().catch((error) => error);
    expect(failure).toMatchObject({
      diagnostic: { reason: "connection_refused" },
    });
    expect(failure.message).not.toContain("private transport details");
    expect(failure.message).not.toContain("private cause");
  });

  it("classifies AbortSignal timeout causes as timeout", async () => {
    const upstream = {
      open: vi.fn().mockResolvedValue(lease),
      refresh: vi.fn(),
    };
    const timeout = new TypeError("fetch failed", {
      cause: new DOMException("private timeout detail", "TimeoutError"),
    });
    const provider = createGatewaySessionProvider(
      upstream,
      {
        controlUrl: "https://editor.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "synthetic-control-secret",
        expectedSandboxCreatedAt: "2026-12-14T18:35:59.828644+00:00",
      },
      vi.fn<typeof fetch>().mockRejectedValue(timeout),
    );
    const failure = await provider.open().catch((error) => error);
    expect(failure).toMatchObject({
      diagnostic: { reason: "timeout" },
    });
    expect(failure.message).not.toContain("private timeout detail");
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
    expect(() =>
      createGatewaySessionProvider(upstream, {
        controlUrl: "https://localhost/_control/lease",
        publicUrl: "https://localhost/",
        controlToken: "synthetic-control-secret",
        expectedSandboxCreatedAt: "fixed-id",
      }),
    ).toThrow("gateway_unavailable");
    expect(() =>
      createGatewaySessionProvider(upstream, {
        controlUrl: "https://editor.example.test/_control/lease",
        publicUrl: "https://editor.example.test/",
        controlToken: "synthetic-control-secret",
        controlCaFile: "/tmp/fixture-ca.pem",
        expectedSandboxCreatedAt: "fixed-id",
      }),
    ).toThrow("gateway_unavailable");
  });
});
