import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { hookProblems, hookState, installHook, preCommit } from "./hook.ts";

export default Package.define({
  setup: ctx => tools.require(ctx, preCommit),
  up: ({ office }) => installHook(office.dir),
  check: ({ office }) => hookState(office.dir).pipe(Effect.map(hookProblems)),
});
