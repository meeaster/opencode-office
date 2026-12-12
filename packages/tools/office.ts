import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { tools } from "./handles.ts";
import { Settings } from "./settings.ts";

export default Package.define({
  settings: Settings,
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(tools.requirements);
    yield* ctx.registry(tools.providers);
  }),
});
