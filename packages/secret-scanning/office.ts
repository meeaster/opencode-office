import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";

export default Package.define({
  setup: ctx => tools.require(ctx, { name: "gitleaks", minimum: "8.30.1", bin: "gitleaks" }),
});
