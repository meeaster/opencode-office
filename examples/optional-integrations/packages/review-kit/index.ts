import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export default Package.declare(import.meta.url, {
  id: "review-kit",
  description: "A review checklist command that also offers a standalone skill when the office selects skills",
  integrations: { "skills": "./skills.ts" },
}, definition);
