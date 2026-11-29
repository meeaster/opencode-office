import { Package } from "@office/sdk";
import { skills } from "@office/skills";
import { tools } from "@office/tools";

export default Package.legacy({
  settings: {
    type: "object",
    additionalProperties: false,
    properties: { profile: { type: "string", default: "default", description: "The profile described in the spec-review skill" } },
  },
  setup(ctx) {
    tools.require(ctx, { name: "jq", minimum: "1.8.1", bin: "jq", postinstall: "scripts/spec-review.ts" });
    tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    skills.add(ctx, { folder: ".office/data/spec-kit/skills" });
  },
});
