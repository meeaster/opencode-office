import type { Mcp, Plugin } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Queue } from "effect";

import { effectPluginContext, mcpEditor, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";

/** A reload the plugin asked for, with the skill text a load would then see. */
export type Reload = { domain: "skill" | "mcp"; skill: string };

const registered = { dispose: Effect.void };

/** The browser plugin started as OpenCode starts it: what each load would see, and its reloads in order. */
export async function startBrowser(plugin: Plugin.Plugin) {
  const reloads = Effect.runSync(Queue.unbounded<Reload>());
  let skills: ((editor: SkillEditor) => void) | undefined;
  let mcp: ((editor: MCPEditor) => void) | undefined;

  const skill = () => {
    let text = "";

    skills?.(skillEditor(item => { text = item.content; }));

    return text;
  };

  const servers = () => {
    const found = new Map<string, Mcp.ServerConfig>();

    mcp?.(mcpEditor((name, server) => { found.set(name, server); }));

    return found;
  };

  const reload = (domain: Reload["domain"]) => () => Effect.suspend(() => Queue.offer(reloads, { domain, skill: skill() })).pipe(Effect.asVoid);

  const close = await startPlugin(plugin, effectPluginContext({
    skill: { transform: callback => Effect.sync(() => ((skills = callback), registered)), reload: reload("skill") },
    mcp: { transform: callback => Effect.sync(() => ((mcp = callback), registered)), reload: reload("mcp") },
  }));

  return {
    skill,
    servers,
    /** The next reload the plugin asked for. */
    reloaded: () => Effect.runPromise(Queue.take(reloads).pipe(Effect.timeout("4 seconds"))),
    /** Reloads asked for and not yet taken. */
    pending: () => Effect.runSync(Queue.size(reloads)),
    close,
  };
}
