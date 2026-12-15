import { expect, test } from "bun:test";
import { existsSync, rmSync, symlinkSync } from "node:fs";
import { Schema } from "effect";
import { join } from "node:path";
import { fixture, write } from "./opencode-scope.fixture.ts";

test("unregistered folders are inert; sync refuses a server through a symlink", async () => {
  using f = await fixture();
  f.select("none");
  f.write("packages/local/gui/dist/gui-experimental.cjs", "// not registered");
  await f.run(["sync", "--packages"]);
  expect(existsSync(join(f.dir, ".opencode/plugins/common"))).toBe(false);
  expect(existsSync(join(f.env.OFFICE_APP_PANELS_DIR, "common"))).toBe(false);
  rmSync(join(f.dir, "packages/local/plugin"), { recursive: true });
  symlinkSync("extensions/server", join(f.dir, "packages/local/plugin"));
  f.select("basic");
  expect(await f.run(["sync", "--packages"], 1)).toContain("without redirects");
  expect(existsSync(join(f.dir, ".opencode/plugins/common"))).toBe(false);
});

test("check and inspect report desired registrations and applied drift: no deletion advice while unread, no skill guessed from folders, retained panels by registration", async () => {
  using f = await fixture();
  f.select("both");
  const pkg = join(f.dir, "packages/local");
  const removal = "none of its packages has that panel now";
  write(join(pkg, "skills/helper/SKILL.md"), "---\nname: helper\ndescription: fixture\n---\nHelper.\n");
  await f.run(["sync", "--packages"]);
  const receipt = ".office/opencode/copies.json";
  const original = f.read(receipt);
  const { copies } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ copies: Schema.Array(Schema.String) })))(original);
  f.write(receipt, JSON.stringify({ copies: [...copies, ".opencode/plugins/old"] }));
  let check = await f.run(["check"], 1);
  expect(check).not.toContain("helper");
  expect(check).not.toContain(removal);
  expect(check).toContain(".opencode/plugins/old is a delivered copy with no declared package plugin (office sync removes it)");
  f.write(receipt, original);

  // Still selected, but the last delivery failed: the panel is not this office's to delete.
  f.select("missing");
  await f.run(["sync", "--packages"], 1);
  check = await f.run(["check"], 1);
  expect(check).not.toContain(removal);
  expect(await f.run(["opencode", "inspect"])).toContain("desktop: common (");
  // Settings changed since the last sync: check reads what the package registers now.
  f.select("server");
  check = await f.run(["check"], 1);
  expect(check).not.toContain("helper");

  await f.run(["sync", "--packages"]);
  const inspect = await f.run(["opencode", "inspect"]);
  expect(inspect).toContain("desktop: retained panel, not declared by its package (");
  expect(inspect).not.toContain("desktop: common (");
  expect(await f.run(["check"], 1)).toContain(removal);

  f.select("panel");
  await f.run(["sync", "--packages"]);
  expect(await f.run(["check"], 1)).not.toContain("helper");
  expect(await f.run(["opencode", "inspect"])).toContain("desktop: common (");

  // Registering neither asset leaves no record for the package: its panel is still only retained.
  f.select("none");
  await f.run(["sync", "--packages"]);
  const none = await f.run(["opencode", "inspect"]);
  expect(none).toContain("desktop: retained panel, not declared by its package (");
  expect(none).not.toContain("desktop: common (");
}, 60_000);
