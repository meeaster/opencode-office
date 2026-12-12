import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const SecretScanning = Package.declare(import.meta.url, {
  id: "secret-scanning",
  description: "gitleaks wherever agents work, and with the commit-hooks package a .pre-commit-config.yaml whose gitleaks hook blocks commits that contain secrets.",
  requires: ["tools", "seeds"],
  integrations: { "commit-hooks": "./commit-hooks.ts" },
}, definition);
