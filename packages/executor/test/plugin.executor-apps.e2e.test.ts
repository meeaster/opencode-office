import { expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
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
