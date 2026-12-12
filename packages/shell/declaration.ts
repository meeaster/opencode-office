import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Shell = Package.declare(import.meta.url, {
  id: "shell",
  description: "Interactive Zsh with pinned Oh My Zsh, Powerlevel10k and plugins.",
  requires: ["mise-integration", "tools", "seeds"],
}, definition);
