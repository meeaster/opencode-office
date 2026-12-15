import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, cli, select } from "../../executor/test/plugin.executor-apps.fixture.ts";

setDefaultTimeout(60_000);

test("the selected OpenCode app deploys for this office and uses the shared account for its host", async () => {
  await using f = await fixture();
  select(f, "yield* Executor();", '{ opencode: { executor_app: true, server: { url: "http://127.0.0.1:49555" } } }');
  await cli(f, 0, "sync", "--packages");

  // The fake release has no apps SDK. Stand in for its compiler, keeping the actual upload.
  const compiler = join(f.env.XDG_CACHE_HOME, "office/apps-1.0.0/node_modules/typescript/bin");
  mkdirSync(compiler, { recursive: true });
  writeFileSync(join(compiler, "tsc"), "process.exit(0);");
  await cli(f, 0, "apps", "deploy");
  const files = f.executor.sources.get("app_1@v1")!;
  const generated = files.find(file => file.path === "office.ts")?.content;
  expect(generated).toContain('origin = "http://host.docker.internal:49555"');
  expect(generated).toContain('host = "host.docker.internal:49555"');
  expect(generated).toContain(`officeDirectory = ${JSON.stringify(f.dir)}`);
  const deployed = f.executor.apps[0];
  expect(deployed.slug).toBe("opencode");
  deployed.requirements = { accounts: { opencode: { scope: "app", provider: "host-49555" } } };
  f.executor.apps.push({ id: "other", slug: "other", activeVersion: null, requirements: deployed.requirements });
  const account = { id: "acct_1", label: "OpenCode", provider: "different-host" };
  f.executor.accountLinks.set("other", [{ requirement: "opencode", account }]);
  expect((await cli(f, 0, "apps", "deploy")).stdout).toContain("opencode: connect its opencode account. Open https://executor.example/connect/conn_1");
  account.provider = "host-49555";
  expect((await cli(f, 0, "apps", "deploy")).stdout).toContain("linked the opencode account acct_1 to opencode");
  expect(f.executor.writes().at(-1)).toEndWith("/app_1/accounts/app/opencode/acct_1");
});
