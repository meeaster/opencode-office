import { Effect, Schema } from "effect";
import { cron } from "@office/cron";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { tools } from "@office/tools";
import { floors } from "./floors.ts";

export default Package.define({
  settings: Schema.Struct({
    ignore_claude_synced_skills: Schema.Boolean.annotate({
      description: "Whether the office's sessions leave out the skills in ~/.claude/skills/synced, the folder the Claude desktop app syncs account skills into. On unless an office sets it to false; other skills under ~/.claude/skills still load either way",
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    ignore_skill_folders: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isUnique()).annotate({
      description: "More folders outside the office whose skills its sessions don't get, while other skills beside them still load. They add to the folder ignore_claude_synced_skills covers. Each is an absolute path, one starting with ~ (the home of the server the sessions run on), or one relative to the office root. Every skill found in them is removed from the office's sessions, including one added later; a skill with the ID of one a package of the office provides is left in place",
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });

    // age's package also exposes age-keygen, which the CLI runs too.
    for (const [name, minimum] of Object.entries(floors)) yield* tools.require(ctx, { name, minimum, bin: name === "age" ? ["age", "age-keygen"] : name });
    yield* cron.jobs.add(ctx, { name: "update-references", schedule: "0 6 * * *", script: "scripts/update-references.sh" });
    yield* cron.jobs.add(ctx, { name: "upgrade-tools", schedule: "30 6 * * *", script: "scripts/upgrade-tools.sh" });
    yield* cron.jobs.add(ctx, { name: "update-agent-clis", schedule: "30 7 * * *", script: "scripts/update-agent-clis.sh", when: "managed-host" });
  }),
});
