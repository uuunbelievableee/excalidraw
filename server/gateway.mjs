import { createAccess } from "./access.mjs";
import { SandboxError } from "./openlabs.mjs";

const statuses = {
  unauthorized: 401,
  rate_limit: 429,
  quota: 429,
  timeout: 504,
  capacity: 503,
  unavailable: 502,
};

function reply(status, data, cookie) {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (cookie) {
    headers.set("Set-Cookie", cookie);
  }
  return Response.json(data, { status, headers });
}

export function disabled() {
  return reply(503, { error: "disabled" });
}

export function createGateway({ origin, signingKey, grants }, start) {
  const access = createAccess(signingKey, grants);
  return async function handle(request) {
    if (request.method !== "POST") {
      return reply(405, { error: "forbidden" });
    }
    const url = new URL(request.url);
    const headers = request.headers;
    if (
      url.origin !== origin ||
      headers.get("origin") !== origin ||
      url.search ||
      url.pathname !== "/api/sandbox" ||
      !/^application\/json(?:;|$)/i.test(headers.get("content-type") || "")
    ) {
      return reply(403, { error: "forbidden" });
    }

    let body;
    try {
      if (Number(headers.get("content-length")) > 512) {
        return reply(413, { error: "forbidden" });
      }
      const raw = await request.text();
      if (raw.length > 512) {
        return reply(413, { error: "forbidden" });
      }
      body = JSON.parse(raw);
    } catch {
      return reply(400, { error: "forbidden" });
    }
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "accessCode") ||
      ("accessCode" in body && typeof body.accessCode !== "string")
    ) {
      return reply(400, { error: "forbidden" });
    }

    let cookie;
    try {
      if (!access.authorized(headers.get("cookie"))) {
        if (!body.accessCode) {
          return reply(401, { error: "unauthorized" });
        }
        const attempt = await access.login(body.accessCode);
        if (attempt.error) {
          return reply(statuses[attempt.error], { error: attempt.error });
        }
        cookie = attempt.cookie;
      }
      const { url, expiresAt } = await start();
      return reply(200, { url, expiresAt }, cookie);
    } catch (error) {
      // Don't forward provider responses, exception messages or signed URLs on failure.
      const code =
        error instanceof SandboxError && Object.hasOwn(statuses, error.code)
          ? error.code
          : "unavailable";
      return reply(statuses[code], { error: code }, cookie);
    }
  };
}
