import { expect, test } from "bun:test";
import { chmodSync, statSync, writeFileSync } from "node:fs";
import { checkApplication } from "../../../../src/commands/check/project.ts";
import { recordPath } from "../../../../src/typed-publication/record.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { project } from "../publication/project.fixture.ts";

test("check distinguishes changed installation, owner input and delivered content from an intact application", async () => {
  using p = project();
  p.write("packages/local/demo/asset", "original");
  const desired = await run(p.candidate);
  await run(p.publish(desired));
  const check = p.isolated(checkApplication(desired));
  await run(check);
  const installation = { ...desired.installation, graph: "b".repeat(64) };
  expectOfficeError(await failureOf(p.isolated(checkApplication({ ...desired, installation }))), "Installed graph differs");
  p.write("packages/local/demo/asset", "changed");
  expectOfficeError(await failureOf(check), "Project inputs changed since sync");
  p.write("packages/local/demo/asset", "original");
  p.write(".office/packages/demo/asset", "foreign");
  expectOfficeError(await failureOf(check), "delivery missing or changed");
  expect(p.read(".office/packages/demo/asset")).toBe("foreign");
});

test("unreadable ownership evidence cannot authorize replacement of a Git delivery", async () => {
  using p = project();
  await run(p.sync);
  const file = ".office/packages/opencode/skills/opencode-sessions/SKILL.md";
  p.write(file, "edited");
  writeFileSync(await run(p.isolated(recordPath(p.root))), "{");
  expectOfficeError(await failureOf(p.sync), "Invalid application ownership");
  expect(p.read(file)).toBe("edited");
});

test("a lost executable mode is drift, and sync cannot overwrite it even when the authored command is intact", async () => {
  using p = project();
  const source = p.path("packages/local/demo/bin/start");
  const delivered = p.path(".office/packages/demo/bin/start");
  p.write("packages/local/demo/bin/start", "#!/bin/sh\nexit 0\n");
  chmodSync(source, 0o755);
  const desired = await run(p.candidate);
  await run(p.publish(desired));
  expect(statSync(delivered).mode & 0o777).toBe(0o755);
  chmodSync(delivered, 0o644);
  expectOfficeError(await failureOf(p.isolated(checkApplication(desired))), "delivery missing or changed");
  expectOfficeError(await failureOf(p.publish(desired)), "changed since sync");
  expect(statSync(delivered).mode & 0o777).toBe(0o644);
  expect(statSync(source).mode & 0o777).toBe(0o755);
});
