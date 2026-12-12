import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { command, fixture, write } from "./opencode-scope.fixture.ts";

test("ownership by target: Office's plugin links are recognized and withdrawn by their text; the owner's entries, name clashes and skill folders are left alone", async () => {
  using f = await fixture();
  const path = (file: string) => join(f.dir, file);
  const plugins = path(".opencode/plugins");
  const skills = path(".opencode/skills");
  const repoSkills = path("repos/builder/.opencode/skills");
  write(path("skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: fixture\n---\n");

  // The owner's entries: a real plugin folder, a link elsewhere, a file, a real skill folder, and
  // links to skills: none is Office's, the ones earlier releases wrote included.
  write(path(".opencode/plugins/owner-plugin/index.js"), command("owner-plugin"));
  symlinkSync("../../repos/builder/extensions/local", join(plugins, "owner-link"));
  write(join(plugins, "notes.txt"), "owner\n");
  write(join(skills, "owner-skill/SKILL.md"), "---\nname: owner-skill\ndescription: fixture\n---\n");
  symlinkSync("../../skills/alpha", join(skills, "alpha"));
  mkdirSync(repoSkills, { recursive: true });
  symlinkSync("../../../../skills/alpha", join(repoSkills, "alpha"));
  // A legacy copy-source link is the owner's now. A clone link is recognized by text.
  symlinkSync("../../.office/packages/gone/plugin", join(plugins, "gone"));
  symlinkSync("../../.office/plugins/old-clone", join(plugins, "old-clone"));

  const owner = () => [readlinkSync(join(plugins, "owner-link")), readFileSync(join(plugins, "notes.txt"), "utf8"), readlinkSync(join(skills, "alpha")), readlinkSync(join(repoSkills, "alpha")), existsSync(path(".opencode/plugins/owner-plugin/index.js")), existsSync(join(skills, "owner-skill/SKILL.md"))];
  const kept = owner();

  f.select("basic");
  const first = await f.run(["sync"]);
  expect(readlinkSync(join(plugins, "gone"))).toBe("../../.office/packages/gone/plugin");

  expect(first).not.toContain("linked .opencode/plugins/common");
  // No skill is delivered without the skills package: no link line, and no link folder.
  expect(first).not.toMatch(/linked \.(?:opencode|agents)\/skills\//);
  expect(existsSync(path(".agents/skills"))).toBe(false);
  expect(readdirSync(skills).sort()).toEqual(["alpha", "owner-skill"]);
  expect(lstatSync(join(plugins, "common")).isDirectory()).toBe(true);

  expect(owner()).toEqual(kept);
  expect(await f.run(["sync"])).not.toMatch(/linked|unlinked/);

  // A name clash with an owner entry is refused and reported; the owner's entry stays.
  rmSync(join(plugins, "common"), { recursive: true });
  write(join(plugins, "common/index.js"), "// the owner's own common\n");
  expect(await f.run(["sync"], 1)).toContain("cannot replace unowned or changed plugin");
  expect(readFileSync(join(plugins, "common/index.js"), "utf8")).toBe("// the owner's own common\n");
  rmSync(join(plugins, "common"), { recursive: true });
  symlinkSync("../../repos/builder/extensions/local", join(plugins, "common"));
  expect(await f.run(["sync"], 1)).toContain("cannot replace unowned or changed plugin");
  expect(readlinkSync(join(plugins, "common"))).toBe("../../repos/builder/extensions/local");
  await f.run(["cron", "list"]); // A plugin destination collision is not a broken cron provider.

  rmSync(join(plugins, "common"));
  await f.run(["sync"]);
  f.select();
  expect(await f.run(["sync"])).toContain("removed plugin .opencode/plugins/common");
  expect(readdirSync(plugins)).not.toContain("common");
  expect(readdirSync(skills).sort()).toEqual(["alpha", "owner-skill"]);
  expect(readdirSync(repoSkills)).toEqual(["alpha"]);
  expect(owner()).toEqual(kept);
  expect(readFileSync(path("repos/builder/.opencode/plugins/independent.js"), "utf8")).toBe(command("native-command"));
  expect(readdirSync(plugins)).not.toContain("old-clone");
}, 60_000);
