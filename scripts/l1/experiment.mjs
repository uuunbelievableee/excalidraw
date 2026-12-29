// Local experiment only. The deployed function never imports this module.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createGateway } from "../../server/gateway.mjs";
import { createSandbox } from "../../server/openlabs.mjs";

export function guardedFetch(directory, transport = fetch) {
  const ready = join(directory, "ready.json");
  const marker = join(directory, "start.requested");
  function remaining() {
    const { pid, deadlineMs } = JSON.parse(readFileSync(ready, "utf8"));
    if (
      !Number.isSafeInteger(pid) ||
      pid < 2 ||
      !Number.isSafeInteger(deadlineMs)
    ) {
      throw new Error("Invalid experiment guard");
    }
    process.kill(pid, 0);
    const ms = deadlineMs - Date.now();
    if (ms <= 0 || ms > 900000) {
      throw new Error("Experiment closed");
    }
    return ms;
  }

  return async (url, options) => {
    const start = options.method === "POST" && url.endsWith("/sandbox");
    if (start) {
      if (remaining() < 30000) {
        throw new Error("Insufficient experiment time");
      }
      // Record intent before the last check so concurrent shutdown sees it.
      writeFileSync(marker, "", { flag: "a", mode: 0o600 });
    } else if (options.method !== "GET" && !existsSync(marker)) {
      throw new Error("Not started by this experiment");
    }
    const signal = AbortSignal.any([
      options.signal,
      AbortSignal.timeout(remaining()),
    ]);
    return transport(url, { ...options, signal });
  };
}

async function main() {
  const [directory, accessDir] = process.argv.slice(2);
  const token = process.env.OPENLABS_TOKEN;
  if (!directory || !accessDir || !token) {
    throw new Error("Missing experiment configuration");
  }
  const { serve } = await import("./serve.mjs");
  const start = createSandbox({ token, fetchImpl: guardedFetch(directory) });
  const server = await serve(
    (origin) =>
      createGateway(
        {
          origin,
          signingKey: readFileSync(join(accessDir, "L1_SIGNING_KEY"), "utf8"),
          grants: readFileSync(join(accessDir, "L1_GRANTS"), "utf8"),
        },
        start,
      ),
    43173,
  );
  process.stdout.write(`Local experiment: ${server.origin}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error(
      "Local experiment unavailable. Check guard, access files and build.",
    );
    process.exitCode = 1;
  });
}
