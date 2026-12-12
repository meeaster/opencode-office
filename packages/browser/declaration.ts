import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Browser = Package.declare(import.meta.url, {
  id: "browser",
  description: "Browser automation for agents. agent-browser drives a headless Chromium of its own, or, opted into on an Ubuntu WSL host, Google Chrome from apt; Browse also drives the user's own Chrome, with their logins. Each is an MCP server in every session where it applies.",
  requires: ["mise-integration", "opencode", "tools"],
}, definition);
