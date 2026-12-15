import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const OpenCode = Package.declare(import.meta.url, {
  id: "opencode",
  description: "OpenCode's native launcher, installed by its own installer and upgraded daily, and delivery of package plugins, desktop panels and configuration to the managed server.",
  requires: ["cron", "mise-integration", "tools"],
  integrations: { desktop: "./desktop.ts", executor: "./executor.ts" },
}, definition);
