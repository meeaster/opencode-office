import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, snapshot, write } from "./opencode-scope.fixture.ts";

test("explicit registrations: staged failures preserve the previous server bundle and panel; withdrawal respects other offices", async () => {
  using f = await fixture();
  f.select("both");
  const link = join(f.dir, ".opencode/plugins/common");
  const panel = join(f.env.OFFICE_APP_PANELS_DIR, "common/gui-experimental.cjs");
  const appConfig = join(f.env.OFFICE_APP_CONFIG_DIR, "opencode.json");
  write(appConfig, '{"plugins":["independent-owner-panel"]}');
  const sync = ["sync", "--packages"];
  await f.run(sync);
  const delivered = snapshot(link);
  expect(f.read(".opencode/plugins/common/index.js")).toContain("custom-command");
  expect(readFileSync(panel, "utf8")).toBe("// custom panel");
  const registration = readFileSync(appConfig, "utf8");
  expect(JSON.parse(registration).plugins).toHaveLength(2);
  await f.run(sync);
  expect(readFileSync(appConfig, "utf8")).toBe(registration);
  expect(await f.run(["opencode", "inspect"])).toContain("desired registration: server declared, desktop declared: package common");
  // A second server directory or an escaping panel fails the gathering: nothing is published or applied.
  for (const [mode, message] of [["duplicate", "opencode.plugins server directory added twice by package common"], ["escape", "opencode.panels desktop panel: file: Expected a string matching the RegExp"]]) {
    f.select(mode);
    expect(await f.run(sync, 1)).toContain(message);
    expect(snapshot(link)).toEqual(delivered);
    expect(readFileSync(panel, "utf8")).toBe("// custom panel");
  }

  // A panel file that isn't there fails at delivery: the last good bundle and panel stay.
  f.select("missing");
  expect(await f.run(sync, 1)).toContain("OpenCode panel asset must be an existing regular file inside the package");
  expect(snapshot(link)).toEqual(delivered);
  expect(readFileSync(panel, "utf8")).toBe("// custom panel");
  expect(await f.run(["opencode", "inspect"])).toContain("desired registration: server declared, desktop declared: package common");

  write(panel, "// a later office's copy");
  f.select("server");
  await f.run(sync);
  expect(readFileSync(panel, "utf8")).toBe("// a later office's copy");
  f.select("none");
  await f.run(sync);
  expect(existsSync(link)).toBe(false);
  expect(readFileSync(appConfig, "utf8")).toBe(registration);
  expect(readFileSync(panel, "utf8")).toBe("// a later office's copy");
  expect(await f.run(["opencode", "gui", "dev", "common"], 1)).toContain("common has no panel registered with opencode.panels.add");
  expect(existsSync(join(f.builder, ".opencode/plugins/independent.js"))).toBe(true);
}, 60_000);
