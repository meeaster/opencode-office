import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { hookHandler, officePlugin, promptEvent, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

test("each session gets publishing guidance before reading any artifact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-share-plugin-"));

  try {
    const plugin = await officePlugin<Host>("artifact-share", dir, { "artifact-share": { url: "https://example.org/reports", title: "Reports", theme: "paper" } });
    const prompts: Array<(id: string) => Effect.Effect<void>> = [];
    const sessions: Array<string> = [];
    const close = await startPlugin(plugin, {
      skill: { transform: () => Effect.succeed({ dispose: Effect.void }) },
      session: {
        hook: (name, callback) => Effect.sync(() => {
          const handle = hookHandler(name, callback);
          prompts.push(id => handle({ prompt: promptEvent(id) }));

          return { dispose: Effect.void };
        }),
        instructions: { entry: {
          put: ({ sessionID, key, value }) => Effect.sync(() => {
            expect(key).toBe("artifact-share");
            expect(value).toContain("`scratch/`");
            expect(value).toContain("`artifacts/`");
            expect(value).toContain("user asked");
            expect(value).toContain("public");
            expect(value).toContain("`share-artifact`");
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
