import { expect } from "bun:test";
import { join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import { Effect, Schema } from "effect";
import { hookHandler, importPlugin, promptEvent, startPlugin } from "./plugin-office.fixture.ts";
import type { Host as ExecutorHost } from "../../packages/executor/plugin/index.ts";
import type { Host as OfficeHost } from "../../packages/office/plugin/index.ts";
import type { Host as ReferencesHost } from "../../packages/references/plugin/index.ts";
import type { Host as ReposHost } from "../../packages/repos/plugin/index.ts";

/**
 * Runs the prompt hooks of the office's installed OpenCode plugin bundles named in `plugins` for
 * one session in `folder`, returning every entry they attach, by key.
 */
export async function promptEntries(bin: string, dir: string, folder: string, plugins: ReadonlyArray<string> = ["office"]) {
  const hooks: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const registered = { dispose: Effect.void };
  const entries: Record<string, string> = {};
  const closes: Array<() => Promise<void>> = [];
  const path = process.env.PATH;

  // The office plugin asks the `office` on the server's PATH: here, the compiled one.
  process.env.PATH = `${bin}:${path}`;

  const location = Schema.decodeUnknownSync(Location.Info)({ directory: folder, project: { id: "fixture", directory: folder, canonical: folder } });

  // What every plugin a test names here calls, so one context starts each.
  const context: OfficeHost & ReposHost & ReferencesHost & ExecutorHost = {
    location,
    session: {
      hook: (name, handler) => Effect.sync(() => {
        expect(String(name)).toBe("prompt");
        hooks.push(hookHandler(name, handler));

        return registered;
      }),
      instructions: { entry: {
        list: () => Effect.succeed([]),
        put: (entry) => Effect.sync(() => {
          expect(typeof entry.value).toBe("string");
          entries[entry.key] = String(entry.value);
        }),
        remove: (entry) => Effect.sync(() => { delete entries[entry.key]; }),
      } },
      compact: () => Effect.die("not called"),
    },
    skill: { transform: () => Effect.succeed(registered), list: () => Effect.succeed({ data: [], location }), reload: () => Effect.void },
    mcp: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
    tool: { transform: () => Effect.succeed(registered) },
  };

  try {
    for (const name of plugins) {
      closes.push(await startPlugin(await importPlugin<typeof context>(join(dir, ".opencode/plugins", name, "index.js")), context));
    }

    const event = { prompt: promptEvent("ses_fixture") };

    for (const hook of hooks) {
      await Effect.runPromise(hook(event));
    }

    return entries;
  } finally {
    process.env.PATH = path;
    for (const close of closes) {
      await close();
    }
  }
}
