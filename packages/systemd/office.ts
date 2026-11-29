import { Package } from "@office/sdk";
import { systemd } from "./handles.ts";

export default Package.define({
  setup(ctx) {
    ctx.registry(systemd.userUnits);
  },
});
