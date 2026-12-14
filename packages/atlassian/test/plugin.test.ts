import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Skill } from "@opencode/plugin/effect";
import { Effect } from "effect";
import { run } from "../../../test/support/effect.ts";
import { bundlePlugin, importPlugin, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

test("OpenCode gets only the three bundled skills with their local references, even without a TWG profile", async () => {
  const root = mkdtempSync(join(tmpdir(), "twg-skills-"));
  try {
    const data = join(root, ".office/data/atlassian");
    const entry = join(root, ".opencode/plugins/atlassian/index.js");
    mkdirSync(data, { recursive: true });
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"office":{"format":1}}');
    writeFileSync(entry, await run(bundlePlugin("atlassian")));
    const tool = join(root, "twg");
    writeFileSync(tool, `#!/bin/bash
set -eu
[[ $* == "skills install --local --yes --agent opencode" ]]
mkdir -p .agents/skills
for id in twg twg-jira twg-confluence twg-setup; do
  dir="$HOME/.config/twg/skills/$id"
  mkdir -p "$dir/references"
  printf -- '---\\nname: %s\\ndescription: >\\n  Use %s\\n---\\n# %s\\n' "$id" "$id" "$id" > "$dir/SKILL.md"
  echo "$id" > "$dir/references/read.md"
  ln -s "$dir" ".agents/skills/$id"
done
`, { mode: 0o755 });
    const result = Bun.spawnSync(["bash", join(import.meta.dirname, "../collect-skills.sh")], {
      cwd: root, env: { PATH: process.env.PATH, HOME: join(root, "owner"), OFFICE_TOOL: tool, OFFICE_PACKAGE_DATA: data },
    });
    expect(result.exitCode).toBe(0);
    expect(await Bun.file(join(root, "owner/.config/twg/skills/twg/SKILL.md")).exists()).toBe(false);

    const plugin = await importPlugin<Host>(entry);
    const skills: Array<Skill.Info> = [];
    const close = await startPlugin(plugin, {
      skill: {
        transform: callback => Effect.sync(() => {
          callback(skillEditor(skill => { skills.push(skill); }));
          return { dispose: Effect.void };
        }),
        reload: () => Effect.void,
      },
    });
    await close();
    expect(skills.map(skill => String(skill.id)).sort()).toEqual(["twg", "twg-confluence", "twg-jira"]);
    for (const skill of skills) {
      expect(skill.content).toContain(`# ${skill.id}\n`);
      expect(skill.content).not.toContain("description:");
      expect(readFileSync(join(dirname(skill.path), "references/read.md"), "utf8").trim()).toBe(skill.id);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
