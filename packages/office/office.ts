import { Effect } from "effect";
import { cron } from "@office/core/cron/handles";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { floors } from "./floors.ts";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    // age's package also exposes age-keygen, which the CLI runs too.
    for (const [name, minimum] of Object.entries(floors)) {
      yield* tools.require(ctx, { name, minimum, bin: name === "age" ? ["age", "age-keygen"] : name });
    }
    yield* cron.jobs.add(ctx, { name: "upgrade-tools", schedule: "30 6 * * *", script: "scripts/upgrade-tools.sh" });
  }),
});
