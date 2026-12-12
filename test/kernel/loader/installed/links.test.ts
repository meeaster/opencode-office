import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { run } from "../../../support/effect.ts";
import { project } from "../publication/project.fixture.ts";

test("sync resolves local and installed declarations without generating a detached package graph", async () => {
  using p = project();
  await run(p.sync);
  expect(existsSync(p.path(".office/packages/office/office.ts"))).toBe(true);
  expect(existsSync(p.path(".office/packages/demo/index.ts"))).toBe(true);
  expect(existsSync(p.path(".office/node_modules"))).toBe(false);
  expect(existsSync(p.path("packages/node_modules"))).toBe(false);
});

test("sync leaves the owner's editor modules alone, including a redirected parent", async () => {
  using p = project();
  mkdirSync(p.path("editor"));
  symlinkSync("../editor", p.path("packages/node_modules"));
  await run(p.sync);
  expect(readlinkSync(p.path("packages/node_modules"))).toBe("../editor");
  expect(readdirSync(p.path("editor"))).toEqual([]);
  p.write("editor/@office/mine", "kept");
  await run(p.sync);
  expect(p.read("editor/@office/mine")).toBe("kept");
});
