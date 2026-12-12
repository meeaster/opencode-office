import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { failureOf, run } from "../../../test/support/effect.ts";
import { readResolved, writeResolved } from "../record.ts";
import { resolvedPath } from "../resolved.ts";

test("sync keeps identical references in place and replaces changed records and links by rename", async () => {
  const root = mkdtempSync(join(tmpdir(), "references-record-"));
  const path = join(root, resolvedPath);
  const rows = [{ owner: "office.ts", name: "docs", url: "https://example.org/docs.git" }];
  try {
    await run(writeResolved(root, rows));
    utimesSync(path, 1, 1);
    const before = lstatSync(path);
    await run(writeResolved(root, rows));
    expect(lstatSync(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });

    const target = join(root, "other.json");
    renameSync(path, target);
    symlinkSync(target, path);
    await run(writeResolved(root, rows));
    const replaced = lstatSync(path);
    expect(replaced.isFile()).toBe(true);
    expect(lstatSync(target).mtimeMs).toBe(before.mtimeMs);
    await run(writeResolved(root, []));
    expect(lstatSync(path).ino).not.toBe(replaced.ino);
    expect(await run(readResolved(root))).toEqual([]);

    rmSync(path);
    mkdirSync(path);
    expect((await failureOf(writeResolved(root, rows))).message).toContain(path);
    expect(readdirSync(dirname(path))).toEqual(["resolved.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
