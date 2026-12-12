import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const TypeScriptLint = Package.declare(import.meta.url, {
  id: "typescript-lint",
  description: "The typescript-lint skill: a read-only checkpoint after JavaScript or TypeScript edits that runs oxlint with Cloudflare's preset, type-aware through tsrs, against any project, with the tools the office pins.",
  requires: ["opencode", "tools"],
}, definition);
