import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const MiseIntegration = Package.declare(import.meta.url, {
  id: "mise-integration",
  description: "Deliver namespaced tasks, host installs and opt-in native system recipes to mise.",
}, definition);
