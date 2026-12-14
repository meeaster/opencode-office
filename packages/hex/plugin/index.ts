import { existsSync } from "node:fs";
import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import { officeRootOf, packageFolderOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { settingsSchema } from "../settings.ts";
import { registerHex } from "./registration.ts";
import type { Host } from "./registration.ts";

export type { Host } from "./registration.ts";

export default Plugin.define({
  id: "hex",
  effect: (ctx: Host) => Effect.gen(function* () {
    // Hex is a Windows app; only a WSL session can run it.
    if (!(yield* Effect.sync(() => existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")))) {
      return;
    }
    const packageDir = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "hex"));
    const office = yield* Effect.orDie(officeRootOf(packageDir));
    const settings = yield* Effect.orDie(readAppliedSettingsAs(office, "hex", settingsSchema));

    yield* registerHex(ctx, packageDir, settings);
  }),
});