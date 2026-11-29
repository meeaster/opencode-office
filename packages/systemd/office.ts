import { Package } from "@office/sdk";
import { systemd } from "./handles.ts";

export default Package.legacy({
  setup(ctx) {
    ctx.registry(systemd.userUnits);
  },
});
