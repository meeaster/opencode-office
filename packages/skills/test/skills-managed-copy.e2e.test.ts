import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "../../../test/support/git.ts";
import { commitProject, standardProgram, typedProject } from "../../../test/support/typed-project.ts";

test("a managed package skill replaces its recorded legacy link and ignores unchanged files when a later sync updates it", async () => {
  using f = await typedProject({ withInstaller: true });
  git(["init", "-q", f.dir]);
  const repo = join(f.root, "managed-copy-offer");
  git(["init", "-q", "-b", "main", repo]);
  mkdirSync(join(repo, "skills/guide"), { recursive: true });
  writeFileSync(join(repo, "skills/guide/SKILL.md"), "Guide\n");
  writeFileSync(join(repo, "skills/guide/notes.md"), "one\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "@team/guides", version: "1.0.0", type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  writeFileSync(join(repo, "index.ts"), `
    import { Package } from "@office/core/sdk";
    import { skills } from "@office/core/skills/handles";
    export const Provider = Package.declare(import.meta.url, { id: "guides", description: "Guides", requires: ["skills"] }, Package.define({
      setup: ctx => skills.add(ctx, { directory: "skills/guide" }),
    }));
  `);
  const manifest = JSON.parse(f.read("package.json"));
  const install = (pin: string) => {
    manifest.dependencies["@team/guides"] = `git+${pathToFileURL(repo)}#${pin}`;
    f.write("package.json", JSON.stringify(manifest));
    f.cli(0, "install", "--resolve");
    expect(f.read("pnpm-lock.yaml")).toContain(pin);
  };
  const select = (enabled: Array<string>) => f.write("office.ts", standardProgram(
    'import { Skills } from "@office/core/skills"; import { Provider } from "@team/guides";',
    `yield* Skills({ enabled: ${JSON.stringify(enabled)} }); yield* Provider();`,
  ));
  select(["guide"]);
  install(commitProject(repo));
  f.cli(0, "sync");
  const copy = join(f.dir, ".agents/skills/guide");
  const receipt = join(f.dir, ".office/skills/links.json");
  const legacy = "../../.office/packages/guides/skills/guide";

  rmSync(copy, { recursive: true });
  symlinkSync(legacy, copy);
  writeFileSync(receipt, JSON.stringify({ links: { ".agents/skills/guide": legacy } }));
  f.cli(0, "sync");

  expect(lstatSync(copy).isDirectory()).toBe(true);
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ links: {}, copies: [".agents/skills/guide"] });
  const marker = join(copy, "SKILL.md");
  const unchanged = lstatSync(marker);
  writeFileSync(join(copy, "notes.md"), "edited\n");
  expect(f.cli(1, "check")).toContain(".agents/skills/guide/notes.md");

  writeFileSync(join(repo, "skills/guide/notes.md"), "two\n");
  install(commitProject(repo));
  expect(f.read(".agents/skills/guide/notes.md")).toBe("edited\n");
  f.cli(0, "sync");
  f.cli(0, "sync");
  expect(lstatSync(marker).ino).toBe(unchanged.ino);
  expect(lstatSync(marker).mtimeMs).toBe(unchanged.mtimeMs);
  expect(readFileSync(join(copy, "notes.md"), "utf8")).toBe("two\n");
  expect(git(["check-ignore", ".agents/skills/guide"], f.dir)).toBe(".agents/skills/guide");
  select([]);
  f.cli(0, "sync");
  expect(existsSync(copy)).toBe(false);
}, 60_000);
