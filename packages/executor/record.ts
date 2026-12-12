// What a session can't read itself: the apps packages contributed at this sync, which `sync`
// records for the package's plugin.
import { dirname, join } from "node:path";

import { Effect, FileSystem, Option } from "effect";
import type { Entry } from "@office/core/sdk";
import type { App } from "./handles.ts";
import { contributedFolder, readManifest } from "./inventory.ts";
import { appDescription, contributedFile } from "./session.ts";
import type { Contributed } from "./session.ts";

/**
 * Records the contributed apps as this sync gathered them, leaving out any outside its package or
 * without package.json, which deploy names instead; succeeds with nothing to print.
 */
export const recordContributed = Effect.fn("executor.recordContributed")(function* (officeDir: string, entries: ReadonlyArray<Entry<App>>) {
  const fs = yield* FileSystem.FileSystem;
  const apps: Array<Contributed> = [];

  for (const entry of entries) {
    const folder = yield* Effect.option(contributedFolder(officeDir, entry));

    if (Option.isNone(folder)) {
      continue;
    }
    // An unfinished manifest should not take a session's text away.
    const text = yield* readManifest(folder.value.dir).pipe(Effect.map(appDescription), Effect.orElseSucceed(() => undefined));

    apps.push(text === undefined ? { slug: entry.namespace, owner: entry.owner } : { slug: entry.namespace, owner: entry.owner, description: text });
  }

  const path = join(officeDir, contributedFile);
  const text = `${JSON.stringify(apps, null, 2)}\n`;
  const current = yield* fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (current?.type === "File" && Buffer.from(text).equals(yield* fs.readFile(path))) {
    return;
  }

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.writeFileString(path, text);
});
