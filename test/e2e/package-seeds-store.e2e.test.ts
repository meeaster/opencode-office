// The seeds package's store in the compiled office: what the official packages lay down, a clone's
// first sync, a check that writes nothing, and an office.lock that still holds the old seeds:
// section.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Result } from "effect";
import { parseReceipts, receiptsFile, sha256 } from "../../packages/seeds/store.ts";
import { git } from "../support/git.ts";
import { packageProject, read, write } from "../support/package-project.ts";
import { toolPath } from "../../src/tool.ts";

const receipts = (dir: string) => Object.fromEntries(Result.getOrThrow(parseReceipts(read(join(dir, receiptsFile)))));

/** Every file under `folder`, relative to it, with its bytes. */
function tree(folder: string): Record<string, string> {
  return Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [relative(folder, join(entry.parentPath, entry.name)), readFileSync(join(entry.parentPath, entry.name), "latin1")]));
}

test("the official packages lay down their declared seeds with full receipts, office.lock holds none, an undeclared seed/ file stays put, and the seeds commands are listed and run", async () => {
  using o = await packageProject();
  const { dir, cli, select } = o;
  const shipped = toolPath("packages");
  const expected: Record<string, { package: string; sha256: string }> = {};
  const files: Record<string, string> = {};

  o.declare("plain", "{}");
  o.write("packages/local/plain/seed/plain.md", "never laid down\n");
  select(["plain"], {}, `
    import { Knowledge } from "@office/core/knowledge";
    import { CommitHooks } from "@office/core/commit-hooks";
    import { SecretScanning } from "@office/core/secret-scanning";
    import { ArtifactShare } from "@office/core/artifact-share";
  `, 'yield* Knowledge(); yield* CommitHooks(); yield* SecretScanning(); yield* ArtifactShare({url:"https://example.org"});');
  o.write("office.lock", o.read("office.lock").replace("tools:\n", "tools:\n  aqua:pre-commit/pre-commit: { version: 4.7.0 }\n  aqua:gitleaks/gitleaks: { version: 8.30.1 }\n"));
  cli(0, "sync", "--packages");

  for (const name of ["knowledge", "secret-scanning", "artifact-share", "opencode"]) {
    for (const [path, bytes] of Object.entries(tree(join(shipped, name, "seed")))) {
      expected[path] = { package: name, sha256: sha256(Buffer.from(bytes, "latin1")) };
      files[path] = bytes;
    }
  }

  expect(existsSync(join(dir, "knowledge/AGENTS.md"))).toBe(false);
  expect(receipts(dir)).toEqual(expected);

  for (const [path, bytes] of Object.entries(files)) {
    expect(readFileSync(join(dir, path), "latin1")).toBe(bytes);
  }
  expect(read(join(dir, "office.lock"))).not.toContain("seeds:");
  expect(existsSync(join(dir, "plain.md"))).toBe(false);

  const help = cli(0, "--help");

  expect(help).toContain("seeds diff [<path>]");
  expect(help).toContain("seeds settle <path>");
  expect(cli(0, "seeds", "diff")).toContain("No seeds are pending.");
  expect(cli(0, "seeds", "settle", "knowledge/README.md")).toContain("knowledge/README.md is current");
  expect(cli(1, "seeds", "settle")).toContain("usage: office seeds settle <path>");
}, 60_000);

test("a clone's first sync keeps the committed receipts and store, an edited file and a deleted one; check writes nothing with pending and missing stored seeds", async () => {
  using o = await packageProject({ withInstaller: true });
  const { dir, env, exe, cli, select } = o;
  const clone = join(dirname(dir), "cloned-clone");
  const pkg = join(dir, "packages/local/notes");
  const store = join(dir, ".office/seeds");

  o.declare("notes", '{setup: c => seeds.add(c,{destination:"notes",source:"starter"})}', 'import {seeds} from "@office/core/seeds/handles";', ["seeds"]);
  write(join(pkg, "starter/edited.md"), "laid down\n");
  write(join(pkg, "starter/deleted.md"), "laid down, then deleted\n");
  write(join(pkg, "starter/kept.md"), "laid down too\n");
  select(["notes"]);
  cli(0, "sync");
  write(join(dir, "notes/edited.md"), "the owner's edit\n");
  rmSync(join(dir, "notes/deleted.md"));

  // Of .office/, Git offers the store alone.
  expect(git(["status", "--porcelain", "--untracked-files=all"], dir).split("\n").filter(line => line.includes(".office/")).every(line => line.startsWith("?? .office/seeds/"))).toBe(true);
  git(["add", "-A"], dir);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "office"], dir);
  git(["clone", "-q", dir, clone]);
  expect(existsSync(join(clone, ".office/runtime/synced.json"))).toBe(false);
  const committed = tree(join(clone, ".office/seeds"));

  // The clone syncs on a machine of its own.
  const machine = join(dirname(dir), "cloned-clone-machine");
  const elsewhere = { ...env, OFFICE_MACHINE_RECORD: join(machine, "record.json"), OFFICE_MISE_CONFIG_DIR: join(machine, "mise"), OFFICE_MACHINE_DIR: join(machine, "data") };

  write(elsewhere.OFFICE_MACHINE_RECORD, JSON.stringify({ office: { name: "studio", dir: clone }, consented: "fixture", files: [] }));
  const install = Bun.spawnSync([exe, "--office", clone, "install"], { cwd: clone, env: elsewhere });
  expect(install.exitCode, install.stderr.toString()).toBe(0);
  const synced = Bun.spawnSync([exe, "--office", clone, "sync"], { cwd: clone, env: elsewhere });

  expect(synced.exitCode, synced.stdout.toString() + synced.stderr.toString()).toBe(0);
  expect(tree(join(clone, ".office/seeds"))).toEqual(committed);
  expect(receipts(clone)).toEqual(receipts(dir));

  for (const [name, bytes] of Object.entries(committed)) {
    if (/^[0-9a-f]{64}$/.test(name)) {
      expect(sha256(Buffer.from(bytes, "latin1"))).toBe(name);
    }
  }
  expect(read(join(clone, "notes/edited.md"))).toBe("the owner's edit\n");
  expect(existsSync(join(clone, "notes/deleted.md"))).toBe(false);

  // Check, with two pending paths and a missing stored seed, warns and writes nothing.
  write(join(pkg, "starter/edited.md"), "changed by the package\n");
  write(join(pkg, "starter/kept.md"), "changed by the package\n");
  write(join(dir, "notes/kept.md"), "the owner's too\n");
  write(join(pkg, "starter/extra.md"), "new\n");
  expect(o.cli(1, "check")).toContain("run office sync");
  o.sync();
  const deleted = receipts(dir)["notes/deleted.md"];

  if (deleted === undefined || !("sha256" in deleted)) {
    throw new Error("notes/deleted.md has no stored seed");
  }
  const missing = deleted.sha256;

  rmSync(join(store, missing));
  const before = { store: tree(store), notes: tree(join(dir, "notes")), lock: read(join(dir, "office.lock")) };
  const checked = cli(0, "check");

  expect(checked).toMatch(/^WARN package seeds: 2 seeds pending; office seeds diff$/m);
  expect(checked).toMatch(new RegExp(`^WARN package seeds: notes/deleted\\.md: its seed \\.office/seeds/${missing} is missing; restore it from Git`, "m"));
  expect({ store: tree(store), notes: tree(join(dir, "notes")), lock: read(join(dir, "office.lock")) }).toEqual(before);
}, 60_000);

test("an office.lock that still has a seeds: section stops sync before anything is written or repaired, and office pin, naming the key", async () => {
  using o = await packageProject();
  const { dir, cli } = o;
  o.select([], {}, 'import { Knowledge } from "@office/core/knowledge";', "yield* Knowledge();");
  o.sync();
  const lock = join(dir, "office.lock");
  const installed = join(dir, ".office/packages/office");
  const before = lstatSync(installed).ino;

  expect(read(lock)).not.toContain("packages:");
  rmSync(join(dir, ".office/seeds"), { recursive: true });
  rmSync(join(dir, "knowledge"), { recursive: true });
  write(lock, `${read(lock)}\nseeds:\n  knowledge/AGENTS.md: { package: knowledge, sha256: ${"0".repeat(64)} }\n`);
  const text = read(lock);
  const missing = join(dir, ".office/packages/references");

  rmSync(missing, { recursive: true });

  for (const args of [["sync"], ["sync", "--packages"], ["pin"]]) {
    expect(cli(1, ...args)).toContain("office.lock has a top-level key office doesn't know: seeds");
    expect(read(lock)).toBe(text);
    expect(lstatSync(installed).ino).toBe(before);
    expect(existsSync(join(dir, ".office/seeds/receipts.json"))).toBe(false);
    expect(existsSync(join(dir, "knowledge"))).toBe(false);

    expect(lstatSync(missing, { throwIfNoEntry: false })).toBeUndefined();
  }
}, 60_000);
