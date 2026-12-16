// A definition as the loader runs it: settings decoded with its Schema.Struct, registries decoding
// with their Effect Schema, lifecycle functions, commands and capabilities as Effects, and a setup
// that builds one of its Effects and never runs it fails.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { declarations } from "./declarations.fixture.ts";
import { dispatchGathered } from "../../../../src/direct-commands.ts";
import { resolveSelected } from "../../../../src/commands/refresh.ts";
import { requireResolutions } from "../../../../src/resolutions.ts";
import { silentStage } from "../../../../src/report/index.ts";
import { parseEntries, problemLines, readEntries } from "../../../../src/gather.ts";
import { packageLines } from "../../../../src/lifecycle-inputs.ts";
import { defaultOffSetting, settingProperties } from "../../../../src/loader/sources/manifest-schema.ts";
import { OfficeError } from "../../../../src/office.ts";
import { capturingLog, run, failureOf, expectOfficeError } from "../../../support/effect.ts";
import { hangingCommand } from "../../../support/hanging.ts";
import { PackageError } from "../../../../sdk/index.ts";
import { Effect, Fiber, Schema } from "effect";
import type { Called } from "../../../../src/loader/sources/manifest-schema.ts";
import { fakeMachine } from "../../../support/host-machine.ts";

async function gather(p: ReturnType<typeof declarations>) {
  const { setUp, failures } = await p.register();
  return {
    failures: failures.map(({ name, cause }) => `${name}: ${cause instanceof Error ? cause.message : String(cause)}`),
    setUp, parsed: parseEntries(setUp),
  };
}

async function notes(p: ReturnType<typeof declarations>) {
  const item = (await p.inventory()).installed.find(pkg => pkg.entry.name === "notes");
  if (!item) {
    throw new Error("notes missing");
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

test("decoded defaults preserve the declared Compose variables and default-off recipe gates", async () => {
  using p = declarations();
  p.pkg("notes", `{ settings: ${settings} }`);
  p.pkg("bare", "{}");
  p.select({ name: "notes", settings: { account: "me" } }, "bare");
  const { installed } = await p.inventory();
  const item = installed.find(pkg => pkg.entry.name === "notes");
  expect(item?.settings).toEqual({ port: 4566, account: "me", system: false, enabled: true, sources: [] });
  expect(installed.at(-1)?.settings).toEqual({});
  const declared = item?.manifest.settings;
  if (!declared) {
    throw new Error("settings missing");
  }
  expect(Object.keys(settingProperties(declared))).toEqual(["port", "account", "system", "enabled", "sources"]);
  expect(["system", "enabled", "port", "absent"].map(name => defaultOffSetting(declared, name))).toEqual([true, false, false, false]);

  p.select({ name: "notes", settings: { extra: 1, sources: [{ repo: 1 }] } });
  const error = await failureOf(p.gather);
  expectOfficeError(error, "account");
  for (const field of ["extra", "sources", "repo"]) {
    expect(error.message).toContain(field);
  }
});

const items = 'const items = Registry.define({ id: "provider.items", schema: Schema.Struct({ name: Schema.String, step: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2))) }), key: entry => entry.name });';

test("requireResolved reads another package's registry contribution", async () => {
  using p = declarations();
  p.pkg("provider", `{ setup: ctx => ctx.registry(items),
    requireResolved: ({ entries }) => Console.log(entries(items)[0].value.name),
  }`, items);
  p.pkg("other", '{ setup: ctx => items.add(ctx, { name: "required" }) }', items);
  p.select("provider", "other");
  const { office, gather } = await run(p.gather);
  const lines: Array<string> = [];
  await run(capturingLog(requireResolutions(office, gather, "up"), lines));
  expect(lines).toEqual(["required"]);
});

test("a registry decodes and freezes what packages add, and an integration adds as its package", async () => {
  using p = declarations();
  p.pkg("provider", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("modern", `{
    settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("from settings"))) }),
    setup: Effect.fn("modern.setup")(function* (ctx) {
      yield* items.add(ctx, { name: "a" });
    }),
  }`, items, { provider: "./adapter.ts" });
  p.write("packages/modern/adapter.ts", `import { Effect, Schema } from "effect";\nimport { Package, Registry } from "@office/core/sdk";\n${items}\nexport default Package.integration()({ setup: ctx => items.add(ctx, { name: ctx.settings.label }) });\n`);
  p.pkg("old", '{ setup: ctx => items.add(ctx, { name: "c" }) }', items);
  p.select("provider", "modern", "old");

  const { failures, parsed } = await gather(p);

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
  using p = declarations();
  p.pkg("provider", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("extra", '{ setup: ctx => items.add(ctx, { name: "x", other: true }) }', items);
  p.pkg("wrong", "{ setup: ctx => items.add(ctx, { name: 7 }) }", items);
  p.pkg("missing", "{ setup: ctx => items.add(ctx, { step: 1 }) }", items);
  p.select("provider", "extra", "wrong", "missing");

  const { failures, parsed } = await gather(p);

  expect(failures).toEqual([]);
  expect(problemLines(parsed.problems)).toEqual([
    "package extra: provider.items x: other is not declared",
    "package wrong: provider.items: name: Expected string",
    "package missing: provider.items: name is required",
  ]);
});

test("a setup's capabilities are Effects: registering a registry another package owns and requiring an unselected provider fail it with their message", async () => {
  using p = declarations();
  p.pkg("thief", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("needy", '{ setup: Effect.fn("needy.setup")(function* (ctx) { if (ctx.providers.selected("bridge")) return; yield* ctx.providers.require("bridge", "needy\'s apps"); }) }');
  p.select("thief", "needy");

  expect((await gather(p)).failures).toEqual([
    "thief: invalid or duplicate registry provider.items",
    "needy: needy's apps needs package bridge, which office.ts doesn't select; add bridge to office.ts, or turn it off",
  ]);
});

const hint = "each needs yield* to take effect";

test("a setup that builds an add and never yields it fails its package, naming the registry and the entry; so does an integration's", async () => {
  using p = declarations();
  p.pkg("provider", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("forgot", '{ setup: Effect.fn("forgot.setup")(function* (ctx) { items.add(ctx, { name: "lost" }); yield* items.add(ctx, { name: "kept" }); }) }', items);
  p.pkg("adapted", "{}", "", { provider: "./adapter.ts" });
  p.write("packages/adapted/adapter.ts", `import { Effect, Schema } from "effect";\nimport { Package, Registry } from "@office/core/sdk";\n${items}\nexport default Package.integration()({ setup: ctx => Effect.sync(() => { items.add(ctx, { name: "dropped" }); }) });\n`);
  p.select("provider", "forgot", "adapted");

  const { failures, parsed } = await gather(p);

  expect(failures).toEqual([
    `forgot: its setup built Effects it never ran: add to provider.items (lost); ${hint}`,
    expect.stringContaining(`provider (./adapter.ts): its setup failed: it built Effects it never ran: add to provider.items (dropped); ${hint}`),
  ]);
  expect(failures[1]).toStartWith("adapted: integration ");
  // A package whose setup failed adds nothing, even what it did yield.
  expect(readEntries(parsed.entries, { id: "provider.items" })).toEqual([]);
});

test("every Effect a setup leaves unrun is named, in the order it was built", async () => {
  using p = declarations();
  p.pkg("provider", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("several", `{ setup: ctx => Effect.sync(() => {
    items.add(ctx, { name: "first" });
    ctx.registry(Registry.define({ id: "several.own", schema: Schema.Struct({ name: Schema.String }) }));
    ctx.providers.require("bridge", "several's apps");
    items.add(ctx, { step: 1 });
  }) }`, items);
  p.select("provider", "several");

  expect((await gather(p)).failures).toEqual([`several: its setup built Effects it never ran: add to provider.items (first), registry several.own, providers.require bridge, add to provider.items; ${hint}`]);
});

test("a setup that yields everything it builds, and one built in a branch it didn't take, pass", async () => {
  using p = declarations();
  p.pkg("provider", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("careful", `{
    settings: Schema.Struct({ extra: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))) }),
    setup: Effect.fn("careful.setup")(function* (ctx) {
      yield* ctx.registry(Registry.define({ id: "careful.own", schema: Schema.Struct({ name: Schema.String }) }));
      if (ctx.providers.selected("bridge")) yield* ctx.providers.require("bridge", "careful's apps");
      if (ctx.settings.extra) items.add(ctx, { name: "extra" });
      yield* items.add(ctx, { name: "careful" });
    }),
  }`, items);
  p.select("provider", "careful");

  const { failures, parsed } = await gather(p);

  expect(failures).toEqual([]);
  expect(readEntries(parsed.entries, { id: "provider.items" }).map(({ value, owner }) => [owner, value])).toEqual([["careful", { name: "careful", step: 2 }]]);
});

test("an add yielded twice ran, so it isn't reported; it adds its entry twice", async () => {
  using p = declarations();
  p.pkg("provider", "{ setup: ctx => ctx.registry(items) }", items);
  p.pkg("twice", '{ setup: Effect.fn("twice.setup")(function* (ctx) { const add = items.add(ctx, { name: "again" }); yield* add; yield* add; }) }', items);
  p.select("provider", "twice");

  const { failures, setUp } = await gather(p);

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
  check: Effect.fn("notes.check")(function* ({ host }) {
    const timers = yield* host.timers.status();

    return [{ level: "warning", message: timers.length + " timers" }];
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
const excludedLines = (change: { add?: ReadonlyArray<string> }) => Effect.succeed((change.add ?? []).map(path => `excluded ${path}`));

test("lifecycle functions run as Effects with the platform services, and get each capability office builds as an Effect", async () => {
  using p = declarations();
  p.pkg("notes", lifecycle);
  p.select({ name: "notes", settings: { label: "edited" } });
  const { manifest: definition, settings: decoded } = await notes(p);
  const inputs = { office: { ...office, dir: p.dir }, machineData, entries, settings: decoded };
  const excluded: Array<string> = [];
  const timers = { set: () => Effect.succeed(["set tick"]), clear: () => Effect.succeed(["cleared"]), status: () => Effect.succeed([]) };

  expect(await run(packageLines("notes", "sync", () => definition.sync?.({ ...inputs, exclude: paths => Effect.sync(() => { excluded.push(...paths); }), updateExcluded: excludedLines })))).toEqual({ ok: true, lines: ["package notes: wrote notes/label.txt", "package notes: spawned"] });
  expect(readFileSync(join(p.dir, "notes/label.txt"), "utf8")).toBe("edited");
  expect(excluded).toEqual(["notes/label.txt"]);

  expect(await run(packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers }, machine: fakeMachine(), toolPostinstallFailed: () => false, updateExcluded: excludedLines })))).toEqual({ ok: true, lines: ["package notes: set tick", "package notes: excluded notes/", "package notes: postinstall failed: false"] });
  // A capability that fails fails the function, with its message.
  const refused = { ...timers, set: () => Effect.fail(new PackageError({ message: "host timers refused" })) };

  expect(await run(packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers: refused }, machine: fakeMachine(), updateExcluded: excludedLines })))).toEqual({ ok: false, problem: "package notes: its up failed: host timers refused" });
  expect(await run(packageLines("notes", "down", () => definition.down?.({ office: inputs.office, machineData, settings: decoded, host: { timers } })))).toEqual({ ok: true, lines: ["package notes: cleared"] });

  expect(await run(definition.check?.({ ...inputs, host: { timers }, machine: fakeMachine() }) ?? Effect.void)).toEqual([{ level: "warning", message: "0 timers" }]);

  const output: Array<string> = [];
  const items = Schema.decodeUnknownSync(Items)(await run(definition.fullSync?.({ office: inputs.office, machineData, settings: decoded, verbose: true }) ?? Effect.succeed([])));

  expect(items.map(item => item.item)).toEqual(["notes/one", "notes/two"]);
  expect(await run(items[0].run(line => output.push(line)))).toEqual({ ok: true, summary: "done" });
  expect(output).toEqual(["verbose true"]);
  expect((await failureOf(items[1].run(() => {}))).message).toBe("item failed");
});

test("prepareSync requires a publish function", async () => {
  using p = declarations();
  p.pkg("notes", "{ prepareSync: () => Effect.succeed({}) }");
  p.select("notes");
  const { manifest } = await notes(p);
  const inputs = { office, machineData, entries, settings: {}, stagingDir: p.dir, resolutionKey: "candidate" };
  expect((await failureOf(manifest.prepareSync!(inputs))).message).toBe("expected a publish function");
});

test("a function that returns something other than an Effect fails naming that, and an Effect needing a service office doesn't provide fails naming the service", async () => {
  using p = declarations();
  p.pkg("notes", '{ sync: () => ["not an Effect"], up: () => Effect.gen(function* () { yield* Terminal.Terminal; return []; }) }', 'import { Terminal } from "effect";');
  p.select("notes");
  const { manifest: definition } = await notes(p);
  const inputs = { office: { ...office, dir: p.dir }, machineData, entries, settings: {}, updateExcluded: () => Effect.succeed([]) };
  const timers = { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) };

  expect(await run(packageLines("notes", "sync", () => definition.sync?.({ ...inputs, exclude: () => Effect.void })))).toEqual({ ok: false, problem: "package notes: its sync failed: it returned something other than an Effect" });
  expect(await run(packageLines("notes", "up", () => definition.up?.({ ...inputs, host: { timers }, machine: fakeMachine() })))).toEqual({ ok: false, problem: "package notes: its up failed: Service not found: effect/Terminal" });
});

test("each function, a command's handler and a full-sync item's run are read once and called with their own object as this, however often a getter would answer anew", async () => {
  using p = declarations();
  p.pkg("notes", `(() => {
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
  })()`);
  p.select("notes");
  const { manifest: definition } = await notes(p);
  const inputs = { office: { ...office, dir: p.dir }, machineData, entries, settings: {}, updateExcluded: () => Effect.succeed([]) };
  const sync = () => run(definition.sync?.({ ...inputs, exclude: () => Effect.void }) ?? Effect.void);
  const result = () => run(definition.commands["notes go"].result?.({ ...inputs, args: [] }) ?? Effect.void);

  expect([await sync(), await sync()]).toEqual([["sync 1 of 1", "this true"], ["sync 1 of 1", "this true"]]);
  expect([await result(), await result()]).toEqual(["result 1 of 1, this true", "result 1 of 1, this true"]);

  const [item] = Schema.decodeUnknownSync(Items)(await run(definition.fullSync?.({ office: inputs.office, machineData, settings: {}, verbose: false }) ?? Effect.succeed([])));

  expect([await run(item.run(() => {})), await run(item.run(() => {}))]).toEqual([{ ok: true, summary: "item 1 of 1, this true" }, { ok: true, summary: "item 1 of 1, this true" }]);
});

const heldChild = (script: string, options = "") => `Effect.scoped(Effect.flatMap(ChildProcess.make(${JSON.stringify(script)}, [], { stdin: "ignore"${options} }), child => child.exitCode))`;

/** Milliseconds from interrupting `called` once its child runs until it has stopped. */
const stopping = (called: Called<unknown> | undefined, helper: ReturnType<typeof hangingCommand>) => run(Effect.gen(function* () {
  const fiber = yield* Effect.forkChild(called ?? Effect.void);

  yield* Effect.promise(() => helper.started);
  const interrupted = performance.now();
  yield* Fiber.interrupt(fiber);

  return performance.now() - interrupted;
}));

test("a process package code starts that ignores SIGTERM is killed 2 seconds after its scope closes, or after the grace it names", async () => {
  using p = declarations();
  const own = hangingCommand(p.dir, { name: "own", ignoreTerm: true });
  const plain = hangingCommand(p.dir, { name: "plain", ignoreTerm: true });

  p.pkg("notes", `{ sync: () => ${heldChild(own.script, ', forceKillAfter: "100 millis"')}, down: () => ${heldChild(plain.script)} }`);
  p.select("notes");
  const { manifest: definition } = await notes(p);
  const inputs = { office: { ...office, dir: p.dir }, machineData, entries, settings: {} };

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

test("refresh resolves selected packages in order, retains earlier progress and stops at the first failed hook", async () => {
  using p = declarations();
  p.pkg("first", `{
    settings: Schema.Struct({ label: Schema.String }),
    resolve: ({ office, settings }) => Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(office.dir + "/pin", settings.label);
    }),
    requireResolved: ({ office, phase }) => Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(office.dir + "/pin"))) return yield* new PackageError({ message: phase + " needs pin" });
    }),
  }`);
  p.pkg("second", '{ resolve: () => Effect.fail({ message: "remote missing" }) }');
  p.pkg("last", '{ resolve: () => Console.log("should not run") }');
  p.select({ name: "first", settings: { label: "chosen" } }, "second", "last");

  const { office, gather: gathered } = await run(p.gather);
  const lines: Array<string> = [];

  expect(await failureOf(requireResolutions(office, gathered, "sync"))).toEqual(new OfficeError({ message: "package first: sync needs pin" }));
  expect(await failureOf(capturingLog(resolveSelected(office, gathered, silentStage), lines))).toEqual(new OfficeError({ message: "package second: resolve failed: remote missing" }));
  expect(lines).toEqual([]);
  expect(readFileSync(join(p.dir, "pin"), "utf8")).toBe("chosen");
  await run(requireResolutions(office, gathered, "sync"));
});

test("a command's result and run are Effects: a typed failure, or any failure with a message, fails the command with that message", async () => {
  using p = declarations();
  p.pkg("notes", `{
    settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("plain"))), sources: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))) }),
    commands: {
      "notes list": { summary: "List", result: Effect.fn("notes.list")(function* ({ settings }) {
        if (settings.sources.length === 0) return yield* new PackageError({ message: "no sources; add one to office.ts" });

        return settings.sources.join("\\n");
      }) },
      "notes plain": { summary: "Fails with a plain object", result: () => Effect.fail({ message: "plain failure" }) },
      "notes show": { summary: "Show", run: ({ args, settings }) => Console.log(args[0] + " " + settings.label) },
    },
  }`);
  p.select({ name: "notes", settings: { label: "first" } });

  const project = await run(p.gather);
  const dispatch = (words: Array<string>) => dispatchGathered(project.office, project.gather, words, Effect.void);
  expect(await failureOf(dispatch(["notes", "list"]))).toEqual(new OfficeError({ message: "no sources; add one to office.ts" }));
  expect(await failureOf(dispatch(["notes", "plain"]))).toEqual(new OfficeError({ message: "plain failure" }));

  const printed: Array<string> = [];

  expect(await run(capturingLog(dispatch(["notes", "show", "label"]), printed))).toEqual({ found: true });

  expect(printed).toEqual(["label first"]);

  p.select({ name: "notes", settings: { sources: ["a", "b"] } });
  const { manifest: definition, settings: decoded } = await notes(p);

  expect(await run(definition.commands["notes list"].result?.({ office: { ...office, dir: p.dir }, machineData, entries, settings: decoded, args: [], updateExcluded: () => Effect.succeed([]) }) ?? Effect.void)).toBe("a\nb");
});
