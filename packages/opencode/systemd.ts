import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { systemd } from "@office/core/systemd/handles";
import type definition from "./office.ts";
import { serverUnit } from "./server.ts";

/** The managed server's user unit, while a server is configured. */
export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.server) {
      yield* systemd.userUnits.add(ctx, yield* serverUnit(ctx.settings.server, ctx.machineData));
    }
  }),
});
