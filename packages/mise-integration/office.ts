import { Package } from "@office/sdk";
import { mise } from "./handles.ts";

export default Package.define({
  setup(ctx) {
    ctx.registry(mise.tasks);
    ctx.registry(mise.installs);
    ctx.registry(mise.recipes);
  },
});
