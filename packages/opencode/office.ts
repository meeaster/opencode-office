import { Effect } from "effect";
import { Package } from "@office/sdk";
import { opencode } from "./handles.ts";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(opencode.plugins);
    yield* ctx.registry(opencode.panels);
  }),
});
