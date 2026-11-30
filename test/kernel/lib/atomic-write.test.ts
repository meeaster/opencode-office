import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWrite } from "../../../src/lib/atomic-write.ts";
import { run } from "../../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atomic-write-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a missing folder is made, and the file takes the mode under the umask, 0600 by default", async () => {
  for (const [umask, given, defaulted] of [[0o022, 0o644, 0o600], [0o002, 0o664, 0o600]]) {
    const folder = join(dir, `umask-${umask.toString(8)}`, "nested");
    const previous = process.umask(umask);

    try {
      await run(atomicWrite(join(folder, "given"), "given", 0o664));
      await run(atomicWrite(join(folder, "default"), new TextEncoder().encode("default")));
    } finally {
      process.umask(previous);
    }

    expect(statSync(join(folder, "given")).mode & 0o777).toBe(given);
    expect(statSync(join(folder, "default")).mode & 0o777).toBe(defaulted);
    expect(readFileSync(join(folder, "default"), "utf8")).toBe("default");
    expect(readdirSync(folder).sort()).toEqual(["default", "given"]);
  }
});

test("a link at the path is replaced by the file, leaving its target and no temporary file", async () => {
  writeFileSync(join(dir, "target"), "target");
  symlinkSync("target", join(dir, "link"));

  await run(atomicWrite(join(dir, "link"), "new", 0o644));

  expect(lstatSync(join(dir, "link")).isFile()).toBe(true);
  expect(readFileSync(join(dir, "link"), "utf8")).toBe("new");
  expect(readFileSync(join(dir, "target"), "utf8")).toBe("target");
  expect(readdirSync(dir).sort()).toEqual(["link", "target"]);
});

test("the temporary file goes in the staging folder when one is given, and is gone after", async () => {
  await run(atomicWrite(join(dir, "committed", "file"), "text", 0o644, join(dir, "staging")));

  expect(readFileSync(join(dir, "committed", "file"), "utf8")).toBe("text");
  expect(readdirSync(join(dir, "committed"))).toEqual(["file"]);
  expect(readdirSync(join(dir, "staging"))).toEqual([]);
});
