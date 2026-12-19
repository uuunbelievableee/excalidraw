import { readFileSync } from "node:fs";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import { randomUUID } from "node:crypto";
import type {
  GatewayLeaseFailureReason,
  SessionRequestContext,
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
  requestId: string,
): Promise<number> =>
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
          "X-Gateway-Request-Id": requestId,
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
          resolve(status);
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

const transportFailureReason = (error: unknown): GatewayLeaseFailureReason => {
  const cause =
    typeof error === "object" && error !== null && "cause" in error
      ? (error as { cause?: unknown }).cause
      : undefined;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : typeof cause === "object" && cause !== null && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
  const errorName =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";
  const causeName =
    typeof cause === "object" && cause !== null && "name" in cause
      ? String((cause as { name?: unknown }).name)
      : "";
  if (
    [
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "CERT_HAS_EXPIRED",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
    ].includes(code)
  ) {
    return "tls_certificate_rejected";
  }
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return "dns_resolution_failed";
  }
  if (
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "ABORT_ERR" ||
    errorName === "TimeoutError" ||
    causeName === "TimeoutError"
  ) {
    return "timeout";
  }
  if (code === "ECONNRESET") return "connection_reset";
  return "network_error";
};

class GatewayLeaseHttpError extends Error {
  constructor(readonly status: number) {
    super("gateway_lease_http_rejected");
  }
}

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
  const issue = async (
    action: "open" | "refresh",
    context?: SessionRequestContext,
  ): Promise<VscodeSession> => {
    const lease = await upstream[action](context);
    const requestId = context?.requestId ?? randomUUID().replaceAll("-", "");
    try {
      const body = JSON.stringify({
        action,
        sandboxCreatedAt: expectedSandboxCreatedAt,
        previewUrl: lease.previewUrl,
        expiresAt: lease.expiresAt,
        port: 8080,
      });
      const status = controlCaFile
        ? await postGatewayLeaseWithCa(
            controlUrl,
            controlToken,
            body,
            controlCaFile,
            requestId,
          )
        : await fetchImpl(controlUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${controlToken}`,
              "Content-Type": "application/json",
              "X-Gateway-Request-Id": requestId,
            },
            body,
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          }).then((response) => response.status);
      if (status < 200 || status >= 300) {
        throw new GatewayLeaseHttpError(status);
      }
    } catch (error) {
      if (error instanceof GatewayLeaseHttpError) {
        throw new VscodeSessionFailure("gateway_lease", {
          requestId,
          reason: "http_rejected",
          httpStatus: error.status,
        });
      }
      throw new VscodeSessionFailure("gateway_lease", {
        requestId,
        reason: transportFailureReason(error),
      });
    }
    return {
      provider: "same-site-gateway",
      previewUrl: publicUrl.toString(),
      expiresAt: lease.expiresAt,
    };
  };

  return {
    open: (context) => issue("open", context),
    refresh: (context) => issue("refresh", context),
  };
};
