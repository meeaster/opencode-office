import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export default Package.declare(import.meta.url, {
  id: "spec-kit",
  description: "Uses jq to make a standalone spec-review skill from the package's settings",
  requires: ["skills", "tools"],
}, definition);
