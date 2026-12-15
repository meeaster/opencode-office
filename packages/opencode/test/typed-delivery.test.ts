import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PackageError } from "@office/core/sdk";
import { Result, Schema } from "effect";
import { failureOf, run } from "../../../test/support/effect.ts";
import type { GatheredPackage } from "../../../src/gather.ts";
import { readEntries } from "../../../src/gather.ts";
import { parseManifest } from "../../../src/loader/sources/manifest-schema.ts";
import { loadOffice } from "../../../src/office.ts";
import { OfficeConfig } from "../../../src/schema.ts";
import { toolPath } from "../../../src/tool.ts";
import { resolutionKey } from "../../../src/typed-publication/inputs.ts";
import { stagePackages } from "../../../src/typed-publication/stage.ts";
import { preparePlugins } from "../typed-delivery.ts";

let dir: string;
const file = (path: string) => join(dir, path);
const entry = ".opencode/plugins/demo/index.js";
const skill = "packages/demo/skills/demo/SKILL.md";
function write(path: string, text: string) {
  mkdirSync(dirname(file(path)), { recursive: true });
  writeFileSync(file(path), text);
}

beforeEach(() => {
  const host = mkdtempSync(join(tmpdir(), "typed-plugin-"));
  dir = join(host, "office");
  mkdirSync(join(host, "node_modules"));
  symlinkSync(toolPath("test/plugin-host/node_modules/effect"), join(host, "node_modules/effect"));
  write("package.json", '{"office":{"format":1}}');
  mkdirSync(file("node_modules/@office"), { recursive: true });
  symlinkSync(toolPath(""), file("node_modules/@office/core"));
  write(skill, "---\ndescription: Demo\n---\none");
  write("packages/demo/plugin/index.ts", `
    import { readFileSync } from "node:fs";
    import { Effect, Stream, Result } from "effect";
    import { officeRootOf, packageFolderOf, watchAppliedSettings } from "@office/core/sdk/applied-settings";
    import { code } from "../helper.ts";
    export default { id: "reader-" + code, effect: () => Effect.void };
    export function read() {
      return Effect.runPromise(Effect.gen(function* () {
        const root = yield* officeRootOf(import.meta.dirname);
        const assets = yield* packageFolderOf(import.meta.dirname, "demo");
        const settings = yield* Stream.runCollect(watchAppliedSettings(root, "demo"));
        return [code, readFileSync(assets + "/skills/demo/SKILL.md", "utf8").split("\\n").at(-1), Result.getOrThrow(settings[0]).label];
      }));
    }
  `);
  write("packages/demo/helper.ts", 'export const code = "A";');
});

afterEach(() => rmSync(dirname(dir), { recursive: true, force: true }));

async function prepare(label: string, selected = true, staging = mkdtempSync(file("stage-")), name = "studio") {
  const office = await run(loadOffice(dir, Schema.decodeUnknownSync(OfficeConfig)({ name })));
  const pkg: GatheredPackage = {
    entry: { name: "demo", settings: {}, source: undefined }, source: { kind: "workspace", collection: "@test/local", dir: file("packages/demo") }, kind: "local", dir: file("packages/demo"),
    manifest: Result.getOrThrow(parseManifest("demo", {})), settings: { label }, integrations: [], active: [],
    claims: { required: [], provided: [], tasks: [] }, system: undefined,
  };
  const packages = selected ? [pkg] : [];
  const staged = await run(stagePackages(office, packages, staging));
  return preparePlugins({
    office: { name, dir, launcher: "office" }, stagingDir: staging, resolutionKey: await run(resolutionKey(dir, "fixture")),
    entries: registry => readEntries(staged.map(item => ({
      ...item, id: "opencode.plugins", owner: item.id, namespace: item.id, settings: pkg.settings,
      source: pkg.source, value: { directory: "plugin" },
    })), registry),
  });
}

async function publish(label: string, selected = true) {
  return run((await run(await prepare(label, selected))).deliver());
}

const probe = Schema.decodeUnknownSync(Schema.Struct({
  default: Schema.Struct({ id: Schema.String }),
  read: Schema.declare((value): value is () => Promise<ReadonlyArray<string>> => typeof value === "function"),
}));

test("a local plugin's computed ID follows the office name even when no package input changes", async () => {
  await publish("first");
  expect(probe(await import(file(entry))).default.id).toBe("office.studio.reader-A");
  const renamed = await run(await prepare("first", true, undefined, "other"));
  await run(renamed.deliver());
  expect(probe(await import(`${file(entry)}?renamed`)).default.id).toBe("office.other.reader-A");
});

test("the stable entry switches code, skill and settings together, even for local sources and settings-only edits", async () => {
  await publish("first");
  const path = file(entry);
  const first = probe(await import(path));
  expect(await first.read()).toEqual(["A", "one", "first"]);
  const before = lstatSync(path);
  expect(before.isFile()).toBe(true);
  expect(readFileSync(path, "utf8")).not.toContain(dir);
  expect(await publish("first")).toEqual([]);
  expect(lstatSync(path).ino).toBe(before.ino);

  write("packages/demo/helper.ts", 'export const code = "B";');
  write(skill, "bad\n---\ndescription: Demo\n---\ntwo");
  const invalidSkill = await failureOf(await prepare("second"));
  expect(invalidSkill).toBeInstanceOf(PackageError);
  expect(invalidSkill.message).toContain("front matter");
  expect(lstatSync(path).ino).toBe(before.ino);
  write(skill, "---\ndescription: Demo\n---\ntwo");
  const plan = await run(await prepare("second"));
  write(".office/runtime/settings.json", '{"packages":{"demo":{"label":"other"}}}');
  expect(await first.read()).toEqual(["A", "one", "first"]);
  await run(plan.deliver());
  const second = probe(await import(`${path}?second`));
  expect(await second.read()).toEqual(["B", "two", "second"]);
  await publish("third");
  const third = probe(await import(`${path}?third`));
  write(skill, "---\ndescription: Demo\n---\nthree");
  await publish("third");
  rmSync(file("packages"), { recursive: true });
  rmSync(file("node_modules"), { recursive: true });
  expect(await probe(await import(`${path}?assets`)).read()).toEqual(["B", "three", "third"]);
  expect(await third.read()).toEqual(["B", "two", "third"]);
  expect(await second.read()).toEqual(["B", "two", "second"]);
  expect(await first.read()).toEqual(["A", "one", "first"]);
  await publish("", false);
  expect(existsSync(path)).toBe(false);
});

test("an unrelated workspace edit reuses the plugin; changed transitive inputs and newly preferred modules rebuild it", async () => {
  write("packages/demo/helper.ts", 'export { code } from "../../config/message";');
  write("config/message.js", 'export const code = "original";');
  write("packages/other/plugin/index.ts", 'export default "before";');
  await publish("first");
  write("packages/other/plugin/index.ts", 'export default "after";');
  const staging = mkdtempSync(file("repeat-"));
  const repeat = await run(await prepare("first", true, staging));
  expect(await run(repeat.deliver())).toEqual([]);
  expect(existsSync(join(staging, "plugin-assets"))).toBe(false);
  write("config/message.js", 'export const code = "edited";');
  await publish("first");
  expect(await probe(await import(`${file(entry)}?edited`)).read()).toEqual(["edited", "one", "first"]);
  write("config/message.ts", 'export const code = "preferred";');
  await publish("first");
  expect(await probe(await import(`${file(entry)}?preferred`)).read()).toEqual(["preferred", "one", "first"]);
});

test("changing an import mapping invalidates a bundle even when both module files stay unchanged", async () => {
  write("packages/demo/helper.ts", 'export { code } from "message";');
  write("config/a.ts", 'export const code = "A";');
  write("config/b.ts", 'export const code = "B";');
  const route = (name: string) => write("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { message: [`./config/${name}.ts`] } } }));
  route("a");
  await publish("first");
  expect(await probe(await import(file(entry))).read()).toEqual(["A", "one", "first"]);
  route("b");
  await publish("first");
  expect(await probe(await import(`${file(entry)}?b`)).read()).toEqual(["B", "one", "first"]);
});

test("reuse refuses altered retained assets and restores a missing generation", async () => {
  await publish("first");
  const parent = file(".office/runtime/plugins/demo");
  const retained = join(parent, readdirSync(parent)[0]);
  const settings = join(retained, "settings.json");
  const original = readFileSync(settings, "utf8");
  writeFileSync(settings, "{}");
  const changedAssets = await failureOf(await prepare("first"));
  expect(changedAssets).toBeInstanceOf(PackageError);
  expect(changedAssets.message).toContain("retained plugin assets changed");
  expect(readFileSync(settings, "utf8")).toBe("{}");
  rmSync(retained, { recursive: true });
  await publish("first");
  expect(readFileSync(settings, "utf8")).toBe(original);
});

test("foreign destinations and edits between preparation and application retain their bytes", async () => {
  write(entry, "mine");
  const unowned = await failureOf(await prepare("first"));
  expect(unowned).toBeInstanceOf(PackageError);
  expect(unowned.message).toContain("unowned");
  rmSync(dirname(file(entry)), { recursive: true });
  await publish("first");
  const plan = await run(await prepare("next"));
  write(entry, "changed");
  const changed = await failureOf(plan.deliver());
  expect(changed).toBeInstanceOf(PackageError);
  expect(changed.message).toContain("changed plugin");
  await publish("", false);
  expect(readFileSync(file(entry), "utf8")).toBe("changed");
});

test("a redirected retained root cannot receive the candidate after preparation", async () => {
  const plan = await run(await prepare("first"));
  mkdirSync(file(".office/runtime"), { recursive: true });
  symlinkSync(dir, file(".office/runtime/plugins"));
  const redirected = await failureOf(plan.deliver());
  expect(redirected).toBeInstanceOf(PackageError);
  expect(redirected.message).toContain("expected a real directory");
  expect(existsSync(file("demo"))).toBe(false);
  expect(existsSync(file(entry))).toBe(false);
});

test("a collection's shipped plugin registers its retained skill without the installation", async () => {
  const office = await run(loadOffice(dir, Schema.decodeUnknownSync(OfficeConfig)({ name: "studio" })));
  const source = file("node_modules/collection/packages/fanout");
  cpSync(toolPath("packages/fanout"), source, { recursive: true });
  const pkg: GatheredPackage = {
    entry: { name: "fanout", settings: {}, source: undefined }, source: { kind: "git", collection: "@test/remote", dir: source, commit: "a".repeat(40) }, kind: "remote", dir: source,
    manifest: Result.getOrThrow(parseManifest("fanout", {})), settings: {}, integrations: [], active: [],
    claims: { required: [], provided: [], tasks: [] }, system: undefined,
  };
  const staging = mkdtempSync(file("stage-"));
  const staged = await run(stagePackages(office, [pkg], staging));
  const plan = await run(preparePlugins({
    office: { name: office.name, dir, launcher: "office" }, stagingDir: staging, resolutionKey: "fixture",
    entries: registry => readEntries([{ ...staged[0], id: "opencode.plugins", owner: "fanout", namespace: "fanout",
      source: pkg.source, settings: {}, value: { directory: "plugin" } }], registry),
  }));
  await run(plan.deliver());
  rmSync(file("node_modules"), { recursive: true });
  rmSync(staging, { recursive: true });
  const result = Bun.spawnSync([
    process.execPath, "--no-install", "--preload", toolPath("test/plugin-host/preload.ts"),
    join(import.meta.dir, "plugin.fanout-probe.fixture.ts"), file(".opencode/plugins/fanout/index.js"),
  ]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const { id, paths: registered } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String, paths: Schema.Array(Schema.String) })))(result.stdout.toString());
  expect(id).toBe("fanout");
  expect(registered).toHaveLength(1);
  expect(registered[0]).toContain(file(".office/runtime/plugins/fanout/"));
  expect(readFileSync(registered[0], "utf8")).toBe(readFileSync(toolPath("packages/fanout/skills/fanout/SKILL.md"), "utf8"));
});
