import { existsSync } from "node:fs";
import { Effect } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { officeRootOf, packageFolderOf } from "@office/core/sdk/applied-settings";
import { registerAgentDesktop } from "./registration.ts";

export type Host = { mcp: Pick<MCPDomain, "transform" | "reload"> };

export default Plugin.define({
  id: "agent-desktop",
  effect: (ctx: Host) => Effect.gen(function* () {
    if (!(yield* Effect.sync(() => existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")))) {
      return;
    }
    const packageDir = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "agent-desktop"));
    const office = yield* Effect.orDie(officeRootOf(packageDir));

    yield* registerAgentDesktop(ctx.mcp, packageDir, office);
  }),
});
