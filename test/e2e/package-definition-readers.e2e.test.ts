import { expect, test } from "bun:test";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import { definitionText, writePackage } from "../support/test-package.ts";

const { root, marker, write, read, commit, fixture } = definitionFixture({ initialize: false });

for (const kind of ["local", "tracked"]) {
  test(`a newly shipped built-in cannot claim the ${kind} source during sync, update or refresh`, () => {
    const { dir, probe, select, cli, newer } = fixture(`collision-${kind}`);
    const repo = join(root, `collision-source-${kind}`);
    const pkg = kind === "local" ? join(dir, "packages/arrival") : join(repo, "arrival");
    const installed = kind === "local" ? pkg : join(dir, ".office/packages/arrival");
    const link = join(dir, ".opencode/plugins/arrival");
    // Its sync appends a line each time it runs.
    writePackage(join(pkg, "office.ts"), definitionText(`{setup: c => opencode.plugins.add(c, {directory: "plugin"}), sync: ({office}) => Effect.sync(() => { appendFileSync(join(office.dir, "arrival.md"), "ran\\n"); })}`, `${marker} import {join} from "node:path"; import {opencode} from "@office/opencode";`), { dependencies: ["opencode"] });
    write(join(pkg, "plugin/index.ts"), "// original plugin");
    let identity = "packages/arrival";

    if (kind === "local") {
      select("  - name: arrival\n");
    } else {
      git(["init", "-q", "-b", "main", repo]);
      const first = commit(repo);
      identity = `${repo}@${first}:arrival`;
      select(`  - {name: arrival, repo: ${repo}, path: arrival, ref: ${first}, track: main}\n`);
      write(join(pkg, "plugin/index.ts"), "// new plugin");
      commit(repo);
    }

    cli(0, "sync", "--packages");
    const paths = [join(dir, "office.yaml"), join(dir, "office.lock"), join(installed, "office.ts"), join(link, kind === "local" ? "index.ts" : "index.js"), join(dir, "arrival.md")];

    if (kind === "tracked") {
      paths.push(join(installed, ".source.json"));
    }
    const old = paths.map(read);
    rmSync(probe);

    for (const args of [["sync"], ["sync", "--packages"], ["packages", "update"], ["refresh"]]) {
      const output = newer(1, ...args);
      expect(output).toContain("built-in package arrival");
      expect(output).toContain(identity);
      expect(existsSync(probe)).toBe(false);
      expect(paths.map(read)).toEqual(old);

      if (kind === "local") {
        expect(existsSync(join(dir, ".office/packages/arrival"))).toBe(false);
      }
    }
  }, 60_000);
}

test("reads return the provider's defaulted, frozen values; sync admits no batch whose registration failed", () => {
  const { dir, cli, select } = fixture("collections");
  const path = (name: string) => join(dir, "packages", name, "office.ts");
  const contract = join(dir, "packages/catalog/items.ts");
  const installed = () => lstatSync(join(dir, ".office/packages/office")).ino;
  const author = definitionText('{setup: c => catalog.items.add(c, {name:"first",count:1})}', 'import {catalog} from "@office/catalog";');
  const shares = { exports: { ".": "./items.ts" } };
  const uses = { dependencies: ["catalog"] };
  const provider = definitionText('{setup: c => Effect.gen(function* () {yield* c.registry(catalog.items);})}', 'import {catalog} from "./items.ts";');
  select("  - {name: alpha}\n  - {name: beta}\n  - {name: catalog}\n");
  writePackage(path("alpha"), author, uses);
  writePackage(path("catalog"), provider, shares);
  write(contract, 'import {Effect, Schema} from "effect"; import {Registry} from "@office/sdk"; export const catalog={items: Registry.define({id:"catalog.items",schema:Schema.Struct({name:Schema.String,count:Schema.Number,step:Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2)))})})};');
  writePackage(path("beta"), definitionText(`{commands:{items:{summary:"items",run: i => Effect.sync(() => {
    const handle=Registry.define({id:"catalog.items",schema:Schema.Struct({}).check(Schema.makeFilter(() => "reader check ran"))});
    const [first]=i.entries(handle);
    if (first) {
      try { first.value.count=99; } catch (error) { if (!(error instanceof TypeError)) throw error; }
      console.log(Object.isFrozen(first.value), first.value === i.entries(handle)[0].value, first.value.count, first.value.step);
    }
  })}}}`));
  cli(0, "sync", "--packages");
  expect(cli(0, "items")).toContain("true true 1 2");
  const synced = installed();

  writePackage(path("alpha"), 'throw Error("failed author")');
  expect(cli(1, "sync", "--packages")).toContain("FAILED package alpha: packages/alpha/office.ts: failed author");
  expect(installed()).toBe(synced);
  expect(cli(1, "items")).toContain("package alpha: packages/alpha/office.ts: failed author");
  // A provider whose schema now refuses an author's entry stops sync, naming the author.
  writePackage(path("alpha"), author, uses);
  write(contract, 'import {Schema} from "effect"; import {Registry} from "@office/sdk"; export const catalog={items: Registry.define({id:"catalog.items",schema:Schema.Struct({name:Schema.String,count:Schema.String})})};');
  expect(cli(1, "sync", "--packages")).toContain("FAILED package alpha: catalog.items: count: Expected string");
  expect(installed()).toBe(synced);
  writePackage(path("alpha"), author.replace("count:1", 'count:"valid"'), uses);
  writePackage(path("catalog"), provider.replace("yield* c.registry(catalog.items);", 'yield* c.registry(catalog.items);yield* catalog.items.add(c, {name:"bad",count:1});'), shares);
  expect(cli(1, "sync", "--packages")).toContain("FAILED package catalog: catalog.items: count: Expected string");
  expect(installed()).toBe(synced);
  expect(cli(1, "items")).toContain("package catalog: catalog.items: count: Expected string");
});

const catalogWriter = (body: string) => definitionText(`{setup: c => Effect.gen(function* () {${body}})}`, `import {catalog} from "@office/catalog";`);

test("a reader uses the provider as it is now; a writer that fails stops sync and leaves the applied references", () => {
  const { dir, cli, select } = fixture("reader-contract");
  const packages = join(dir, "packages");
  const contract = join(packages, "catalog/items.ts");
  const writer = join(packages, "alpha/office.ts");
  const add = 'yield* catalog.items.add(c, {name:"x",value:12});';
  const uses = { dependencies: ["catalog"] };
  select("  - name: alpha\n  - name: catalog\n  - name: beta\n");
  write(contract, 'import {Schema} from "effect"; import {Registry} from "@office/sdk"; export const catalog={items: Registry.define({id:"catalog.items",schema:Schema.Struct({name:Schema.String,value:Schema.Number})}), display: e=>e.value.toFixed(0)};');
  writePackage(join(packages, "catalog/office.ts"), definitionText('{setup: c => c.registry(catalog.items)}', 'import {catalog} from "./items.ts";'), { exports: { ".": "./items.ts" } });
  writePackage(join(packages, "beta/office.ts"), definitionText(`{commands:{display:{summary:"display",run: i => Effect.sync(() => console.log(i.entries(catalog.items).map(row=>catalog.display(row.value)).join(",") || "empty"))}}}`, `import {catalog} from "@office/catalog";`), uses);
  writePackage(writer, catalogWriter(add), uses);
  cli(0, "sync", "--packages");
  expect(cli(0, "display")).toContain("12");
  const snapshot = join(dir, ".office/data/references/resolved.json");
  const previous = read(snapshot);

  // An unsynced provider edit changes this run's defaults: no old row meets the new reader.
  write(contract, 'import {Effect, Schema} from "effect"; import {Registry} from "@office/sdk"; export const catalog={items: Registry.define({id:"catalog.items",schema:Schema.Struct({name:Schema.String,value:Schema.Number,prefix:Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("v")))})}), display: e=>e.prefix.toUpperCase()+e.value};');
  expect(cli(0, "display")).toContain("V12");
  // A registry without a key accepts equal entries.
  writePackage(writer, catalogWriter(add + add), uses);
  expect(cli(0, "display")).toContain("V12,V12");
  writePackage(writer, 'throw Error("writer unavailable")');
  expect(cli(1, "sync", "--packages")).toContain("writer unavailable");
  expect(read(snapshot)).toBe(previous);
  expect(cli(1, "display")).toContain("writer unavailable");
  writePackage(writer, catalogWriter(add), uses);
  cli(0, "sync", "--packages");
  expect(cli(0, "display")).toContain("V12");
});

for (const order of [["alpha", "catalog"], ["catalog", "alpha"]]) {
  test(`tracked ${order.join(" then ")} publishes the final registry schema on the first update`, () => {
    const { dir, cli, select } = fixture(`pair-${order[0]}`);
    const repo = join(root, `source-${order[0]}`);
    git(["init", "-qb", "main", repo]);

    const contract = (unit: string) => {
      write(join(repo, "catalog/exports/items.ts"), `import {Effect, Schema} from "effect"; import {Registry} from "@office/sdk"; import {readFileSync} from "node:fs"; const unit=readFileSync(new URL("../unit.txt",import.meta.url),"utf8"); export const catalog={unit, items: Registry.define({id:"catalog.items",schema:Schema.Struct({name:Schema.String,unit:Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(unit)))})})};`);
      write(join(repo, "catalog/unit.txt"), unit);
    };

    const consumer = join(repo, "alpha/office.ts");
    write(join(repo, "alpha/compose.yaml"), "services: {alpha: {image: example/alpha}}\n");
    write(join(repo, "alpha/exports/expected.ts"), `export const expected="metres"`);
    writePackage(consumer, definitionText(`{settings:Schema.Struct({enabled:Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)))}),setup: c => Effect.gen(function* () {if(c.settings.enabled){
      yield* catalog.items.add(c, {name:"sample"});}})}`, `import {catalog} from "@office/catalog";import {expected} from "./exports/expected.ts";
      if(catalog.unit!==expected)throw Error("incompatible revisions");`), { exports: { "./expected": "./exports/expected.ts" }, dependencies: ["catalog"] });
    writePackage(join(repo, "catalog/office.ts"), definitionText(`{setup: c => c.registry(catalog.items),
      commands:{measure:{summary:"measure",run: i => Effect.sync(() => console.log(i.entries(catalog.items)[0].value.unit))}}}`, `import {catalog} from "./exports/items.ts";import {expected} from "@office/alpha/expected";
      if(expected!==catalog.unit)throw Error("incompatible revisions");`), { exports: { ".": "./exports/items.ts" }, dependencies: ["alpha"] });
    contract("metres");
    const first = commit(repo);
    select(order.map(name => `  - {name: ${name}, repo: ${repo}, ref: ${first}, path: ${name}, track: main${name === "alpha" ? ", settings: {enabled: true}" : ""}}\n`).join(""));
    cli(0, "sync", "--packages");
    expect(cli(0, "measure")).toContain("metres");
    contract("seconds");
    write(join(repo, "alpha/exports/expected.ts"), `export const expected="seconds"`);
    commit(repo);
    cli(0, "packages", "update");
    expect(cli(0, "measure")).toContain("seconds");
    const snapshot = join(dir, ".office/data/references/resolved.json");
    const published = read(snapshot);
    cli(0, "sync", "--packages");
    expect(read(snapshot)).toBe(published);
  }, 60_000);
}
