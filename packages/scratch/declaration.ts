import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Scratch = Package.declare(import.meta.url, {
  id: "scratch",
  description: "Guides OpenCode sessions on using scratch/ for throwaway work and preserving evidence elsewhere.",
  requires: ["opencode"],
}, definition);
