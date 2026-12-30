// Build a new, unlinked upload directory. No account access or deployment.
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runtime = [
  "api/sandbox.mjs",
  "server/access.mjs",
  "server/gateway.mjs",
  "server/openlabs.mjs",
];

async function regular(path) {
  if (!(await lstat(path)).isFile()) {
    throw new Error("Expected a regular file");
  }
  return readFile(path);
}

export async function stage(root, revision) {
  const build = join(root, "excalidraw-app/build");
  const output = await mkdtemp(join(tmpdir(), "l1-candidate-"));
  let count = 0;
  let hasButton = false;
  async function publishAssets(source, dest) {
    if (!(await lstat(source)).isDirectory()) {
      throw new Error("Unexpected directory link");
    }
    await mkdir(dest);
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const name = entry.name;
      if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(name) || entry.isSymbolicLink()) {
        throw new Error("Unexpected hidden file or link");
      }
      const from = join(source, name);
      const to = join(dest, name);
      if (entry.isDirectory()) {
        if (
          source === build &&
          !["assets", "fonts", "screenshots"].includes(name)
        ) {
          throw new Error("Unexpected public directory");
        }
        await publishAssets(from, to);
      } else if (!name.endsWith(".map")) {
        if (
          name !== "_headers" &&
          !/\.(css|html|ico|jpg|js|json|png|svg|txt|webmanifest|woff2|xml)$/.test(
            name,
          )
        ) {
          throw new Error("Unexpected public file type");
        }
        const data = await regular(from);
        if (
          [
            "OPENLABS_TOKEN",
            "L1_GRANTS",
            "L1_SIGNING_KEY",
            "L1_ASSESSMENT",
            ".daytonaproxy01.net/",
          ].some((text) => data.includes(text))
        ) {
          throw new Error("Forbidden server or preview marker in public asset");
        }
        hasButton ||= name.endsWith(".js") && data.includes("toolbar-vscode");
        await writeFile(to, data);
        count++;
      }
    }
  }
  try {
    await publishAssets(build, join(output, "public"));
    const version = JSON.parse(
      await regular(join(output, "public/version.json")),
    ).version;
    const index = await regular(join(output, "public/index.html"));
    if (
      !hasButton ||
      !version.endsWith(`-${revision}`) ||
      !index.includes(version)
    ) {
      throw new Error("Rebuild the L1 whiteboard at the current commit");
    }
    for (const folder of ["api", "server"]) {
      if (!(await lstat(join(root, folder))).isDirectory()) {
        throw new Error("Unexpected server directory link");
      }
      await mkdir(join(output, folder));
    }
    for (const file of runtime) {
      await writeFile(join(output, file), await regular(join(root, file)));
    }
    const config = JSON.parse(await regular(join(root, "vercel.json")));
    await writeFile(
      join(output, "vercel.json"),
      JSON.stringify({
        ...config,
        framework: null,
        outputDirectory: "public",
        installCommand: "",
        buildCommand: "",
      }),
    );
    await writeFile(
      join(output, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        engines: { node: "24.x" },
      }),
    );
    // Import from the candidate alone, with no user configuration and no network.
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      globalThis.fetch = () => { throw new Error(); };
      const { default: api } = await import("./api/sandbox.mjs");
      const res = await api.fetch(new Request("https://local.invalid/api/sandbox", { method: "POST" }));
      if (res.status !== 503 || (await res.json()).error !== "disabled") process.exit(1);
    `,
      ],
      { cwd: output, env: { VERCEL_ENV: "production" }, stdio: "ignore" },
    );
    return { output, version, files: count + runtime.length + 2 };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, "../..");
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (git("status", "--porcelain")) {
    throw new Error("Stage from a clean local checkpoint");
  }
  const result = await stage(root, git("rev-parse", "--short", "HEAD"));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
