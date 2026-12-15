import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, cli, appsEntry, select, widgets, app } from "./plugin.executor-apps.fixture.ts";

setDefaultTimeout(60_000);

test("an office-local package's app deploys under its namespace; the inventory is refused before any request; the commands take their words as typed; sessions list every app", async () => {
  await using f = await fixture();

  widgets(f);
  select(f, app);
  await cli(f, 0, "sync", "--packages");
  expect((await cli(f, 0, "executor", "credentials", "--help")).stdout).toContain("[--password-only]");
  const edited = "export const live = true;\n";
  f.write("packages/local/executor-app/index.ts", edited);

  // --verbose reaches the package's command, which then shows its progress on standard error.
  const first = await cli(f, 0, "apps", "deploy", "--verbose");

  expect(first.stdout).toContain("created widget (app_1)");
  expect(f.executor.sources.get("app_1@v1")?.find(file => file.path === "index.ts")?.content).toBe(edited);
  expect(f.read(".office/packages/widgets/executor-app/index.ts")).not.toBe(edited);
  expect(first.stdout).toContain("deployed .office/packages/widgets/executor-app → widget (app_1) version v1");
  expect(first.stdout).toContain("1 deployed, 0 unchanged");
  expect(first.stderr).toContain("type-checking .office/packages/widgets/executor-app");
  expect(f.executor.sources.get("app_1@v1")?.find(file => file.path === "package.ts")?.content).toContain('"app": true');
  expect((await cli(f, 0, "apps", "deploy")).stdout).toContain("unchanged .office/packages/widgets/executor-app → widget (app_1) version v1");

  // Refused from files alone: no request reaches Executor.
  const requests = f.executor.requests.length;

  f.write("executor-apps/widget/package.json", "{}\n");
  expect((await cli(f, 1, "apps", "deploy")).both).toContain(".office/packages/widgets/executor-app and executor-apps/widget both deploy the Executor app widget; rename one of them");
  rmSync(join(f.dir, "executor-apps/widget"), { recursive: true });
  f.write("executor-apps/elsewhere/package.json", "{}\n");
  select(f, 'yield* Executor(); yield* Widgets({ app: true, directory: "../../executor-apps/elsewhere" });');
  expect((await cli(f, 1, "apps", "deploy")).both).toContain("package widgets: its Executor app ../../executor-apps/elsewhere is outside the package");
  expect(f.executor.requests.length).toBe(requests);
  rmSync(join(f.dir, "executor-apps/elsewhere"), { recursive: true });

  // A catalog app without a source stays the catalog's: installed, and listed as such.
  select(f, 'yield* Executor({ catalog_apps: ["github"] }); yield* Widgets({ app: true });');
  f.write("executor-apps/assistant/package.json", '{ "description": "Briefs.", "dependencies": { "apps": "1.0.0" } }\n');
  f.write("executor-apps/assistant/index.ts", "export default {};\n");
  await cli(f, 0, "sync", "--packages");
  const third = await cli(f, 0, "apps", "deploy");

  expect(third.stdout).toContain("installed catalog app github (app_2)");
  expect(third.stdout).toContain("deployed executor-apps/assistant → assistant (app_3)");
  expect(third.stdout).toContain("1 deployed, 1 unchanged");

  const session = await appsEntry(f);

  expect(session).toContain("# Executor apps");
  expect(session.split("\n").filter(line => line.startsWith("- `"))).toEqual([
    "- `github` (catalog)",
    "- `executor-apps/assistant/`: Briefs.",
    "- `widget` (package widgets): Widgets for the office.",
  ]);
});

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
  expect((await cli(f, 0, "apps", "deploy")).stdout).toContain("linked the OpenCode account acct_1 to opencode");
  expect(f.executor.writes().at(-1)).toEndWith("/app_1/accounts/app/opencode/acct_1");
});
