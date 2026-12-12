import { expect, setDefaultTimeout, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Effect, Redacted } from "effect";
import { storeValue } from "../../../../packages/secrets/store.ts";
import { identity, applyHostSops } from "../../../../packages/secrets/test/sops.fixture.ts";
import { run } from "../../../../test/support/effect.ts";
import { importPlugin, mcpEditor, startPlugin } from "../../../../test/support/plugin-office.fixture.ts";
import type { Host as DesignHost } from "../../../../packages/design/plugin/index.ts";
import { fixture, cli, appsEntry, select } from "./plugin.executor-apps.fixture.ts";
import type { Project } from "./plugin.executor-apps.fixture.ts";

setDefaultTimeout(60_000);

/** The MCP servers the office's installed design plugin registers, with a Doop agent key stored. */
async function doopServers(f: Project): Promise<Array<string>> {
  // The office's applied SOPS is the host's, so the plugin decrypts the key.
  await applyHostSops(f.dir);
  await run(storeValue(f.dir, "secrets/provided/design.enc.json", "DOOP_AGENT_KEY", Redacted.make("dpk_fixture_key"), { sops: "sops", identity: identity() }));
  // Sync replaces the installed package, so import the current files.
  const entry = realpathSync(join(f.dir, ".opencode/plugins/design/index.js"));
  delete require.cache[entry];
  const plugin = await importPlugin<DesignHost>(entry);
  const servers: Array<string> = [];
  const registered = { dispose: Effect.void };

  const close = await startPlugin(plugin, {
    skill: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
    mcp: { transform: edit => Effect.sync(() => (edit(mcpEditor(name => { servers.push(name); })), registered)), reload: () => Effect.void },
  });

  await close();

  return servers;
}

test("Doop's executor_app chooses its route: the app with executor selected and no doop MCP server, an error naming executor without it, and the MCP server when off", async () => {
  await using f = await fixture();
  const doopApp = "- `doop` (package design)";

  select(f, "yield* Design({ executor_app: true });");
  expect((await cli(f, 1, "sync", "--packages")).both).toContain("executor_app needs package executor");

  select(f, "yield* Executor(); yield* Design({ executor_app: true });");
  await cli(f, 0, "sync", "--packages");
  expect(await appsEntry(f)).toContain(doopApp);
  expect(await doopServers(f)).toEqual([]);

  select(f, "yield* Executor(); yield* Design();");
  await cli(f, 0, "sync", "--packages");
  expect(await appsEntry(f)).not.toContain(doopApp);
  expect(await doopServers(f)).toEqual(["doop"]);

  select(f, "yield* Design();");
  await cli(f, 0, "sync", "--packages");
  expect(await doopServers(f)).toEqual(["doop"]);
});
