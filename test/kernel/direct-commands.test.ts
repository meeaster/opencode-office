import { workspaceSource } from "../support/package-source.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Schema, Stream } from "effect";
import { Registry } from "../../sdk/index.ts";
import { references } from "../../packages/references/repositories.ts";
import { secrets } from "../../packages/secrets/handles.ts";
import type { Secret } from "../../packages/secrets/generated.ts";
import type { Secret as AddedSecret } from "../../packages/secrets/handles.ts";
import { opencode } from "../../packages/opencode/handles.ts";
import { contributedAssets } from "../../packages/opencode/assets.ts";
import { commandHelp, dispatchCommand } from "../support/direct-commands.fixture.ts";
import { runPackageHooks } from "../../src/lifecycle-inputs.ts";
import { parseEntries, readEntries } from "../../src/gather.ts";
import type { SetUp } from "../../src/gather.ts";
import type { Registered } from "../../src/loader/definitions/registration.ts";
import { registryProviders } from "../support/registries.fixture.ts";
import { settingsSchema } from "../support/test-package.ts";
import { capturingLog, expectOfficeError, run, failureOf } from "../support/effect.ts";
import { readUnit, unitPackage, writeUnit } from "../support/typed-unit.ts";

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-commands-"));
  dir = join(root, "paper");
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function office(packages: Record<string, { body: string; prelude?: string; settings?: object; requires?: Array<string> }>) {
  for (const [name, { body, prelude = "", requires }] of Object.entries(packages)) {
    unitPackage(dir, name, body, `import { Console } from "effect"; import { Registry } from "@office/core/sdk"; ${prelude}`, requires);
  }
  writeUnit(dir, { packages: Object.entries(packages).map(([name, { settings }]) => settings ? { name, settings } : name) });
}

/** What the package commands printed. */
async function printed(words: Array<string>) {
  const lines: Array<string> = [];

  expect(await run(capturingLog(dispatchCommand({ dir }, words), lines))).toEqual({ found: true });

  return lines;
}

const marker = (name: string) => `import {writeFileSync} from "node:fs"; const mark = () => writeFileSync(${JSON.stringify(join(root, name))}, "set up");`;

const whereBody = (name: string) => `{commands:{"${name} where":{summary:"Where",run: ({machineData}) => Console.log(machineData)}},sync: ({machineData}) => Effect.succeed([machineData])}`;

test("each package's commands and lifecycle functions get its own machine folder, never another's", async () => {
  office({ alpha: { body: whereBody("alpha") }, beta: { body: whereBody("beta") } });
  const { office: loaded, gather } = await readUnit(dir);

  expect(await printed(["alpha", "where"])).toEqual([join(loaded.state, "data/alpha")]);
  expect(await printed(["beta", "where"])).toEqual([join(loaded.state, "data/beta")]);

  const packages = gather.packages.filter(item => ["alpha", "beta"].includes(item.entry.name));
  const synced = await run(Stream.runCollect(runPackageHooks(loaded, { packages, entries: gather.entries }, { phase: "sync", exclude: () => Effect.void })));

  expect(synced).toEqual([{ ok: true, lines: [`package alpha: ${join(loaded.state, "data/alpha")}`] }, { ok: true, lines: [`package beta: ${join(loaded.state, "data/beta")}`] }]);
});

test("a definition's commands run by name or alias with the selected settings, and help lists them, with or without a setup", async () => {
  const label = settingsSchema({ label: "plain" });

  office({
    notes: { body: `{settings:${label},commands:{"notes list":{summary:"List notes",aliases:["notes ls"],run: ({settings}) => Console.log("label:" + settings.label)}}}` },
  });

  expect(await run(commandHelp({ dir }))).toContain("  notes list | notes ls    List notes");
  expect(await printed(["notes", "ls"])).toEqual(["label:plain"]);
  writeUnit(dir, { packages: [{ name: "notes", settings: { label: "edited" } }] });
  expect(await printed(["notes", "list"])).toEqual(["label:edited"]);
});

const echoRun = (name: string) => `run: ({args, office}) => Console.log(${JSON.stringify(name)}, JSON.stringify(args), office.dir)`;

test("the longest declared name or alias starting the words runs, with the rest as its arguments as given, and its office's folder", async () => {
  office({
    notes: { body: `{commands:{"notes":{summary:"Notes",${echoRun("notes")}},"notes show":{summary:"Show a note",usage:"<path>",aliases:["notes cat"],${echoRun("show")}}}}` },
  });

  expect(await printed(["notes", "show", "a/b.md", "--raw"])).toEqual([`show ["a/b.md","--raw"] ${dir}`]);
  expect(await printed(["notes", "cat", "my notes/a b.md"])).toEqual([`show ["my notes/a b.md"] ${dir}`]);
  expect(await printed(["notes", "show"])).toEqual([`show [] ${dir}`]);
  expect(await printed(["notes"])).toEqual([`notes [] ${dir}`]);
  expect(await printed(["notes", "showing"])).toEqual([`notes ["showing"] ${dir}`]);
  expect(await run(dispatchCommand({ dir }, ["note", "show"]))).toEqual({ found: false, failures: [] });
  expect((await run(commandHelp({ dir }))).filter(line => line.startsWith("  notes"))).toEqual(["  notes    Notes", "  notes show <path> | notes cat <path>    Show a note"]);
});

test("--help or -h before -- and a group's words alone print help from the declarations, and run no handler", async () => {
  const ran = `run: ({args}) => Console.log("ran", JSON.stringify(args))`;

  office({
    vault: { body: `{commands:{"vault set":{summary:"Store a value",usage:"<name>",${ran}},"vault list":{summary:"List values",aliases:["vault ls"],${ran}},"vault key rotate":{summary:"Rotate the key",${ran}}}}` },
  });

  const group = "usage: office vault <command>\n\nCommands:\n  vault set <name>       Store a value\n  vault list | vault ls  List values\n  vault key rotate       Rotate the key";

  expect(await printed(["vault", "--help"])).toEqual([group]);
  expect(await printed(["vault", "-h"])).toEqual([group]);
  expect(await printed(["vault"])).toEqual([group]);
  expect(await printed(["vault", "key"])).toEqual(["usage: office vault key <command>\n\nCommands:\n  vault key rotate  Rotate the key"]);
  expect(await printed(["vault", "set", "x", "--help"])).toEqual(["usage: office vault set <name>\n\nStore a value"]);
  expect(await printed(["vault", "ls", "-h"])).toEqual(["usage: office vault ls\n\nList values"]);
  // Help for the longest start of the words that names something; words under no name are unknown.
  expect(await printed(["vault", "bogus", "--help"])).toEqual([group]);
  expect(await run(dispatchCommand({ dir }, ["vault", "bogus"]))).toEqual({ found: false, failures: [] });
  expect(await run(dispatchCommand({ dir }, ["other", "--help"]))).toEqual({ found: false, failures: [] });
  // After --, --help is the command's.
  expect(await printed(["vault", "set", "--", "--help"])).toEqual(['ran ["--","--help"]']);
});

test("two packages may declare a name and a longer one starting with it; two declaring one folder committed fails the gathering naming both", async () => {
  office({
    short: { body: '{commands:{"notes":{summary:"Notes",run: ({args}) => Console.log("short", args.join(","))}},committed:[".office/notes/"]}' },
    long: { body: '{commands:{"notes show":{summary:"Show",run: ({args}) => Console.log("long", args.join(","))}},committed:[".office/notes/",".office/alpha/"]}' },
  });

  expectOfficeError(await failureOf(commandHelp({ dir })), ".office/notes/ is declared committed by both package short and package long");
  unitPackage(dir, "long", '{commands:{"notes show":{summary:"Show",run: () => Console.log("long")}},committed:[".office/alpha/"]}', 'import { Console } from "effect";');
  const { gather } = await readUnit(dir);
  expect(gather.committed).toContain(".office/alpha/");
  expect(gather.committed).toContain(".office/notes/");
  expect(await printed(["notes", "show"])).toEqual(["long"]);
  expect(await printed(["notes", "other"])).toEqual(["short other"]);
  unitPackage(dir, "long", '{committed:[".office/short/"]}');
  expectOfficeError(await failureOf(commandHelp({ dir })), ".office/short/ belongs to selected package short");
});

test("a committed folder that isn't one plain folder under .office/, or is one office keeps, fails its package's load naming it", async () => {
  const paths = ["notes/", ".office/withdrawals/", ".office/Packages/", ".office/a/b/", ".office/*/", ".office/notes"];

  for (const path of paths) {
    office({ notes: { body: `{committed:[${JSON.stringify(path)}]}` } });
    const error = await failureOf(commandHelp({ dir }));
    expectOfficeError(error, "notes");
    expect(error.message).toContain(JSON.stringify(path));
  }
});

test("a module or setup failure blocks help and commands from other packages", async () => {
  const ink = { body: '{commands:{"ink show":{summary:"Show",run: () => Effect.die("should not run")}}}' };
  office({ ink, broken: { body: "{}", prelude: 'throw Error("module failed");' } });
  expectOfficeError(await failureOf(commandHelp({ dir })), "module failed");

  office({
    ink,
    broken: { body: '{setup: () => Effect.fail(new PackageError({message: "setup failed"}))}' },
    removed: { body: '{setup: c => c.booleanSetting("on",{default:true,description:"On"})}' },
  });
  const failure = await failureOf(dispatchCommand({ dir }, ["ink", "show"]));
  expectOfficeError(failure, "package broken: setup failed");
  expect(failure.message).toContain("package removed:");
  expect(failure.message).toContain("booleanSetting");
});

test("invalid settings stop every setup before help and dispatch; correcting them admits both packages", async () => {
  office({
    first: { body: '{setup: () => Effect.sync(mark),commands:{"first show":{summary:"Show first",run: () => Effect.void}}}', prelude: marker("first") },
    second: { body: `{settings:${settingsSchema({ port: 4566 })},setup: () => Effect.sync(mark),commands:{"second show":{summary:"Show second",run: () => Effect.void}}}`, prelude: marker("second"), settings: { port: "4600" } },
  });
  for (const failure of [await failureOf(commandHelp({ dir })), await failureOf(dispatchCommand({ dir }, ["first", "show"]))]) {
    expectOfficeError(failure, "second");
    expect(failure.message).toContain("port");
    expect(failure.message).toContain("Expected number");
  }
  const names = ["first", "second"];
  const ran = () => names.filter(name => existsSync(join(root, name)));
  expect(ran()).toEqual([]);
  writeUnit(dir, { packages: ["first", { name: "second", settings: { port: 4600 } }] });
  expect(await printed(["first", "show"])).toEqual([]);
  expect(ran()).toEqual(names);
});

test("malformed settings schemas stop every setup", async () => {
  const malformed = { nulled: "null", off: "false", number: "3", text: '"object"', list: '[{type:"object"}]', json: '{type:"object",properties:{port:{type:"number"}}}', schema: "Schema.String" };
  for (const [name, settings] of Object.entries(malformed)) {
    office({
      first: { body: '{setup: () => Effect.sync(mark),commands:{"first show":{summary:"Show first",run: () => Effect.void}}}', prelude: marker("first") },
      [name]: { body: `{settings:${settings},setup: () => Effect.sync(mark)}`, prelude: marker(name) },
    });
    expectOfficeError(await failureOf(dispatchCommand({ dir }, ["first", "show"])), name);
    expect(existsSync(join(root, "first"))).toBe(false);
    expect(existsSync(join(root, name))).toBe(false);
  }
});

test("a package command runs even when an unregistered skills path is a file", async () => {
  office({
    skilled: { body: '{commands:{"skilled show":{summary:"Show skilled",run: () => Effect.void}}}' },
  });
  // No folder is read by its name: a skills/ that isn't a folder is no problem.
  write(join(dir, "packages/skilled/skills"), "");

  const help = await run(commandHelp({ dir }));

  expect(help).toContain("  skilled show    Show skilled");
  expect(await run(dispatchCommand({ dir }, ["skilled", "show"]))).toEqual({ found: true });
});

test("reserved ids and duplicate selections of Standard packages fail before setup", async () => {
  const ink = { body: '{setup: () => Effect.sync(mark), commands:{"ink show":{summary:"Show ink",run: () => Effect.void}}}', prelude: marker("ink") };
  office({ ink, machine: { body: "{}" } });
  expectOfficeError(await failureOf(commandHelp({ dir })), "reserved package id");
  expect(existsSync(join(root, "ink"))).toBe(false);

  office({ ink, references: { body: "{}" } });
  expectOfficeError(await failureOf(dispatchCommand({ dir }, ["ink", "show"])), "duplicate selection of references");
  expect(existsSync(join(root, "ink"))).toBe(false);
});

test("a command reads its contributed system recipe only once its bootstrap file is valid", async () => {
  const recipe = { name: "giver", setting: "system", description: "Giver", platforms: ["ubuntu-24.04-amd64-wsl"], bootstrap: "system/bootstrap.toml", ready: ["/opt/giver"], env: {} };
  const settings = settingsSchema({ system: false });
  office({ giver: {
    body: `{settings:${settings},setup: c => mise.recipes.add(c, ${JSON.stringify(recipe)}),commands:{"giver show":{summary:"Show",run: ({entries}) => Effect.forEach(entries(mise.recipes), e => Console.log(e.value.name, e.value.bootstrap), {discard: true})}}}`,
    prelude: 'import { mise } from "@office/core/mise-integration/handles";', requires: ["mise-integration"],
  } });
  expectOfficeError(await failureOf(dispatchCommand({ dir }, ["giver", "show"])), "system/bootstrap.toml must be a file inside package giver");
  write(join(dir, "packages/giver/system/bootstrap.toml"), '[bootstrap.packages]\n"apt:giver" = "latest"\n');
  expect(await printed(["giver", "show"])).toEqual(["giver system/bootstrap.toml"]);
});

test("duplicate command claims name both owners before setup", async () => {
  office({
    notes: { body: '{setup: () => Effect.sync(mark),commands:{"shared show":{summary:"Show",run: () => Effect.void}}}', prelude: marker("notes") },
    pages: { body: '{commands:{"shared show":{summary:"Show",run: () => Effect.void}}}' },
  });
  expectOfficeError(await failureOf(dispatchCommand({ dir }, ["shared", "show"])), "command shared show claimed by both package notes and package pages");
  expect(existsSync(join(root, "notes"))).toBe(false);
});

test("every setup finishes before validation, even when the consumer adds first through a different handle with the same id", async () => {
  write(join(dir, "packages/provider/items.ts"), 'import {Effect, Schema} from "effect"; import {Registry} from "@office/core/sdk"; export const finished = {count: 0}; export const items = Registry.define({id: "provider.items", schema: Schema.Struct({name: Schema.String, seen: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2)))}).check(Schema.makeFilter(entry => entry.seen === finished.count || "setup not finished"))});');
  office({
    // The consumer is set up first and adds through its own handle object with the provider's id.
    consumer: { body: '{setup: c => Effect.suspend(() => { finished.count++; return items.add(c, {name: "entry"}); })}', prelude: 'import {finished} from "../provider/items.ts"; const items = Registry.define({id: "provider.items", schema: Schema.Struct({})});' },
    provider: { body: '{setup: c => Effect.suspend(() => { finished.count++; return c.registry(items); }),commands:{"provider show":{summary:"Show",run: ({entries}) => Effect.forEach(entries(items), e => Console.log(JSON.stringify([e.value, e.owner])), {discard: true})}}}', prelude: 'import {finished, items} from "./items.ts";' },
  });

  expect(await printed(["provider", "show"])).toEqual([JSON.stringify([{ name: "entry", seen: 2 }, "consumer"])]);
});

test("setup sees the complete selection, including later packages, and rejects scoped names", async () => {
  office({
    asker: {
      body: `{setup: c => Effect.gen(function* () {
        writeFileSync(${JSON.stringify(join(root, "selected"))}, JSON.stringify(["references", "later", "absent"].map(name => c.providers.selected(name))));
        yield* c.providers.require("later", "the test");
        c.providers.selected("@office/later");
      })}`,
      prelude: 'import { writeFileSync } from "node:fs";',
    },
    later: { body: '{setup: () => Effect.fail(new PackageError({message: "later failed"}))}' },
  });
  const failure = await failureOf(commandHelp({ dir }));
  expect(readFileSync(join(root, "selected"), "utf8")).toBe("[true,true,false]");
  expectOfficeError(failure, 'providers.selected: name a package as office.ts does, such as notes, not "@office/later"');
  expect(failure.message).toContain("package later: later failed");
});

test("adding to a registry no selected package registered fails, naming the adder and the id; a handle is matched by its id alone", async () => {
  office({
    adder: { body: '{setup: c => c.add({id: "nobody.items"}, {name: "x"}),commands:{"adder show":{summary:"Show",run: () => Effect.void}}}' },
  });

  expectOfficeError(await failureOf(dispatchCommand({ dir }, ["adder", "show"])), "package adder: no provider registered nobody.items");

  expectOfficeError(await failureOf(commandHelp({ dir })), "package adder: no provider registered nobody.items");
});

test("invalid entries fail a command with the owner, registry, usable key and invalid field", async () => {
  office({
    catalog: {
      body: '{setup: c => c.registry(items),commands:{"catalog show":{summary:"Show",run: () => Effect.die("must not run")}}}',
      prelude: `const items = Registry.define({ id: "catalog.items", key: e => e.name,
        schema: Schema.Struct({ name: Schema.String, run: Schema.declare(value => typeof value === "function", { message: "must be a function" }), score: Schema.optionalKey(Schema.Number) }) });`,
    },
    extra: { body: '{setup: c => c.add({id:"catalog.items"}, {name:"x", extra:true, run(){}})}' },
    wrong: { body: '{setup: c => c.add({id:"catalog.items"}, {name:42, run(){}})}' },
    failed: { body: '{setup: c => c.add({id:"catalog.items"}, {name:"z", run:"x"})}' },
    array: { body: '{setup: c => c.add({id:"catalog.items"}, ["x"])}' },
    accessor: { body: '{setup: c => c.add({id:"catalog.items"}, { name: "x", get run() { throw Error("getter must not run") } })}' },
    nonfinite: { body: '{setup: c => c.add({id:"catalog.items"}, { name:"x", run(){}, score: NaN })}' },
    hidden: { body: '{setup: c => c.add({id:"catalog.items"}, Object.defineProperty({ name:"x", run(){} }, "extra", { value: true }))}' },
  });

  const { message: failure } = await failureOf(dispatchCommand({ dir }, ["catalog", "show"]));

  expect(failure).toContain("package extra: catalog.items x: extra is not declared");
  expect(failure).toContain("package wrong: catalog.items: name: Expected string");
  expect(failure).toContain("package failed: catalog.items z: run: must be a function");
  expect(failure).toContain("package array: catalog.items: Expected object");
  expect(failure).toContain("package accessor: catalog.items: run must be a data property");
  expect(failure).toContain("package nonfinite: catalog.items: score must be finite");
  expect(failure).toContain("package hidden: catalog.items: extra must be an enumerable string property");
  expect(failure).not.toContain("must not run");
});

test("a missing declared dependency blocks setup even when its module exists on disk", async () => {
  office({
    consumer: { body: '{setup: () => Effect.sync(mark)}', prelude: marker("consumer"), requires: ["references", "extra"] },
  });
  unitPackage(dir, "extra", "{}");
  expectOfficeError(await failureOf(commandHelp({ dir })), "consumer requires extra");
  expect(existsSync(join(root, "consumer"))).toBe(false);
  writeUnit(dir, { packages: ["consumer", "extra"] });
  await run(commandHelp({ dir }));
  expect(existsSync(join(root, "consumer"))).toBe(true);
});

const registered = (part: Partial<Registered>): Registered => ({ registries: new Map(), additions: [], ...part });
const provider = (...handles: Parameters<typeof registryProviders>) => registered({ registries: registryProviders(...handles) });
const Named = Schema.Struct({ name: Schema.String });
const setUp = (name: string, part: Registered, contributor: Pick<SetUp, "namespace" | "settings"> = { namespace: name, settings: {} }): SetUp => ({ name, ...contributor, source: workspaceSource(`/set/${name}`), folder: `/set/${name}`, root: `/packages/${name}`, registered: part });
const add = (id: string, ...values: Array<object>) => registered({ additions: values.map(value => ({ id, value })) });
const messages = (load: ReturnType<typeof parseEntries>) => load.problems.map(problem => [problem.packages, problem.message]);

test("each package's secrets field fills the secrets registry as that package, with its generated secrets", () => {
  const declared = new Map<string, Record<string, Secret>>([["notes", { NOTES_KEY: { generate: "hex", bytes: 16 } }], ["doop", { DOOP_AUTH: { generate: "base64", bytes: 32, prefix: "k1:" } }]]);
  const load = parseEntries([setUp("secrets", provider(secrets)), setUp("notes", registered({})), setUp("doop", registered({}), { namespace: "doop", settings: { port: 1 } })], declared);

  expect(load.problems).toEqual([]);
  expect(readEntries(load.entries, secrets)).toEqual([
    { value: { name: "NOTES_KEY", generate: "hex", bytes: 16 }, owner: "notes", namespace: "notes", settings: {}, source: workspaceSource("/set/notes"), folder: "/set/notes", root: "/packages/notes" },
    { value: { name: "DOOP_AUTH", generate: "base64", bytes: 32, prefix: "k1:" }, owner: "doop", namespace: "doop", settings: { port: 1 }, source: workspaceSource("/set/doop"), folder: "/set/doop", root: "/packages/doop" },
  ]);
  // Office fills it without the secrets package's registration too.
  expect(readEntries(parseEntries([setUp("notes", registered({}))], declared).entries, secrets)).toHaveLength(1);
});

test("a package adds the secrets its owner provides, named with its namespace and no setting's variable; a generated one only through its secrets field", () => {
  const key = { name: "DOOP_AGENT_KEY", label: "Doop agent key", pattern: "^dpk_" };
  const doop = (...values: Array<object>) => setUp("design", add(secrets.id, ...values), { namespace: "doop", settings: {} });
  const declared = new Map<string, Record<string, Secret>>([["design", { DOOP_DB_PASSWORD: { generate: "hex", bytes: 32 } }]]);
  const variables = new Map([["design", ["DOOP_PORT"]]]);
  const load = parseEntries([setUp("secrets", provider(secrets)), doop(key)], declared, variables);

  expect(load.problems).toEqual([]);
  expect(readEntries(load.entries, secrets).map(entry => [entry.owner, entry.value])).toEqual([["design", key], ["design", { name: "DOOP_DB_PASSWORD", generate: "hex", bytes: 32 }]]);

  const refused = (value: AddedSecret) => messages(parseEntries([setUp("secrets", provider(secrets)), doop(value)], declared, variables));

  expect(refused({ name: "DOOP_KEY", generate: "hex", bytes: 16 })).toEqual([[["design"], "secrets: a generated secret comes only from a definition's secrets field"]]);
  expect(refused({ name: "DESIGN_KEY", label: "Key" })).toEqual([[["design"], "secrets DESIGN_KEY: must start with the package's namespace in capitals and _ for -, such as DOOP_"]]);
  expect(refused({ name: "DOOP_PORT", label: "Port" })).toEqual([[["design"], "secrets DOOP_PORT: is also the variable of one of the package's settings"]]);
  expect(refused({ name: "DOOP_DB_PASSWORD", label: "Password" })).toEqual([[["design"], "secrets DOOP_DB_PASSWORD added twice by package design"]]);
  expect(refused({ name: "DOOP_KEY", label: "Key", pattern: "(" })).toEqual([[["design"], "secrets DOOP_KEY: pattern: must be a regular expression"]]);
});

test("the office package's provided secrets and the office's own entries share one owner, office; a name both give is refused, naming both", () => {
  const secretsPackage = (names: Array<string>) => setUp("secrets", provider(secrets), { namespace: "secrets", settings: { entries: names.map(name => ({ name, label: name })) } });
  const officePackage = setUp("office", add(secrets.id, { name: "OFFICE_TOKEN", label: "Token" }), { namespace: "office", settings: {} });
  const load = parseEntries([secretsPackage(["ROUTER_PASSWORD"]), officePackage]);

  expect(load.problems).toEqual([]);
  expect(readEntries(load.entries, secrets).map(entry => [entry.owner, entry.value.name])).toEqual([["office", "OFFICE_TOKEN"]]);
  expect(messages(parseEntries([secretsPackage(["OFFICE_TOKEN"]), officePackage]))).toEqual([
    [["office", "secrets"], "secrets OFFICE_TOKEN is declared both by package office and by the office's own entries (the secrets package's settings), which share one owner, office; rename or remove the entry"],
  ]);
});

test("reads share one deeply frozen decoded value, with schema defaults and live functions kept; contributor settings still get a copy", () => {
  const run = Object.assign(() => "ran", { data: { calls: 0 } });
  const value = { name: "first", details: { counts: [1] }, run };

  const items = Registry.define({
    id: "catalog.items",
    schema: Schema.Struct({
      name: Schema.String,
      details: Schema.Struct({ counts: Schema.mutable(Schema.Array(Schema.Number)), selected: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))) }),
      run: Schema.declare((field: unknown): field is typeof run => typeof field === "function"),
    }),
  });

  const load = parseEntries([
    setUp("references", provider(references)),
    setUp("catalog", provider(items)),
    setUp("alpha", registered({ additions: [{ id: items.id, value }, { id: references.id, value: { name: "docs", url: "d" } }] }), { namespace: "a", settings: { title: "T" } }),
    setUp("beta", add(items.id, value)),
  ]);

  const alpha = { owner: "alpha", namespace: "a", settings: { title: "T" }, source: workspaceSource("/set/alpha"), folder: "/set/alpha", root: "/packages/alpha" };

  expect(load.problems).toEqual([]);
  expect(readEntries(load.entries, references)).toEqual([
    { value: { name: "docs", url: "d" }, ...alpha },
  ]);
  expect(Object.isFrozen(readEntries(load.entries, references)[0].value)).toBe(true);
  const [first, second] = readEntries(load.entries, items);

  expect(first.value).toEqual({ name: "first", details: { counts: [1], selected: true }, run });
  expect(second.value).toEqual(first.value);
  expect(readEntries(load.entries, items)[0].value).toBe(first.value);
  expect(first.value.run).toBe(run);
  expect(first.value.run()).toBe("ran");
  expect(Object.isFrozen(first.value.run)).toBe(false);
  expect(Object.isFrozen(first.value.run.data)).toBe(false);
  expect(Object.isFrozen(first.value)).toBe(true);
  expect(Object.isFrozen(first.value.details)).toBe(true);
  expect(() => first.value.details.counts.push(99)).toThrow(TypeError);
  Object.assign(first.settings, { title: "changed" });
  // A reader's own handle, whose schema would refuse every entry, reads the provider's values.
  const other = Registry.define({ id: items.id, schema: Schema.Struct({}).check(Schema.makeFilter(() => "reader check ran")) });

  expect(readEntries(load.entries, other)[0]).toEqual({ value: first.value, ...alpha });
});

test("package references must have a name", () => {
  expect(messages(parseEntries([setUp("references", provider(references)), setUp("beta", add(references.id, { url: "https://example.com/x.git" }))]))).toEqual([[["beta"], "references: name is required"]]);

  for (const [field, message] of [["ref", "must be a branch or tag, not starting with -"], ["description", "must not be empty"]]) {
    const row = { name: "docs", url: "https://example.com/x.git", [field]: "" };

    expect(messages(parseEntries([setUp("references", provider(references)), setUp("beta", add(references.id, row))]))).toEqual([[["beta"], `references docs: ${field}: ${message}`]]);
  }
});

test("a registry's key: two owners clash, a package scope keeps keys per package, and no key accepts equal entries", () => {
  const notes = Registry.define({ id: "catalog.notes", schema: Named, key: entry => entry.name, keyScope: "package" });
  const plain = Registry.define({ id: "catalog.plain", schema: Schema.Struct({ destination: Schema.String, source: Schema.String }) });
  const shared = Registry.define({ id: "catalog.shared", schema: Named, key: entry => entry.name });

  const load = parseEntries([
    setUp("catalog", provider(notes, plain, shared)),
    setUp("alpha", registered({ additions: [{ id: notes.id, value: { name: "bun" } }, { id: shared.id, value: { name: "docs" } }, { id: plain.id, value: { destination: "~/a", source: "s" } }] })),
    setUp("beta", registered({ additions: [{ id: notes.id, value: { name: "bun" } }, { id: notes.id, value: { name: "bun" } }, { id: shared.id, value: { name: "docs" } }, { id: plain.id, value: { destination: "~/a", source: "s" } }] })),
  ]);

  expect(messages(load)).toEqual([
    [["beta"], "catalog.notes bun added twice by package beta"],
    [["alpha", "beta"], "catalog.shared docs claimed by both package alpha and package beta"],
  ]);
  // An entry without a name, in a registry without a key: both equal entries are read.
  expect(readEntries(load.entries, plain).map(entry => [entry.value, entry.owner])).toEqual([[{ destination: "~/a", source: "s" }, "alpha"], [{ destination: "~/a", source: "s" }, "beta"]]);
});

test("a key that isn't text, a key that throws, and a key two packages add each fail the run, naming the registry; a result that isn't text is refused without being read", async () => {
  // Plain JavaScript, as a package can write it: no type stops these. A BigInt can't be serialized, and the proxy throws when anything inspects it.
  office({
    catalog: { body: '{setup: c => Effect.all([c.registry(numbered), c.registry(throwing), c.registry(shared), c.registry(big), c.registry(trap)], {discard: true}),commands:{"catalog show":{summary:"Show",run: () => Effect.void}}}', prelude: 'const schema = Schema.Struct({name: Schema.String}); const numbered = Registry.define({id: "catalog.numbered", schema: Schema.Struct({count: Schema.Number}), key: e => e.count}); const throwing = Registry.define({id: "catalog.throwing", schema, key() { throw Error("no key"); }}); const shared = Registry.define({id: "catalog.shared", schema, key: e => e.name}); const big = Registry.define({id: "catalog.big", schema, key: () => 1n}); const trap = Registry.define({id: "catalog.trap", schema, key: () => new Proxy({}, {get() { throw Error("result inspected"); }})});' },
    alpha: { body: '{setup: c => Effect.all([c.add({id: "catalog.numbered"}, {count: 1}), c.add({id: "catalog.shared"}, {name: "docs"})], {discard: true})}' },
    beta: { body: '{setup: c => Effect.all([c.add({id: "catalog.throwing"}, {name: "x"}), c.add({id: "catalog.shared"}, {name: "docs"})], {discard: true})}' },
    gamma: { body: '{setup: c => Effect.all([c.add({id: "catalog.big"}, {name: "a"}), c.add({id: "catalog.trap"}, {name: "b"})], {discard: true})}' },
  });

  const { message: failure } = await failureOf(dispatchCommand({ dir }, ["catalog", "show"]));
  expect(failure).toContain("package alpha: catalog.numbered: its key returned something other than text");
  expect(failure).toContain("package beta: catalog.throwing: its key failed: no key");
  expect(failure).toContain("package gamma: catalog.big: its key returned something other than text");
  expect(failure).toContain("package gamma: catalog.trap: its key returned something other than text");
  expect(failure).not.toContain("result inspected");
  expect(failure).toContain("catalog.shared docs claimed by both package alpha and package beta");
});

test("a mutating key fails on the frozen entry", () => {
  const editing = Registry.define({
    id: "catalog.editing",
    schema: Named,
    key(entry) {
      Object.assign(entry, { name: "changed" });

      return "fixed";
    },
  });

  const load = parseEntries([setUp("catalog", provider(editing)), setUp("gamma", add(editing.id, { name: "kept" }))]);

  expect(messages(load)).toEqual([[["gamma"], expect.stringContaining("catalog.editing: its key failed")]]);
  expect(readEntries(load.entries, editing).map(entry => entry.value)).toEqual([{ name: "kept" }]);
});

test("a package registers at most one OpenCode server directory and one panel; two from one package fail naming it, and the values are checked", () => {
  const owned = provider(opencode.plugins, opencode.panels);

  const load = parseEntries([
    setUp("opencode", owned),
    setUp("alpha", add(opencode.plugins.id, { directory: "plugin" })),
    setUp("beta", registered({ additions: [{ id: opencode.plugins.id, value: { directory: "plugin" } }, { id: opencode.plugins.id, value: { directory: "other" } }, { id: opencode.panels.id, value: { file: "gui/panel.cjs" } }] })),
  ]);

  expect(messages(load)).toEqual([[["beta"], "opencode.plugins server directory added twice by package beta"]]);
  expect(contributedAssets(entries => readEntries(load.entries, entries))).toEqual(new Map([["alpha", { server: "plugin" }], ["beta", { server: "other", panel: "gui/panel.cjs" }]]));
  expect(messages(parseEntries([setUp("opencode", owned), setUp("gamma", add(opencode.plugins.id, { directory: "../outside" }))]))).toEqual([[["gamma"], expect.stringContaining("opencode.plugins server directory: directory: Expected a string matching the RegExp")]]);
  expect(messages(parseEntries([setUp("opencode", owned), setUp("gamma", add(opencode.panels.id, { file: "gui/panel.js" }))]))).toEqual([[["gamma"], String.raw`opencode.panels desktop panel: file: Expected a string matching the RegExp \.cjs$`]]);
});
