import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Workflows = Package.declare(import.meta.url, {
  id: "workflows",
  description: "Keeps the office's workflows/ as skills left out of the model's skill list: its plugin registers them, finds them with workflow_search and asks the owner before one loads unless it allows it, and registers the write-workflow skill.",
  requires: ["opencode", "seeds"],
  integrations: { desktop: "./desktop.ts" },
}, definition);
