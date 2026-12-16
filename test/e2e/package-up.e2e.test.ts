import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("up replays setup once after sync, starts Compose before hooks, and reconciles packages' timers only after resync", async () => {
  using o = await lifecycleProject();
  const timers = 'import { systemd } from "@office/core/systemd/handles";';
  o.write("compose.yaml", "services: {cache: {image: redis}}\n");
  o.pkg("notes", `{
    settings: Schema.Struct({ two: Schema.Boolean, at: Schema.String }),
    setup: ctx => Effect.andThen(Effect.sync(() => appendFileSync(join(process.env.HOME, "counter"), "setup\\n")),
      systemd.timers.add(ctx, () => [{id:"a", calendar:ctx.settings.at, run:["notes","say","100%","$HOME"]}, ...(ctx.settings.two ? [{id:"b", calendar:"daily", run:["notes"]}] : [])])),
    up: ({office}) => Effect.sync(() => {
      writeFileSync(join(office.dir, "notes-up"), office.name);
      return ["up as " + office.name];
    }),
    down: ({office}) => Effect.sync(() => {
      rmSync(join(office.dir, "notes-up"), {force:true});
      return ["marker removed"];
    }),
    commands: {"notes name": {summary:"Print the office name", result: ({office}) => Effect.succeed(office.name)}},
  }`, timers, 'requires:["systemd"]');
  o.pkg("other", '{setup: ctx => systemd.timers.add(ctx, () => [{id:"x",calendar:"daily",run:["other"]}])}', timers, 'requires:["systemd"]');
  const configure = (two: boolean) => o.select(["other"], {
    imports: 'import Notes from "./packages/local/notes/index.ts";',
    before: `yield* Notes({two:${two}, at:"${two ? "*-*-* 06:00:00 UTC" : "Tue *-*-* 08:00:00 UTC"}"});`,
  });
  o.consent();
  configure(true);
  o.sync();
  const counter = join(o.home, "counter");
  rmSync(counter);
  const first = o.cli(0, "up");
  expect(first).toContain("package notes: up as studio");
  expect(o.read("notes-up")).toBe("studio");
  expect(o.files()).toEqual(["notes-a", "notes-b", "other-x"].flatMap(id => [".service", ".timer"].map(suffix => `office-studio-${id}${suffix}`)));
  const unit = (name: string) => readFileSync(join(o.units, `office-studio-${name}`), "utf8");
  expect(unit("notes-a.service")).toContain(`"--office" "${o.dir}" "applied" "notes" "say" "100%%" "$$HOME"`);
  expect(readFileSync(counter, "utf8")).toBe("setup\n");
  const log = o.take();
  const started = log.findIndex(line => / up -d /.test(line));
  expect(started).toBeGreaterThanOrEqual(0);
  expect(log.findIndex(line => line.includes("enable --now office-studio-notes-a.timer"))).toBeGreaterThan(started);
  configure(false);
  expect(o.cli(1, "up")).toContain("sync");
  expect(o.take()).toEqual([]);
  o.sync();
  o.cli(0, "up");
  expect(o.files()).toHaveLength(4);
  expect(unit("notes-a.timer")).toContain("\nOnCalendar=Tue *-*-* 08:00:00 UTC\nPersistent=true\n");
  rmSync(join(o.home, "manager/office-studio-notes-a.timer"));
  expect(o.cli(1, "check")).toContain("FAIL package systemd: office-studio-notes-a.timer is inactive (run office up)");
  expect(o.cli(0, "notes", "name")).toBe("studio\n");
  // Dependents' down hooks run before their provider's, which removes every timer.
  const down = o.cli(0, "applied", "down");
  expect(down.indexOf("package notes: marker removed")).toBeLessThan(down.indexOf("package systemd: removed"));
  expect(existsSync(join(o.dir, "notes-up"))).toBe(false);
  expect(o.files()).toEqual([]);
  o.cli(0, "down");
  expect(o.files()).toEqual([]);
}, 30_000);

test("failed up stops later hooks without undoing earlier starts; replay failure starts nothing", async () => {
  using o = await lifecycleProject();
  o.write("compose.yaml", "services: {cache: {image: redis}}\n");
  for (const name of ["first", "after"]) {
    o.pkg(name, `{up: ({office}) => Effect.sync(() => writeFileSync(join(office.dir, "${name}-up"), ""))}`);
  }
  o.pkg("thrower", `{
    setup: () => existsSync(join(process.env.HOME, "fail")) ? Effect.fail(new PackageError({message:"setup boom"})) : Effect.void,
    up: () => Effect.fail(new PackageError({message:"up boom"}))
  }`);
  o.select(["first", "thrower", "after"]);
  o.sync();
  expect(o.cli(1, "up")).toContain("package thrower: its up failed: up boom");
  expect(o.read("first-up")).toBe("");
  expect(existsSync(join(o.dir, "after-up"))).toBe(false);
  const calls = o.take().join("\n");
  expect(calls).toContain(" up -d ");
  expect(calls).not.toMatch(/ (down|stop|rm)\b/);
  rmSync(join(o.dir, "first-up"));
  writeFileSync(join(o.home, "fail"), "");
  expect(o.cli(1, "up")).toContain("setup boom");
  expect(o.take()).toEqual([]);
  expect(existsSync(join(o.dir, "first-up"))).toBe(false);
}, 30_000);
