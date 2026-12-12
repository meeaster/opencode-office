import { expect, expectTypeOf, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { Package, PackageError } from "../../../sdk/index.ts";
import { loadSelection, Office, withSlot } from "../../../sdk/selection.ts";
import type { Selection } from "../../../sdk/selection.ts";

const identity = { name: "studio", git: { credentials: "gh" } } as const;
const plain = Package.define({});
const Simple = Package.declare(import.meta.url, { id: "simple", description: "No settings" }, plain);
const Data = Package.declare(import.meta.url, { id: "data", description: "Decode inputs" }, Package.define({
  settings: Schema.Struct({
    item: Schema.Struct({ count: Schema.NumberFromString.check(Schema.isGreaterThan(0)) }),
    labels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(["default"]))),
  }),
}));
const Media = Office.preset("Media", () => Effect.gen(function* () {
  yield* withSlot("Media.simple", Simple());
}));

type Program = Effect.Effect<unknown, PackageError, Selection>;
interface Unchecked {
  data(...args: Array<unknown>): Program;
  define(identity: unknown, program: typeof Effect.void): ReturnType<typeof Office.define>;
}

const unchecked: Unchecked = { data: Data, define: Office.define };

function select(make: () => Program) {
  return loadSelection(async () => ({ default: Office.define(identity, Effect.asVoid(make())) }));
}

test("the schema controls call arity, encoded inputs and decoded results", () => {
  type Args = Parameters<typeof Data>;
  type Value = Effect.Success<ReturnType<typeof Data>>;
  expectTypeOf<Parameters<typeof Simple>>().toEqualTypeOf<[]>();
  expectTypeOf<[]>().not.toMatchTypeOf<Args>();
  expectTypeOf<[{ item: { count: number } }]>().not.toMatchTypeOf<Args>();
  expectTypeOf<Value["item"]["count"]>().toEqualTypeOf<number>();
  expectTypeOf<Value["labels"]>().toEqualTypeOf<ReadonlyArray<string>>();
});

test("one import, one execution, ordered immutable snapshots and no setup", async () => {
  const events: Array<string> = [];
  const Follow = Package.declare(import.meta.url, { id: "follow", description: "Uses decoded values" }, Package.define({
    settings: Schema.Struct({ limit: Schema.Number }),
    setup: ({ settings }) => Effect.sync(() => { events.push(`setup ${settings.limit}`); }),
  }));
  const input = { item: { count: "7" } };
  const result = await loadSelection(async () => {
    events.push("load");
    const call = Data(input);
    input.item.count = "8";
    return { default: Office.define(identity, Effect.gen(function* () {
      events.push("run");
      const value = yield* call;
      expect(Object.isFrozen(value.item)).toBe(true);
      expect(Object.isFrozen(value.labels)).toBe(true);
      yield* Follow({ limit: value.item.count });
      if (value.item.count > 7) {
        yield* Simple();
      }
    })) };
  });

  expect(events).toEqual(["load", "run"]);
  expect(result.identity).toEqual(identity);
  expect(Object.isFrozen(result.identity.git)).toBe(true);
  expect(result.packages.map(entry => entry.id)).toEqual(["data", "follow"]);
  const [first, second] = result.packages;
  expect(first.input).toEqual({ item: { count: "7" } });
  expect(first.settings).toEqual({ item: { count: 7 }, labels: ["default"] });
  expect(first.moduleURL).toBe(import.meta.url);
  expect(Object.isFrozen(first.input.item)).toBe(true);
  expect(second.input).toEqual({ limit: 7 });
});

test("rejects missing, extra, malformed and lossy inputs even through variables and caught errors", async () => {
  const valid = { item: { count: "4" } };
  for (const args of [
    [], [null], [undefined], [false], [[valid]], [valid, valid], [{ ...valid, extra: true }],
    [{ item: { count: "0" } }], [{ item: { count: "1", other: true } }],
    [{ ...valid, labels: [Infinity] }], [{ ...valid, labels: new Date() }],
  ]) {
    await rejects(select(() => Effect.ignore(unchecked.data(...args))), /data/);
  }
  const Empty = Package.declare(import.meta.url, { id: "empty", description: "Empty" }, Package.define({ settings: Schema.Struct({}) }));
  for (const call of [Simple, Empty]) {
    const uncheckedCall: (settings: unknown) => Program = call;
    await rejects(select(() => uncheckedCall({})), /takes no arguments/);
  }
  const Lossy = Package.declare(import.meta.url, { id: "lossy", description: "Bad default" }, Package.define({
    settings: Schema.Struct({ n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(Infinity))) }),
  }));
  await rejects(select(() => Lossy()), /decoded settings/);
});

test("the construction window covers owner import and lazy helper calls, and closes on failure", async () => {
  await rejects(loadSelection(() => import("./unyielded.fixture.ts")), /simple.*unyielded.fixture.ts.*yield\*/);
  for (const call of [Simple, Media]) {
    await rejects(select(() => Effect.sync(() => { void call(); })), /Unyielded selection.*selection.test.ts/);
  }
  await rejects(loadSelection(async () => { throw new Error("import failed"); }), /import failed/);
  expect((await select(Media)).packages[0].slot).toBe("Media.simple");
});

test("both sites survive a caught duplicate in either order", async () => {
  for (const [first, second] of [[Media, Simple], [Simple, Media]]) {
    await rejects(select(() => Effect.gen(function* () {
      yield* first();
      yield* Effect.ignore(second());
    })), /duplicate selection of simple: (?=.*Media.simple)(?=.*direct call)/);
  }
});

test("rejects reused and stale calls and caught preset failures", async () => {
  const stale = Simple();
  await rejects(select(() => Effect.ignore(stale)), /outside this evaluation/);
  await rejects(select(() => Effect.gen(function* () {
    const once = Simple();
    yield* once;
    yield* Effect.ignore(once);
  })), /replayed/);
  const Bad = Office.preset("Bad", () => Effect.fail(new PackageError({ message: "bad slot" })));
  await rejects(select(() => Effect.ignore(Bad())), /bad slot/);
});

test("a second SDK sharing Effect can neither select nor bypass construction tracking", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-sdk-"));
  try {
    cpSync(resolve("sdk"), join(dir, "sdk"), { recursive: true });
    symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
    const other: { Package: typeof Package } = await import(join(dir, "sdk/index.ts"));
    const Foreign = other.Package.declare(import.meta.url, { id: "other", description: "Same service key" }, other.Package.define({}));
    await rejects(select(() => Effect.ignore(Foreign())), /foreign SDK/);
    await rejects(select(() => Effect.sync(() => { void Foreign(); })), /Unyielded selection: other/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requires the evaluator's project, strict identity, external state and declaration metadata", async () => {
  await rejects(loadSelection(async () => ({ default: { identity, program: Effect.void } })), /Office.define/);
  for (const value of [
    {}, { name: "Wrong" }, { ...identity, unknown: true }, { ...identity, git: { name: "Only" } },
    { ...identity, git: { credentials: "other" } }, { ...identity, git: { name: "A", email: "invalid" } },
    { ...identity, state: "./internal" },
  ]) {
    await rejects(loadSelection(async () => ({ default: unchecked.define(value, Effect.void) })));
  }
  const metadata = { id: "bad", description: "Bad", integrations: { executor: "../escape.ts" } };
  expect(() => Package.declare(import.meta.url, metadata, plain)).toThrow("inside the package");
  expect(() => Package.declare(import.meta.url, { id: "bad", description: "Bad" }, {})).toThrow("Package.define");
});
