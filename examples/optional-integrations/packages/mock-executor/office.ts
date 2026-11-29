import { Package } from "@office/sdk";
import { mockExecutor } from "./handles.ts";

export default Package.legacy({
  setup(ctx) {
    ctx.registry(mockExecutor.apps);
  },
  commands: {
    "mock-executor apps": { summary: "List the apps packages add, as JSON", result: ({ entries }) => JSON.stringify(entries(mockExecutor.apps).map(entry => ({ owner: entry.owner, namespace: entry.namespace, ...entry.value }))) },
  },
});
