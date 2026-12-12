import { Effect } from "effect";
import { mockExecutor } from "../mock-executor/public.ts";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => {
    const { routes, executor } = ctx.settings;

    return executor.app ? mockExecutor.apps.add(ctx, { app: executor.name, tools: routes.gmail === "executor" || routes.gmail === "both" ? [{ name: "gmail.search", readOnly: true }] : [] }) : Effect.void;
  },
});
