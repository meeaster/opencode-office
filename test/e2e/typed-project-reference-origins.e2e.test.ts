import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { typedProject } from "../support/typed-project.ts";
import { referenceProject } from "../support/typed-references.ts";
import { git } from "../support/git.ts";

const read = (file: string) => readFileSync(file, "utf8");

test("updates and checks reject changed origins without fetching or overwriting local work", async () => {
  using o = await typedProject();
  const { dir, cli } = o;
  const { checkout, wanted, first, configure, manual, definition, add, headOf, write } = referenceProject(o);
  configure([manual]);
  definition(add("manual"));
  cli(0, "sync");
  const recorded = o.read(".office/data/references/resolved.json");
  definition(add("../outside"));
  expect(cli(1, "sync")).toContain("must be lowercase letters, digits and dashes");
  expect(o.read(".office/data/references/resolved.json")).toBe(recorded);
  definition(add("manual"));
  git(["remote", "set-url", "origin", "../../foreign"], checkout);
  expect(cli(1, "references", "update")).toContain(`references/manual/ has origin ../../foreign, not the declared ${wanted}`);
  git(["remote", "set-url", "origin", wanted], checkout);

  // A new desired origin is not permission to replace, fetch or clean the old checkout.
  const changed = "../../other-origin";
  definition(add("manual", changed));
  cli(0, "sync", "--packages");
  write(join(checkout, "document"), "preserved");

  for (const args of [["references", "update"], ["check"]]) {
    expect(cli(1, ...args)).toContain(`references/manual/ has origin ${wanted}, not the declared ${changed}`);
    expect(headOf(checkout)).toBe(first);
    expect(read(join(checkout, "document"))).toBe("preserved");
  }

  // A missing checkout is named by check too.
  rmSync(join(dir, "references/a-owner"), { recursive: true });
  expect(cli(1, "check")).toContain("reference a-owner: references/a-owner/ is missing; office sync clones it");

  const previous = o.read(".office/data/references/resolved.json");
  definition("");
  o.write(".office/packages/manual/owner.txt", "preserved");
  expect(cli(1, "sync")).toContain("unowned or changed since sync");
  expect(o.read(".office/packages/manual/owner.txt")).toBe("preserved");
  expect(o.read(".office/data/references/resolved.json")).toBe(previous);
  expect(read(join(checkout, "document"))).toBe("preserved");
}, 40_000);
