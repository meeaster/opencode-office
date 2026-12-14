import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Atlassian = Package.declare(import.meta.url, {
  id: "atlassian",
  description: "Register Atlassian's remote MCP server and install the Teamwork Graph CLI (twg) with TWG, Jira and Confluence skills for OpenCode.",
  requires: ["mise-integration", "opencode", "tools"],
}, definition);
