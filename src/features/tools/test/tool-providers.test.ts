import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { applyTools } from "../apply.ts";
import { toolsState } from "../applied.ts";
import { gatherPackages } from "../../../gather.ts";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { isOfficeTool } from "../../../../test/support/test-package.ts";
import { active, apply, dir, fakeMise, office, provides, registry, requires, script, seeded, select, sha, stagingOffice, write } from "./tool-staging.fixture.ts";
import { isolationOf } from "../../../../test/support/mise.ts";
import { Effect } from "effect";
import { atTime, run as runEffect } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";

stagingOffice();

test("each provider's task runs in its own package folder, whatever the caller's folder or mise config, and its result must match the release list", async () => {
  await seeded({ bunReady: true });
  // The required shared tools are active, as the fixture applied them.
  const fixture = await active();
  provides("alpha", "widget", "1.0.0", ["1.0.0"]);
  provides("beta", "gadget", "2.0.0", ["1.0.0"]);
  select("alpha", "beta");
  await sync(await readOffice(office), { scope: "packages" });

  const first = fakeMise();
  const unlisted = await apply(first);

  // Refused before anything stages.
  expect(unlisted).toEqual({ lines: [], failures: ["tool gadget 2.0.0 isn't among the releases its provider lists", "no tool was installed or switched"] });
  expect(first.calls).toEqual([]);
  expect(await active()).toEqual(fixture);

  select("alpha", "beta, settings: {version: 1.0.0}");
  await sync(await readOffice(office), { scope: "packages" });
  const ambient = process.env.MISE_CONFIG_DIR;
  const mise = fakeMise();

  process.env.MISE_CONFIG_DIR = join(dir, "ambient");

  try {
    expect((await apply(mise)).failures).toEqual([]);
  } finally {
    if (ambient === undefined) {
      delete process.env.MISE_CONFIG_DIR;
    } else {
      process.env.MISE_CONFIG_DIR = ambient;
    }
  }

  // The caller's mise config never reaches the run: isolation sets every mise folder (src/features/tools/test/mise-live.test.ts).
  const tasks = mise.asked("runTask").map(call => ({ task: call.args[2], isolation: isolationOf(call) }));

  expect(tasks.map(({ task, isolation }) => [task, isolation.dir, isolation.ceiling, isolation.trusted])).toEqual([
    ["stage", realpathSync(join(office, "packages/alpha")), realpathSync(join(office, "packages")), realpathSync(join(office, "packages/alpha"))],
    ["stage", realpathSync(join(office, "packages/beta")), realpathSync(join(office, "packages")), realpathSync(join(office, "packages/beta"))],
  ]);
  expect(tasks.every(({ isolation }) => isolation.root !== join(dir, "ambient") && isolation.variables?.OFFICE_STAGE_DIR !== undefined)).toBe(true);
  expect(Object.keys(JSON.parse((await active()).record ?? "{}").tools).filter(tool => !isOfficeTool(tool))).toEqual(["core:bun", "gadget", "widget"]);
});

test("a provided release installs only when its list states a trusted publication time at least the strictest age of its provider and consumers old, explicit version included", async () => {
  await seeded({ bunReady: true });
  const now = Date.parse("2026-11-24T12:00:00Z");

  provides("alpha", "widget", "1.0.0", ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"], { "1.1.0": undefined, "1.2.0": "last tuesday", "1.3.0": "2026-12-01T00:00:00Z", "1.4.0": "2026-11-20T12:00:00Z" });
  requires("beta", "widget", "1.0.0", "widget");
  select("alpha", "beta, minimum_release_age: 7d");
  await sync(await readOffice(office), { scope: "packages" });

  const run = async (version: string, upgrade = true, mise = fakeMise()) => {
    select("alpha, settings: {version: " + version + "}", "beta, minimum_release_age: 7d");
    const gathered = await runEffect(gatherPackages(await readOffice(office), { machine: true }));

    return { result: await runEffect(atTime(now, applyTools(await readOffice(office), gathered.packages, { mise: { argv: ["sfw", "mise"] }, registry, upgrade })).pipe(Effect.provide(mise.layer))), mise };
  };

  expect((await run("1.0.0")).result.failures).toEqual([]);
  const before = await active();

  for (const [version, refusal] of [
    ["1.1.0", "tool widget 1.1.0: its provider's release list states no publication time, so its age can't be checked"],
    ["1.2.0", 'tool widget 1.2.0: its provider\'s publication time "last tuesday" isn\'t an ISO 8601 time with a zone'],
    ["1.3.0", "tool widget 1.3.0: its provider's publication time 2026-12-01T00:00:00Z is in the future, so it isn't trusted"],
    // Four days old: the provider's entry inherits 3d, but its consumer beta waits 7d.
    ["1.4.0", "tool widget 1.4.0 was published 2026-11-20T12:00:00Z, younger than the 7d its packages wait; it is eligible from 2026-11-27T12:00:00.000Z"],
    ["9.9.9", "tool widget 9.9.9 isn't among the releases its provider lists"],
  ] as const) {
    const { result, mise } = await run(version);

    expect(result).toEqual({ lines: [], failures: [refusal, "no tool was installed or switched"] });
    expect(mise.calls).toEqual([]);
    expect(await active()).toEqual(before);
  }
});

test("provided tools get folders of their own, and staging never replaces or follows what it didn't stage", async () => {
  await seeded({ bunReady: true });
  provides("alpha", "a/b", "1.0.0", ["1.0.0"]);
  provides("beta", "a-b", "1.0.0", ["1.0.0"]);
  select("alpha", "beta");
  await sync(await readOffice(office), { scope: "packages" });
  const tools = toolsState(await readOffice(office));

  // Something else in a version's folder: refused before anything stages, and left as it is.
  const occupied = join(tools, "provided/a-b/1.0.0");

  write(join(occupied, "sentinel"), "the owner's\n");
  const blocked = fakeMise();
  const refused = await apply(blocked);

  expect(refused.failures).toEqual([`tool a-b@1.0.0: ${occupied} is there already and isn't this release's staged output, so office doesn't replace it; move it aside`, "no tool was installed or switched"]);
  expect(blocked.calls).toEqual([]);
  expect(readFileSync(join(occupied, "sentinel"), "utf8")).toBe("the owner's\n");

  // A link on the way is refused too, and nothing is written where it leads.
  rmSync(occupied, { recursive: true });
  const elsewhere = join(dir, "elsewhere");

  mkdirSync(elsewhere);
  rmSync(join(tools, "provided/a-b"), { recursive: true });
  symlinkSync(elsewhere, join(tools, "provided/a-b"));
  expect((await apply(fakeMise())).failures[0]).toBe(`tool a-b@1.0.0: ${join(tools, "provided/a-b")} is a link or not a folder, so office doesn't stage there; move it aside`);
  expect(readdirSync(elsewhere)).toEqual([]);

  // Clear, both stage side by side: a/b and a-b never share a folder.
  rmSync(join(tools, "provided/a-b"));
  expect((await apply(fakeMise())).failures).toEqual([]);
  expect(readFileSync(join(tools, "provided/a%2Fb/1.0.0/b"), "utf8")).toBe(script("a/b", "1.0.0"));
  expect(readFileSync(join(tools, "provided/a-b/1.0.0/a-b"), "utf8")).toBe(script("a-b", "1.0.0"));
});

test("a provided stage whose output isn't what its release list states activates nothing, and leaves no version folder", async () => {
  await seeded({ bunReady: true });
  provides("alpha", "widget", "1.0.0", ["1.0.0"]);
  select("alpha");
  await sync(await readOffice(office), { scope: "packages" });
  const before = await active();
  const result = await apply(fakeMise({ wrong: ["widget"] }));
  const altered = sha(`${script("widget", "1.0.0")}echo altered\n`);

  expect(result).toEqual({ lines: [], failures: [`tool widget@1.0.0 didn't stage: executable widget is ${altered}, not the ${sha(script("widget", "1.0.0"))} its release list states`, "nothing was staged or switched"] });
  expect(await active()).toEqual(before);
  expect(existsSync(join(toolsState(await readOffice(office)), "provided/widget/1.0.0"))).toBe(false);
});
