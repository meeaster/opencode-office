import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Datadog = Package.declare(import.meta.url, {
  id: "datadog",
  description: "Register Datadog's remote MCP server with OpenCode and install Datadog's pup CLI as a shared tool.",
  requires: ["opencode", "tools"],
}, definition);
