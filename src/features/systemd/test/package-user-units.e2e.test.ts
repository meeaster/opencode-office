import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";

const shipped = "[Unit]\nDescription=Greeter\nAfter=network-online.target\n\n[Service]\nExecStart=/usr/bin/env sleep infinity\nRestart=always\n\n[Install]\nWantedBy=default.target\n";

test("office up installs a package's native unit, holds it unchanged, check sees it without containers, upgrades it explicitly, leaves it running when a tool it needs fails to stage, records the containers' pins when it fails to start, and down removes it", async () => {
  using o = await lifecycleProject();
  const { home, state, dir } = o;
  const pkg = join(dir, "packages/local/greeter");
  const unit = join(o.units, "office-studio-pkg-greeter.greeter.service");
  const cli = (...args: Array<string>) => o.cli(0, ...args);
  const calls = () => o.take().flatMap(line => line.startsWith("systemctl --user ") && !line.includes(" show ") ? [line.slice(17)] : []);
  const define = (tool = false) => o.pkg("greeter", `{
    setup: ctx => Effect.gen(function* () {
      ${tool ? 'const cli = yield* tools.require(ctx, { name: "npm:absent-fixture", minimum: "1.0.0", bin: "absent" });' : ""}
      yield* systemd.userUnits.add(ctx, { id: "greeter", file: "units/greeter.service", ${tool ? "restartWhenChanged: cli" : ""} });
    })
  }`, 'import { systemd } from "@office/core/systemd/handles"; import { tools } from "@office/core/tools/handles";', 'requires: ["systemd", "tools"]');
  define();
  o.write("packages/local/greeter/units/greeter.service", shipped);
  o.select(["greeter"], { imports: 'import { Systemd } from "@office/core/systemd";', before: "yield* Systemd();" });
  cli("sync", "--packages");

  expect(cli("up")).toContain("office-studio-pkg-greeter.greeter.service: started with its new definition, ready as PID 101");
  expect(readFileSync(unit, "utf8")).toBe(shipped);
  expect(calls()).toEqual(["enable --no-reload office-studio-pkg-greeter.greeter.service", "daemon-reload", "start office-studio-pkg-greeter.greeter.service"]);

  expect(cli("up")).toContain("office-studio-pkg-greeter.greeter.service: unchanged, ready as PID 101");
  expect(calls()).toEqual([]);

  // check reports the unit on the host though no container runs.
  const checked = o.invoke("check");

  expect(checked.stdout + checked.stderr).toMatch(/office-studio-pkg-greeter\.greeter\.service.*active and ready as PID 101/);
  expect(calls()).toEqual([]);

  writeFileSync(join(pkg, "units/greeter.service"), shipped.replace("Restart=always", "Restart=on-failure"));
  cli("sync", "--packages");
  expect(cli("up")).toContain("pending: office-studio-pkg-greeter.greeter.service: its definition changed while it runs as PID 101; office up --upgrade applies them");
  expect(calls()).toEqual([]);
  expect(readFileSync(unit, "utf8")).toBe(shipped);

  expect(cli("up", "--upgrade")).toContain("restarted with its new definition, ready as PID 102");
  expect(calls()).toEqual(["daemon-reload", "restart office-studio-pkg-greeter.greeter.service"]);
  expect(readFileSync(unit, "utf8")).toContain("Restart=on-failure");

  // A tool the unit now restarts with can't be staged: up stops at the shared tools, before any unit changes.
  define(true);
  cli("sync", "--packages");
  const failed = o.invoke("up", "--upgrade");

  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain("shared tools");
  expect(calls()).toEqual([]);
  expect(readFileSync(join(home, "manager/office-studio-pkg-greeter.greeter.service"), "utf8").trim()).toBe("102");
  expect(readFileSync(unit, "utf8")).toContain("Restart=on-failure");
  define();
  cli("sync", "--packages");

  // An upgrade moves Executor, then a stopped unit fails to start: up fails, but the containers' new pins stay recorded.
  const record = join(state, "applied.json");
  const applied = JSON.parse(readFileSync(record, "utf8"));
  const executor = applied.pins.executor.version;

  applied.pins.executor.version = "0.0.1";
  applied.highest.executor = "0.0.1";
  writeFileSync(record, JSON.stringify(applied));
  rmSync(join(home, "manager/office-studio-pkg-greeter.greeter.service"));
  writeFileSync(join(home, "manager/broken"), "");
  const broken = o.invoke("up", "--upgrade");

  expect(broken.status).toBe(1);
  expect(broken.stderr).toContain("office up stopped there, before the packages' up functions");
  expect(JSON.parse(readFileSync(record, "utf8")).pins.executor.version).toBe(executor);
  rmSync(join(home, "manager/broken"));
  calls();
  const retried = cli("up");

  expect(retried).not.toContain("applies executor");
  expect(retried).toContain("office-studio-pkg-greeter.greeter.service: started, ready as PID 103");
  expect(JSON.parse(readFileSync(record, "utf8")).pins.executor.version).toBe(executor);
  calls();

  cli("down");
  expect(calls()).toEqual(["disable --now office-studio-pkg-greeter.greeter.service", "daemon-reload"]);
  expect(existsSync(unit)).toBe(false);
}, 60_000);
