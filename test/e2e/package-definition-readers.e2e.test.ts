import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { standardProgram, typedProject } from "../support/typed-project.ts";

test("each desired command imports and gathers once, with today's provider, author and reader", async () => {
  using o = await typedProject();
  const select = (order: string) => o.write("office.ts", standardProgram(`
    import { Author, Catalog, Reader } from "@fixture/local";
  `, `${order} yield* Reader();`));
  select("yield* Author(); yield* Catalog();");
  o.write("packages/local/index.ts", `
    export { Author } from "./alpha/index.ts";
    export { Reader } from "./reader/index.ts";
    export { Catalog } from "./catalog/index.ts";
  `);
  o.write("packages/local/alpha/index.ts", `
    import { Effect } from "effect";
    import { Package } from "@office/core/sdk";
    import { appendFileSync } from "node:fs";
    import { contribute } from "../author.ts";
    const mark = step => appendFileSync(new URL("../../../events", import.meta.url), step + "\\n");
    mark("import");
    export const Author = Package.declare(import.meta.url, { id: "alpha", description: "Author" }, Package.define({
      setup: ctx => Effect.gen(function* () { mark("setup"); yield* contribute(ctx); }),
    }));
  `);
  o.write("packages/local/catalog/index.ts", `
    import { Package } from "@office/core/sdk";
    import { items } from "../contract.ts";
    export const Catalog = Package.declare(import.meta.url, { id: "catalog", description: "Provider" }, Package.define({
      setup: ctx => ctx.registry(items),
    }));
  `);
  o.write("packages/local/reader/index.ts", `
    import { Package } from "@office/core/sdk";
    import { Effect } from "effect";
    import { items } from "../contract.ts";
    export const Reader = Package.declare(import.meta.url, { id: "reader", description: "Reader" }, Package.define({
      commands: { display: { summary: "Read items", result: i => Effect.sync(() => {
        const rows = i.entries(items);
        return rows.map(({ value }, index) => {
          try { value.count = 99; } catch (error) { if (!(error instanceof TypeError)) throw error; }
          return [Object.isFrozen(value), value === i.entries(items)[index].value, value.count, value.unit].join(" ");
        }).join(",");
      }) } },
    }));
  `);
  const contract = (unit: string, type = "Number") => o.write("packages/local/contract.ts", `
    import { Effect, Schema } from "effect";
    import { Registry } from "@office/core/sdk";
    export const items = Registry.define({ id: "catalog.items", schema: Schema.Struct({
      count: Schema.${type}, unit: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("${unit}"))),
    }) });
  `);
  const author = (count: string, copies = 1) => o.write("packages/local/author.ts", `
    import { Effect } from "effect";
    import { items } from "./contract.ts";
    export const contribute = ctx => Effect.gen(function* () {
      ${`yield* items.add(ctx, { count: ${count} });`.repeat(copies)}
    });
  `);
  const desired = (status: number, ...args: Array<string>) => {
    o.write("events", "");
    const output = o.cli(status, ...args);
    expect(o.read("events")).toBe("import\nsetup\n");
    return output;
  };
  author("12");
  contract("metres");
  desired(0, "plan");
  desired(0, "sync", "--packages");
  expect(desired(1, "check")).toMatch(/^ok +package catalog:/m);
  o.write("events", "");
  o.cli(0, "applied", "references", "update");
  expect(o.read("events")).toBe("");
  const installed = () => statSync(join(o.dir, ".office/packages/catalog")).ino;
  const before = installed();
  expect(desired(0, "display")).toContain("true true 12 metres");
  contract("seconds");
  author("15", 2);
  expect(desired(0, "display")).toContain("true true 15 seconds,true true 15 seconds");
  select("yield* Catalog(); yield* Author();");
  contract("seconds", "String");
  expect(desired(1, "sync")).toContain("alpha");
  expect(desired(1, "display")).toContain("Expected string");
  expect(installed()).toBe(before);
  o.write("packages/local/author.ts", 'export function contribute() {} throw Error("writer unavailable");');
  expect(o.cli(1, "sync")).toContain("writer unavailable");
  expect(o.cli(1, "display")).toContain("writer unavailable");
  expect(installed()).toBe(before);
  author('"one"');
  desired(0, "sync");
  expect(desired(0, "display")).toContain("true true one seconds");
}, 40_000);
