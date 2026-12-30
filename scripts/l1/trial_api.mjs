// Staged ONLY as api/sandbox.mjs in the disposable protected review deployment.
// No public variable, query parameter or generic Preview flag enables this.
import { limitedLogin } from "../../server/access.mjs";
import { createGateway, disabled } from "../../server/gateway.mjs";
import { createSandbox } from "../../server/openlabs.mjs";

export function configureReview(env) {
  try {
    if (
      env.VERCEL_ENV !== "preview" ||
      !/^ai-builder-l1-redo-20261229-[a-z0-9]+-unbelievable1\.vercel\.app$/.test(
        env.VERCEL_URL,
      )
    ) {
      return disabled;
    }
    const origin = `https://${env.VERCEL_URL}`;
    const { signingKey, grants, issuer, token, review, expires } = JSON.parse(
      env.L1_REVIEW,
    );
    if (
      !token ||
      !/^[a-f0-9]{64}$/.test(issuer) ||
      !Number.isSafeInteger(expires) ||
      !/^[a-f0-9]{64}$/.test(review.identity) ||
      !Number.isSafeInteger(review.usedSeconds) ||
      !/^l1-review-[a-f0-9]{12}$/.test(review.workspaceName)
    ) {
      return disabled;
    }
    const reviewGrant = limitedLogin(origin, "reviewer", issuer, expires);
    const handler = createGateway(
      { origin, signingKey, grants, reviewGrant },
      createSandbox({ token, allowCreate: false, review }),
    );
    return (request) => (Date.now() < expires ? handler(request) : disabled());
  } catch {
    return disabled;
  }
}

export default { fetch: configureReview(process.env) };
