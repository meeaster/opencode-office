import { expect, test } from "bun:test";
import { existsSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("missing or redirected completion evidence prevents unbound hooks without blocking recorded native shutdown", async () => {
  using o = await lifecycleProject();
  o.write("compose.yaml", "services: {cache: {image: redis}}\n");
  o.pkg("keeper", '{down: ({office}) => Effect.sync(() => rmSync(join(office.dir,"marker")))}');
  o.select(["keeper"]);
  o.sync();
  const folder = join(o.env.XDG_STATE_HOME, "office/applied");
  const file = join(folder, readdirSync(folder)[0]);
  const saved = join(o.home, "saved");
  for (const redirected of [true, false]) {
    o.cli(0, "up");
    o.write("marker", "");
    renameSync(file, saved);
    if (redirected) {
      symlinkSync(saved, file);
    }
    expect(o.cli(1, "down")).toContain("package down hooks failed");
    expect(existsSync(join(o.dir, "marker"))).toBe(true);
    expect(o.take().join("\n")).toMatch(/docker compose -p office-studio .* down/);
    renameSync(saved, file);
  }
}, 30_000);
