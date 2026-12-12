import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("sync sees all registrations and check reports warnings and failures without rerunning sync", async () => {
  using o = await lifecycleProject();
  o.consent();
  o.write("packages/local/items.ts", `import {Registry} from "@office/core/sdk"; import {Schema} from "effect";
    export const items = Registry.define({id:"provider.items",schema:Schema.Struct({name:Schema.String})});`);
  const items = 'import {items} from "../items.ts";';
  o.pkg("provider", `{
    setup: c => c.registry(items),
    sync: ({office, entries}) => Effect.sync(() => {
      writeFileSync(join(office.dir,"notes"),"x");
      return ["wrote notes", ...entries(items).map(e => "entry from " + e.owner)];
    }),
    check: ({office}) => {
      const mode = readFileSync(join(office.dir,"mode"),"utf8");
      return mode === "throw" ? Effect.fail(new PackageError({message:"check boom"})) :
        Effect.succeed([{level:mode, message:"watch out"}]);
    }
  }`, items);
  for (const id of ["early", "late"]) {
    o.pkg(id, `{setup: c => items.add(c,{name:"${id}"}), check: () => Effect.succeed([{level:"warning",message:"${id} warning"}])}`, items, 'requires:["provider"]');
  }
  o.select(["early", "provider", "late"]);
  const output = o.cli(0, "sync", "--verbose");
  for (const line of ["wrote notes", "entry from early", "entry from late"]) {
    expect(output).toContain(`package provider: ${line}`);
  }
  expect(o.read("notes")).toBe("x");
  rmSync(join(o.dir, "notes"));
  o.write("mode", "warning");
  expect(o.cli(0, "check")).toContain("WARN package provider: watch out");
  o.write("mode", "failed");
  expect(o.cli(1, "check")).toContain("FAIL package provider: watch out");
  o.write("mode", "throw");
  const thrown = o.cli(1, "check");
  expect(thrown).toContain("FAIL package provider: its check failed: check boom");
  expect(thrown).toContain("WARN package late: late warning");
  expect(existsSync(join(o.dir, "notes"))).toBe(false);
}, 30_000);

test("missing declarations and rejected setup run no sync or check hooks", async () => {
  using o = await lifecycleProject();
  o.pkg("marker", `{
    sync: ({office}) => Effect.sync(() => writeFileSync(join(office.dir,"trace"),"sync")),
    check: ({office}) => Effect.sync(() => { writeFileSync(join(office.dir,"trace"),"check"); return []; })
  }`);
  o.select(["marker"]);
  o.sync();
  rmSync(join(o.dir, "trace"));
  o.write("packages/local/marker/new", "candidate");
  o.select(["marker", "broken"]);
  for (const message of ["broken/index.ts", "broken setup"]) {
    for (const action of ["sync", "check"]) {
      expect(o.cli(1, action)).toContain(message);
      expect(existsSync(join(o.dir, "trace"))).toBe(false);
      expect(existsSync(join(o.dir, ".office/packages/marker/new"))).toBe(false);
    }
    o.pkg("broken", '{setup: () => Effect.fail(new PackageError({message:"broken setup"}))}');
  }
}, 30_000);
