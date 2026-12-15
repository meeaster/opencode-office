import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { stagingFolder } from "../../../sdk/copy-tree.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { officeFailure } from "./files.ts";
import { pluginFolder } from "./ownership.ts";

/** Sync owns entries in these directories, never the targets of a redirected parent. */
export const requirePluginDestination = Effect.fn("opencode.requirePluginDestination")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  for (const folder of [".opencode", pluginFolder, ".office", stagingFolder]) {
    const info = yield* fs.lstat(join(office.dir, folder)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (info && info.type !== "Directory") {
      return yield* new OfficeError({ message: `cannot deliver plugins: ${folder} is not an office directory (refusing to follow or replace it)` });
    }
  }
}, officeFailure);
