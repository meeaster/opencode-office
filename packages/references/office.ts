import { Package } from "@office/sdk";
import { listReferences } from "./commands/list.ts";
import { references } from "./repositories.ts";

export default Package.legacy({
  commands: {
    "references list": { summary: "Show desired references and their claimants without fetching", result: listReferences },
  },
  setup(ctx) {
    ctx.registry(references);
  },
});
