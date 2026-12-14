import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Hex = Package.declare(import.meta.url, {
  id: "hex",
  description: "Connect a WSL office to Hex, Anomaly's local voice dictation app on Windows: hex on PATH, Hex's meetings MCP server and a skill in sessions, and Hex using the office's OpenCode server.",
  requires: ["mise-integration", "opencode", "tools"],
}, definition);