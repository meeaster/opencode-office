import { Effect } from "effect";
import { cron } from "@office/core/cron/handles";
import { resolve } from "node:path";
import { officeInstructions } from "./plugin/instructions.ts";
import { PackageError, Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { floors } from "./floors.ts";

export default Package.define({
  commands: {
    instructions: {
      summary: "Print the office guidance for a folder",
      usage: "[folder]",
      result: ({ office, args }) => args.length > 1 || args[0]?.startsWith("-")
        ? Effect.fail(new PackageError({ message: args.includes("--session") ? "usage: office opencode instructions --session <id>" : "usage: office instructions [folder]" }))
        : officeInstructions(resolve(office.dir, args[0] ?? ".")).pipe(Effect.map(text => text || { exact: "" })),
    },
  },
  setup: ctx => Effect.gen(function* () {
    // age's package also exposes age-keygen, which the CLI runs too.
    for (const [name, minimum] of Object.entries(floors)) {
      yield* tools.require(ctx, { name, minimum, bin: name === "age" ? ["age", "age-keygen"] : name });
    }
    yield* cron.jobs.add(ctx, { name: "upgrade-tools", schedule: "30 6 * * *", script: "scripts/upgrade-tools.sh" });
  }),
});
