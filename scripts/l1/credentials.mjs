// Run on a trusted local machine. Never emit secrets on stdout or in arguments.
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { newGrant } from "../../server/access.mjs";

const ids = process.argv.slice(2);
if (
  !ids.length ||
  new Set(ids).size !== ids.length ||
  ids.some((id) => !/^[a-z0-9-]{1,24}$/.test(id))
) {
  throw new Error(
    "Use unique, lowercase IDs. Example: node scripts/l1/credentials.mjs owner reviewer",
  );
}
const output = await mkdtemp(join(tmpdir(), "l1-access-"));
const save = (name, value) =>
  writeFile(join(output, name), value, { mode: 0o600, flag: "wx" });
const verifiers = [];
for (const id of ids) {
  const { code, verifier } = await newGrant(id);
  await save(`${id}.access`, code);
  verifiers.push(verifier);
}
await save("L1_GRANTS", verifiers.join(","));
await save("L1_SIGNING_KEY", randomBytes(32).toString("base64url"));
process.stdout.write(`Private credential directory: ${output}\n`);
