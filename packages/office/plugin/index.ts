// What every office needs from OpenCode, for every session in any folder of the office:
//
// - the office's guidance for the session's folder, from instructions.ts, which `office
//   instructions [folder]` also runs. It is attached as a session instruction entry, refreshed on
//   each prompt, so it follows office.yaml and reaches every provider (claude-agent included);
// - every skill in this package's skills/ directory;
// - the `office-executor` MCP server, the office's Executor;
// - the text the office's packages add to every session (`office instructions --packages`), once per session;
// - the `compact_session` tool, from compact-session.ts, which compacts the session calling it;
// - none of the skills in the folders the office's `ignore_claude_synced_skills` and `ignore_skill_folders` settings name.
//
// The office package is built into the `office` tool, which bundles this plugin with what it
// imports into the one index.js delivered to OpenCode; `office sync` restores that copy.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Mcp, Plugin, Skill } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { type AppliedSettings, officeRootAt, officeRootOf, watchAppliedSettings, watchPackageFolder } from "@office/sdk/applied-settings-legacy";
import { compactSessionTool } from "./compact-session.ts";
import { expandFolder, ignoredFolders, inFolders } from "./ignored-skills.ts";
import { officeInstructions } from "./instructions.ts";
import { packageText } from "./package-text.ts";

const settingsOffice = officeRootOf(dirname(fileURLToPath(import.meta.url)));
const skillsDir = join(settingsOffice, ".office/packages/office/skills");

/** A skill as OpenCode registers it: the description from its front matter and the body after it. */
function packageSkill(id: string): Skill.Info {
  const skillFile = join(skillsDir, id, "SKILL.md");
  const text = readFileSync(skillFile, "utf8");
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);

  if (frontMatter === null) throw new Error(`${skillFile} has no front matter`);

  const meta = Bun.YAML.parse(frontMatter[1]);

  if (!meta || typeof meta !== "object" || !("description" in meta) || typeof meta.description !== "string" || !meta.description.trim()) throw new Error(`${skillFile} has no description`);

  // SAFETY: The package uses skill ids as directory names, and the path is absolute.
  return { id, name: id, description: meta.description, path: skillFile, content: text.slice(frontMatter[0].length) } as Skill.Info;
}

/**
 * The office's Executor address or key: in the container, OFFICE_EXECUTOR_URL (http://executor:4400)
 * and OFFICE_EXECUTOR_TOKEN (the office's key). A host server has neither, so `office up` writes
 * them, in either mode, to the gitignored `.opencode/office-executor.url` and
 * `.opencode/office-executor.token`, with Executor's published loopback address.
 */
function executorValue(office: string, variable: string, file: string): string | undefined {
  const fromEnvironment = process.env[variable];

  if (fromEnvironment !== undefined && fromEnvironment !== "") return fromEnvironment;

  const path = join(office, ".opencode", file);

  return existsSync(path) ? readFileSync(path, "utf8").trim() || undefined : undefined;
}

async function register(ctx: Plugin.Context) {
  const office = officeRootAt(ctx.location.directory);
  const reload = () => void ctx.skill.reload().catch(console.error);

  // The setting as the next `office sync` applies it takes effect at once, a folder taken out of
  // it included; another package's settings reload nothing. Until a sync has applied it, the
  // Claude app's folder is ignored.
  const watcher = office === undefined ? undefined : watchAppliedSettings(settingsOffice, "office", (next) => {
    settings = next;
    reload();
  }, console.error);

  // The skill-folder settings as `office sync` last applied them.
  let settings: AppliedSettings | undefined = watcher?.settings;

  // The text last attached to each session, so an unchanged text isn't announced again.
  const attached = new Map<string, string>();

  // One instance per session folder, so the guidance is scoped to that folder.
  await ctx.session.hook("prompt", async ({ sessionID }) => {
    const text = officeInstructions(ctx.location.directory);

    if (text === "" || attached.get(sessionID) === text) return;

    await ctx.session.instructions.entry.put({ sessionID, key: "office", value: text });
    attached.set(sessionID, text);
  });

  // Which loaded skills the office's skill-folder settings hide: those whose file is in one of its
  // folders, as the settings are when they're asked.
  const hidden = (skills: readonly { id: string; path: string }[]): string[] => {
    if (office === undefined) return [];

    const folders = ignoredFolders(settings).map((folder) => expandFolder(folder, homedir(), office));

    if (folders.length === 0) return [];

    return skills.flatMap(skill => inFolders(folders, skill.path) ? [skill.id] : []);
  };

  // OpenCode applies skill transforms in the order they were registered, on every load of the
  // skills, and reads the global and compatibility skill folders in plugins of its own that
  // register after this one. So the removal is registered again, last, whenever a skill it should
  // have removed is still listed: once after startup, and again should a later registration ever
  // follow it. From then on it runs on each load, which OpenCode starts when a folder changes.
  let removal: Registration | undefined;
  let lastHidden: string[] = [];
  let stopped = false;

  const removeIgnored = async (): Promise<void> => {
    if (stopped || hidden((await ctx.skill.list()).data).length === 0) return;

    const earlier = removal;

    removal = await ctx.skill.transform((editor) => {
      try {
        lastHidden = hidden(editor.list());
      } catch (error) {
        console.error("office plugin: cannot find skills in ignored folders:", error);
      }

      for (const id of lastHidden) editor.remove(id);
    });
    await earlier?.dispose();
  };

  // One check after each load of the skills, once the load has finished.
  let check: ReturnType<typeof setTimeout> | undefined;

  const checkAfterLoad = (): void => {
    if (stopped || office === undefined) return;

    clearTimeout(check);
    check = setTimeout(() => void removeIgnored().catch(console.error.bind(console, "office plugin: skills in ignored folders may still be listed:")), 0);
  };

  // Read on each load of the skills, so a restored copy's text arrives without a restart.
  let lastSkills = new Map<string, Skill.Info>();

  await ctx.skill.transform((editor) => {
    try {
      const next = new Map<string, Skill.Info>();

      for (const id of readdirSync(skillsDir)) {
        try {
          next.set(id, packageSkill(id));
        } catch (error) {
          console.error(`office plugin: cannot read ${id}:`, error);
          const earlier = lastSkills.get(id);

          if (earlier) next.set(id, earlier);
        }
      }

      lastSkills = next;
    } catch (error) {
      console.error("office plugin: cannot list skills:", error);
    }

    for (const skill of lastSkills.values()) editor.add(skill);

    checkAfterLoad();
  });

  await ctx.tool.transform((editor) => editor.add(compactSessionTool(async (input) => {
    await ctx.session.compact(input);
  })));

  if (office === undefined) return;

  const packageWatcher = watchPackageFolder(settingsOffice, "office", reload, console.error);

  // A prompt never starts with one still listed.
  await ctx.session.hook("prompt", removeIgnored);

  // What packages add to every session, asked once per session as it starts.
  const shared = new Set<string>();

  await ctx.session.hook("prompt", async ({ sessionID }) => {
    if (shared.has(sessionID)) return;
    shared.add(sessionID);
    const text = await packageText(office);

    if (text !== "") await ctx.session.instructions.entry.put({ sessionID, key: "packages", value: text });
  });

  // Read on each load of the MCP servers. Without an address there is nothing to connect to
  // yet; `office check` says what is missing.
  let lastServer: Mcp.ServerConfig | undefined;

  await ctx.mcp.transform((editor) => {
    try {
      const url = executorValue(office, "OFFICE_EXECUTOR_URL", "office-executor.url");
      const token = executorValue(office, "OFFICE_EXECUTOR_TOKEN", "office-executor.token") ?? "";

      // Browser elicitation turns approvals into links for the user.
      lastServer = url === undefined ? undefined : { type: "remote", url: `${url}/mcp?elicitation_mode=browser`, oauth: false, headers: { Authorization: `Bearer ${token}` } };
    } catch {
      console.error("office plugin: cannot read the Executor connection files");
    }

    if (lastServer) editor.set("office-executor", lastServer);
  });

  return () => {
    stopped = true;
    clearTimeout(check);
    watcher?.close();
    packageWatcher.close();
  };
}

export default {
  id: "office",
  setup: register,
} satisfies Plugin.Plugin;
