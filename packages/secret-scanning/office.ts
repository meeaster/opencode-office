import { Package } from "@office/sdk";
import { tools } from "@office/tools";

export default Package.define({
  setup: ctx => tools.require(ctx, { name: "gitleaks", minimum: "8.30.1", bin: "gitleaks" }),
});
