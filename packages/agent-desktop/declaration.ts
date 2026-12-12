import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const AgentDesktop = Package.declare(import.meta.url, {
  id: "agent-desktop",
  description: "Operate native Windows apps from a WSL-hosted OpenCode office.",
  requires: ["mise-integration", "opencode", "tools"],
}, definition);
