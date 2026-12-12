import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { expectOfficeError, failureOf } from "../../../support/effect.ts";
import { declarations } from "./declarations.fixture.ts";

test("only a selected optional provider activates its adapter, and an unread provider prevents every setup", async () => {
  using p = declarations();
  const marker = join(p.dir, "ran");
  p.pkg("consumer", `{ setup: () => Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "setup")) }`,
    'import { writeFileSync } from "node:fs";', { shared: "./adapter.ts" });
  p.write("packages/consumer/adapter.ts", 'throw new Error("adapter imported");');
  p.pkg("shared", '{ setup: "not a function" }');
  p.select("consumer");
  const consumer = (await p.inventory()).installed.at(-1);
  expect(consumer?.integrations).toEqual([{ provider: "shared", module: "./adapter.ts" }]);
  expect(consumer?.active).toEqual([]);
  p.select("shared", "consumer");
  expectOfficeError(await failureOf(p.gather), "packages/shared/index.ts: setup:");
  expect(existsSync(marker)).toBe(false);
  p.pkg("shared", "{}");
  p.select("consumer", "shared");
  expectOfficeError(await failureOf(p.gather), "adapter imported");
  expect(existsSync(marker)).toBe(false);
});

test("an invalid compose file or unsafe decoded value fails inventory before setup", async () => {
  using p = declarations();
  p.pkg("demo", '{ settings: Schema.Struct({ value: Schema.String }), setup: () => { throw new Error("setup ran"); } }');
  p.write("packages/demo/compose.yaml", "services:\n  foreign:\n    image: test\n");
  p.select({ name: "demo", settings: { value: "safe" } });
  expectOfficeError(await failureOf(p.gather), "foreign");
  p.select({ name: "demo", settings: { value: "unsafe\nvalue" } });
  expectOfficeError(await failureOf(p.gather), "setting value holds a quote or a line break");
});
