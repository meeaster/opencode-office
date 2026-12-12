import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export default Package.declare(import.meta.url, {
  id: "chatgpt-routing",
  description: "Routes mock connectors directly to the agent, and Gmail through an app on the optional mock-executor instead or as well",
  integrations: { "mock-executor": "./executor.ts" },
}, definition);
