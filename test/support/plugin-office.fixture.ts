import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PersistentPty } from "@opencode/plugin/effect";
import type { Plugin as EffectPlugin, Skill } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SessionHooks, SessionPrompt } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { ensurePluginRuntime } from "@opencode/plugin/runtime";
import { Effect, Exit, Schema, Scope } from "effect";

import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import { writeAppliedSnapshot } from "../../src/applied-settings.ts";
import { bundlePlugin, toolPath } from "../../src/tool.ts";
import { run } from "./effect.ts";

type EffectDomains = Pick<EffectPlugin.Context, "location" | "skill" | "mcp" | "session" | "tool" | "storage" | "model">;

/** A context for an Effect plugin: the domains whose methods it calls, each returning an Effect. */
export function effectPluginContext(domains: { [Key in keyof EffectDomains]?: Partial<EffectDomains[Key]> }): EffectPlugin.Context {
  // SAFETY: These fixtures supply just the context methods their chosen plugin calls.
  return domains as EffectPlugin.Context;
}

/** OpenCode's Session.ID, which `@opencode/plugin` reaches only through the schemas that use it. */
export const SessionID = PersistentPty.Info.fields.sessionID;

/** OpenCode's SessionMessage.ID, which `@opencode/plugin` doesn't export: the same brand and `msg_` prefix. */
export const MessageID = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"));

/** A prompt in session `id`, as OpenCode passes it to a prompt hook. */
export const promptEvent = (id: string): SessionPrompt => ({ sessionID: Schema.decodeSync(SessionID)(id), messageID: Schema.decodeSync(MessageID)("msg_test"), prompt: { text: "" }, delivery: "queue" });

/** A session hook's callback, run with the event of its own name from `events`; it dies when that event is missing. */
export function hookHandler<Name extends keyof SessionHooks>(name: Name, callback: (input: SessionHooks[Name]) => Effect.Effect<void, Record<keyof SessionHooks, never>[Name]>) {
  return (events: Partial<SessionHooks>): Effect.Effect<void> => {
    const input = events[name];

    return input === undefined ? Effect.die(`no ${name} event`) : callback(input);
  };
}

/** Runs an Effect plugin as OpenCode does, in a scope of its own; the returned close releases what it acquired. */
export async function startPlugin(plugin: EffectPlugin.Plugin, context: EffectPlugin.Context): Promise<() => Promise<void>> {
  const scope = Effect.runSync(Scope.make());

  await Effect.runPromise(plugin.effect(context).pipe(Scope.provide(scope)));

  return () => Effect.runPromise(Scope.close(scope, Exit.void));
}

const isPluginModule = Schema.is(Schema.Struct({
  default: Schema.Struct({ id: Schema.String, effect: Schema.Unknown }),
}));

/** Imports a delivered plugin's `index.js` with `effect` and `@opencode/plugin` supplied by name, as OpenCode supplies them. */
export async function importPlugin(path: string): Promise<EffectPlugin.Plugin> {
  ensurePluginRuntime();

  const loaded: unknown = await import(path);

  if (!isPluginModule(loaded) || typeof loaded.default.effect !== "function") {
    throw new Error(`${path} doesn't export a plugin with an id and an effect by default`);
  }

  // SAFETY: A function's signature can't be checked at runtime; the bundle is a plugin built with Plugin.define.
  return loaded.default as EffectPlugin.Plugin;
}

export function skillEditor(add: (skill: Skill.Info) => void): SkillEditor {
  return { add, get: () => undefined, list: () => [], update: () => {}, remove: () => {} };
}

export function mcpEditor(set: MCPEditor["set"]): MCPEditor {
  return { set, get: () => undefined, list: () => [], update: () => {}, remove: () => {} };
}

/** A delivered plugin copy and a separate published package set holding its assets. */
export async function officePlugin(name: string, office: string, packages: Record<string, AppliedSettings>): Promise<EffectPlugin.Plugin> {
  const packageDir = join(office, ".office/packages", name);
  const plugin = join(office, ".opencode/plugins", name);

  mkdirSync(packageDir, { recursive: true });
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(office, "office.yaml"), `name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [${name}]\n`);
  cpSync(toolPath(`packages/${name}/skills`), join(packageDir, "skills"), { recursive: true });
  writeFileSync(join(plugin, "index.js"), await run(bundlePlugin(name)));
  await run(writeAppliedSnapshot(office, packages));

  return importPlugin(join(plugin, "index.js"));
}

export function replacePackage(office: string, name: string, change: (folder: string) => void): void {
  const installed = join(office, ".office/packages", name);
  const temporary = mkdtempSync(join(office, ".office/stage-"));
  const next = join(temporary, name);

  try {
    cpSync(installed, next, { recursive: true });
    change(next);
    renameSync(installed, join(temporary, "retired"));
    renameSync(next, installed);
  } finally {
    rmSync(temporary, { recursive: true });
  }
}

/** Waits until `expected` holds or two seconds pass, then long enough for a stray watcher event to arrive. */
export async function settle(expected: () => boolean): Promise<void> {
  for (let waited = 0; waited < 2000 && !expected(); waited += 20) {
    await Bun.sleep(20);
  }
  await Bun.sleep(100);
}
