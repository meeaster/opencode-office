import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Workspace = Package.declare(import.meta.url, {
  id: "office",
  description: "What every office needs from OpenCode, given by its plugin; the guidance for a session's folder, the office skill and the office-executor MCP server; and the tools the office CLI itself runs.",
  requires: ["tools", "cron", "opencode"],
  integrations: { desktop: "./desktop.ts" },
}, definition);
