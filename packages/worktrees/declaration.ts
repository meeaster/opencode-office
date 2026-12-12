import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Worktrees = Package.declare(import.meta.url, {
  id: "worktrees",
  description: "Puts the office's Git worktrees in worktrees/ at its root: sets OpenCode's worktree.directory there, tells every session where and how to name them, and reports leftovers in office check.",
  requires: ["opencode"],
}, definition);
