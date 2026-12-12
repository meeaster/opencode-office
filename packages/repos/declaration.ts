import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Repos = Package.declare(import.meta.url, {
  id: "repos",
  description: "The office's working repositories: described checkouts under repos/ that full sync clones and fetches without advancing, listed in every OpenCode session by its plugin.",
  requires: ["opencode"],
  access: "./access.ts",
}, definition);
