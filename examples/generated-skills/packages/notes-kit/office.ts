import { Package } from "@office/sdk";
import { skills } from "@office/skills";

export default Package.legacy({
  setup(ctx) {
    skills.add(ctx, { directory: "skills/meeting-notes" });
  },
});
