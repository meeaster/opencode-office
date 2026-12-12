import { expect, test } from "bun:test";
import { existsSync, rmSync, symlinkSync } from "node:fs";

import { readAppliedSettings } from "../../../../sdk/applied-settings.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { holdLease } from "../../../support/lease.ts";
import { project } from "./project.fixture.ts";

test("a held or redirected application lock blocks publication before writing deliveries or settings", async () => {
  using p = project();
  const desired = await run(p.candidate);
  {
    await using _held = await holdLease(p.root, ".package-application");
    expectOfficeError(await failureOf(p.publish(desired)), "another office sync or package update holds");
  }
  const lock = p.path(".office/resolved/checkout-leases/.package-application.lock");
  rmSync(lock);
  symlinkSync(p.path("elsewhere"), lock);
  expectOfficeError(await failureOf(p.publish(desired)), "cannot take the package application lock: ELOOP");
  expect(existsSync(p.path("elsewhere"))).toBe(false);
  expect(existsSync(p.path(".office/packages"))).toBe(false);
  expect(existsSync(p.path(".office/runtime/settings.json"))).toBe(false);
});

test("an invalid provider update holds back its consumer, unrelated withdrawals and all sync hooks until repaired", async () => {
  using p = project(`
    const changing = existsSync(import.meta.dir + "/change");
    yield* Demo({ edition: changing ? "new" : "old" });
    if (!changing) yield* Extra();
    yield* Provider({ count: existsSync(import.meta.dir + "/broken") ? "bad" : 1 });
  `, "", `
    import { Provider } from "./packages/local/provider/index.ts";
    import { Extra } from "./packages/local/extra/index.ts";
  `);
  p.demo(`
    settings: Schema.Struct({ edition: Schema.String }),
    sync: ({ settings, office }) => Effect.sync(() => appendFileSync(office.dir + "/log", settings.edition)),
  `, 'requires: ["provider"]');
  p.write("packages/local/provider/index.ts", `
    import { Package } from "@office/core/sdk";
    import { Schema } from "effect";
    export const Provider = Package.declare(import.meta.url, { id: "provider", description: "Provider" },
      Package.define({ settings: Schema.Struct({ count: Schema.Number }) }));
  `);
  p.write("packages/local/extra/index.ts", `
    import { Package } from "@office/core/sdk";
    export const Extra = Package.declare(import.meta.url, { id: "extra", description: "Extra" }, Package.define({}));
  `);
  p.write("packages/local/demo/data", "one");
  await run(p.sync);
  const first = await run(p.current);
  p.write("packages/local/demo/data", "two");
  p.write("change", "");
  p.write("broken", "");
  expectOfficeError(await failureOf(p.sync), "count");
  expect(p.read("log")).toBe("old");
  expect(p.read(".office/packages/demo/data")).toBe("one");
  expect(existsSync(p.path(".office/packages/extra"))).toBe(true);
  expect((await run(p.current)).token).toBe(first.token);
  expect(await run(readAppliedSettings(p.root, "demo"))).toEqual({ edition: "old" });
  rmSync(p.path("broken"));
  await run(p.sync);
  expect(p.read("log")).toBe("oldnew");
  expect(p.read(".office/packages/demo/data")).toBe("two");
  expect(existsSync(p.path(".office/packages/extra"))).toBe(false);
  expect(await run(readAppliedSettings(p.root, "demo"))).toEqual({ edition: "new" });
});

test("selecting an optional provider last admits its adapter before any update can replace a working delivery", async () => {
  using p = project(`
    yield* Demo();
    if (existsSync(import.meta.dir + "/enable")) yield* Provider();
  `, "", 'import { Provider } from "./packages/local/provider/index.ts";');
  p.demo("", 'integrations: { provider: "./adapter.ts" }');
  p.write("packages/local/provider/index.ts", `
    import { Package } from "@office/core/sdk";
    export const Provider = Package.declare(import.meta.url, { id: "provider", description: "Provider" }, Package.define({}));
  `);
  p.write("packages/local/demo/adapter.ts", 'throw new Error("broken adapter");');
  await run(p.sync);
  const before = await run(p.current);
  p.write("packages/local/demo/new", "pending");
  p.write("enable", "");
  expectOfficeError(await failureOf(p.sync), "broken adapter");
  expect(existsSync(p.path(".office/packages/provider"))).toBe(false);
  expect(existsSync(p.path(".office/packages/demo/new"))).toBe(false);
  expect((await run(p.current)).token).toBe(before.token);
});
