import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Executor = Package.declare(import.meta.url, {
  id: "executor",
  description: "The office's Executor and its apps: its plugin connects every session to the office-executor MCP server, offers the executor skill and lists the apps; it deploys the office's executor-apps/, the apps packages offer and the catalog apps it lists, with office apps deploy and office up, and checks them.",
  requires: ["secrets"],
  integrations: { opencode: "./opencode.ts" },
}, definition);
