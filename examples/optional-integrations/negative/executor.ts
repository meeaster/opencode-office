// Each statement here must fail to typecheck: test/kernel/optional-integrations-types.test.ts names the diagnostics.
import { mockExecutor } from "@office/mock-executor";
import { Package } from "@office/sdk";
import { skills } from "@office/skills";
import type definition from "../packages/chatgpt-routing/office.ts";

export default Package.legacyIntegration<typeof definition>()({
  setup(ctx) {
    mockExecutor.apps.add(ctx, { app: ctx.settings.executor.name, tools: [{ name: "gmail.search", readOnly: "yes" }] });
    mockExecutor.apps.add(ctx, { app: ctx.settings.rotues.gmail, tools: [] });
    skills.add(ctx, { source: "skills/review" });
    mockExecutor.apps.add(ctx, { app: "doop", tools: [], namespace: "doop" });
  },
});

export const exclusive = Package.legacy({
  settings: { type: "object", additionalProperties: false, properties: { executor: { type: "object", default: {}, properties: { app: { type: "boolean", default: false } } } } },
  setup(ctx) {
    if (ctx.settings.executer.app) ctx.providers.require("mock-executor", "executor.app");
  },
});
