import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const cookieName = "__Host-l1";
const lifetime = 30 * 24 * 60 * 60;
const validId = /^[a-z0-9-]{1,24}$/;
const validKey = /^[A-Za-z0-9_-]{43}$/;
const encode = (bytes) => bytes.toString("base64url");

async function passwordHash(code, salt) {
  const bytes = await derive(code, salt, 32, {
    N: 32768,
    r: 8,
    p: 3,
    maxmem: 64 * 1024 * 1024,
  });
  return encode(bytes);
}

// Generate independent, high-entropy credentials. Only the verifier is deployed.
export async function newGrant(id) {
  if (typeof id !== "string" || !validId.test(id)) {
    throw new Error("Expected a short lowercase user ID");
  }
  const code = `${id}.${encode(randomBytes(32))}`;
  const salt = encode(randomBytes(16));
  return {
    code,
    verifier: [id, salt, await passwordHash(code, salt)].join("."),
  };
}

function equal(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAccess(signingKey, verifiers) {
  if (!signingKey || !validKey.test(signingKey) || !verifiers) {
    throw new Error("Missing access configuration");
  }
  const users = new Map();
  for (const entry of verifiers.split(",")) {
    const [id, salt, hash, extra] = entry.split(".");
    if (
      !validId.test(id) ||
      !salt ||
      !/^[\w-]{22}$/.test(salt) ||
      !hash ||
      !validKey.test(hash) ||
      extra !== undefined ||
      users.has(id)
    ) {
      throw new Error("Invalid access configuration");
    }
    users.set(id, { salt, hash });
  }

  // Rotating a user's verifier also invalidates sessions issued to that user.
  function sign(id, expires) {
    return createHmac("sha256", signingKey)
      .update([cookieName, id, expires, users.get(id).hash].join("."))
      .digest("base64url");
  }

  function sessionEnd(cookies) {
    const value = cookies
      ?.split(/;\s*/)
      .find((part) => part.startsWith(`${cookieName}=`));
    if (!value) {
      return false;
    }
    const [id, expires, signature, extra] = value
      .slice(cookieName.length + 1)
      .split(".");
    return (
      users.has(id) &&
      /^[0-9]{10}$/.test(expires) &&
      Date.now() < Number(expires) * 1000 &&
      extra === undefined &&
      !!signature &&
      equal(signature, sign(id, expires)) &&
      Number(expires) * 1000
    );
  }

  // Bound memory and CPU per instance. The random code is the primary defense
  // against guessing across independent serverless instances.
  let checking = 0;
  const failures = new Map();
  async function login(code, until = Infinity) {
    const [id, password, extra] = code.split(".");
    const user = users.get(id);
    if (!user || !password || !validKey.test(password) || extra !== undefined) {
      return { error: "unauthorized" };
    }
    const now = Date.now();
    const attempts = failures.get(id);
    if (checking >= 2 || (attempts?.until > now && attempts.count >= 5)) {
      return { error: "rate_limit" };
    }
    checking++;
    try {
      if (!equal(user.hash, await passwordHash(code, user.salt))) {
        // Another check for this user may have completed during scrypt.
        const current = failures.get(id);
        const failedAt = Date.now();
        const window =
          current?.until > failedAt
            ? current
            : { until: failedAt + 60000, count: 0 };
        window.count++;
        failures.set(id, window);
        return { error: "unauthorized" };
      }
      failures.delete(id);
      const nowSeconds = Math.floor(Date.now() / 1000);
      const expires = Math.min(nowSeconds + lifetime, Math.floor(until / 1000));
      if (!Number.isSafeInteger(expires) || expires <= nowSeconds) {
        return { error: "unauthorized" };
      }
      const value = [id, expires, sign(id, expires)].join(".");
      return {
        cookie: `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${
          expires - nowSeconds
        }`,
      };
    } finally {
      checking--;
    }
  }
  return { authorized: (cookies) => !!sessionEnd(cookies), sessionEnd, login };
}
