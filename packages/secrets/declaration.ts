import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Secrets = Package.declare(import.meta.url, {
  id: "secrets",
  description: "The office's secrets: the age identity and .sops.yaml, the Executor owner login, the managed server's secrets, the values office up generates for packages, kept in this machine's state, the values the owner provides for packages and the office, kept encrypted in the office's secrets/provided/, or, with env: true, in the managed server's file, and office secrets set, get, remove, list and decrypt.",
  requires: ["tools", "office"],
}, definition);
