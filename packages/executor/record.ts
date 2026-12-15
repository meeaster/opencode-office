// What a session can't read itself: the apps packages contributed at this sync, which `sync`
// records for the package's plugin.
import { dirname, join } from "node:path";

import { Effect, FileSystem } from "effect";
import type { AppFolder } from "./inventory.ts";
import { readManifest } from "./inventory.ts";
import { appDescription, contributedFile } from "./session.ts";
import type { Contributed } from "./session.ts";

/** Validate all manifests before replacing the session's record of contributed apps. */
export const recordContributed = Effect.fn("executor.recordContributed")(function* (officeDir: string, folders: ReadonlyArray<AppFolder>) {
  const fs = yield* FileSystem.FileSystem;
  const apps: Array<Contributed> = [];
  for (const folder of folders) {
    const manifest = yield* readManifest(folder.dir);
    if (folder.contributor) {
      const description = appDescription(manifest);
      apps.push({ slug: folder.slug, owner: folder.contributor.name, description });
    }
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
