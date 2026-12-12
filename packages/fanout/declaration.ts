import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Fanout = Package.declare(import.meta.url, {
  id: "fanout",
  description: "Fans work out to many subagents from one Code Mode script: turns on OpenCode's codemode_agents flag for the managed server, which gives execute scripts agent() and llm(), and its plugin registers the fanout skill, the office's pattern for a batch of workers that returns one compact result.",
  requires: ["opencode"],
}, definition);
