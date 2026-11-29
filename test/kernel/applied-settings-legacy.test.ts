// Guards the legacy reader's watch, which the built-in plugins use until they move to the Effect
// API; deleted with sdk/applied-settings-legacy.ts in slice 08.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppliedSettings, AppliedSettingsError, watchAppliedSettings } from "../../sdk/applied-settings-legacy.ts";
import { publishAppliedSettings } from "../../src/applied-settings.ts";
import { run } from "../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-applied-settings-legacy-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const entry = (name: string, settings: AppliedSettings) => ({ entry: { name }, settings });

/** Waits until `done` holds, for a file watcher's events. */
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
}

test("a watch reports its package's changes across replacement by rename, and nothing for another package's", async () => {
  mkdirSync(join(dir, ".office/runtime"), { recursive: true });
  const changes: AppliedSettings[] = [];
  const errors: (string | undefined)[] = [];
  const watch = watchAppliedSettings(dir, "demo", settings => changes.push(settings), error => errors.push(error instanceof AppliedSettingsError ? error.problem : error.message));

  try {
    await run(publishAppliedSettings({ dir }, [entry("demo", { port: 1, nested: { a: 1, b: 2 } }), entry("other", { x: 1 })]));
    await until(() => changes.length > 0);
    expect(changes).toEqual([{ port: 1, nested: { a: 1, b: 2 } }]);

    // Another package's change, the same values in another key order, an unrelated file: nothing.
    await run(publishAppliedSettings({ dir }, [entry("demo", { nested: { b: 2, a: 1 }, port: 1 }), entry("other", { x: 2 })]));
    writeFileSync(join(dir, ".office/runtime/settings.json.new"), "{}");
    renameSync(join(dir, ".office/runtime/settings.json"), join(dir, ".office/runtime/settings.json.old"));
    writeFileSync(join(dir, ".office/runtime/settings.json"), `{"packages": {"other": {"x": 2}, "demo": {"nested": {"b": 2, "a": 1}, "port": 1}}}`);
    await Bun.sleep(150);
    expect(changes).toHaveLength(1);

    await run(publishAppliedSettings({ dir }, [entry("demo", { port: 2 }), entry("other", { x: 2 })]));
    await until(() => changes.length > 1);
    expect(changes.at(-1)).toEqual({ port: 2 });

    // Withdrawn, then back with the last values: an error, then nothing new.
    await run(publishAppliedSettings({ dir }, [entry("other", { x: 2 })]));
    await until(() => errors.includes("missing-package"));
    await run(publishAppliedSettings({ dir }, [entry("demo", { port: 2 })]));
    await Bun.sleep(150);
    expect(changes).toHaveLength(2);
  } finally {
    watch.close();
  }
});
