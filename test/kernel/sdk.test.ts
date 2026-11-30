// The SDK on disk as sync writes it, and `ctx.settings` typed from a definition's Schema.Struct,
// checked by tsc against that copy with the office template's compiler settings.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeSdk } from "../../src/loader/installed/links.ts";
import { toolPath } from "../../src/tool.ts";
import { run } from "../support/effect.ts";

let office: string;

beforeEach(() => { office = mkdtempSync(join(tmpdir(), "office-sdk-types-")); });

afterEach(() => { rmSync(office, { recursive: true, force: true }); });

// Each @ts-expect-error must meet an error, and every other line must check: tsc fails otherwise.
// Settings are typed from the definition's Schema.Struct, and every function and capability returns
// an Effect run with office's platform services.
const definition = `import { Effect, FileSystem, Schema, Terminal } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Package, PackageError, Registry } from "@office/sdk";

const Render = Schema.declare((value: unknown): value is (count: number) => string => typeof value === "function");

export const items = Registry.define({
  id: "typed.items",
  schema: Schema.Struct({ name: Schema.String, step: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2))), render: Schema.optionalKey(Render) }),
  key: entry => entry.name,
});

export const seeds = Registry.define({ id: "seeds", schema: Schema.Struct({ destination: Schema.String, text: Schema.String }) });

const definition = Package.define({
  settings: Schema.Struct({
    enable: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    sources: Schema.Array(Schema.Struct({ repo: Schema.String, ref: Schema.optionalKey(Schema.String) })).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  }),
  commands: {
    "typed list": {
      summary: "List the sources",
      result: Effect.fn("typed.list")(function* ({ settings }) {
        if (settings.sources.length === 0) return yield* new PackageError({ message: "no sources; add one to office.yaml" });
        const enabled: boolean = settings.enable;
        // @ts-expect-error a misspelled setting
        void settings.enabel;

        return settings.sources.map(source => source.repo).join(String(enabled));
      }),
    },
    "typed say": { summary: "Say", run: ({ args, replaceSetting }) => Effect.flatMap(replaceSetting(["enable"], false), settings => Effect.log(args.join(" "), settings.enable)) },
    // @ts-expect-error a result succeeds with text
    "typed count": { summary: "Count", result: () => Effect.succeed(7) },
    // @ts-expect-error a handler returns an Effect
    "typed plain": { summary: "Plain", result: () => "text" },
  },
  setup: Effect.fn("typed.setup")(function* (ctx) {
    yield* ctx.registry(items);
    // An entry is added before defaults, read after them.
    yield* items.add(ctx, { name: "a" });
    yield* seeds.add(ctx, { destination: "notes/README.md", text: "x" });
    yield* ctx.providers.require("executor", "typed's apps");
    const enabled: boolean = ctx.settings.enable;
    // @ts-expect-error a field the schema doesn't declare
    yield* items.add(ctx, { name: "b", other: 1 });

    void enabled;
  }),
  sync: Effect.fn("typed.sync")(function* ({ office, exclude, entries }) {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    yield* fs.makeDirectory(\`\${office.dir}/.office/typed\`, { recursive: true });
    yield* exclude([".office/typed/local.json"]);
    const step: number = entries(items)[0].value.step;
    const destinations: string[] = entries(seeds).map(each => each.value.destination);
    const out: string = yield* spawner.string(ChildProcess.make("true"));

    void [step, destinations, out];

    return ["typed: ready"];
  }),
  fullSync: ({ verbose }) => Effect.succeed([{ item: "typed", run: output => Effect.sync(() => { output(String(verbose)); return { ok: true as const }; }) }]),
  check: ({ host, executor }) => Effect.gen(function* () {
    const timers = yield* host.timers.status();
    const context = executor === undefined ? undefined : yield* executor.request("GET", "/api/context").pipe(Effect.map(answer => ({ name: JSON.stringify(answer) })), Effect.catchTag("ExecutorRequestError", error => Effect.succeed({ name: String(error.status) })));

    return [{ level: "warning" as const, message: \`\${timers.length} \${context?.name}\` }];
  }),
  up: ({ host, office, updateExcluded }) => Effect.flatMap(updateExcluded({ add: [".typed/"] }), () => host.timers.set([{ id: "tick", calendar: "daily", run: [office.name] }])),
  down: ({ host }) => host.timers.clear(),
  session: ({ settings }) => Effect.succeed(String(settings.enable)),
});

export default definition;

export const integration = Package.integration<typeof definition>()({
  setup: Effect.fn("typed.integration")(function* (ctx) {
    const enabled: boolean = ctx.settings.enable;

    yield* items.add(ctx, { name: String(enabled) });
  }),
});

export const needsService = Package.define({
  // @ts-expect-error decoding settings can't need a service
  settings: Schema.Struct({ a: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.flatMap(FileSystem.FileSystem.asEffect(), () => Effect.succeed("x")))) }),
});

export const unprovided = Package.define({
  // @ts-expect-error office provides only the platform services
  sync: () => Effect.flatMap(Terminal.Terminal.asEffect(), () => Effect.succeed([])),
});

// \`down\` runs no setup, so it has no registries to read.
export const downOnly = Package.define({
  // @ts-expect-error down gets no entries
  down: ({ entries }) => Effect.sync(() => { void entries; }),
});

export const problems = Package.define({
  // @ts-expect-error a problem is a warning or a failure
  check: () => Effect.succeed([{ level: "info", message: "x" }]),
});

// A command has one handler: result succeeds with its text, run acts.
export const handlers = Package.define({
  commands: {
    "text show": { summary: "Show", result: ({ args }) => Effect.succeed(args.join(" ")) },
    // @ts-expect-error not both
    "text both": { summary: "Both", result: () => Effect.succeed(""), run: () => Effect.void },
    // @ts-expect-error nor neither
    "text none": { summary: "None" },
  },
});

// With no settings declared, there are none to read.
export const none = Package.define({
  setup: ctx => Effect.sync(() => {
    // @ts-expect-error no such setting
    void ctx.settings.anything;
  }),
  commands: {
    // @ts-expect-error nor in a command
    "none show": { summary: "Show", run: ({ settings }) => Effect.sync(() => { void settings.anything; }) },
  },
});
`;

test("sync writes the SDK's own source beside the package links: types for editors, a runtime entry that throws", async () => {
  await run(writeSdk(office));
  const written = join(office, "node_modules/@office/sdk");
  const files = readdirSync(written).sort();

  expect(files).toEqual(readdirSync(toolPath("sdk")).sort());

  for (const file of files) expect(readFileSync(join(written, file), "utf8")).toBe(readFileSync(toolPath(`sdk/${file}`), "utf8"));

  expect(JSON.parse(readFileSync(join(written, "package.json"), "utf8"))).toMatchObject({ name: "@office/sdk", exports: { ".": { types: "./index.ts", default: "./disk.js" } } });
  // Loaded by ordinary resolution instead of the executable's redirect, it says so.
  const loaded = Bun.spawnSync([process.execPath, "-e", 'await import("@office/sdk")'], { cwd: office });

  expect(loaded.exitCode).not.toBe(0);
  expect(loaded.stderr.toString()).toContain("@office/sdk was loaded from disk; the executable's SDK was not registered");
});

test("ctx.settings has each setting's type, with no annotation and no as const", async () => {
  await run(writeSdk(office));
  // An office installs effect for its editor and tsc, as the executable supplies it at run time.
  symlinkSync(toolPath("node_modules/effect"), join(office, "node_modules/effect"));
  copyFileSync(toolPath("template/office/tsconfig.json"), join(office, "tsconfig.json"));
  const file = join(office, "packages/typed/office.ts");

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, definition);
  const tsc = Bun.spawnSync([toolPath("node_modules/.bin/tsc"), "--noEmit", "-p", join(office, "tsconfig.json")], { cwd: office });

  expect(tsc.stdout.toString() + tsc.stderr.toString()).toBe("");
  expect(tsc.exitCode).toBe(0);
});
