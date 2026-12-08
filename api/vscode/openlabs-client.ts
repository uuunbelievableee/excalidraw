const OPENLABS_API_BASE = "https://openlabs.live/api/builder-sandbox/v1";
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const timestampMicros = (value: unknown): number => {
  if (typeof value !== "string") {
    return NaN;
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    return NaN;
  }
  const fraction = /\.(\d+)(?=Z|[+-]\d{2}:?\d{2}$)/i.exec(value)?.[1] ?? "";
  const micros = Number((fraction + "000000").slice(0, 6));
  return Math.floor(milliseconds / 1000) * 1_000_000 + micros;
};

const isSafePreviewUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 8192) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      !/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[|172\.(1[6-9]|2[0-9]|3[01])\.)/i.test(
        url.hostname,
      )
    );
  } catch {
    return false;
  }
};

const readBoundedResponse = async (response: Response): Promise<string> => {
  if (!response.body) {
    throw new Error("openlabs_unavailable");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("openlabs_unavailable");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

export type OpenLabsPreview = {
  url: string;
  port: 8080;
  expiresAt: string;
};

export interface OpenLabsSessionClient {
  getSandbox(): Promise<JsonRecord>;
  createCodeServerPreview(): Promise<JsonRecord>;
}

/**
 * Server-only OpenLabs REST client for the two calls needed to expose an
 * already-running code-server. It deliberately has no create, resume, exec,
 * stop, or caller-selected URL/command operation.
 */
export class OpenLabsSandboxClient implements OpenLabsSessionClient {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(token: string, fetchImpl: typeof fetch = fetch) {
    if (
      typeof token !== "string" ||
      !token.startsWith("plk_") ||
      /\s/.test(token) ||
      token.length > 8192
    ) {
      throw new Error("openlabs_unavailable");
    }

    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  async getSandbox(): Promise<JsonRecord> {
    return this.request("GET", "/sandbox");
  }

  async createCodeServerPreview(): Promise<JsonRecord> {
    return this.request("POST", "/sandbox/preview", { port: 8080 });
  }

  private async request(
    method: "GET" | "POST",
    path: "/sandbox" | "/sandbox/preview",
    body?: { port: 8080 },
  ): Promise<JsonRecord> {
    try {
      const response = await this.fetchImpl(`${OPENLABS_API_BASE}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error("openlabs_unavailable");
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_RESPONSE_BYTES
      ) {
        throw new Error("openlabs_unavailable");
      }

      const text = await readBoundedResponse(response);
      const value: unknown = JSON.parse(text);
      if (!isRecord(value)) {
        throw new Error("openlabs_unavailable");
      }

      return value;
    } catch {
      // Do not forward provider response bodies, URLs, or exception messages.
      throw new Error("openlabs_unavailable");
    }
  }
}

export const createOpenLabsSessionProvider = (
  client: OpenLabsSessionClient,
  expectedSandboxCreatedAt?: string,
): import("./session-service").VscodeSessionProvider => {
  const openOrRefresh = async () => {
    const status = await client.getSandbox();
    if (!isRecord(status.sandbox) || status.sandbox.state !== "started") {
      throw new Error("openlabs_unavailable");
    }

    const actualCreatedAt = timestampMicros(status.sandbox.createdAt);
    const expectedCreatedAt = timestampMicros(expectedSandboxCreatedAt);
    if (
      !Number.isFinite(expectedCreatedAt) ||
      !Number.isFinite(actualCreatedAt) ||
      actualCreatedAt !== expectedCreatedAt
    ) {
      throw new Error("openlabs_unavailable");
    }

    const preview = await client.createCodeServerPreview();
    const expiresAt =
      typeof preview.expiresAt === "string"
        ? Date.parse(preview.expiresAt)
        : NaN;
    if (
      preview.port !== 8080 ||
      !isSafePreviewUrl(preview.url) ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      throw new Error("openlabs_unavailable");
    }

    return {
      provider: "openlabs" as const,
      previewUrl: preview.url,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  };

  return {
    open: openOrRefresh,
    refresh: openOrRefresh,
  };
};
