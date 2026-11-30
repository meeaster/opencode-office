import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Schema } from "effect";
import { EffectSettings, settingProperties, settingVariable } from "../../../src/loader/sources/manifest-schema.ts";
import { run } from "../../../test/support/effect.ts";
import { effectPluginContext, mcpEditor, officePlugin, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import definition from "../office.ts";

const scratch = mkdtempSync(join(tmpdir(), "design-routes-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const settings = definition.settings;

if (settings === undefined) throw new Error("the design package declares its settings");
const declared = settings;

test("opencode_mcp is left out unless office.yaml gives it, so the plugin's default applies", () => {
  expect(Schema.decodeUnknownSync(declared)({})).not.toHaveProperty("opencode_mcp");
  expect(Schema.decodeUnknownSync(declared)({ opencode_mcp: false })).toMatchObject({ opencode_mcp: false, executor_app: false });
});

type Routes = { executor_app: boolean; opencode_mcp?: boolean };

const registered = { dispose: Effect.void };

/**
 * What the delivered plugin registers in an office that applied `routes`, with `file` saved as the
 * agent key file (by default) and `environment` as the server's DOOP_AGENT_KEY.
 */
async function plugin(routes: Routes, name: string, { file = "file-key\n", environment }: { file?: string; environment?: string } = {}) {
  const office = join(scratch, name);
  const loaded = await officePlugin<Plugin.Plugin>("design", office, { design: { port: 41441, url: "", oauth: false, ...routes } });
  const servers: string[] = [];
  const keys: string[] = [];
  const saved = process.env.DOOP_AGENT_KEY;
  let skill = "";

  mkdirSync(join(office, ".opencode/doop"), { recursive: true });
  if (file !== "") writeFileSync(join(office, ".opencode/doop/agent-key"), file);
  if (environment === undefined) delete process.env.DOOP_AGENT_KEY;
  else process.env.DOOP_AGENT_KEY = environment;

  try {
    const close = await startPlugin(loaded, effectPluginContext({
      skill: { transform: add => Effect.sync(() => (add(skillEditor(info => { skill = info.content; })), registered)), reload: () => Effect.void },
      mcp: {
        transform: edit => Effect.sync(() => (edit(mcpEditor((name, server) => {
          servers.push(name);
          if (server.type === "remote" && server.headers?.Authorization) keys.push(server.headers.Authorization);
        })), registered)),
        reload: () => Effect.void,
      },
    }));

    await close();
  } finally {
    if (saved === undefined) delete process.env.DOOP_AGENT_KEY;
    else process.env.DOOP_AGENT_KEY = saved;
  }

  const sections = [...skill.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  const connection = skill.slice(skill.indexOf("## This office's Doop"));

  return { servers, keys, sections, connection };
}

test("by default only the doop MCP server: the skill keeps the key file's section and drops Executor's", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: false }, "default");

  expect(servers).toEqual(["doop"]);
  expect(sections).toEqual(["Using it", "With the agent key file", "This office's Doop"]);
  expect(connection).toContain("as the `doop` MCP server, with the agent key file");
});

test("executor_app alone turns the doop MCP server off: the skill keeps Executor's section and says there is no server", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: true }, "executor");

  expect(servers).toEqual([]);
  expect(sections).toEqual(["Using it", "Through Executor", "This office's Doop"]);
  expect(connection).toContain("There is no `doop` MCP server.");
});

test("both routes on: the server is registered beside the app, and the skill describes both and prefers the server", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: true, opencode_mcp: true }, "both");

  expect(servers).toEqual(["doop"]);
  expect(sections).toEqual(["Using it", "With the agent key file", "Through Executor", "This office's Doop"]);
  expect(connection).toContain("Use the `doop` MCP server's tools when this session has them");
  expect(connection).toContain("Keep to one of them within a task");
});

test("neither route: no server even with a saved key, and the skill names no tools and how to turn a route on", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: false, opencode_mcp: false }, "neither");

  expect(servers).toEqual([]);
  expect(sections).toEqual(["This office's Doop"]);
  expect(connection).toContain("this session has no Doop tools");
  expect(connection).toContain("`opencode_mcp`");
  expect(connection).toContain("`executor_app`");
});

/** The providers the package's setup requires with `settings`, as office.yaml gives them. */
async function required(given: Partial<Routes>): Promise<string[]> {
  const requires: string[] = [];

  await run(definition.setup?.({
    settings: Schema.decodeUnknownSync(declared)(given),
    registry: () => Effect.void,
    add: () => Effect.void,
    providers: { selected: () => false, require: (provider, what) => Effect.sync(() => void requires.push(`${what} needs ${provider}`)) },
  }) ?? Effect.void);

  return requires;
}

test("only executor_app needs the executor package: the doop MCP server alone, and neither route, set up without it", async () => {
  expect(await required({})).toEqual([]);
  expect(await required({ opencode_mcp: true })).toEqual([]);
  expect(await required({ opencode_mcp: false })).toEqual([]);
  expect(await required({ executor_app: true })).toEqual(["executor_app needs executor"]);
  expect(await required({ executor_app: true, opencode_mcp: true })).toEqual(["executor_app needs executor"]);
});

test("the agent key comes from the server's environment alone: the server uses it and the skill says where it comes from", async () => {
  const { keys, connection } = await plugin({ executor_app: false }, "key-environment", { file: "", environment: "environment-key\n" });

  expect(keys).toEqual(["Bearer environment-key"]);
  expect(connection).toContain("`DOOP_AGENT_KEY`");
  expect(connection).not.toContain("environment-key");
});

test("the agent key comes from the file alone, as before: the skill doesn't mention the environment", async () => {
  const { keys, connection } = await plugin({ executor_app: false }, "key-file", { environment: "" });

  expect(keys).toEqual(["Bearer file-key"]);
  expect(connection).not.toContain("DOOP_AGENT_KEY");
});

test("with a key in both, the environment's wins", async () => {
  expect((await plugin({ executor_app: false }, "key-both", { environment: "environment-key" })).keys).toEqual(["Bearer environment-key"]);
});

test("with no key in either there is no server yet, and with the route off the environment's key is not used", async () => {
  expect(await plugin({ executor_app: false }, "key-none", { file: "" })).toMatchObject({ servers: [], keys: [] });
  const off = await plugin({ executor_app: true }, "key-route-off", { environment: "environment-key" });

  expect(off.servers).toEqual([]);
  expect(off.connection).not.toContain("DOOP_AGENT_KEY");
});

test("DOOP_AGENT_KEY is no setting's or generated secret's variable, and Doop's containers are never given it", () => {
  const variables = [...Object.keys(settingProperties(new EffectSettings(declared))).map(setting => settingVariable("doop", setting)), ...Object.keys(definition.secrets ?? {})];

  expect(variables).not.toContain("DOOP_AGENT_KEY");
  expect(readFileSync(join(import.meta.dir, "../compose.yaml"), "utf8")).not.toMatch(/AGENT_KEY|env_file/);
});
