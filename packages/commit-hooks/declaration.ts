import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const CommitHooks = Package.declare(import.meta.url, {
  id: "commit-hooks",
  description: "pre-commit and git's pre-commit hook in the office's clone, which runs the hooks in its .pre-commit-config.yaml: office up installs the hook, and office check warns when it isn't working.",
  requires: ["tools"],
}, definition);
