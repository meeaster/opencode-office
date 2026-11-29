// Gives every session the package's share-artifact skill. A package reaches OpenCode only through
// its plugin, so the skill is registered here instead of being linked into .opencode/skills/.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin, Skill } from "@opencode/plugin";
import { officeRootOf } from "@office/sdk/applied-settings-legacy";

const office = officeRootOf(dirname(fileURLToPath(import.meta.url)));
const file = join(office, ".office/packages/artifact-share/skills/share-artifact/SKILL.md");

/** The skill as OpenCode registers it: the description from its front matter and the body after it. */
function shareArtifact(): Skill.Info {
  const text = readFileSync(file, "utf8");
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);

  if (frontMatter === null) throw new Error(`${file} has no front matter`);

  const meta = Bun.YAML.parse(frontMatter[1]);

  if (!meta || typeof meta !== "object" || !("description" in meta) || typeof meta.description !== "string" || !meta.description.trim()) throw new Error(`${file} has no description`);

  // SAFETY: The fixed id and name and the absolute path satisfy OpenCode's string brands.
  return {
    id: "share-artifact",
    name: "share-artifact",
    description: meta.description,
    // Its references/ are read relative to this path.
    path: file,
    content: text.slice(frontMatter[0].length),
  } as Skill.Info;
}

export default {
  id: "artifact-share",
  async setup(ctx) {
    // Read on each load of the skills, so an updated package's text arrives without a restart.
    let last: Skill.Info | undefined;

    await ctx.skill.transform((editor) => {
      try {
        last = shareArtifact();
      } catch (error) {
        console.error("artifact-share plugin: cannot read share-artifact:", error);
      }

      if (last) editor.add(last);
    });
  },
} satisfies Plugin.Plugin;
