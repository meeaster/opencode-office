import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";

export default Package.define({
  setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" }),
});
