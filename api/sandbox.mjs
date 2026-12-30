import { createAccess, limitedLogin } from "../server/access.mjs";
import { createGateway, disabled } from "../server/gateway.mjs";
import { createSandbox } from "../server/openlabs.mjs";

function configure() {
  const {
    VERCEL_ENV,
    L1_ORIGIN: origin,
    L1_SIGNING_KEY: signingKey,
    L1_GRANTS: grants,
    OPENLABS_TOKEN: token,
  } = process.env;

  // Only the designated production host may spend the course quota.
  if (VERCEL_ENV !== "production" || !token || !origin) {
    return disabled;
  }
  try {
    const target = new URL(origin);
    if (target.protocol !== "https:" || target.origin !== origin) {
      return disabled;
    }
    if (!grants || /(?:^|,)assessment\./.test(grants)) {
      return disabled;
    }
    let assessment;
    if (process.env.L1_ASSESSMENT) {
      const { verifier, issuer, expires, review } = JSON.parse(
        process.env.L1_ASSESSMENT,
      );
      if (
        !/^assessment\.[\w-]{22}\.[\w-]{43}$/.test(verifier) ||
        !/^[a-f0-9]{64}$/.test(review.identity) ||
        !/^l1-review-[a-f0-9]{12}$/.test(review.workspaceName) ||
        !Number.isSafeInteger(review.usedSeconds) ||
        review.usedSeconds < 0
      ) {
        return disabled;
      }
      if (expires > Date.now()) {
        assessment = {
          access: createAccess(signingKey, verifier),
          reviewGrant: limitedLogin(origin, "assessment", issuer, expires),
          start: createSandbox({ token, allowCreate: false, review }),
        };
      }
    }
    return createGateway(
      { origin, signingKey, grants, assessment },
      createSandbox({ token }),
    );
  } catch {
    return disabled;
  }
}

export default { fetch: configure() };
