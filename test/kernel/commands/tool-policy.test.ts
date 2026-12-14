import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";

import { selectBoundTools } from "../../../src/commands/bump.ts";
import { upgradeTools } from "../../../src/commands/upgrade.ts";
import { silentStage } from "../../../src/report/index.ts";
import { planUnmet } from "../../../src/features/tools/host.ts";
import { bindTools, requireSharedPolicy, sharedBinding, toolInputs, ToolInputs } from "../../../src/runtime-policy.ts";
import { defaultPins, editLock, readLockSection } from "../../../src/versions.ts";
import { fakeGitHubReleases, githubRelease } from "../../support/github-releases.ts";
import { atTime, expectOfficeError, failureOf, run } from "../../support/effect.ts";
import { fakeMise, pinnedWorld } from "../../support/mise.ts";
import { writeRuntimeLock } from "../../support/runtime-lock.ts";
import { fixtureOffice } from "../../support/office.ts";

const name = "npm:example";
const inputs = { mise: { argv: ["sfw", "mise"] } };
const release = (version: string) => ({ version, published: "2020-01-01T00:00:00Z" });
const demands = (minimum: string) => toolInputs([{
  entry: { name: "example" }, settings: { unrelated: "omit" },
  claims: { required: [{ name, minimum, bin: ["example"] }], provided: [] },
}]);
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-tool-policy-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("plain demands survive publication, respect exact native holds and never lower an unheld release", async () => {
  const office = await fixtureOffice(dir);
  const packages = Schema.decodeUnknownSync(Schema.fromJsonString(ToolInputs))(JSON.stringify(demands("1.0.0")));
  expect(packages[0].settings).toEqual({});
  const releases = [release("1.0.0"), release("2.0.0")];
  const mise = fakeMise({ releases: { [name]: releases } });
  const select = () => run(selectBoundTools(office, packages, inputs).pipe(Effect.provide(mise.layer)));
  const row = async () => (await run(readLockSection(dir, "tools"))).get(name);
  const native = join(dir, "machine.mise.toml");

  writeFileSync(native, `[tools]\n"${name}" = "1.0.0"\n`);
  expect((await select()).failures).toEqual([]);
  expect(await row()).toEqual({ version: "1.0.0", policy: sharedBinding(office, packages) });
  rmSync(native);
  expect((await select()).moves).toEqual([{ tool: name, from: "1.0.0", to: "2.0.0" }]);
  releases.pop();
  expect((await select()).moves).toEqual([]);
  expect((await row())?.version).toBe("2.0.0");
});

test("cold sync defers missing rows, rebinds satisfying ones offline and refuses stale recorded releases", async () => {
  const office = await fixtureOffice(dir);
  await writeRuntimeLock(office);
  const path = join(dir, "mise");
  writeFileSync(path, "");
  const mise = fakeMise({ ...pinnedWorld(path), releases: { [name]: [release("2.0.0")] } });
  const old = demands("1.0.0");
  const next = demands("1.5.0");
  const plan = (packages: ToolInputs) => run(planUnmet(office, packages).pipe(Effect.provide(mise.layer)));
  const cold = await plan(old);
  expect(cold.failures).toEqual([]);
  expect(cold.lines.join(" ")).toContain("not selecting");
  expect(mise.work()).toEqual([]);

  await run(selectBoundTools(office, old, inputs).pipe(Effect.provide(mise.layer)));
  const planned = await plan(next);
  expect(planned.failures).toEqual([]);
  expect(planned.edit).toBeUndefined();
  await run(editLock(dir, sections => { sections.tools = bindTools(sections.tools, sharedBinding(office, next)); }));
  const skipped = await run(selectBoundTools(office, old, inputs, true).pipe(Effect.provide(mise.layer)));
  expect(skipped.lines.join(" ")).toContain("finish office sync");
  expect((await plan(demands("3.0.0"))).failures.join(" ")).toContain("no longer serves");
  expect(mise.asked("plan")).toHaveLength(1);
  expect((await run(readLockSection(dir, "tools"))).get(name)).toEqual({ version: "2.0.0", policy: sharedBinding(office, next) });
});
test("shared policy parity includes consumer ages and provider versions, and permits cold bootstrap", async () => {
  const office = await fixtureOffice(dir);
  office.packages = [{ name: "example", minimumReleaseAge: "7d", settings: {}, source: undefined }];
  const provider = {
    entry: { name: "provider" }, settings: { release: "2.0.0", unrelated: "private" },
    claims: { required: [], provided: [{ name, versionSetting: "release", bin: ["example"] }] },
  };
  const packages = [...demands("1.0.0"), provider];
  const record = { office: structuredClone(office), toolInputs: toolInputs(packages) };
  expect(record.toolInputs[1].settings).toEqual({ release: "2.0.0" });
  provider.settings.unrelated = "changed";
  office.packages[0] = { ...office.packages[0], minimumReleaseAge: "168h" };
  await run(requireSharedPolicy(office, record, packages.toReversed()));
  office.packages[0] = { ...office.packages[0], minimumReleaseAge: "6d" };
  expectOfficeError(await failureOf(requireSharedPolicy(office, record, packages)), "run office sync");
  office.packages[0] = { ...office.packages[0], minimumReleaseAge: "7d" };
  provider.settings.release = "2.1.0";
  expectOfficeError(await failureOf(requireSharedPolicy(office, record, packages)), "run office sync");
});

test("a rebound shared group skips admission and native hold edits while an independent tracked runtime moves", async () => {
  const office = await fixtureOffice(dir);
  office.tools.runtimes.executor.version = defaultPins.executor.version;
  office.tools.runtimes.sfw.version = defaultPins.sfw.version;
  office.tools.runtimes.mise.version = undefined;
  await writeRuntimeLock(office);
  const native = join(dir, "machine.mise.toml");
  const hold = '[tools]\nexample = "1.0.0"\n';
  writeFileSync(native, hold);
  const applied = demands("1.0.0");
  const rebound = { version: "2.0.0", policy: sharedBinding(office, demands("2.0.0")) };
  await run(editLock(dir, sections => { sections.tools.set(name, rebound); }));
  expectOfficeError(await failureOf(requireSharedPolicy(office, { office, toolInputs: applied }, applied)), "run office sync");
  const mise = fakeMise();
  const github = fakeGitHubReleases({
    releases: { "jdx/mise": [githubRelease("v2026.11.12", "2026-11-12T00:00:00Z", { assets: { "mise-v2026.11.12-linux-x64": `sha256:${"2".repeat(64)}` } })] },
  });
  const warnings: Array<string> = [];
  const stage = { ...silentStage, warn: (line: string) => Effect.sync(() => { warnings.push(line); }) };
  const job = upgradeTools(office, stage, { commit: false, packages: applied, applied: true });
  await run(atTime(Date.parse("2026-11-20T00:00:00Z"), job).pipe(Effect.provide([github.layer, mise.layer])));
  expect(warnings.join(" ")).toContain("finish office sync");
  expect(mise.calls.map(call => call.operation)).toEqual(["executable"]);
  expect(readFileSync(native, "utf8")).toBe(hold);
  expect((await run(readLockSection(dir, "tools"))).get(name)).toEqual(rebound);
  expect((await run(readLockSection(dir, "runtime")))?.mise.version).toBe("2026.11.12");
});

test("applied selection cannot recreate a group removed by an explicit bump", async () => {
  const office = await fixtureOffice(dir);
  const mise = fakeMise({ releases: { [name]: [release("1.0.0")] } });
  const selection = await run(selectBoundTools(office, demands("1.0.0"), inputs, true).pipe(Effect.provide(mise.layer)));
  expect(selection.lines.join(" ")).toContain("finish office sync");
  expect(mise.work()).toEqual([]);
  expect((await run(readLockSection(dir, "tools"))).size).toBe(0);
});