import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { typedProject } from "../support/typed-project.ts";
import { check, install } from "./author-example.fixture.ts";

test("generated skills offers meeting notes immediately and only spec-kit imports tool handles", async () => {
  using f = await typedProject({ withInstaller: true });
  install(f, "generated-skills");
  // Without Socket Firewall, sync selects no tool release, so spec-review's tool waits for office up.
  rmSync(join(f.env.XDG_DATA_HOME, "office/host-tools/bin/sfw"));
  expect(f.cli(0, "sync", "--packages")).toContain("enabled skills spec-review are deferred");
  expect(f.read(".agents/skills/meeting-notes/SKILL.md")).toContain("name: meeting-notes");
  const script = Bun.spawnSync([process.execPath, "--no-install", ".office/packages/spec-kit/scripts/spec-review.ts"], {
    cwd: f.dir,
    env: { ...f.env, OFFICE_ROOT: f.dir, OFFICE_TOOL: "jq", OFFICE_PACKAGE_DATA: join(f.dir, ".office/data/spec-kit") },
  });
  expect(script.exitCode, script.stderr.toString()).toBe(0);
  f.cli(0, "sync", "--packages");
  expect(f.read(".agents/skills/spec-review/SKILL.md")).toContain('Review profile: "release"');

  rmSync(join(f.dir, "node_modules/@office/core/packages/tools/handles.ts"));
  expect(check(f, ["packages"])).toEqual({ status: 1, diagnostics: [
    "packages/local/spec-kit/office.ts(4,23) TS2307",
    "packages/local/spec-kit/office.ts(10,3) TS2322",
  ] });
}, 60_000);
