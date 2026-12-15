import { expect, test } from "bun:test";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("setup evaluates the owner once and replays the applied gathering once before starting hooks", async () => {
  using o = await lifecycleProject(true);
  o.consent();
  o.pkg("counted", `{
    setup: () => step("setup"), sync: () => step("sync"),
    up: () => step("up"), check: () => step("check").pipe(Effect.as([]))
  }`, String.raw`const step = name => Effect.sync(() => appendFileSync(join(process.env.HOME,"trace"),name+"\n"));`);
  o.select(["counted"], {
    imports: 'import { appendFileSync } from "node:fs";',
    before: String.raw`appendFileSync(process.env.HOME + "/trace","owner\n");`,
  });
  o.cli(0, "setup");
  expect(o.read("../home/trace")).toBe("owner\nsetup\nsync\nsetup\nup\ncheck\n");
}, 40_000);
