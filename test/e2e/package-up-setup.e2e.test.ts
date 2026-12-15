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
  o.write("../bin/docker", '#!/bin/sh\necho docker >> "$HOME/calls"\nexit 1\n', 0o755);
  const output = o.cli(0, "setup");
  expect(output).toContain("no containers");
  expect(output + o.read("office.lock")).not.toMatch(/executor|41440/i);
  expect(o.take()).not.toContain("docker");
  expect(o.read("../home/trace")).toBe("owner\nsetup\nsync\nsetup\nup\ncheck\n");
}, 40_000);
