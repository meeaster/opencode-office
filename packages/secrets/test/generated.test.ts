import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../../../test/support/effect.ts";
import { ensureGenerated, generatedFile } from "../generated.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-secrets-generated-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("secrets are generated once: a later run adds only new ones and keeps every value", async () => {
  const path = generatedFile(join(dir, "state/data/secrets"), "doop");

  expect(path).toBe(join(dir, "state/data/secrets/generated/doop.env"));
  expect(await run(ensureGenerated(path, { DOOP_AUTH: { generate: "hex", bytes: 32 } }))).toEqual(["DOOP_AUTH"]);

  const first = readFileSync(path, "utf8");

  expect(first).toMatch(/^DOOP_AUTH=[0-9a-f]{64}\n$/);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "state/data/secrets/generated")).mode & 0o777).toBe(0o700);

  expect(await run(ensureGenerated(path, { DOOP_AUTH: { generate: "hex", bytes: 32 }, DOOP_KEYS: { generate: "base64", bytes: 32, prefix: "k1:" } }))).toEqual(["DOOP_KEYS"]);

  const [auth, keys] = readFileSync(path, "utf8").split("\n");

  expect(`${auth}\n`).toBe(first);
  expect(Buffer.from(keys.replace(/^DOOP_KEYS=k1:/, ""), "base64")).toHaveLength(32);
  expect(await run(ensureGenerated(path, { DOOP_AUTH: { generate: "hex", bytes: 32 } }))).toEqual([]);
});
