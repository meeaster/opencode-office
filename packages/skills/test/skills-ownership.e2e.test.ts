import { expect, test } from "bun:test";
import { existsSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";

const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} fixture\n---\n${name}\n`;

test("an occupied destination, a lost receipt or an enabled ID nobody offers stops sync before later delivery, naming it, without undoing earlier steps", async () => {
  using f = await typedProject();
  git(["init", "-q", f.dir]);
  f.write("skills/alpha/SKILL.md", skill("alpha"));
  f.write("skills/beta/SKILL.md", skill("beta"));
  const select = (enabled: Array<string>, later = false) => f.write("office.ts", standardProgram(
    `import { Skills } from "@office/core/skills"; ${later ? 'import { Provider } from "@fixture/local";' : ""}`,
    `yield* Skills({ sources: [{ folder: "skills" }], enabled: ${JSON.stringify(enabled)} }); ${later ? "yield* Provider();" : ""}`,
  ));
  select(["alpha"]);
  f.cli(0, "sync");
  const exclusions = () => f.read(".git/info/exclude").split("\n").filter(line => line.includes(".agents/skills/"));
  const before = exclusions();

  // A dangling link of the owner's at beta's destination, and a plugin package selected since.
  symlinkSync("../../nowhere", join(f.dir, ".agents/skills/beta"));
  f.write("packages/local/index.ts", `
    import { Package } from "@office/core/sdk";
    import { opencode } from "@office/core/opencode/handles";
    export const Provider = Package.declare(import.meta.url, { id: "later", description: "Later", requires: ["opencode"] }, Package.define({
      setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" }),
    }));
  `);
  f.write("packages/local/plugin/index.js", "export default {}\n");
  select(["alpha", "beta", "ghost"], true);
  const stopped = f.cli(1, "sync");

  expect(stopped).toContain("no skill delivery changed: skill ghost is enabled, but no source offers it; .agents/skills/beta is already there and isn't a delivery this package recorded");
  expect(f.read(".office/packages/later/plugin/index.js")).toContain("export default");
  expect(existsSync(join(f.dir, ".opencode/plugins/later"))).toBe(false);
  expect(readlinkSync(join(f.dir, ".agents/skills/beta"))).toBe("../../nowhere");
  expect(exclusions()).toEqual(before);

  // Without its receipt, the package's own link counts as the owner's: reported, never taken over.
  rmSync(join(f.dir, ".agents/skills/beta"));
  rmSync(join(f.dir, ".office/skills/links.json"));
  select(["alpha"], true);
  expect(f.cli(1, "sync")).toContain(".agents/skills/alpha is already there and isn't a delivery this package recorded");
  expect(f.cli(1, "check")).toContain("Application incomplete");
  rmSync(join(f.dir, ".agents/skills/alpha"));
  f.cli(0, "sync");
  expect(readlinkSync(join(f.dir, ".agents/skills/alpha"))).toBe("../../skills/alpha");
  expect(existsSync(join(f.dir, ".opencode/plugins/later/index.js"))).toBe(true);
  expect(git(["check-ignore", ".agents/skills/alpha"], f.dir)).toBe(".agents/skills/alpha");

  // The owner replaces the recorded link with a folder: sync refuses and stops, and Git shows the
  // folder, while every other exclusion stays.
  const excluded = f.read(".git/info/exclude");
  rmSync(join(f.dir, ".agents/skills/alpha"));
  f.write(".agents/skills/alpha/SKILL.md", skill("owner"));
  const replaced = f.cli(1, "sync");

  expect(replaced).toContain(".agents/skills/alpha is already there and isn't a delivery this package recorded");
  expect(f.read(".agents/skills/alpha/SKILL.md")).toBe(skill("owner"));
  expect(git(["status", "--porcelain", "--untracked-files=all"], f.dir)).toContain(".agents/skills/alpha/SKILL.md");
  expect(git(["check-ignore", ".opencode/plugins/later/index.js"], f.dir)).toBe(".opencode/plugins/later/index.js");
  expect(f.read(".git/info/exclude")).toBe(excluded.replace("/.agents/skills/alpha\n", ""));
  expect(f.cli(1, "sync")).toContain(".agents/skills/alpha is already there");
}, 60_000);
