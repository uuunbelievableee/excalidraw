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
    return createGateway(
      { origin, signingKey, grants },
      createSandbox({ token }),
    );
  } catch {
    return disabled;
  }
}

export default { fetch: configure() };
