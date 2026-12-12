import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Claude = Package.declare(import.meta.url, {
  id: "claude",
  description: "Claude Code in the office: its native launcher, ~/.local/bin/claude, installed by Anthropic's own installer and updated daily by `claude update`, and the office launcher, settings and session hooks that give Claude Code sessions the office's instructions.",
  requires: ["cron", "mise-integration", "tools"],
}, definition);
