import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { mockExecutor } from "./handles.ts";

export default Package.define({
  setup: ctx => ctx.registry(mockExecutor.apps),
  commands: {
    "mock-executor apps": { summary: "List the apps packages add, as JSON", result: ({ entries }) => Effect.succeed(JSON.stringify(entries(mockExecutor.apps).map(entry => ({ owner: entry.owner, namespace: entry.namespace, ...entry.value })))) },
  },
});
