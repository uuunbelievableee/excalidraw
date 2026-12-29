// Local experiment only. The deployed function never imports this module.
import {
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createGateway } from "../../server/gateway.mjs";
import { createSandbox } from "../../server/openlabs.mjs";

const refused = new Set([400, 401, 403, 404, 405, 409, 429, 503]);

export function guardedFetch(directory, transport = fetch) {
  const ready = join(directory, "ready.json");
  const marker = join(directory, "start.requested");
  const pending = join(directory, "start.pending");
  const uncertain = join(directory, "start.uncertain");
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

  function guardedOptions(options) {
    const signal = AbortSignal.any([
      options.signal,
      AbortSignal.timeout(remaining()),
    ]);
    signal.throwIfAborted();
    return { ...options, signal };
  }

  return async (url, options) => {
    if (options.method !== "POST" || !url.endsWith("/sandbox")) {
      if (options.method !== "GET" && !existsSync(marker)) {
        throw new Error("Not started by this experiment");
      }
      return transport(url, guardedOptions(options));
    }

    if (remaining() < 30000) {
      throw new Error("Insufficient experiment time");
    }
    if (existsSync(marker) || existsSync(uncertain)) {
      throw new Error("Experiment start already attempted");
    }
    // The guard can see a pending request even if this process exits.
    // Never overwrite another attempt or a previously accepted start.
    writeFileSync(pending, "", { flag: "wx", mode: 0o600 });
    let record;
    try {
      const request = guardedOptions(options);
      // A lost response requires a shutdown check but cannot authorize exec.
      record = uncertain;
      const response = await transport(url, request);
      if (response.ok) {
        record = marker;
      } else if (refused.has(response.status)) {
        record = undefined;
      }
      return response;
    } finally {
      if (record) {
        renameSync(pending, record);
      } else {
        unlinkSync(pending);
      }
    }
  };
}

async function main() {
  const [directory, accessDir] = process.argv.slice(2);
  const token = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
  if (!directory || !accessDir || !token || token.length > 4096) {
    throw new Error("Missing experiment configuration");
  }
  const { serve } = await import("./serve.mjs");
  let began;
  const start = createSandbox({
    token,
    allowCreate: !process.argv.includes("--resume-only"),
    fetchImpl: guardedFetch(directory),
    observe(phase) {
      if (phase === "request") {
        began = performance.now();
      }
      // Fixed phase labels and relative time only, never request/response data.
      process.stdout.write(
        `Experiment ${phase} +${Math.round(performance.now() - began)}ms\n`,
      );
    },
  });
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
  // Let an in-flight start report a refusal while the guard revokes access.
  function shutdown() {
    if (!existsSync(join(directory, "start.pending"))) {
      process.exit(0);
    }
    server.close();
  }
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(event, shutdown);
  }
  writeFileSync(join(accessDir, "listening"), "", { flag: "wx", mode: 0o600 });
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
