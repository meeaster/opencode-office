import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const ArtifactShare = Package.declare(import.meta.url, {
  id: "artifact-share",
  description: "Shares what the user asks to share as pages in the office's artifacts/ folder, published to a GitHub Pages site with an index.",
  requires: ["opencode", "seeds"],
}, definition);
