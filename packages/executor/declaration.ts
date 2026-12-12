import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Executor = Package.declare(import.meta.url, {
  id: "executor",
  description: "Executor apps: deploys the office's executor-apps/, the apps packages offer and the catalog apps it lists to the office's Executor, with office apps deploy and office up, checks them, and lists them in every OpenCode session by its plugin.",
  requires: ["opencode"],
}, definition);
