import { readFileSync } from "node:fs";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import type {
  VscodeSession,
  VscodeSessionProvider,
} from "./session-service.js";
import { VscodeSessionFailure } from "./session-service.js";

type GatewayProviderConfig = {
  controlUrl?: string;
  publicUrl?: string;
  controlToken?: string;
  expectedSandboxCreatedAt?: string;
  controlCaFile?: string;
};

const isLoopbackHostname = (hostname: string) => {
  const value = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    value === "localhost" ||
    value.endsWith(".localhost") ||
    value === "::1" ||
    value.startsWith("127.")
  );
};

const postGatewayLeaseWithCa = (
  url: URL,
  controlToken: string,
  body: string,
  caFile: string,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const agent = new HttpsAgent({
      ca: [...rootCertificates, readFileSync(caFile)],
    });
    const request = httpsRequest(
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${controlToken}`,
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        },
        // Keep the normal public roots and add this CA only for this one
        // loopback control request. Do not widen trust for OpenLabs requests.
        agent,
        ...(hostname === "localhost" ? { family: 4 } : {}),
        signal: AbortSignal.timeout(10_000),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.on("error", reject);
        response.on("end", () => {
          agent.destroy();
          if (status >= 200 && status < 300) resolve();
          else reject(new Error("gateway_unavailable"));
        });
        response.resume();
      },
    );
    request.on("error", (error) => {
      agent.destroy();
      reject(error);
    });
    request.end(body);
  });

const requiredHttpsUrl = (value: string | undefined) => {
  if (!value) {
    throw new Error("gateway_unavailable");
  }
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("gateway_unavailable");
  }
  return url;
};

/** Keeps the OpenLabs lease on the server-to-server side of the gateway. */
export const createGatewaySessionProvider = (
  upstream: VscodeSessionProvider,
  config: GatewayProviderConfig,
  fetchImpl: typeof fetch = fetch,
): VscodeSessionProvider => {
  const publicUrl = requiredHttpsUrl(config.publicUrl);
  const controlUrl = requiredHttpsUrl(config.controlUrl);
  if (
    publicUrl.pathname !== "/" ||
    publicUrl.search ||
    publicUrl.hash ||
    controlUrl.origin !== publicUrl.origin ||
    controlUrl.pathname !== "/_control/lease" ||
    controlUrl.search ||
    controlUrl.hash
  ) {
    throw new Error("gateway_unavailable");
  }
  const controlToken = config.controlToken;
  const expectedSandboxCreatedAt = config.expectedSandboxCreatedAt;
  const controlCaFile = config.controlCaFile;
  if (!controlToken || !expectedSandboxCreatedAt) {
    throw new Error("gateway_unavailable");
  }
  const isLoopbackControl = isLoopbackHostname(controlUrl.hostname);
  if (
    (controlCaFile && !isLoopbackControl) ||
    (isLoopbackControl && !controlCaFile)
  ) {
    throw new Error("gateway_unavailable");
  }
  const issue = async (action: "open" | "refresh"): Promise<VscodeSession> => {
    const lease = await upstream[action]();
    try {
      const body = JSON.stringify({
        action,
        sandboxCreatedAt: expectedSandboxCreatedAt,
        previewUrl: lease.previewUrl,
        expiresAt: lease.expiresAt,
        port: 8080,
      });
      if (controlCaFile) {
        await postGatewayLeaseWithCa(
          controlUrl,
          controlToken,
          body,
          controlCaFile,
        );
      } else {
        const response = await fetchImpl(controlUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${controlToken}`,
            "Content-Type": "application/json",
          },
          body,
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          throw new Error("gateway_unavailable");
        }
      }
    } catch {
      throw new VscodeSessionFailure("gateway_lease");
    }
    return {
      provider: "same-site-gateway",
      previewUrl: publicUrl.toString(),
      expiresAt: lease.expiresAt,
    };
  };

  return {
    open: () => issue("open"),
    refresh: () => issue("refresh"),
  };
};
