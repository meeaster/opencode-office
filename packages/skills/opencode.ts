import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" }),
});
