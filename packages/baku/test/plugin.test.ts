import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { run } from "../../../test/support/effect.ts";
import { bundlePlugin, importPlugin, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

test("Baku offers matching style-pack guidance with plain colons and keeps Windows instructions on baku", async () => {
  const office = mkdtempSync(join(tmpdir(), "baku-office-"));
  const plugin = join(office, ".opencode/plugins/baku");
  const pack = join(office, ".office/data/baku/style-pack");
  const data = join(process.env.XDG_DATA_HOME!, "baku");
  const version = join(data, "versions/0.7.0");
  const base = join(version, "skills/baku");
  for (const dir of [plugin, pack, base]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(version, join(data, "current"));
  writeFileSync(join(base, "SKILL.md"), "---\nname: baku\ndescription: Edit scenes\n---\nEdit");
  writeFileSync(join(pack, "SKILL.md"), "---\nname: style-pack\ndescription: Generic: no story.\n---\nStyle");
  writeFileSync(join(office, "package.json"), '{"office":{"format":1}}');
  await run(writeAppliedSnapshot(office, { baku: { windows_blender: true, wsl_hip: true } }));
  const entry = join(plugin, "index.js");
  writeFileSync(entry, await run(bundlePlugin("baku")));
  const delivered = await importPlugin<Host>(entry);

  const load = async (release: string) => {
    writeFileSync(join(pack, ".version"), release);
    const skills = new Map<string, string>();
    const close = await startPlugin(delivered, {
      skill: {
        transform: callback => Effect.sync(() => {
          callback(skillEditor(skill => { skills.set(skill.id, `${skill.description}\n${skill.content}`); }));
          return { dispose: Effect.void };
        }),
        reload: () => Effect.void,
      },
    });
    await close();
    return skills;
  };
  expect((await load("0.6.1")).has("style-pack")).toBe(false);
  const skills = await load("0.7.0");
  expect(skills.get("baku")).toContain("Windows GPU rendering");
  expect(skills.get("baku")).toContain("launcher sets up HIP");
  expect(skills.get("style-pack")).toBe("Generic: no story.\nStyle");
});
