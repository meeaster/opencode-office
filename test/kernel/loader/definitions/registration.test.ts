import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { parseEntries, readEntries, problemLines } from "../../../../src/gather.ts";
import { failureOf } from "../../../support/effect.ts";
import { declarations } from "./declarations.fixture.ts";

const offer = `Registry.define({ id: "provider.offers", schema: Schema.Struct({ directory: Schema.optionalKey(Schema.String), title: Schema.optionalKey(Schema.String), receiver: Schema.optionalKey(Schema.Boolean) }) })`;
const integration = (body: string) => `import { Effect, Schema } from "effect";
  import { Package, PackageError, Registry } from "@office/core/sdk";
  export default Package.integration()(${body});`;

test("selected integrations run sequentially after base setup even when the provider registers last", async () => {
  using p = declarations();
  p.pkg("consumer", `{
    settings: Schema.Struct({ title: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("T"))) }),
    setup: ctx => Effect.gen(function* () {
      yield* Effect.promise(() => Promise.resolve());
      yield* ${offer}.add(ctx, { directory: "own" });
    }),
  }`, "", { provider: "./adapters/skills.ts" });
  p.write("packages/consumer/adapters/skills.ts", integration(`{ setup: ctx => ${offer}.add(ctx, { directory: "skills/review", title: ctx.settings.title }) }`));
  p.pkg("provider", `{ setup: ctx => ctx.registry(${offer}) }`);

  p.select("consumer");
  const absent = await p.register();
  expect(absent.failures).toEqual([]);
  expect(absent.setUp.at(-1)?.registered.additions).toEqual([{ id: "provider.offers", value: { directory: "own" } }]);

  p.select("consumer", "provider");
  const active = await p.register();
  const rows = parseEntries(active.setUp).entries;
  const workspace = {
    kind: "workspace" as const, collection: "@test/local", dir: join(p.dir, "packages/consumer"),
  };
  expect(readEntries(rows, { id: "provider.offers" }).map(row => row.source)).toEqual([workspace, workspace]);
  expect(readEntries(rows, { id: "cron.jobs" }).find(row => row.owner === "office")?.source).toEqual({
    kind: "git", collection: "@office/core", dir: resolve(import.meta.dir, "../../../../packages/office"), commit: "a".repeat(40),
  });
  expect(active.failures).toEqual([]);
  expect(active.setUp.slice(-2).map(pkg => pkg.name)).toEqual(["consumer", "provider"]);
  expect(active.setUp.at(-1)?.registered.registries.has("provider.offers")).toBe(true);
  expect(active.setUp.at(-2)?.registered.additions).toEqual([
    { id: "provider.offers", value: { directory: "own" } },
    { id: "provider.offers", value: { directory: "skills/review", title: "T" } },
  ]);
});

test("setup and its integrations get the package's own machine folder, and only its own", async () => {
  using p = declarations();
  p.pkg("consumer", `{ setup: ctx => ${offer}.add(ctx, { directory: ctx.machineData }) }`, "", { provider: "./adapter.ts" });
  p.write("packages/consumer/adapter.ts", integration(`{ setup: ctx => ${offer}.add(ctx, { title: ctx.machineData }) }`));
  p.pkg("provider", `{ setup: ctx => Effect.andThen(ctx.registry(${offer}), ${offer}.add(ctx, { directory: ctx.machineData })) }`);
  p.select("consumer", "provider");

  const { setUp, failures } = await p.register();
  const data = (name: string) => join(dirname(p.dir), "state/data", name);
  expect(failures).toEqual([]);
  expect(setUp.find(item => item.name === "consumer")?.registered.additions.map(row => row.value)).toEqual([{ directory: data("consumer") }, { title: data("consumer") }]);
  expect(setUp.find(item => item.name === "provider")?.registered.additions.map(row => row.value)).toEqual([{ directory: data("provider") }]);
});

test("admission names the adapter and explains import, export and getter failures", async () => {
  using p = declarations();
  p.pkg("provider", "{}");
  for (const [file, module, reason] of [
    ["broken.ts", 'import { apps } from "@absent/provider/apps"; export default apps;', "its module failed to load"],
    ["plain.ts", "export default { setup() {} };", "its default export must be the result of Package.integration"],
    ["getter.ts", integration('{ get setup() { throw new Error("no setup yet"); } }'), "its setup failed: no setup yet"],
  ]) {
    const adapter = { provider: "provider", module: "./" + file };
    p.pkg("consumer", "{}", "", { provider: adapter.module });
    p.write("packages/consumer/" + file, module);
    p.select("consumer", "provider");
    const admission = await failureOf(p.gather);
    expect(admission.message).toContain("packages/consumer/index.ts");
    expect(admission.message).toContain(reason);
    expect(admission.message).toContain("provider");
    expect(admission.message).toContain(adapter.module);
    if (file === "broken.ts") {
      expect(admission.message).toContain("@absent/provider");
    }
  }
});

test("adapter setup failures preserve package order and causes, and a getter runs once with its own receiver", async () => {
  using p = declarations();
  p.pkg("provider", `{ setup: ctx => ctx.registry(${offer}) }`);
  for (const [name, module] of [
    ["failing", integration('{ setup: () => Effect.fail(new PackageError({ message: "no app name" })) }')],
    ["getter", `import { Schema } from "effect";
      import { Package, Registry } from "@office/core/sdk";
      let reads = 0;
      const exported = Package.integration()({ get setup() {
        if (++reads > 1) throw new Error("read twice");
        return function (ctx) { return ${offer}.add(ctx, { receiver: this === exported }); };
      } });
      export default exported;`],
    ["undefined", integration("{ setup() { throw undefined; } }")],
  ]) {
    p.pkg(name, "{}", "", { provider: "./skills.ts" });
    p.write(`packages/${name}/skills.ts`, module);
  }
  p.select("provider", "failing", "getter", "undefined");
  const { setUp, failures } = await p.register();
  expect(setUp.slice(-2).map(pkg => pkg.name)).toEqual(["provider", "getter"]);
  expect(setUp.at(-1)?.registered.additions).toEqual([{ id: "provider.offers", value: { receiver: true } }]);
  expect(failures.map(({ name, cause }) => [name, cause instanceof Error ? cause.message : cause])).toEqual([
    ["failing", expect.stringContaining("provider (./skills.ts): its setup failed: no app name")],
    ["undefined", expect.stringContaining("provider (./skills.ts): its setup failed: undefined")],
  ]);
  expect(failures[0].cause).toHaveProperty("cause.message", "no app name");
  expect(failures[1].cause).toHaveProperty("cause.cause", undefined);
});

test("registration checks registry ids and schemas; values wait for gathering", async () => {
  using p = declarations();
  p.pkg("foreign", `{ setup: ctx => ctx.registry(${offer}) }`);
  p.pkg("malformed", '{ setup: ctx => ctx.registry(Registry.define({ id: "malformed", schema: { type: "object", required: "title" } })) }');
  p.pkg("provider", `{ setup: ctx => ctx.registry(${offer}) }`);
  p.pkg("array", `{ setup: ctx => ${offer}.add(ctx, ["x"]) }`);
  p.pkg("catalog", `{ setup: ctx => Effect.gen(function* () {
    const own = Registry.define({ id: "catalog", schema: Schema.Struct({ name: Schema.String, count: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))) }) });
    yield* ctx.registry(own);
    yield* own.add(ctx, { name: "first" });
    yield* ${offer}.add(ctx, { title: "x" });
  }) }`);
  p.select("foreign", "malformed", "array", "catalog", "provider");
  const { setUp, failures } = await p.register();
  expect(failures.map(({ name, cause }) => [name, cause instanceof Error ? cause.message : cause])).toEqual([
    ["foreign", "invalid or duplicate registry provider.offers"],
    ["malformed", "registry malformed: its schema must be a Schema from effect"],
  ]);
  expect(setUp.slice(-3).map(pkg => pkg.name)).toEqual(["array", "catalog", "provider"]);
  const catalog = setUp.at(-2)?.registered;
  expect(catalog?.registries.has("catalog")).toBe(true);
  expect(catalog?.additions).toEqual([
    { id: "catalog", value: { name: "first" } },
    { id: "provider.offers", value: { title: "x" } },
  ]);
  const gathered = parseEntries(setUp);
  expect(problemLines(gathered.problems)).toEqual(["package array: provider.offers: Expected object"]);
  expect(gathered.rows.get("catalog")?.[0]?.value).toEqual({ name: "first", count: 1 });
});
