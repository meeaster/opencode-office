import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const OpenCode = Package.declare(import.meta.url, {
  id: "opencode",
  description: "OpenCode's native launcher, plugin and desktop panel delivery, and optional managed server with daily upgrades.",
  requires: ["mise-integration", "tools"],
  integrations: { seeds: "./seeds.ts", desktop: "./desktop.ts", executor: "./executor.ts", systemd: "./systemd.ts" },
}, definition);
