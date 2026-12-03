import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Queue, Redacted, Schema } from "effect";

import { parse } from "yaml";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { mcpEditor, officePlugin, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";
import { browserAddress } from "../executor-app/address.ts";
import type { AddressSettings } from "../executor-app/address.ts";
import { run } from "../../../test/support/effect.ts";
import { storeValue } from "../../secrets/store.ts";
import { identity, applyHostSops } from "../../secrets/test/sops.fixture.ts";

const packageDir = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "design-address-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const cases: Array<{ name: string; settings: AddressSettings; address: string }> = [
  { name: "the doop MCP server alone, the default", settings: { port: 41_441, url: "", executor_app: false, oauth: true }, address: "http://localhost:41441" },
  { name: "Executor with sign-in, the default for the app", settings: { port: 41_461, url: "", executor_app: true, oauth: true }, address: "http://doop.localhost:41461" },
  { name: "Executor with the agent key only", settings: { port: 41_461, url: "", executor_app: true, oauth: false }, address: "http://localhost:41461" },
  { name: "an explicit url, which always wins", settings: { port: 41_461, url: "https://doop.example.ts.net/", executor_app: true, oauth: true }, address: "https://doop.example.ts.net" },
  { name: "settings given as text in office.yaml", settings: { port: "41462", url: "", executor_app: "true", oauth: "true" }, address: "http://doop.localhost:41462" },
];

type Compose = { services: { doop: { command: Array<string>; networks: { default: { aliases: Array<string> } } } } };

const compose: Compose = parse(readFileSync(join(packageDir, "compose.yaml"), "utf8"));

/** BETTER_AUTH_URL as the doop service's start script sets it, with Compose's $$ escapes undone. */
function composeAddress(settings: AddressSettings): string {
  const script = compose.services.doop.command[2].replaceAll("$$", "$").replace(/^exec .*$/m, 'printf %s "$BETTER_AUTH_URL"');

  return execFileSync("sh", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, PORT: String(settings.port), DOOP_URL: settings.url, DOOP_EXECUTOR_APP: String(settings.executor_app), DOOP_OAUTH: String(settings.oauth) },
  });
}

const registered = { dispose: Effect.void };

/** Stores `key` as the design package's DOOP_AGENT_KEY in `office`'s encrypted store, as office secrets set does. */
const storeKey = (office: string, key: string) => run(storeValue(office, "secrets/provided/design.enc.json", "DOOP_AGENT_KEY", Redacted.make(key), { sops: "sops", identity: identity() }));

/** The settings as sync applies them: decoded, so a port is a number and a switch a boolean. */
function applied(settings: AddressSettings) {
  return { port: Number(settings.port), url: settings.url, executor_app: String(settings.executor_app) === "true", oauth: String(settings.oauth) === "true" };
}

/** The address the plugin gives the doop skill, as delivered to an office that applied these settings. */
async function pluginAddress(settings: AddressSettings, office: string): Promise<string> {
  const plugin = await officePlugin<Host>("design", office, { design: applied(settings) });
  let content = "";

  const close = await startPlugin(plugin, {
    skill: { transform: add => Effect.sync(() => (add(skillEditor(skill => { content = skill.content; })), registered)), reload: () => Effect.void },
    mcp: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
  });

  await close();

  return /The user opens it at (\S+?)\.(?:\s|$)/.exec(content)?.[1] ?? "";
}

for (const [index, item] of cases.entries()) {
  test(`compose, plugin and app agree on Doop's address: ${item.name}`, async () => {
    expect(browserAddress(item.settings)).toBe(item.address);
    expect(composeAddress(item.settings)).toBe(item.address);
    expect(await pluginAddress(item.settings, join(scratch, String(index)))).toBe(item.address);
  });
}

test("the doop service answers to doop.localhost on the compose network", () => {
  expect(compose.services.doop.networks.default.aliases).toEqual(["doop.localhost"]);
});

test("before its settings are applied the plugin registers neither skill nor server, and does once a sync applies them", async () => {
  const office = join(scratch, "unapplied");
  const plugin = await officePlugin<Host>("design", office, { other: {} });
  const reloads = Effect.runSync(Queue.unbounded<string>());
  let skill: ((editor: SkillEditor) => void) | undefined;
  let mcp: ((editor: MCPEditor) => void) | undefined;

  await applyHostSops(office);
  await storeKey(office, "dpk_key");

  const close = await startPlugin(plugin, {
    skill: { transform: callback => Effect.sync(() => ((skill = callback), registered)), reload: () => Queue.offer(reloads, "skill").pipe(Effect.asVoid) },
    mcp: { transform: callback => Effect.sync(() => ((mcp = callback), registered)), reload: () => Queue.offer(reloads, "mcp").pipe(Effect.asVoid) },
  });

  const registeredNames = () => {
    const names: Array<string> = [];

    skill?.(skillEditor(() => names.push("skill")));
    mcp?.(mcpEditor(name => names.push(name)));

    return names;
  };

  try {
    expect(registeredNames()).toEqual([]);
    await run(writeAppliedSnapshot(office, { design: { port: 41_441, url: "", executor_app: false, oauth: false }, other: {} }));
    const domains = await Effect.runPromise(Effect.all([Queue.take(reloads), Queue.take(reloads)]).pipe(Effect.timeout("3 seconds")));

    expect(domains.sort()).toEqual(["mcp", "skill"]);
    expect(registeredNames()).toEqual(["skill", "doop"]);
  } finally {
    await close();
  }
});

test("the outer plugin ignores the nested office's key and uses its own, and a stored or replaced key reloads the servers", async () => {
  const outer = join(scratch, "outer");
  const nested = join(outer, "nested");
  const plugin = await officePlugin<Host>("design", outer, { design: { port: 41_441, url: "", executor_app: false, oauth: false } });
  const reloads = Effect.runSync(Queue.unbounded<void>());
  let transform: ((editor: MCPEditor) => void) | undefined;

  await applyHostSops(outer);
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "office.yaml"), "name: nested\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  await applyHostSops(nested);
  await storeKey(nested, "dpk_nested-fixture");

  // OpenCode passes the session's location too: here the nested office, which the plugin must not take its key from.
  const context = {
    location: Schema.decodeUnknownSync(Location.PublicRef)({ directory: nested }),
    skill: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
    mcp: { transform: callback => Effect.sync(() => ((transform = callback), registered)), reload: () => Queue.offer(reloads, undefined).pipe(Effect.asVoid) },
  } satisfies Host & { readonly location: Pick<Location.Info, "directory"> };
  const close = await startPlugin(plugin, context);

  const credentials = () => {
    const found: Array<string> = [];

    transform?.(mcpEditor((name, server) => {
      if (name === "doop" && server.type === "remote" && server.headers?.Authorization) {
        found.push(server.headers.Authorization);
      }
    }));

    return found;
  };

  try {
    expect(credentials()).toEqual([]);
    await storeKey(outer, "dpk_outer-fixture");
    await Effect.runPromise(Queue.take(reloads).pipe(Effect.timeout("3 seconds")));
    expect(credentials()).toEqual(["Bearer dpk_outer-fixture"]);
    // Replacing it with sops set, in place, is picked up without restarting the plugin.
    await Effect.runPromise(Queue.clear(reloads));
    await storeKey(outer, "dpk_replaced");
    await Effect.runPromise(Queue.take(reloads).pipe(Effect.timeout("3 seconds")));
    expect(credentials()).toEqual(["Bearer dpk_replaced"]);
  } finally {
    await close();
  }
});
