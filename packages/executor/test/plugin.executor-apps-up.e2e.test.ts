import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyOfficeTools, builtinTools } from "../../../test/support/test-package.ts";
import { fixture, cli, select, widgets, app } from "./plugin.executor-apps.fixture.ts";

setDefaultTimeout(60_000);

test("up reconciles without a write or a type-check when nothing changed; without executor selected, apps is an unknown command, up deploys nothing and sessions list no apps", async () => {
  await using f = await fixture();

  widgets(f);
  const state = join(f.home, ".local/share/office/studio");
  const options = "{}";
  writeFileSync(join(f.bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(f.bin, "systemctl"), '#!/bin/sh\ncase "$*" in *FragmentPath*) exit 0;; *show*) echo ActiveState=active;; esac\nexit 0\n', { mode: 0o755 });
  await applyOfficeTools(state, builtinTools);
  select(f, app, options);
  await cli(f, 0, "pin");
  await cli(f, 0, "sync", "--packages");
  await cli(f, 0, "apps", "deploy");

  // A type-check now would run the failing compiler instead of installing anything.
  rmSync(join(f.env.XDG_CACHE_HOME, "office/apps-1.0.0/node_modules"));
  const compiler = join(f.env.XDG_CACHE_HOME, "office/apps-1.0.0/node_modules/typescript/bin");
  mkdirSync(compiler, { recursive: true });
  writeFileSync(join(compiler, "tsc"), 'throw new Error("unexpected typecheck");');
  const writes = f.executor.writes().length;
  const up = await cli(f, 0, "up");

  expect(up.both).toContain("package executor: unchanged .office/packages/widgets/executor-app → widget");
  expect(up.both).toContain("package executor: 0 deployed, 1 unchanged");
  expect(f.executor.writes().length).toBe(writes);

  const envFile = join(state, "data/executor/office-executor.env");
  expect(JSON.parse(f.read(".office/executor/connection.json"))).toEqual({ url: f.executor.url.replace("127.0.0.1", "localhost"), envFile });
  expect((await cli(f, 0, "executor", "setup")).stdout).toContain("Executor dashboard:");
  expect((await cli(f, 2, "executor", "token")).both).toContain("Unknown subcommand");
  rmSync(envFile);
  expect((await cli(f, 0, "up")).both).toContain("run office executor setup");

  // Not selected: an executor-apps/ folder is just files.
  f.write("executor-apps/assistant/package.json", "{}\n");
  select(f, "yield* Widgets();", options);
  await cli(f, 0, "down");
  await cli(f, 0, "sync", "--packages");
  const requests = f.executor.requests.length;

  expect((await cli(f, 2, "apps", "deploy")).both).toContain('Unknown subcommand "apps deploy"');
  expect((await cli(f, 0, "up")).both).not.toContain("package executor");
  expect(existsSync(join(f.dir, ".opencode/plugins/executor"))).toBe(false);
  expect(f.executor.requests.length).toBe(requests);
});
