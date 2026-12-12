import { Effect } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { folder, leftovers, unignored } from "./leftovers.ts";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.config.add(ctx, { key: "worktree.directory", path: folder });
  }),
  check: ({ office }) => Effect.gen(function* () {
    const ignore = yield* unignored(office.dir);
    const left = yield* leftovers(office.dir);

    return [...ignore, ...left].map(message => ({ level: "warning" as const, message }));
  }),
});
