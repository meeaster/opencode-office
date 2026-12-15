import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

const stop = `{
  setup: () => Effect.sync(() => appendFileSync(join(process.env.HOME, "setup-log"), "setup")),
  down: ({office, entries}) => Effect.sync(() => {
    rmSync(join(office.dir, "marker"), {force:true});
    return ["removed its marker", "entries: " + typeof entries];
  })
}`;

test("down uses the last started settings without owner or setup, continues past import and hook failures, and retries before retirement", async () => {
  using o = await lifecycleProject();
  o.write("compose.yaml", "services: {cache: {image: redis}}\n");
  o.pkg("keeper", `{
    settings: Schema.Struct({ count: Schema.Number }),
    up: () => Effect.void,
    down: ({settings}) => Effect.succeed(["stopped " + settings.count])
  }`);
  o.pkg("broken", "{}", 'if (existsSync(join(process.env.HOME,"fail"))) throw Error("broken on import");');
  o.pkg("changed", `{
    settings: Schema.Struct({ count: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(
      existsSync(join(process.env.HOME, "fail")) ? 2 : 1
    ))) }),
    down: () => Effect.succeed(["changed hook ran"])
  }`);
  o.pkg("thrower", `{down: () => existsSync(join(process.env.HOME,"fail")) ? Effect.fail(new PackageError({message:"down boom"})) : Effect.void}`);
  o.pkg("later", stop);
  const select = (count: number) => o.select(["broken", "changed", "thrower", "later"], {
    imports: 'import Keeper from "./packages/local/keeper/index.ts";', before: `yield* Keeper({count:${count}});`,
  });
  select(3);
  o.sync();
  o.cli(0, "up");
  select(9);
  o.sync();
  o.write("office.ts", 'throw Error("must not evaluate the owner")');
  o.write("marker", "");
  const fail = join(o.home, "fail");
  writeFileSync(fail, "");
  const setup = join(o.home, "setup-log");
  rmSync(setup);
  const output = o.cli(1, "down");
  expect(output).toContain("package keeper: stopped 3");
  expect(output).toContain("package broken: left out of shutdown: broken on import");
  expect(output).toContain("package changed: left out of shutdown: declaration or settings changed");
  expect(output).not.toContain("changed hook ran");
  expect(output).toContain("package thrower: its down failed: down boom");
  expect(output).toContain("package later: removed its marker\npackage later: entries: undefined");
  expect(existsSync(join(o.dir, "marker"))).toBe(false);
  expect(existsSync(setup)).toBe(false);
  expect(o.take().join("\n")).toMatch(/docker compose -p office-studio .* down/);
  o.select([]);
  expect(o.cli(1, "sync", "--packages")).toContain("Cannot retire thrower");
  rmSync(fail);
  expect(o.cli(0, "down")).toContain("changed hook ran");
  o.sync();
}, 40_000);
