import { Package } from "@office/core/sdk";
import { systemd } from "./handles.ts";

export default Package.define({
  setup: ctx => ctx.registry(systemd.userUnits),
});
