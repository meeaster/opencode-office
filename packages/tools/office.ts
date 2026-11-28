import { Package } from "@office/sdk";
import { tools } from "./handles.ts";

export default Package.define({
  setup(ctx) {
    ctx.registry(tools.requirements);
    ctx.registry(tools.providers);
  },
  check({ office, entries }) {
    if (office.mode !== "container") return [];

    return entries(tools.requirements).flatMap(({ owner, value }) => value.postinstall === undefined ? [] : [{
      level: "warning",
      message: `package ${owner}: tool ${value.name} postinstall ${value.postinstall} does not run in container mode`,
    }]);
  },
});
