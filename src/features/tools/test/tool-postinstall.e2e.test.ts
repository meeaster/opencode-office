import { expect, test } from "bun:test";
import { existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";
import { git } from "../../../../test/support/git.ts";
import { run } from "../../../../test/support/effect.ts";
import { editLock } from "../../../versions.ts";
import { example, jq, ran, read } from "./tool-postinstall.fixture.ts";

test("postinstall tracks applied releases, verifies every executable and honors force", async () => {
  using f = await lifecycleProject();
  const { receipt, delivery } = await example(f);
  git(["init", "-q", f.dir]);
  expect(f.sync().match(/enabled skills spec-review are deferred: missing folder \.office\/data\/spec-kit\/skills/g)).toHaveLength(1);
  expect(existsSync(receipt)).toBe(false);
  const first = f.cli(0, "up");
  expect(first).toContain(ran);
  expect(first).toContain("copied skill .agents/skills/spec-review");
  expect(read(join(f.home, "staging"))).toBe("installed jq\n");
  expect(f.read(".office/data/shell-kit/home").trim()).toBe(f.home);
  expect(lstatSync(delivery).isDirectory()).toBe(true);
  expect(read(join(delivery, "SKILL.md"))).toContain('profile: "original"');
  expect(git(["check-ignore", ".agents/skills/spec-review/SKILL.md"], f.dir)).toContain(".agents/skills/spec-review/");
  expect(f.cli(0, "skills", "list")).toContain("spec-review");
  expect(f.cli(0, "tools", "postinstall", "spec-kit")).not.toContain(ran);
  await run(editLock(f.dir, sections => {
    const held = sections.tools.get(jq);
    if (!held) {
      throw new Error("missing jq");
    }
    sections.tools.set(jq, { ...held, version: "1.8.2" });
  }));
  expect(f.cli(0, "up")).not.toContain(ran);
  expect(f.cli(0, "up", "--upgrade")).toContain(`tool jq 1.8.2 ${ran}`);
  expect(read(join(f.home, "staging"))).toBe("installed jq\ninstalled jq\n");
  expect(f.cli(0, "tools", "postinstall", "spec-kit", "--force")).toContain(ran);
  const helper = realpathSync(join(f.state, "tools/current/bin/helper"));
  writeFileSync(helper, "#!/bin/sh\nexit 99\n");
  expect(f.cli(1, "tools", "postinstall", "shell-kit", "--force")).toContain("its applied executable helper");
}, 45_000);
