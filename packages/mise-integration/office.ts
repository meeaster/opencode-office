import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { mise } from "./handles.ts";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(mise.startup);
    yield* ctx.registry(mise.tasks);
    yield* ctx.registry(mise.installs);
    yield* ctx.registry(mise.recipes);
  }),
});
