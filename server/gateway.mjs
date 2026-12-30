import { createAccess } from "./access.mjs";
import { SandboxError } from "./openlabs.mjs";

const maxBodyBytes = 512;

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

export function createGateway(
  { origin, signingKey, grants, reviewGrant: limited, assessment },
  open,
) {
  const regular = {
    access: createAccess(signingKey, grants),
    start: open,
    reviewGrant: limited,
  };
  return async function handle(request) {
    const began = performance.now();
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
      if (Number(headers.get("content-length")) > maxBodyBytes) {
        void request.body?.cancel().catch(() => {});
        return reply(413, { error: "forbidden" });
      }
      // Content-Length can be absent. Bound the bytes retained even when
      // streamed, and cancel the stream by returning from the loop early.
      const bytes = new Uint8Array(maxBodyBytes);
      let size = 0;
      for await (const chunk of request.body) {
        if (chunk.byteLength > maxBodyBytes - size) {
          return reply(413, { error: "forbidden" });
        }
        bytes.set(chunk, size);
        size += chunk.byteLength;
      }
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, size),
      );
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
      const cookies = headers.get("cookie");
      // Selection conveys no authority. Each path authenticates against its
      // own verifiers, and the temporary identity has no ordinary privileges.
      const { access, start, reviewGrant } =
        assessment &&
        (body.accessCode?.startsWith("assessment.") ||
          assessment.access.authorized(cookies))
          ? assessment
          : regular;
      let deadline = access.sessionEnd(cookies);
      let resumeBy = 0;
      if (!deadline) {
        if (!body.accessCode) {
          return reply(401, { error: "unauthorized" });
        }
        const grant = reviewGrant
          ? reviewGrant(body.accessCode)
          : { code: body.accessCode };
        if (!grant) {
          return reply(401, { error: "unauthorized" });
        }
        deadline = grant.deadline;
        resumeBy = grant.resumeBy;
        const attempt = await access.login(grant.code, deadline);
        if (attempt.error) {
          return reply(statuses[attempt.error], { error: attempt.error });
        }
        cookie = attempt.cookie;
      }
      const times = [];
      const mark = (name) =>
        times.push(`${name};dur=${Math.round(performance.now() - began)}`);
      mark("auth");
      const { url, expiresAt } = await start({ deadline, resumeBy, mark });
      if (reviewGrant && !(deadline > Date.now())) {
        return disabled();
      }
      const response = reply(200, { url, expiresAt }, cookie);
      if (reviewGrant) {
        mark("total");
        response.headers.set("Server-Timing", times.join(", "));
      }
      return response;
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
