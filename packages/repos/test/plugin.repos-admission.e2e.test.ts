import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { office, upstream, inventoryOf } from "./plugin.repos.fixture.ts";

setDefaultTimeout(60_000);

test("a wrong declaration is named and stops the checkouts before any Git runs", async () => {
  using o = await office("invalid");
  const good = upstream(o.root, "invalid-good");
  const valid = { name: "good", description: "Fine", url: good.url };
  for (const [wrong, message] of [
    [{ name: "../escape", description: "Outside" }, "must be one folder name under repos/"],
    [{ name: "blank", description: "   " }, "must not be blank"],
    [{ name: "pinned", description: "A ref without a remote", ref: "main" }, "needs a url; a local-only checkout has no branch to clone"],
  ] as const) {
    o.select([valid, wrong]);
    const output = o.cli(1, "sync");

    expect(output).toContain(message);
    expect(output).toContain("repos");
    expect(existsSync(o.path(".office/runtime/settings.json"))).toBe(false);
    expect(o.touching(o.calls(), o.path("repos"))).toEqual([]);
    expect(existsSync(o.path("repos"))).toBe(false);
  }

  // A name listed twice passes the schema; the package's setup names it, so admission publishes
  // nothing, full or package-only: no checkout's Git runs and sessions keep the last inventory.
  o.select([valid]);
  o.cli(0, "sync");
  const inventory = await inventoryOf(o.dir);

  expect(inventory).toContain("- `repos/good/`: Fine");
  o.calls();

  for (const args of [["sync"], ["sync", "--packages"]]) {
    o.select([valid, { ...valid, description: "Twice" }, { name: "extra", description: "New" }]);
    const twice = o.cli(1, ...args);

    expect(twice, args.join(" ")).toContain("entries[1] (good): name is listed twice");
    expect(existsSync(o.path("repos/extra"))).toBe(false);
    expect(o.touching(o.calls(), o.path("repos")), args.join(" ")).toEqual([]);
    expect(await inventoryOf(o.dir), args.join(" ")).toBe(inventory);
    o.calls();
  }

  expect(o.cli(1, "check")).toContain("entries[1] (good): name is listed twice");
});
