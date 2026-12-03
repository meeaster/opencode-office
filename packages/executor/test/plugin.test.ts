import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import { Effect } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { bundlePlugin } from "../../../src/tool.ts";
import { run } from "../../../test/support/effect.ts";
import { hookHandler, importPlugin, promptEvent, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test("the plugin attaches the office's Executor apps as the executor entry, from the applied catalog apps, the office's own apps and the last sync's record, and changes it only when they change", async () => {
  const office = mkdtempSync(join(tmpdir(), "executor-plugin-"));

  scratch.push(office);
  write(join(office, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [executor]\n");
  write(join(office, ".opencode/plugins/executor/index.js"), await run(bundlePlugin("executor")));
  write(join(office, "executor-apps/assistant/package.json"), '{"description":"Briefs and reports."}');
  write(join(office, ".office/executor/contributed.json"), '[{"slug":"widget","owner":"demo","description":"Widget"}]\n');
  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github"] } }));

  const plugin = await importPlugin<Host>(join(office, ".opencode/plugins/executor/index.js"));
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const changes: Array<[string, string | undefined]> = [];
  const registered = { dispose: Effect.void };
  const prompt = (sessionID: string) => Effect.runPromise(prompts[0]({ prompt: promptEvent(sessionID) }));

  const close = await startPlugin(plugin, {
    session: {
      hook: (name, callback) => Effect.sync(() => {
        expect(String(name)).toBe("prompt");
        prompts.push(hookHandler(name, callback));

        return registered;
      }),
      instructions: { entry: {
        list: () => Effect.succeed([]),
        put: input => Effect.sync(() => { changes.push([input.key, String(input.value)]); }),
        remove: input => Effect.sync(() => { changes.push([input.key, undefined]); }),
      } },
    },
  });

  try {
    await prompt("ses_1");
    await prompt("ses_1");
    expect(changes).toEqual([["executor", [
      "# Executor apps",
      "",
      "Use Executor apps through `office-executor` by name (the last folder of an `executor-apps/` path, or the name given). To change an office app, edit its source in `executor-apps/` and run `office apps deploy`; a package's app follows its package's settings.",
      "",
      "- `github` (catalog)",
      "- `executor-apps/assistant/`: Briefs and reports.",
      "- `widget` (package demo): Widget",
    ].join("\n")]]);

    await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github", "linear"] } }));
    await prompt("ses_1");
    expect(changes[1]?.[1]).toContain("- `linear` (catalog)");

    // An office with no apps at all has nothing to say.
    rmSync(join(office, "executor-apps"), { recursive: true });
    rmSync(join(office, ".office/executor"), { recursive: true });
    await run(writeAppliedSnapshot(office, { executor: { catalog_apps: [] } }));
    await prompt("ses_1");
    expect(changes[2]).toEqual(["executor", undefined]);

    // The package deselected while OpenCode runs: its entry goes on the next prompt.
    await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github"] } }));
    await prompt("ses_1");
    expect(changes[3]?.[1]).toContain("- `github` (catalog)");
    await run(writeAppliedSnapshot(office, { office: {} }));
    await prompt("ses_1");
    expect(changes[4]).toEqual(["executor", undefined]);
  } finally {
    await close();
  }
});
