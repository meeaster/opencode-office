import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Warming = Package.declare(import.meta.url, {
  id: "warming",
  description: "Keeps the prompt cache of idle main sessions on the listed models warm with a short keep-alive turn, within a window after the owner's last prompt.",
  requires: ["opencode"],
}, definition);
