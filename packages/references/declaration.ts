import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const References = Package.declare(import.meta.url, {
  id: "references",
  description: "Read-only reference checkouts under references/: the office's own in this package's settings and those other packages add, cloned and updated by full sync and a daily job, and listed in every session.",
  requires: ["cron", "opencode"],
  access: "./access.ts",
}, definition);
