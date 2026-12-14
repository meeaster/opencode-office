import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Skills = Package.declare(import.meta.url, {
  id: "skills",
  description: "Deliver enabled standalone skills from packages, office folders and pinned Git repositories into .agents/skills/.",
  access: "./access.ts",
  integrations: { opencode: "./opencode.ts" },
}, definition);
