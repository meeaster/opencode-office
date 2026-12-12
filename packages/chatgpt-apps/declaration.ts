import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const ChatGPTApps = Package.declare(import.meta.url, {
  id: "chatgpt-apps",
  description: "Use selected ChatGPT connectors through Executor or OpenCode with the host's Codex login.",
  requires: ["opencode", "systemd"],
  integrations: { executor: "./executor.ts" },
}, definition);
