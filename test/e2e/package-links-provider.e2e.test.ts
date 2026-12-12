import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { packageProject } from "../support/package-project.ts";

test("a provider module is evaluated once per run and each definition reads its own sibling", async () => {
  using o = await packageProject();
  o.declare("provider", "{}");
  o.write("packages/local/index.ts", String.raw`import {appendFileSync} from "node:fs"; appendFileSync(${JSON.stringify(o.path("probe"))},"evaluated\n"); export const counter = {n: 0};`);
  for (const side of ["left", "right"]) {
    o.declare(side, `{setup: () => Effect.sync(() => { counter.n++; }),
      commands:{"${side} count":{summary:"count",run: () => Console.log("${side}", counter.n, note)}}}`,
    `import {counter} from "@fixture/local"; const note = readFileSync(new URL("./note.txt", import.meta.url), "utf8").trim();`, ["provider"]);
    o.write(`packages/local/${side}/note.txt`, `${side} note\n`);
  }
  o.select(["provider", "left", "right"]);
  o.sync();
  expect(o.read("probe")).toBe("evaluated\n");
  rmSync(o.path("probe"));
  expect(o.cli(0, "left", "count")).toContain("left 2 left note");
  expect(o.read("probe")).toBe("evaluated\n");
}, 30_000);
