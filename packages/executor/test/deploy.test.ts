// Deploy against a stand-in Executor: compare first, type-check only what changed, write nothing
// when a type-check fails, keep identities, and generate the same bytes the core CLI sent.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ConfigProvider, Effect, Predicate } from "effect";
import type { Failure, PackageServices, Problem } from "@office/core/sdk";
import { run as runEffect } from "../../../test/support/effect.ts";
import { adoptCatalog, catalogPlan, installMissing } from "../catalog.ts";
import type { ExecutorApp } from "../catalog.ts";
import { deploy, packageModule } from "../deploy.ts";
import type { Reporting } from "../deploy.ts";
import { appFolders } from "../inventory.ts";
import type { AppFolder } from "../inventory.ts";
import { fakeExecutor, typecheckCache } from "./fake-executor.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

const rules = {
  modules: new Map([["office.ts", "export const origin = 'fixture';\n"]]),
  links: new Map([["demo", (label: string) => label.endsWith(" at host.docker.internal:4096)")]]),
};

let dir: string;
let executor: ReturnType<typeof fakeExecutor>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-executor-deploy-"));
  executor = fakeExecutor();
  typecheckCache(dir);
});

afterEach(async () => {
  await executor.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** `effect` run with the test's cache folder as XDG_CACHE_HOME, where `typecheckCache` put the type-checker. */
const withCache = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { XDG_CACHE_HOME: join(dir, "cache") } }));

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A root app `slug` that type-checks unless `broken`. */
function rootApp(slug: string, { broken = false, apps = "1.0.0" } = {}): void {
  write(join(dir, `executor-apps/${slug}/package.json`), `{"dependencies":{"apps":"${apps}"}}`);
  write(join(dir, `executor-apps/${slug}/index.ts`), broken ? "export const broken: number = 'text';\n" : "export default {};\n");
  write(join(dir, `executor-apps/${slug}/office.ts`), "// replaced on upload\n");
}

/** A package `demo`'s app in `packages/demo/executor-app`, with settings, as office attaches them. */
function contributed(settings: Record<string, string | boolean> = { color: "blue" }): AppFolder {
  const app = join(dir, "packages/demo/executor-app");

  write(join(app, "package.json"), '{ "dependencies": { "apps": "0.0.1" }, "executor": { "title": "Widget Dashboard" } }\n');
  write(join(app, "index.ts"), 'import { settings } from "./package.js";\nexport const color: string = settings.color;\n');
  write(join(app, "package.ts"), 'export const settings = { color: "red" };\n');

  return { slug: "widget", dir: app, where: "packages/demo/executor-app", adopted: false, contributor: { name: "demo", settings } };
}

type Folders = Array<AppFolder> | Effect.Effect<Array<AppFolder>, Failure, PackageServices>;

/** Deploys `folders`, the office's own by default, collecting the lines it reports. */
function deploying(folders: Folders = appFolders(dir, [], []), catalog: Array<string> = []) {
  const lines: Array<string> = [];
  const reporting: Reporting = { line: text => Effect.sync(() => { lines.push(text); }), progress: () => Effect.void, verbose: false };
  const effect = withCache(Effect.flatMap(Array.isArray(folders) ? Effect.succeed(folders) : folders, list => deploy(executor.access, list, catalog, reporting, rules)));

  return { lines, effect };
}

function run(folders?: Folders, catalog?: Array<string>) {
  const { lines, effect } = deploying(folders, catalog);

  return { lines, done: runEffect(effect) };
}

/** The message of the PackageError `effect` fails with. */
async function refused(effect: Effect.Effect<unknown, Failure, PackageServices>): Promise<string> {
  const failure = await runEffect(Effect.flip(effect));

  expect(Predicate.isTagged(failure, "PackageError")).toBe(true);

  return failure.message;
}

test("a repeat deploy keeps the active version, checks no type and still checks the account link; changed files deploy again", async () => {
  rootApp("demo");
  write(join(dir, "executor-apps/demo/ui/public/pixel.bin"), Buffer.from([255, 0]));
  write(join(dir, "executor-apps/demo/ui/public/message.txt"), "café");
  expect(await run().done).toBe("1 deployed, 0 unchanged");
  executor.apps[0].requirements = { accounts: { demo: { scope: "app" } } };

  // office.ts differs on disk, but the upload generates it, so the app is unchanged.
  write(join(dir, "executor-apps/demo/office.ts"), "// different on disk, identical on upload\n");
  const second = run();

  expect(await second.done).toBe("0 deployed, 1 unchanged");
  expect(second.lines).toContain("unchanged executor-apps/demo → demo (app_1) version v1");
  expect(second.lines.join(" ")).toContain("connect its demo account. Open https://executor.example/connect/conn_1");
  executor.apps.push({ id: "other", slug: "other", activeVersion: null, requirements: executor.apps[0].requirements });
  const account = { id: "acct_1", label: "demo (proof office at host.docker.internal:4096)" };
  executor.accountLinks.set("other", [{ requirement: "demo", account }]);
  const reused = run();
  await reused.done;
  expect(reused.lines).toContain("linked the demo account acct_1 to demo");
  expect(executor.writes().at(-1)).toEndWith("/app_1/accounts/app/demo/acct_1");
  executor.apps.pop();

  write(join(dir, "executor-apps/demo/ui/public/pixel.bin"), Buffer.from([255, 1]));
  expect(await run().done).toBe("1 deployed, 0 unchanged");
  rmSync(join(dir, "executor-apps/demo/ui/public/message.txt"));
  expect(await run().done).toBe("1 deployed, 0 unchanged");
  expect(executor.apps.map(app => [app.id, app.activeVersion])).toEqual([["app_1", "v3"]]);
});

test("unchanged apps are not type-checked: a source that wouldn't type-check is left alone while it is what runs", async () => {
  rootApp("demo");
  await run().done;
  const deployedVersion = executor.apps[0].activeVersion;

  // Make the running source broken too, then make the disk match it: compare says unchanged.
  rootApp("demo", { broken: true });
  executor.sources.set(`app_1@${deployedVersion}`, executor.sources.get(`app_1@${deployedVersion}`)!.map(file => file.path === "index.ts" ? { ...file, content: "export const broken: number = 'text';\n" } : file));
  const before = executor.writes().length;

  expect(await run().done).toBe("0 deployed, 1 unchanged");
  expect(executor.writes().length).toBe(before);
});

test("when changed apps fail their type-check, the command names every one and writes nothing: no manifest edit, install, create or deploy", async () => {
  rootApp("good", { apps: "0.9.0" });
  rootApp("bad", { broken: true });
  rootApp("worse", { broken: true });
  const manifest = readFileSync(join(dir, "executor-apps/good/package.json"), "utf8");
  const error = await refused(deploying(appFolders(dir, ["github"], []), ["github"]).effect);

  expect(error).toMatch(/^executor-apps\/(bad|worse), executor-apps\/(bad|worse) don't type-check against apps@1\.0\.0; nothing was deployed$/);
  expect(error).toContain("bad");
  expect(error).toContain("worse");
  expect(executor.writes()).toEqual([]);
  expect(readFileSync(join(dir, "executor-apps/good/package.json"), "utf8")).toBe(manifest);
});

test("a contributed app deploys under its namespace with its generated package.ts and the served framework, leaving the package's files alone, and asks for its own account", async () => {
  const folder = contributed();
  write(join(folder.dir, "office.ts"), "// example only");
  const disk = readFileSync(join(folder.dir, "package.json"), "utf8");

  expect(await run([folder]).done).toBe("1 deployed, 0 unchanged");
  const files = executor.sources.get("app_1@v1")!;

  expect(executor.apps[0].slug).toBe("widget");
  expect(files.find(file => file.path === "office.ts")?.content).toBe(rules.modules.get("office.ts"));
  expect(files.find(file => file.path === "package.ts")?.content).toBe(packageModule(folder.contributor!));
  expect(files.find(file => file.path === "package.json")?.content).toBe('{ "dependencies": { "apps": "1.0.0" }, "executor": { "title": "Widget Dashboard" } }\n');
  expect(readFileSync(join(folder.dir, "package.json"), "utf8")).toBe(disk);

  executor.apps[0].requirements = { accounts: { doop: { scope: "app", provider: "doop-key" }, demo: { scope: "app" } } };
  const again = run([folder]);

  expect(await again.done).toBe("0 deployed, 1 unchanged");
  expect(again.lines).toContain("widget: connect its doop account. Open https://executor.example/connect/conn_1 (the link expires in thirty minutes; office apps deploy makes a new one)");
  expect(executor.writes().filter(line => line === "POST /api/organizations/proof/apps")).toHaveLength(1);

  // A settings change is a changed upload: the same app gets a new version.
  expect(await run([contributed({ color: "green" })]).done).toBe("1 deployed, 0 unchanged");
  expect(executor.apps.map(app => [app.id, app.activeVersion])).toEqual([["app_1", "v2"]]);
});

test("the generated package.ts preserves the deployed bytes", () => {
  expect(packageModule({ name: "design", settings: { port: 41_441, executor_app: true } })).toBe(`// Generated by \`office apps deploy\` from the design package's settings in office.ts.
export const settings = {
  "port": 41441,
  "executor_app": true
};
`);
});

test("deploy edits only dependencies.apps, then leaves an already-correct pin byte for byte", async () => {
  rootApp("demo");
  const path = join(dir, "executor-apps/demo/package.json");
  const manifest = '{\r\n  "devDependencies": {"apps": "keep"},\r\n  "extra": [{"dependencies": {"apps": "keep here too"}}],\r\n  "dependencies": {"\\u0061pps" : "0.9.0" }\r\n}\r\n';
  const expected = manifest.replace("0.9.0", "1.0.0");

  write(path, manifest);
  const { lines, done } = run();

  await done;
  expect(lines).toContain("updated executor-apps/demo/package.json: apps 0.9.0 → 1.0.0");
  expect(readFileSync(path, "utf8")).toBe(expected);
  expect(executor.sources.get("app_1@v1")?.find(file => file.path === "package.json")?.content).toBe(expected);

  const escaped = expected.replace("1.0.0", String.raw`\u0031.0.0`);

  write(path, escaped);
  const again = run();

  await again.done;
  expect(again.lines.some(line => line.startsWith("updated "))).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(escaped);
  expect(executor.sources.get("app_1@v2")?.find(file => file.path === "package.json")?.content).toBe(escaped);
});

test("a missing dependencies.apps stops the batch before any manifest edit or Executor write", async () => {
  rootApp("good", { apps: "0.9.0" });
  rootApp("missing");
  write(join(dir, "executor-apps/missing/package.json"), '{"devDependencies":{"apps":"1.0.0"}}');

  expect(await refused(deploying().effect)).toBe("executor-apps/missing/package.json must declare dependencies.apps as a version string");
  expect(executor.writes()).toEqual([]);
  expect(readFileSync(join(dir, "executor-apps/good/package.json"), "utf8")).toBe('{"dependencies":{"apps":"0.9.0"}}');
});

test.each(["my_app", "search", "test--app", "a".repeat(64)])("refuses %s before Executor can create a differently named app", async (slug) => {
  rootApp(slug);
  expect(await refused(deploying().effect)).toStartWith(`executor-apps/${slug}: ${slug} is not an Executor slug`);
  expect(executor.requests).toEqual([]);
});

test("catalog apps install once, keep the adopted app's identity, and an unadopted source can't take an installed catalog app's slug", async () => {
  await run([], ["github"]).done;
  await run([], ["github"]).done;
  expect(executor.writes()).toEqual(["POST /api/organizations/proof/apps/install"]);

  // Adopted: its source is copied with the marker and deploys onto the installed app.
  expect(await runEffect(Effect.flatMap(appFolders(dir, ["github"], []), folders => adoptCatalog(dir, ["github"], "github", executor.access, folders)))).toBe("adopted github (app_1) into executor-apps/github; commit its source and use office apps deploy after editing");
  expect(readFileSync(join(dir, "executor-apps/github/.office-catalog"), "utf8")).toBe("github\n");
  expect(await refused(adoptCatalog(dir, ["github"], "github", executor.access, []))).toEndWith("already exists; adoption will not overwrite it");
  expect(await run(appFolders(dir, ["github"], []), ["github"]).done).toBe("0 deployed, 1 unchanged");
  expect(executor.apps.map(app => app.id)).toEqual(["app_1"]);

  // Unadopted, with the catalog app unlisted: rejected before any write.
  rmSync(join(dir, "executor-apps/github/.office-catalog"));
  const before = executor.writes().length;

  expect(await refused(deploying(appFolders(dir, [], []), []).effect)).toBe("github: local app would overwrite an installed catalog app; adopt it or rename the local folder");
  // Listed as well: the catalog plan refuses the local folder.
  expect(await refused(deploying(appFolders(dir, ["github"], []), ["github"]).effect)).toBe("catalog app github conflicts with a local app folder; rename one of them");
  expect(executor.writes().length).toBe(before);
});

test("on a fresh Executor, an adopted folder deploys onto the catalog app installed in the same run instead of creating another", async () => {
  write(join(dir, "executor-apps/github/package.json"), '{"dependencies":{"apps":"1.0.0"}}');
  write(join(dir, "executor-apps/github/index.ts"), "export default { edited: true };\n");
  write(join(dir, "executor-apps/github/.office-catalog"), "github\n");

  expect(await run(appFolders(dir, ["github"], []), ["github"]).done).toBe("1 deployed, 0 unchanged");
  expect(executor.writes()).toEqual(["POST /api/organizations/proof/apps/install", "POST /api/organizations/proof/apps/app_1/deploy"]);
  expect(executor.apps.map(app => [app.id, app.activeVersion])).toEqual([["app_1", "v2"]]);
});

test("the catalog plan refuses an app of another origin and an inexact ID; adoption refuses paths outside the app and leaves no partial copy", async () => {
  const base = "/api/organizations/proof";
  const github = { id: "app_9", slug: "github", activeVersion: null };

  expect(await refused(catalogPlan(executor.access, base, ["github"], [{ ...github, copiedFrom: null }], []))).toBe("Executor app github exists but is not from @executor.sh/github");
  expect(await refused(catalogPlan(executor.access, base, ["git"], [], []))).toContain("no exact entry");
  expect(await refused(adoptCatalog(dir, [], "github", executor.access, []))).toContain("list github in the executor package's catalog_apps setting");

  const apps: Array<ExecutorApp> = [];

  await runEffect(Effect.flatMap(catalogPlan(executor.access, base, ["github"], apps, []), plan => installMissing(executor.access, base, plan, apps)));
  executor.sources.set("app_1@v1", [{ path: "package.json", content: "{}" }, { path: "index.ts", content: "" }, { path: "../escape", content: "" }]);
  expect(await refused(adoptCatalog(dir, ["github"], "github", executor.access, []))).toBe('github: invalid app source path "../escape"');
  expect(() => readFileSync(join(dir, "executor-apps/github/package.json"))).toThrow();
});

test("check reports readiness, the key, and missing or undeployed apps", async () => {
  const { default: definition } = await import("../office.ts");
  const host = { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } };
  const machineData = join(dir, "state/data/executor");
  const key = join(machineData, "office-executor.env");
  const check = (catalog: Array<string>) => runEffect(definition.check!({
    office: { dir, name: "proof", launcher: "office" }, machineData, entries: () => [], host, machine: fakeMachine(),
    settings: { port: Number(new URL(executor.url).port), owner_store: "secrets/owner.enc.json", catalog_apps: catalog },
  }));

  rootApp("demo");
  const ready: Array<Problem> = [{ level: "passed", message: "Executor ready" }, { level: "passed", message: "Executor key works" }];
  expect(await check([])).toEqual([ready[0], { level: "failed", message: "Executor key missing; run office executor setup" }]);
  write(key, "EXECUTOR_TOKEN=fixture");
  expect(await check(["github"])).toEqual([...ready, { level: "failed", message: "Executor serves apps@1.0.0: catalog app github is missing; demo isn't deployed; run office apps deploy" }]);
  await run(appFolders(dir, ["github"], []), ["github"]).done;
  expect(await check(["github"])).toEqual(ready);

  write(key, "EXECUTOR_TOKEN=rejected");
  expect(await check([])).toEqual([ready[0], { level: "failed", message: "Executor key: GET /api/context: HTTP 401 unauthorized; run office executor setup" }]);
  expect(executor.writes().filter(line => line.startsWith("POST")).length).toBe(3);
});

test("office and contributed apps needing generated office.ts fail before deployment without a registered renderer", async () => {
  rootApp("demo");
  const folder = contributed();
  write(join(folder.dir, "office.ts"), "// example only");
  const access = { request: executor.access.request };
  const reporting: Reporting = { line: () => Effect.void, progress: () => Effect.void, verbose: false };
  for (const app of [...await runEffect(appFolders(dir, [], [])), folder]) {
    expect(await refused(deploy(access, [app], [], reporting, { modules: new Map(), links: new Map() }))).toContain(`${app.where}/office.ts needs a registered generated module`);
  }
  expect(executor.writes()).toEqual([]);
});

test("a root app without a generated module or account rule offers a native connect link", async () => {
  rootApp("demo");
  rmSync(join(dir, "executor-apps/demo/office.ts"));
  const folders = await runEffect(appFolders(dir, [], []));
  const lines: Array<string> = [];
  const reporting: Reporting = { line: text => Effect.sync(() => { lines.push(text); }), progress: () => Effect.void, verbose: false };
  const apply = () => runEffect(withCache(deploy(executor.access, folders, [], reporting, { modules: new Map(), links: new Map() })));
  await apply();
  executor.apps[0].requirements = { accounts: { opencode: { scope: "app" } } };
  await apply();
  expect(lines).toContain("demo: connect its opencode account. Open https://executor.example/connect/conn_1 (the link expires in thirty minutes; office apps deploy makes a new one)");
});
