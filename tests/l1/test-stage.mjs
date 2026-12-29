import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { stage } from "../../scripts/l1/stage.mjs";

async function fixture(t) {
  const repo = resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(join(tmpdir(), "l1-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const build = join(root, "excalidraw-app/build");
  await mkdir(join(build, "assets"), { recursive: true });
  for (const file of [
    "api/sandbox.mjs",
    "server/gateway.mjs",
    "server/access.mjs",
    "server/openlabs.mjs",
    "vercel.json",
  ]) {
    await cp(join(repo, file), join(root, file));
  }
  await writeFile(
    join(build, "version.json"),
    JSON.stringify({ version: "today-a123" }),
  );
  await writeFile(join(build, "index.html"), "<!-- today-a123 -->");
  await writeFile(join(build, "assets/app.js"), "toolbar-vscode");
  return { root, build };
}

test("candidate includes only static output and the isolated, disabled gateway", async (t) => {
  const { root, build } = await fixture(t);
  for (const file of [
    ".vercel/project.json",
    ".env.local",
    "server/other.mjs",
    "api/other.mjs",
  ]) {
    await mkdir(resolve(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), "fixture");
  }
  await writeFile(join(build, "assets/app.js.map"), "fixture");
  const { output, files } = await stage(root, "a123");
  t.after(() => rm(output, { recursive: true, force: true }));
  assert.equal(files, 9);
  assert.deepEqual((await readdir(output)).sort(), [
    "api",
    "package.json",
    "public",
    "server",
    "vercel.json",
  ]);
  assert.deepEqual(await readdir(join(output, "api")), ["sandbox.mjs"]);
  assert.deepEqual((await readdir(join(output, "server"))).sort(), [
    "access.mjs",
    "gateway.mjs",
    "openlabs.mjs",
  ]);
  assert.deepEqual(await readdir(join(output, "public/assets")), ["app.js"]);
  const config = JSON.parse(await readFile(join(output, "vercel.json")));
  assert.equal(config.functions["api/sandbox.mjs"].maxDuration, 60);
  assert.equal(config.installCommand, "");
  assert.equal(config.buildCommand, "");
  assert.equal(config.outputDirectory, "public");
});

test("reject stale builds, links, hidden files and public server markers", async (t) => {
  const { root, build } = await fixture(t);
  await assert.rejects(stage(root, "b456"), /Rebuild/);
  const link = join(build, "link.js");
  await symlink(join(root, "server/gateway.mjs"), link);
  await assert.rejects(stage(root, "a123"), /hidden file or link/);
  await rm(link);
  const hidden = join(build, ".env");
  await writeFile(hidden, "fixture");
  await assert.rejects(stage(root, "a123"), /hidden file or link/);
  await rm(hidden);
  await writeFile(join(build, "config.js"), "OPENLABS_TOKEN");
  await assert.rejects(stage(root, "a123"), /Forbidden/);
});
