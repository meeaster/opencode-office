import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Codex = Package.declare(import.meta.url, {
  id: "codex",
  description: "Codex's standalone launcher, ~/.local/bin/codex, installed by OpenAI's own installer and updated daily by `codex update`.",
  requires: ["cron", "mise-integration", "tools"],
}, definition);
