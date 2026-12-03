import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin/effect";
import type { SessionPrompt } from "@opencode/plugin/effect/session";
import { Effect } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { bundlePlugin } from "../../../src/tool.ts";
import { run } from "../../../test/support/effect.ts";
import { effectPluginContext, importPlugin, startPlugin } from "../../../test/support/plugin-office.fixture.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** An office with the repos plugin's bundle delivered. */
async function office() {
  const dir = mkdtempSync(join(tmpdir(), "repos-plugin-"));

  scratch.push(dir);
  writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [repos]\n");
  mkdirSync(join(dir, ".opencode/plugins/repos"), { recursive: true });
  writeFileSync(join(dir, ".opencode/plugins/repos/index.js"), await run(bundlePlugin("repos")));

  return dir;
}

/** Each session's stored instruction entries, as OpenCode keeps them across plugin loads, and every change written. */
function server() {
  const entries = new Map<string, Map<string, string>>();
  const changes: Array<[string, string, string | undefined]> = [];

  return { entries, changes };
}

/** Starts the delivered plugin against `store`, as OpenCode loads it. */
async function started(dir: string, store: ReturnType<typeof server>) {
  const plugin = await importPlugin<Plugin.Plugin>(join(dir, ".opencode/plugins/repos/index.js"));
  const prompts: Array<(event: SessionPrompt) => Effect.Effect<void>> = [];
  const registered = { dispose: Effect.void };
  const session = (id: string) => store.entries.get(id) ?? store.entries.set(id, new Map()).get(id) ?? new Map<string, string>();

  const close = await startPlugin(plugin, effectPluginContext({
    session: {
      hook: (name, callback) => Effect.sync(() => {
        expect(String(name)).toBe("prompt");
        // SAFETY: Only prompt hooks are accepted by the assertion above.
        prompts.push(callback as (event: SessionPrompt) => Effect.Effect<void>);

        return registered;
      }),
      instructions: { entry: {
        list: input => Effect.sync(() => [...session(input.sessionID)].map(([key, value]) => ({ key, value }))),
        put: input => Effect.sync(() => {
          session(input.sessionID).set(input.key, String(input.value));
          store.changes.push([input.sessionID, input.key, String(input.value)]);
        }),
        remove: input => Effect.sync(() => {
          session(input.sessionID).delete(input.key);
          store.changes.push([input.sessionID, input.key, undefined]);
        }),
      } },
    },
  }));

  // SAFETY: The plugin's prompt hook reads only the session ID.
  return { close, prompt: (sessionID: string) => Effect.runPromise(prompts[0]({ sessionID } as SessionPrompt)) };
}

const entries: Array<Record<string, string>> = [
  { name: "alpha", description: "The alpha project", url: "https://example.invalid/alpha.git" },
  { name: "life", description: "Personal planning" },
  { name: "plain", description: "A plain folder" },
];

test("the plugin attaches the applied inventory as the repos entry, says which checkouts aren't here from the files alone, and changes it only when a sync or the folders change it", async () => {
  const dir = await office();
  const store = server();
  const { close, prompt } = await started(dir, store);

  mkdirSync(join(dir, "repos/alpha/.git"), { recursive: true });
  mkdirSync(join(dir, "repos/plain"), { recursive: true });

  try {
    // Before the first sync applies settings, sessions get nothing.
    await prompt("s1");
    expect(store.changes).toEqual([]);

    await run(writeAppliedSnapshot(dir, { repos: { entries } }));
    await prompt("s1");
    expect(store.changes).toEqual([["s1", "repos", [
      "# Working repositories",
      "",
      "The office's working repositories, declared under the `repos` package's `settings.entries` in `office.yaml`: checkouts under `repos/` to edit, commit and push in. Paths are relative to the office root. Full `office sync` clones a missing one that has a URL and fetches the others without changing their branch, index or files; one without a URL is the owner's to create. A checkout's own instructions apply in sessions started inside it.",
      "",
      "- `repos/alpha/`: The alpha project",
      "- `repos/life/`: Personal planning (local only, missing here)",
      "- `repos/plain/`: A plain folder (local only, not a checkout here)",
    ].join("\n")]]);

    await prompt("s1");
    expect(store.changes).toHaveLength(1);

    // A sync that adds an entry changes the text on the next prompt; so does a checkout appearing.
    await run(writeAppliedSnapshot(dir, { repos: { entries: [...entries, { name: "beta", description: "The beta project" }] } }));
    mkdirSync(join(dir, "repos/life/.git"), { recursive: true });
    await prompt("s1");
    expect(store.changes).toHaveLength(2);
    expect(store.changes[1][2]).toContain("- `repos/life/`: Personal planning (local only)\n");
    expect(store.changes[1][2]).toEndWith("- `repos/beta/`: The beta project (local only, missing here)");

    // A snapshot that can't be read keeps the last good settings.
    writeFileSync(join(dir, ".office/runtime/settings.json"), "not json");
    await prompt("s1");
    expect(store.changes).toHaveLength(2);

    // Another session gets the text too; no entries at all takes it away.
    await prompt("s2");
    expect(store.changes[2]).toEqual(["s2", "repos", store.changes[1][2]]);
    await run(writeAppliedSnapshot(dir, { repos: { entries: [] } }));
    await prompt("s1");
    expect(store.changes[3]).toEqual(["s1", "repos", undefined]);
  } finally {
    await close();
  }
});

test("after a restart the plugin reconciles what a session already holds: an unchanged entry stays, an inventory now empty or a deselected package removes it", async () => {
  const dir = await office();
  const store = server();

  await run(writeAppliedSnapshot(dir, { repos: { entries } }));
  const first = await started(dir, store);

  await first.prompt("s1");
  await first.prompt("s2");
  await first.close();
  expect(store.changes.map(([session, key]) => [session, key])).toEqual([["s1", "repos"], ["s2", "repos"]]);

  const second = await started(dir, store);

  try {
    // The same text already stored is not written again.
    await second.prompt("s1");
    expect(store.changes).toHaveLength(2);

    // A read that fails before any good one changes nothing either.
    writeFileSync(join(dir, ".office/runtime/settings.json"), "not json");
    const third = await started(dir, store);

    await third.prompt("s2");
    await third.close();
    expect(store.changes).toHaveLength(2);

    await run(writeAppliedSnapshot(dir, { repos: { entries: [] } }));
    const fourth = await started(dir, store);

    await fourth.prompt("s2");
    await fourth.close();
    expect(store.changes[2]).toEqual(["s2", "repos", undefined]);

    // The package deselected while OpenCode runs: its entry goes on the next prompt.
    await run(writeAppliedSnapshot(dir, { office: {} }));
    await second.prompt("s1");
    expect(store.changes[3]).toEqual(["s1", "repos", undefined]);
    expect([...store.entries.values()].every(session => !session.has("repos"))).toBe(true);
  } finally {
    await second.close();
  }
});
