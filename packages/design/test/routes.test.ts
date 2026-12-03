import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Redacted, Schema } from "effect";
import { EffectSettings, settingProperties, settingVariable } from "../../../src/loader/sources/manifest-schema.ts";
import { run } from "../../../test/support/effect.ts";
import { effectPluginContext, mcpEditor, officePlugin, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import { storeValue } from "../../secrets/store.ts";
import { identity, recipient, sopsConfig, useHostSops } from "../../secrets/test/sops.fixture.ts";
import definition from "../office.ts";

const scratch = mkdtempSync(join(tmpdir(), "design-routes-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const settings = definition.settings;

if (settings === undefined) {
  throw new Error("the design package declares its settings");
}
const declared = settings;

test("opencode_mcp is left out unless office.yaml gives it, so the plugin's default applies", () => {
  expect(Schema.decodeUnknownSync(declared)({})).not.toHaveProperty("opencode_mcp");
  expect(Schema.decodeUnknownSync(declared)({ opencode_mcp: false })).toMatchObject({ opencode_mcp: false, executor_app: false });
});

type Routes = { executor_app: boolean; opencode_mcp?: boolean };

const registered = { dispose: Effect.void };

/**
 * What the delivered plugin registers in an office that applied `routes`, with `key` stored as the
 * design package's DOOP_AGENT_KEY (none for ""), encrypted to `recipientFile`'s identity, by default
 * this machine's.
 */
async function plugin(routes: Routes, name: string, { key = "dpk_stored-key", recipientFile }: { key?: string; recipientFile?: string } = {}) {
  const office = join(scratch, name);
  const loaded = await officePlugin<Plugin.Plugin>("design", office, { design: { port: 41_441, url: "", oauth: false, ...routes } });
  const servers: Array<string> = [];
  const keys: Array<string> = [];
  let skill = "";

  const { state } = await useHostSops(office);

  if (recipientFile !== undefined) {
    sopsConfig(office, recipient(join(state, recipientFile)));
  }
  if (key !== "") {
    await run(storeValue(office, "secrets/provided/design.enc.json", "DOOP_AGENT_KEY", Redacted.make(key), { sops: "sops", identity: identity() }));
  }

  const close = await startPlugin(loaded, effectPluginContext({
    skill: { transform: add => Effect.sync(() => (add(skillEditor(info => { skill = info.content; })), registered)), reload: () => Effect.void },
    mcp: {
      transform: edit => Effect.sync(() => (edit(mcpEditor((name, server) => {
        servers.push(name);
        if (server.type === "remote" && server.headers?.Authorization) {
          keys.push(server.headers.Authorization);
        }
      })), registered)),
      reload: () => Effect.void,
    },
  }));

  await close();

  const sections = [...skill.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  const connection = skill.slice(skill.indexOf("## This office's Doop"));

  return { servers, keys, sections, connection, skill };
}

test("by default only the doop MCP server: the skill keeps the key file's section and drops Executor's", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: false }, "default");

  expect(servers).toEqual(["doop"]);
  expect(sections).toEqual(["Using it", "With the agent key", "This office's Doop"]);
  expect(connection).toContain("as the `doop` MCP server, with the agent key the office keeps encrypted");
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
  expect(sections).toEqual(["Using it", "With the agent key", "Through Executor", "This office's Doop"]);
  expect(connection).toContain("Use the `doop` MCP server's tools when this session has them");
  expect(connection).toContain("Keep to one of them within a task");
});

test("neither route: no server even with a stored key, and the skill names no tools and how to turn a route on", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: false, opencode_mcp: false }, "neither");

  expect(servers).toEqual([]);
  expect(sections).toEqual(["This office's Doop"]);
  expect(connection).toContain("this session has no Doop tools");
  expect(connection).toContain("`opencode_mcp`");
  expect(connection).toContain("`executor_app`");
});

/** The providers the package's setup requires with `settings`, as office.yaml gives them, and what it adds to the secrets registry. */
async function setUp(given: Partial<Routes>): Promise<{ requires: Array<string>; secrets: Array<unknown> }> {
  const requires: Array<string> = [];
  const added: Array<unknown> = [];

  await run(definition.setup?.({
    settings: Schema.decodeUnknownSync(declared)(given),
    registry: () => Effect.void,
    add: (registry, value) => Effect.sync(() => void (registry.id === "secrets" && added.push(value))),
    providers: { selected: () => false, require: (provider, what) => Effect.sync(() => void requires.push(`${what} needs ${provider}`)) },
  }) ?? Effect.void);

  return { requires, secrets: added };
}

test("only executor_app needs the executor package: the doop MCP server alone, and neither route, set up without it", async () => {
  expect((await setUp({})).requires).toEqual([]);
  expect((await setUp({ opencode_mcp: true })).requires).toEqual([]);
  expect((await setUp({ opencode_mcp: false })).requires).toEqual([]);
  expect((await setUp({ executor_app: true })).requires).toEqual(["executor_app needs executor"]);
  expect((await setUp({ executor_app: true, opencode_mcp: true })).requires).toEqual(["executor_app needs executor"]);
});

test("the package declares DOOP_AGENT_KEY, which the owner provides, only while the direct route is on", async () => {
  const key = { name: "DOOP_AGENT_KEY", label: "Doop agent key", guide: "In Doop, Settings → Agent keys: create one named after the office. It starts with dpk_.", pattern: "^dpk_" };

  expect((await setUp({})).secrets).toEqual([key]);
  expect((await setUp({ executor_app: true, opencode_mcp: true })).secrets).toEqual([key]);
  expect((await setUp({ executor_app: true })).secrets).toEqual([]);
  expect((await setUp({ opencode_mcp: false })).secrets).toEqual([]);
});

test("the agent key comes from the encrypted store: the server uses it, and neither the skill nor the server's name carries it elsewhere", async () => {
  const { keys, skill, connection } = await plugin({ executor_app: false }, "key-stored", { key: "dpk_SENTINEL-stored" });

  expect(keys).toEqual(["Bearer dpk_SENTINEL-stored"]);
  expect(skill).not.toContain("SENTINEL");
  expect(connection).not.toContain("office secrets set");
});

test("with no key stored there is no server, and the skill names the command that provides it", async () => {
  const { servers, connection } = await plugin({ executor_app: false }, "key-missing", { key: "" });

  expect(servers).toEqual([]);
  expect(connection).toContain("`office secrets set design DOOP_AGENT_KEY`");
});

test("with a key this machine can't decrypt there is no server, and the skill says the store can't be decrypted here", async () => {
  const { servers, connection } = await plugin({ executor_app: false }, "key-locked", { key: "dpk_SENTINEL-locked", recipientFile: "elsewhere.txt" });

  expect(servers).toEqual([]);
  expect(connection).toContain("can't be decrypted here");
  expect(connection).not.toContain("SENTINEL");
});

test("with the route off a stored key is not used", async () => {
  const off = await plugin({ executor_app: true }, "key-route-off");

  expect(off.servers).toEqual([]);
  expect(off.connection).not.toContain("office secrets set");
  expect(off.connection).not.toContain("decrypted");
});

test("DOOP_AGENT_KEY is no setting's or generated secret's variable, and Doop's containers are never given it", () => {
  const variables = [...Object.keys(settingProperties(new EffectSettings(declared))).map(setting => settingVariable("doop", setting)), ...Object.keys(definition.secrets ?? {})];

  expect(variables).not.toContain("DOOP_AGENT_KEY");
  expect(readFileSync(join(import.meta.dir, "../compose.yaml"), "utf8")).not.toMatch(/AGENT_KEY|env_file/);
});
