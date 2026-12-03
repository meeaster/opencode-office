import { expect, test } from "bun:test";
import { join } from "node:path";

import { Effect, Predicate } from "effect";

import { failureOf, run } from "../../../test/support/effect.ts";
import browser from "../office.ts";

test("Deadbolt leaves Windows and the vault alone when disabled", async () => {
  const inputs = {
    office: { dir: "/no-such-office", mode: "host" as const, name: "test", launcher: "office" },
    machineData: "/no-such-office/state/data/browser",
    settings: { deadbolt: false, browse: true, agent_browser_tools: "core", system_chrome: false },
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
  };

  expect(await run(browser.check!(inputs))).toEqual([]);
  expect(await run(browser.up!({ ...inputs, updateExcluded: () => Effect.succeed([]) }))).toBeUndefined();
});

test("a Deadbolt script that fails is check's failed problem and stops up, in the script's own words", async () => {
  // No script at this office, so python itself refuses and nothing of Deadbolt's runs.
  const inputs = {
    office: { dir: "/no-such-office", mode: "host" as const, name: "test", launcher: "office" },
    machineData: "/no-such-office/state/data/browser",
    settings: { deadbolt: true, browse: true, agent_browser_tools: "core", system_chrome: false },
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
  };
  const said = expect.stringContaining("/no-such-office/.office/packages/browser/scripts/deadbolt.py");

  expect(await run(browser.check!(inputs))).toEqual([{ level: "failed", message: said }]);
  const failure = await failureOf(browser.up!({ ...inputs, updateExcluded: () => Effect.succeed([]) }));

  expect(Predicate.isTagged(failure, "PackageError")).toBe(true);
  expect(failure.message).toEqual(said);
});

test("Deadbolt setup cannot install in Windows from an isolated office home", () => {
  const script = join(import.meta.dir, "../scripts/deadbolt.py");
  const result = Bun.spawnSync(["/usr/bin/python3", script, "install"], { env: { HOME: "/no-such-office" } });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("WSL user's real home");
});
