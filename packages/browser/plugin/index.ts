// Gives every session the office's browser tools as MCP servers, each only where its command is
// installed, and registers the package's browser-automation skill. (OpenCode ships a skill named
// `browser` itself, for its in-app browser.)
//
// - agent-browser drives a headless Chromium of its own: the executable Office activated. It
//   launches AGENT_BROWSER_EXECUTABLE_PATH when that is set: Google Chrome from apt on a machine
//   that opted in (system_chrome), which the office's environment file sets and the server has
//   from its start.
// - Browse drives the user's own Chrome through its relay and extension. The package's install script puts the binary in ~/.local/bin, as Browse's installer does (or
//   $XDG_BIN_HOME, or $OPENCODE_BROWSER_HOME/bin), and those are the only places this looks:
//   xdg-utils ships an unrelated `browse` on the PATH.
//
// A missing command registers nothing, and nothing here fails a session. The office bundles it
// with the applied settings reader into the one index.js an office holds, so it runs with nothing
// installed.
import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin, Skill } from "@opencode/plugin";
import { type AppliedSettings, officeRootOf, watchAppliedSettings, watchPackageFolder } from "@office/sdk/applied-settings-legacy";
import { currentLink, readLocation, resolveTool, toolsLocationPath } from "@office/tools/applied-legacy";
import { agentBrowser } from "../tool.ts";

type Settings = { agentBrowserTools: string; browse: boolean; systemChrome: boolean };

const office = officeRootOf(dirname(fileURLToPath(import.meta.url)));
const packageDir = join(office, ".office/packages/browser");

const skillFile = join(packageDir, "skills/browser-automation/SKILL.md");

const defaults: Settings = { agentBrowserTools: "core", browse: true, systemChrome: false };

function settingsOf(read: AppliedSettings): Settings {
  return {
    agentBrowserTools: String(read.agent_browser_tools ?? defaults.agentBrowserTools).replaceAll(/\s+/g, ""),
    browse: String(read.browse ?? defaults.browse) !== "false",
    systemChrome: String(read.system_chrome ?? defaults.systemChrome) === "true",
  };
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);

    return true;
  } catch {
    return false;
  }
}

function watchToolFile(path: string, changed: () => void): () => void {
  const identity = () => {
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });

      return entry === undefined ? undefined : `${entry.ino}:${entry.mtimeMs}`;
    } catch {
      return undefined;
    }
  };

  // Take the baseline now: activation can replace a missing link before the first poll.
  let previous = identity();

  const timer = setInterval(() => {
    const next = identity();

    if (previous === next) return;
    previous = next;
    changed();
  }, 1500).unref();

  return () => clearInterval(timer);
}

/** Browse's binary, where its installer puts it. */
function findBrowse(): string | undefined {
  const dirs = [
    ...(process.env.OPENCODE_BROWSER_HOME ? [join(process.env.OPENCODE_BROWSER_HOME, "bin")] : []),
    ...(process.env.XDG_BIN_HOME ? [process.env.XDG_BIN_HOME] : []),
    join(homedir(), ".local/bin"),
  ];

  return dirs.map((dir) => join(dir, "browse")).find(executable);
}

/** Each server this session gets, by name, with its command; why each other one is absent; and notes on what they drive. */
type Servers = { present: Map<string, string[]>; absent: string[]; notes: string[] };

/** Which browser agent-browser launches from this server, and whether the server predates the office's choice. */
function launchNotes(settings: Settings): string[] {
  const path = process.env.AGENT_BROWSER_EXECUTABLE_PATH;

  if (path !== undefined && path !== "") return [`\`agent-browser\` launches \`${path}\` (AGENT_BROWSER_EXECUTABLE_PATH)${executable(path) ? "" : ", which isn't an executable file on this machine, so launches fail"}, with a temporary profile of its own`];

  if (settings.systemChrome) {
    return ["`agent-browser` launches its own Chrome for Testing: the package's `system_chrome` is on, but this OpenCode server's environment has no AGENT_BROWSER_EXECUTABLE_PATH. The office's environment file sets it where the setup applies (`office check` says), and the server gets it when it restarts, which office setup offers"];
  }

  return [];
}

function servers(settings: Settings): Servers {
  const present = new Map<string, string[]>();
  const absent: string[] = [];
  const browse = findBrowse();

  if (settings.agentBrowserTools === "") absent.push("`agent-browser`: turned off (the package's `agent_browser_tools` setting is empty)");
  else {
    try {
      const resolved = resolveTool(office, agentBrowser);

      if (resolved.status === "ready") present.set("agent-browser", [resolved.path, "mcp", "--tools", settings.agentBrowserTools]);
      else if (resolved.status === "missing") absent.push("`agent-browser`: no applied executable; `office up` activates it");
      else if (resolved.status === "upgrade-pending") absent.push(`\`agent-browser\`: applied version ${resolved.version} is below ${agentBrowser.minimum}; run \`office up --upgrade\``);
      else absent.push(`\`agent-browser\`: ${resolved.message}`);
    } catch (error) {
      absent.push(`\`agent-browser\`: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!settings.browse) absent.push("`browse`: turned off (the package's `browse` setting is false)");
  else if (browse === undefined) {
    absent.push("`browse`: not installed yet. `office up` installs it once (or `mise install`, or `mise run browser:install`); it updates itself after that, and the user pairs Chrome once with `~/.local/bin/browse pair`");
  } else present.set("browse", [browse, "mcp"]);

  return { present, absent, notes: present.has("agent-browser") ? launchNotes(settings) : [] };
}

/** The skill as OpenCode registers it, with which servers this session has. */
function browserSkill(settings: Settings): Skill.Info {
  const text = readFileSync(skillFile, "utf8");
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);

  if (frontMatter === null) throw new Error(`${skillFile} has no front matter`);

  const meta = Bun.YAML.parse(frontMatter[1]);

  if (!meta || typeof meta !== "object" || !("description" in meta) || typeof meta.description !== "string" || !meta.description.trim()) throw new Error(`${skillFile} has no description`);

  const { present, absent, notes } = servers(settings);

  const available = [...[...present].map(([name, command]) => `- \`${name}\`: registered, running \`${command.join(" ")}\``), ...absent.map((reason) => `- ${reason}`), ...notes.map((note) => `- ${note}`)];

  // SAFETY: The fixed id and name and the absolute path satisfy OpenCode's string brands.
  return {
    id: "browser-automation",
    name: "browser-automation",
    description: meta.description,
    path: skillFile,
    content: `${text.slice(frontMatter[0].length)}\n## This session's servers\n\n${available.join("\n")}\n`,
  } as Skill.Info;
}

export default {
  id: "browser",
  async setup(ctx) {
    const reload = () => {
      void ctx.skill.reload().catch(console.error);
      void ctx.mcp.reload().catch(console.error);
    };

    let settings = defaults;

    const apply = (next: AppliedSettings) => {
      try {
        settings = settingsOf(next);
      } catch (error) {
        console.error("browser plugin: cannot read applied settings:", error);
      }
    };

    const settingsWatcher = watchAppliedSettings(office, "browser", next => {
      apply(next);
      reload();
    }, console.error);

    if (settingsWatcher.settings) apply(settingsWatcher.settings);

    let lastSkill: Skill.Info | undefined;
    let lastServers = new Map<string, string[]>();

    await ctx.skill.transform((editor) => {
      try {
        lastSkill = browserSkill(settings);
      } catch (error) {
        console.error("browser plugin: cannot read browser-automation:", error);
      }

      if (lastSkill) editor.add(lastSkill);
    });

    await ctx.mcp.transform((editor) => {
      try {
        lastServers = servers(settings).present;
      } catch (error) {
        console.error("browser plugin: cannot read browser MCP servers:", error);
      }

      for (const [name, command] of lastServers) editor.set(name, { type: "local", command });
    });

    let stopWatchingCurrent: (() => void) | undefined;

    const watchCurrent = () => {
      stopWatchingCurrent?.();
      stopWatchingCurrent = undefined;

      try {
        const location = readLocation(office);

        if (location !== undefined) stopWatchingCurrent = watchToolFile(currentLink(location.tools), reload);
      } catch (error) {
        console.error("browser plugin: applied tools aren't watched:", error);
      }
    };

    const stopWatchingLocation = watchToolFile(join(office, toolsLocationPath), () => {
      watchCurrent();
      reload();
    });

    watchCurrent();

    // A new package set can bring new skill text.
    const packageWatcher = watchPackageFolder(office, "browser", reload, console.error);

    return () => {
      stopWatchingLocation();
      stopWatchingCurrent?.();
      packageWatcher.close();
      settingsWatcher.close();
    };
  },
} satisfies Plugin.Plugin;
