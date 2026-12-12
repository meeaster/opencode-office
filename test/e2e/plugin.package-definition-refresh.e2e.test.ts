import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { Resolved } from "../../packages/references/resolved.ts";
import { git } from "../support/git.ts";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import { promptEntries } from "../support/plugin.prompt.ts";
import { definitionText, writePackage } from "../support/test-package.ts";

/** resolved.json as the references package writes it; the decode rejects a field it doesn't write. */
const ResolvedFile = Schema.fromJsonString(Schema.Struct({ references: Schema.Array(Resolved) }));

const { root, marker, write, read, commit, bin, fixture, pausedRefresh, published } = definitionFixture();
const handle = 'const references = Registry.define({id:"references",schema:Schema.Struct({})});';

const headOf = (repo: string) => git(["rev-parse", "HEAD"], repo);
const listedNames = (text: string) => text.trimEnd().split("\n").map(line => line.split("\t")[0]);

test("the references package records the references it resolved, in the gathering's order, and clones and updates from that record", async () => {
  const { dir, home, cli } = fixture("references");
  const yaml = join(dir, "office.yaml");
  const applied = join(dir, ".office/data/references/resolved.json");
  const local = join(dir, "packages/manual/office.ts");
  const checkout = join(dir, "references/manual");
  const floci = "https://github.com/floci-io/floci.git";
  const upstream = join(dir, "origin");
  const wanted = "../../origin"; // Git resolves file remotes from the checkout.
  git(["init", "-qb", "main", upstream]);
  write(join(upstream, "document"), "first");
  const first = commit(upstream);
  // Keep the built-in's real Git URL in its checkout. Git transports it over a local mirror.
  write(join(home, ".gitconfig"), `[url "${upstream}"]\n\tinsteadOf = ${floci}\n`);

  const configure = (packages: Array<string>, owner = "z-owner") => write(yaml, `name: refs
packages: [${[`{name: references, settings: {entries: [{name: ${owner}, url: ${wanted}}, {name: a-owner, url: ${wanted}}]}}`, ...packages].join(", ")}]
`);

  const aws = "{name: aws-emulator}";
  const manual = "{name: manual}";
  const definition = (body: string) => writePackage(local, definitionText(`{setup: ctx => Effect.gen(function* () {${body}})}`, `${handle}\n${marker}`));
  const add = (name: string, url = wanted) => `yield* references.add(ctx, {name:"${name}",url:"${url}"});`;
  const broken = () => definition(`${add("partial")} yield* Effect.promise(() => Promise.resolve()); return yield* new PackageError({message: "collector interrupted"});`);
  const list = () => published(dir);
  const session = async (folder: string) => (await promptEntries(bin, dir, folder, ["references"])).references ?? "";

  rmSync(applied);
  configure([manual, aws]);
  broken();
  // A selected package not synced yet stops the command before any package loads, the broken one included.
  const unsynced = cli(1, "references", "list");
  expect(unsynced).toContain("package aws-emulator: not synced yet; run office sync");
  expect(unsynced).not.toContain("collector interrupted");
  // A setup that throws publishes nothing and records nothing.
  expect(cli(1, "sync", "--packages")).toContain("FAILED package manual: collector interrupted");
  expect(existsSync(applied)).toBe(false);
  expect(existsSync(join(dir, "references/floci"))).toBe(false);

  definition(add("manual"));
  // A sync that can't record its references (a folder where the file goes) exits 1 and clones none.
  mkdirSync(join(applied, "occupied"), { recursive: true });
  expect(cli(1, "sync")).toContain("FAILED package references: its sync failed: ");
  expect(existsSync(checkout)).toBe(false);
  expect(existsSync(join(dir, "references/floci"))).toBe(false);
  rmSync(applied, { recursive: true });
  cli(0, "sync");
  expect(lstatSync(applied).isFile()).toBe(true);
  // The settings' own first, then the packages' in the order they were set up: manual before floci, not alphabetically.
  expect(listedNames(list())).toEqual(["z-owner", "a-owner", "manual", "floci"]);
  expect(cli(0, "references", "list")).toBe(list());
  expect(Schema.decodeUnknownSync(ResolvedFile)(read(applied), { onExcessProperty: "error" }).references.find(row => row.name === "floci")).toEqual({ name: "floci", url: floci, ref: "main", description: expect.any(String), owner: "aws-emulator" });
  expect(read(applied)).not.toContain(dir);
  expect(headOf(checkout)).toBe(first);
  expect(headOf(join(dir, "references/floci"))).toBe(first);
  configure([aws, manual]);
  cli(0, "sync", "--packages");
  expect(listedNames(list())).toEqual(["z-owner", "a-owner", "floci", "manual"]);
  expect(cli(0, "references", "list")).toBe(list());
  const recorded = read(applied);

  configure([aws, manual], "floci");
  write(join(checkout, "document"), "keep through rejection");
  expect(cli(1, "sync")).toContain("reference floci claimed by both office.yaml and package aws-emulator");
  // The record and the reference checkouts stay; check names the clash too.
  expect(read(applied)).toBe(recorded);
  expect(read(join(checkout, "document"))).toBe("keep through rejection");
  expect(cli(1, "check")).toContain("reference floci claimed by both office.yaml and package aws-emulator");
  configure(["{name: aws-emulator, settings: {source_reference: false}}", manual], "floci");
  cli(0, "sync", "--packages");
  expect(list()).toContain("floci\t../../origin\toffice.yaml");
  configure([aws, manual]);
  cli(0, "sync", "--packages");
  const restored = read(applied);

  write(join(upstream, "document"), "second");
  const second = commit(upstream);
  broken();
  // A rejected sync clones and updates no reference; the daily job's command applies what the last sync recorded.
  expect(cli(1, "sync")).toContain("collector interrupted");
  expect(headOf(checkout)).toBe(first);
  expect(read(applied)).toBe(restored);
  definition(add("manual"));
  expect(cli(0, "references", "update")).toContain("references/manual/: updated");
  expect(headOf(checkout)).toBe(second);
  const nested = join(dir, "repos/work/nested");
  mkdirSync(nested, { recursive: true });

  // Every folder of the office gets the same list, from the references package's plugin; the office package's guidance has none.
  for (const folder of [dir, nested]) {
    const text = await session(folder);
    expect(text).toStartWith("# References (desired read-only checkouts; `office sync` updates them, `office check` verifies origins)\n");
    expect(text).toContain("- `references/z-owner/`\n");
    expect(text).toContain("references/floci/`: ");
    expect(text).toContain("(package aws-emulator)");
    expect(text).toContain("- `references/manual/` (package manual)");
    expect((await promptEntries(bin, dir, folder)).office ?? "").not.toContain("references/manual/");
  }

  expect(await session(nested)).toBe(await session(dir));
  git(["remote", "set-url", "origin", "../../foreign"], checkout);
  expect(cli(1, "references", "update")).toContain(`references/manual/ has origin ../../foreign, not the declared ${wanted}`);
  git(["remote", "set-url", "origin", wanted], checkout);

  // A new desired origin is not permission to replace, fetch or clean the old checkout.
  const changed = "../../other-origin";
  definition(add("manual", changed));
  cli(0, "sync", "--packages");
  write(join(checkout, "document"), "preserved");

  for (const args of [["references", "update"], ["check"]]) {
    expect(cli(1, ...args)).toContain(`references/manual/ has origin ${wanted}, not the declared ${changed}`);
    expect(headOf(checkout)).toBe(second);
    expect(read(join(checkout, "document"))).toBe("preserved");
  }

  // A missing checkout is named by check too.
  rmSync(join(dir, "references/a-owner"), { recursive: true });
  expect(cli(1, "check")).toContain("reference a-owner: references/a-owner/ is missing; office sync clones it");

  definition("");
  configure([manual]);
  cli(0, "sync", "--packages");
  expect(list()).not.toContain("manual");
  expect(list()).not.toContain("floci");
  expect(await session(nested)).not.toContain("references/manual/");
  expect(read(join(checkout, "document"))).toBe("preserved");
  expect(headOf(join(dir, "references/floci"))).toBe(second);

  // A record that isn't valid is named, never read as empty, and touches no checkout.
  write(applied, "{");
  const refused = cli(1, "references", "update");
  expect(refused).toContain(".office/data/references/resolved.json");
  expect(cli(1, "check")).toMatch(/^FAIL package references: \.office\/data\/references\/resolved\.json: .*; office sync writes it again$/m);
  const guidance = await session(nested);
  expect(guidance).toContain(".office/data/references/resolved.json");
  expect(guidance).not.toContain("references/z-owner/");
  expect(read(join(checkout, "document"))).toBe("preserved");
  cli(0, "sync", "--packages");
  expect(listedNames(list())).toEqual(["z-owner", "a-owner"]);
}, 60_000);

test("a broken new pin of a Git package publishes nothing; the recorded references stay the last sync's", () => {
  const { dir, cli, select } = fixture("source-change");
  const repo = join(root, "source-change-repo");
  const module = join(repo, "pkg/office.ts");
  const setup = `yield* references.add(ctx, {name:"remote-docs",url:"../../local"});`;

  const publish = (body: string) => {
    writePackage(module, definitionText(`{setup: ctx => Effect.gen(function* () {${body}})}`, handle), { name: "docs" });
    select(`  - {name: docs, repo: ${repo}, path: pkg, ref: ${commit(repo)}}\n`);
  };

  git(["init", "-q", repo]);
  publish(setup);
  cli(0, "sync", "--packages");
  expect(cli(0, "references", "list")).toContain("remote-docs");
  const installed = join(dir, ".office/packages/office");
  const before = lstatSync(installed).ino;
  publish(`${setup} return yield* new PackageError({message: "bad new pin"});`);
  expect(cli(1, "sync", "--packages")).toContain("bad new pin");
  expect(lstatSync(installed).ino).toBe(before);
  expect(published(dir)).toContain("remote-docs\t../../local\tpackage docs");
  // The installed copy is still the old pin's: the command doesn't load it under the new pin.
  expect(cli(1, "references", "list")).toContain("package docs: ");
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
  publish('yield* references.add(ctx, {name:"../outside",url:"../../local"});');
  expect(cli(1, "sync", "--packages")).toContain("references ../outside: name: must be lowercase letters, digits and dashes");
  expect(published(dir)).not.toContain("../outside");
}, 60_000);

test("an interrupted clone leaves no checkout, and the next update clones it", async () => {
  const f = fixture("interrupted-clone");
  const repo = join(root, "interrupted-upstream");
  git(["init", "-qb", "main", repo]);
  write(join(repo, "document"), "upstream");
  commit(repo);
  f.select(`  - {name: references, settings: {entries: [{name: interrupted, url: ${repo}}]}}\n`);
  f.cli(0, "sync", "--packages");
  const interrupted = await pausedRefresh(f);
  interrupted.interrupt();
  await interrupted.resume(130);
  expect(existsSync(join(f.dir, "references/interrupted"))).toBe(false);
  expect(readdirSync(join(f.dir, "references"))).toEqual([]);
  f.cli(0, "references", "update");
  expect(read(join(f.dir, "references/interrupted/document"))).toBe("upstream");
}, 60_000);

test.skipIf(process.getuid?.() === 0)("a failed materialization matches only the wanted embedded bytes", () => {
  const f = fixture("embedded-identity");
  f.select("  - name: aws-emulator\n");
  f.cli(0, "sync", "--packages");
  const folder = join(f.dir, ".office/packages");

  // A read-only *prior* package directory no longer prevents writing a generation.
  // Fail the actual copy into each candidate instead, for the same and a newer CLI.
  const block = (name: string) => {
    const file = join(folder, name, "unreadable");
    write(file, "uncopyable");
    chmodSync(file, 0);
  };

  block("aws-emulator");

  try {
    const failed = f.cli(1, "sync", "--packages");
    expect(failed).toContain("EACCES");
    // The set publishes without it; what it claims is unknown, so no package's tools are reconciled,
    // and no package's sync runs: the references package's record stays the last sync's.
    expect(failed).toContain("not reconciling any package's tools or machine files: what package aws-emulator claims is unknown");
    expect(published(f.dir)).toContain("floci");
    expect(f.cli(1, "references", "list")).toContain("package aws-emulator: rejected by the last sync; run office sync");
    expect(existsSync(join(f.dir, "references/floci"))).toBe(false);
    mkdirSync(join(folder, "aws-emulator"), { recursive: true });
    block("aws-emulator");
    block("references");
    expect(f.newer(1, "sync", "--packages")).toContain("EACCES");
    // The variant's references package also changed and could not be installed: no package
    // loads, and the command names why. The independent data reader still sees the correct generation.
    expect(f.newer(0, "--help")).toContain("package references: rejected by the last sync; run office sync");
    expect(f.newer(1, "references", "list")).toContain("package references: rejected by the last sync; run office sync");
  } finally {
    for (const name of ["aws-emulator", "references"]) {
      rmSync(join(folder, name, "unreadable"), { force: true });
    }
  }

  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "references", "list")).toContain("main\tpackage aws-emulator\n");
}, 60_000);
