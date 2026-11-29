import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Location, Plugin, Skill } from "@opencode/plugin";
import type { Plugin as EffectPlugin } from "@opencode/plugin/effect";
import type { SkillEditor } from "@opencode/plugin/promise/skill";
import { Effect } from "effect";

import type { AppliedSettings } from "../../sdk/applied-settings-legacy.ts";
import { effectPluginContext, officePlugin, pluginContext, skillEditor, startPlugin } from "../support/plugin-office.fixture.ts";

const cases: { name: string; id: string; settings: AppliedSettings }[] = [
  { name: "artifact-share", id: "share-artifact", settings: {} },
  { name: "aws-emulator", id: "floci", settings: { port: 4566, ui_port: 4500, storage: "memory" } },
  { name: "browser", id: "browser-automation", settings: { agent_browser_tools: "", browse: false, system_chrome: false } },
  { name: "design", id: "doop", settings: { port: 41441, url: "", executor_app: true, oauth: true } },
  { name: "knowledge", id: "knowledge-base", settings: {} },
  { name: "office", id: "opencode-plugin", settings: {} },
];

for (const { name, id, settings } of cases) {
  test(`${name} keeps its last good skill on reload and reads the repaired file`, async () => {
    const office = mkdtempSync(join(tmpdir(), `${name}-skills-`));
    let close: Plugin.Cleanup | void = undefined;

    try {
      const plugin = await officePlugin<Plugin.Plugin | EffectPlugin.Plugin>(name, office, { [name]: settings });
      const transforms: ((editor: SkillEditor) => void)[] = [];
      const registration = { dispose: async () => {} };
      // SAFETY: The fixture creates an absolute directory, the only location field the plugin uses.
      const location = { directory: office } as Location.Info;

      const skills = () => {
        const added = new Map<string, Skill.Info>();

        for (const transform of transforms) transform(skillEditor(skill => { added.set(skill.id, skill); }));

        return added;
      };

      if ("effect" in plugin) {
        const registered = { dispose: Effect.void };

        close = await startPlugin(plugin, effectPluginContext({
          location,
          skill: { transform: callback => Effect.sync(() => (transforms.push(callback), registered)), reload: () => Effect.void },
          session: { hook: () => Effect.succeed(registered) },
          mcp: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
        }));
      } else {
        close = await plugin.setup(pluginContext({
          location,
          skill: {
            async transform(callback) {
              transforms.push(callback);

              return registration;
            },
            list: async () => ({ data: [], location }),
            reload: async () => {},
          },
          session: { hook: async () => registration },
          mcp: { transform: async () => registration },
          tool: { transform: async () => registration },
        }));
      }

      const original = skills().get(id);

      expect(original).toBeDefined();

      if (!original) throw new Error(`${id} did not register`);
      const text = readFileSync(original.path, "utf8");

      rmSync(original.path);
      expect(skills().get(id)).toEqual(original);

      writeFileSync(original.path, "---\ndescription: [unterminated\n---\nBroken.\n");
      expect(skills().get(id)).toEqual(original);

      writeFileSync(original.path, "---\ndescription: Looks valid\n---not-a-delimiter\nBroken.\n");
      expect(skills().get(id)).toEqual(original);

      writeFileSync(original.path, `---\nname: ${id}\ndescription: "Fixed: reload works"\n---\n${text}`);
      const repaired = skills().get(id);

      expect(repaired?.description).toBe("Fixed: reload works");
      expect(repaired?.content).toContain(text);
    } finally {
      await close?.();
      rmSync(office, { recursive: true, force: true });
    }
  });
}
