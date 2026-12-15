import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("down uses applied Compose inputs, labels and native unit even when owner code cannot load", async () => {
  using f = await lifecycleProject();
  f.pkg("notes", `{
    spawns: { label: "test=notes-\${OFFICE_NAME}" },
    setup: ctx => systemd.userUnits.add(ctx, { id: "bridge", file: "bridge.service" }),
  }`, 'import { systemd } from "@office/core/systemd/handles";', 'requires: ["systemd"]');
  f.write("packages/local/notes/bridge.service", "[Service]\nExecStart=/bin/true\n[Install]\nWantedBy=default.target\n");
  f.write("packages/local/notes/compose.yaml", "services: {notes: {image: example/notes}}\n");
  f.select(["notes"], { imports: 'import { Systemd } from "@office/core/systemd";', before: "yield* Systemd();" });
  f.sync();
  const unit = "office-studio-pkg-notes.bridge.service";
  expect(f.cli(0, "up")).toContain(`${unit}: started with its new definition, ready as PID`);
  expect(f.files()).toContain(unit);
  f.take();
  f.write("packages/local/notes/index.ts", 'throw Error("unread");');
  f.write("office.ts", 'import { writeFileSync } from "node:fs"; writeFileSync("imported", ""); throw Error("unread");');
  writeFileSync(join(f.bin, "docker"), `#!/bin/sh
echo "docker $*" >> "$HOME/calls"
case "$1" in ps) echo fixture-container;; esac
`);
  expect(f.cli(1, "down")).toContain("package notes: left out of shutdown: package contents changed");
  expect(existsSync(join(f.dir, "imported"))).toBe(false);
  expect(f.files()).not.toContain(unit);
  const calls = f.take().join("\n");
  expect(calls).toContain(`disable --now ${unit}`);
  expect(calls).toContain("--filter label=test=notes-studio");
  expect(calls).toContain("rm --force -- fixture-container");
  expect(calls).toContain(`${f.state}/packages/notes/include.yaml down`);
}, 30_000);

test("down after deselection routes to the recorded project and the next up uses the new selection", async () => {
  using f = await lifecycleProject();
  f.pkg("notes", "{}");
  f.write("packages/local/notes/compose.yaml", "services: {notes: {image: example/notes}}\n");
  f.select(["notes"]);
  f.sync();
  f.cli(0, "up");
  f.select([]);
  f.cli(0, "down");
  expect(f.take().join("\n")).toContain(`${f.state}/packages/notes/include.yaml down`);
  f.sync();
  f.cli(0, "up");
  expect(f.take().join("\n")).not.toContain("packages/notes/include.yaml");
}, 30_000);
