// Connects every session to the office's Doop as the `doop` MCP server, and registers the package's
// doop skill. When the office turns on `executor_app`, sessions reach Doop through the package's
// doop Executor app instead, and this plugin registers no MCP server, so the tools aren't offered
// twice.
//
// Without the app, sessions authenticate with a Doop agent key, which acts as the account that minted it on every
// request. OAuth can't work from the office's container: Doop names its BETTER_AUTH_URL, the
// browser's localhost address, as the authorization server, which the container can't reach. The
// key lives in the office's `.opencode/doop/agent-key`, which the package's seed keeps out of
// git; the office folder is the one place both a container session and a host session can read.
//
// The office bundles it with the applied settings reader into the one index.js an office holds,
// so it runs with nothing installed.
import { existsSync, readFileSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Mcp, Plugin, Skill } from "@opencode/plugin";
import { type AppliedSettings, officeRootOf, watchAppliedSettings, watchPackageFolder } from "@office/sdk/applied-settings-legacy";

type Settings = { port: number; url: string; executorApp: boolean; oauth: boolean };

const packageOffice = officeRootOf(dirname(fileURLToPath(import.meta.url)));
const skillFile = join(packageOffice, ".office/packages/design/skills/doop/SKILL.md");

/** The package's applied settings, defaults included. */
function settingsOf(read: AppliedSettings): Settings {
  return { port: Number(read.port), url: String(read.url), executorApp: String(read.executor_app) === "true", oauth: String(read.oauth) === "true" };
}

/**
 * The address the user's browser opens, and Doop advertises, by the rule the package's compose file
 * and Executor app follow: the url setting; else http://doop.localhost:<port> when sessions sign in
 * to Doop through the Executor app, a name the browser and Executor's container both reach; else
 * http://localhost:<port>.
 */
function browserAddress(settings: Settings): string {
  if (settings.url !== "") return settings.url.replace(/\/+$/, "");

  return settings.executorApp && settings.oauth ? `http://doop.localhost:${settings.port}` : `http://localhost:${settings.port}`;
}

/**
 * The address this OpenCode server reaches Doop at: by its service name on the compose network
 * from the office's `opencode` container, which sets OFFICE_CONTAINER=1, else the loopback port
 * on the host. Doop listens on the published port inside its container too.
 */
function serverAddress(settings: Settings): string {
  return process.env.OFFICE_CONTAINER === "1" ? `http://doop:${settings.port}` : `http://localhost:${settings.port}`;
}

const executorConnection =
  "Sessions reach it through Executor: the `doop` app's tools, found with office-executor's search, as described under \"Through Executor\". There is no `doop` MCP server.";

const keyFileConnection = "Sessions reach it as the `doop` MCP server, with the agent key file, as described under \"With the agent key file\".";

/** The skill as OpenCode registers it, with where this office's Doop opens. */
function doopSkill(settings: Settings): Skill.Info {
  const text = readFileSync(skillFile, "utf8");
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);

  if (frontMatter === null) throw new Error(`${skillFile} has no front matter`);

  const meta = Bun.YAML.parse(frontMatter[1]);

  if (!meta || typeof meta !== "object" || !("description" in meta) || typeof meta.description !== "string" || !meta.description.trim()) throw new Error(`${skillFile} has no description`);

  // SAFETY: The fixed id and name and the absolute path satisfy OpenCode's string brands.
  return {
    id: "doop",
    name: "doop",
    description: meta.description,
    path: skillFile,
    content: `${text.slice(frontMatter[0].length)}\n## This office's Doop\n\nThe user opens it at ${browserAddress(settings)}. ${settings.executorApp ? executorConnection : keyFileConnection}\n`,
  } as Skill.Info;
}

export default {
  id: "design",
  async setup(ctx) {
    const reload = () => {
      void ctx.skill.reload().catch(console.error);
      void ctx.mcp.reload().catch(console.error);
    };

    // The settings `office sync` last applied in the office holding the package. Only a change to
    // this package's reloads, not another package's.
    const appliedWatcher = watchAppliedSettings(packageOffice, "design", (next) => {
      applied = next;
      reload();
    }, console.error);

    let applied = appliedWatcher.settings;

    const packageWatcher = watchPackageFolder(packageOffice, "design", reload, console.error);

    const settingsWatcher = {
      close() {
        appliedWatcher.close();
        packageWatcher.close();
      },
    };

    // Without applied settings there is no address to give yet: the skill and server are
    // registered once a sync applies them.
    let lastSkill: Skill.Info | undefined;

    await ctx.skill.transform((editor) => {
      if (applied === undefined) return;

      try {
        lastSkill = doopSkill(settingsOf(applied));
      } catch (error) {
        console.error("design plugin: cannot read doop:", error);
      }

      if (lastSkill) editor.add(lastSkill);
    });

    const keyDir = join(packageOffice, ".opencode/doop");
    const keyFile = join(keyDir, "agent-key");

    // Read on each load of the MCP servers. Without a key there is nothing to connect with yet; the
    // skill tells the agent how the user creates one.
    let lastServer: Mcp.ServerConfig | undefined;

    await ctx.mcp.transform((editor) => {
      if (applied === undefined) return;

      try {
        const settings = settingsOf(applied);
        const key = !settings.executorApp && existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "";

        lastServer = key === "" ? undefined : { type: "remote", url: `${serverAddress(settings)}/mcp`, oauth: false, headers: { Authorization: `Bearer ${key}` } };
      } catch {
        console.error("design plugin: cannot read the Doop agent key:", keyFile);
      }

      if (lastServer) editor.set("doop", lastServer);
    });

    // OpenCode doesn't load its MCP servers again by itself when the key is saved, replaced or
    // deleted, so sessions would wait for a restart. The folder comes from the package's seed.
    if (!existsSync(keyDir)) return () => settingsWatcher.close();

    const watcher = watch(keyDir, (_event, file) => {
      if (file === "agent-key") void ctx.mcp.reload().catch(console.error);
    });

    return () => {
      settingsWatcher.close();
      watcher.close();
    };
  },
} satisfies Plugin.Plugin;
