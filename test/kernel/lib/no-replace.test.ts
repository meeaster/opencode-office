import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renameNoReplace } from "../../../src/lib/no-replace.ts";
import { failureOf, run } from "../../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-no-replace-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a no-replace rename keeps an empty folder or a file already at the target, and moves into a free path", async () => {
  const from = join(dir, "from");
  mkdirSync(from);
  writeFileSync(join(from, "index.js"), "");
  const folder = join(dir, "folder");
  mkdirSync(folder);
  chmodSync(folder, 0o750);
  const { ino, mode } = statSync(folder);
  const file = join(dir, "file");
  writeFileSync(file, "owner");

  for (const target of [folder, file]) {
    expect(await failureOf(renameNoReplace(from, target))).toMatchObject({ _tag: "RenameError", code: "EEXIST" });
  }
  expect(statSync(folder)).toMatchObject({ ino, mode });
  expect(readdirSync(folder)).toEqual([]);
  expect(await failureOf(renameNoReplace(join(dir, "missing"), join(dir, "free")))).toMatchObject({ _tag: "RenameError", code: "ENOENT" });
  await run(renameNoReplace(from, join(dir, "free")));
  expect(existsSync(from)).toBe(false);
  expect(readdirSync(join(dir, "free"))).toEqual(["index.js"]);
});
