import { mockExecutor } from "@office/mock-executor";
import { Package } from "@office/sdk";
import type definition from "./office.ts";

export default Package.legacyIntegration<typeof definition>()({
  setup(ctx) {
    const { routes, executor } = ctx.settings;

    if (!executor.app) return;
    mockExecutor.apps.add(ctx, { app: executor.name, tools: routes.gmail === "executor" || routes.gmail === "both" ? [{ name: "gmail.search", readOnly: true }] : [] });
  },
});
