import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PersistentPty } from "@opencode/plugin/effect";
import type { Skill } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SessionHooks, SessionPrompt } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Exit, Schema, Scope } from "effect";

import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import { writeAppliedSnapshot } from "../../src/applied-settings.ts";
import { bundleEntry } from "../../packages/opencode/plugin-bundle.ts";
import { toolPath } from "../../src/tool.ts";
import { run } from "./effect.ts";

/** An Effect plugin as a test runs it: its `effect` takes `Host`, the domains and methods the plugin calls. */
export interface HostedPlugin<Host> {
  readonly id: string;
  readonly effect: (context: Host) => Effect.Effect<void, never, Scope.Scope>;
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
export async function startPlugin<Host>(plugin: HostedPlugin<Host>, context: NoInfer<Host>): Promise<() => Promise<void>> {
  const scope = Effect.runSync(Scope.make());

  await Effect.runPromise(plugin.effect(context).pipe(Scope.provide(scope)));

  return () => Effect.runPromise(Scope.close(scope, Exit.void));
}

const pluginModule = <Host>() => Schema.is(Schema.Struct({
  default: Schema.Struct({ id: Schema.String, effect: Schema.declare((value): value is HostedPlugin<Host>["effect"] => typeof value === "function") }),
}));

/**
 * Imports a delivered plugin's `index.js` with `effect` and `@opencode/plugin` supplied by name, as OpenCode supplies them.
 * `Host` is the plugin's own `Host` type, which a bundle can't carry; without it no context starts the plugin.
 */
export async function importPlugin<Host = never>(path: string): Promise<HostedPlugin<Host>> {
  const loaded: unknown = await import(path);

  if (!pluginModule<Host>()(loaded)) {
    throw new Error(`${path} doesn't export a plugin with an id and an effect by default`);
  }

  return loaded.default;
}

export function skillEditor(add: (skill: Skill.Info) => void): SkillEditor {
  return { add, get: () => undefined, list: () => [], update: () => {}, remove: () => {} };
}

export function mcpEditor(set: MCPEditor["set"]): MCPEditor {
  return { set, get: () => undefined, list: () => [], update: () => {}, remove: () => {} };
}

export const bundlePlugin = (name: string) => bundleEntry(toolPath(""), toolPath(`packages/${name}/plugin/index.ts`), "// fixture").pipe(Effect.map(bundle => bundle.text));

/** A delivered plugin copy and a separate published package set holding its assets. */
export async function officePlugin<Host = never>(name: string, office: string, packages: Record<string, AppliedSettings>, digest?: string): Promise<HostedPlugin<Host>> {
  const retained = digest && join(office, ".office/runtime/plugins", name, digest);
  const packageDir = retained ? join(retained, "package") : join(office, ".office/packages", name);
  const plugin = join(office, ".opencode/plugins", name);

  mkdirSync(packageDir, { recursive: true });
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(office, "package.json"), '{"office":{"format":1}}');
  cpSync(toolPath(name === "office" ? "nix/modules/office/skills" : `packages/${name}/skills`), join(packageDir, "skills"), { recursive: true });
  const binding = digest ? `const __officeBinding = ${JSON.stringify({ package: name, assets: join(".office/runtime/plugins", name, digest) })};\n` : "";
  writeFileSync(join(plugin, "index.js"), binding + await run(bundlePlugin(name)));
  if (retained) {
    writeFileSync(join(retained, "settings.json"), JSON.stringify({ packages: { [name]: packages[name] } }));
  }
  await run(writeAppliedSnapshot(office, retained ? {} : packages));

  return importPlugin<Host>(join(plugin, "index.js") + (digest ? `?${digest}` : ""));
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
