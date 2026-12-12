import { Package } from "@office/core/sdk";
import { skills } from "@office/core/skills/handles";

export default Package.define({
  setup: ctx => skills.add(ctx, { directory: "skills/meeting-notes" }),
});
