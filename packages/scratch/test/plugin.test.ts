import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { run } from "../../../test/support/effect.ts";
import { bundlePlugin, hookHandler, importPlugin, promptEvent, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

test("each session gets scratch guidance once, including where to keep evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scratch-plugin-"));

  try {
    const path = join(dir, "index.js");
    writeFileSync(path, await run(bundlePlugin("scratch")));
    const plugin = await importPlugin<Host>(path);
    const prompts: Array<(id: string) => Effect.Effect<void>> = [];
    const sessions: Array<string> = [];
    const close = await startPlugin(plugin, {
      session: {
        hook: (name, callback) => Effect.sync(() => {
          const handle = hookHandler(name, callback);
          prompts.push(id => handle({ prompt: promptEvent(id) }));

          return { dispose: Effect.void };
        }),
        instructions: { entry: {
          put: ({ sessionID, key, value }) => Effect.sync(() => {
            expect(key).toBe("scratch");
            expect(value).toContain("`scratch/`");
            expect(value).toContain("durable location");
            sessions.push(sessionID);
          }),
        } },
      },
    });

    try {
      for (const id of ["ses_first", "ses_first", "ses_second"]) {
        await Effect.runPromise(prompts[0](id));
      }
      expect(sessions).toEqual(["ses_first", "ses_second"]);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
