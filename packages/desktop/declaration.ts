import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Desktop = Package.declare(import.meta.url, {
  id: "desktop",
  description: "Builds and opens Office Desktop with the selected packages' native pages and serves their local APIs.",
  requires: ["mise-integration", "systemd", "tools"],
  integrations: { opencode: "./opencode.ts" },
}, definition);
