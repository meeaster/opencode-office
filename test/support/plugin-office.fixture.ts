import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin, Skill } from "@opencode/plugin";
import type { Plugin as EffectPlugin } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/promise/mcp";
import type { SkillEditor } from "@opencode/plugin/promise/skill";
import { ensurePluginRuntime } from "@opencode/plugin/runtime";
import { Effect, Exit, Scope } from "effect";

import type { AppliedSettings } from "../../sdk/applied-settings-legacy.ts";
import { writeAppliedSnapshot } from "../../src/applied-settings.ts";
import { bundlePlugin, toolPath } from "../../src/tool.ts";

type Domains = Pick<Plugin.Context, "location" | "skill" | "mcp" | "session" | "tool">;

export function pluginContext(domains: { [Key in keyof Domains]?: Partial<Domains[Key]> }): Plugin.Context {
  // SAFETY: These fixtures supply just the context methods their chosen plugin calls.
  return domains as Plugin.Context;
}

type EffectDomains = Pick<EffectPlugin.Context, "location" | "skill" | "mcp" | "session" | "tool">;

/** A context for an Effect plugin: the domains whose methods it calls, each returning an Effect. */
export function effectPluginContext(domains: { [Key in keyof EffectDomains]?: Partial<EffectDomains[Key]> }): EffectPlugin.Context {
  // SAFETY: These fixtures supply just the context methods their chosen plugin calls.
  return domains as EffectPlugin.Context;
}

/** Runs an Effect plugin as OpenCode does, in a scope of its own; the returned close releases what it acquired. */
export async function startPlugin(plugin: EffectPlugin.Plugin, context: EffectPlugin.Context): Promise<() => Promise<void>> {
  const scope = Effect.runSync(Scope.make());

  await Effect.runPromise(plugin.effect(context).pipe(Scope.provide(scope)));

  return () => Effect.runPromise(Scope.close(scope, Exit.void));
}

/** Imports a delivered plugin's `index.js` with `effect` and `@opencode/plugin` supplied by name, as OpenCode supplies them. */
export async function importPlugin<Plugin>(path: string): Promise<Plugin> {
  ensurePluginRuntime();

  const loaded: { default: Plugin } = await import(path);

  return loaded.default;
}

export function skillEditor(add: (skill: Skill.Info) => void): SkillEditor {
  return { add, get: () => undefined, list: () => [], update: () => {}, remove: () => {} };
}

export function mcpEditor(set: MCPEditor["set"]): MCPEditor {
  return { set, get: () => undefined, list: () => [], update: () => {}, remove: () => {} };
}

/** A delivered plugin copy and a separate published package set holding its assets. */
export async function officePlugin<Plugin>(name: string, office: string, packages: Record<string, AppliedSettings>): Promise<Plugin> {
  const packageDir = join(office, ".office/packages", name);
  const plugin = join(office, ".opencode/plugins", name);

  mkdirSync(packageDir, { recursive: true });
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(office, "office.yaml"), `name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [${name}]\n`);
  cpSync(toolPath(`packages/${name}/skills`), join(packageDir, "skills"), { recursive: true });
  writeFileSync(join(plugin, "index.js"), await bundlePlugin(name));
  writeAppliedSnapshot(office, packages);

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
  for (let waited = 0; waited < 2000 && !expected(); waited += 20) await Bun.sleep(20);
  await Bun.sleep(100);
}
