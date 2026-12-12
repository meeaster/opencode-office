import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Knowledge = Package.declare(import.meta.url, {
  id: "knowledge",
  description: "Discovers knowledge articles on each prompt and delivers the knowledge-base skill and plain-file provenance checker.",
  requires: ["opencode", "seeds"],
  integrations: { desktop: "./desktop.ts" },
}, definition);
