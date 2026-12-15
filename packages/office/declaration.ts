import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Workspace = Package.declare(import.meta.url, {
  id: "office",
  description: "The office CLI's shared tools and upgrade job, with workspace guidance and skills for OpenCode and a Packages page for Desktop.",
  requires: ["tools", "cron"],
  integrations: { desktop: "./desktop.ts", opencode: "./opencode.ts" },
}, definition);
