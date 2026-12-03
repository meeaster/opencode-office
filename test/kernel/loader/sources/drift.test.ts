import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializePackage } from "../../../../src/loader/sources/copies.ts";
import { sourceDrift } from "../../../../src/loader/sources/drift.ts";
import { resolvePackages } from "../../../../src/loader/sources/selection.ts";
import { run } from "../../../support/effect.ts";
import { fixtureFileHashes } from "../../../support/test-builtin-record.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-drift-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("a remote copy reports an unreadable record, then reports edits and the ref mismatch", async () => {
  const repo = "https://example.com/shared.git";
  const commit = "a".repeat(40);

  writeFileSync(join(dir, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{ name: shared, repo: ${repo}, path: pkg, ref: v2 }]\n`);
  const office = await readOffice(dir);
  const [item] = (await run(resolvePackages(office, "shared"))).packages;

  mkdirSync(item.dir, { recursive: true });
  const record = join(item.dir, ".source.json");
  const data = join(item.dir, "data.txt");

  writeFileSync(record, "{");
  expect(await run(sourceDrift(item))).toEqual({
    ok: false, copyNotes: ["no readable .source.json (office sync replaces the copy)"],
  });

  writeFileSync(data, "original\n");
  writeFileSync(record, JSON.stringify({ repo, path: "pkg", ref: "v1", commit, files: fixtureFileHashes(item.dir) }));
  writeFileSync(data, "edited\n");

  expect(await run(sourceDrift(item))).toEqual({
    ok: false,
    copyNotes: [
      `from ${repo} pkg at ${commit.slice(0, 12)} (ref v1)`,
      "package files edited: data.txt (edited); office sync restores them, as packages in .office/packages/ are read-only: to change one, copy it into packages/<another name>/ and list that instead",
      "office.yaml asks for v2; office sync updates it",
    ],
  });
});

test("a built-in whose record still matches can differ from the executable; a local package has no copy to check", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{ name: own }]\n");
  const office = await readOffice(dir);
  const [builtin] = (await run(resolvePackages(office, "office"))).packages;
  const [local] = (await run(resolvePackages(office, "own"))).packages;

  mkdirSync(local.dir, { recursive: true });
  await run(materializePackage(office, builtin, join(dir, ".office/packages")));

  const current = await run(sourceDrift(builtin));
  expect(current).toEqual({ ok: true, copyNotes: [expect.stringContaining("from the built-in copy of office"), "package files as copied"] });

  const skill = join(builtin.dir, "skills/office/SKILL.md");
  const original = readFileSync(skill);
  writeFileSync(skill, "edited\n");
  expect(await run(sourceDrift(builtin))).toEqual({
    ok: false,
    copyNotes: [expect.stringContaining("from the built-in copy of office"), expect.stringMatching(/^package files edited: skills\/office\/SKILL\.md \(edited\);/)],
  });
  writeFileSync(skill, original);

  const added = join(builtin.dir, "constructor");
  writeFileSync(added, "not in the record\n");
  expect((await run(sourceDrift(builtin))).copyNotes[1]).toStartWith("package files edited: constructor (added);");
  rmSync(added);

  writeFileSync(join(builtin.dir, "outdated.txt"), "this file belonged to the older executable\n");
  writeFileSync(join(builtin.dir, ".source.json"), JSON.stringify({ office: "old", commit: "fixture", files: fixtureFileHashes(builtin.dir) }));
  expect(await run(sourceDrift(builtin))).toEqual({
    ok: false,
    copyNotes: ["from the built-in copy of office old (commit fixture)", "differs from this office executable's copy (office sync updates it)"],
  });

  expect(await run(sourceDrift(local))).toEqual({ ok: true, copyNotes: [] });
});

test("a built-in package's bin/ files are delivered executable; one that loses its mode is reported and made executable again", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{ name: claude }]\n");
  const office = await readOffice(dir);
  const [claude] = (await run(resolvePackages(office, "claude"))).packages;
  const launcher = join(claude.dir, "bin/claude");

  expect(await run(materializePackage(office, claude, join(dir, ".office/packages")))).toEqual({ changes: ["installed .office/packages/claude, the built-in claude package"] });
  expect(statSync(launcher).mode & 0o100).toBe(0o100);
  expect(statSync(join(claude.dir, "settings.json")).mode & 0o111).toBe(0);

  chmodSync(launcher, 0o644);
  expect(await run(sourceDrift(claude))).toEqual({
    ok: false,
    copyNotes: [expect.stringContaining("from the built-in copy of office"), "bin/claude not executable (office sync restores the mode)"],
  });

  expect(await run(materializePackage(office, claude, join(dir, ".office/packages")))).toEqual({ changes: ["made .office/packages/claude/bin/claude executable again"] });
  expect(statSync(launcher).mode & 0o100).toBe(0o100);
  expect((await run(sourceDrift(claude))).ok).toBe(true);
});
