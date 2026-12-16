import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Baku = Package.declare(import.meta.url, {
  id: "baku",
  description: "Build and render Blender scenes with Baku's ba CLI and the baku and style-pack skills.",
  requires: ["mise-integration", "opencode", "tools"],
}, definition);
