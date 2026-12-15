// The seeds package in the compiled office: packages declare seeds through `@office/core/seeds/handles`, its
// `sync` lays them down after the switch, and its commands are package commands. What happens to
// receipts when a package goes, comes back or can't be read, and when declarations are refused.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Result } from "effect";
import { parseReceipts, receiptsFile, sha256 } from "../../packages/seeds/store.ts";
import { packageProject, read, write } from "../support/package-project.ts";

function seed(o: Awaited<ReturnType<typeof packageProject>>, id: string, adds: string) {
  o.declare(id, `{setup: c => Effect.gen(function* () {${adds}})}`, 'import { seeds } from "@office/core/seeds/handles";', ["seeds"]);
}

/** The receipts file's map, or undefined when there is none. */
const receipts = (dir: string) => existsSync(join(dir, receiptsFile)) ? Object.fromEntries(Result.getOrThrow(parseReceipts(read(join(dir, receiptsFile))))) : undefined;

/** Every seed output: the seeded files `paths` (null when absent), and every file in the store, with its bytes. */
function outputs(dir: string, paths: Array<string>) {
  const store = join(dir, ".office/seeds");

  return {
    files: Object.fromEntries(paths.map(path => [path, existsSync(join(dir, path)) ? read(join(dir, path)) : null])),
    store: existsSync(store) ? Object.fromEntries(readdirSync(store).sort().map(name => [name, read(join(store, name))])) : {},
  };
}

test("deselecting a pulled-in and a local package leaves their files and drops their receipts; selecting again marks a file still there and recreates a deleted one; an unread package stops every seed", async () => {
  using o = await packageProject();
  const { dir, cli } = o;
  const paths = ["knowledge/README.md", "notes/l.md", "notes/gone.md"];
  const local = (version: string) => seed(o, "local", `yield* seeds.add(c,{destination:"notes/l.md",source:"l.md"}); yield* seeds.add(c,{destination:"notes/gone.md",text:"gone ${version}\\n"})`);
  local("v1");
  o.write("packages/local/local/l.md", "local\n");
  const both = () => o.select(["local"], {}, 'import { Knowledge } from "@office/core/knowledge";', "yield* Knowledge();");
  both();
  const remote = o.read("node_modules/@office/core/packages/knowledge/seed/knowledge/README.md");
  expect(cli(0, "sync", "--packages")).toContain("package seeds: created knowledge/README.md from package knowledge");
  const retained = { ".opencode/opencode.jsonc": { package: "opencode", sha256: sha256(o.read(".opencode/opencode.jsonc")) } };
  const knowledge = Object.fromEntries(Object.entries(receipts(dir)!).filter(([, row]) => row.package === "knowledge"));
  expect(receipts(dir)).toEqual({
    ...retained,
    ...knowledge,
    "notes/gone.md": { package: "local", sha256: sha256("gone v1\n") },
    "notes/l.md": { package: "local", sha256: sha256("local\n") },
    "knowledge/README.md": { package: "knowledge", sha256: sha256(remote) },
  });
  expect(read(join(dir, "office.lock"))).not.toContain("seeds:");
  const store = outputs(dir, []).store;

  // Deselected: nothing is deleted, each path is named, and the receipts go; the store keeps every seed.
  rmSync(join(dir, "notes/gone.md"));
  o.select([]);
  const dropped = cli(0, "sync", "--packages");

  expect(dropped).toContain("package seeds: left in place: notes/l.md (package local no longer seeds it)");
  expect(dropped).toContain("package seeds: left in place: knowledge/README.md (package knowledge no longer seeds it)");
  expect(dropped).toContain("package seeds: left in place: notes/gone.md (package local no longer seeds it)");
  expect(outputs(dir, paths).files).toEqual({ "knowledge/README.md": remote, "notes/l.md": "local\n", "notes/gone.md": null });
  expect(receipts(dir)).toEqual(retained);
  const seedsAfter = outputs(dir, []).store;

  expect(Object.entries(store).filter(([name]) => name !== "receipts.json").every(([name, bytes]) => seedsAfter[name] === bytes)).toBe(true);

  // Selected again: files still there are marked as already there; the deleted one comes back.
  both();
  cli(0, "sync", "--packages");
  expect(outputs(dir, paths).files).toEqual({ "knowledge/README.md": remote, "notes/l.md": "local\n", "notes/gone.md": "gone v1\n" });
  expect(receipts(dir)).toEqual({
    ...retained,
    ...Object.fromEntries(Object.keys(knowledge).map(key => [key, { package: "knowledge", existing: true }])),
    "notes/gone.md": { package: "local", sha256: sha256("gone v1\n") },
    "notes/l.md": { package: "local", existing: true },
    "knowledge/README.md": { package: "knowledge", existing: true },
  });

  const before = outputs(dir, paths);
  const previousCopy = o.read(".office/packages/local/index.ts");
  local("v2");
  const collection = o.path("node_modules/@office/core");
  renameSync(collection, collection + "-gone");
  expect(o.sync(1)).toContain("@office/core");
  expect(o.read(".office/packages/local/index.ts")).toBe(previousCopy);
  expect(outputs(dir, paths)).toEqual(before);

  renameSync(collection + "-gone", collection);
  expect(cli(0, "sync", "--packages")).toContain("package seeds: updated notes/gone.md to package local's new seed, as the file was unchanged");
  expect(read(join(dir, "notes/gone.md"))).toBe("gone v2\n");
}, 60_000);

test("a wrong shape is refused before the package set switches; a missing source, a clash or a refused path stops sync after it, with no seed output written", async () => {
  using o = await packageProject();
  const { dir, cli, select } = o;
  const pkg = o.path("packages/local/bad");
  const installed = () => lstatSync(o.path(".office/packages/bad")).ino;
  const paths = ["notes/a.md", "notes/o.md", "notes/new.md"];

  seed(o, "bad", 'yield* seeds.add(c,{destination:"notes/a.md",source:"a.md"})');
  write(join(pkg, "a.md"), "a\n");
  mkdirSync(join(pkg, "empty"));
  seed(o, "other", String.raw`yield* seeds.add(c,{destination:"notes/o.md",text:"o v1\n"})`);
  select(["bad", "other"]);
  cli(0, "sync");
  // Another package's seed changes too, so a sync that went ahead would write.
  seed(o, "other", String.raw`yield* seeds.add(c,{destination:"notes/o.md",text:"o v2\n"}); yield* seeds.add(c,{destination:"notes/new.md",text:"new\n"})`);
  const before = outputs(dir, paths);

  // Plain JavaScript can give both, neither or an unknown key: gathering refuses each.
  for (const [entry, reason] of [['{destination:"x.md",source:"a.md",text:"b"}', "seeds: source or text: give exactly one"], ['{destination:"x.md"}', "seeds: source or text: give exactly one"], ['{destination:"x.md",source:"a.md",mode:1}', "seeds: mode is not declared"]]) {
    const previousCopy = installed();

    seed(o, "bad", `yield* seeds.add(c, ${entry})`);
    expect(cli(1, "sync")).toContain(reason);
    expect(installed()).toBe(previousCopy);
    expect(outputs(dir, paths)).toEqual(before);
  }

  // File errors occur in the hook after delivery.
  for (const [adds, reason] of [
    ['yield* seeds.add(c,{destination:"notes/b.md",source:"missing.md"})', "package bad's seed notes/b.md: source missing.md does not exist in the package"],
    ['yield* seeds.add(c,{destination:"notes/o.md",source:"a.md"})', "notes/o.md is seeded by both package bad and package other"],
    ['yield* seeds.add(c,{destination:".office/seeds/x",source:"a.md"})', "package bad's seed .office/seeds/x: .office/seeds/x: in .office/, which office manages"],
    ['yield* seeds.add(c,{destination:".office/x",source:"empty"})', "package bad's seed .office/x: .office/x: in .office/, which office manages"],
    [String.raw`yield* seeds.add(c,{destination:"notes/z\u0000.md",text:""})`, "package bad's seed notes/z\u0000.md: notes/z\u0000.md: not a plain path relative to the office"],
  ]) {
    const previousCopy = installed();

    seed(o, "bad", `yield* seeds.add(c,{destination:"notes/a.md",source:"a.md"}); ${adds}`);
    const output = cli(1, "sync");

    expect(output).toContain(`no seed was written: ${reason}`);
    expect(output).toContain("package seeds: its sync failed");
    expect(installed()).not.toBe(previousCopy);
    expect(outputs(dir, paths)).toEqual(before);
  }
}, 60_000);
