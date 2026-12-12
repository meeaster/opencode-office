import { expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { commitProject, standardProgram, typedProject } from "../../../test/support/typed-project.ts";

test("skills update resolves without delivery; sync consumes stable pins and failed resolution preserves them", async () => {
  using f = await typedProject({ withInstaller: true });
  const repo = join(f.root, "tracked-branch");
  const marker = join(repo, "review/SKILL.md");
  const delivered = ".agents/skills/review/SKILL.md";
  git(["init", "-q", "-b", "main", repo]);
  git(["init", "-q", f.dir]);
  mkdirSync(join(repo, "review"));
  writeFileSync(marker, "one\n");
  const one = commitProject(repo);

  const settings = {
    sources: [{ id: "handbook", repo, track: "main", skills: [{ name: "review", path: "review" }] }],
    enabled: ["review"],
  };
  const program = standardProgram('import { Skills } from "@office/core/skills";', `yield* Skills(${JSON.stringify(settings)});`);
  f.write("office.ts", program);
  const dependencies = f.read("pnpm-lock.yaml");
  expect(f.cli(1, "sync")).toContain("skills.lock has no matching pin for handbook");
  expect(f.cli(0, "skills", "update")).toContain(`pinned ${one} (branch main)`);
  expect(existsSync(join(f.dir, delivered))).toBe(false);
  expect(git(["status", "--porcelain", "--", "skills.lock"], f.dir)).toBe("?? skills.lock");
  const first = f.read("skills.lock");
  f.cli(0, "sync");
  expect(f.read(delivered)).toBe("one\n");

  writeFileSync(marker, "two\n");
  const two = commitProject(repo);
  f.cli(0, "sync");
  expect(f.read("skills.lock")).toBe(first);
  expect(f.read(delivered)).toBe("one\n");
  expect(f.cli(0, "skills", "update")).toContain(`pinned ${one.slice(0, 12)} → ${two}`);
  const lock = f.read("skills.lock");
  expect(JSON.parse(lock)).toEqual({ handbook: { repo, track: "main", commit: two } });
  expect(f.read(delivered)).toBe("one\n");
  expect(f.cli(1, "check")).toContain("skills.lock pins have changed");
  expect(f.cli(0, "skills", "list")).toContain(`${repo} at ${two.slice(0, 12)}`);

  renameSync(marker, join(repo, "README.md"));
  commitProject(repo);
  const refused = f.cli(1, "skills", "update");
  expect(refused).toContain("no SKILL.md");
  expect(refused).toContain(`pin left at ${two.slice(0, 12)}`);
  expect(f.read("skills.lock")).toBe(lock);
  expect(f.read(delivered)).toBe("one\n");

  renameSync(repo, `${repo}.away`);
  expect(f.cli(1, "refresh")).toContain("could not list");
  expect(f.read(delivered)).toBe("one\n");
  expect(f.read("skills.lock")).toBe(lock);
  f.cli(0, "sync");
  expect(f.read(delivered)).toBe("two\n");
  expect(f.read("office.ts")).toBe(program);
  expect(f.read("pnpm-lock.yaml")).toBe(dependencies);
}, 45_000);
