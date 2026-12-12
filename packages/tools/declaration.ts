import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Tools = Package.declare(import.meta.url, {
  id: "tools",
  description: "Shared host tools: packages require a mise tool at a tested minimum, or provide one they install themselves, and get a handle to it, which a script or plugin resolves to the applied executable through ./applied.",
}, definition);
