import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const GitHub = Package.declare(import.meta.url, {
  id: "github",
  description: "Connects sessions to GitHub's remote MCP server as the github MCP server, with a token the owner stores encrypted in the office, through the github Executor app with the executor package, or both.",
  requires: ["opencode", "secrets", "tools"],
  integrations: { executor: "./executor.ts", desktop: "./desktop.ts" },
}, definition);
