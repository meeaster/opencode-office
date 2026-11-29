// Discovers maintained articles and registers this package's authoring skill. Legacy free-form
// articles stay discoverable until the office explicitly migrates them. No knowledge is written.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin, Skill } from "@opencode/plugin";
import { officeRootOf } from "@office/sdk/applied-settings-legacy";

function description(header: string): string | undefined {
  const meta = Bun.YAML.parse(header);

  if (meta && typeof meta === "object" && "description" in meta && typeof meta.description === "string" && meta.description.trim()) return meta.description;
}

function articleDescription(markdown: string): string | undefined {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);

  if (!header) return;

  try {
    return description(header[1]);
  } catch {
    // Legacy files with invalid front matter are still listed by path.
  }
}

function listing(office: string, knowledge: string): string {
  const articles: string[] = [];
  const legacy: string[] = [];
  const paths = existsSync(knowledge) ? readdirSync(knowledge, { recursive: true, encoding: "utf8" }).sort() : [];

  for (const path of paths) {
    const parts = path.split(sep);

    if (!path.endsWith(".md") || ["README.md", "AGENTS.md", "origins.md"].includes(basename(path))) continue;

    if (parts.some((part) => part.startsWith(".")) || ["references", "sources", "evidence"].includes(parts[0])) continue;

    const about = articleDescription(readFileSync(join(knowledge, path), "utf8"));
    const location = relative(office, join(knowledge, path));
    const line = about === undefined ? `- \`${location}\`` : `- \`${location}\`: ${about}`;

    if (parts[0] === "articles") articles.push(line);
    else legacy.push(line);
  }

  return [
    "# Knowledge",
    "",
    "Paths are relative to the office root. Before looking up or changing knowledge, read `knowledge/AGENTS.md` if present. Proactively read articles whose descriptions match the task.",
    "",
    "Suggest a concrete durable addition or update only when it would save future research, preferably in an existing article. Write or capture only when asked or explicitly assigned. A suspected stale claim may justify a suggestion, not an automatic refresh. Re-check only when asked. There is no automatic curation or ongoing maintenance.",
    "",
    "Load `knowledge-base` before an assigned change. 'Save this' preserves a source or evidence; 'write this up' synthesizes maintained articles.",
    "",
    ...(articles.length > 0 ? articles : ["No articles yet."]),
    ...(legacy.length > 0 ? ["", "## Legacy articles", "", "These remain readable. Conversion to articles/ with provenance requires an explicit migration; sync does not move or rewrite them.", "", ...legacy] : []),
  ].join("\n");
}

export default {
  id: "knowledge",
  async setup(ctx) {
    const office = officeRootOf(dirname(fileURLToPath(import.meta.url)));
    const knowledge = join(office, "knowledge");
    const path = join(office, ".office/packages/knowledge/skills/knowledge-base/SKILL.md");
    let last: Skill.Info | undefined;

    await ctx.skill.transform((editor) => {
      try {
        const text = readFileSync(path, "utf8");
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
        const about = header && description(header[1]);

        if (!header || !about) throw new Error(`${path} needs front matter with a description`);

        // SAFETY: The fixed id and name and the absolute path satisfy OpenCode's string brands.
        last = { id: "knowledge-base", name: "knowledge-base", description: about, path, content: text.slice(header[0].length) } as Skill.Info;
      } catch (error) {
        console.error("knowledge plugin: cannot read knowledge-base:", error);
      }

      if (last) editor.add(last);
    });

    // The text last attached to each session, so an unchanged list isn't announced again.
    const attached = new Map<string, string>();

    await ctx.session.hook("prompt", async ({ sessionID }) => {
      const text = listing(office, knowledge);

      if (attached.get(sessionID) === text) return;

      await ctx.session.instructions.entry.put({ sessionID, key: "knowledge", value: text });
      attached.set(sessionID, text);
    });
  },
} satisfies Plugin.Plugin;
