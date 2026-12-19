import type {
  VscodeSession,
  VscodeSessionProvider,
} from "./session-service.js";

type GatewayProviderConfig = {
  controlUrl?: string;
  publicUrl?: string;
  controlToken?: string;
  expectedSandboxCreatedAt?: string;
};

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
  if (!config.controlToken || !config.expectedSandboxCreatedAt) {
    throw new Error("gateway_unavailable");
  }

  const issue = async (action: "open" | "refresh"): Promise<VscodeSession> => {
    const lease = await upstream[action]();
    const response = await fetchImpl(controlUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.controlToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action,
        sandboxCreatedAt: config.expectedSandboxCreatedAt,
        previewUrl: lease.previewUrl,
        expiresAt: lease.expiresAt,
        port: 8080,
      }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error("gateway_unavailable");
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
