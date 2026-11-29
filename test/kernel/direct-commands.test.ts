import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Registry } from "../../sdk/index.ts";
import type { RegistryEntry } from "../../sdk/legacy.ts";
import { references } from "../../packages/references/repositories.ts";
import { opencode } from "../../packages/opencode/handles.ts";
import { contributedAssets } from "../../src/features/opencode/assets.ts";
import { commandHelp, dispatchCommand } from "../../src/direct-commands.ts";
import { gatherPackages, parseEntries, readEntries, type SetUp } from "../../src/gather.ts";
import { loadOffice } from "../../src/office.ts";
import { definitionGate } from "../../src/loader/definitions/inventory.ts";
import type { Registered } from "../../src/loader/definitions/registration.ts";
import type { ResolvedPackage } from "../../src/loader/sources/selection.ts";
import { fixtureFileHashes, recordRequiredBuiltins } from "../support/test-builtin-record.ts";
import { registryProviders } from "../support/registries.fixture.ts";
import { definitionText, settingsSchema, writePackage } from "../support/test-package.ts";
import { run, failureOf } from "../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-commands-"));
  writeFileSync(join(dir, "office.yaml"), "name: paper\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
});

afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A local package in its own folder (Bun caches a required office.ts by path). */
function local(name: string, definition: string, settings: ResolvedPackage["entry"]["settings"] = {}): ResolvedPackage {
  writePackage(join(dir, "packages", name, "office.ts"), definition);

  return { entry: { name, settings, source: undefined }, kind: "local", dir: join(dir, "packages", name) };
}

/** A synced office (its required built-ins as fixtures) selecting `entries`, each a package with its definition body and settings. */
function office(packages: Record<string, { body: string; prelude?: string; settings?: string }>) {
  write(join(dir, "office.yaml"), `name: paper\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n${Object.entries(packages).map(([name, { settings }]) => `  - name: ${name}\n${settings ? `    settings: ${settings}\n` : ""}`).join("")}`);
  recordRequiredBuiltins(dir);

  for (const [name, { body, prelude }] of Object.entries(packages)) writePackage(join(dir, "packages", name, "office.ts"), definitionText(body, prelude));
}

/** What the package commands printed. */
async function printed(words: string[]) {
  const lines: string[] = [];
  const log = console.log;

  console.log = (...parts: string[]) => lines.push(parts.join(" "));

  try {
    expect(await run(dispatchCommand({ dir }, words))).toEqual({ found: true });
  } finally {
    console.log = log;
  }

  return lines;
}

/** A prelude whose `mark()` leaves a marker file for package `name`, under $OFFICE_TEST_MARKER. */
const marker = (name: string) => `import {appendFileSync} from "node:fs"; const mark = () => appendFileSync(process.env.OFFICE_TEST_MARKER + ${JSON.stringify(`-${name}`)}, "set up\\n");`;

test("a definition's commands run by name or alias with its settings as office.yaml has them, and help lists them, with or without a setup", async () => {
  const label = settingsSchema({ label: "plain" });

  office({
    notes: { body: `{settings:${label},commands:{"notes list":{summary:"List notes",aliases:["notes ls"],run({settings}){console.log("label:" + settings.label)}}}}` },
  });

  expect(await run(commandHelp({ dir }))).toContain("  notes list | notes ls    List notes");
  expect(await printed(["notes", "ls"])).toEqual(["label:plain"]);
  write(join(dir, "office.yaml"), readFileSync(join(dir, "office.yaml"), "utf8").replace("  - name: notes\n", "  - name: notes\n    settings: {label: edited}\n"));
  expect(await printed(["notes", "list"])).toEqual(["label:edited"]);
});

test("the longest declared name or alias starting the words runs, with the rest as its arguments as given, and its office's folder", async () => {
  const echo = (name: string) => `run({args, office}){console.log(${JSON.stringify(name)}, JSON.stringify(args), office.dir)}`;

  office({
    notes: { body: `{commands:{"notes":{summary:"Notes",${echo("notes")}},"notes show":{summary:"Show a note",usage:"<path>",aliases:["notes cat"],${echo("show")}}}}` },
  });

  expect(await printed(["notes", "show", "a/b.md", "--raw"])).toEqual([`show ["a/b.md","--raw"] ${dir}`]);
  expect(await printed(["notes", "cat", "my notes/a b.md"])).toEqual([`show ["my notes/a b.md"] ${dir}`]);
  expect(await printed(["notes", "show"])).toEqual([`show [] ${dir}`]);
  expect(await printed(["notes", "showing"])).toEqual([`notes ["showing"] ${dir}`]);
  expect(await run(dispatchCommand({ dir }, ["note", "show"]))).toEqual({ found: false, failures: [] });
  expect(await run(commandHelp({ dir }))).toEqual(["  notes    Notes", "  notes show <path> | notes cat <path>    Show a note"]);
});

test("two packages may declare a name and a longer one starting with it; two declaring one folder committed fails the gathering naming both", async () => {
  office({
    short: { body: '{commands:{"notes":{summary:"Notes",run({args}){console.log("short", args.join(","))}}},committed:[".office/notes/"]}' },
    long: { body: '{commands:{"notes show":{summary:"Show",run({args}){console.log("long", args.join(","))}}},committed:[".office/notes/",".office/alpha/"]}' },
  });

  const gathered = await run(gatherPackages(loadOffice(dir)));

  expect(gathered.names).toEqual([]);
  expect(gathered.committed).toEqual([".office/alpha/", ".office/notes/"]);
  expect(gathered.problems).toEqual([{ packages: ["short", "long"], named: true, message: ".office/notes/ is declared committed by both package short and package long" }]);
  expect(gathered.complete).toBe(false);
});

test("a committed folder that isn't one plain folder under .office/, or is one office keeps, fails its package's load naming it", async () => {
  const paths = ["notes/", ".office/withdrawals/", ".office/Packages/", ".office/a/b/", ".office/*/", ".office/notes"];

  office(Object.fromEntries(paths.map((path, index) => [`p${index}`, { body: `{committed:[${JSON.stringify(path)}]}` }])));
  const { problems } = await run(gatherPackages(loadOffice(dir)));

  expect(problems.map(({ packages, message }) => [packages, message])).toEqual(paths.map((path, index) => [[`p${index}`], expect.stringContaining(JSON.stringify(path))]));
});

test("a package that can't load fails with its reason, and the others' commands are still listed", async () => {
  office({
    module: { body: "{}", prelude: 'throw Error("module failed");' },
    setup: { body: '{setup(){throw Error("setup failed")}}' },
    removed: { body: '{setup(c){c.booleanSetting("on",{default:true,description:"On"})}}' },
    ink: { body: '{commands:{"ink show":{summary:"Show",run(){}}}}' },
  });

  const help = await run(commandHelp({ dir }));

  expect(help).toContain("  ink show    Show");
  expect(help).toContainEqual(expect.stringMatching(/^ {2}package module: .*packages\/module\/office\.ts: module failed$/));
  expect(help).toContain("  package setup: setup failed");
  // A removed setup call is a call to something that isn't there, named with the package.
  expect(help).toContainEqual(expect.stringMatching(/^ {2}package removed: .*booleanSetting/));
  expect(await failureOf(dispatchCommand({ dir }, ["ink", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package setup: setup failed") });
});

test("with any package's settings invalid no setup runs: a command fails naming them, and help lists every declared command and the problem", async () => {
  const markers = join(dir, "marker");

  process.env.OFFICE_TEST_MARKER = markers;

  try {
    office({
      first: { body: '{setup(){mark()},commands:{"first show":{summary:"Show first",run(){}}}}', prelude: marker("first") },
      second: { body: `{settings:${settingsSchema({ port: 4566 })},setup(){mark()},commands:{"second show":{summary:"Show second",run(){}}}}`, prelude: marker("second"), settings: '{port: "4600"}' },
    });

    const help = await run(commandHelp({ dir }));

    expect(help).toEqual(["  first show    Show first", "  second show    Show second", "  package second: packages.second.settings.port: must be integer"]);
    expect(await failureOf(dispatchCommand({ dir }, ["first", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("first show: package second: packages.second.settings.port: must be integer") });
    expect(existsSync(`${markers}-first`)).toBe(false);
    expect(existsSync(`${markers}-second`)).toBe(false);
    // Valid again, every setup runs.
    write(join(dir, "office.yaml"), readFileSync(join(dir, "office.yaml"), "utf8").replace('{port: "4600"}', "{port: 4600}"));
    await run(dispatchCommand({ dir }, ["first", "show"]));
    expect([existsSync(`${markers}-first`), existsSync(`${markers}-second`)]).toEqual([true, true]);
  } finally {
    delete process.env.OFFICE_TEST_MARKER;
  }
});

test("a settings schema whose root isn't an object, or that doesn't compile, stops every setup; the commands are still listed", async () => {
  const markers = join(dir, "marker");

  process.env.OFFICE_TEST_MARKER = markers;

  try {
    office({
      first: { body: '{setup(){mark()},commands:{"first show":{summary:"Show first",run(){}}}}', prelude: marker("first") },
      listed: { body: '{settings:{type:"array"},commands:{"listed show":{summary:"Show listed",run(){}}}}' },
      broken: { body: '{settings:{type:"object",properties:{port:{type:"nope"}}},commands:{"broken show":{summary:"Show broken",run(){}}}}' },
    });

    const help = await run(commandHelp({ dir }));

    expect(help.slice(0, 4)).toEqual(["  first show    Show first", "  listed show    Show listed", "  broken show    Show broken", '  package listed: packages/listed/office.ts: settings: its root must have type: "object"']);
    expect(help[4]).toStartWith("  package broken: packages/broken/office.ts: settings: schema is invalid");
    expect(await failureOf(dispatchCommand({ dir }, ["first", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package listed: packages/listed/office.ts: settings: its root must have type") });
    expect(existsSync(`${markers}-first`)).toBe(false);
  } finally {
    delete process.env.OFFICE_TEST_MARKER;
  }
});

test("settings that aren't a JSON mapping (null included) stop every setup; each package's commands are still listed", async () => {
  const markers = join(dir, "marker");
  const malformed = { nulled: "null", off: "false", number: "3", text: '"object"', list: '[{type:"object"}]', unjson: '{type:"object",default:()=>({})}' };

  process.env.OFFICE_TEST_MARKER = markers;

  try {
    office({
      first: { body: '{setup(){mark()},commands:{"first show":{summary:"Show first",run(){}}}}', prelude: marker("first") },
      ...Object.fromEntries(Object.entries(malformed).map(([name, settings]) => [name, { body: `{settings:${settings},setup(){mark()},commands:{"${name} show":{summary:"Show ${name}",run(){}}}}`, prelude: marker(name) }])),
    });

    const help = await run(commandHelp({ dir }));
    const names = Object.keys(malformed);

    expect(help).toEqual([
      "  first show    Show first",
      ...names.map(name => `  ${name} show    Show ${name}`),
      ...names.map(name => `  package ${name}: packages/${name}/office.ts: settings: must be a JSON Schema object`),
    ]);
    expect(await failureOf(dispatchCommand({ dir }, ["first", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package nulled: packages/nulled/office.ts: settings: must be a JSON Schema object") });
    expect(["first", ...names].filter(name => existsSync(`${markers}-${name}`))).toEqual([]);
  } finally {
    delete process.env.OFFICE_TEST_MARKER;
  }
});

test("a package command runs even when an unregistered skills path is a file", async () => {
  office({
    skilled: { body: '{commands:{"skilled show":{summary:"Show skilled",run(){}}}}' },
  });
  // No folder is read by its name: a skills/ that isn't a folder is no problem.
  write(join(dir, "packages/skilled/skills"), "");

  const help = await run(commandHelp({ dir }));

  expect(help).toEqual(["  skilled show    Show skilled"]);
  expect(await run(dispatchCommand({ dir }, ["skilled", "show"]))).toEqual({ found: true });
});

test("a selected package named sdk loads nothing, and is named once", async () => {
  const imported = join(dir, "imported");

  office({ ink: { body: '{commands:{"ink show":{summary:"Show ink",run(){}}}}', prelude: `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(imported)}, "x");` } });
  write(join(dir, "office.yaml"), `${readFileSync(join(dir, "office.yaml"), "utf8")}  - name: sdk\n`);
  const reserved = "package sdk: the name sdk is reserved for @office/sdk; rename the package";

  expect(await run(commandHelp({ dir }))).toEqual([`  ${reserved}`]);
  expect(await failureOf(dispatchCommand({ dir }, ["ink", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining(`no package loaded: ${reserved}`) });
  expect(existsSync(imported)).toBe(false);
});

test("a selected built-in whose ownership is in conflict loads nothing: no other package can import its copy", async () => {
  const imported = join(dir, "imported");

  office({ ink: { body: '{commands:{"ink show":{summary:"Show ink",run(){}}}}', prelude: `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(imported)}, "x");` } });
  mkdirSync(join(dir, "packages/references"));
  const conflict = "package references: built-in package references conflicts with local packages/references; rename one before syncing";

  const help = await run(commandHelp({ dir }));

  expect(existsSync(imported)).toBe(false);
  expect(help).toEqual([`  ${conflict}`]);
  expect(await failureOf(dispatchCommand({ dir }, ["ink", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining(`no package loaded: ${conflict}`) });
  expect(existsSync(imported)).toBe(false);
});

test("a command reads a contributed system recipe without its bootstrap file; only a gathering for the machine reads that file", async () => {
  writePackage(join(dir, ".office/packages/mise-integration/office.ts"), definitionText('{setup(c){c.registry(recipes)}}', 'const recipes = Registry.legacy({id: "mise-integration.recipes", schema: {type: "object"}});'));
  const recipe = { name: "giver", setting: "system", description: "Giver", platforms: ["ubuntu-24.04-amd64-wsl"], bootstrap: "system/bootstrap.toml", ready: ["/opt/giver"], env: {} };
  const settings = '{type:"object",additionalProperties:false,properties:{system:{type:"boolean",default:false}}}';

  office({ giver: { body: `{settings:${settings},setup(c){recipes.add(c, ${JSON.stringify(recipe)})},commands:{"giver show":{summary:"Show",run({entries}){for (const e of entries(recipes)) console.log(e.value.name, e.value.bootstrap)}}}}`, prelude: 'const recipes = Registry.legacy({id: "mise-integration.recipes", schema: {type: "object"}});' } });

  expect(await printed(["giver", "show"])).toEqual(["giver system/bootstrap.toml"]);
  expect((await run(gatherPackages(loadOffice(dir), { machine: true }))).problems).toEqual([{ packages: ["giver"], message: "system/bootstrap.toml must be a file inside package giver" }]);
});

test("a command claimed twice is reported with the packages that failed", async () => {
  office({
    notes: { body: '{setup(){throw Error("setup failed")},commands:{"shared show":{summary:"Show",run(){}}}}' },
    pages: { body: '{commands:{"shared show":{summary:"Show",run(){}}}}' },
  });

  expect(await failureOf(dispatchCommand({ dir }, ["shared", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("shared show: package notes: setup failed; command shared show claimed by both package notes and package pages") });
});

test("every setup finishes before validation, even when the consumer adds first through a different handle with the same id", async () => {
  write(join(dir, "packages/provider/items.ts"), 'import {Registry} from "@office/sdk"; export const finished = {count: 0}; export const items = Registry.legacy({id: "provider.items", schema: {type: "object", properties: {seen: {type:"number",default:2}}}, check(entry) { if (entry.seen !== finished.count) throw Error("setup not finished"); }});');
  office({
    // The consumer is set up first and adds through its own handle object with the provider's id.
    consumer: { body: '{setup(c){finished.count++; items.add(c, {name: "entry"})}}', prelude: 'import {finished} from "../provider/items.ts"; const items = Registry.legacy({id: "provider.items", schema: {type: "object", additionalProperties: false}});' },
    provider: { body: '{setup(c){finished.count++; c.registry(items)},commands:{"provider show":{summary:"Show",run({entries}){for (const e of entries(items)) console.log(JSON.stringify([e.value, e.owner]))}}}}', prelude: 'import {finished, items} from "./items.ts";' },
  });

  expect(await printed(["provider", "show"])).toEqual([JSON.stringify([{ name: "entry", seen: 2 }, "consumer"])]);
});

test("setup asks which packages office.yaml selects, as it names them, without loading them: a required built-in and a selected package that didn't load are selected", async () => {
  office({
    asker: { body: '{setup(c){process.env.OFFICE_TEST_SELECTED = JSON.stringify(["references", "broken", "absent"].map(name => c.providers.selected(name))); c.providers.require("broken", "the test"); c.providers.selected("@office/broken")}}' },
    broken: { body: "{}", prelude: 'throw Error("broken on import");' },
  });

  const { problems } = await run(gatherPackages(loadOffice(dir)));

  expect(process.env.OFFICE_TEST_SELECTED).toBe("[true,true,false]");
  delete process.env.OFFICE_TEST_SELECTED;
  expect(problems.map(({ packages, message }) => [packages, message])).toEqual([
    [["broken"], expect.stringContaining("broken on import")],
    [["asker"], 'providers.selected: name a package as office.yaml does, such as executor, not "@office/broken"'],
  ]);
});

test("adding to a registry no selected package registered fails, naming the adder and the id; a handle is matched by its id alone", async () => {
  office({
    adder: { body: '{setup(c){c.add({id: "nobody.items"}, {name: "x"})},commands:{"adder show":{summary:"Show",run(){}}}}' },
  });

  expect(await failureOf(dispatchCommand({ dir }, ["adder", "show"]))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package adder: no provider registered nobody.items") });

  // An incomplete gathering's read throws, rather than answering with what did register.
  const gathered = await run(gatherPackages(loadOffice(dir)));

  expect(gathered.complete).toBe(false);
  expect(() => gathered.entries(Registry.legacy({ id: "nobody.items", schema: { type: "object" } }))).toThrow("cannot read nobody.items: the packages' registrations are incomplete: package adder: no provider registered nobody.items");
});

test("invalid entries fail a command with the owner, registry, usable key and invalid field", async () => {
  office({
    catalog: {
      body: '{setup(c){c.registry(items); c.registry(asyncItems)},commands:{"catalog show":{summary:"Show",run(){throw Error("must not run")}}}}',
      prelude: `const items = Registry.legacy({ id: "catalog.items", schema: {type: "object", additionalProperties: false, required: ["name", "run"], properties: {name: {type: "string"}, run: {}, score: {type: "number"}}},
        key: e => e.name, check(e) {if (typeof e.run !== "function") throw Error("run must be a function")} });
        const asyncItems = Registry.legacy({ id: "catalog.async-items", schema: {type: "object"}, async check() { throw Error("async rejection") } });`,
    },
    extra: { body: '{setup(c){c.add({id:"catalog.items"}, {name:"x", extra:true, run(){}})}}' },
    wrong: { body: '{setup(c){c.add({id:"catalog.items"}, {name:42, run(){}})}}' },
    failed: { body: '{setup(c){c.add({id:"catalog.items"}, {name:"z", run:"x"})}}' },
    array: { body: '{setup(c){c.add({id:"catalog.items"}, ["x"])}}' },
    accessor: { body: '{setup(c){c.add({id:"catalog.items"}, { name: "x", get run() { throw Error("getter must not run") } })}}' },
    nonfinite: { body: '{setup(c){c.add({id:"catalog.items"}, { name:"x", run(){}, score: NaN })}}' },
    hidden: { body: '{setup(c){c.add({id:"catalog.items"}, Object.defineProperty({ name:"x", run(){} }, "extra", { value: true }))}}' },
    asynchronous: { body: '{setup(c){c.add({id:"catalog.async-items"}, { name: "x" })}}' },
  });

  const { message: failure } = await failureOf(dispatchCommand({ dir }, ["catalog", "show"]));

  expect(failure).toContain("package extra: catalog.items x: extra is not declared");
  expect(failure).toContain("package wrong: catalog.items: name must be string");
  expect(failure).toContain("package failed: catalog.items z: run must be a function");
  expect(failure).toContain("package array: catalog.items: value must be object");
  expect(failure).toContain("package accessor: catalog.items: run must be a data property");
  expect(failure).toContain("package nonfinite: catalog.items: score must be finite");
  expect(failure).toContain("package hidden: catalog.items: extra must be an enumerable string property");
  expect(failure).toContain("package asynchronous: catalog.async-items: check must be synchronous and return nothing");
  expect(failure).not.toContain("must not run");
});

test("the selection is checked without importing: rejected, uncopied and edited copies, package.json and declared dependencies, @office/sdk among them", async () => {
  const pulled = (name: string): ResolvedPackage => ({ entry: { name, settings: {}, source: undefined }, kind: "built-in", dir: join(dir, ".office/packages", name) });
  const marker = `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "imported"))}, "x");`;
  writePackage(join(dir, ".office/packages/rejected/office.ts"), marker);
  writePackage(join(dir, ".office/packages/recorded/office.ts"), marker);
  writeFileSync(join(dir, ".office/packages/recorded/.source.json"), JSON.stringify({ office: "fixture", commit: "fixture", files: fixtureFileHashes(join(dir, ".office/packages/recorded")) }));
  const clean = [pulled("recorded"), local("consumer", marker), local("needs", marker)];
  // office.yaml selects, not what resolved: "broken" is selected even though it failed resolution.
  const office = { dir, packages: ["recorded", "consumer", "needs", "broken", "absent"].map(name => ({ name, settings: {}, source: undefined })) };
  writePackage(join(dir, "packages/needs/office.ts"), marker, { dependencies: ["references", "consumer", "broken"] });

  expect(await run(definitionGate(office, clean))).toEqual([]);
  writePackage(join(dir, "packages/needs/office.ts"), marker, { dependencies: ["references", "missing", "sdk"] });
  write(join(dir, ".office/packages/recorded/office.ts"), `${marker}// edited`);
  rmSync(join(dir, "packages/consumer/package.json"));

  // A skipped package isn't checked: the gate names a rejected one on its own.
  expect((await run(definitionGate(office, [...clean, pulled("rejected"), pulled("absent")], new Set(["rejected"])))).map(problem => [problem.packages, problem.message])).toEqual([
    [["recorded"], "package files edited: office.ts (edited); office sync restores them"],
    [["consumer"], 'no package.json; add a package.json with "name": "@office/consumer", an optional "description" and "office": { "definition": "./office.ts" }'],
    [["needs"], "depends on @office/missing, which isn't selected; add it to office.yaml"],
    [["needs"], "lists @office/sdk in office.dependencies; @office/sdk is always available, so remove it"],
    [["absent"], "not synced yet; run office sync"],
  ]);
  expect(existsSync(join(dir, "imported"))).toBe(false);
});

const registered = (part: Partial<Registered>): Registered => ({ registries: new Map(), additions: [], ...part });
const provider = (...handles: Parameters<typeof registryProviders>) => registered({ registries: registryProviders(...handles) });
const schema = { type: "object" } as const;
const setUp = (name: string, part: Registered, contributor: Pick<SetUp, "namespace" | "settings"> = { namespace: name, settings: {} }): SetUp => ({ name, ...contributor, folder: `/set/${name}`, root: `/packages/${name}`, registered: part });
const own = (references: { name: string; url: string }[]) => ({ dir: "/office", references });
const add = (id: string, ...values: RegistryEntry[]) => registered({ additions: values.map(value => ({ id, value })) });
const messages = (load: ReturnType<typeof parseEntries>) => load.problems.map(problem => [problem.packages, problem.message]);

test("reads share the original deeply frozen values with schema defaults and live functions; contributor settings still get a copy", () => {
  let checked = 0;
  const run = Object.assign(() => "ran", { data: { calls: 0 } });
  const value = { name: "first", details: { counts: [1] }, run };

  const items = Registry.legacy<{ name: string; details: { counts: number[]; selected?: boolean; label?: string }; run: typeof run }>({
    id: "catalog.items",
    schema: {
      type: "object", required: ["name", "details", "run"],
      properties: { run: {}, details: { type: "object", properties: { selected: { type: "boolean", default: true } } } },
    },
    check(entry) {
      checked++;
      expect(entry.details.selected).toBe(true);
      expect(entry.details.label).toBe("shared");
    },
  });

  const otherItems = Registry.legacy({
    id: "catalog.other-items",
    schema: { type: "object", properties: { details: { type: "object", properties: { label: { type: "string", default: "shared" } } } } },
  });

  const office = own([{ name: "own", url: "o" }]);

  const load = parseEntries(office, [
    setUp("references", provider(references)),
    setUp("catalog", provider(items, otherItems)),
    setUp("alpha", registered({ additions: [{ id: items.id, value }, { id: references.id, value: { name: "docs", url: "d" } }] }), { namespace: "a", settings: { title: "T" } }),
    setUp("beta", add(items.id, value)),
    setUp("gamma", add(otherItems.id, { details: value.details })),
  ]);

  const alpha = { owner: "alpha", namespace: "a", settings: { title: "T" }, folder: "/set/alpha", root: "/packages/alpha" };

  expect(load.problems).toEqual([]);
  expect(readEntries(load.entries, references)).toEqual([
    { value: { name: "own", url: "o" }, owner: "office.yaml", namespace: "office.yaml", settings: {}, folder: "/office", root: "/office" },
    { value: { name: "docs", url: "d" }, ...alpha },
  ]);
  expect(Object.isFrozen(office.references[0])).toBe(false);
  expect(Object.isFrozen(readEntries(load.entries, references)[0].value)).toBe(true);
  const [first, second] = readEntries(load.entries, items);

  expect(first.value).toBe(value);
  expect(second.value).toBe(value);
  expect(first.value.run).toBe(run);
  expect(first.value.run()).toBe("ran");
  expect(Object.isFrozen(first.value.run)).toBe(false);
  expect(Object.isFrozen(first.value.run.data)).toBe(false);
  expect(Object.isFrozen(first.value)).toBe(true);
  expect(Object.isFrozen(first.value.details)).toBe(true);
  expect(() => first.value.details.counts.push(99)).toThrow(TypeError);
  Object.assign(first.settings, { title: "changed" });
  const other = Registry.legacy({ id: items.id, schema, check() { throw Error("reader check ran"); } });

  expect(readEntries(load.entries, other)[0]).toEqual({ value, ...alpha });
  expect(checked).toBe(2);
});

test("a shared object's nested defaults apply even when another registry defaults the parent later", () => {
  const value = {};

  const child = Registry.legacy({
    id: "catalog.child",
    schema: { type: "object", properties: { nested: { type: "object", properties: { enabled: { type: "boolean", default: true } } } } },
  });

  const parent = Registry.legacy({
    id: "catalog.parent",
    schema: { type: "object", properties: { nested: { type: "object", default: {} } } },
  });

  const load = parseEntries(own([]), [
    setUp("catalog", provider(child, parent)),
    setUp("alpha", add(child.id, value)),
    setUp("beta", add(parent.id, value)),
  ]);

  expect(load.problems).toEqual([]);
  expect(value).toEqual({ nested: { enabled: true } });
  expect(readEntries(load.entries, child)[0].value).toBe(value);
  expect(readEntries(load.entries, parent)[0].value).toBe(value);
});

test("package references must have a name and can be read back from the applied reference file", () => {
  expect(messages(parseEntries(own([]), [setUp("references", provider(references)), setUp("beta", add(references.id, { url: "https://example.com/x.git" }))]))).toEqual([[["beta"], "references: name is required"]]);

  for (const field of ["ref", "description"]) {
    const row = { name: "docs", url: "https://example.com/x.git", [field]: "" };

    expect(messages(parseEntries(own([]), [setUp("references", provider(references)), setUp("beta", add(references.id, row))]))).toEqual([[["beta"], `references docs: ${field}: Expected a value with a length of at least 1`]]);
  }
});

test("a registry's key: two owners clash, office.yaml counts as one, a package scope keeps keys per package, and no key accepts equal entries", () => {
  const notes = Registry.legacy<{ name: string }>({ id: "catalog.notes", schema, key: entry => entry.name, keyScope: "package" });
  const plain = Registry.legacy({ id: "catalog.plain", schema });
  const shared = Registry.legacy<{ name: string }>({ id: "catalog.shared", schema, key: entry => entry.name });

  const load = parseEntries(own([{ name: "floci", url: "u" }]), [
    setUp("references", provider(references)),
    setUp("catalog", provider(notes, plain, shared)),
    setUp("alpha", registered({ additions: [{ id: references.id, value: { name: "floci", url: "u" } }, { id: notes.id, value: { name: "bun" } }, { id: shared.id, value: { name: "docs" } }, { id: plain.id, value: { destination: "~/a", source: "s" } }] })),
    setUp("beta", registered({ additions: [{ id: notes.id, value: { name: "bun" } }, { id: notes.id, value: { name: "bun" } }, { id: shared.id, value: { name: "docs" } }, { id: plain.id, value: { destination: "~/a", source: "s" } }] })),
  ]);

  expect(messages(load)).toEqual([
    [["alpha"], "references floci claimed by both office.yaml and package alpha"],
    [["beta"], "catalog.notes bun added twice by package beta"],
    [["alpha", "beta"], "catalog.shared docs claimed by both package alpha and package beta"],
  ]);
  // An entry without a name, in a registry without a key: both equal entries are read.
  expect(readEntries(load.entries, plain).map(entry => [entry.value, entry.owner])).toEqual([[{ destination: "~/a", source: "s" }, "alpha"], [{ destination: "~/a", source: "s" }, "beta"]]);
});

test("a key that isn't text, a key that throws, and a key two packages add each fail the run, naming the registry", async () => {
  // Plain JavaScript, as a package can write it: no type stops these.
  office({
    catalog: { body: '{setup(c){c.registry(numbered);c.registry(throwing);c.registry(shared)},commands:{"catalog show":{summary:"Show",run(){}}}}', prelude: 'const schema = {type: "object"}; const numbered = Registry.legacy({id: "catalog.numbered", schema, key: e => e.count}); const throwing = Registry.legacy({id: "catalog.throwing", schema, key() { throw Error("no key"); }}); const shared = Registry.legacy({id: "catalog.shared", schema, key: e => e.name});' },
    alpha: { body: '{setup(c){c.add({id: "catalog.numbered"}, {count: 1}); c.add({id: "catalog.shared"}, {name: "docs"})}}' },
    beta: { body: '{setup(c){c.add({id: "catalog.throwing"}, {name: "x"}); c.add({id: "catalog.shared"}, {name: "docs"})}}' },
  });

  const { message: failure } = await failureOf(dispatchCommand({ dir }, ["catalog", "show"]));
  expect(failure).toContain("package alpha: catalog.numbered: its key returned something other than text");
  expect(failure).toContain("package beta: catalog.throwing: its key failed: no key");
  expect(failure).toContain("catalog.shared docs claimed by both package alpha and package beta");
});

test("a mutating key fails on the frozen entry, and a result that isn't text is refused without being read", () => {
  // A BigInt can't be serialized, and a proxy throws when anything inspects it. Object() types
  // them as anything, as plain JavaScript would.
  const hostile = new Proxy({}, { get() { throw new Error("result inspected"); } });
  const big = Registry.legacy({ id: "catalog.big", schema, key: (): string => Object(1n).valueOf() });
  const trap = Registry.legacy({ id: "catalog.trap", schema, key: (): string => Object(hostile) });

  const editing = Registry.legacy<{ name: string }>({
    id: "catalog.editing",
    schema,
    key(entry) {
      entry.name = "changed";

      return "fixed";
    },
  });

  const load = parseEntries(own([]), [
    setUp("catalog", provider(big, trap, editing)),
    setUp("alpha", add(big.id, { name: "a" })),
    setUp("beta", add(trap.id, { name: "b" })),
    setUp("gamma", add(editing.id, { name: "kept" })),
  ]);

  expect(messages(load)).toEqual([
    [["alpha"], "catalog.big: its key returned something other than text"],
    [["beta"], "catalog.trap: its key returned something other than text"],
    [["gamma"], expect.stringContaining("catalog.editing: its key failed")],
  ]);
  expect(readEntries(load.entries, editing).map(entry => entry.value)).toEqual([{ name: "kept" }]);
});

test("a package registers at most one OpenCode server directory and one panel; two from one package fail naming it, and the values are checked", () => {
  const owned = provider(opencode.plugins, opencode.panels);

  const load = parseEntries(own([]), [
    setUp("opencode", owned),
    setUp("alpha", add(opencode.plugins.id, { directory: "plugin" })),
    setUp("beta", registered({ additions: [{ id: opencode.plugins.id, value: { directory: "plugin" } }, { id: opencode.plugins.id, value: { directory: "other" } }, { id: opencode.panels.id, value: { file: "gui/panel.cjs" } }] })),
  ]);

  expect(messages(load)).toEqual([[["beta"], "opencode.plugins server directory added twice by package beta"]]);
  expect(contributedAssets(entries => readEntries(load.entries, entries))).toEqual(new Map([["alpha", { server: "plugin" }], ["beta", { server: "other", panel: "gui/panel.cjs" }]]));
  expect(messages(parseEntries(own([]), [setUp("opencode", owned), setUp("gamma", add(opencode.plugins.id, { directory: "../outside" }))]))).toEqual([[["gamma"], expect.stringContaining("opencode.plugins server directory: directory: Expected a string matching the RegExp")]]);
  expect(messages(parseEntries(own([]), [setUp("opencode", owned), setUp("gamma", add(opencode.panels.id, { file: "gui/panel.js" }))]))).toEqual([[["gamma"], 'opencode.panels desktop panel: file: Expected a string matching the RegExp \\.cjs$']]);
});
