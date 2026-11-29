import { Package } from "@office/sdk";
import { opencode } from "./handles.ts";

export default Package.legacy({
  setup(ctx) {
    ctx.registry(opencode.plugins);
    ctx.registry(opencode.panels);
  },
});
