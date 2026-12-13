import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { Mcp, Skill } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Schema } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { run } from "../../../test/support/effect.ts";
import { hookHandler, mcpEditor, officePlugin, promptEvent, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

let dir: string;
let office: string;
let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "executor-plugin-"));
  office = join(dir, "office");
  mkdirSync(office);
});

afterEach(async () => {
  await close?.();
  close = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const next = (waiting: Array<() => void>) => new Promise<void>(resolve => {
  waiting.push(resolve);
});

/** The executor plugin, delivered to the office with these catalog apps, started with fake domains. */
async function started(catalogApps: Array<string>) {
  const plugin = await officePlugin<Host>("executor", office, { executor: { catalog_apps: catalogApps } });
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const changes: Array<[string, string | undefined]> = [];
  const skills: Array<(editor: SkillEditor) => void> = [];
  const mcpReloads: Array<() => void> = [];
  let mcp: ((editor: MCPEditor) => void) | undefined;

  close = await startPlugin(plugin, {
    location: Schema.decodeUnknownSync(Location.PublicRef)({ directory: office }),
    skill: { transform: callback => Effect.sync(() => (skills.push(callback), { dispose: Effect.void })) },
    mcp: {
      transform: callback => Effect.sync(() => ((mcp = callback), { dispose: Effect.void })),
      reload: () => Effect.sync(() => mcpReloads.splice(0).forEach(resolve => resolve())),
    },
    session: {
      hook: (name, callback) => Effect.sync(() => (prompts.push(hookHandler(name, callback)), { dispose: Effect.void })),
      instructions: { entry: {
        list: () => Effect.succeed([]),
        put: input => Effect.sync(() => { changes.push([input.key, String(input.value)]); }),
        remove: input => Effect.sync(() => { changes.push([input.key, undefined]); }),
      } },
    },
  });

  return {
    changes,
    prompt: (sessionID: string) => Effect.runPromise(Effect.forEach(prompts, hook => hook({ prompt: promptEvent(sessionID) }), { discard: true })),
    skills: () => {
      const added: Array<Skill.Info> = [];

      skills.forEach(transform => transform(skillEditor(skill => void added.push(skill))));

      return added;
    },
    mcpReloaded: () => next(mcpReloads),
    servers: () => {
      const servers = new Map<string, Mcp.ServerConfig>();

      mcp?.(mcpEditor((name, config) => void servers.set(name, config)));

      return servers;
    },
  };
}

test("the plugin attaches the office's Executor apps as the executor entry, from the applied catalog apps, the office's own apps and the last sync's record, and changes it only when they change", async () => {
  write(join(office, "executor-apps/assistant/package.json"), '{"description":"Briefs and reports."}');
  write(join(office, ".office/executor/contributed.json"), '[{"slug":"widget","owner":"demo","description":"Widget"}]\n');

  const plugin = await started(["github"]);

  await plugin.prompt("ses_1");
  await plugin.prompt("ses_1");
  expect(plugin.changes).toEqual([["executor", [
    "# Executor apps",
    "",
    "Use Executor apps through `office-executor` by name (the last folder of an `executor-apps/` path, or the name given). To change an office app, edit its source in `executor-apps/` and run `office apps deploy`; a package's app follows its package's settings.",
    "",
    "- `github` (catalog)",
    "- `executor-apps/assistant/`: Briefs and reports.",
    "- `widget` (package demo): Widget",
  ].join("\n")]]);

  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github", "linear"] } }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[1]?.[1]).toContain("- `linear` (catalog)");

  // An office with no apps at all has nothing to say.
  rmSync(join(office, "executor-apps"), { recursive: true });
  rmSync(join(office, ".office/executor"), { recursive: true });
  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: [] } }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[2]).toEqual(["executor", undefined]);

  // The package deselected while OpenCode runs: its entry goes on the next prompt.
  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github"] } }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[3]?.[1]).toContain("- `github` (catalog)");
  await run(writeAppliedSnapshot(office, { office: {} }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[4]).toEqual(["executor", undefined]);
});

const served = (bearer: string): Mcp.ServerConfig => ({ type: "remote", url: "http://127.0.0.1:49375/mcp?elicitation_mode=browser", oauth: false, headers: { Authorization: `Bearer ${bearer}` } });

test("with no apps, the office's Executor is still served once up has written its address, with the key office executor token gives; a new key reloads the servers, and a key office can't give removes it", async () => {
  const bin = join(dir, "bin");
  const key = join(dir, "key");
  const address = join(office, ".opencode/office-executor.url");
  const path = process.env.PATH;

  // A stand-in for the `office` on the server's PATH, which prints the key's bytes as they are.
  mkdirSync(bin);
  writeFileSync(join(bin, "office"), `#!/bin/sh\n[ "$1 $2 $3 $4" = "--office ${office} executor token" ] || exit 0\n[ -f ${key} ] && exec cat ${key}\necho "office: no Executor token" >&2\nexit 1\n`, { mode: 0o755 });
  writeFileSync(key, "first key");
  process.env.PATH = `${bin}:${path}`;

  try {
    const plugin = await started([]);

    expect(plugin.servers().size).toBe(0);
    expect(plugin.skills().map(skill => String(skill.id))).toEqual(["executor"]);

    let reloaded = plugin.mcpReloaded();
    write(address, "http://127.0.0.1:49375\n");
    await reloaded;
    expect(plugin.servers()).toEqual(new Map([["office-executor", served("first key")]]));

    // An office without apps gets the server and no apps entry.
    await plugin.prompt("ses_1");
    expect(plugin.changes).toEqual([]);

    // Saving a key writes the address again.
    reloaded = plugin.mcpReloaded();
    writeFileSync(key, "second key");
    writeFileSync(address, "http://127.0.0.1:49375\n");
    await reloaded;
    expect(plugin.servers().get("office-executor")).toEqual(served("second key"));

    reloaded = plugin.mcpReloaded();
    rmSync(key);
    writeFileSync(address, "http://127.0.0.1:49375\n");
    await reloaded;
    expect(plugin.servers().size).toBe(0);
  } finally {
    process.env.PATH = path;
  }
});