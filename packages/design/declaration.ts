import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Design = Package.declare(import.meta.url, {
  id: "design",
  description: "A self-hosted Doop design canvas (https://github.com/kgoedecke/doop) in the office's compose project, connected to sessions as the doop MCP server, through the doop Executor app with the executor package, or both.",
  requires: ["opencode", "secrets"],
  integrations: { executor: "./executor.ts" },
}, definition);
