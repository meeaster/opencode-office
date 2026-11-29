import { Effect } from "effect";
import { Package } from "@office/sdk";
import { tools } from "./handles.ts";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(tools.requirements);
    yield* ctx.registry(tools.providers);
  }),
});
