import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordCompose } from "../../../../src/features/recovery/native.ts";
import { readAppliedSettings } from "../../../../sdk/applied-settings.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { project } from "../publication/project.fixture.ts";

const optional = 'if (!existsSync(import.meta.dir + "/withdraw")) yield* Demo();';
const plugin = 'setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" })';
const entry = ".opencode/plugins/demo/index.js";

test("withdrawal needs an intact delivery; after repair it removes the copy and settings but keeps owner and hook outputs", async () => {
  using p = project(optional);
  p.demo('sync: ({ office }) => Effect.sync(() => appendFileSync(office.dir + "/marker", "ran"))');
  p.write("packages/local/demo/data", "authored");
  await run(p.sync);
  const first = await run(p.current);
  p.write("withdraw", "");
  p.write(".office/packages/demo/data", "edited");
  p.write(".office/packages/unknown/.source.json", '{"office":"old","files":{}}');
  expectOfficeError(await failureOf(p.sync), "changed since sync");
  expect((await run(p.current)).token).toBe(first.token);
  expect(p.read(".office/packages/demo/data")).toBe("edited");
  p.write(".office/packages/demo/data", "authored");
  await run(p.sync);
  expect(existsSync(p.path(".office/packages/demo"))).toBe(false);
  expect((await failureOf(readAppliedSettings(p.root, "demo"))).message).toContain("has no settings for package demo");
  expect(p.read("packages/local/demo/data")).toBe("authored");
  expect(p.read("marker")).toBe("ran");
  expect(p.read(".office/packages/unknown/.source.json")).toBe('{"office":"old","files":{}}');
});

test("withdrawal blocks only while the project records this package’s include", async () => {
  using p = project(optional);
  await run(p.sync);
  const first = await run(p.current);
  const services = join(first.office.state, "packages/demo");
  mkdirSync(services, { recursive: true });
  writeFileSync(join(services, "compose.yaml"), "services: {}\n");
  const include = join(services, "include.yaml");
  writeFileSync(include, "include: [compose.yaml]\n");
  writeFileSync(join(services, "settings.env"), "");
  await run(p.isolated(recordCompose(first.office, [include])));
  p.write("withdraw", "");
  expectOfficeError(await failureOf(p.sync), "run office down, then office sync");
  expect((await run(p.current)).token).toBe(first.token);
  expect(existsSync(p.path(".office/packages/demo/index.ts"))).toBe(true);

  // Another recorded project file does not keep this package's stale service copy alive.
  p.write("compose.yaml", "services: {cache: {image: redis}}\n");
  await run(p.isolated(recordCompose(first.office, [p.path("compose.yaml")])));
  await run(p.sync);
  expect(existsSync(services)).toBe(false);
  expect(existsSync(p.path(".office/packages/demo"))).toBe(false);
});

test("an unrecorded directory cannot be adopted merely because the package is selected", async () => {
  using p = project();
  p.write(".office/packages/demo/index.ts", p.read("packages/local/demo/index.ts"));
  p.write(".office/packages/demo/owner", "keep");
  expectOfficeError(await failureOf(p.sync), "unowned");
  expect(p.read(".office/packages/demo/owner")).toBe("keep");
  expect(existsSync(p.path(".office/packages/office"))).toBe(false);
});

test("a changed plugin survives withdrawal and cannot be reclaimed on reselection", async () => {
  using p = project(optional);
  p.demo(plugin, 'requires: ["opencode"]');
  p.write("packages/local/demo/plugin/index.ts", "export default () => ({});");
  await run(p.sync);
  p.write(entry, "owner edit");
  p.write("withdraw", "");
  expect(await run(p.sync)).toContain("kept changed plugin .opencode/plugins/demo");
  expect(existsSync(p.path(".office/packages/demo"))).toBe(false);
  rmSync(p.path("withdraw"));
  expectOfficeError(await failureOf(p.sync), "cannot replace unowned or changed plugin");
  expect(p.read(entry)).toBe("owner edit");
});

test("a configured clone cannot share a selected package plugin's destination", async () => {
  using p = project("yield* Demo();", '{ opencode: { plugins: [{ name: "demo", repo: "https://example.org/demo.git" }] } }');
  p.demo(plugin, 'requires: ["opencode"]');
  p.write("packages/local/demo/plugin/index.ts", "export default () => ({});");
  expectOfficeError(await failureOf(p.sync), "plugin conflicts with a configured clone");
  expect(existsSync(p.path(entry))).toBe(false);
});

test("unchanged bundles stay in place and invalid skill assets cannot displace a working plugin", async () => {
  using p = project();
  p.demo(plugin, 'requires: ["opencode"]');
  p.write("packages/local/demo/plugin/index.ts", "export default () => ({});");
  const skill = "skills/sample/SKILL.md";
  const good = "---\ndescription: Demo\n---\n";
  p.write("packages/local/demo/" + skill, good);
  await run(p.sync);
  const inode = statSync(p.path(entry)).ino;
  await run(p.sync);
  expect(statSync(p.path(entry)).ino).toBe(inode);
  p.write("packages/local/demo/" + skill, "invalid");
  expectOfficeError(await failureOf(p.sync), "expected skill front matter");
  expect(statSync(p.path(entry)).ino).toBe(inode);
  expect(p.read(".office/packages/demo/" + skill)).toBe(good);
});

test("Standard publishes OpenCode defaults and explicit skill exclusions, rejecting malformed lists and unknown keys", async () => {
  using p = project("", 'existsSync(import.meta.dir + "/custom") ? { opencode: { ignore_claude_synced_skills: false, ignore_skill_folders: ["~/extra"] } } : {}');
  await run(p.sync);
  expect(await run(readAppliedSettings(p.root, "opencode"))).toMatchObject({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });
  p.write("custom", "");
  await run(p.sync);
  expect(await run(readAppliedSettings(p.root, "opencode"))).toMatchObject({ ignore_claude_synced_skills: false, ignore_skill_folders: ["~/extra"] });
  for (const field of ['ignore_skill_folders: "not an array"', "ignored: []"]) {
    using invalid = project("", `{ opencode: { ${field} } }`);
    expectOfficeError(await failureOf(invalid.gather), field.split(":")[0]);
  }
});
