import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEntries, problemLines } from "../../../../src/gather.ts";
import { installedPackages } from "../../../../src/loader/definitions/inventory.ts";
import { registerPackages } from "../../../../src/loader/definitions/registration.ts";
import { requiredPackages } from "../../../../src/loader/sources/selection.ts";
import { definitionText } from "../../../support/test-package.ts";
import { run } from "../../../support/effect.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-registration-"));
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

async function register(...names: string[]) {
  write("office.yaml", `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n${names.map(name => `  - name: ${name}\n`).join("")}`);
  const office = await readOffice(dir);
  const inventory = await run(installedPackages(office, new Set(requiredPackages)));
  const failures: { name: string; cause: unknown }[] = [];
  const setUp = await run(registerPackages(office, inventory, (name, cause) => failures.push({ name, cause })));

  return { setUp, failures };
}

const offer = `Registry.define({ id: "provider.offers", schema: Schema.Struct({ directory: Schema.optionalKey(Schema.String), title: Schema.optionalKey(Schema.String), receiver: Schema.optionalKey(Schema.Boolean) }) })`;
const integration = (body: string) => `import { Effect, Schema } from "effect";\nimport { Package, PackageError, Registry } from "@office/sdk";\nexport default Package.integration()(${body});\n`;

test("only selected integrations run, sequentially after their package's setup; an unread provider is a failure", async () => {
  pkg("consumer", definitionText(`{settings:Schema.Struct({title:Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("T")))}),setup: ctx => Effect.gen(function* () {yield* Effect.promise(() => Promise.resolve()); yield* ${offer}.add(ctx, { directory: "own" });})}`), { "@office/provider": "./adapters/skills.ts" });
  write("packages/consumer/adapters/skills.ts", integration(`{ setup: ctx => ${offer}.add(ctx, { directory: "skills/review", title: ctx.settings.title }) }`));
  pkg("provider", definitionText(`{ setup: ctx => ctx.registry(${offer}) }`));

  const absent = await register("consumer");
  expect(absent.failures).toEqual([]);
  expect(absent.setUp[0].registered.additions).toEqual([{ id: "provider.offers", value: { directory: "own" } }]);

  const active = await register("consumer", "provider");
  expect(active.failures).toEqual([]);
  expect(active.setUp.map(pkg => pkg.name)).toEqual(["consumer", "provider"]);
  expect([...active.setUp[1].registered.registries.keys()]).toEqual(["provider.offers"]);
  expect(active.setUp[0].registered.additions).toEqual([
    { id: "provider.offers", value: { directory: "own" } },
    { id: "provider.offers", value: { directory: "skills/review", title: "T" } },
  ]);

  pkg("broken", 'throw new Error("broken provider");');
  pkg("other", definitionText("{}"), { "@office/broken": "./adapters/broken.ts" });
  write("packages/other/adapters/broken.ts", 'throw new Error("must not import an unread provider’s integration");');
  expect((await register("broken", "other")).failures).toEqual([
    { name: "other", cause: expect.objectContaining({ message: "integration @office/broken (adapters/broken.ts): package broken is selected but didn't load, so this integration can't run; fix package broken" }) },
  ]);
});

test("integration failures name the provider and module, retain the cause, and are reported in package order", async () => {
  pkg("provider", definitionText("{}"));

  for (const [name, module] of [
    ["failing", integration('{ setup: () => Effect.fail(new PackageError({ message: "no app name" })) }')],
    ["broken", 'import { apps } from "@office/absent-provider/apps";\nexport default apps;\n'],
    ["plain", "export default { setup() {} };\n"],
    ["getter", `import { Effect, Schema } from "effect";\nimport { Package, Registry } from "@office/sdk";\nlet reads = 0;
const exported = Package.integration()({ get setup() {
  if (++reads > 1) throw new Error("read twice");
  return function (ctx) { return ${offer}.add(ctx, { receiver: this === exported }); };
} });
export default exported;\n`],
    ["unreadable", integration('{ get setup() { throw new Error("no setup yet"); } }')],
    ["undefined", integration("{ setup() { throw undefined; } }")],
  ] as const) {
    pkg(name, definitionText("{}"), { "@office/provider": "./skills.ts" });
    write(`packages/${name}/skills.ts`, module);
  }

  const { setUp, failures } = await register("provider", "failing", "broken", "plain", "getter", "unreadable", "undefined");

  expect(setUp.map(pkg => pkg.name)).toEqual(["provider", "getter"]);
  expect(setUp[1].registered.additions).toEqual([{ id: "provider.offers", value: { receiver: true } }]);
  expect(failures.map(({ name, cause }) => [name, cause instanceof Error ? cause.message : cause])).toEqual([
    ["failing", "integration @office/provider (skills.ts): its setup failed: no app name"],
    ["broken", expect.stringContaining("integration @office/provider (skills.ts): its module failed to load: Cannot find package '@office/absent-provider'")],
    ["plain", "integration @office/provider (skills.ts): its default export must be the result of Package.integration from @office/sdk, with a setup function"],
    ["unreadable", "integration @office/provider (skills.ts): its setup failed: no setup yet"],
    ["undefined", "integration @office/provider (skills.ts): its setup failed: undefined"],
  ]);
  const [failing, broken, plain, unreadable, thrownUndefined] = failures.map(failure => failure.cause);

  expect(failing).toHaveProperty("cause.message", "no app name");
  expect(broken).toHaveProperty("cause", expect.any(Error));
  expect(plain).not.toHaveProperty("cause");
  expect(unreadable).toHaveProperty("cause.message", "no setup yet");
  // What was thrown, undefined included, is kept as the cause of the setup's failure.
  expect(thrownUndefined).toHaveProperty("cause.cause", undefined);
});

test("registration checks registry ids and schemas; values wait for gathering", async () => {
  pkg("foreign", definitionText(`{ setup: ctx => ctx.registry(${offer}) }`));
  pkg("malformed", definitionText('{ setup: ctx => ctx.registry(Registry.define({ id: "malformed", schema: { type: "object", required: "title" } })) }'));
  pkg("provider", definitionText(`{ setup: ctx => ctx.registry(${offer}) }`));
  pkg("array", definitionText(`{ setup: ctx => ${offer}.add(ctx, ["x"]) }`));
  pkg("catalog", definitionText(`{ setup: ctx => Effect.gen(function* () {
    const own = Registry.define({ id: "catalog", schema: Schema.Struct({ name: Schema.String, count: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))) }) });
    yield* ctx.registry(own);
    yield* own.add(ctx, { name: "first" });
    yield* ${offer}.add(ctx, { title: "x" });
  }) }`));

  const { setUp, failures } = await register("foreign", "malformed", "array", "catalog", "provider");

  expect(failures.map(({ name, cause }) => [name, cause instanceof Error ? cause.message : cause])).toEqual([
    ["foreign", "invalid or duplicate registry provider.offers"],
    ["malformed", "registry malformed: its schema must be a Schema from effect"],
  ]);
  expect(setUp.map(pkg => pkg.name)).toEqual(["array", "catalog", "provider"]);
  expect([...setUp[1].registered.registries.keys()]).toEqual(["catalog"]);
  expect(setUp[1].registered.additions).toEqual([
    { id: "catalog", value: { name: "first" } },
    { id: "provider.offers", value: { title: "x" } },
  ]);
  const gathered = parseEntries({ dir, references: [] }, setUp);

  expect(problemLines(gathered.problems)).toEqual(["package array: provider.offers: Expected object"]);
  expect(gathered.rows.get("catalog")?.[0]?.value).toEqual({ name: "first", count: 1 });
});
