// A definition as the loader runs it: settings decoded with its Schema.Struct, registries decoding
// with their Effect Schema, lifecycle functions, commands and capabilities as Effects, and a setup
// that builds one of its Effects and never runs it fails.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatchCommand } from "../../../../src/direct-commands.ts";
import { parseEntries, problemLines, readEntries } from "../../../../src/gather.ts";
import { packageLines } from "../../../../src/lifecycle-inputs.ts";
import { installedPackages } from "../../../../src/loader/definitions/inventory.ts";
import { registerPackages } from "../../../../src/loader/definitions/registration.ts";
import { defaultOffSetting, settingProperties } from "../../../../src/loader/sources/manifest-schema.ts";
import { requiredPackages } from "../../../../src/loader/sources/selection.ts";
import { OfficeError } from "../../../../src/office.ts";
import { recordRequiredBuiltins } from "../../../support/test-builtin-record.ts";
import { definitionText } from "../../../support/test-package.ts";
import { run, failureOf } from "../../../support/effect.ts";
import { hangingCommand } from "../../../support/hanging.ts";
import { ExecutorRequestError, PackageError } from "../../../../sdk/index.ts";
import { Effect, Fiber, Schema } from "effect";
import type { Called } from "../../../../src/loader/sources/manifest-schema.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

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
async function inventory() {
  return run(installedPackages(await readOffice(dir), new Set(requiredPackages)));
}

/** Every package set up, then every entry parsed against its registry. */
async function gather() {
  const office = await readOffice(dir);
  const failures: Array<string> = [];
  const setUp = await run(registerPackages(office, await inventory(), (name, cause) => failures.push(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`)));

  return { failures, setUp, parsed: parseEntries(setUp) };
}

/** The one installed package's definition, read as the call sites see it. */
async function manifest() {
  const [item] = (await inventory()).installed;

  if (!item) {
    throw new Error("no package read");
  }

  return item;
}

const settings = `Schema.Struct({
  port: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
  account: Schema.String,
  system: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  sources: Schema.Array(Schema.Struct({ repo: Schema.String })).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
})`;

test("settings decode with the definition's Schema.Struct: defaults applied, and an unknown key, a missing key and a nested issue each named in office.yaml", async () => {
  pkg("notes", definitionText(`{ settings: ${settings} }`));
  pkg("bare", definitionText("{}"));
  pkg("json", definitionText('{ settings: { type: "object" } }'));
  select({ notes: "{account: me}", bare: undefined });

  const read = await inventory();

  expect(read.problems).toEqual([]);
  expect(read.installed.map(item => item.settings)).toEqual([{ port: 4566, account: "me", system: false, enabled: true, sources: [] }, {}]);
  const declared = read.installed[0].manifest.settings;

  // What Compose variables and a system recipe's gate read: the settings declared, and which boolean defaults off.
  expect(Object.keys(settingProperties(declared))).toEqual(["port", "account", "system", "enabled", "sources"]);
  expect(["system", "enabled", "port", "absent"].map(name => defaultOffSetting(declared, name))).toEqual([true, false, false, false]);

  select({ notes: "{extra: 1, sources: [{repo: 1}]}", bare: "{x: 1}", json: undefined });
  expect((await inventory()).invalidSettings.map(({ packages, message }) => `${packages}: ${message}`)).toEqual([
    "notes: packages.notes.settings.extra: the package declares no such setting; remove it from office.yaml",
    "notes: packages.notes.settings.account: is required; add it to office.yaml",
    "notes: packages.notes.settings.sources.0.repo: Expected string",
    "bare: packages.bare.settings.x: the package declares no such setting; remove it from office.yaml",
    "json: packages/json/office.ts: settings: must be a Schema.Struct from effect",
  ]);
});

const items = 'const items = Registry.define({ id: "provider.items", schema: Schema.Struct({ name: Schema.String, step: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2))) }), key: entry => entry.name });';

test("a registry decodes and freezes what packages add, and an integration adds as its package", async () => {
  pkg("provider", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("modern", definitionText(`{
    settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("from settings"))) }),
    setup: Effect.fn("modern.setup")(function* (ctx) {
      yield* items.add(ctx, { name: "a" });
    }),
  }`, items), { "@office/provider": "./adapter.ts" });
  write("packages/modern/adapter.ts", `import { Effect, Schema } from "effect";\nimport { Package, Registry } from "@office/sdk";\n${items}\nexport default Package.integration()({ setup: ctx => items.add(ctx, { name: ctx.settings.label }) });\n`);
  pkg("old", definitionText('{ setup: ctx => items.add(ctx, { name: "c" }) }', items));
  select({ provider: undefined, modern: undefined, old: undefined });

  const { failures, parsed } = await gather();

  expect(failures).toEqual([]);
  expect(parsed.problems).toEqual([]);
  const read = (id: string) => readEntries(parsed.entries, { id }).map(({ value, owner }) => ({ value, owner, frozen: Object.isFrozen(value) }));

  expect(read("provider.items")).toEqual([
    { value: { name: "a", step: 2 }, owner: "modern", frozen: true },
    { value: { name: "from settings", step: 2 }, owner: "modern", frozen: true },
    { value: { name: "c", step: 2 }, owner: "old", frozen: true },
  ]);
});

test("an entry its Effect registry's schema refuses fails its package, named with the registry and its key", async () => {
  pkg("provider", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("extra", definitionText('{ setup: ctx => items.add(ctx, { name: "x", other: true }) }', items));
  pkg("wrong", definitionText("{ setup: ctx => items.add(ctx, { name: 7 }) }", items));
  pkg("missing", definitionText("{ setup: ctx => items.add(ctx, { step: 1 }) }", items));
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
  pkg("thief", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("needy", definitionText('{ setup: Effect.fn("needy.setup")(function* (ctx) { if (ctx.providers.selected("executor")) return; yield* ctx.providers.require("executor", "needy\'s apps"); }) }'));
  select({ thief: undefined, needy: undefined });

  expect((await gather()).failures).toEqual([
    "thief: invalid or duplicate registry provider.items",
    "needy: needy's apps needs package executor, which office.yaml doesn't select; add executor to office.yaml, or turn it off",
  ]);
});

const hint = "each needs yield* to take effect";

test("a setup that builds an add and never yields it fails its package, naming the registry and the entry; so does an integration's", async () => {
  pkg("provider", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("forgot", definitionText('{ setup: Effect.fn("forgot.setup")(function* (ctx) { items.add(ctx, { name: "lost" }); yield* items.add(ctx, { name: "kept" }); }) }', items));
  pkg("adapted", definitionText("{}"), { "@office/provider": "./adapter.ts" });
  write("packages/adapted/adapter.ts", `import { Effect, Schema } from "effect";\nimport { Package, Registry } from "@office/sdk";\n${items}\nexport default Package.integration()({ setup: ctx => Effect.sync(() => { items.add(ctx, { name: "dropped" }); }) });\n`);
  select({ provider: undefined, forgot: undefined, adapted: undefined });

  const { failures, parsed } = await gather();

  expect(failures).toEqual([
    `forgot: its setup built Effects it never ran: add to provider.items (lost); ${hint}`,
    `adapted: integration @office/provider (adapter.ts): its setup failed: it built Effects it never ran: add to provider.items (dropped); ${hint}`,
  ]);
  // A package whose setup failed adds nothing, even what it did yield.
  expect(readEntries(parsed.entries, { id: "provider.items" })).toEqual([]);
});

test("every Effect a setup leaves unrun is named, in the order it was built", async () => {
  pkg("provider", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("several", definitionText(`{ setup: ctx => Effect.sync(() => {
    items.add(ctx, { name: "first" });
    ctx.registry(Registry.define({ id: "several.own", schema: Schema.Struct({ name: Schema.String }) }));
    ctx.providers.require("executor", "several's apps");
    items.add(ctx, { step: 1 });
  }) }`, items));
  select({ provider: undefined, several: undefined });

  expect((await gather()).failures).toEqual([`several: its setup built Effects it never ran: add to provider.items (first), registry several.own, providers.require executor, add to provider.items; ${hint}`]);
});

test("a setup that yields everything it builds, and one built in a branch it didn't take, pass", async () => {
  pkg("provider", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("careful", definitionText(`{
    settings: Schema.Struct({ extra: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))) }),
    setup: Effect.fn("careful.setup")(function* (ctx) {
      yield* ctx.registry(Registry.define({ id: "careful.own", schema: Schema.Struct({ name: Schema.String }) }));
      if (ctx.providers.selected("executor")) yield* ctx.providers.require("executor", "careful's apps");
      if (ctx.settings.extra) items.add(ctx, { name: "extra" });
      yield* items.add(ctx, { name: "careful" });
    }),
  }`, items));
  select({ provider: undefined, careful: undefined });

  const { failures, parsed } = await gather();

  expect(failures).toEqual([]);
  expect(readEntries(parsed.entries, { id: "provider.items" }).map(({ value, owner }) => [owner, value])).toEqual([["careful", { name: "careful", step: 2 }]]);
});

test("an add yielded twice ran, so it isn't reported; it adds its entry twice", async () => {
  pkg("provider", definitionText("{ setup: ctx => ctx.registry(items) }", items));
  pkg("twice", definitionText('{ setup: Effect.fn("twice.setup")(function* (ctx) { const add = items.add(ctx, { name: "again" }); yield* add; yield* add; }) }', items));
  select({ provider: undefined, twice: undefined });

  const { failures, setUp } = await gather();

  expect(failures).toEqual([]);
  expect(setUp.find(item => item.name === "twice")?.registered.additions).toEqual([{ id: "provider.items", value: { name: "again" } }, { id: "provider.items", value: { name: "again" } }]);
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
  fullSync: ({ verbose }) => Effect.succeed([
    { item: "notes/one", run: output => Effect.sync(() => { output("verbose " + verbose); return { ok: true, summary: "done" }; }) },
    { item: "notes/two", run: () => Effect.fail(new PackageError({ message: "item failed" })) },
  ]),
}`;

const office = { dir: "", name: "t", mode: "host" as const, launcher: "office" };

/** A full sync's items as the loader gives them: each `run` a Called. */
const Items = Schema.Array(Schema.Struct({ item: Schema.String, run: Schema.declare((value: unknown): value is (output: (line: string) => void) => Called => typeof value === "function") }));
const entries = () => [];
const machineData = "/no-such-state/data/notes";

test("lifecycle functions run as Effects with the platform services, and get each capability office builds as an Effect", async () => {
  pkg("notes", definitionText(lifecycle));
  select({ notes: "{label: edited}" });
  const { manifest: definition, settings: decoded } = await manifest();
  const inputs = { office: { ...office, dir }, machineData, entries, settings: decoded };
  const excluded: Array<string> = [];
  const timers = { set: () => Effect.succeed(["set tick"]), clear: () => Effect.succeed(["cleared"]), status: () => Effect.succeed([]) };
  const updateExcluded = (change: { add?: ReadonlyArray<string> }) => Effect.succeed((change.add ?? []).map(path => `excluded ${path}`));
  const request = () => Effect.fail(new ExecutorRequestError({ message: "GET /api/missing: HTTP 404", status: 404 }));
  const executor = { request, opencode: { url: "", directory: "" }, linkOpenCode: () => Effect.die("unused") };

  expect(await run(packageLines("notes", "sync", () => definition.sync?.({ ...inputs, exclude: paths => Effect.sync(() => { excluded.push(...paths); }), updateExcluded })))).toEqual({ ok: true, lines: ["package notes: wrote notes/label.txt", "package notes: spawned"] });
  expect(readFileSync(join(dir, "notes/label.txt"), "utf8")).toBe("edited");
  expect(excluded).toEqual(["notes/label.txt"]);

  expect(await run(packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers }, executor, toolPostinstallFailed: () => false, updateExcluded })))).toEqual({ ok: true, lines: ["package notes: set tick", "package notes: excluded notes/", "package notes: postinstall failed: false"] });
  // A capability that fails fails the function, with its message.
  const refused = { ...timers, set: () => Effect.fail(new PackageError({ message: "host timers refused" })) };

  expect(await run(packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers: refused }, updateExcluded })))).toEqual({ ok: false, problem: "package notes: its up failed: host timers refused" });
  expect(await run(packageLines("notes", "down", () => definition.down?.({ office: inputs.office, machineData, settings: decoded, host: { timers } })))).toEqual({ ok: true, lines: ["package notes: cleared"] });

  // Executor's error status reaches the package on its typed error.
  expect(await run(definition.check?.({ ...inputs, host: { timers }, executor }) ?? Effect.void)).toEqual([{ level: "warning", message: "0 timers; Executor answered 404" }]);

  const output: Array<string> = [];
  const items = Schema.decodeUnknownSync(Items)(await run(definition.fullSync?.({ office: inputs.office, machineData, settings: decoded, verbose: true }) ?? Effect.succeed([])));

  expect(items.map(item => item.item)).toEqual(["notes/one", "notes/two"]);
  expect(await run(items[0].run(line => output.push(line)))).toEqual({ ok: true, summary: "done" });
  expect(output).toEqual(["verbose true"]);
  expect((await failureOf(items[1].run(() => {}))).message).toBe("item failed");
});

test("a function that returns something other than an Effect fails naming that, and an Effect needing a service office doesn't provide fails naming the service", async () => {
  pkg("notes", definitionText('{ sync: () => ["not an Effect"], up: () => Effect.gen(function* () { yield* Terminal.Terminal; return []; }) }', 'import { Terminal } from "effect";'));
  select({ notes: undefined });
  const { manifest: definition } = await manifest();
  const inputs = { office: { ...office, dir }, machineData, entries, settings: {}, updateExcluded: () => Effect.succeed([]) };
  const timers = { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) };

  expect(await run(packageLines("notes", "sync", () => definition.sync?.({ ...inputs, exclude: () => Effect.void })))).toEqual({ ok: false, problem: "package notes: its sync failed: it returned something other than an Effect" });
  expect(await run(packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers } })))).toEqual({ ok: false, problem: "package notes: its up failed: Service not found: effect/Terminal" });
});

test("each function, a command's handler and a full-sync item's run are read once and called with their own object as this, however often a getter would answer anew", async () => {
  pkg("notes", definitionText(`(() => {
    const reads = { sync: 0, result: 0, item: 0 };
    const self = {
      get sync() {
        const n = ++reads.sync;

        return function () { return Effect.succeed([\`sync \${n} of \${reads.sync}\`, \`this \${this === self}\`]); };
      },
      commands: {
        "notes go": {
          summary: "Go",
          get result() {
            const n = ++reads.result;
            const command = this;

            return function () { return Effect.succeed(\`result \${n} of \${reads.result}, this \${this === command}\`); };
          },
        },
      },
      fullSync() {
        const item = {
          item: "notes/one",
          get run() {
            const n = ++reads.item;

            return function () { return Effect.succeed({ ok: true, summary: \`item \${n} of \${reads.item}, this \${this === item}\` }); };
          },
        };

        return Effect.succeed([item]);
      },
    };

    return self;
  })()`));
  select({ notes: undefined });
  const { manifest: definition } = await manifest();
  const inputs = { office: { ...office, dir }, machineData, entries, settings: {}, updateExcluded: () => Effect.succeed([]) };
  const sync = () => run(definition.sync?.({ ...inputs, exclude: () => Effect.void }) ?? Effect.void);
  const result = () => run(definition.commands["notes go"].result?.({ ...inputs, args: [], replaceSetting: () => Effect.succeed({}) }) ?? Effect.void);

  expect([await sync(), await sync()]).toEqual([["sync 1 of 1", "this true"], ["sync 1 of 1", "this true"]]);
  expect([await result(), await result()]).toEqual(["result 1 of 1, this true", "result 1 of 1, this true"]);

  const [item] = Schema.decodeUnknownSync(Items)(await run(definition.fullSync?.({ office: inputs.office, machineData, settings: {}, verbose: false }) ?? Effect.succeed([])));

  expect([await run(item.run(() => {})), await run(item.run(() => {}))]).toEqual([{ ok: true, summary: "item 1 of 1, this true" }, { ok: true, summary: "item 1 of 1, this true" }]);
});

test("a process package code starts that ignores SIGTERM is killed 2 seconds after its scope closes, or after the grace it names", async () => {
  const own = hangingCommand(dir, { name: "own", ignoreTerm: true });
  const plain = hangingCommand(dir, { name: "plain", ignoreTerm: true });
  const hold = (script: string, options = "") => `Effect.scoped(Effect.flatMap(ChildProcess.make(${JSON.stringify(script)}, [], { stdin: "ignore"${options} }), child => child.exitCode))`;

  pkg("notes", definitionText(`{ sync: () => ${hold(own.script, ', forceKillAfter: "100 millis"')}, down: () => ${hold(plain.script)} }`));
  select({ notes: undefined });
  const { manifest: definition } = await manifest();
  const inputs = { office: { ...office, dir }, machineData, entries, settings: {} };

  /** Milliseconds from interrupting `called` once its child runs until it has stopped. */
  const stopping = (called: Called<unknown> | undefined, helper: ReturnType<typeof hangingCommand>) => run(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(called ?? Effect.void);

    yield* Effect.promise(() => helper.started);
    const interrupted = performance.now();
    yield* Fiber.interrupt(fiber);

    return performance.now() - interrupted;
  }));

  try {
    expect(await stopping(definition.sync?.({ ...inputs, exclude: () => Effect.void, updateExcluded: () => Effect.succeed([]) }), own)).toBeLessThan(1500);
    expect(await own.exitedWithin(1000)).toBe(true);
    expect(await stopping(definition.down?.({ office: inputs.office, machineData, settings: {}, host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } } }), plain)).toBeGreaterThanOrEqual(2000);
    expect(await plain.exitedWithin(1000)).toBe(true);
  } finally {
    await own.cleanup();
    await plain.cleanup();
  }
});

test("a command's result and run are Effects: a typed failure, or any failure with a message, fails the command with that message; replaceSetting gives the settings as they now read", async () => {
  recordRequiredBuiltins(dir);
  pkg("notes", definitionText(`{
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

  expect(await failureOf(dispatchCommand({ dir }, ["notes", "list"]))).toMatchObject({ _tag: "OfficeError", message: "no sources; add one to office.yaml" });
  expect(await failureOf(dispatchCommand({ dir }, ["notes", "plain"]))).toMatchObject({ _tag: "OfficeError", message: "plain failure" });

  const printed: Array<string> = [];
  const log = console.log;

  console.log = (...parts: Array<string>) => printed.push(parts.join(" "));

  try {
    expect(await run(dispatchCommand({ dir }, ["notes", "relabel", "second"]))).toEqual({ found: true });
  } finally {
    console.log = log;
  }

  expect(printed).toEqual(["label second"]);
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toContain("settings: {label: second}");

  select({ notes: "{sources: [a, b]}" });
  const { manifest: definition, settings: decoded } = await manifest();

  expect(await run(definition.commands["notes list"].result?.({ office: { ...office, dir }, machineData, entries, settings: decoded, args: [], replaceSetting: () => Effect.succeed(decoded), updateExcluded: () => Effect.succeed([]) }) ?? Effect.void)).toBe("a\nb");
});
