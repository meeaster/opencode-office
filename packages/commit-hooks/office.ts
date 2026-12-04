import { Effect } from "effect";
import { Package } from "@office/sdk";
import { tools } from "@office/tools";
import { hookProblems, hookState, installHook, preCommit } from "./hook.ts";

export default Package.define({
  setup: ctx => tools.require(ctx, preCommit),
  up: ({ office }) => installHook(office.dir),
  check: ({ office }) => hookState(office.dir).pipe(Effect.map(hookProblems)),
});
