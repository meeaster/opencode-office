// A definition made with the Effect API, run by the loader through the call sites legacy ones use:
// settings decoded with its Schema.Struct, registries of either API, and lifecycle functions,
// commands and capabilities as Effects.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatchCommand } from "../../../../src/direct-commands.ts";
import { parseEntries, problemLines, readEntries } from "../../../../src/gather.ts";
import { packageLines } from "../../../../src/lifecycle-inputs.ts";
import { installedPackages } from "../../../../src/loader/definitions/inventory.ts";
import { registerPackages } from "../../../../src/loader/definitions/registration.ts";
import { loadEffect } from "../../../../src/loader/definitions/sdk.ts";
import { defaultOffSetting, settingProperties } from "../../../../src/loader/sources/manifest-schema.ts";
import { requiredPackages } from "../../../../src/loader/sources/selection.ts";
import { loadOffice, OfficeError } from "../../../../src/office.ts";
import { recordRequiredBuiltins } from "../../../support/test-builtin-record.ts";
import { definitionText, effectDefinitionText } from "../../../support/test-package.ts";

let dir: string;

// A process reading definitions loads the executable's effect first, as gathering does.
beforeAll(() => loadEffect());

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-effect-definition-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text: string) {
  const file = join(dir, path);

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function pkg(name: string, body: string, integrations: Record<string, string> = {}) {
  write(`packages/${name}/package.json`, JSON.stringify({ name: `@office/${name}`, office: { definition: "./office.ts", integrations } }));
  write(`packages/${name}/office.ts`, body);
}

/** office.yaml selecting each of `packages`, with its settings as YAML flow text. */
function select(packages: Record<string, string | undefined>) {
  write("office.yaml", `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n${Object.entries(packages).map(([name, settings]) => `  - name: ${name}\n${settings ? `    settings: ${settings}\n` : ""}`).join("")}`);
}

/** The selection's definitions and settings, the required built-ins left out. */
function inventory() {
  return installedPackages(loadOffice(dir), new Set(requiredPackages));
}

/** Every package set up, then every entry parsed against its registry. */
async function gather() {
  const office = loadOffice(dir);
  const failures: string[] = [];
  const setUp = await registerPackages(office, inventory(), (name, cause) => failures.push(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`));

  return { failures, setUp, parsed: parseEntries(office, setUp) };
}

/** The one installed package's definition, read as the call sites see it. */
function manifest() {
  const [item] = inventory().installed;

  if (!item) throw new Error("no package read");

  return item;
}

const settings = `Schema.Struct({
  port: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
  account: Schema.String,
  system: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  sources: Schema.Array(Schema.Struct({ repo: Schema.String })).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
})`;

test("settings decode with the definition's Schema.Struct: defaults applied, and an unknown key, a missing key and a nested issue each named in office.yaml", () => {
  pkg("notes", effectDefinitionText(`{ settings: ${settings} }`));
  pkg("bare", effectDefinitionText("{}"));
  pkg("json", effectDefinitionText('{ settings: { type: "object" } }'));
  select({ notes: "{account: me}", bare: undefined });

  const read = inventory();

  expect(read.problems).toEqual([]);
  expect(read.installed.map(item => item.settings)).toEqual([{ port: 4566, account: "me", system: false, enabled: true, sources: [] }, {}]);
  const declared = read.installed[0].manifest.settings;

  // What Compose variables and a system recipe's gate read: the settings declared, and which boolean defaults off.
  expect(Object.keys(settingProperties(declared))).toEqual(["port", "account", "system", "enabled", "sources"]);
  expect(["system", "enabled", "port", "absent"].map(name => defaultOffSetting(declared, name))).toEqual([true, false, false, false]);

  select({ notes: "{extra: 1, sources: [{repo: 1}]}", bare: "{x: 1}", json: undefined });
  expect(inventory().invalidSettings.map(({ packages, message }) => `${packages}: ${message}`)).toEqual([
    "notes: packages.notes.settings.extra: the package declares no such setting; remove it from office.yaml",
    "notes: packages.notes.settings.account: is required; add it to office.yaml",
    "notes: packages.notes.settings.sources.0.repo: Expected string",
    "bare: packages.bare.settings.x: the package declares no such setting; remove it from office.yaml",
    "json: packages/json/office.ts: settings: must be a Schema.Struct from effect",
  ]);
});

const items = 'const items = Registry.define({ id: "provider.items", schema: Schema.Struct({ name: Schema.String, step: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2))) }), key: entry => entry.name });';
const legacyItems = 'const legacyItems = Registry.legacy({ id: "legacy.items", schema: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string" }, step: { type: "number", default: 3 } } } });';
const handles = `${items}\n${legacyItems}`;

test("an Effect registry decodes and freezes what Effect and legacy packages add, a legacy registry takes Effect packages' entries, and an integration adds as its package", async () => {
  pkg("provider", effectDefinitionText("{ setup: ctx => ctx.registry(items) }", handles));
  pkg("legacy", definitionText("{ setup(ctx) { ctx.registry(legacyItems); } }", `import { Effect, Schema } from "effect";\n${handles}`));
  pkg("modern", effectDefinitionText(`{
    settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("from settings"))) }),
    setup: Effect.fn("modern.setup")(function* (ctx) {
      yield* items.add(ctx, { name: "a" });
      yield* legacyItems.add(ctx, { name: "b" });
    }),
  }`, handles), { "@office/provider": "./adapter.ts" });
  write("packages/modern/adapter.ts", `import { Effect, Schema } from "effect";\nimport { Package, Registry } from "@office/sdk";\n${items}\nexport default Package.integration()({ setup: ctx => items.add(ctx, { name: ctx.settings.label }) });\n`);
  pkg("old", definitionText('{ setup(ctx) { items.add(ctx, { name: "c" }); legacyItems.add(ctx, { name: "d" }); } }', `import { Effect, Schema } from "effect";\n${handles}`));
  select({ provider: undefined, legacy: undefined, modern: undefined, old: undefined });

  const { failures, parsed } = await gather();

  expect(failures).toEqual([]);
  expect(parsed.problems).toEqual([]);
  const read = (id: string) => readEntries(parsed.entries, { id }).map(({ value, owner }) => ({ value, owner, frozen: Object.isFrozen(value) }));

  expect(read("provider.items")).toEqual([
    { value: { name: "a", step: 2 }, owner: "modern", frozen: true },
    { value: { name: "from settings", step: 2 }, owner: "modern", frozen: true },
    { value: { name: "c", step: 2 }, owner: "old", frozen: true },
  ]);
  expect(read("legacy.items")).toEqual([
    { value: { name: "b", step: 3 }, owner: "modern", frozen: true },
    { value: { name: "d", step: 3 }, owner: "old", frozen: true },
  ]);
});

test("an entry its Effect registry's schema refuses fails its package, named with the registry and its key", async () => {
  pkg("provider", effectDefinitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("extra", effectDefinitionText('{ setup: ctx => items.add(ctx, { name: "x", other: true }) }', items));
  pkg("wrong", effectDefinitionText("{ setup: ctx => items.add(ctx, { name: 7 }) }", items));
  pkg("missing", effectDefinitionText("{ setup: ctx => items.add(ctx, { step: 1 }) }", items));
  select({ provider: undefined, extra: undefined, wrong: undefined, missing: undefined });

  const { failures, parsed } = await gather();

  expect(failures).toEqual([]);
  expect(problemLines(parsed.problems)).toEqual([
    "package extra: provider.items x: other is not declared",
    "package wrong: provider.items: name: Expected string",
    "package missing: provider.items: name is required",
  ]);
});

test("a setup's capabilities are Effects: registering a registry another package owns and requiring an unselected provider fail it with their message", async () => {
  pkg("thief", effectDefinitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("needy", effectDefinitionText('{ setup: Effect.fn("needy.setup")(function* (ctx) { if (ctx.providers.selected("executor")) return; yield* ctx.providers.require("executor", "needy\'s apps"); }) }'));
  select({ thief: undefined, needy: undefined });

  expect((await gather()).failures).toEqual([
    "thief: invalid or duplicate registry provider.items",
    "needy: needy's apps needs package executor, which office.yaml doesn't select; add executor to office.yaml, or turn it off",
  ]);
});

const lifecycle = `{
  settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("plain"))) }),
  sync: Effect.fn("notes.sync")(function* ({ office, settings, exclude }) {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    yield* fs.makeDirectory(office.dir + "/notes", { recursive: true });
    yield* fs.writeFileString(office.dir + "/notes/label.txt", settings.label);
    yield* exclude(["notes/label.txt"]);
    const spawned = yield* spawner.string(ChildProcess.make("echo", ["spawned"]));

    return ["wrote notes/label.txt", spawned.trim()];
  }),
  up: Effect.fn("notes.up")(function* ({ host, updateExcluded, toolPostinstallFailed }) {
    const set = yield* host.timers.set([{ id: "tick", calendar: "daily", run: ["notes"] }]);
    const excluded = yield* updateExcluded({ add: ["notes/"] });

    return [...set, ...excluded, "postinstall failed: " + toolPostinstallFailed?.("tools")];
  }),
  check: Effect.fn("notes.check")(function* ({ host, executor }) {
    const timers = yield* host.timers.status();
    const status = yield* executor.request("GET", "/api/missing").pipe(Effect.as("found"), Effect.catchTag("ExecutorRequestError", error => Effect.succeed(String(error.status))));

    return [{ level: "warning", message: timers.length + " timers; Executor answered " + status }];
  }),
  down: ({ host }) => host.timers.clear(),
  session: ({ settings }) => Effect.succeed("notes labelled " + settings.label),
  fullSync: ({ verbose }) => Effect.succeed([
    { item: "notes/one", run: output => Effect.sync(() => { output("verbose " + verbose); return { ok: true, summary: "done" }; }) },
    { item: "notes/two", run: () => Effect.fail(new PackageError({ message: "item failed" })) },
  ]),
}`;

const office = { dir: "", name: "t", mode: "host" as const, launcher: "office" };
const entries = () => [];

test("lifecycle functions run as Effects with the platform services, and each capability is an Effect around office's own", async () => {
  pkg("notes", effectDefinitionText(lifecycle));
  select({ notes: "{label: edited}" });
  const { manifest: definition, settings: decoded } = manifest();
  const inputs = { office: { ...office, dir }, entries, settings: decoded };
  const excluded: string[] = [];
  const timers = { set: () => ["set tick"], clear: () => ["cleared"], status: () => [] };
  const updateExcluded = (change: { add?: readonly string[] }) => (change.add ?? []).map(path => `excluded ${path}`);
  const request = () => Promise.reject(Object.assign(new OfficeError("GET /api/missing: HTTP 404"), { status: 404 }));
  const executor = { request, opencode: { url: "", directory: "", mode: "host" as const }, linkOpenCode: () => Promise.reject(new Error("unused")) };

  expect(await packageLines("notes", "sync", () => definition.sync?.({ ...inputs, exclude: paths => excluded.push(...paths), updateExcluded }))).toEqual({ ok: true, lines: ["package notes: wrote notes/label.txt", "package notes: spawned"] });
  expect(readFileSync(join(dir, "notes/label.txt"), "utf8")).toBe("edited");
  expect(excluded).toEqual(["notes/label.txt"]);

  expect(await packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers }, executor, toolPostinstallFailed: () => false, updateExcluded }))).toEqual({ ok: true, lines: ["package notes: set tick", "package notes: excluded notes/", "package notes: postinstall failed: false"] });
  // A plain capability that throws fails the Effect, and the function, with its message.
  const refused = { ...timers, set: () => { throw new OfficeError("host timers refused"); } };

  expect(await packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers: refused }, updateExcluded }))).toEqual({ ok: false, problem: "package notes: its up failed: host timers refused" });
  expect(await packageLines("notes", "down", () => definition.down?.({ office: inputs.office, settings: decoded, host: { timers } }))).toEqual({ ok: true, lines: ["package notes: cleared"] });

  // Executor's error status reaches the package on its typed error.
  expect(await definition.check?.({ ...inputs, host: { timers }, executor })).toEqual([{ level: "warning", message: "0 timers; Executor answered 404" }]);
  expect(await definition.session?.({ office: inputs.office, settings: decoded })).toBe("notes labelled edited");

  const output: string[] = [];
  const items = await definition.fullSync?.({ office: inputs.office, settings: decoded, verbose: true }) ?? [];

  expect(items.map(item => item.item)).toEqual(["notes/one", "notes/two"]);
  expect(await items[0].run(line => output.push(line))).toEqual({ ok: true, summary: "done" });
  expect(output).toEqual(["verbose true"]);
  await expect(items[1].run(() => {})).rejects.toThrow("item failed");
});

test("a function that returns something other than an Effect fails naming that, and an Effect needing a service office doesn't provide fails naming the service", async () => {
  pkg("notes", effectDefinitionText('{ sync: () => ["not an Effect"], up: () => Effect.flatMap(Terminal.Terminal.asEffect(), () => Effect.succeed([])) }', 'import { Terminal } from "effect";'));
  select({ notes: undefined });
  const { manifest: definition } = manifest();
  const inputs = { office: { ...office, dir }, entries, settings: {}, updateExcluded: () => [] };
  const timers = { set: () => [], clear: () => [], status: () => [] };

  expect(await packageLines("notes", "sync", () => definition.sync?.({ ...inputs, exclude: () => {} }))).toEqual({ ok: false, problem: "package notes: its sync failed: it returned something other than an Effect" });
  expect(await packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers } }))).toEqual({ ok: false, problem: expect.stringContaining("Terminal") });
});

test("a command's result and run are Effects: a typed failure, or any failure with a message, fails the command with that message; replaceSetting gives the settings as they now read", async () => {
  recordRequiredBuiltins(dir);
  pkg("notes", effectDefinitionText(`{
    settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("plain"))), sources: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))) }),
    commands: {
      "notes list": { summary: "List", result: Effect.fn("notes.list")(function* ({ settings }) {
        if (settings.sources.length === 0) return yield* new PackageError({ message: "no sources; add one to office.yaml" });

        return settings.sources.join("\\n");
      }) },
      "notes plain": { summary: "Fails with a plain object", result: () => Effect.fail({ message: "plain failure" }) },
      "notes relabel": { summary: "Relabel", run: ({ args, replaceSetting }) => Effect.flatMap(replaceSetting(["label"], args[0]), now => Effect.sync(() => console.log("label " + now.label))) },
    },
  }`));
  select({ notes: "{label: first}" });

  await expect(dispatchCommand({ dir }, ["notes", "list"])).rejects.toThrow(new OfficeError("no sources; add one to office.yaml"));
  await expect(dispatchCommand({ dir }, ["notes", "plain"])).rejects.toThrow(new OfficeError("plain failure"));

  const printed: string[] = [];
  const log = console.log;

  console.log = (...parts: string[]) => printed.push(parts.join(" "));

  try {
    expect(await dispatchCommand({ dir }, ["notes", "relabel", "second"])).toEqual({ found: true });
  } finally {
    console.log = log;
  }

  expect(printed).toEqual(["label second"]);
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toContain("settings: {label: second}");

  select({ notes: "{sources: [a, b]}" });
  const { manifest: definition, settings: decoded } = manifest();

  expect(await definition.commands["notes list"].result?.({ office: { ...office, dir }, entries, settings: decoded, args: [], replaceSetting: () => decoded, updateExcluded: () => [] })).toBe("a\nb");
});
