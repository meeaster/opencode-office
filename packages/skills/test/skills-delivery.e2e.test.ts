import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { commitProject, standardProgram, typedProject } from "../../../test/support/typed-project.ts";

const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} fixture\n---\n${name}\n`;

test("list shows sources and enablement under setup noise; sync delivers whole folders, excludes exactly those deliveries, and leaves manual skills and their sources", async () => {
  using f = await typedProject();
  const repo = join(f.root, "delivery-handbook");
  git(["init", "-q", "-b", "main", repo]);
  mkdirSync(join(repo, "engineering/review"), { recursive: true });
  mkdirSync(join(repo, "other/lint"), { recursive: true });
  writeFileSync(join(repo, "engineering/review/SKILL.md"), skill("review"));
  writeFileSync(join(repo, "engineering/review/checklist.md"), "check\n");
  writeFileSync(join(repo, "other/lint/SKILL.md"), skill("lint"));
  const ref = commitProject(repo);
  git(["init", "-q", f.dir]);
  f.write("skills/alpha/SKILL.md", skill("alpha"));
  f.write("skills/beta/SKILL.md", skill("beta"));
  f.write(".agents/skills/manual/SKILL.md", skill("manual"));
  f.write("packages/local/index.ts", `
    import { Effect } from "effect";
    import { Package } from "@office/core/sdk";
    import { skills } from "@office/core/skills/handles";
    export const Provider = Package.declare(import.meta.url, { id: "noisy", description: "Noisy", requires: ["skills"] }, Package.define({
      setup: ctx => Effect.suspend(() => {
        console.log("noise on stdout");
        console.error("noise on stderr");
        return skills.add(ctx, { directory: "bundled/zeta" });
      }),
    }));
  `);
  f.write("packages/local/bundled/zeta/SKILL.md", skill("zeta"));
  const sources = [{ folder: "skills" }, { repo, ref, skills: [{ name: "review", path: "engineering/review" }, { name: "lint", path: "other/lint" }] }];
  const select = (enabled: Array<string>) => f.write("office.ts", standardProgram(
    'import { Skills } from "@office/core/skills"; import { Provider } from "@fixture/local";',
    `yield* Skills(${JSON.stringify({ sources, enabled })}); yield* Provider();`,
  ));
  select(["alpha", "review", "zeta"]);
  expect(f.cli(0, "skills", "list")).toContain("isn't fetched yet");
  expect(existsSync(join(f.dir, ".agents/skills/alpha"))).toBe(false);
  const synced = f.cli(0, "sync");

  expect(synced).toContain(`package skills: fetched ${repo} at ${ref.slice(0, 12)}`);
  expect(synced).toContain("package skills: linked .agents/skills/alpha (folder skills)");
  expect(lstatSync(join(f.dir, ".agents/skills/zeta")).isDirectory()).toBe(true);
  expect(f.read(".agents/skills/zeta/SKILL.md")).toBe(skill("zeta"));
  expect(f.read(".agents/skills/review/checklist.md")).toBe("check\n");
  expect(readdirSync(join(f.dir, ".agents/skills")).sort()).toEqual(["alpha", "manual", "review", "zeta"]);

  const result = f.invoke("skills", "list");
  const source = `${repo} at ${ref.slice(0, 12)}`;
  const width = source.length;

  expect(result.status).toBe(0);
  expect(result.stdout).toBe([
    `alpha   ${"folder skills".padEnd(width)}  enabled`,
    `beta    ${"folder skills".padEnd(width)}  available`,
    `lint    ${source}  available`,
    `review  ${source}  enabled`,
    `zeta    ${"package noisy".padEnd(width)}  enabled`,
    "",
  ].join("\n"));
  expect(result.stderr).toContain("noise on stdout");

  const exclude = f.read(".git/info/exclude");

  for (const id of ["alpha", "review", "zeta"]) {
    expect(exclude).toContain(`\n/.agents/skills/${id}\n`);
  }
  expect(exclude).not.toContain("/.agents/skills/manual");
  expect(git(["check-ignore", ".agents/skills/alpha"], f.dir)).toBe(".agents/skills/alpha");
  const untracked = git(["status", "--porcelain", "--untracked-files=all"], f.dir);

  expect(untracked).toContain(".agents/skills/manual/SKILL.md");
  expect(untracked).not.toMatch(/\.agents\/skills\/(alpha|review|zeta)/);
  expect(f.cli(0, "sync", "--packages")).not.toContain("package skills:");
  expect(f.cli(1, "check")).toMatch(/^ok +package skills:/m);

  select(["review"]);
  const disabled = f.cli(0, "sync");

  expect(disabled).toContain("package skills: unlinked .agents/skills/alpha");
  expect(disabled).toContain("package skills: removed skill copy .agents/skills/zeta");
  expect(readdirSync(join(f.dir, ".agents/skills")).sort()).toEqual(["manual", "review"]);
  expect(f.read(".git/info/exclude")).not.toContain("/.agents/skills/alpha");
  expect(existsSync(join(f.dir, "skills/alpha/SKILL.md"))).toBe(true);
  expect(existsSync(join(f.dir, "packages/local/bundled/zeta/SKILL.md"))).toBe(true);
}, 60_000);
